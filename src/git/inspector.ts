import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { GitEvidence } from "../types.js";

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]) {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd, timeout: 5000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    return { ok: true, stdout, stderr, error: undefined as string | undefined };
  } catch (err) {
    const result = err as { stdout?: string; stderr?: string; message?: string };
    const stderr = result.stderr ?? "";
    return { ok: false, stdout: result.stdout ?? "", stderr,
      error: `git ${args.join(" ")}: ${stderr.trim() || result.message || "git error"}` };
  }
}

/** Porcelain v1 -z renames contain destination NUL source NUL, without arrow syntax. */
export function parseStatusFiles(porcelain: string): string[] {
  const entries = porcelain.split("\0");
  const files = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    files.add(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2))) i++;
  }
  return [...files].sort();
}

async function probe(cwd: string) {
  const result = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  return {
    root: result.ok ? result.stdout.replace(/\r?\n$/, "") : undefined,
    error: result.ok || /not a git repository/i.test(result.stderr) ? undefined : result.error,
  };
}

export interface WorkspaceSnapshot {
  is_git_repo: boolean;
  root?: string;
  files: Record<string, string>;
  head?: string;
  status?: string;
  error?: string;
}

async function fileState(root: string, file: string): Promise<string> {
  const absolute = path.join(root, file);
  try {
    const stat = await fs.promises.lstat(absolute);
    const mode = stat.mode.toString(8);
    if (stat.isSymbolicLink()) return `link:${mode}:${await fs.promises.readlink(absolute)}`;
    if (!stat.isFile()) return `other:${mode}`;
    const hash = crypto.createHash("sha256");
    for await (const chunk of fs.createReadStream(absolute)) hash.update(chunk);
    return `file:${mode}:${hash.digest("hex")}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw new Error(`Cannot snapshot ${JSON.stringify(file)}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Hash tracked and nonignored untracked files, including already dirty files. */
export async function collectWorkspaceSnapshot(cwd: string): Promise<WorkspaceSnapshot> {
  const { root, error } = await probe(cwd);
  const snapshot: WorkspaceSnapshot = { is_git_repo: Boolean(root), root, files: Object.create(null), error };
  if (!root) return snapshot;
  const [listed, status, head] = await Promise.all([
    runGit(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]),
    runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
    runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]),
  ]);
  snapshot.status = status.ok ? status.stdout : undefined;
  snapshot.head = head.ok ? head.stdout.trim() : undefined;
  const errors = [listed.error, status.error].filter((value): value is string => Boolean(value));
  // A missing HEAD is normal before the first commit; other Git failures are not.
  if (!head.ok && head.stderr.trim()) errors.push(head.error!);
  if (listed.ok) {
    const files = [...new Set(listed.stdout.split("\0").filter(Boolean))].sort();
    for (let i = 0; i < files.length; i += 16) {
      await Promise.all(files.slice(i, i + 16).map(async (file) => {
        try { snapshot.files[file] = await fileState(root, file); }
        catch (err) { errors.push(err instanceof Error ? err.message : String(err)); }
      }));
    }
  }
  snapshot.error = errors.length ? errors.join("; ") : undefined;
  return snapshot;
}

export function workspaceDelta(before: WorkspaceSnapshot, after: WorkspaceSnapshot): string[] | undefined {
  if (!before.is_git_repo || !after.is_git_repo || before.error || after.error || before.root !== after.root) return undefined;
  return [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])]
    .filter((file) => (before.files[file] ?? "missing") !== (after.files[file] ?? "missing"))
    .sort();
}

export async function collectGitEvidence(cwd: string): Promise<GitEvidence> {
  const { root, error } = await probe(cwd);
  if (!root) return { is_git_repo: false, changed_files: [], diff_stat: "", error };
  const [branch, status, head] = await Promise.all([
    runGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
    runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]),
  ]);
  const diff = await runGit(root, head.ok ? ["diff", "--stat", "HEAD", "--"] : ["diff", "--stat", "--cached", "--"]);
  const errors = [status.error, diff.error, !head.ok && head.stderr.trim() ? head.error : undefined,
    !branch.ok && branch.stderr.trim() ? branch.error : undefined].filter(Boolean);
  return {
    is_git_repo: true, branch: branch.ok ? branch.stdout.trim() : "HEAD",
    changed_files: status.ok ? parseStatusFiles(status.stdout) : [], diff_stat: diff.stdout.trim(),
    error: errors.length ? errors.join("; ") : undefined,
  };
}

/** The live diff is distinct from persisted historical turn_changed_files. */
export async function collectFullDiff(cwd: string, maxChars = 20_000) {
  const { root, error } = await probe(cwd);
  if (!root) return { content: error ?? "(not a git repository)", truncated: false, error };
  const head = await runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const diff = await runGit(root, head.ok ? ["diff", "HEAD", "--"] : ["diff", "--cached", "--"]);
  const status = await runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const failures = [diff.error, status.error].filter(Boolean).join("; ") || undefined;
  const header = status.ok ? parseStatusFiles(status.stdout).map((file) => JSON.stringify(file)).join("\n") : "";
  const content = `${header ? `# live workspace changed files\n${header}\n\n` : ""}${diff.stdout.trim() || "(no tracked diff)"}${failures ? `\n[git error] ${failures}` : ""}`;
  return { content: content.slice(0, maxChars), truncated: content.length > maxChars, error: failures };
}

export interface GitFingerprint { fingerprint: string; files: string[]; head?: string }

export function fingerprintSnapshot(snapshot: WorkspaceSnapshot): GitFingerprint | undefined {
  if (snapshot.error) throw new Error(snapshot.error);
  if (!snapshot.is_git_repo) return undefined;
  const hash = crypto.createHash("sha256").update(`${snapshot.head ?? "unborn"}\0${snapshot.status ?? ""}`);
  for (const name of Object.keys(snapshot.files).sort()) hash.update(JSON.stringify([name, snapshot.files[name]]));
  return { fingerprint: hash.digest("hex").slice(0, 16), files: parseStatusFiles(snapshot.status ?? ""), head: snapshot.head };
}

export async function collectGitFingerprint(cwd: string): Promise<GitFingerprint | undefined> {
  return fingerprintSnapshot(await collectWorkspaceSnapshot(cwd));
}
