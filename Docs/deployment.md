# 部署方案：pi-auto-resume-xxp 上线与回滚

> 状态：**已部署（待重启 pi 后验证）**。执行时间 2026-12-04，对应仓库 commit `305b363`。
> 前置：`Docs/implementation-plan.md` §3 实现已完成并通过 `tests/smoke.test.mjs`（13 场景全绿），
> 代码见仓库 commit `305b363`。

---

## 0. 部署模型

| 项 | 内容 |
|---|---|
| 部署方式 | 手工拷贝到 `~/.pi/agent/extensions/`（pi auto-discovery，方案 §4.1） |
| 生效时机 | 下次启动 pi（扩展在启动时加载） |
| 防双份 | 必须同时移除 `settings.json` 中的 `"npm:pi-auto-resume"`（方案 §4.2） |
| 配置兼容 | `autoResume` 配置键不变，fork 读同一份 settings，无需迁移 |
| Rust 侧 | 零改动；原生 pi 与 pi-shell-rs 同时生效 |

**为什么必须两步同时做**：只拷贝不删 npm 包 → 两份扩展各自注册 handler：
双通知、`/auto-resume` 命令注册冲突、systemPrompt 注入两遍、两套计数器互踩。

---

## 1. 环境基线（部署前记录）

```bash
# 1.1 确认当前只有 npm 版在生效、extensions 目录干净
ls ~/.pi/agent/extensions/            # 期望：不存在或不含 auto-resume-on-token-limit.ts
grep -n "pi-auto-resume" ~/.pi/agent/settings.json   # 期望：packages 中有 "npm:pi-auto-resume"

# 1.2 确认 npm 安装副本存在（回滚参照物）
ls ~/.pi/agent/npm/node_modules/pi-auto-resume/

# 1.3 确认 fork 代码测试通过
cd /Users/b.f.peng/Documents/Projects/pi-auto-resume-xxp
git log --oneline -1     # 305b363 fix: 重试时机迁移到 agent_settled...
node tests/smoke.test.mjs # ALL PASS
```

## 2. 部署步骤

### 2.1 备份（回滚依赖）

```bash
cp ~/.pi/agent/settings.json ~/.pi/agent/settings.json.pre-fork-bak
```

### 2.2 放置 fork 扩展

```bash
mkdir -p ~/.pi/agent/extensions
cp /Users/b.f.peng/Documents/Projects/pi-auto-resume-xxp/auto-resume-on-token-limit.ts \
   ~/.pi/agent/extensions/auto-resume-on-token-limit.ts
```

### 2.3 移除 npm 包（防双份加载）

编辑 `~/.pi/agent/settings.json`，从 `packages` 数组删除一行：

```diff
  "packages": [
    "npm:pi-agent-browser-native",
    "npm:pi-setup-custom-providers",
    "npm:pi-token-speed",
-   "npm:pi-auto-resume",
    "npm:pi-continue"
  ],
```

- JSON 语法必须保持有效：`node -e "JSON.parse(require('fs').readFileSync(process.env.HOME+'/.pi/agent/settings.json','utf8')); console.log('settings.json OK')"`
- **不要动** `autoResume` 相关配置（本机当前无该键 → fork 走内置默认值，与 npm 版行为一致）
- `extensionChangelogVersions` 里没有 pi-auto-resume 的条目，无需清理

### 2.4 重启 pi

扩展只在启动时加载，重启前改动不生效。

## 3. 部署后验证（对应方案 §5）

### 3.1 启动即验（无需真实 429）

| # | 检查 | 期望 |
|---|---|---|
| a | 启动 pi，无扩展加载错误 | 无红色扩展错误横幅 |
| b | `/auto-resume status` | 显示 `Rate limit attempts: 0/3`、`Pending retry: none`（新增字段说明 fork 已加载；npm 版无 `Pending retry` 字段） |
| c | 任意对话一轮 | systemPrompt 只注入一段 `## Auto-Resume Behavior`（`/system-prompt` 或观察无重复段落） |
| d | `grep -c pi-auto-resume ~/.pi/agent/settings.json` | 0（npm 包已移除） |

**b 项是版本指纹**：`Pending retry:` 行只在 fork 中存在，可一眼区分加载的是哪份。

### 3.2 真实故障验证（需抓到一次真实 429，或用 mock provider）

| # | 场景 | 期望（方案 §5） |
|---|---|---|
| 1 | 触发真实 429 | 通知**立即**出现，UI 不卡顿，无 60s 静默 |
| 2 | settle 后观察 transcript | 约 60s 后出现自动 followUp（文案含 `previous request was rate limited`） |
| 3 | 连续 429 三次 | `1/3 → 2/3 → 3/3`，退避 60s → 120s → 240s |
| 4 | 第 4 次仍 429 | 红条 `自动重试 3 次用尽…`，不再出现 `Waiting before retry` |
| 5 | 429 后恢复成功 | 下轮成功后 attempt 清零，再次 429 从 `1/3` 起 |
| 6 | 等待期内手动发消息 | 静默放弃重试，不打断用户 |
| 7 | 等待期内按 Esc | 不调度重试 |
| 8 | `stopReason=length` 截断 | 约 1s（`delayMs`）后自动续写 |
| 9 | 真 billing 错误 | 仍走红条，不重试 |
| 10 | pi-shell-rs 侧 | 行为一致（核心侧扩展，Rust 零改动） |
| 12 | 重启 pi | 无加载错误、无重复通知 |

> #1-#7、#9 的逻辑已被 `tests/smoke.test.mjs` 离线覆盖；此处为实机端到端确认。
> 事件流归档可参考 pi-shell-rs `Docs/probe-usage.md`。

## 4. 回滚（任一步即可止血，两步都做才彻底）

```bash
# 4.1 还原 settings.json
cp ~/.pi/agent/settings.json.pre-fork-bak ~/.pi/agent/settings.json

# 4.2 删除 fork 扩展文件
rm ~/.pi/agent/extensions/auto-resume-on-token-limit.ts

# 4.3 重启 pi（回到 npm:pi-auto-resume 生效的原始状态）
```

回滚后基线：`packages` 含 `"npm:pi-auto-resume"`、extensions 目录无该文件 → 与部署前完全一致。

## 5. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 拷贝了扩展但忘记删 npm 包 → 双份加载 | §2.3 的 JSON 校验命令 + §3.1-d 的 grep 检查；症状（双通知/命令冲突）出现即回滚 |
| settings.json 改坏导致 pi 起不来 | §2.1 先备份；JSON.parse 校验；`settings.json.pre-fork-bak` 保留 |
| fork 扩展有未测出的 bug | §4 三步回滚；npm 副本始终留在 `node_modules` 未动 |
| 后续上游有修复想合并 | `git remote add upstream https://github.com/kasaiarashi/pi-auto-resume.git`（已配置为 `upstream`），`git fetch upstream` 后手动 merge |
| 扩展文件与仓库版本漂移 | 每次改仓库代码后重新执行 §2.2 拷贝；可用 `diff` 核对两份文件一致 |

## 6. 执行清单

- [x] §2.1 备份 settings.json → `settings.json.pre-fork-bak`
- [x] §2.2 拷贝扩展到 `~/.pi/agent/extensions/`（与仓库文件 diff 一致）
- [x] §2.3 删除 npm 包 + JSON 校验（`grep -c pi-auto-resume` = 0）
- [ ] §2.4 重启 pi（待用户执行）
- [ ] §3.1 a-d 启动即验（依赖重启）
- [ ] §3.2 真实 429 场景 1-10、12 逐项过
- [ ] 全部通过后：本文件状态改为「已部署并验证」，commit + push
