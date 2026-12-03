# pi-auto-resume fork 实施方案（429 假重试修复）

> 状态：设计已定稿，待实施。
> 起因：`Warning: Rate limited (429). Waiting 1m before retry... (1/3)` 承诺的重试从不发生，
> 白等 60s 后直接失败。根因诊断与本方案的完整推导见本文"背景"一节。

---

## 0. 结论摘要

| 项 | 内容 |
|---|---|
| 目标 | 让"1m × 3 次"的 429 重试**真正执行**，且通知不再撒谎 |
| 方案 | R2：fork 原扩展到本仓库，重试时机从"事件处理器内 sleep"改为"agent_settled 后调度" |
| 生效范围 | 核心侧扩展，**原生 pi 与 pi-shell-rs 同时生效**，Rust 零改动 |
| 关键约束 | pi 核心的 NON_RETRYABLE 模式表不可配置；扩展内 `ctx.isIdle()` 在 run 活跃期恒为 false |

---

## 1. 背景：根因诊断（已验证，含证据位置）

### 1.1 事实链

真实错误文案（会话归档实测）：

```
429: {"message":"Allocated quota exceeded, please increase your quota limit.
     ...model-studio/error-code#token-limit",
     "type":"insufficient_quota","code":"insufficient_quota"}
```

这是**千问（DashScope）的临时限流**，被上游报成了配额类文案。三方对它的处理：

```
真实世界:  千问临时限流 (TPM/RPM)，等 1 分钟即可恢复
   |
   v
pi 核心:   错误文本命中 NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN
           (insufficient_quota / quota exceeded 均在表内)
           => isRetryableAssistantError() = false
           => _prepareRetry() 根本不进 -> 0 次重试
           （该模式表硬编码在 pi-ai，settings.retry 只有
             enabled/maxRetries/baseDelayMs，不可配置）
   |
   v
原扩展:    错误文本命中 RATE_LIMIT_PATTERNS -> 判为限流（分类正确）
           => notify "Waiting 1m before retry (1/3)"
           => await sleep(60s)
           => ctx.isIdle() -> false -> followUp 重试从不执行（死代码）
   |
   v
结果:      UI 白等 60s，承诺落空，run 直接失败
```

### 1.2 两个独立缺陷

**缺陷 A：`ctx.isIdle()` 门禁恒为 false（死代码）**

- `isIdle() = !_isAgentRunActive && !isCompacting`（pi `agent-session.js`）
- `_isAgentRunActive` 仅在 `_startRun` 置 true、`_emitAgentSettled` 置 false
- `message_end` / `after_provider_response` 都在 run 活跃期触发
  => 扩展里所有 `if (ctx.isIdle())` 分支永不进入
- **同根问题**：`stopReason=length` 截断续写、不完整 toolCall 续写路径同样依赖
  `ctx.isIdle()`，同样是死代码——fork 必须一并修复

**缺陷 B：sleep 在 await 链上，阻塞核心**

- `after_provider_response` 的 60s sleep 被 `retryProviderRequest` 的
  catch 中 `await options.onErrorResponse(...)` 卡住 -> 错误传播延迟 60s
- `message_end` 的 sleep 被 `runner.emit()` 逐 handler await -> 事件流与
  会话持久化被卡 60s
- 期间 UI 全程无响应，且核心自己的 2s 指数退避排在后面被拖慢

### 1.3 为什么必须 fork（而不是配置）

1. pi 核心 NON_RETRYABLE 表**不可配置**，无法让核心对这条错误重试
2. 原扩展的重试执行路径是死代码，且 sleep 位置错误，**无法用配置修复**
3. `npm:pi-auto-resume` 是第三方包（kasaiarashi/pi-auto-resume），改
   `node_modules` 会被升级覆盖

---

## 2. 仓库建立（第一步，必须先做）

**目标目录当前为空、非 git 仓库。** 按以下步骤在本目录获取扩展代码并建立新仓库：

### 2.1 获取扩展源码（二选一，推荐 A）

**方式 A：克隆上游（保留 git 历史，便于对照与后续合并）**

```bash
cd /Users/b.f.peng/Documents/Projects
git clone https://github.com/kasaiarashi/pi-auto-resume.git pi-auto-resume-xxp-tmp
# 把内容移入已建好的 pi-auto-resume-xxp（保留上游 remote 以便 diff）
mv pi-auto-resume-xxp-tmp/* pi-auto-resume-xxp-tmp/.git pi-auto-resume-xxp/
rmdir pi-auto-resume-xxp-tmp
cd pi-auto-resume-xxp
git remote rename origin upstream
```

**方式 B：从本机已安装副本拷贝（离线可用，无历史）**

```bash
cp -R ~/.pi/agent/npm/node_modules/pi-auto-resume/. \
      /Users/b.f.peng/Documents/Projects/pi-auto-resume-xxp/
cd /Users/b.f.peng/Documents/Projects/pi-auto-resume-xxp
git init
```

> 已安装副本路径：`~/.pi/agent/npm/node_modules/pi-auto-resume/`
> 核心文件：`auto-resume-on-token-limit.ts`（约 470 行，唯一实现文件）
> 对照基准：`package.json` 的 `pi.extensions: ["./auto-resume-on-token-limit.ts"]`

### 2.2 建立新仓库

```bash
cd /Users/b.f.peng/Documents/Projects/pi-auto-resume-xxp
git init                                    # 方式 B 时
git checkout -b main
# 添加你自己的远端（fork 后的地址，占位）：
# git remote add origin git@github.com:<you>/pi-auto-resume-xxp.git
git add -A && git commit -m "chore: 导入 pi-auto-resume 上游基线"
```

`.gitignore` 至少包含：`node_modules/`、`*.log`。

### 2.3 仓库结构（目标）

```
pi-auto-resume-xxp/
├── Docs/
│   └── implementation-plan.md      ← 本文档
├── auto-resume-on-token-limit.ts   ← fork 实施的唯一改动文件
├── package.json                    ← pi.extensions 指向保持不变
├── README.md                       ← 补一节"fork 差异"（实施时写）
├── LICENSE                         ← 上游 MIT，保留署名
└── upstream -> ...                 ← 无实际文件，仅 git remote 名
```

---

## 3. Fork 实施设计

### 3.1 核心设计：重试时机迁移

```
现状（错误）:                          目标（正确）:

after_provider_response(429)           after_provider_response(429)
  -> notify + sleep(60s) 阻塞            -> notify + 置 pending 标志
  -> isIdle()=false 放弃                 -> 立即返回（不 sleep）
message_end(error)                     message_end(error + 限流模式匹配)
  -> 同上再来一遍(双计数)                 -> notify(与 429 去重) + 置 pending
                                         -> 立即返回
                                       agent_settled(aborted=false, pending=true)
                                         -> 注册 setTimeout(delayMs)
                                         -> handler 立即返回（不阻塞 settle）
                                         ... 60s 后（handler 之外）...
                                         -> ctx.isIdle()?
                                              是 -> sendUserMessage(followUp)
                                                   -> attempt++，清 pending
                                              否 -> 用户已接手 -> 静默放弃
```

**关键机制依据（pi 源码已验证）：**

- `agent_settled` handler 执行时 `_isAgentRunActive` 已置 false
  => handler 内 `ctx.isIdle()` 为 **true**（与前两条路径相反）
- `prompt()` 检查 `_isEmittingAgentSettled`：settle 期间调用会被压入
  `_deferredSettledActions`，settle 结束后**安全执行，不会丢**
  => 即使未来有人在 settle handler 里直接 sendUserMessage 也是安全的；
  本方案仍选择 `setTimeout` 外置，理由：不阻塞 settle 事件广播与
  `_resolveIdleWaitIfIdle()`，TUI/RPC 侧 60s 内保持响应

### 3.2 事件职责重划

| 事件 | 现状 | fork 后 |
|---|---|---|
| `after_provider_response` (status=429) | notify + **sleep 60s** + isIdle 门禁 | notify + 置 `pending429=true`、记录 retryAfter，**立即返回** |
| `message_end` (stopReason=error) | 再计数一次 + **sleep** + isIdle 门禁 | 判限流模式 → 置 pending（与 429 **去重**，同 run 只发一条通知），**立即返回** |
| `message_end` (stopReason=length / 不完整 toolCall) | sleep + isIdle 门禁（死代码） | 置 `pendingResume=true`，**立即返回** |
| `agent_settled` | 仅清零计数器 | **调度中枢**：按 pending 类型注册 timer（429 用 `baseDelayMs`，截断用 `delayMs`），到期后 isIdle 检查 → 发 followUp |
| `agent_settled` (aborted=true) | — | **不调度**（用户按 Esc 中止 = 不要重试） |
| 成功 `message_end`（assistant 非 error） | 无 | 清 pending + 清 attempt（成功一轮即复位） |
| `session_start` | 清零 | 保留：全部状态复位 |
| `before_agent_start` | 清 resumeCount | 保留：新用户输入清 pending（上一轮的待重试作废） |

### 3.3 计数与预算（配置键保持兼容）

沿用原配置结构，`settings.json` 无需新增键：

```jsonc
{
  "autoResume": {
    "enabled": true,
    "maxResumes": 5,              // 截断续写预算（原语义）
    "delayMs": 1000,              // 截断续写等待
    "rateLimit": {
      "enabled": true,
      "maxRetries": 3,            // 429 重试预算：attempt 从 1 起，>3 报用尽
      "baseDelayMs": 60000,       // 退避：60s * 2^(attempt-1)，上限 maxDelayMs
      "maxDelayMs": 3600000
    }
  }
}
```

- **attempt 生命周期**：置位时 ++，成功 message_end / session_start 清零
- **用尽后的诚实文案**：`自动重试 N 次用尽（最后一次等待 Xs 未恢复），请检查配额或 /model 切换` —— 不再出现"Waiting ... before retry"后无下文
- **修复双计数**（原缺陷 C）：429 与 message_end 对**同一次失败**只计 1 次
  （实现：pending 标志去重，而不是两个 handler 各自 ++）

### 3.4 分类表调整

- `RATE_LIMIT_PATTERNS`：**保留** `insufficient_quota` / `quota exceeded` 等
  ——本 fork 的事实立场：这类文案在当前 provider 上是临时限流，按限流处理
- `BILLING_LIMIT_PATTERNS`：不动（真正 billing 类文案仍走"请升级/切换"红条）
- 新增判定优先级保持原序：context overflow → billing → rate limit → 截断
- **已知边界**：若某 provider 的 `insufficient_quota` 真是配额用尽，本 fork 会
  白重试 3 次（共约 60+120+240s）后停手并诚实报错——可接受的代价，文档记录

### 3.5 通知去重规则

同一次 run 内：`after_provider_response(429)` 与 `message_end(error)` 属于
同一次失败 → 只发**一条**通知（首个到达者发，后续置位不发）。
文案统一为：

```
限流 (429)，{delay} 后自动重试 (attempt/3)
```

### 3.6 timer 与并发防护

- 单一 `retryTimer` 句柄：新调度前 `clearTimeout` 旧的（防止 429 连发叠 timer）
- 到期回调内**再次检查** `ctx.isIdle()`：false（用户已发新消息/新 run 在跑）
  → 清 pending 静默放弃，不打断用户
- `session_start` / `before_agent_start` 时 `clearTimeout` + 清标志
- 扩展卸载（reload）：利用 handler 返回的 `unsubscribe()` 前先清 timer
  （原扩展未保存 `pi.on()` 返回值，fork 中保存并在 `session_start` 复位）

---

## 4. 部署与切换

### 4.1 放置 fork 扩展（auto-discovery）

```bash
cp /Users/b.f.peng/Documents/Projects/pi-auto-resume-xxp/auto-resume-on-token-limit.ts \
   ~/.pi/agent/extensions/auto-resume-on-token-limit.ts
```

> `~/.pi/agent/extensions/` 下的文件会被 pi 自动发现
> （原扩展文件头注释明确写了此安装方式）。

### 4.2 移除 npm 包（必须，防双份加载）

编辑 `~/.pi/agent/settings.json`，从 `packages` 数组删除：

```diff
  "packages": [
    "npm:pi-agent-browser-native",
    "npm:pi-setup-custom-providers",
    "npm:pi-token-speed",
-   "npm:pi-auto-resume",
    "npm:pi-continue"
  ],
```

不移除的后果：双份 handler 各自 notify（双通知）、`/auto-resume` 命令注册冲突、
systemPrompt 段落注入两次、两套计数器互相踩。

`autoResume` 配置键保留不动——fork 读同一份配置，平滑接管。

### 4.3 可选：走 pi 包安装（替代 4.1/4.2 的手工拷贝）

仓库推到自己的远端后：

```bash
pi install git:github.com:<you>/pi-auto-resume-xxp
# 然后仍需执行 4.2 移除 npm:pi-auto-resume
```

---

## 5. 验证清单

实施后逐项验证（参考 pi-shell-rs `Docs/probe-usage.md` 可抓事件流归档）：

| # | 场景 | 期望 |
|---|---|---|
| 1 | 触发一次真实 429 | 通知**立即**出现，UI 不卡顿；无 60s 静默 |
| 2 | 429 后观察 transcript | settle 后约 60s 出现自动 followUp（新 user 条目，文案含 "previous request was rate limited"） |
| 3 | 连续 429 三次 | attempt 显示 1/3 → 2/3 → 3/3，退避 60s → 120s → 240s |
| 4 | 第 4 次仍 429 | 诚实红条"自动重试 3 次用尽"，不再出现 "Waiting before retry" |
| 5 | 429 后恢复成功 | 下一轮成功 message_end 清 attempt；再次 429 从 1/3 重新计 |
| 6 | 429 等待期内用户手动发消息 | 到期回调 isIdle=false → 静默放弃，不打断用户 |
| 7 | 等待期内按 Esc 中止 | aborted=true 不调度重试 |
| 8 | `stopReason=length` 截断 | 60s(原 delayMs=1s) 内自动续写（原为死代码，现应生效） |
| 9 | 真 billing 错误（如 "billing hard limit"） | 仍走 BILLING 分支红条，不重试 |
| 10 | 原生 pi 与 pi-shell-rs | 两边行为一致（核心侧扩展，Rust 零改动） |
| 11 | `/auto-resume status` | 计数、开关、预算显示正常 |
| 12 | 移除 npm 包后重启 pi | 无扩展加载错误、无重复通知 |

---

## 6. 回滚

1. `settings.json` 的 `packages` 加回 `"npm:pi-auto-resume"`
2. 删除 `~/.pi/agent/extensions/auto-resume-on-token-limit.ts`
3. 重启 pi

---

## 7. 风险与开放问题

| 风险 | 缓解 |
|---|---|
| 上游 npm 包升级不会带来修复 | 已通过移除 packages 解耦；上游有价值改动可 `git fetch upstream` 手动合并 |
| followUp 文案会写进 transcript，模型能看到"上一请求被限流" | 保留原行为（原扩展同款文案），对模型是有效上下文 |
| 真配额用尽时白等 3 轮（共 ~7min） | 第 3 节 3.4 已记录为已知边界；用尽文案诚实 |
| DashScope 若未来改文案（去掉 insufficient_quota） | 核心会重新判定为 RETRYABLE 自动接管 2s 退避重试，本 fork 的 pending 置位仍会触发 settle 调度——两层叠加但不冲突（成功即清 pending） |
| `before_agent_start` 清 pending 可能吞掉"失败后用户恰好输入"的场景 | 该场景下用户已主动接管，放弃自动重试是正确语义 |

---

## 8. 实施步骤总览（供 /opsx-apply 或手工执行）

1. §2 建仓库：获取上游代码 → git init/clone → 基线 commit
2. §3 改 `auto-resume-on-token-limit.ts`：事件职责重划（3.2）+ 计数（3.3）
   + 去重（3.5）+ timer 防护（3.6）
3. §5 验证清单 1-12 逐项过（真实 429 需抓到一次，或用 provider mock）
4. §4 部署：拷 extensions + 移除 npm 包
5. README 补"fork 差异"节，commit + push 到自己的远端
