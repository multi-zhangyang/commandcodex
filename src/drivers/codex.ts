import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { buildAugmentedEnv, resolveBinary } from "../config.js";
import type {
  DriverCallbacks,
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

function isNonReadOnlySandboxValue(rawValue: string): boolean {
  const normalized = rawValue.trim().replace(/^["']|["']$/g, "");
  return normalized !== "read-only";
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

/**
 * Build minimal, version-resilient Codex CLI arguments.
 * Only targets `codex exec` and `codex exec resume`, passing cwd via spawn and prompt via stdin (`-`).
 */
export function buildCodexArgs(req: WorkerRunRequest): string[] {
  if (req.permissionMode === "read-only" && req.extraArgs.length > 0) {
    assertReadOnlySafeExtraArgs(req.extraArgs);
  }

  const args: string[] = ["exec"];
  const isFollowup = req.kind === "followup";

  if (isFollowup) {
    if (!req.sessionId) {
      throw new Error("Codex followup requires a valid sessionId");
    }
    args.push("resume");
  }

  args.push("--json");

  if (req.model) {
    args.push("-m", req.model);
  }

  // Place extraArgs before permissionArgs so explicit permissionMode takes final precedence.
  if (req.extraArgs.length > 0) {
    args.push(...req.extraArgs);
  }

  args.push(...permissionArgs(req.permissionMode));

  if (isFollowup && req.sessionId) {
    args.push(req.sessionId);
  }

  // Always read the prompt from stdin to avoid argv length/escaping limits.
  args.push("-");
  return args;
}

/**
 * Send SIGKILL immediately to the child process group (fallback to single pid).
 */
export function forceKillProcessGroup(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Process already gone.
    }
  }
}

/**
 * Terminate a child process group cleanly (SIGTERM -> graceMs SIGKILL fallback).
 */
export function killProcessGroup(
  pid: number | undefined,
  graceMs = 3000,
): NodeJS.Timeout | undefined {
  if (!pid || pid <= 0) return undefined;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return undefined;
    }
  }

  const timer = setTimeout(() => {
    forceKillProcessGroup(pid);
  }, Math.max(50, graceMs));
  timer.unref();
  return timer;
}

/**
 * Thin Codex CLI adapter adhering to the minimal stable surface:
 * `codex exec --json -` and `codex exec resume --json <sessionId> -`.
 */
export class CodexExecDriver implements WorkerDriver {
  readonly name = "codex";

  constructor(private readonly codexBin: string) {}

  start(req: WorkerRunRequest, callbacks: DriverCallbacks): WorkerHandle {
    const env = buildAugmentedEnv(req.env ?? process.env);
    const resolved = resolveBinary(this.codexBin, env.PATH) ?? this.codexBin;
    const args = buildCodexArgs(req);

    const child = spawn(resolved, args, {
      cwd: req.cwd,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    callbacks.onSpawned?.(child.pid);

    let stdoutBuf = "";
    let exited = false;

    const finish = (
      exitCode: number | null,
      signal: string | null,
      error?: string,
    ): void => {
      if (exited) return;
      exited = true;
      if (stdoutBuf.trim().length > 0) {
        callbacks.onStdoutLine(stdoutBuf.replace(/\r$/, ""));
        stdoutBuf = "";
      }
      callbacks.onExit({ exitCode, signal, error });
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuf += chunk;
      let nl = stdoutBuf.indexOf("\n");
      while (nl !== -1) {
        const line = stdoutBuf.slice(0, nl).replace(/\r$/, "");
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line.trim().length > 0) {
          callbacks.onStdoutLine(line);
        }
        nl = stdoutBuf.indexOf("\n");
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      callbacks.onStderrChunk(chunk);
    });

    child.on("error", (err: Error) => {
      finish(null, null, `Failed to spawn codex (${resolved}): ${err.message}`);
    });

    child.on("close", (code, signal) => {
      finish(code, signal);
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE if child exits before consuming stdin.
    });
    child.stdin.write(req.prompt);
    child.stdin.end();

    let killTimer: NodeJS.Timeout | undefined;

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

  takeoverCommand(sessionId: string): string {
    return `codex resume ${sessionId}`;
  }
}
