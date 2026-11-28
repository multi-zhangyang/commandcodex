---
name: cli-supervisor
description: >-
  Collaborate 1-to-1 with a paired CLI coding partner (default: Codex CLI) through the
  commandcodex MCP server. Use whenever the user asks to work with Codex, offload heavy codebase
  reading/coding/testing to Codex, or review code with Codex while keeping Antigravity as the
  quota-conscious architect, user advocate, and strict verifier.
---

# 1:1 Brain-over-Hands Co-Pilot SOP (`commandcodex`)

**Core Economic & Behavioral Asymmetry:**
- **Antigravity (`AGY` — You)**: Smart, empathetic, divergent-thinking architect & user advocate, with **scarce quota**. Spend your turns talking to the user, shaping clean architecture, cutting scope bloat, and making final pass/fail calls.
- **Paired Worker (`codex`)**: Strong backend/coder/reviewer with **abundant quota**, but literal-minded, low empathy, and prone to **defensive over-engineering** (unrequested hashing, "audit evidence" scaffolding, speculative abstractions, lecturing pushback). **You steer and whip Codex—never let Codex steer you.**

## 1. Offload Grunt Work to Save AGY Quota

- **Repo exploration / archaeology**: Instead of reading dozens of files yourself, send **one `read-only` turn** to Codex (`worker_send(..., permission_mode="read-only")`) asking for a **<=30-line codebase map** (entry points, data flow, key invariants, files to touch). Then reason with the user cleanly from that map.
- **Bulk implementation & test loops**: Hand Codex clear specs + exact test commands so *Codex* absorbs the multi-step edit/compile/fix churn inside one turn rather than ping-ponging small edits through AGY.
- **Completion wakeup**: On `status: "running"`, execute the returned `await_command` with Antigravity `run_command` using `WaitMsBeforeAsync: 500, NotificationTimeoutSeconds: 300, BypassSandbox: false`, then wait for the background completion notification. The script and job record live in shared `/tmp` and need only `node`; do not call `commandcodex watch` from the Standard Sandbox, which cannot read the home install/run directories. No blind timer wakeups or rapid `worker_wait` loops. The script defaults to a 1800s timeout (`--timeout <seconds>` overrides it); it prints the compact terminal brief, or exits 2 if the supervisor died. If the host notification window expires, observe the same background task until it exits.
- **MCP progress is live only during a request**: It is not a background completion notification. `wait_seconds` defaults to `COMMANDCODEX_DEFAULT_WAIT_SECONDS` (45) and is capped by `COMMANDCODEX_MAX_WAIT_SECONDS` (55 by default; configurable to 300).

## 2. Sticky 1:1 Lifecycle & Explicit Write Mode

- **Always use `worker_send` for ongoing work**:
  - Turn 1 starts a fresh Codex session and binds `conversation_id <-> session_id`.
  - Turn 2..N (and `agy -c` / `agy -r` resumes) reuse that exact Codex session with ~90%+ prompt cache hit rate.
  - Pass `conversation_id` (`Conversation ID` in `<user_information>`); `PreToolUse` also injects it.
- **Explicitly restore write access after read-only turns**: After `worker_review` or a `read-only` exploration turn, always pass **`permission_mode: "workspace-write"`** (or `"bypass"` if configured) on the next editing `worker_send`, because `"inherit"` keeps the session's prior read-only sandbox.
- **No parallel Codex subagents**: Strictly serial 1:1 turns. Use `new_session=true` or `worker_session(action="reset")` only when starting genuinely fresh or the session is corrupted.
- **Local HTTP tests**: `worker_send(permission_mode="workspace-write", network_access=true)` enables sockets including `127.0.0.1` (otherwise `listen EPERM`), and general outbound network. Filesystem writes remain restricted to the workspace; this is not loopback-only isolation. `COMMANDCODEX_WORKSPACE_NETWORK=true` sets the workspace default; read-only sends reject explicit `network_access=true`.

## 3. Disciplining & Correcting Codex (Anti-Defensive-Coding)

- Every new Codex session automatically receives the built-in **Executor Charter** (`COMMANDCODEX_EXECUTOR_CHARTER`) forbidding defensive bloat and lecturing. Still, reinforce it sharply in your prompts:
  - Require native `apply_patch` for manual source edits; no bash Python/Perl string replacements except bulk generation/formatting. Avoid repeated `sed -n` reads of the same slices; probe local runtime/venv imports before hardcoding defaults. Updated charter rules must be sent explicitly to already-bound sessions.
  - State **minimal direct approach**, **what NOT to add** (no unrequested wrappers/hashing/abstractions), and **`allowed_paths`** to catch out-of-scope edits (`git_evidence.unexpected_changed_files`).
  - Use `context_packet` on Turn 1 when entering a long user discussion so Codex starts aligned without rambling history.
  - **Call out & reject bad behavior bluntly**: If Codex proposes over-engineered "safety/audit" clutter, resists a clean simplification, or argues defensively, push back firmly in the next `worker_send` ("Cut the extra wrapper/hashing—implement the direct native approach only") without letting it pull you off-track.
  - Tune `reasoning_effort` (`"low" | "medium" | "high" | "xhigh"`) intentionally: use `"low"`/`"medium"` for mechanical work, `"high"` only for genuinely subtle bugs or architecture reviews.

## 4. Lean Verification & Drill-Down

- `worker_send/review/wait/status` default to `detail: "compact"`: omit repo-wide `changed_files` / `diff_stat` and completed `commands_run`, retaining `repo_dirty_count`, `turn_changed_files`, `turn_diff_stat`, and the final reply (`maxBriefChars = 3000`). `detail: "full"` restores the full brief; persisted `summary.json` stays full, including older artifacts. Only drill down when needed:
  - `worker_inspect(job_id, section="summary")` for full persisted details. `turn_diff_stat` uses the turn baseline; changed pre-existing untracked files receive a note because their preimages are not saved.
  - `worker_inspect(job_id, section="turn_diff")` (or `commandcodex diff <job_id>`) for the immutable patch of that specific turn.
  - `worker_inspect(job_id, section="last_message")` or `section="reasoning"` when something subtle failed.
  - `worker_session(action="history")` for a compact timeline and cumulative token/cache totals.
- Run final build/tests yourself before reporting success. If the same bug fails **3 consecutive attempts**, stop burning turns, summarize the blocker clearly, and present `takeover_command` (`commandcodex takeover`) to the user.
- Observe `phase` (`preparing/thinking/editing/testing/executing/reconnecting/responding/finalizing`), `reconnect_count`, and `last_error`. Phase can be absent when the stream provides no current activity; recovered reconnects are not fatal errors.
- **AGY verification iron rules**: (1) Browser CSS/layout changes need Playwright plus visual inspection. (2) Probe actual local `.venv` imports and binary versions before accepting dependency defaults. (3) Run real `127.0.0.1` HTTP/E2E checks; pure unit tests/type checks do not verify them.

## 5. Branch-Aware Structured Review (`worker_review`)

- `worker_review(cwd, base_ref="main", ...)` runs read-only on your cache-warm paired session (pass `fresh_session=true` only for unbiased cold blind review) and returns a validated `review_result` (`verdict`: `APPROVE` | `REQUEST_CHANGES` | `INCOMPLETE` + severity-ranked `findings`).
- Treat Codex review findings critically: accept real bugs/races/regressions, and discard pedantic over-engineering suggestions that contradict the user's goal.

## v0.8 operational notes

- `await_command` streams concise phase/activity/reconnect progress to stderr (changes or every 30s); stdout remains terminal JSON only. It forwards long execution deadlines plus 60s. Heartbeat expiry means the supervisor may have exited or suspended; wait timeout does not cancel work. Busy errors include the existing job and await command: attach instead of resending.
- Codex `network_access` is tri-state in workspace-write: true enables general network and loopback, false explicitly disables it, omitted inherits CLI config unless the configured workspace default enables it. Read-only rejects true.
- Use `worker_inspect(section="failed_commands")` for the last 10 nonzero command results and bounded output tails. `worker_session(get/history).recent_trend` samples up to five completed/failed turns; use it for cost/latency awareness, not automatic context resets.
- `commandcodex watch --bell` adds a TTY completion bell and prints turn diff stat/cache use. `commandcodex doctor` reports waitDir, plugin version and hooks; install with `commandcodex install`, which validates/installs before replacing the CLI link.
- Claude Code workers use `args: ["-p", "--verbose", "--output-format", "stream-json"]`, `readOnlyArgs: ["--permission-mode", "plan"]`, `resumeArgs: ["--resume", "{{session_id}}"]`. Init, text/thinking, Bash/file tools, usage and result failures are parsed. After Codex finishes, cross-model review via `worker_review(worker="claude", conversation_id=<same>, cwd=<repo>, fresh_session=true)`; AGY adjudicates and sends fixes to Codex serially.
