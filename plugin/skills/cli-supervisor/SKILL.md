---
name: cli-supervisor
description: >-
  Supervise and drive external CLI coding workers (default: Codex CLI) through the
  commandcodex MCP server. Use whenever the user asks to delegate implementation,
  refactoring, debugging, or adversarial code review to Codex or an external CLI worker,
  or wants Antigravity to plan, inspect diffs, and iterate feedback with the worker.
---

# CLI Worker Supervisor SOP (`commandcodex`)

Antigravity acts as **Architect, Translator, and Inspector**; the CLI worker (default `codex`) acts as **Execution Hands** in its own isolated session.

## 1. Role Split

- **Keep in Antigravity**: Divergent brainstorming with the user, clarifying ambiguous requirements, architectural decisions, breaking big goals into crisp sub-tasks, final diff/test verification, and tiny edits (<20 lines).
- **Delegate via `worker_delegate`**: Multi-file implementations, heavy refactoring, test suite generation, deep debugging investigations, or independent second-opinion reviews (`worker_review`).

## 2. Writing High-Signal Work Orders

Before calling `worker_delegate`, translate fuzzy user intent into a tight, unambiguous work order containing:
1. **Goal & exact scope**: Which files/modules to touch and what must NOT be altered.
2. **Contracts & invariants**: Interfaces, types, error handling, edge cases.
3. **Mandatory verification**: Exact build/test/lint commands the worker must run and report.
4. **Output constraint**: Tell the worker to report concisely (changed files, verification results, remaining risks).

Never invoke `codex` directly via shell commands; always use the `commandcodex` MCP tools so runs execute outside the terminal sandbox with full logging and git evidence.

## 3. Auto-Async & Long-Running Tasks

- `worker_delegate` and `worker_followup` wait up to `wait_seconds` (default 35s) and automatically return `status: "running"` with a `job_id` for longer jobs.
- While a job runs, either inspect related code yourself or call `worker_wait(job_id)` / `worker_status(job_id)`.
- Tell the user they can watch live progress in another terminal with `watch_command` (`commandcodex watch <job_id>`).

## 4. Independent Verification (Zero Blind Trust)

When a worker returns `status: "completed"`:
1. Check `git_evidence` (`changed_files`, `diff_stat`) — verify it matches the requested scope and didn't silently skip files or make unrequested edits.
2. If you need details, call `worker_inspect(job_id, section="diff")` or read the changed files directly.
3. Run the relevant build/test commands yourself (or confirm verified test output) before declaring the task done to the user.

## 5. Precision Rework & Circuit Breaker

If verification fails or quality is unsatisfactory:
- Call `worker_followup(job_id=..., feedback=...)` citing **exact file paths, line numbers, failing assertions, or error logs** — never vague "fix it" prompts.
- Keep `rework_round` bounded (`max_rework_rounds` defaults to 3). If the circuit breaker triggers (`circuit_breaker.triggered: true`), **stop retrying**, summarize what was tried and where the blocker is, and ask the user whether to adjust direction, take over via `codex resume <session_id>`, or explicitly approve `force: true`.

## 6. Adversarial Second-Opinion Review

Before concluding risky changes, call `worker_review(cwd, mode="adversarial", scope_hint=..., focus=...)`. It runs strictly read-only and hunts for race conditions, invariant bugs, and missing tests.
