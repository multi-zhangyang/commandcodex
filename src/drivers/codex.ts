import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { buildAugmentedEnv, readCodexConfigDefaults, resolveBinary } from "../config.js";
import { shellQuote } from "./shell-quote.js";
import {
  createBoundedLineReader,
  forceKillProcessGroup,
  killProcessGroup,
} from "./process-group.js";
import type {
  DriverCallbacks,
  DriverCapabilities,
  DriverHealth,
  PermissionMode,
  WorkerDriver,
  WorkerHandle,
  WorkerRunRequest,
} from "../types.js";

const execFileAsync = promisify(execFile);

function permissionArgs(mode: PermissionMode): string[] {
  switch (mode) {
    case "inherit":
      return [];
    case "read-only":
      // Use -c config overrides rather than -s so args stay identical on exec & exec resume.
      return ["-c", 'sandbox_mode="read-only"', "-c", 'approval_policy="never"'];
    case "workspace-write":
      return ["-c", 'sandbox_mode="workspace-write"', "-c", 'approval_policy="never"'];
    case "bypass":
      return ["--dangerously-bypass-approvals-and-sandbox"];
  }
}

const READ_ONLY_FORBIDDEN_FLAGS = new Set([
  "--dangerously-bypass-approvals-and-sandbox",
  "--yolo",
  "--approve-for-me",
  "--full-auto",
]);

function inheritedPermissionArgs(
  config: NonNullable<WorkerRunRequest["inheritedCodexConfig"]>,
  extraArgs: string[],
): string[] {
  let { sandbox_mode, approval_policy } = config;
  for (const [index, arg] of extraArgs.entries()) {
    if (READ_ONLY_FORBIDDEN_FLAGS.has(arg)) return [];
    const configArg = arg === "-c" || arg === "--config"
      ? extraArgs[index + 1]
      : /^(?:-c=?|--config=)(.+)$/.exec(arg)?.[1];
    if (/^(?:-s|--sandbox(?:=|$))/.test(arg) || /^\s*sandbox_mode\s*=/.test(configArg ?? "")) {
      sandbox_mode = undefined;
    }
    if (/^(?:-a|--ask-for-approval(?:=|$))/.test(arg) || /^\s*approval_policy\s*=/.test(configArg ?? "")) {
      approval_policy = undefined;
    }
  }
  return Object.entries({ sandbox_mode, approval_policy })
    .flatMap(([key, value]) => value ? ["-c", `${key}=${JSON.stringify(value)}`] : []);
}

function isNonReadOnlySandboxValue(rawValue: string): boolean {
  const normalized = rawValue.trim().replace(/^["']|["']$/g, "");
  return normalized !== "read-only";
}

function enablesWorkspaceNetwork(expr: string): boolean {
  return /^\s*sandbox_workspace_write\.network_access\s*=\s*["']?true["']?\s*$/i.test(expr);
}

/**
 * Inspect extraArgs and identify indices/reasons that violate read-only isolation.
 */
function scanUnsafeReadOnlyIndices(extraArgs: string[]): {
  unsafeIndices: Set<number>;
  reason?: string;
} {
  const unsafeIndices = new Set<number>();
  let reason: string | undefined;

  const mark = (msg: string, ...indices: number[]) => {
    if (!reason) reason = msg;
    for (const idx of indices) unsafeIndices.add(idx);
  };

  for (let i = 0; i < extraArgs.length; i++) {
    const arg = extraArgs[i];
    if (READ_ONLY_FORBIDDEN_FLAGS.has(arg)) {
      mark(`Flag "${arg}" is forbidden in read-only mode`, i);
      continue;
    }

    if (arg === "-s" || arg === "--sandbox") {
      const next = extraArgs[i + 1];
      if (!next || isNonReadOnlySandboxValue(next)) {
        mark(`Sandbox flag "${arg} ${next ?? ""}" is not read-only`, i, ...(next ? [i + 1] : []));
      }
      if (next) i++;
      continue;
    }

    if (arg.startsWith("-s") && arg.length > 2) {
      const val = arg.startsWith("-s=") ? arg.slice(3) : arg.slice(2);
      if (isNonReadOnlySandboxValue(val)) {
        mark(`Sandbox flag "${arg}" is not read-only`, i);
      }
      continue;
    }

    if (arg.startsWith("--sandbox=")) {
      const val = arg.slice("--sandbox=".length);
      if (isNonReadOnlySandboxValue(val)) {
        mark(`Sandbox flag "${arg}" is not read-only`, i);
      }
      continue;
    }

    if (arg === "-c" || arg === "--config") {
      const next = extraArgs[i + 1];
      if (next && enablesWorkspaceNetwork(next)) mark(`Config override "${next}" enables network in read-only mode`, i, i + 1);
      if (next && /^\s*sandbox_mode\s*=/.test(next)) {
        const val = next.slice(next.indexOf("=") + 1);
        if (isNonReadOnlySandboxValue(val)) {
          mark(`Config override "${next}" overrides read-only sandbox_mode`, i, i + 1);
        }
      }
      if (next) i++;
      continue;
    }

    if (arg.startsWith("-c") && arg.length > 2) {
      const expr = arg.startsWith("-c=") ? arg.slice(3) : arg.slice(2);
      if (enablesWorkspaceNetwork(expr)) mark(`Config override "${arg}" enables network in read-only mode`, i);
      if (/^\s*sandbox_mode\s*=/.test(expr)) {
        const val = expr.slice(expr.indexOf("=") + 1);
        if (isNonReadOnlySandboxValue(val)) {
          mark(`Config override "${arg}" overrides read-only sandbox_mode`, i);
        }
      }
      continue;
    }

    if (arg.startsWith("--config=")) {
      const expr = arg.slice("--config=".length);
      if (enablesWorkspaceNetwork(expr)) mark(`Config override "${arg}" enables network in read-only mode`, i);
      if (/^\s*sandbox_mode\s*=/.test(expr)) {
        const val = expr.slice(expr.indexOf("=") + 1);
        if (isNonReadOnlySandboxValue(val)) {
          mark(`Config override "${arg}" overrides read-only sandbox_mode`, i);
        }
      }
    }
  }

  return { unsafeIndices, reason };
}

/**
 * Strip sandbox/bypass overrides from inherited global extraArgs when running read-only review.
 */
export function filterReadOnlySafeArgs(extraArgs: string[]): string[] {
  const { unsafeIndices } = scanUnsafeReadOnlyIndices(extraArgs);
  if (unsafeIndices.size === 0) return extraArgs;
  return extraArgs.filter((_, idx) => !unsafeIndices.has(idx));
}

function assertReadOnlySafeExtraArgs(extraArgs: string[]): void {
  const { reason } = scanUnsafeReadOnlyIndices(extraArgs);
  if (reason) {
    throw new Error(`Refusing unsafe extra_args in read-only mode: ${reason}`);
  }
}

function hasGitAncestor(cwd: string): boolean {
  let current = path.resolve(cwd);
  while (true) {
    const dotGit = path.join(current, ".git");
    try {
      const stat = fs.statSync(dotGit);
      if (stat.isFile() || (stat.isDirectory() && fs.existsSync(path.join(dotGit, "HEAD")))) {
        return true;
      }
    } catch {
      // Ignore missing or unreadable entries and keep walking up.
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Build minimal, version-resilient Codex CLI arguments.
 * Only targets `codex exec` and `codex exec resume`, passing cwd via spawn and prompt via stdin (`-`).
 */
export function buildCodexArgs(req: WorkerRunRequest): string[] {
  if (req.permissionMode === "read-only" && req.networkAccess === true) {
    throw new Error("network_access is not allowed in read-only mode");
  }
  for (const arg of req.extraArgs) {
    if (arg === "--" || arg === "-" || /^(-C|--cd(?:=|$)|--cwd(?:=|$)|--last(?:=|$)|--all(?:=|$))/.test(arg)) {
      throw new Error(`Reserved structural extra_args flag: ${arg}`);
    }
  }
  if (req.permissionMode === "read-only" && req.extraArgs.length > 0) {
    assertReadOnlySafeExtraArgs(req.extraArgs);
  }

  const args: string[] = ["exec"];
  const isResume = Boolean(req.resume);

  if (isResume) {
    if (!req.sessionId) {
      throw new Error("Codex resume requires a valid sessionId");
    }
    args.push("resume");
  }

  args.push("--json");

  if (req.model) {
    args.push("-m", req.model);
  }

  if (req.images?.length) {
    for (const img of req.images) {
      if (img.includes("\0") || img.includes(",")) {
        throw new Error(`Invalid image path "${img}": must not contain null bytes or commas`);
      }
      args.push(`--image=${img}`);
    }
  }

  if (req.resume === true && req.permissionMode === "inherit" && req.inheritedCodexConfig) {
    args.push(...inheritedPermissionArgs(req.inheritedCodexConfig, req.extraArgs));
  }
  // Place extraArgs before permissionArgs so explicit permissionMode takes final precedence.
  if (req.extraArgs.length > 0) {
    args.push(...req.extraArgs);
  }

  if (req.reasoningEffort) {
    args.push("-c", `model_reasoning_effort="${req.reasoningEffort}"`);
  }

  if (
    fs.existsSync(req.cwd) &&
    !hasGitAncestor(req.cwd) &&
    !req.extraArgs.includes("--skip-git-repo-check")
  ) {
    args.push("--skip-git-repo-check");
  }

  args.push(...permissionArgs(req.permissionMode));
  if (req.permissionMode === "workspace-write" && req.networkAccess !== undefined) {
    args.push("-c", `sandbox_workspace_write.network_access=${req.networkAccess}`);
  }

  if (isResume && req.sessionId) {
    args.push(req.sessionId);
  }

  // Always read the prompt from stdin to avoid argv length/escaping limits.
  args.push("-");
  return args;
}

/**
 * Thin Codex CLI adapter adhering to the minimal stable surface:
 * `codex exec --json -` and `codex exec resume --json <sessionId> -`.
 */
export class CodexExecDriver implements WorkerDriver {
  readonly name = "codex";
  readonly capabilities: DriverCapabilities = { resume: true, readOnly: true, images: true, usageMode: "cumulative" };

  constructor(private readonly codexBin: string) {}

  sanitizeReadOnlyArgs(args: string[]): string[] {
    return filterReadOnlySafeArgs(args);
  }

  private argsForRequest(req: WorkerRunRequest, env: NodeJS.ProcessEnv): string[] {
    if (req.resume === true && req.permissionMode === "inherit" && !req.inheritedCodexConfig) {
      const { values } = readCodexConfigDefaults(env);
      req = { ...req, inheritedCodexConfig: { sandbox_mode: values?.sandbox_mode, approval_policy: values?.approval_policy } };
    }
    return buildCodexArgs(req);
  }

  validateRequest(req: WorkerRunRequest): void {
    const args = this.argsForRequest(req, req.env ?? process.env);
    if (req.cwd.includes("\0") || args.some((arg) => arg.includes("\0"))) {
      throw new Error("Worker arguments and cwd must not contain null bytes");
    }
  }

  start(req: WorkerRunRequest, callbacks: DriverCallbacks): WorkerHandle {
    const env = buildAugmentedEnv(req.env ?? process.env);
    const resolved = resolveBinary(this.codexBin, env.PATH) ?? this.codexBin;
    const args = this.argsForRequest(req, env);

    const child = spawn(resolved, args, {
      cwd: req.cwd,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    callbacks.onSpawned?.(child.pid);

    const stdout = createBoundedLineReader((line) => {
      if (line.trim().length > 0) callbacks.onStdoutLine(line);
    }, 4 * 1024 * 1024);
    let exited = false;
    let killTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;

    const finish = (
      exitCode: number | null,
      signal: string | null,
      error?: string,
    ): void => {
      if (exited) return;
      exited = true;
      clearTimeout(drainTimer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      stdout.flush();
      callbacks.onExit({ exitCode, signal, error });
    };

    child.stdout.on("data", (chunk: Buffer) => {
      callbacks.onActivity?.();
      stdout.push(chunk);
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      callbacks.onStderrChunk(chunk);
    });

    child.on("error", (err: Error) => {
      finish(null, null, `Failed to spawn codex (${resolved}): ${err.message}`);
    });

    child.on("exit", (code, signal) => {
      if (exited) return;
      drainTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code, signal);
      }, 250);
      drainTimer.unref();
    });
    child.on("close", (code, signal) => {
      finish(code, signal);
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE if child exits before consuming stdin.
    });
    child.stdin.write(req.prompt);
    child.stdin.end();

    return {
      pid: child.pid,
      cancel: (graceMs?: number) => {
        if (killTimer) clearTimeout(killTimer);
        killTimer = killProcessGroup(child.pid, graceMs);
      },
      forceKill: () => {
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = undefined;
        }
        forceKillProcessGroup(child.pid);
      },
    };
  }

  async checkHealth(baseEnv: NodeJS.ProcessEnv = process.env): Promise<DriverHealth> {
    const env = buildAugmentedEnv(baseEnv);
    const binPath = resolveBinary(this.codexBin, env.PATH);
    if (!binPath) {
      return {
        ok: false,
        worker: this.name,
        error: `Codex executable "${this.codexBin}" not found in PATH`,
      };
    }

    try {
      const { stdout, stderr } = await execFileAsync(binPath, ["--version"], {
        env,
        timeout: 5000,
      });
      const version = (stdout || stderr).trim();
      return {
        ok: true,
        worker: this.name,
        binPath,
        version: version || "unknown",
      };
    } catch (err) {
      return {
        ok: false,
        worker: this.name,
        binPath,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  takeoverCommand(sessionId: string, cwd?: string): string {
    const command = `${shellQuote(this.codexBin)} resume ${shellQuote(sessionId)}`;
    return cwd ? `cd ${shellQuote(cwd)} && ${command}` : command;
  }
}
