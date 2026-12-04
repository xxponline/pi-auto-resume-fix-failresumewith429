/**
 * Auto-Resume Extension for Pi
 *
 * Handles multiple types of response interruptions:
 *
 * 1. TOKEN LIMIT (max_tokens): Response truncated with stopReason "length"
 * 2. INCOMPLETE TOOL CALLS: Output cut off mid-tool-call (empty JSON arguments)
 * 3. PROVIDER RATE LIMITS: HTTP 429 with retry-after headers
 * 4. PLAN LIMITS: Quota/billing exhaustion errors (Claude Pro, OpenCode, etc.)
 * 5. CONTEXT OVERFLOW: ( defers to Pi's built-in auto-compaction)
 *
 * ---------------------------------------------------------------------------
 * FORK NOTE (pi-auto-resume-xxp) — 429 fake-retry fix, see Docs/implementation-plan.md
 *
 * Upstream had two defects that made every promised retry a lie:
 *   A) All retry paths slept inside event handlers and then gated on ctx.isIdle(),
 *      which is always false while a run is active (message_end /
 *      after_provider_response both fire mid-run) -> the followUp was dead code.
 *      The 60s sleep also blocked the event stream / error propagation.
 *   B) The same failure was counted twice (after_provider_response + message_end).
 *
 * This fork moves retry execution to `agent_settled` (where isIdle() is true):
 *   - Failure handlers classify, count once (pending flag dedup), notify, and
 *     return IMMEDIATELY — no sleep, no isIdle gate.
 *   - `agent_settled` is the scheduler: it registers a setTimeout for the
 *     pending retry and returns at once (does not block settle broadcast).
 *   - The timer callback re-checks ctx.isIdle(); if the user has taken over it
 *     silently abandons the retry. aborted=true (Esc) never schedules.
 *   - before_agent_start (genuine user input) cancels any pending retry.
 *
 * Config keys are unchanged from upstream; settings.json needs no edits.
 * ---------------------------------------------------------------------------
 *
 * Configuration via settings.json:
 * {
 *   "autoResume": {
 *     "enabled": true,
 *     "maxResumes": 5,
 *     "delayMs": 1000,
 *     "continuePrompt": "Continue from where you left off...",
 *     "rateLimit": {
 *       "enabled": true,
 *       "maxRetries": 3,
 *       "baseDelayMs": 60000,
 *       "maxDelayMs": 3600000
 *     }
 *   }
 * }
 *
 * Usage:
 *   pi -e auto-resume-on-token-limit.ts
 *
 * Or install to ~/.pi/agent/extensions/ for auto-discovery.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

interface RateLimitConfig {
  /** Whether to handle rate limits (default: true) */
  enabled: boolean;
  /** Max retry attempts for rate limits (default: 3) */
  maxRetries: number;
  /** Base delay in ms for exponential backoff (default: 60000 = 1 min) */
  baseDelayMs: number;
  /** Maximum delay in ms (default: 3600000 = 1 hour) */
  maxDelayMs: number;
}

interface AutoResumeConfig {
  /** Whether auto-resume is enabled (default: true) */
  enabled: boolean;
  /** Maximum number of consecutive auto-resumes for token limits (default: 5) */
  maxResumes: number;
  /** Delay in ms before sending continuation prompt (default: 1000) */
  delayMs: number;
  /** The prompt sent to continue truncated responses */
  continuePrompt: string;
  /** Rate limit handling configuration */
  rateLimit: RateLimitConfig;
}

const DEFAULT_CONFIG: AutoResumeConfig = {
  enabled: true,
  maxResumes: 5,
  delayMs: 1000,
  continuePrompt:
    "Continue from where you left off. Do not repeat what you've already written. Pick up exactly where the previous response was cut off.",
  rateLimit: {
    enabled: true,
    maxRetries: 3,
    baseDelayMs: 60000, // 1 minute
    maxDelayMs: 3600000, // 1 hour
  },
};

// Follow-up sent after a rate limited request. Also used to recognize our own
// runs in before_agent_start (so they don't reset the retry state).
const RATE_LIMIT_FOLLOW_UP =
  "The previous request was rate limited. Please continue with your task.";

// Follow-up sent when output was cut off mid-tool-call.
const INCOMPLETE_TOOL_CALL_PROMPT =
  "Your previous response was cut off mid-tool-call. Please complete the tool call you were making, or if you were finished with tool calls, provide your final response.";

/**
 * A retry that has been counted/notified but not yet executed.
 * - "rateLimit": schedule RATE_LIMIT_FOLLOW_UP after delayMs (backoff / retry-after)
 * - "resume":    schedule `prompt` after config.delayMs (truncation continuation)
 * - "none":      failure already reported (budget exhausted); settle must not
 *                schedule anything and must not emit the completion notice.
 */
type PendingRetry =
  | { kind: "rateLimit"; delayMs: number; prompt: string }
  | { kind: "resume"; delayMs: number; prompt: string }
  | { kind: "none" };

// Patterns that indicate provider plan/rate limits
const RATE_LIMIT_PATTERNS = [
  // Anthropic
  /rate.?limit/i,
  /too.?many.?requests/i,
  /overloaded/i,
  /capacity/i,
  /throttl/i,

  // OpenAI
  /you.?have.?exceeded.?the.?rate/i,
  /you.?have.?exceeded.?your.?quota/i,
  /billing.?hard.?limit/i,
  /insufficient.?quota/i,
  /quota.?exceeded/i,

  // OpenCode / common
  /plan.?limit/i,
  /usage.?limit/i,
  /quota.?limit/i,
  /request.?limit/i,
  /api.?limit/i,
  /rate.?limit.?exceeded/i,
  /please.?slow.?down/i,
  /retry.?after/i,

  // GitHub Copilot
  /copilot.?quota/i,
  /copilot.?limit/i,

  // Generic
  /unavailable.*due.?to.?load/i,
  /temporarily.?unavailable/i,
  /service.?overloaded/i,
  /peak.?capacity/i,
];

// Patterns for billing/quota exhaustion (non-retryable without user action)
const BILLING_LIMIT_PATTERNS = [
  /billing/i,
  /payment/i,
  /subscription/i,
  /plan.?exhausted/i,
  /quota.?exhausted/i,
  /limit.?reached.*upgrade/i,
  /upgrade.?plan/i,
  /out.?of.?credits/i,
  /no.?remaining/i,
];

export default function (pi: ExtensionAPI) {
  let resumeCount = 0;
  let rateLimitAttempt = 0;
  let config: AutoResumeConfig = { ...DEFAULT_CONFIG };
  let lastResumedMessageId: string | null = null;
  /** Delay of the last scheduled rate-limit wait; used by the exhausted message. */
  let lastRateLimitDelayMs = 0;
  /**
   * The single pending retry for the current failure episode.
   * Set by failure handlers, consumed by agent_settled's timer, cleared by
   * user input (before_agent_start), session boundaries, or abort.
   */
  let pending: PendingRetry | null = null;
  /** Single timer handle — always clearTimeout before re-arming. */
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  // Load config from settings
  const loadConfig = () => {
    try {
      const settingsPath = require("node:path").join(
        process.env.PI_CODING_AGENT_DIR || require("node:os").homedir() + "/.pi/agent",
        "settings.json"
      );
      const fs = require("node:fs");
      if (fs.existsSync(settingsPath)) {
        const settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
        if (settings.autoResume) {
          config = {
            ...DEFAULT_CONFIG,
            ...settings.autoResume,
            rateLimit: {
              ...DEFAULT_CONFIG.rateLimit,
              ...(settings.autoResume.rateLimit || {}),
            },
          };
        }
      }
    } catch {
      // Use defaults
    }
  };

  // Check if error message matches rate limit patterns
  const isRateLimitError = (errorMessage: string): boolean => {
    return RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(errorMessage));
  };

  // Check if error message matches billing/quota exhaustion patterns
  const isBillingLimitError = (errorMessage: string): boolean => {
    return BILLING_LIMIT_PATTERNS.some((pattern) => pattern.test(errorMessage));
  };

  // Calculate delay with exponential backoff
  const calculateDelay = (attempt: number): number => {
    const delay = config.rateLimit.baseDelayMs * Math.pow(2, attempt - 1);
    return Math.min(delay, config.rateLimit.maxDelayMs);
  };

  // Format delay for display
  const formatDelay = (ms: number): string => {
    if (ms < 60000) return `${Math.round(ms / 1000)}s`;
    if (ms < 3600000) return `${Math.round(ms / 60000)}m`;
    return `${Math.round(ms / 3600000 * 10) / 10}h`;
  };

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  /** Cancel any scheduled retry and forget the pending failure. */
  const resetPending = () => {
    clearRetryTimer();
    pending = null;
  };

  /**
   * Record one rate-limit failure: count it (once — dedup against the pending
   * flag so after_provider_response(429) and message_end(error) for the same
   * failure only count/notified once), notify immediately, mark pending.
   * Never sleeps; agent_settled does the scheduling.
   */
  const handleRateLimitFailure = (
    ctx: ExtensionContext,
    retryAfterSeconds: number | null
  ) => {
    // Same failure already recorded (second signal), or budget already spent.
    if (pending && pending.kind !== "resume") return;
    // A pending truncation resume is superseded by this rate-limit failure.
    if (pending?.kind === "resume") {
      resumeCount = Math.max(0, resumeCount - 1);
      lastResumedMessageId = null;
    }

    rateLimitAttempt++;

    if (rateLimitAttempt > config.rateLimit.maxRetries) {
      pending = { kind: "none" };
      if (ctx.hasUI) {
        ctx.ui.notify(
          `自动重试 ${config.rateLimit.maxRetries} 次用尽（最后一次等待 ${formatDelay(
            lastRateLimitDelayMs
          )} 未恢复），请检查配额或 /model 切换`,
          "error"
        );
      }
      return;
    }

    const delayMs =
      retryAfterSeconds && retryAfterSeconds > 0
        ? retryAfterSeconds * 1000
        : calculateDelay(rateLimitAttempt);
    lastRateLimitDelayMs = delayMs;
    pending = { kind: "rateLimit", delayMs, prompt: RATE_LIMIT_FOLLOW_UP };

    if (ctx.hasUI) {
      ctx.ui.notify(
        `限流 (429)，${formatDelay(delayMs)} 后自动重试 (${rateLimitAttempt}/${config.rateLimit.maxRetries})`,
        "warning"
      );
    }
  };

  /**
   * Arm the timer for the pending retry. Registered from agent_settled and
   * returns immediately — the settle event is never blocked.
   */
  const scheduleRetry = (ctx: ExtensionContext, p: PendingRetry) => {
    if (p.kind === "none") return;
    clearRetryTimer(); // single handle: never stack timers
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void (async () => {
        if (pending !== p) return; // cancelled while waiting (user input / shutdown)
        pending = null;
        if (!config.enabled) return;
        if (p.kind === "rateLimit" && !config.rateLimit.enabled) return;
        try {
          // User has taken over (new run / compaction) -> silently abandon.
          if (!ctx.isIdle()) return;
          // NB: sendUserMessage lives on the ExtensionAPI (pi), NOT on the
          // event ctx — ExtensionContext has no message-sending methods.
          await pi.sendUserMessage(p.prompt, { deliverAs: "followUp" });
        } catch (error) {
          if (p.kind === "resume") {
            resumeCount = Math.max(0, resumeCount - 1);
            lastResumedMessageId = null;
          }
          try {
            if (ctx.hasUI) {
              ctx.ui.notify(
                `Auto-retry failed: ${error instanceof Error ? error.message : String(error)}`,
                "error"
              );
            }
          } catch {
            // ctx went stale (reload/session switch) — nothing to report to.
          }
        }
      })();
    }, p.delayMs);
  };

  /** True when a before_agent_start user prompt is one of our own follow-ups. */
  const isOwnFollowUpPrompt = (prompt: string): boolean =>
    prompt === RATE_LIMIT_FOLLOW_UP ||
    prompt === INCOMPLETE_TOOL_CALL_PROMPT ||
    prompt === config.continuePrompt;

  // Reset counters on new session
  pi.on("session_start", async (_event, _ctx) => {
    resetPending();
    resumeCount = 0;
    rateLimitAttempt = 0;
    lastResumedMessageId = null;
    lastRateLimitDelayMs = 0;
    loadConfig();
  });

  // Clear any armed timer when the session goes away (reload / quit / switch).
  // The runner is discarded on reload, but a setTimeout would survive it.
  pi.on("session_shutdown", async (_event, _ctx) => {
    resetPending();
  });

  // Handle HTTP 429 responses (rate limiting).
  // Fork: classify + count + notify + return immediately. No sleep, no isIdle
  // gate — scheduling happens on agent_settled.
  pi.on("after_provider_response", async (event, ctx) => {
    if (!config.enabled || !config.rateLimit.enabled) return;

    if (event.status === 429) {
      const retryAfterHeader = event.headers["retry-after"];
      const parsed = retryAfterHeader ? parseInt(retryAfterHeader, 10) : null;
      handleRateLimitFailure(ctx, parsed !== null && !Number.isNaN(parsed) ? parsed : null);
    }
  });

  // Detect truncated responses and provider errors.
  // Fork: failure paths only set `pending` and return; no sleep, no isIdle gate.
  pi.on("message_end", async (event, ctx) => {
    if (!config.enabled) return;

    const message = event.message;

    // Only process assistant messages
    if (message.role !== "assistant") return;

    // === CASE 1: Token limit (max_tokens) ===
    const isTruncated = message.stopReason === "length";

    // === CASE 2: Incomplete tool call ===
    const lastContent = message.content?.[message.content.length - 1];
    const isIncompleteToolCall =
      lastContent?.type === "toolCall" &&
      (!lastContent.arguments || Object.keys(lastContent.arguments).length === 0);

    // === CASE 3: Provider error (rate limit, billing, etc.) ===
    const isProviderError = message.stopReason === "error" && message.errorMessage;
    const isRateLimit =
      isProviderError && isRateLimitError(message.errorMessage!);
    const isBillingLimit =
      isProviderError && isBillingLimitError(message.errorMessage!);

    // === CASE 4: Context overflow (defer to Pi's built-in compaction) ===
    const isContextOverflow =
      isProviderError &&
      (message.errorMessage?.toLowerCase().includes("context") ||
        message.errorMessage?.toLowerCase().includes("too long") ||
        message.errorMessage?.toLowerCase().includes("prompt is too long") ||
        message.errorMessage?.toLowerCase().includes("maximum context") ||
        message.errorMessage?.toLowerCase().includes("request too large") ||
        message.errorMessage?.toLowerCase().includes("exceeds"));

    // Handle context overflow - let Pi's built-in compaction handle it
    if (isContextOverflow) {
      resetPending(); // compaction owns this — never schedule our retry
      if (ctx.hasUI) {
        ctx.ui.notify("Context overflow detected. Pi will attempt auto-compaction.", "info");
      }
      return;
    }

    // Handle billing limits - these require user action
    if (isBillingLimit) {
      resetPending(); // needs user action — never schedule our retry
      if (ctx.hasUI) {
        ctx.ui.notify(
          `Provider billing/quota limit reached: "${message.errorMessage}"\nPlease upgrade your plan or switch provider with /model`,
          "error"
        );
      }
      return;
    }

    // Handle rate limits from message_end (some providers report here instead of HTTP 429).
    // Dedup: if after_provider_response already recorded this failure, this is a no-op.
    if (isRateLimit) {
      if (!config.rateLimit.enabled) {
        if (ctx.hasUI) {
          ctx.ui.notify(
            `Rate limit detected but rate limit handling is disabled: "${message.errorMessage}"`,
            "warning"
          );
        }
        return;
      }
      handleRateLimitFailure(ctx, null);
      return;
    }

    // A non-error assistant message means the provider responded: any pending
    // rate-limit episode is over (fork: 成功 message_end 清 pending + 清 attempt).
    if (!isProviderError) {
      if (pending?.kind === "resume") {
        // A later message completed cleanly — the truncation needs no resume.
        pending = null;
        resumeCount = Math.max(0, resumeCount - 1);
        lastResumedMessageId = null;
      } else if (pending) {
        pending = null;
      }
      rateLimitAttempt = 0;
    }

    // If not a truncation or incomplete tool call, nothing to do
    if (!isTruncated && !isIncompleteToolCall) {
      return;
    }

    // === Handle token limit / incomplete tool call ===

    // Don't resume if we've hit the limit
    if (resumeCount >= config.maxResumes) {
      if (ctx.hasUI) {
        ctx.ui.notify(
          `Auto-resume limit reached (${config.maxResumes} resumes). Stopping.`,
          "warning"
        );
      }
      // "none" tells agent_settled to schedule nothing and skip the
      // completion notice (otherwise "limit reached" would be followed
      // by a misleading "Auto-resume completed").
      pending = { kind: "none" };
      return;
    }

    // Don't resume the same message twice; don't double-set an already pending resume
    if (lastResumedMessageId === message.timestamp?.toString()) {
      return;
    }
    if (pending?.kind === "resume") {
      return;
    }

    // Fork: increment + notify + set pending, then return at once.
    // The continuation runs from agent_settled's timer (isIdle() is true there).
    resumeCount++;
    lastResumedMessageId = message.timestamp?.toString() ?? null;

    const reason = isTruncated
      ? "token limit (max_tokens)"
      : "incomplete tool call (output truncated)";

    if (ctx.hasUI) {
      ctx.ui.notify(
        `Response truncated (${reason}). Auto-resuming... (${resumeCount}/${config.maxResumes})`,
        "info"
      );
    }

    const prompt = isIncompleteToolCall ? INCOMPLETE_TOOL_CALL_PROMPT : config.continuePrompt;
    pending = { kind: "resume", delayMs: config.delayMs, prompt };
  });

  /**
   * Fork: the scheduling hub.
   * - Runs after `_isAgentRunActive` was cleared, so ctx.isIdle() is true here
   *   (unlike message_end / after_provider_response).
   * - aborted=true (Esc) = user cancelled -> never retry.
   * - pending "none" = failure already reported -> just consume it.
   * - Otherwise arm the timer and return at once (never block settle broadcast).
   * - With nothing pending, a resume chain that finished -> completion notice.
   */
  pi.on("agent_settled", async (event, ctx) => {
    if (event.aborted) {
      resetPending();
      return;
    }

    if (pending && pending.kind !== "none") {
      const p = pending;
      scheduleRetry(ctx, p);
      return;
    }

    if (pending && pending.kind === "none") {
      pending = null;
      return;
    }

    // Log token limit resume completion
    if (resumeCount > 0 && config.enabled) {
      if (ctx.hasUI) {
        ctx.ui.notify(`Auto-resume completed (${resumeCount} continuations)`, "info");
      }
      resumeCount = 0;
      lastResumedMessageId = null;
    }
  });

  // Add system prompt guidance
  // Fork: before_agent_start cancels a pending retry when a GENUINE new user
  // message arrives (the user has taken over). Our own follow-ups are
  // recognized by prompt text and must NOT reset the retry state — otherwise
  // the maxResumes budget would reset on every continuation.
  pi.on("before_agent_start", async (event, _ctx) => {
    const isOwnFollowUp =
      event.messageType === "user" && isOwnFollowUpPrompt(event.prompt);

    if (!isOwnFollowUp) {
      resetPending();
      resumeCount = 0;
      lastResumedMessageId = null;
    }

    if (!config.enabled) return;

    const autoResumeGuidance = `

## Auto-Resume Behavior
When your response is cut off due to token limits, you will receive a continuation message. When this happens:
- Do NOT repeat any content you already wrote
- Continue exactly where you left off
- If you were in the middle of a tool call, complete it
- If you were writing code, continue from the last line
- Keep the same style and format as before
- Be mindful of output length to minimize truncations
`;

    return {
      systemPrompt: event.systemPrompt + autoResumeGuidance,
    };
  });

  const describePending = (): string => {
    if (!pending) return "none";
    if (pending.kind === "none") return "exhausted (no retry scheduled)";
    const when = formatDelay(pending.delayMs);
    return pending.kind === "rateLimit"
      ? `rate-limit retry in ${when}`
      : `truncation resume in ${when}`;
  };

  // Register commands
  pi.registerCommand("auto-resume", {
    description: "Check auto-resume status or configure",
    handler: async (args, ctx) => {
      const subcommand = args.trim().toLowerCase();

      if (subcommand === "status" || subcommand === "") {
        ctx.ui.notify(
          `Auto-Resume Status:\n` +
            `  Enabled: ${config.enabled ? "yes" : "no"}\n` +
            `  Token limit resumes: ${resumeCount}/${config.maxResumes}\n` +
            `  Rate limit attempts: ${rateLimitAttempt}/${config.rateLimit.maxRetries}\n` +
            `  Pending retry: ${describePending()}\n` +
            `  Rate limit handling: ${config.rateLimit.enabled ? "enabled" : "disabled"}\n` +
            `  Delay: ${config.delayMs}ms\n` +
            `  Rate limit base delay: ${formatDelay(config.rateLimit.baseDelayMs)}`,
          "info"
        );
        return;
      }

      if (subcommand === "on" || subcommand === "enable") {
        config.enabled = true;
        ctx.ui.notify("Auto-resume enabled", "info");
        return;
      }

      if (subcommand === "off" || subcommand === "disable") {
        config.enabled = false;
        resetPending();
        ctx.ui.notify("Auto-resume disabled", "info");
        return;
      }

      if (subcommand === "reset") {
        resetPending();
        resumeCount = 0;
        rateLimitAttempt = 0;
        lastResumedMessageId = null;
        lastRateLimitDelayMs = 0;
        ctx.ui.notify("Auto-resume counters reset", "info");
        return;
      }

      ctx.ui.notify(
        "Usage: /auto-resume [status|on|off|reset]",
        "info"
      );
    },
  });
}
