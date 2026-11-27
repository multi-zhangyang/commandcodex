import fs from "node:fs";
import path from "node:path";
import type { DriverRegistry } from "../drivers/driver.js";
import { JsonlStreamParser } from "../drivers/jsonl-parser.js";
import { collectFullDiff, collectGitEvidence } from "../git/inspector.js";
import { RunStore, truncateHead } from "../store/run-store.js";
import type {
  AppConfig,
  DriverExitResult,
  InspectSection,
  JobBrief,
  JobKind,
  JobMeta,
  JobStatus,
  PermissionMode,
  ReviewMode,
  WorkerDriver,
  WorkerHandle,
} from "../types.js";

const MAX_BRIEF_MESSAGE_CHARS = 6000;
const MAX_BRIEF_DIFF_STAT_CHARS = 3000;

interface ActiveJob {
  meta: JobMeta;
  driver: WorkerDriver;
  parser: JsonlStreamParser;
  handle: WorkerHandle;
  startedAtMs: number;
  completionPromise: Promise<JobBrief>;
  resolveCompletion: (brief: JobBrief) => void;
  timeoutTimer: NodeJS.Timeout;
  settled: boolean;
}

export interface DelegateInput {
  task: string;
  cwd: string;
  worker?: string;
  model?: string;
  permissionMode?: PermissionMode;
  extraArgs?: string[];
  waitSeconds?: number;
  timeoutSeconds?: number;
  maxReworkRounds?: number;
  allowConcurrent?: boolean;
}

export interface FollowupInput {
  feedback: string;
  jobId?: string;
  sessionId?: string;
  cwd?: string;
  worker?: string;
  model?: string;
  permissionMode?: PermissionMode;
  extraArgs?: string[];
  waitSeconds?: number;
  timeoutSeconds?: number;
  maxReworkRounds?: number;
  allowConcurrent?: boolean;
  force?: boolean;
}

export interface ReviewInput {
  cwd: string;
  mode?: ReviewMode;
  scopeHint?: string;
  focus?: string;
  worker?: string;
  model?: string;
  extraArgs?: string[];
  waitSeconds?: number;
  timeoutSeconds?: number;
}

function buildReviewPrompt(
  mode: ReviewMode,
  scopeHint?: string,
  focus?: string,
): string {
  const scope = scopeHint?.trim() || "current uncommitted working tree changes and recent local diff";
  const focusLine = focus?.trim() ? `\nSpecific review focus:\n${focus.trim()}\n` : "";

  if (mode === "standard") {
    return [
      "You are performing a READ-ONLY code review. Do NOT modify any files.",
      `Review scope: ${scope}.`,
      focusLine,
      "Inspect the relevant code and git diff, then report:",
      "1. Concrete bugs, regressions, or missing error handling (with file:line).",
      "2. Missing tests or verification gaps.",
      "3. Clear verdict: APPROVE or REQUEST_CHANGES.",
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    "You are performing a SKEPTICAL ADVERSARIAL CODE REVIEW (read-only). Do NOT modify any files.",
    `Review scope: ${scope}.`,
    focusLine,
    "Assume subtle bugs exist. Actively hunt for:",
    "- Architecture flaws, leaky abstractions, and violated invariants",
    "- Race conditions, async/cleanup leaks, process/file locking bugs",
    "- Edge cases, silent failures, and security/data-loss hazards",
    "- Missing tests or unverified claims",
    "",
    "Only cite issues you directly observed in files or diff, with exact file paths and line numbers.",
    "Conclude with severity-ranked findings and verdict: APPROVE or REQUEST_CHANGES.",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Orchestrates async worker runs, per-cwd write locks, Auto-Async deferral,
 * rework circuit breaking, and independent git evidence collection.
 */
export class JobManager {
  private readonly activeJobs = new Map<string, ActiveJob>();
  private readonly activeWriteLocks = new Map<string, Set<string>>();
  private readonly pendingGroupCleanup = new Map<
    string,
    { handle: WorkerHandle; timer: NodeJS.Timeout }
  >();

  constructor(
    private readonly config: AppConfig,
    private readonly store: RunStore,
    private readonly registry: DriverRegistry,
  ) {}

  async delegate(input: DelegateInput): Promise<JobBrief> {
    const cwd = this.validateCwd(input.cwd);
    const permissionMode = input.permissionMode ?? this.config.defaultPermissionMode;
    const readOnly = permissionMode === "read-only";

    return this.launchAndWait({
      kind: "delegate",
      cwd,
      prompt: input.task,
      worker: input.worker ?? this.config.defaultWorker,
      model: input.model ?? this.config.defaultModel,
      permissionMode,
      extraArgs: input.extraArgs ?? this.config.extraArgs,
      waitSeconds: input.waitSeconds,
      timeoutSeconds: input.timeoutSeconds,
      reworkRound: 0,
      maxReworkRounds: input.maxReworkRounds ?? this.config.defaultMaxRework,
      readOnly,
      allowConcurrent: input.allowConcurrent ?? false,
    });
  }

  async followup(input: FollowupInput): Promise<JobBrief> {
    const parentMeta = this.resolveParentMeta(input.jobId, input.sessionId);
    const sessionId = input.sessionId ?? parentMeta?.session_id;

    if (!sessionId) {
      throw new Error(
        parentMeta
          ? `Job ${parentMeta.job_id} does not have a recorded session_id yet; wait for initialization or start a fresh delegate task.`
          : "Either a valid job_id or session_id is required for worker_followup.",
      );
    }

    const cwd = this.validateCwd(input.cwd ?? parentMeta?.cwd ?? process.cwd());
    const workerName = input.worker ?? parentMeta?.worker ?? this.config.defaultWorker;
    const driver = this.registry.get(workerName);
    if (driver.capabilities && !driver.capabilities.resume) {
      throw new Error(`Worker "${driver.name}" does not support session resume`);
    }
    const nextRound = (parentMeta?.rework_round ?? 0) + 1;
    const maxRounds =
      input.maxReworkRounds ??
      parentMeta?.max_rework_rounds ??
      this.config.defaultMaxRework;

    if (nextRound > maxRounds && !input.force) {
      const jobId = parentMeta?.job_id ?? `session:${sessionId}`;
      return {
        job_id: jobId,
        worker: workerName,
        kind: "followup",
        status: parentMeta?.status ?? "completed",
        cwd,
        session_id: sessionId,
        parent_job_id: parentMeta?.job_id,
        rework_round: nextRound - 1,
        max_rework_rounds: maxRounds,
        duration_ms: 0,
        commands_run: [],
        logs_truncated: parentMeta?.logs_truncated || undefined,
        takeover_command: driver.takeoverCommand(sessionId),
        watch_command: `commandcodex watch ${jobId}`,
        artifacts_dir: parentMeta
          ? this.store.runDir(parentMeta.job_id)
          : this.store.runsDir,
        circuit_breaker: {
          triggered: true,
          rework_round: nextRound,
          max_rework_rounds: maxRounds,
          hint:
            `Rework circuit breaker triggered (attempted round ${nextRound} > max ${maxRounds}). ` +
            "Stop automatic retries and report the blocker to the user, or call worker_followup with force=true if explicitly approved.",
        },
      };
    }

    const permissionMode =
      input.permissionMode ??
      parentMeta?.permission_mode ??
      this.config.defaultPermissionMode;
    const readOnly = permissionMode === "read-only";

    return this.launchAndWait({
      kind: "followup",
      cwd,
      prompt: input.feedback,
      worker: workerName,
      model: input.model ?? parentMeta?.model ?? this.config.defaultModel,
      permissionMode,
      extraArgs: input.extraArgs ?? this.config.extraArgs,
      sessionId,
      parentJobId: parentMeta?.job_id,
      waitSeconds: input.waitSeconds,
      timeoutSeconds: input.timeoutSeconds,
      reworkRound: nextRound,
      maxReworkRounds: maxRounds,
      readOnly,
      allowConcurrent: input.allowConcurrent ?? false,
    });
  }

  async review(input: ReviewInput): Promise<JobBrief> {
    const cwd = this.validateCwd(input.cwd);
    const driver = this.registry.get(input.worker ?? this.config.defaultWorker);
    if (driver.capabilities && !driver.capabilities.readOnly) {
      throw new Error(`Worker "${driver.name}" does not support read-only mode`);
    }
    const mode: ReviewMode = input.mode ?? "adversarial";
    const prompt = buildReviewPrompt(mode, input.scopeHint, input.focus);

    const effectiveExtraArgs =
      input.extraArgs ?? (driver.sanitizeReadOnlyArgs
        ? driver.sanitizeReadOnlyArgs(this.config.extraArgs)
        : this.config.extraArgs);

    return this.launchAndWait({
      kind: "review",
      cwd,
      prompt,
      worker: driver.name,
      model: input.model ?? this.config.defaultModel,
      permissionMode: "read-only",
      extraArgs: effectiveExtraArgs,
      waitSeconds: input.waitSeconds,
      timeoutSeconds: input.timeoutSeconds,
      reworkRound: 0,
      maxReworkRounds: this.config.defaultMaxRework,
      readOnly: true,
      allowConcurrent: true,
    });
  }

  async wait(jobId: string, waitSeconds?: number): Promise<JobBrief> {
    const active = this.activeJobs.get(jobId);
    if (!active) {
      const summary = this.store.getSummary(jobId);
      if (summary) return summary;
      const meta = this.store.getMeta(jobId);
      if (meta) return this.briefFromStoredMeta(meta);
      throw new Error(`Job "${jobId}" not found.`);
    }

    const boundedWait = this.clampWaitSeconds(
      waitSeconds ?? Math.min(45, this.config.maxWaitSeconds),
    );
    return this.waitForCompletionOrDefer(active, boundedWait);
  }

  status(jobId?: string, limit = 10): JobBrief | { jobs: JobBrief[] } {
    if (jobId) {
      const active = this.activeJobs.get(jobId);
      if (active) {
        return this.buildRunningBrief(active);
      }
      const summary = this.store.getSummary(jobId);
      if (summary) return summary;
      const meta = this.store.getMeta(jobId);
      if (meta) return this.briefFromStoredMeta(meta);
      throw new Error(`Job "${jobId}" not found.`);
    }

    const metas = this.store.listRuns(limit);
    const jobs = metas.map((meta) => {
      const active = this.activeJobs.get(meta.job_id);
      if (active) return this.buildRunningBrief(active);
      return this.store.getSummary(meta.job_id) ?? this.briefFromStoredMeta(meta);
    });
    return { jobs };
  }

  async cancel(jobId: string): Promise<JobBrief> {
    const active = this.activeJobs.get(jobId);
    if (!active) {
      const meta = this.store.getMeta(jobId);
      if (!meta) {
        throw new Error(`Job "${jobId}" not found.`);
      }
      if (meta.status === "running") {
        // Stale metadata from a previous crashed process.
        meta.status = "cancelled";
        meta.finished_at = new Date().toISOString();
        meta.updated_at = meta.finished_at;
        meta.error = "Marked cancelled (process no longer active)";
        this.store.writeMeta(meta);
        const brief = this.briefFromStoredMeta(meta);
        this.store.writeSummary(jobId, brief);
        return brief;
      }
      return this.store.getSummary(jobId) ?? this.briefFromStoredMeta(meta);
    }

    active.meta.status = "cancelled";
    active.meta.error = "Cancelled by supervisor";
    this.scheduleGroupCleanup(jobId, active.handle, 3200);
    active.handle.cancel();
    return active.completionPromise;
  }

  async inspect(
    jobId: string,
    section: InspectSection,
    options: { tailLines?: number; maxChars?: number } = {},
  ): Promise<Record<string, unknown>> {
    const meta = this.activeJobs.get(jobId)?.meta ?? this.store.getMeta(jobId);
    if (!meta) {
      throw new Error(`Job "${jobId}" not found.`);
    }

    if (section === "diff") {
      const diff = await collectFullDiff(meta.cwd, options.maxChars ?? 20_000);
      return {
        job_id: jobId,
        cwd: meta.cwd,
        section,
        content: diff.content,
        truncated: diff.truncated,
      };
    }

    const artifact = this.store.readArtifact(jobId, section, options);
    return {
      job_id: jobId,
      section,
      ...artifact,
    };
  }

  async shutdown(graceMs = 2000): Promise<void> {
    const pending = Array.from(this.activeJobs.values());
    const cancelGrace = Math.max(200, graceMs - 500);
    for (const active of pending) {
      if (!active.settled) {
        active.meta.status = "cancelled";
        active.meta.error = "Server shutting down";
        active.handle.cancel(cancelGrace);
      }
    }
    await Promise.allSettled(
      pending.map((active) =>
        Promise.race([
          active.completionPromise,
          new Promise<void>((resolve) => setTimeout(resolve, graceMs)),
        ]),
      ),
    );
    for (const active of pending) {
      // Unconditionally ensure the entire process group is gone even if the parent already exited.
      const tracked = this.pendingGroupCleanup.get(active.meta.job_id);
      if (tracked) {
        clearTimeout(tracked.timer);
        this.pendingGroupCleanup.delete(active.meta.job_id);
      }
      active.handle.forceKill?.();
    }
    for (const [jobId, entry] of this.pendingGroupCleanup.entries()) {
      clearTimeout(entry.timer);
      entry.handle.forceKill?.();
      this.pendingGroupCleanup.delete(jobId);
    }
  }

  private scheduleGroupCleanup(
    jobId: string,
    handle: WorkerHandle,
    ttlMs: number,
  ): void {
    const existing = this.pendingGroupCleanup.get(jobId);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      this.pendingGroupCleanup.delete(jobId);
    }, ttlMs);
    timer.unref();
    this.pendingGroupCleanup.set(jobId, { handle, timer });
  }

  private acquireWriteLock(cwd: string, jobId: string): void {
    let owners = this.activeWriteLocks.get(cwd);
    if (!owners) {
      owners = new Set<string>();
      this.activeWriteLocks.set(cwd, owners);
    }
    owners.add(jobId);
  }

  private releaseWriteLock(cwd: string, jobId: string): void {
    const owners = this.activeWriteLocks.get(cwd);
    if (!owners) return;
    owners.delete(jobId);
    if (owners.size === 0) {
      this.activeWriteLocks.delete(cwd);
    }
  }

  private validateCwd(rawCwd: string): string {
    const resolved = path.resolve(rawCwd);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Working directory does not exist: ${resolved}`);
    }
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      throw new Error(`Working directory is not a directory: ${resolved}`);
    }
    return resolved;
  }

  private resolveParentMeta(
    jobId?: string,
    sessionId?: string,
  ): JobMeta | undefined {
    if (jobId) {
      return this.activeJobs.get(jobId)?.meta ?? this.store.getMeta(jobId);
    }
    if (sessionId) {
      for (const active of this.activeJobs.values()) {
        if (active.meta.session_id === sessionId) {
          return active.meta;
        }
      }
      return this.store.findLatestBySessionId(sessionId);
    }
    return undefined;
  }

  private clampWaitSeconds(seconds: number): number {
    if (!Number.isFinite(seconds)) return this.config.defaultWaitSeconds;
    return Math.min(this.config.maxWaitSeconds, Math.max(0, seconds));
  }

  private markLogsTruncated(active: ActiveJob): void {
    if (active.meta.logs_truncated) return;
    active.meta.logs_truncated = true;
    active.meta.updated_at = new Date().toISOString();
    this.store.writeMeta(active.meta);
  }

  private async launchAndWait(params: {
    kind: JobKind;
    cwd: string;
    prompt: string;
    worker: string;
    model?: string;
    permissionMode: PermissionMode;
    extraArgs: string[];
    sessionId?: string;
    parentJobId?: string;
    waitSeconds?: number;
    timeoutSeconds?: number;
    reworkRound: number;
    maxReworkRounds: number;
    readOnly: boolean;
    allowConcurrent: boolean;
  }): Promise<JobBrief> {
    const driver = this.registry.get(params.worker);
    if (params.readOnly && driver.capabilities && !driver.capabilities.readOnly) {
      throw new Error(`Worker "${driver.name}" does not support read-only mode`);
    }

    if (!params.readOnly && !params.allowConcurrent) {
      const owners = this.activeWriteLocks.get(params.cwd);
      if (owners && owners.size > 0) {
        const runningList = Array.from(owners).join(", ");
        throw new Error(
          `Write lock active on "${params.cwd}" (running job(s): ${runningList}). ` +
            "Wait for it with worker_wait, cancel it, or pass allow_concurrent=true to override.",
        );
      }
    }

    const jobId = this.store.createJobId();
    const now = new Date().toISOString();
    const meta: JobMeta = {
      job_id: jobId,
      worker: driver.name,
      kind: params.kind,
      cwd: params.cwd,
      status: "running",
      permission_mode: params.permissionMode,
      model: params.model,
      session_id: params.sessionId,
      parent_job_id: params.parentJobId,
      rework_round: params.reworkRound,
      max_rework_rounds: params.maxReworkRounds,
      read_only: params.readOnly,
      created_at: now,
      updated_at: now,
    };

    this.store.createRun(meta, params.prompt);

    if (!params.readOnly) {
      this.acquireWriteLock(params.cwd, jobId);
    }

    const parser = new JsonlStreamParser();
    let resolveCompletion!: (brief: JobBrief) => void;
    const completionPromise = new Promise<JobBrief>((resolve) => {
      resolveCompletion = resolve;
    });

    const timeoutSec = Math.max(
      1,
      params.timeoutSeconds ?? this.config.defaultTimeoutSeconds,
    );
    const timeoutTimer = setTimeout(() => {
      const job = this.activeJobs.get(jobId);
      if (!job || job.settled) return;
      job.meta.status = "timed_out";
      job.meta.error = `Timed out after ${timeoutSec}s`;
      this.scheduleGroupCleanup(jobId, job.handle, 3200);
      job.handle.cancel();
    }, timeoutSec * 1000);
    timeoutTimer.unref();

    const active: ActiveJob = {
      meta,
      driver,
      parser,
      handle: { pid: undefined, cancel: () => {} },
      startedAtMs: Date.now(),
      completionPromise,
      resolveCompletion,
      timeoutTimer,
      settled: false,
    };
    this.activeJobs.set(jobId, active);

    try {
      const handle = driver.start(
        {
          jobId,
          kind: params.kind,
          cwd: params.cwd,
          prompt: params.prompt,
          sessionId: params.sessionId,
          model: params.model,
          permissionMode: params.permissionMode,
          extraArgs: params.extraArgs,
        },
        {
          onSpawned: (pid) => {
            active.meta.pid = pid;
            active.meta.updated_at = new Date().toISOString();
            try {
              this.store.writeMeta(active.meta);
            } catch (err) {
              console.error(
                `[commandcodex] writeMeta error for ${jobId}:`,
                err instanceof Error ? err.message : String(err),
              );
            }
          },
          onStdoutLine: (line) => {
            try {
              if (this.store.appendEventLine(jobId, line).truncated) {
                this.markLogsTruncated(active);
              }
            } catch (err) {
              console.error(
                `[commandcodex] appendEventLine error for ${jobId}:`,
                err instanceof Error ? err.message : String(err),
              );
            }
            try {
              const events = parser.push(`${line}\n`);
              let metaChanged = false;
              for (const ev of events) {
                if (ev.sessionId && active.meta.session_id !== ev.sessionId) {
                  active.meta.session_id = ev.sessionId;
                  metaChanged = true;
                }
                if (ev.usage) {
                  active.meta.usage = ev.usage;
                  metaChanged = true;
                }
              }
              if (metaChanged) {
                active.meta.updated_at = new Date().toISOString();
                this.store.writeMeta(active.meta);
              }
            } catch (err) {
              console.error(
                `[commandcodex] stdout parse/meta error for ${jobId}:`,
                err instanceof Error ? err.message : String(err),
              );
            }
          },
          onStderrChunk: (chunk) => {
            try {
              if (this.store.appendStderr(jobId, chunk).truncated) {
                this.markLogsTruncated(active);
              }
            } catch (err) {
              console.error(
                `[commandcodex] appendStderr error for ${jobId}:`,
                err instanceof Error ? err.message : String(err),
              );
            }
          },
          onExit: (result) => {
            void this.finalizeJob(active, result);
          },
        },
      );
      active.handle = handle;
    } catch (err) {
      active.settled = true;
      clearTimeout(timeoutTimer);
      this.activeJobs.delete(jobId);
      if (!params.readOnly) {
        this.releaseWriteLock(params.cwd, jobId);
      }
      const message = err instanceof Error ? err.message : String(err);
      active.meta.status = "failed";
      active.meta.finished_at = new Date().toISOString();
      active.meta.updated_at = active.meta.finished_at;
      active.meta.duration_ms = Date.now() - active.startedAtMs;
      active.meta.error = message;
      try {
        this.store.writeMeta(active.meta);
      } catch {
        // Best effort rollback metadata write.
      }
      active.resolveCompletion(this.briefFromStoredMeta(active.meta));
      throw err;
    }

    const waitSeconds = this.clampWaitSeconds(
      params.waitSeconds ?? this.config.defaultWaitSeconds,
    );
    return this.waitForCompletionOrDefer(active, waitSeconds);
  }

  private async waitForCompletionOrDefer(
    active: ActiveJob,
    waitSeconds: number,
  ): Promise<JobBrief> {
    if (waitSeconds <= 0) {
      return this.buildRunningBrief(active);
    }

    const sentinel = Symbol("timeout");
    const result = await Promise.race([
      active.completionPromise,
      new Promise<typeof sentinel>((resolve) => {
        const timer = setTimeout(() => resolve(sentinel), waitSeconds * 1000);
        timer.unref();
      }),
    ]);

    if (result === sentinel) {
      return this.buildRunningBrief(active);
    }
    return result;
  }

  private async finalizeJob(
    active: ActiveJob,
    exitResult: DriverExitResult,
  ): Promise<void> {
    if (active.settled) return;
    active.settled = true;
    clearTimeout(active.timeoutTimer);

    let brief: JobBrief | undefined;
    const durationMs = Date.now() - active.startedAtMs;

    try {
      // Flush any remaining parser buffer.
      active.parser.flush();
      const snap = active.parser.getSnapshot();

      if (snap.sessionId && !active.meta.session_id) {
        active.meta.session_id = snap.sessionId;
      }
      if (snap.usage) {
        active.meta.usage = snap.usage;
      }

      const finishedAt = new Date().toISOString();
      let status: JobStatus = active.meta.status;
      if (status === "running") {
        status =
          exitResult.error || exitResult.exitCode !== 0 ? "failed" : "completed";
      }

      active.meta.status = status;
      active.meta.finished_at = finishedAt;
      active.meta.updated_at = finishedAt;
      active.meta.duration_ms = durationMs;
      active.meta.exit_code = exitResult.exitCode;
      active.meta.signal = exitResult.signal;
      if (exitResult.error && !active.meta.error) {
        active.meta.error = exitResult.error;
      } else if (
        status === "failed" &&
        !active.meta.error &&
        snap.errors.length > 0
      ) {
        active.meta.error = snap.errors[snap.errors.length - 1];
      }

      const fullMessage =
        snap.lastAgentMessage ||
        (snap.rawTailLines.length > 0 ? snap.rawTailLines.join("\n") : "");

      const artifactErrors: string[] = [];
      if (fullMessage) {
        try {
          this.store.writeLastMessage(active.meta.job_id, fullMessage);
        } catch (err) {
          artifactErrors.push(
            `writeLastMessage failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      let gitEvidence;
      try {
        gitEvidence = await collectGitEvidence(active.meta.cwd);
        const boundedDiffStat = truncateHead(
          gitEvidence.diff_stat,
          MAX_BRIEF_DIFF_STAT_CHARS,
        );
        gitEvidence.diff_stat = boundedDiffStat.truncated
          ? `${boundedDiffStat.content}\n...(truncated; inspect diff for full details)`
          : boundedDiffStat.content;
      } catch (err) {
        gitEvidence = {
          is_git_repo: false,
          changed_files: [],
          diff_stat: "",
          error: err instanceof Error ? err.message : String(err),
        };
      }

      const boundedMsg = truncateHead(fullMessage, MAX_BRIEF_MESSAGE_CHARS);

      brief = {
        job_id: active.meta.job_id,
        worker: active.meta.worker,
        kind: active.meta.kind,
        status: active.meta.status,
        cwd: active.meta.cwd,
        session_id: active.meta.session_id,
        parent_job_id: active.meta.parent_job_id,
        rework_round: active.meta.rework_round,
        max_rework_rounds: active.meta.max_rework_rounds,
        duration_ms: durationMs,
        exit_code: active.meta.exit_code,
        usage: active.meta.usage,
        git_evidence: gitEvidence,
        commands_run: snap.commandsRun.slice(-15),
        last_message: boundedMsg.content || undefined,
        last_message_truncated: boundedMsg.truncated || undefined,
        logs_truncated: active.meta.logs_truncated || undefined,
        errors: snap.errors.length > 0 ? snap.errors : undefined,
        error: active.meta.error,
        takeover_command: active.meta.session_id
          ? active.driver.takeoverCommand(active.meta.session_id)
          : undefined,
        watch_command: `commandcodex watch ${active.meta.job_id}`,
        artifacts_dir: this.store.runDir(active.meta.job_id),
      };

      try {
        this.store.writeMeta(active.meta);
      } catch (err) {
        artifactErrors.push(
          `writeMeta failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      try {
        this.store.writeSummary(active.meta.job_id, brief);
      } catch (err) {
        artifactErrors.push(
          `writeSummary failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (artifactErrors.length > 0) {
        const joined = artifactErrors.join("; ");
        console.error(
          `[commandcodex] artifact persistence warning for ${active.meta.job_id}: ${joined}`,
        );
        brief.error = brief.error ? `${brief.error}; ${joined}` : joined;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `[commandcodex] finalizeJob error for ${active.meta.job_id}: ${message}`,
      );
      if (active.meta.status === "running") {
        active.meta.status = "failed";
      }
      active.meta.error = active.meta.error
        ? `${active.meta.error}; ${message}`
        : message;
      active.meta.duration_ms = durationMs;
      brief = this.briefFromStoredMeta(active.meta);
    } finally {
      if (!active.meta.read_only) {
        this.releaseWriteLock(active.meta.cwd, active.meta.job_id);
      }
      this.activeJobs.delete(active.meta.job_id);
      active.resolveCompletion(brief ?? this.briefFromStoredMeta(active.meta));
    }
  }

  private buildRunningBrief(active: ActiveJob): JobBrief {
    const snap = active.parser.getSnapshot();
    const sessionId = active.meta.session_id ?? snap.sessionId;
    return {
      job_id: active.meta.job_id,
      worker: active.meta.worker,
      kind: active.meta.kind,
      status: "running",
      cwd: active.meta.cwd,
      session_id: sessionId,
      parent_job_id: active.meta.parent_job_id,
      rework_round: active.meta.rework_round,
      max_rework_rounds: active.meta.max_rework_rounds,
      duration_ms: Date.now() - active.startedAtMs,
      usage: active.meta.usage ?? snap.usage,
      logs_truncated: active.meta.logs_truncated || undefined,
      commands_run: snap.commandsRun.slice(-10),
      recent_activity: snap.recentActivity.slice(-10),
      errors: snap.errors.length > 0 ? snap.errors : undefined,
      takeover_command: sessionId
        ? active.driver.takeoverCommand(sessionId)
        : undefined,
      watch_command: `commandcodex watch ${active.meta.job_id}`,
      artifacts_dir: this.store.runDir(active.meta.job_id),
      hint:
        "Worker is still running in the background (Auto-Async deferral). " +
        "Use worker_wait(job_id) to wait for completion, worker_status(job_id) to poll, or worker_cancel(job_id) to abort.",
    };
  }

  private briefFromStoredMeta(meta: JobMeta): JobBrief {
    let takeoverCommand: string | undefined;
    if (meta.session_id) {
      try {
        takeoverCommand = this.registry.get(meta.worker).takeoverCommand(meta.session_id);
      } catch {
        // Historical jobs may refer to a driver that is no longer configured.
      }
    }
    return {
      job_id: meta.job_id,
      worker: meta.worker,
      kind: meta.kind,
      status: meta.status,
      cwd: meta.cwd,
      session_id: meta.session_id,
      parent_job_id: meta.parent_job_id,
      rework_round: meta.rework_round,
      max_rework_rounds: meta.max_rework_rounds,
      duration_ms: meta.duration_ms ?? 0,
      exit_code: meta.exit_code,
      usage: meta.usage,
      logs_truncated: meta.logs_truncated || undefined,
      commands_run: [],
      error: meta.error,
      takeover_command: takeoverCommand,
      watch_command: `commandcodex watch ${meta.job_id}`,
      artifacts_dir: this.store.runDir(meta.job_id),
    };
  }
}
