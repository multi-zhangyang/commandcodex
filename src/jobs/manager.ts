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
  private readonly activeWriteLocks = new Map<string, string>();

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
    const nextRound = (parentMeta?.rework_round ?? 0) + 1;
    const maxRounds =
      input.maxReworkRounds ??
      parentMeta?.max_rework_rounds ??
      this.config.defaultMaxRework;

    if (nextRound > maxRounds && !input.force) {
      const driver = this.registry.get(workerName);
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
    const mode: ReviewMode = input.mode ?? "adversarial";
    const prompt = buildReviewPrompt(mode, input.scopeHint, input.focus);

    return this.launchAndWait({
      kind: "review",
      cwd,
      prompt,
      worker: input.worker ?? this.config.defaultWorker,
      model: input.model ?? this.config.defaultModel,
      permissionMode: "read-only",
      extraArgs: input.extraArgs ?? this.config.extraArgs,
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

  async shutdown(): Promise<void> {
    const pending = Array.from(this.activeJobs.values());
    for (const active of pending) {
      if (!active.settled) {
        active.meta.status = "cancelled";
        active.meta.error = "Server shutting down";
        active.handle.cancel();
      }
    }
    await Promise.allSettled(
      pending.map((active) =>
        Promise.race([
          active.completionPromise,
          new Promise<void>((resolve) => setTimeout(resolve, 1500)),
        ]),
      ),
    );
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

    if (!params.readOnly && !params.allowConcurrent) {
      const existingJobId = this.activeWriteLocks.get(params.cwd);
      if (existingJobId) {
        throw new Error(
          `Write lock active on "${params.cwd}" (running job: ${existingJobId}). ` +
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
      this.activeWriteLocks.set(params.cwd, jobId);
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
          this.store.writeMeta(active.meta);
        },
        onStdoutLine: (line) => {
          this.store.appendEventLine(jobId, line);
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
        },
        onStderrChunk: (chunk) => {
          this.store.appendStderr(jobId, chunk);
        },
        onExit: (result) => {
          void this.finalizeJob(active, result);
        },
      },
    );
    active.handle = handle;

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
    const durationMs = Date.now() - active.startedAtMs;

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
    if (fullMessage) {
      this.store.writeLastMessage(active.meta.job_id, fullMessage);
    }

    const gitEvidence = await collectGitEvidence(active.meta.cwd);
    const boundedDiffStat = truncateHead(
      gitEvidence.diff_stat,
      MAX_BRIEF_DIFF_STAT_CHARS,
    );
    gitEvidence.diff_stat = boundedDiffStat.truncated
      ? `${boundedDiffStat.content}\n...(truncated; inspect diff for full details)`
      : boundedDiffStat.content;

    const boundedMsg = truncateHead(fullMessage, MAX_BRIEF_MESSAGE_CHARS);

    const brief: JobBrief = {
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
      errors: snap.errors.length > 0 ? snap.errors : undefined,
      error: active.meta.error,
      takeover_command: active.meta.session_id
        ? active.driver.takeoverCommand(active.meta.session_id)
        : undefined,
      watch_command: `commandcodex watch ${active.meta.job_id}`,
      artifacts_dir: this.store.runDir(active.meta.job_id),
    };

    this.store.writeMeta(active.meta);
    this.store.writeSummary(active.meta.job_id, brief);

    if (
      !active.meta.read_only &&
      this.activeWriteLocks.get(active.meta.cwd) === active.meta.job_id
    ) {
      this.activeWriteLocks.delete(active.meta.cwd);
    }
    this.activeJobs.delete(active.meta.job_id);
    active.resolveCompletion(brief);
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
      commands_run: [],
      error: meta.error,
      takeover_command: meta.session_id
        ? `codex resume ${meta.session_id}`
        : undefined,
      watch_command: `commandcodex watch ${meta.job_id}`,
      artifacts_dir: this.store.runDir(meta.job_id),
    };
  }
}
