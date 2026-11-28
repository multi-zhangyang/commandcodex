---
name: cli-supervisor
description: >-
  Collaborate 1-to-1 with a paired CLI coding partner (default: Codex CLI) through the
  commandcodex MCP server. Use whenever the user asks to work with Codex, send tasks or
  feedback to Codex, or review code with an external CLI worker while keeping Antigravity as
  the architect, strategist, and independent verifier.
---

# 1:1 Paired CLI Co-Pilot SOP (`commandcodex`)

Antigravity and Codex work together as **one persistent 1:1 pair** for the current conversation—NOT disposable one-off subagents:

- **Antigravity (You)**: Human-speaking partner, divergent thinker, architect, requirement translator, and independent QA verifier.
- **Paired Worker (`codex`)**: Persistent backend/implementation/testing engineer bound 1:1 to this Antigravity conversation ID.

## 1. Sticky 1:1 Session Lifecycle

- **Always use `worker_send` for ongoing work** (new features, follow-up changes, bugfix feedback, questions).
  - Turn 1 in a new Antigravity conversation automatically starts a fresh Codex session and binds `conversation_id <-> session_id`.
  - Turn 2, 3, ..., N in the same conversation—and even after exiting and resuming with `agy -c` or `agy -r` (`SessionStart` surfaces the restored pairing)—automatically resume that **exact same Codex session**, preserving all accumulated codebase context and prompt cache.
  - Always pass `conversation_id` (your current `Conversation ID` from `<user_information>`) on `worker_*` calls; the plugin's `PreToolUse` hook also enforces it automatically.
- **Explicit write permission after read-only turns**:
  - When returning to editing after running `worker_review` or a `permission_mode: "read-only"` inspection turn, pass **`permission_mode: "workspace-write"`** (or `"bypass"` if the user explicitly configured it) on `worker_send`, because `"inherit"` does not override a session's prior read-only sandbox.
- **Do NOT spawn parallel Codex subagents**: Keep the collaboration strictly serial and 1:1. Wait for an active turn (`worker_wait`) before sending the next one.
- **Only reset when truly needed**: Use `worker_send(..., new_session=true)` or `worker_session(action="reset")` ONLY if the user asks to start fresh or the existing Codex session became hopelessly polluted. Use `worker_session(action="bind", session_id=..., cwd=...)` to adopt an existing Codex session (strictly 1:1 unique).

## 2. Writing High-Signal Paired Messages (`worker_send`)

- **First-turn handoff (`context_packet`)**: When pairing begins mid-conversation (after discussing goals/architecture with the user), attach `context_packet: { goal, decisions, constraints, files, verify_commands }` on the first `worker_send` (or `new_session: true`). It is injected once on session creation and never repeated on resumed turns.
- **Scope & depth controls**:
  - Use `allowed_paths` to declare expected relative files/directories when you want advisory detection of out-of-scope edits (`git_evidence.unexpected_changed_files`).
  - Use `reasoning_effort` (`"low" | "medium" | "high" | "xhigh"`) when a turn explicitly warrants faster checks or deeper reasoning; omit to keep the user's configured default.
- Because Codex remembers earlier turns in the same paired session, **do not repeat full repo background** on resumed turns—focus on what changed, contracts, and exact verification commands.
- When files change outside the pair between turns, `commandcodex` automatically prepends a `[Workspace sync note]` when git state drifts so Codex stays aligned.

## 3. Auto-Async, Live Heartbeat, & Timeline

- `worker_send` waits up to `wait_seconds` (default 45s, max 55s) and returns `status: "running"` with `job_id`, `last_activity_at`, `idle_seconds`, and `current_activity` if Codex needs longer. MCP clients with `progressToken` receive throttled live `notifications/progress` updates while waiting.
- Call `worker_wait()` to wait for completion (inferred automatically from `latest_job_id`, including reviews) or `worker_status()` to inspect progress and scope-isolated active jobs.
- Mention `watch_command` (`commandcodex watch <job_id>`) when the user wants a continuous multi-turn live HUD terminal (`--once` exits after one turn).
- Use `worker_session(action="history")` (compact timeline + cumulative token/cache totals by default; `verbose=true` for full briefs) or `worker_session(action="get")` to review past turns and cache efficiency.

## 4. Independent Verification, Drill-Down, & Escalation

When a turn finishes:
1. Check `git_evidence` (`turn_changed_files`, `unexpected_changed_files`, `changed_files`, `diff_stat`).
2. Inspect exact turn changes cleanly without workspace drift using **`worker_inspect(job_id, section="turn_diff")`** (or CLI `commandcodex diff <job_id>`), and inspect worker thought trace when debugging tricky failures using **`worker_inspect(job_id, section="reasoning")`**.
3. Verify build/tests yourself before reporting success to the user.
4. If the same bug fails **3 consecutive rework attempts**, pause and consult the user with the concrete blocker (and `takeover_command` / `commandcodex takeover`) rather than burning tokens in a loop.

## 5. Branch-Aware Structured Review (`worker_review`)

- By default, `worker_review(cwd, ...)` reuses your paired Codex session in `read-only` mode (fast and cache-warm, without re-reading the whole repository).
- Pass **`base_ref`** (e.g. `"main"`) to review committed branch changes against `merge-base` plus current dirty files, producing a pinned `review_scope` and structured `review_result` (`verdict`: `"APPROVE" | "REQUEST_CHANGES" | "INCOMPLETE"` + severity-ranked `findings`).
- Pass `fresh_session=true` ONLY when you intentionally want an unbiased cold blind review without touching the conversation's paired binding.
