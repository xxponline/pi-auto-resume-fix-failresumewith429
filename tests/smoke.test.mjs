/**
 * Behavior smoke test for the fork — covers implementation-plan §5 items that
 * can be exercised without a live provider (fake pi ExtensionAPI + fake ctx).
 *
 * Run: node tests/smoke.test.mjs
 */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

const require = createRequire(import.meta.url);
const { createJiti } = require("jiti");
const jiti = createJiti(fileURLToPath(import.meta.url));

const EXT_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "auto-resume-on-token-limit.ts"
);

// ---- fake ExtensionAPI -----------------------------------------------------

function makeFakePi() {
  const handlers = new Map(); // event -> [handler]
  const commands = new Map();
  const sentMessages = [];
  const pi = {
    // Mirrors the real ExtensionAPI: sendUserMessage lives on pi, NOT on ctx.
    // (Upstream + first fork revision called ctx.sendUserMessage -> TypeError
    //  at runtime; keeping the mock shape faithful catches that class of bug.)
    async sendUserMessage(text, opts) {
      sentMessages.push({ text, opts });
    },
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const l = handlers.get(event) ?? [];
        const i = l.indexOf(handler);
        if (i !== -1) l.splice(i, 1);
      };
    },
    registerCommand(name, opts) {
      commands.set(name, opts);
    },
    async emit(event, ctx) {
      for (const h of handlers.get(event.type) ?? []) {
        await h(event, ctx);
      }
    },
    handlers,
    commands,
    sentMessages,
  };
  return pi;
}

function makeCtx({ idle = true } = {}) {
  const notifications = [];
  const ctx = {
    hasUI: true,
    ui: {
      notify(msg, level) {
        notifications.push({ msg, level });
      },
    },
    isIdle: () => idle,
    // NOTE: deliberately NO sendUserMessage here — the real ExtensionContext
    // doesn't have it. The extension must call pi.sendUserMessage().
    notifications,
    setIdle(v) {
      ctx.isIdle = () => v;
    },
  };
  return ctx;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(name, cond, detail = "") {
  if (cond) {
    console.log(`  ok  ${name}`);
  } else {
    failures++;
    console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

// ---- load extension with tiny delays via settings.json ---------------------

const fs = require("node:fs");
const os = require("node:os");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-auto-resume-test-"));
fs.mkdirSync(path.join(tmpDir, ".pi", "agent"), { recursive: true });
fs.writeFileSync(
  path.join(tmpDir, ".pi", "agent", "settings.json"),
  JSON.stringify({
    autoResume: {
      enabled: true,
      maxResumes: 3,
      delayMs: 30,
      rateLimit: { enabled: true, maxRetries: 3, baseDelayMs: 50, maxDelayMs: 400 },
    },
  })
);
process.env.PI_CODING_AGENT_DIR = path.join(tmpDir, ".pi", "agent");

const factory = await jiti.import(EXT_PATH, { default: true });

// ===========================================================================
console.log("scenario 1: 429 via after_provider_response — notify now, retry after settle");
{
  const pi = makeFakePi();
  await factory(pi);
  const ctx = makeCtx({ idle: false }); // mid-run: isIdle() === false
  await pi.emit({ type: "session_start" }, ctx);

  await pi.emit({ type: "after_provider_response", status: 429, headers: {} }, ctx);
  check(
    "notification fires immediately (no 60s sleep)",
    ctx.notifications.length === 1 && /限流 \(429\)/.test(ctx.notifications[0].msg),
    JSON.stringify(ctx.notifications)
  );
  check("notification shows attempt 1/3", /\(1\/3\)/.test(ctx.notifications[0]?.msg ?? ""));

  // Handlers above ran mid-run (idle=false) and did not gate on it.
  // At agent_settled pi has cleared _isAgentRunActive -> isIdle() true.
  ctx.setIdle(true);
  await pi.emit({ type: "agent_settled", aborted: false }, ctx);
  check("no message sent at settle time (timer armed only)", pi.sentMessages.length === 0);

  await sleep(80); // baseDelayMs = 50
  check("followUp sent after delay", pi.sentMessages.length === 1, JSON.stringify(pi.sentMessages));
  check(
    "followUp text contains 'previous request was rate limited'",
    /previous request was rate limited/.test(pi.sentMessages[0]?.text ?? "")
  );
  check("deliverAs followUp", pi.sentMessages[0]?.opts?.deliverAs === "followUp");
}

// ===========================================================================
console.log("scenario 2: dedup — 429 + message_end(error) for same failure counts once");
{
  const pi = makeFakePi();
  await factory(pi);
  const ctx = makeCtx({ idle: false });
  await pi.emit({ type: "session_start" }, ctx);

  await pi.emit({ type: "after_provider_response", status: 429, headers: {} }, ctx);
  await pi.emit(
    {
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "429 insufficient_quota",
        content: [],
        timestamp: 111,
      },
    },
    ctx
  );
  check(
    "only one notification for one failure",
    ctx.notifications.length === 1,
    JSON.stringify(ctx.notifications)
  );
  check("attempt still 1/3 (no double count)", /\(1\/3\)/.test(ctx.notifications[0]?.msg ?? ""));
}

// ===========================================================================
console.log("scenario 3: Esc (aborted) never schedules a retry");
{
  const pi = makeFakePi();
  await factory(pi);
  const ctx = makeCtx({ idle: true });
  await pi.emit({ type: "session_start" }, ctx);
  await pi.emit({ type: "after_provider_response", status: 429, headers: {} }, ctx);
  await pi.emit({ type: "agent_settled", aborted: true }, ctx);
  await sleep(80);
  check("no followUp after abort", pi.sentMessages.length === 0, JSON.stringify(pi.sentMessages));
}

// ===========================================================================
console.log("scenario 4: user takes over during wait -> silently abandoned");
{
  const pi = makeFakePi();
  await factory(pi);
  const ctx = makeCtx({ idle: true });
  await pi.emit({ type: "session_start" }, ctx);
  await pi.emit({ type: "after_provider_response", status: 429, headers: {} }, ctx);
  await pi.emit({ type: "agent_settled", aborted: false }, ctx);
  ctx.setIdle(true); // user starts a new run before the timer fires
  ctx.setIdle(false);
  await sleep(80);
  check("no followUp when user took over", pi.sentMessages.length === 0, JSON.stringify(pi.sentMessages));
}

// ===========================================================================
console.log("scenario 5: budget exhaustion -> honest message, no 'Waiting before retry'");
{
  const pi = makeFakePi();
  await factory(pi);
  const ctx = makeCtx({ idle: true });
  await pi.emit({ type: "session_start" }, ctx);

  for (let i = 1; i <= 4; i++) {
    await pi.emit({ type: "after_provider_response", status: 429, headers: {} }, ctx);
    await pi.emit({ type: "agent_settled", aborted: false }, ctx);
    if (i <= 3) {
      check(
        `attempt ${i}/3 notified`,
        new RegExp(`\\(${i}\\/3\\)`).test(ctx.notifications.at(-1)?.msg ?? ""),
        ctx.notifications.at(-1)?.msg
      );
      // Wait for this cycle's followUp to fire before the next failure —
      // in real pi a new 429 implies a new run, i.e. the timer already fired.
      const sent = pi.sentMessages.length;
      const t0 = Date.now();
      while (pi.sentMessages.length === sent && Date.now() - t0 < 500) await sleep(5);
      check(`cycle ${i} followUp fired`, pi.sentMessages.length === sent + 1);
    }
  }
  const last = ctx.notifications.at(-1);
  check("exhausted message is honest", /自动重试 3 次用尽/.test(last?.msg ?? ""), last?.msg);
  check("no fake 'Waiting ... before retry' after exhaustion", !/Waiting .* before retry/.test(last?.msg ?? ""));
  const sendsAfterExhaustion = pi.sentMessages.length;
  await sleep(120);
  check("no further followUp after exhaustion", pi.sentMessages.length === sendsAfterExhaustion);
}

// ===========================================================================
console.log("scenario 6: backoff 60s*2^(n-1) scaled to test config (50/100/200)");
{
  const pi = makeFakePi();
  await factory(pi);
  const ctx = makeCtx({ idle: true });
  await pi.emit({ type: "session_start" }, ctx);

  const stamps = [];
  for (let i = 1; i <= 3; i++) {
    await pi.emit({ type: "after_provider_response", status: 429, headers: {} }, ctx);
    await pi.emit({ type: "agent_settled", aborted: false }, ctx);
    const before = pi.sentMessages.length;
    const t0 = Date.now();
    while (pi.sentMessages.length === before && Date.now() - t0 < 600) await sleep(5);
    stamps.push(Date.now() - t0);
  }  check("delay grows exponentially", stamps[1] > stamps[0] && stamps[2] > stamps[1], JSON.stringify(stamps));
  check("first delay ~50ms", stamps[0] >= 45 && stamps[0] <= 90, String(stamps[0]));
}

// ===========================================================================
console.log("scenario 7: retry-after header respected");
{
  const pi = makeFakePi();
  await factory(pi);
  const ctx = makeCtx({ idle: true });
  await pi.emit({ type: "session_start" }, ctx);
  await pi.emit(
    { type: "after_provider_response", status: 429, headers: { "retry-after": "0" } },
    ctx
  );
  // retry-after "0" -> parsed 0 -> falsy -> falls back to backoff (50ms), not instant
  await pi.emit({ type: "agent_settled", aborted: false }, ctx);
  await sleep(80);
  check("sends after retry-after/backoff path", pi.sentMessages.length === 1);
}

// ===========================================================================
console.log("scenario 8: success message_end clears attempt (next cycle restarts at 1/3)");
{
  const pi = makeFakePi();
  await factory(pi);
  const ctx = makeCtx({ idle: true });
  await pi.emit({ type: "session_start" }, ctx);

  await pi.emit({ type: "after_provider_response", status: 429, headers: {} }, ctx);
  await pi.emit({ type: "agent_settled", aborted: false }, ctx);
  await sleep(80);
  check("first retry sent", pi.sentMessages.length === 1);

  // run succeeds
  ctx.setIdle(true);
  await pi.emit(
    {
      type: "message_end",
      message: { role: "assistant", stopReason: "stop", content: [], timestamp: 222 },
    },
    ctx
  );
  await pi.emit({ type: "agent_settled", aborted: false }, ctx);

  await pi.emit({ type: "after_provider_response", status: 429, headers: {} }, ctx);
  check(
    "attempt restarts at 1/3 after success",
    /\(1\/3\)/.test(ctx.notifications.at(-1)?.msg ?? ""),
    ctx.notifications.at(-1)?.msg
  );
}

// ===========================================================================
console.log("scenario 9: truncation resume works (was dead code upstream)");
{
  const pi = makeFakePi();
  await factory(pi);
  const ctx = makeCtx({ idle: false }); // mid-run isIdle=false — the upstream killer
  await pi.emit({ type: "session_start" }, ctx);

  await pi.emit(
    {
      type: "message_end",
      message: { role: "assistant", stopReason: "length", content: [], timestamp: 333 },
    },
    ctx
  );
  check("truncation notified immediately", /Response truncated/.test(ctx.notifications.at(-1)?.msg ?? ""), JSON.stringify(ctx.notifications));
  ctx.setIdle(true); // run has settled -> isIdle() true again
  await pi.emit({ type: "agent_settled", aborted: false }, ctx);
  await sleep(60); // delayMs = 30
  check("continuation followUp sent after settle", pi.sentMessages.length === 1, JSON.stringify(pi.sentMessages));
}

// ===========================================================================
console.log("scenario 10: maxResumes budget honored across own follow-ups");
{
  const pi = makeFakePi();
  await factory(pi);
  const ctx = makeCtx({ idle: false });
  await pi.emit({ type: "session_start" }, ctx);

  // maxResumes = 3 (test config)
  for (let i = 1; i <= 5; i++) {
    await pi.emit(
      {
        type: "message_end",
        message: { role: "assistant", stopReason: "length", content: [], timestamp: 1000 + i },
      },
      ctx
    );
    if (i <= 3) {
      ctx.setIdle(true);
      await pi.emit({ type: "agent_settled", aborted: false }, ctx);
      const sent = pi.sentMessages.length;
      const t0 = Date.now();
      while (pi.sentMessages.length === sent && Date.now() - t0 < 500) await sleep(5);
      check(`resume #${i} sent`, pi.sentMessages.length === sent + 1, String(pi.sentMessages.length));
      ctx.setIdle(false); // own followUp run is active again
      // simulate our own followUp run: before_agent_start with our prompt
      await pi.emit(
        { type: "before_agent_start", messageType: "user", prompt: pi.sentMessages.at(-1).text, systemPrompt: "SP" },
        ctx
      );
    } else {
      ctx.setIdle(true);
      await pi.emit({ type: "agent_settled", aborted: false }, ctx);
    }
  }
  check(
    "budget exhausted notice",
    /Auto-resume limit reached \(3 resumes\)/.test(ctx.notifications.at(-1)?.msg ?? ""),
    ctx.notifications.at(-1)?.msg
  );
  const sent = pi.sentMessages.length;
  await sleep(60);
  check("no resume beyond budget", pi.sentMessages.length === sent);
}

// ===========================================================================
console.log("scenario 11: genuine user input cancels pending retry");
{
  const pi = makeFakePi();
  await factory(pi);
  const ctx = makeCtx({ idle: true });
  await pi.emit({ type: "session_start" }, ctx);
  await pi.emit({ type: "after_provider_response", status: 429, headers: {} }, ctx);
  await pi.emit({ type: "agent_settled", aborted: false }, ctx);
  // user submits a new prompt before timer fires
  await pi.emit(
    { type: "before_agent_start", messageType: "user", prompt: "hello, different task", systemPrompt: "SP" },
    ctx
  );
  await sleep(80);
  check("pending retry cancelled by user input", pi.sentMessages.length === 0, JSON.stringify(pi.sentMessages));
}

// ===========================================================================
console.log("scenario 12: billing error never retries");
{
  const pi = makeFakePi();
  await factory(pi);
  const ctx = makeCtx({ idle: true });
  await pi.emit({ type: "session_start" }, ctx);
  await pi.emit({ type: "after_provider_response", status: 429, headers: {} }, ctx);
  await pi.emit(
    {
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "billing hard limit reached, upgrade plan",
        content: [],
        timestamp: 444,
      },
    },
    ctx
  );
  await pi.emit({ type: "agent_settled", aborted: false }, ctx);
  await sleep(80);
  check("billing red-bar shown", /billing\/quota limit reached/.test(ctx.notifications.at(-1)?.msg ?? ""), JSON.stringify(ctx.notifications));
  check("no retry after billing", pi.sentMessages.length === 0);
}

// ===========================================================================
console.log("scenario 13: /auto-resume status shows counters");
{
  const pi = makeFakePi();
  await factory(pi);
  const ctx = makeCtx({ idle: true });
  await pi.emit({ type: "session_start" }, ctx);
  await pi.emit({ type: "after_provider_response", status: 429, headers: {} }, ctx);
  const cmd = pi.commands.get("auto-resume");
  await cmd.handler("status", ctx);
  const out = ctx.notifications.at(-1)?.msg ?? "";
  check("status shows rate limit attempts 1/3", /Rate limit attempts: 1\/3/.test(out), out);
  check("status shows pending retry", /Pending retry: rate-limit retry/.test(out), out);
}

// ===========================================================================
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
