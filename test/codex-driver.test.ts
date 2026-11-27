import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildCodexArgs, filterReadOnlySafeArgs } from "../src/drivers/codex.js";
import type { WorkerRunRequest } from "../src/types.js";

function makeReq(overrides: Partial<WorkerRunRequest> = {}): WorkerRunRequest {
  return {
    jobId: "job-1",
    kind: "send",
    cwd: "/tmp/non-existent-codex-test-repo",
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
    "--skip-git-repo-check",
    "-c",
    'sandbox_mode="read-only"',
    "-c",
    'approval_policy="never"',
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

test("buildCodexArgs emits valid resume args when resume=true", () => {
  const args = buildCodexArgs(
    makeReq({
      kind: "send",
      resume: true,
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
    "foo=true",
    "-c",
    'sandbox_mode="read-only"',
    "-c",
    'approval_policy="never"',
    "0199a213-81c0-7800-8aa1-bbab2a035a53",
    "-",
  ]);
  assertNoForbiddenFlags(args);
});

test("buildCodexArgs throws if resume lacks sessionId", () => {
  assert.throws(
    () => buildCodexArgs(makeReq({ kind: "send", resume: true, sessionId: undefined })),
    /sessionId/i,
  );
});

test("buildCodexArgs auto-adds --skip-git-repo-check only for existing non-git directories", (t) => {
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-nongit-"));
  t.after(() => fs.rmSync(nonGitDir, { recursive: true, force: true }));
  const args = buildCodexArgs(makeReq({ cwd: nonGitDir }));
  assert.deepEqual(args, ["exec", "--json", "--skip-git-repo-check", "-"]);

  // Does not duplicate if caller already passed --skip-git-repo-check.
  const deduped = buildCodexArgs(
    makeReq({ cwd: nonGitDir, extraArgs: ["--skip-git-repo-check"] }),
  );
  assert.deepEqual(deduped, ["exec", "--json", "--skip-git-repo-check", "-"]);
});

test("buildCodexArgs rejects unsafe extraArgs in read-only mode and filterReadOnlySafeArgs strips them", () => {
  assert.throws(
    () =>
      buildCodexArgs(
        makeReq({
          kind: "review",
          permissionMode: "read-only",
          extraArgs: ["--dangerously-bypass-approvals-and-sandbox"],
        }),
      ),
    /read-only/i,
  );

  assert.throws(
    () =>
      buildCodexArgs(
        makeReq({
          kind: "review",
          permissionMode: "read-only",
          extraArgs: ["-c", 'sandbox_mode="workspace-write"'],
        }),
      ),
    /read-only/i,
  );

  assert.deepEqual(
    filterReadOnlySafeArgs([
      "--skip-git-repo-check",
      "--dangerously-bypass-approvals-and-sandbox",
      "-sdanger-full-access",
      '-csandbox_mode="workspace-write"',
      "-c",
      'sandbox_mode="workspace-write"',
      "-sread-only",
      "-c",
      "foo=1",
    ]),
    ["--skip-git-repo-check", "-sread-only", "-c", "foo=1"],
  );

  assert.throws(
    () =>
      buildCodexArgs(
        makeReq({
          kind: "review",
          permissionMode: "read-only",
          extraArgs: ["-sdanger-full-access"],
        }),
      ),
    /read-only/i,
  );

  assert.throws(
    () =>
      buildCodexArgs(
        makeReq({
          kind: "review",
          permissionMode: "read-only",
          extraArgs: ['-csandbox_mode="workspace-write"'],
        }),
      ),
    /read-only/i,
  );

  // Explicit read-only compact flags remain allowed.
  const allowedCompact = buildCodexArgs(
    makeReq({
      kind: "review",
      permissionMode: "read-only",
      extraArgs: ["-sread-only", '-csandbox_mode="read-only"'],
    }),
  );
  assert.ok(allowedCompact.includes("-sread-only"));
});
