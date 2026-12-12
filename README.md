# Codex Subagent Plugin for Antigravity

> Async-by-default OpenAI Codex CLI MCP server for Antigravity, paired with an active push-notification Sidecar (`codex-notifier`) — zero polling required.

一个为 **Google Antigravity** 打造的 **OpenAI Codex CLI** 子代理插件：通过**默认异步后台执行 + Sidecar 主动消息推送**架构，将原本只能长阻塞或持续轮询的 Codex MCP 调用，升级为任务完成后自动唤醒母代理会话的异步协作模式。

---

## 核心特性 / Features

- **默认异步后台执行（Async by Default）**
  - `codex`、`codex_reply`、`codex_review` 默认以 `async: true` 模式运行，立即返回 `job_id`。
  - 使用独立 `detached` 进程（`scripts/job-runner.mjs`）托管任务生命周期，即使 MCP 服务重连或刷新也不会中断正在执行的 Codex 任务。
- **Sidecar 主动推送唤醒（Active Push via Sidecar, Zero Polling）**
  - 内置 `codex-notifier` Sidecar 持续监听 `outbox/` 队列，任务完成、失败、超时或取消后，自动通过 `agentapi send-message` 将结果摘要、`session_id`、耗时与 token 用量推送回原会话。
  - 支持服务重启未完成事件自动恢复（`processing/` -> `outbox/`）及最多 5 次指数退避重试。
- **完整的任务治理工具（Job Inspection & Cancellation）**
  - 提供 `codex_job_status`（按需拉取完整未截断输出或查看近期任务列表）与 `codex_job_cancel`（通过 `.cancel` 哨兵 + 进程树终止实现跨平台可靠取消）。
- **双模型协作协议（`rules/AGENTS.md`）**
  - Gemini 负责规划和验收，在宿主机处理网络或凭据操作。Codex 在沙箱内改代码、跑测试。Gemini 按任务难度分档设置 `reasoning_effort`，默认使用 `medium`。
  - 任务首行写入 `[CODEX_ORCHESTRATOR=OFF]`，配合 Codex 全局规则避免嵌套委派，要求回报不超过 15 行。异步任务由 Sidecar 主动推送结果，全程零轮询。
- **同步向后兼容（Sync Fallback）**
  - 传入 `async: false` 即可退回阻塞式同步执行；`mcp_config.json` 已预配 `timeoutSeconds: 1800` 并支持 `notifications/cancelled` 协议取消。
- **跨平台零硬编码路径（Zero Hardcoded Paths）**
  - 全面使用 `${PLUGIN_ROOT}` 与 `${PLUGIN_DATA}`，自动探测 Windows / macOS / Linux 上的 `codex` 与 `ANTIGRAVITY_AGENTAPI_EXE`。

---

## 工作原理 / Architecture

```text
Antigravity Parent Agent
   │ call_mcp_tool(codex-subagent, codex / codex_reply / codex_review,
   │               { notify_conversation_id: "<Conversation ID>", label: "..." })
   ▼
scripts/server.mjs (MCP Server, v2.1.0)
   │ 1. Writes jobs/<job_id>.spec.json & initial jobs/<job_id>.json
   │ 2. Spawns detached `node scripts/job-runner.mjs <job_id>`
   │ 3. Checks sidecar-status.json heartbeat and returns immediately (<100ms)
   ▼
scripts/job-runner.mjs (Detached Background Worker)
   │ 1. Runs local `codex` CLI (JSONL streaming + fallback last-message file)
   │ 2. Writes full output to jobs/<job_id>.output.md & final jobs/<job_id>.json
   │ 3. Atomically writes notification event to outbox/<ts>-<job_id>.json
   ▼
sidecars/codex-notifier/notifier.mjs (Global Plugin Sidecar)
   │ 1. Maintains 15s heartbeat in sidecar-status.json
   │ 2. Watches outbox/ (fs.watch + 1s fallback scan), claims event atomically
   │ 3. Calls `agentapi send-message` back to notify_conversation_id (retries w/ backoff)
   │ 4. Archives event to delivered/ and writes jobs/<job_id>.notify.json
   ▼
Antigravity Parent Agent wakes up automatically with the push notification (zero polling)
```

---

## 前置要求 / Prerequisites

1. **Google Antigravity App**（Sidecar 主动推送能力依赖 Antigravity App 的全局 Sidecar 运行环境与 `agentapi`）
2. **Node.js 18+**（`node` 在 `PATH` 中可用）
3. **OpenAI Codex CLI**（已安装 `codex` 并完成登录认证，可通过 `codex --version` 正常执行）

---

## 安装方式 / Installation

### 方式 1：通过 Antigravity CLI 从 GitHub 安装

```bash
agy plugin install https://github.com/AntaresCorn/agy-codex-subagent-plugin
```

### 方式 2：克隆后使用内置安装脚本安装

```bash
git clone https://github.com/AntaresCorn/agy-codex-subagent-plugin.git
cd agy-codex-subagent-plugin
node scripts/install.mjs
```

默认安装到 `~/.gemini/config/plugins/codex-subagent`。如需指定目录，可传入 `--target <path>`。

> **安装后提示**：安装完成后请重启或重载 **Antigravity App**，以加载插件提供的 MCP Server、Rules 与 `codex-subagent/codex-notifier` Sidecar。若之前曾手动配置过独立的 `codex-subagent` 全局 MCP，请从 `~/.gemini/config/mcp_config.json` 中移除旧条目以避免名称冲突。

---

## 配套规则说明 / Rules & Codex Global Config

1. **Antigravity 插件规则** [`rules/AGENTS.md`](rules/AGENTS.md) 在插件安装或重载时自动加载，指导 Gemini 如何派发任务、接收推送和核验结果。
2. **Codex CLI 全局规则** [`examples/codex-AGENTS.md`](examples/codex-AGENTS.md) 是 `~/.codex/AGENTS.md` 的参考备份。它放在 `rules/` 之外，避免 Antigravity 将 Codex 的执行规则自动加载给 Gemini。

启用这份全局规则后，Gemini 在任务首行写入 `[CODEX_ORCHESTRATOR=OFF]` 时，Codex 会停止向下委派，按调用方的 `Output Style` 精简回报。独立使用 Codex 时，默认允许子代理协作。

在仓库根目录任选一组命令应用全局规则。命令会覆盖现有的 `~/.codex/AGENTS.md`，如有自定义规则，请先备份或手动合并。

**Bash**

```bash
mkdir -p "$HOME/.codex"
cp examples/codex-AGENTS.md "$HOME/.codex/AGENTS.md"
```

**PowerShell**

```powershell
New-Item -ItemType Directory -Force -Path "$HOME/.codex" | Out-Null
Copy-Item -LiteralPath ./examples/codex-AGENTS.md -Destination "$HOME/.codex/AGENTS.md"
```

---

## 工具与参数说明 / Tools Reference

### 工具列表

| 工具名 | 用途 | 默认模式 |
| :--- | :--- | :--- |
| `codex` | 发起新的 Codex 任务（支持指定 `cwd`、`sandbox`、`model`、`reasoning_effort` 等） | 异步（`async: true`） |
| `codex_reply` | 使用 `session_id` 继续已有 Codex 会话的多轮对话 | 异步（`async: true`） |
| `codex_review` | 对 Git 仓库运行 `codex exec review` 代码审查 | 异步（`async: true`） |
| `codex_job_status` | 按 `job_id` 读取完整输出，或列出近期后台任务（禁止用于循环轮询） | 同步查询 |
| `codex_job_cancel` | 取消运行中的后台任务并终止其子进程树 | 同步控制 |

### 异步与推送关键参数

| 参数 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `async` | `boolean` | `true` | 是否以独立后台进程异步执行；传 `false` 可显式切换为阻塞同步调用 |
| `notify_conversation_id` | `string` | — | 接收推送通知的当前 Antigravity 会话 ID（**强烈建议每次默认/异步调用均传入**） |
| `label` | `string` | — | 任务简短标签，显示在推送标题和任务列表里 |
| `notify_mode` | `"agent" \| "user"` | `"agent"` | `agentapi send-message` 投递方式：`agent` 为普通代理通知，`user` 附带 `--as-user` 直接触发一轮模型响应 |
| `notify_model` | `string` | — | 仅 `notify_mode: "user"` 时有效，可选模型别名（如 `flash`、`pro`、`flash_lite`） |
| `sandbox` | `"read-only" \| "workspace-write" \| "danger-full-access"` | `"read-only"` | Shell 命令沙箱权限策略；需要 Codex 改文件时传 `workspace-write` |
| `timeout_sec` | `number` | `600` | 单次任务执行超时（秒，范围 `10..3600`） |
| `model` / `reasoning_effort` | `string` | — | 覆盖 `~/.codex/config.toml` 默认模型或推理强度（`low` / `medium` / `high` / `xhigh` / `max` / `ultra` / `persistent`） |

---

## 目录结构与运行状态 / Directory Layout & State

### 插件目录结构

```text
agy-codex-subagent-plugin/
├── plugin.json                      # 插件清单与元信息
├── mcp_config.json                  # MCP Server 配置（使用 ${PLUGIN_ROOT} / ${PLUGIN_DATA}）
├── README.md
├── LICENSE                          # MIT License
├── assets/
│   └── logo.svg
├── examples/
│   └── codex-AGENTS.md              # Codex CLI 全局规则备份，按需复制到 ~/.codex/AGENTS.md
├── rules/
│   └── AGENTS.md                    # Antigravity 自动加载的双模型协作协议（Gemini 规划、Codex 执行）
├── scripts/
│   ├── codex-core.mjs               # 共享核心（CLI 探测、进程树终止、原子文件写入）
│   ├── job-runner.mjs               # 独立 detached 后台任务执行器
│   ├── server.mjs                   # MCP Server 主入口（v2.1.0）
│   └── install.mjs                  # 跨平台本地安装脚本
└── sidecars/
    └── codex-notifier/
        ├── sidecar.json             # Antigravity Sidecar 配置
        └── notifier.mjs             # 队列监听与 agentapi 主动推送服务
```

### 运行时状态目录（`${PLUGIN_DATA}/state/`）

```text
state/
├── sidecar-status.json              # Sidecar 15s 心跳与环境变量就绪状态
└── ...
    ├── jobs/
    │   ├── <job_id>.spec.json       # 任务启动参数快照
    │   ├── <job_id>.json            # 任务运行状态（runner_pid、codex_pid、progress、usage 等）
    │   ├── <job_id>.output.md       # 完整未截断输出结果
    │   ├── <job_id>.notify.json     # 推送投递状态（delivered / retrying / failed）
    │   └── <job_id>.cancel          # 取消哨兵文件（跨平台可靠终止）
    ├── outbox/                      # 待推送事件队列
    ├── processing/                  # 正在投递的事件（支持重启自动恢复）
    ├── delivered/                   # 已成功推送的事件归档
    └── failed/                      # 超过最大重试次数（5 次）的失败事件归档
```

---

## 环境变量覆盖 / Optional Environment Variables

| 变量名 | 说明 |
| :--- | :--- |
| `CODEX_BIN` | 手动指定 `codex` 可执行文件路径。不设置时自动探测各平台标准安装位置及 `PATH`。 |
| `CODEX_SUBAGENT_STATE_DIR` | 手动覆盖任务与队列状态目录路径。默认使用 `${PLUGIN_DATA}/state`。 |

---

## 常见问题排查 / Troubleshooting

- **启动异步任务返回 `sidecar_active: false`**：
  请确认使用支持 Sidecar 的 **Antigravity App**，且安装插件后已重启应用；可在 `~/.gemini/antigravity/plugin_data/codex-subagent/state/sidecar-status.json` 查看 `hasLsAddress`、`hasCsrfToken` 与 `updatedAt` 心跳是否正常。
- **推送消息里的输出被截断**：
  为避免超长文本触及命令行长度上限，推送预览默认截取前 4000 字符；完整文本始终保存在 `output_path` 对应文件中，也可直接调用 `codex_job_status(job_id="...")` 获取完整 `output`。
- **找不到 `codex` 可执行文件**：
  请确认 `codex` 已加入系统 `PATH`，或在环境变量中显式设置 `CODEX_BIN`。

---

## License

[MIT](./LICENSE)
