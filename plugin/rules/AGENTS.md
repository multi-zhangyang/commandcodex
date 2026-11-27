# 1:1 Paired CLI Co-Pilot Routing

When the user asks you to collaborate with, delegate work to, or review code with Codex (or another external CLI worker):

1. Activate the `cli-supervisor` skill immediately and follow its 1:1 Paired Co-Pilot workflow.
2. Always use the `commandcodex` MCP tools (`worker_send`, `worker_review`, `worker_session`, `worker_wait`, `worker_status`, `worker_cancel`, `worker_inspect`) rather than invoking `codex` inside the sandboxed terminal tool.
3. Pass `conversation_id` from `<user_information>` (`Conversation ID`) on calls so this Antigravity conversation stays 1:1 paired with its Codex session across turns and `agy -c` / `agy -r` resumes (a `PreToolUse` hook also injects it automatically).
4. Never spin up parallel Codex subagents—keep a single continuous 1:1 paired session per conversation, and independently verify `git_evidence` / diffs / tests before reporting success.
