# Codex Subagent Plugin Rules

When delegating work to the `codex-subagent` MCP server (`codex`, `codex_reply`, `codex_review`):

1. **Default async + push notification (no polling)**:
   - All three tools default to detached background execution (`async: true`).
   - Always pass `notify_conversation_id` set to your current Antigravity Conversation ID (and a concise `label`) so the `codex-notifier` sidecar automatically pushes the completion or failure result back to this conversation via `agentapi send-message`.
   - Once a job is launched with `notify_conversation_id`, **do NOT poll `codex_job_status` in a loop**. Simply inform the user or stop calling tools and wait for the push notification wakeup.

2. **On-demand inspection and cancellation**:
   - Use `codex_job_status(job_id=...)` only after a push notification arrives (for example, when output was truncated and you need the full text from `output_path`) or when the user explicitly asks to check recent jobs.
   - Use `codex_job_cancel(job_id=...)` to abort a running background job.

3. **Synchronous opt-in**:
   - Pass `async: false` explicitly only when a quick blocking synchronous response is intentionally desired.

4. **Sandbox safety**:
   - Default `sandbox` is `read-only`; pass `workspace-write` only when Codex is asked to edit files.
