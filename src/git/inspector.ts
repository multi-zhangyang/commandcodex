import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promisify } from "node:util";
import type { GitEvidence } from "../types.js";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 5000;
const MAX_BUFFER_BYTES = 2 * 1024 * 1024;

async function runGit(
  cwd: string,
  args: string[],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER_BYTES,
    });
    return { ok: true, stdout, stderr };
  } catch (err) {
    const rec = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: rec.stdout ?? "",
      stderr: rec.stderr ?? rec.message ?? "git error",
    };
  }
}

/**
 * Parse `git status --porcelain` lines into file paths without relying on worker claims.
 */
function parseStatusFiles(porcelain: string): string[] {
  const files: string[] = [];
  for (const line of porcelain.split("\n")) {
    if (!line.trim()) continue;
    // Format: XY <path> or XY <old> -> <new>
    const payload = line.slice(3).trim();
    if (!payload) continue;
    const renameIdx = payload.indexOf(" -> ");
    files.push(renameIdx !== -1 ? payload.slice(renameIdx + 4) : payload);
  }
  return files;
}

/**
 * Independently inspect git state in `cwd`. Never throws on non-git directories.
 */
export async function collectGitEvidence(cwd: string): Promise<GitEvidence> {
  const probe = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!probe.ok || probe.stdout.trim() !== "true") {
    return {
      is_git_repo: false,
      changed_files: [],
      diff_stat: "",
    };
  }

  const [branchRes, statusRes] = await Promise.all([
    runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    runGit(cwd, ["status", "--porcelain"]),
  ]);

  let diffStatRes = await runGit(cwd, ["diff", "--stat", "HEAD"]);
  if (!diffStatRes.ok) {
    // Fallback for repositories with no initial commit yet.
    diffStatRes = await runGit(cwd, ["diff", "--stat"]);
  }

  return {
    is_git_repo: true,
    branch: branchRes.ok ? branchRes.stdout.trim() : undefined,
    changed_files: statusRes.ok ? parseStatusFiles(statusRes.stdout) : [],
    diff_stat: diffStatRes.ok ? diffStatRes.stdout.trim() : "",
  };
}

/**
 * Collect full git diff (truncated safely for context protection).
 */
export async function collectFullDiff(
  cwd: string,
  maxChars = 20_000,
): Promise<{ content: string; truncated: boolean }> {
  const probe = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!probe.ok || probe.stdout.trim() !== "true") {
    return { content: "(not a git repository)", truncated: false };
  }

  let res = await runGit(cwd, ["diff", "HEAD"]);
  if (!res.ok) {
    res = await runGit(cwd, ["diff"]);
  }
  const statusRes = await runGit(cwd, ["status", "--short"]);
  const header = statusRes.ok && statusRes.stdout.trim()
    ? `# git status --short\n${statusRes.stdout.trim()}\n\n`
    : "";
  const body = res.stdout.trim() || "(no tracked diff)";
  const combined = `${header}${body}`;

  if (combined.length <= maxChars) {
    return { content: combined, truncated: false };
  }
  return {
    content: combined.slice(0, maxChars),
    truncated: true,
  };
}

export interface GitFingerprint {
  fingerprint: string;
  files: string[];
  head?: string;
}

/**
 * Compute a lightweight fingerprint of HEAD + working-tree status to detect workspace drift
 * between paired worker turns. Returns undefined outside a git repository.
 */
export async function collectGitFingerprint(
  cwd: string,
): Promise<GitFingerprint | undefined> {
  const probe = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!probe.ok || probe.stdout.trim() !== "true") {
    return undefined;
  }

  const [headRes, statusRes] = await Promise.all([
    runGit(cwd, ["rev-parse", "--short", "HEAD"]),
    runGit(cwd, ["status", "--porcelain"]),
  ]);

  const head = headRes.ok ? headRes.stdout.trim() : "unborn";
  const porcelain = statusRes.ok ? statusRes.stdout : "";
  const fingerprint = crypto
    .createHash("sha256")
    .update(`${head}\n${porcelain}`)
    .digest("hex")
    .slice(0, 16);

  return {
    fingerprint,
    files: parseStatusFiles(porcelain),
    head,
  };
}
