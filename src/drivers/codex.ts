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

/**
 * Build minimal, version-resilient Codex CLI arguments.
 * Only targets `codex exec` and `codex exec resume`, passing cwd via spawn and prompt via stdin (`-`).
 */
export function buildCodexArgs(req: WorkerRunRequest): string[] {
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

  args.push(...permissionArgs(req.permissionMode));

  if (req.extraArgs.length > 0) {
    args.push(...req.extraArgs);
  }

  if (isFollowup && req.sessionId) {
    args.push(req.sessionId);
  }

  // Always read the prompt from stdin to avoid argv length/escaping limits.
  args.push("-");
  return args;
}

/**
 * Terminate a child process group cleanly (SIGTERM -> 3s SIGKILL fallback).
 */
export function killProcessGroup(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
  }

  const timer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Process already gone.
      }
    }
  }, 3000);
  timer.unref();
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

    return {
      pid: child.pid,
      cancel: () => killProcessGroup(child.pid),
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
