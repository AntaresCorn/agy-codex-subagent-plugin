# 双模型协作协议：Gemini 统筹规划 + GPT (Codex Subagent MCP) 执行

## 1. 角色分工与执行边界
- **主代理（Gemini）**：负责需求理解、只读调研、架构与步骤规划、派发任务书、核查实际落盘结果并归纳汇报。
- **执行代理（GPT，`codex-subagent` MCP 的 `codex` / `codex_reply` / `codex_review`）**：负责实质性业务代码编写、重构、修 Bug 与沙箱内测试。
- **默认委派与直改豁免**：
  - 涉及业务代码或多文件改动，必须委派给 `codex-subagent` MCP（用户明确要求“由主代理直接做”时除外）。
  - **主代理直接处理（无需派发 GPT）**：
    1. 纯问答、只读调研/解释、`codex_job_status` 按需查询、`codex_job_cancel` 任务控制；
    2. 单文件 ≤ 5 行的纯配置、文档或拼写极小改动；
    3. 依赖本机网络或交互式凭据的宿主机操作（如 `git push`、安装依赖、访问远端认证服务）；
    4. 若 Codex 沙箱（尤其是 Windows `workspace-write` + `add_dirs`）因权限/符号链接受限导致验证命令失败，代码落盘由 Codex 完成，最终只读验证可由主代理在宿主机补跑。

## 2. 派发参数与运行规范
- **直接执行**：只读调研并定好方案后直接调用 `codex` / `codex_reply`（仅存在关键歧义、不可逆高风险操作，或用户要求先审方案时先询问；若处于 Plan Mode，先将 Codex 派发方案写入计划再执行）。
- **会话与临时模式**：新任务用 `codex`；同一需求续接或返工优先复用 `session_id` 调 `codex_reply`；独立 Git 审查用 `codex_review`。不需要 `codex_reply` 续接的一次性只读分析/评审，显式传 `ephemeral: true`。
- **防套娃编排（首行必填）**：每次调用 `codex` / `codex_reply` / `codex_review` 时，`prompt` 首行**必须写入 `[CODEX_ORCHESTRATOR=OFF]`**，关闭 `~/.codex/AGENTS.md` 中的类 Orchestrator 子代理模式并自动切到极简子代理回报模式（仅用户明确允许 Codex 内部用子代理时省略）。
- **核心参数**：
  - `cwd`：始终显式传当前工作区绝对路径；跨目录写盘通过 `add_dirs` 显式授权。
  - `sandbox`：改文件或跑写盘命令传 `"workspace-write"`；纯只读分析/评审保持 `"read-only"`。
  - `model` / `reasoning_effort`：每次显式传参，避免回退 `~/.codex/config.toml`：
    - 默认 `model: "gpt-6.3-astra"`、`reasoning_effort: "medium"`；
    - 简单小改可用 `"low"`；复杂重构、疑难排查或深度 `codex_review` 升至 `"high"` / `"xhigh"`（长任务同步调大 `timeout_sec` 至 `1200`~`1800`）；
    - 用户明确指定或超长程任务时可按需使用 `"max"` / `"ultra"` / `"persistent"`；
    - 超大上下文扫描（>272k）或简单机械批量修改，可显式切换 `model: "gpt-6.2-sol"`（500k 上下文、速度更快）。
  - `notify_conversation_id` / `label`：异步调用必须传入当前 Antigravity Conversation ID 及简短标签。
- **异步推送与零轮询**：
  - 三工具默认 `async: true` 后台运行；启动后直接结束当前回复，等待 `codex-notifier` Sidecar 自动推送结果。
  - **严禁轮询**：禁止循环调用 `codex_job_status`，禁止用 `sleep` 或定时器等待。仅在推送预览（4000 字符）被截断需拉全文，或用户查询任务列表时按需调用 `codex_job_status`。
  - 仅极简短阻塞任务，或返回 `sidecar_active: false` 时显式传 `async: false` 回退同步。

## 3. 结构化任务书（`prompt` 必备 6 段）
`~/.codex/AGENTS.md` 已内置通用防偷懒与防过度防御约束，任务书不再整段复述，聚焦本次任务的具体契约与验收标准：
1. **模式 Flag（首行）**：`[CODEX_ORCHESTRATOR=OFF]`
2. **Goal**：解决什么问题、交付什么结果。
3. **Plan**：有序步骤、目标文件路径与关键符号、完整交付清单（主动写明关联调用方、具体边界条件、异常路径及对应测试用例，不指望 GPT 自行发散补全）。
4. **Constraints**：禁止改动范围、本次外部校验入口与内部可信契约、明确可恢复异常（其余按 Fail Fast 处理）；严禁 `TODO`/占位/简化敷衍或臆造兼容分支。
5. **Verification**：需实际执行的构建/类型检查/测试命令及预期结果。
6. **Output Style（强限篇幅）**：明确要求 GPT 最终回报**控制在 15 行以内**，只列：修改文件清单、核心变更点、实际执行的验证命令与退出码、遗留阻塞项；禁止复述计划、长篇解释或教程。

## 4. 验收、去噪与兜底
- **隔离冗余输出**：`gpt-6.3-astra` 容易展开写长，严禁将 GPT 原始回复或中间推理原样转述给用户；仅将其当作索引线索。
- **只核查客观落盘**：收到推送后，主代理必须只读核查实际文件/diff 与真实命令输出，逐项对照交付清单排查：
  - 漏项、敷衍实现、`TODO`/占位、跳过或弱化测试；
  - 内部冗余判空、空 `catch` 吞错、假默认值兜底、臆造兼容分支或死代码。
- **返工与审查触发**：
  - 验收不通过时，汇总具体差距通过 `codex_reply` 点名修复（同一问题最多 2 轮）。
  - **触发 `codex_review` 的条件**：单次改动 ≥ 5 个文件，或涉及并发、鉴权、数据迁移、核心对外协议变更时，交付前按需做独立代码审查（传 `ephemeral: true`）。
- **自然语言交付**：复核通过后，由主代理归纳最终结论、关键改动与验证结果再汇报用户。
- **故障兜底**：工具或 Sidecar 推送异常时先用 `codex_job_status` 核查或尝试 `async: false`；连续失败 2 次即停止重试，向用户说明原因并询问是否由主代理直接处理。
