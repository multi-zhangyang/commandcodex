import assert from "node:assert/strict";
import test from "node:test";
import { buildCodexArgs } from "../src/drivers/codex.js";
import type { WorkerRunRequest } from "../src/types.js";

function makeReq(overrides: Partial<WorkerRunRequest> = {}): WorkerRunRequest {
  return {
    jobId: "job-1",
    kind: "delegate",
    cwd: "/tmp/repo",
    prompt: "fix bug",
    permissionMode: "inherit",
    extraArgs: [],
    ...overrides,
  };
}

const FORBIDDEN_FLAGS = ["-C", "-s", "--approve-for-me", "--worktree"];

function assertNoForbiddenFlags(args: string[]): void {
  for (const flag of FORBIDDEN_FLAGS) {
    assert.ok(
      !args.includes(flag),
      `Expected args ${JSON.stringify(args)} NOT to include "${flag}"`,
    );
  }
}

test("buildCodexArgs emits minimal surface for delegate with inherit mode", () => {
  const args = buildCodexArgs(makeReq());
  assert.deepEqual(args, ["exec", "--json", "-"]);
  assertNoForbiddenFlags(args);
});

test("buildCodexArgs handles read-only, bypass, model, and extra_args", () => {
  const readOnly = buildCodexArgs(
    makeReq({
      kind: "review",
      permissionMode: "read-only",
      model: "o3",
      extraArgs: ["--skip-git-repo-check"],
    }),
  );
  assert.deepEqual(readOnly, [
    "exec",
    "--json",
    "-m",
    "o3",
    "-c",
    'sandbox_mode="read-only"',
    "-c",
    'approval_policy="never"',
    "--skip-git-repo-check",
    "-",
  ]);
  assertNoForbiddenFlags(readOnly);

  const bypass = buildCodexArgs(
    makeReq({
      permissionMode: "bypass",
    }),
  );
  assert.deepEqual(bypass, [
    "exec",
    "--json",
    "--dangerously-bypass-approvals-and-sandbox",
    "-",
  ]);
  assertNoForbiddenFlags(bypass);
});

test("buildCodexArgs emits valid resume args for followup", () => {
  const args = buildCodexArgs(
    makeReq({
      kind: "followup",
      sessionId: "0199a213-81c0-7800-8aa1-bbab2a035a53",
      permissionMode: "read-only",
      extraArgs: ["-c", "foo=true"],
    }),
  );
  assert.deepEqual(args, [
    "exec",
    "resume",
    "--json",
    "-c",
    'sandbox_mode="read-only"',
    "-c",
    'approval_policy="never"',
    "-c",
    "foo=true",
    "0199a213-81c0-7800-8aa1-bbab2a035a53",
    "-",
  ]);
  assertNoForbiddenFlags(args);
});

test("buildCodexArgs throws if followup lacks sessionId", () => {
  assert.throws(
    () => buildCodexArgs(makeReq({ kind: "followup", sessionId: undefined })),
    /sessionId/i,
  );
});
