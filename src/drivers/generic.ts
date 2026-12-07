import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { buildAugmentedEnv, resolveBinary } from "../config.js";
import type {
  DriverCallbacks,
  DriverCapabilities,
  DriverHealth,
  WorkerDriver,
  WorkerHandle,
  WorkerRunRequest,
} from "../types.js";
import {
  createBoundedLineReader,
  forceKillProcessGroup,
  killProcessGroup,
} from "./process-group.js";

export interface GenericWorkerConfig {
  name: string;
  command: string;
  args?: string[];
  readOnlyArgs?: string[];
  resumeArgs?: string[];
  versionArgs?: string[];
  takeoverTemplate?: string;
}

const execFileAsync = promisify(execFile);
export const GENERIC_MAX_LINE_BYTES = 4 * 1024 * 1024;

/** Executable adapter with configured arguments and a prompt delivered on stdin. */
export class GenericExecDriver implements WorkerDriver {
  readonly name: string;
  readonly capabilities: DriverCapabilities;

  constructor(
    private readonly cfg: GenericWorkerConfig,
    private readonly maxLineBytes = GENERIC_MAX_LINE_BYTES,
  ) {
    this.name = cfg.name;
    this.capabilities = {
      resume: Boolean(cfg.resumeArgs?.length),
      readOnly: Boolean(cfg.readOnlyArgs?.length),
    };
  }

  validateRequest(req: WorkerRunRequest): void {
    if (req.resume && !req.sessionId) {
      throw new Error(`Worker "${this.name}" resume requires a valid sessionId`);
    }
    if (req.cwd.includes("\0") || req.extraArgs.some((arg) => arg.includes("\0"))) {
      throw new Error("Worker arguments and cwd must not contain null bytes");
    }
  }

  start(req: WorkerRunRequest, callbacks: DriverCallbacks): WorkerHandle {
    if (req.resume && !req.sessionId) {
      throw new Error(`Worker "${this.name}" resume requires a valid sessionId`);
    }

    const env = buildAugmentedEnv(req.env ?? process.env);
    const resolved = resolveBinary(this.cfg.command, env.PATH) ?? this.cfg.command;
    const args = [...(this.cfg.args ?? [])];
    if (req.permissionMode === "read-only") {
      args.push(...(this.cfg.readOnlyArgs ?? []));
    }
    if (req.resume) {
      args.push(...(this.cfg.resumeArgs ?? []).map((arg) =>
        arg.replaceAll("{{session_id}}", () => req.sessionId!),
      ));
    }
    args.push(...req.extraArgs);
    const stdout = createBoundedLineReader((line, truncated) => {
      if (truncated) callbacks.onLineTruncated?.();
      callbacks.onStdoutLine(line, truncated);
    }, this.maxLineBytes);

    const child = spawn(resolved, args, {
      cwd: req.cwd,
      env,
      detached: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    callbacks.onSpawned?.(child.pid);

    let exited = false;
    let pipeDrainTimedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    const finish = (exitCode: number | null, signal: string | null, error?: string) => {
      if (exited) return;
      exited = true;
      clearTimeout(drainTimer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      stdout.flush();
      callbacks.onExit({ exitCode, signal, error, ...(pipeDrainTimedOut && { pipeDrainTimedOut }) });
    };

    child.stdout.on("data", (chunk: Buffer) => {
      callbacks.onActivity?.();
      stdout.push(chunk);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => callbacks.onStderrChunk(chunk));
    child.on("error", (err: Error) => {
      finish(null, null, `Failed to spawn worker "${this.name}" (${resolved}): ${err.message}`);
    });
    child.on("exit", (code, signal) => {
      if (exited) return;
      drainTimer = setTimeout(() => {
        pipeDrainTimedOut = true;
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code, signal);
      }, 250);
      drainTimer.unref();
    });
    child.on("close", (code, signal) => finish(code, signal));

    child.stdin.on("error", () => {
      // The worker may exit or close stdin before consuming the prompt (EPIPE).
    });
    child.stdin.end(req.prompt);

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
    const binPath = resolveBinary(this.cfg.command, env.PATH);
    if (!binPath) {
      return {
        ok: false,
        worker: this.name,
        error: `Worker executable "${this.cfg.command}" not found in PATH`,
      };
    }

    try {
      const { stdout, stderr } = await execFileAsync(
        binPath,
        this.cfg.versionArgs ?? ["--version"],
        { env, timeout: 5000, maxBuffer: 64 * 1024 },
      );
      return {
        ok: true,
        worker: this.name,
        binPath,
        version: (stdout || stderr).trim() || "unknown",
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
    return this.cfg.takeoverTemplate?.replaceAll("{{session_id}}", () => sessionId) ?? "";
  }
}
