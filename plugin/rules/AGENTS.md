# CLI Worker Supervision Routing

When the user asks you to delegate coding, refactoring, debugging, or code review to Codex (or another external CLI worker), or asks you to supervise/drive Codex:

1. Activate the `cli-supervisor` skill immediately and follow its workflow.
2. Always use the `commandcodex` MCP tools (`worker_delegate`, `worker_followup`, `worker_review`, `worker_wait`, `worker_status`, `worker_cancel`, `worker_inspect`) rather than invoking `codex` inside the sandboxed terminal tool.
3. Never trust a worker's completion claim blindly—independently inspect `git_evidence` / diffs and run verification checks before reporting success.
