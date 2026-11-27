import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { collectGitEvidence, collectGitFingerprint, collectWorkspaceSnapshot, parseStatusFiles, workspaceDelta } from "../src/git/inspector.js";

function repository(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-git-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

function commit(cwd: string): void {
  execFileSync("git", ["add", "-A"], { cwd });
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "snapshot"], { cwd });
}

test("Git snapshots detect dirty-to-dirty content, deletions, modes, renames, and changes committed during a turn", async (t) => {
  const cwd = repository(t);
  for (const file of ["dirty.ts", "untouched.ts", "delete.ts", "old -> name.ts", "mode.ts", "committed.ts"]) fs.writeFileSync(path.join(cwd, file), "original\n");
  fs.writeFileSync(path.join(cwd, ".gitignore"), "ignored\n");
  commit(cwd);
  fs.writeFileSync(path.join(cwd, "dirty.ts"), "dirty before\n");
  fs.writeFileSync(path.join(cwd, "untouched.ts"), "preexisting unrelated edit\n");
  fs.writeFileSync(path.join(cwd, "existing untracked"), "before\n");
  const before = await collectWorkspaceSnapshot(cwd);
  const fingerprint = await collectGitFingerprint(cwd);
  fs.writeFileSync(path.join(cwd, "dirty.ts"), "dirty after\n");
  assert.notEqual((await collectGitFingerprint(cwd))?.fingerprint, fingerprint?.fingerprint);
  fs.unlinkSync(path.join(cwd, "delete.ts"));
  fs.chmodSync(path.join(cwd, "mode.ts"), 0o755);
  execFileSync("git", ["mv", "old -> name.ts", "new \"quoted\" name.ts"], { cwd });
  fs.writeFileSync(path.join(cwd, "existing untracked"), "after\n");
  fs.mkdirSync(path.join(cwd, "nested"));
  fs.writeFileSync(path.join(cwd, "nested", " space -> \"quote\" 中文\n.ts"), "new\n");
  fs.writeFileSync(path.join(cwd, "ignored"), "excluded\n");
  fs.writeFileSync(path.join(cwd, "committed.ts"), "committed during turn\n");
  execFileSync("git", ["add", "committed.ts"], { cwd });
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "during"], { cwd });
  const after = await collectWorkspaceSnapshot(cwd);
  assert.equal(before.error, undefined);
  assert.equal(after.error, undefined);
  assert.deepEqual(workspaceDelta(before, after), ["dirty.ts", "delete.ts", "mode.ts", "old -> name.ts", "new \"quoted\" name.ts", "existing untracked", "committed.ts", "nested/ space -> \"quote\" 中文\n.ts"].sort());
  const evidence = await collectGitEvidence(cwd);
  assert.ok(evidence.changed_files.includes("untouched.ts"));
  assert.ok(evidence.changed_files.includes("nested/ space -> \"quote\" 中文\n.ts"));
  assert.ok(!evidence.changed_files.includes("ignored"));
});

test("NUL porcelain preserves special names and consumes rename source records", () => {
  assert.deepEqual(parseStatusFiles('R  new -> \"name\"\0old -> source\0?? dir/ file \0 M 中文\n.ts\0'), ["new -> \"name\"", "dir/ file ", "中文\n.ts"].sort());
});

test("Unborn and non-Git workspaces are distinguished from Git command failures", async (t) => {
  const cwd = repository(t);
  fs.writeFileSync(path.join(cwd, "new.ts"), "new\n");
  assert.equal((await collectWorkspaceSnapshot(cwd)).error, undefined);
  assert.equal((await collectGitEvidence(cwd)).error, undefined);
  fs.writeFileSync(path.join(cwd, ".git", "index"), "corrupt index");
  const broken = await collectWorkspaceSnapshot(cwd);
  assert.match(broken.error ?? "", /git (ls-files|status)/);
  assert.ok((await collectGitEvidence(cwd)).error);
  assert.equal(workspaceDelta(broken, broken), undefined);
  assert.ok((await collectGitEvidence(path.join(cwd, "missing-directory"))).error);
});
