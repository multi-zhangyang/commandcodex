import fs from "node:fs";
import path from "node:path";
import type { DriverRegistry } from "../drivers/driver.js";
import { JsonlStreamParser } from "../drivers/jsonl-parser.js";
import {
  collectFullDiff,
  collectGitEvidence,
  collectGitFingerprint,
  type GitFingerprint,
} from "../git/inspector.js";
import { BindingStore } from "../store/binding-store.js";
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
  SessionBinding,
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
  persistBinding: boolean;
  resumedSession: boolean;
  existingCreatedAt?: string;
}

export interface SendInput {
  message: string;
  cwd: string;
  conversationId?: string;
  worker?: string;
  model?: string;
  permissionMode?: PermissionMode;
  extraArgs?: string[];
  waitSeconds?: number;
  timeoutSeconds?: number;
  newSession?: boolean;
}

export interface ReviewInput {
  cwd: string;
  conversationId?: string;
  mode?: ReviewMode;
  scopeHint?: string;
  focus?: string;
  worker?: string;
  model?: string;
  extraArgs?: string[];
  waitSeconds?: number;
  timeoutSeconds?: number;
  freshSession?: boolean;
}

export interface SessionActionInput {
  action: "get" | "reset" | "bind" | "list";
  conversationId?: string;
  sessionId?: string;
  cwd?: string;
  worker?: string;
}

function normalizeConversationId(
  rawConversationId: string | undefined,
  resolvedCwd: string,
): string {
  const trimmed = rawConversationId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : `cwd:${resolvedCwd}`;
}

function buildDriftSyncNote(
  binding: SessionBinding,
  cwd: string,
  currentFp: GitFingerprint | undefined,
): string | undefined {
  const notes: string[] = [];
  if (binding.cwd !== cwd) {
    notes.push(`working directory moved from ${binding.cwd} to ${cwd}`);
  }
  if (
    binding.last_git_fingerprint &&
    currentFp &&
    currentFp.fingerprint !== binding.last_git_fingerprint
  ) {
    const fileSummary =
      currentFp.files.length > 0
        ? currentFp.files.slice(0, 20).join(", ")
        : "clean/committed";
    notes.push(
      `repository changed since your last turn (HEAD=${currentFp.head ?? "?"}, dirty files: ${fileSummary}). Re-read relevant files before making assumptions`,
    );
  }
  if (notes.length === 0) return undefined;
  return `[Workspace sync note: ${notes.join("; ")}.]\n\n`;
}

function buildReviewPrompt(
  mode: ReviewMode,
  scopeHint?: string,
  focus?: string,
): string {
  const scope =
    scopeHint?.trim() ||
    "current uncommitted working tree changes and recent local diff";
  const focusLine = focus?.trim()
    ? `\nSpecific review focus:\n${focus.trim()}\n`
    : "";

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
 * Orchestrates 1:1 paired worker sessions bound to Antigravity conversations,
 * serial turn execution, Auto-Async deferral, workspace drift sync, and git evidence.
 */
export class JobManager {
  private readonly activeJobs = new Map<string, ActiveJob>();
  private readonly activeByCwd = new Map<string, string>();
  private readonly activeByConversation = new Map<string, string>();
  private readonly pendingGroupCleanup = new Map<
    string,
    { handle: WorkerHandle; timer: NodeJS.Timeout }
  >();

  constructor(
    private readonly config: AppConfig,
    private readonly store: RunStore,
    private readonly bindingStore: BindingStore,
    private readonly registry: DriverRegistry,
  ) {}

  async send(input: SendInput): Promise<JobBrief> {
    const cwd = this.validateCwd(input.cwd);
    const conversationId = normalizeConversationId(input.conversationId, cwd);
    this.assertNotBusy(conversationId, cwd);

    const workerName = input.worker ?? this.config.defaultWorker;
    const driver = this.registry.get(workerName);
    const permissionMode = input.permissionMode ?? this.config.defaultPermissionMode;
    const readOnly = permissionMode === "read-only";
    if (readOnly && driver.capabilities && !driver.capabilities.readOnly) {
      throw new Error(`Worker "${driver.name}" does not support read-only mode`);
    }

    let existingBinding = this.bindingStore.get(conversationId);
    if (input.newSession) {
      if (existingBinding) {
        this.bindingStore.delete(conversationId);
        existingBinding = undefined;
      }
    }

    const canResume =
      Boolean(existingBinding) &&
      existingBinding!.worker === driver.name &&
      driver.capabilities?.resume !== false;

    let prompt = input.message;
    let sessionId: string | undefined;
    let parentJobId: string | undefined;
    let turnNumber = 1;
    let existingCreatedAt: string | undefined;

    if (canResume && existingBinding) {
      sessionId = existingBinding.session_id;
      parentJobId = existingBinding.last_job_id;
      turnNumber = existingBinding.turn_count + 1;
      existingCreatedAt = existingBinding.created_at;

      const currentFp = await collectGitFingerprint(cwd);
      const syncNote = buildDriftSyncNote(existingBinding, cwd, currentFp);
      if (syncNote) {
        prompt = `${syncNote}${prompt}`;
      }
    }

    return this.launchAndWait({
      kind: "send",
      resume: canResume,
      cwd,
      conversationId,
      prompt,
      worker: driver.name,
      model: input.model ?? this.config.defaultModel,
      permissionMode,
      extraArgs: input.extraArgs ?? this.config.extraArgs,
      sessionId,
      parentJobId,
      turnNumber,
      waitSeconds: input.waitSeconds,
      timeoutSeconds: input.timeoutSeconds,
      readOnly,
      persistBinding: true,
      existingCreatedAt,
    });
  }

  async review(input: ReviewInput): Promise<JobBrief> {
    const cwd = this.validateCwd(input.cwd);
    const conversationId = normalizeConversationId(input.conversationId, cwd);
    this.assertNotBusy(conversationId, cwd);

    const driver = this.registry.get(input.worker ?? this.config.defaultWorker);
    if (driver.capabilities && !driver.capabilities.readOnly) {
      throw new Error(`Worker "${driver.name}" does not support read-only mode`);
    }

    const mode: ReviewMode = input.mode ?? "adversarial";
    let prompt = buildReviewPrompt(mode, input.scopeHint, input.focus);

    const effectiveExtraArgs =
      input.extraArgs ??
      (driver.sanitizeReadOnlyArgs
        ? driver.sanitizeReadOnlyArgs(this.config.extraArgs)
        : this.config.extraArgs);

    const existingBinding = !input.freshSession
      ? this.bindingStore.get(conversationId)
      : undefined;
    const canResumePaired =
      Boolean(existingBinding) &&
      existingBinding!.worker === driver.name &&
      driver.capabilities?.resume !== false;

    let sessionId: string | undefined;
    let parentJobId: string | undefined;
    let turnNumber = 1;

    if (canResumePaired && existingBinding) {
      sessionId = existingBinding.session_id;
      parentJobId = existingBinding.last_job_id;
      turnNumber = existingBinding.turn_count + 1;
      const currentFp = await collectGitFingerprint(cwd);
      const syncNote = buildDriftSyncNote(existingBinding, cwd, currentFp);
      if (syncNote) {
        prompt = `${syncNote}${prompt}`;
      }
    }

    return this.launchAndWait({
      kind: "review",
      resume: canResumePaired,
      cwd,
      conversationId,
      prompt,
      worker: driver.name,
      model: input.model ?? this.config.defaultModel,
      permissionMode: "read-only",
      extraArgs: effectiveExtraArgs,
      sessionId,
      parentJobId,
      turnNumber,
      waitSeconds: input.waitSeconds,
      timeoutSeconds: input.timeoutSeconds,
      readOnly: true,
      persistBinding: false,
    });
  }

  session(input: SessionActionInput): Record<string, unknown> {
    if (input.action === "list") {
      return { bindings: this.bindingStore.list() };
    }

    const cwd = input.cwd ? this.validateCwd(input.cwd) : undefined;
    const conversationId = input.conversationId?.trim() || (cwd ? `cwd:${cwd}` : undefined);
    if (!conversationId) {
      throw new Error(
        `conversation_id (or cwd) is required for worker_session action "${input.action}".`,
      );
    }

    if (input.action === "get") {
      const binding = this.bindingStore.get(conversationId);
      const activeJobId = this.activeByConversation.get(conversationId);
      return {
        conversation_id: conversationId,
        bound: Boolean(binding),
        binding: binding ?? null,
        active_job_id: activeJobId ?? null,
        takeover_command: binding
          ? this.resolveTakeoverCommand(binding.worker, binding.session_id)
          : undefined,
      };
    }

    if (input.action === "reset") {
      const activeJobId = this.activeByConversation.get(conversationId);
      if (activeJobId) {
        throw new Error(
          `Cannot reset binding while job ${activeJobId} is still running. Call worker_wait or worker_cancel first.`,
        );
      }
      const prev = this.bindingStore.get(conversationId);
      const removed = this.bindingStore.delete(conversationId);
      return {
        reset: removed,
        conversation_id: conversationId,
        previous_session_id: prev?.session_id ?? null,
      };
    }

    // action === "bind"
    if (!input.sessionId?.trim()) {
      throw new Error("session_id is required for worker_session action 'bind'.");
    }
    if (!cwd) {
      throw new Error("cwd is required for worker_session action 'bind'.");
    }
    const activeJobId = this.activeByConversation.get(conversationId);
    if (activeJobId) {
      throw new Error(
        `Cannot rebind while job ${activeJobId} is still running. Call worker_wait or worker_cancel first.`,
      );
    }
    const workerName = input.worker ?? this.config.defaultWorker;
    const driver = this.registry.get(workerName);
    const now = new Date().toISOString();
    const existing = this.bindingStore.get(conversationId);
    const binding: SessionBinding = {
      conversation_id: conversationId,
      worker: driver.name,
      session_id: input.sessionId.trim(),
      cwd,
      turn_count: existing?.turn_count ?? 0,
      last_job_id: existing?.last_job_id ?? "",
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    this.bindingStore.set(binding);
    return {
      bound: true,
      binding,
      takeover_command: driver.takeoverCommand(binding.session_id),
    };
  }

  async wait(
    jobId?: string,
    waitSeconds?: number,
    conversationId?: string,
  ): Promise<JobBrief> {
    const resolvedJobId = this.resolveJobIdForControl(jobId, conversationId);
    const active = this.activeJobs.get(resolvedJobId);
    if (!active) {
      const summary = this.store.getSummary(resolvedJobId);
      if (summary) return summary;
      const meta = this.store.getMeta(resolvedJobId);
      if (meta) return this.briefFromStoredMeta(meta);
      throw new Error(`Job "${resolvedJobId}" not found.`);
    }

    const boundedWait = this.clampWaitSeconds(
      waitSeconds ?? Math.min(45, this.config.maxWaitSeconds),
    );
    return this.waitForCompletionOrDefer(active, boundedWait);
  }

  status(
    jobId?: string,
    limit = 10,
    conversationId?: string,
  ): JobBrief | {
    conversation_id?: string;
    binding: SessionBinding | null;
    active_job_id: string | null;
    jobs: JobBrief[];
  } {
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

    const trimmedConv = conversationId?.trim();
    const binding = trimmedConv ? this.bindingStore.get(trimmedConv) ?? null : null;
    const activeJobId = trimmedConv
      ? this.activeByConversation.get(trimmedConv) ?? null
      : null;

    const metas = this.store.listRuns(limit);
    const jobs = metas.map((meta) => {
      const active = this.activeJobs.get(meta.job_id);
      if (active) return this.buildRunningBrief(active);
      return this.store.getSummary(meta.job_id) ?? this.briefFromStoredMeta(meta);
    });
    return {
      conversation_id: trimmedConv,
      binding,
      active_job_id: activeJobId,
      jobs,
    };
  }

  async cancel(jobId?: string, conversationId?: string): Promise<JobBrief> {
    const resolvedJobId = this.resolveJobIdForControl(jobId, conversationId);
    const active = this.activeJobs.get(resolvedJobId);
    if (!active) {
      const meta = this.store.getMeta(resolvedJobId);
      if (!meta) {
        throw new Error(`Job "${resolvedJobId}" not found.`);
      }
      if (meta.status === "running") {
        meta.status = "cancelled";
        meta.finished_at = new Date().toISOString();
        meta.updated_at = meta.finished_at;
        meta.error = "Marked cancelled (process no longer active)";
        this.store.writeMeta(meta);
        const brief = this.briefFromStoredMeta(meta);
        this.store.writeSummary(resolvedJobId, brief);
        return brief;
      }
      return this.store.getSummary(resolvedJobId) ?? this.briefFromStoredMeta(meta);
    }

    active.meta.status = "cancelled";
    active.meta.error = "Cancelled by supervisor";
    this.scheduleGroupCleanup(resolvedJobId, active.handle, 3200);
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

  private assertNotBusy(conversationId: string, cwd: string): void {
    const convJob = this.activeByConversation.get(conversationId);
    if (convJob) {
      throw new Error(
        `Conversation "${conversationId}" already has an active turn running (job: ${convJob}). ` +
          "Wait for it with worker_wait or abort it with worker_cancel before sending another turn.",
      );
    }
    const cwdJob = this.activeByCwd.get(cwd);
    if (cwdJob) {
      throw new Error(
        `Working directory "${cwd}" already has an active turn running (job: ${cwdJob}). ` +
          "Wait for it with worker_wait or abort it with worker_cancel before sending another turn.",
      );
    }
  }

  private resolveJobIdForControl(
    explicitJobId?: string,
    conversationId?: string,
  ): string {
    if (explicitJobId?.trim()) return explicitJobId.trim();
    const trimmedConv = conversationId?.trim();
    if (trimmedConv) {
      const activeForConv = this.activeByConversation.get(trimmedConv);
      if (activeForConv) return activeForConv;
      const binding = this.bindingStore.get(trimmedConv);
      if (binding?.last_job_id) return binding.last_job_id;
    }
    if (this.activeJobs.size === 1) {
      return Array.from(this.activeJobs.keys())[0];
    }
    throw new Error(
      "job_id is required (no single active job could be inferred for this conversation).",
    );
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

  private clampWaitSeconds(seconds: number): number {
    if (!Number.isFinite(seconds)) return this.config.defaultWaitSeconds;
    return Math.min(this.config.maxWaitSeconds, Math.max(0, seconds));
  }

  private persistBindingRecord(
    active: ActiveJob,
    fp?: GitFingerprint,
  ): void {
    if (!active.persistBinding || !active.meta.conversation_id || !active.meta.session_id) {
      return;
    }
    const now = new Date().toISOString();
    const prev = this.bindingStore.get(active.meta.conversation_id);
    const binding: SessionBinding = {
      conversation_id: active.meta.conversation_id,
      worker: active.meta.worker,
      session_id: active.meta.session_id,
      cwd: active.meta.cwd,
      turn_count: Math.max(prev?.turn_count ?? 0, active.meta.turn_number),
      last_job_id: active.meta.job_id,
      last_git_fingerprint: fp ? fp.fingerprint : prev?.last_git_fingerprint,
      last_git_files: fp ? fp.files : prev?.last_git_files,
      created_at: active.existingCreatedAt ?? prev?.created_at ?? now,
      updated_at: now,
    };
    this.bindingStore.set(binding);
  }

  private async launchAndWait(params: {
    kind: JobKind;
    resume: boolean;
    cwd: string;
    conversationId: string;
    prompt: string;
    worker: string;
    model?: string;
    permissionMode: PermissionMode;
    extraArgs: string[];
    sessionId?: string;
    parentJobId?: string;
    turnNumber: number;
    waitSeconds?: number;
    timeoutSeconds?: number;
    readOnly: boolean;
    persistBinding: boolean;
    existingCreatedAt?: string;
  }): Promise<JobBrief> {
    const driver = this.registry.get(params.worker);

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
      conversation_id: params.conversationId,
      session_id: params.sessionId,
      parent_job_id: params.parentJobId,
      turn_number: params.turnNumber,
      read_only: params.readOnly,
      created_at: now,
      updated_at: now,
    };

    this.store.createRun(meta, params.prompt);
    this.activeByCwd.set(params.cwd, jobId);
    this.activeByConversation.set(params.conversationId, jobId);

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
      persistBinding: params.persistBinding,
      resumedSession: params.resume,
      existingCreatedAt: params.existingCreatedAt,
    };
    this.activeJobs.set(jobId, active);

    try {
      const handle = driver.start(
        {
          jobId,
          kind: params.kind,
          resume: params.resume,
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
              const appendResult = this.store.appendEventLine(jobId, line);
              if (appendResult.truncated && !active.meta.logs_truncated) {
                active.meta.logs_truncated = true;
                active.meta.updated_at = new Date().toISOString();
                this.store.writeMeta(active.meta);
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
              let sessionCaptured = false;
              for (const ev of events) {
                if (ev.sessionId && active.meta.session_id !== ev.sessionId) {
                  active.meta.session_id = ev.sessionId;
                  metaChanged = true;
                  sessionCaptured = true;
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
              if (sessionCaptured) {
                this.persistBindingRecord(active);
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
              const appendResult = this.store.appendStderr(jobId, chunk);
              if (appendResult.truncated && !active.meta.logs_truncated) {
                active.meta.logs_truncated = true;
                active.meta.updated_at = new Date().toISOString();
                this.store.writeMeta(active.meta);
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
      if (this.activeByCwd.get(params.cwd) === jobId) {
        this.activeByCwd.delete(params.cwd);
      }
      if (this.activeByConversation.get(params.conversationId) === jobId) {
        this.activeByConversation.delete(params.conversationId);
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

      if (active.persistBinding && active.meta.session_id) {
        try {
          const fp = await collectGitFingerprint(active.meta.cwd);
          this.persistBindingRecord(active, fp);
        } catch (err) {
          artifactErrors.push(
            `persistBinding failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      let resumeHint: string | undefined;
      if (
        status === "failed" &&
        active.resumedSession &&
        !snap.lastAgentMessage
      ) {
        resumeHint =
          "Resuming the bound session failed before producing a reply. " +
          "Inspect stderr with worker_inspect(job_id, section='stderr'), or pass new_session=true / call worker_session(action='reset') to start a fresh paired session.";
      }

      const boundedMsg = truncateHead(fullMessage, MAX_BRIEF_MESSAGE_CHARS);
      const takeover = active.meta.session_id
        ? active.driver.takeoverCommand(active.meta.session_id)
        : "";

      brief = {
        job_id: active.meta.job_id,
        worker: active.meta.worker,
        kind: active.meta.kind,
        status: active.meta.status,
        cwd: active.meta.cwd,
        conversation_id: active.meta.conversation_id,
        session_id: active.meta.session_id,
        parent_job_id: active.meta.parent_job_id,
        turn_number: active.meta.turn_number,
        resumed_session: active.resumedSession,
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
        takeover_command: takeover || undefined,
        watch_command: `commandcodex watch ${active.meta.job_id}`,
        artifacts_dir: this.store.runDir(active.meta.job_id),
        hint: resumeHint,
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
      if (this.activeByCwd.get(active.meta.cwd) === active.meta.job_id) {
        this.activeByCwd.delete(active.meta.cwd);
      }
      if (
        active.meta.conversation_id &&
        this.activeByConversation.get(active.meta.conversation_id) ===
          active.meta.job_id
      ) {
        this.activeByConversation.delete(active.meta.conversation_id);
      }
      this.activeJobs.delete(active.meta.job_id);
      active.resolveCompletion(brief ?? this.briefFromStoredMeta(active.meta));
    }
  }

  private resolveTakeoverCommand(worker: string, sessionId: string): string | undefined {
    try {
      const command = this.registry.get(worker).takeoverCommand(sessionId);
      return command || undefined;
    } catch {
      return undefined;
    }
  }

  private buildRunningBrief(active: ActiveJob): JobBrief {
    const snap = active.parser.getSnapshot();
    const sessionId = active.meta.session_id ?? snap.sessionId;
    const takeover = sessionId ? active.driver.takeoverCommand(sessionId) : "";
    return {
      job_id: active.meta.job_id,
      worker: active.meta.worker,
      kind: active.meta.kind,
      status: "running",
      cwd: active.meta.cwd,
      conversation_id: active.meta.conversation_id,
      session_id: sessionId,
      parent_job_id: active.meta.parent_job_id,
      turn_number: active.meta.turn_number,
      resumed_session: active.resumedSession,
      duration_ms: Date.now() - active.startedAtMs,
      usage: active.meta.usage ?? snap.usage,
      logs_truncated: active.meta.logs_truncated || undefined,
      commands_run: snap.commandsRun.slice(-10),
      recent_activity: snap.recentActivity.slice(-10),
      errors: snap.errors.length > 0 ? snap.errors : undefined,
      takeover_command: takeover || undefined,
      watch_command: `commandcodex watch ${active.meta.job_id}`,
      artifacts_dir: this.store.runDir(active.meta.job_id),
      hint:
        "Paired worker turn is still running (Auto-Async deferral). " +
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
      conversation_id: meta.conversation_id,
      session_id: meta.session_id,
      parent_job_id: meta.parent_job_id,
      turn_number: meta.turn_number,
      duration_ms: meta.duration_ms ?? 0,
      exit_code: meta.exit_code,
      usage: meta.usage,
      logs_truncated: meta.logs_truncated || undefined,
      commands_run: [],
      error: meta.error,
      takeover_command: meta.session_id
        ? this.resolveTakeoverCommand(meta.worker, meta.session_id)
        : undefined,
      watch_command: `commandcodex watch ${meta.job_id}`,
      artifacts_dir: this.store.runDir(meta.job_id),
    };
  }
}
