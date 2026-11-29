import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DriverRegistry } from "../drivers/driver.js";
import { isReconnectMessage, JsonlStreamParser } from "../drivers/jsonl-parser.js";
import {
  collectFullDiff,
  collectGitEvidence,
  collectTurnChangedFiles,
  collectRemovedUntrackedFiles,
  collectTouchedIgnoredFiles,
  collectWorkspaceSnapshot,
  collectTurnPatch,
  collectTurnDiffStat,
  findUnexpectedChangedFiles,
  resolveReviewScope,
  resolveGitRootSync,
  fingerprintSnapshot,
  type WorkspaceSnapshot,
  type GitFingerprint,
} from "../git/inspector.js";
import { activityFields } from "./activity.js";
import { WaitBridge } from "./wait-bridge.js";
import { acquireFileLock, isProcessAlive, type FileLock } from "../store/file-lock.js";
import { killProcessGroup } from "../drivers/process-group.js";
import { BindingStore } from "../store/binding-store.js";
import { RunStore, aggregateConversationUsage, computeRecentTrend, historyRow, truncateHead } from "../store/run-store.js";
import { formatContextPacket, parseReviewResult } from "./review.js";
import { shellQuote } from "../drivers/shell-quote.js";
export { formatContextPacket, parseReviewResult } from "./review.js";
import type {
  AppConfig,
  BriefDetail,
  ContextPacket,
  ReasoningEffort,
  ReviewScope,
  BindingOrigin,
  ParsedEvent,
  DriverExitResult,
  InspectSection,
  JobBrief,
  JobKind,
  JobMeta,
  JobStatus,
  PermissionMode,
  ReviewMode,
  SessionBinding,
  TokenUsage,
  WorkerDriver,
  WorkerHandle,
} from "../types.js";

const DEFAULT_MAX_BRIEF_MESSAGE_CHARS = 3000;
const MAX_BRIEF_DIFF_STAT_CHARS = 1500;

function clipLabel(value: string, maxChars: number): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars - 3)}...`;
}

export function projectBriefForMcp(brief: JobBrief, detail: BriefDetail = "compact"): JobBrief {
  if (detail === "full") return brief;
  const git = brief.git_evidence;
  return {
    ...brief,
    commands_run: brief.status === "completed" ? undefined : brief.commands_run?.slice(-3).map((c) => clipLabel(c, 120)),
    git_evidence: git ? {
      is_git_repo: git.is_git_repo, branch: git.branch,
      repo_dirty_count: git.repo_dirty_count ?? git.changed_files?.length,
      turn_changed_files: git.turn_changed_files, turn_diff_stat: git.turn_diff_stat,
      ...(git.removed_untracked_files?.length ? { removed_untracked_files: git.removed_untracked_files } : {}),
      ...(git.edited_ignored_files?.length ? { edited_ignored_files: git.edited_ignored_files } : {}),
      unexpected_changed_files: git.unexpected_changed_files, turn_baseline_ref: git.turn_baseline_ref, error: git.error,
    } : undefined,
  };
}
export type ProgressListener = (brief: JobBrief) => void | Promise<void>;

interface ActiveJob {
  meta: JobMeta;
  driver: WorkerDriver;
  parser: JsonlStreamParser;
  handle: WorkerHandle;
  startedAtMs: number;
  completionPromise: Promise<JobBrief>;
  resolveCompletion: (brief: JobBrief) => void;
  timeoutTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  activeCommands: Map<string, { command: string; phase: "testing" | "editing" | "executing" }>;
  activityTimer?: NodeJS.Timeout;
  lastActivityPersistMs: number;
  lastBridgeWriteMs: number;
  before?: WorkspaceSnapshot;
  locks: FileLock[];
  settled: boolean;
  persistBinding: boolean;
  resumedSession: boolean;
  sessionUsageBaseline?: TokenUsage;
  existingCreatedAt?: string;
  structuredReview: boolean;
  progressListeners: Set<ProgressListener>;
  progressTimer?: NodeJS.Timeout;
  lastProgressAt: number;
  stderrBuffer: string;
  lastReconnectError?: string;
}

export interface SendInput {
  networkAccess?: boolean;
  contextPacket?: ContextPacket;
  reasoningEffort?: ReasoningEffort;
  allowedPaths?: string[];
  onProgress?: ProgressListener;
  message: string;
  cwd: string;
  conversationId?: string;
  worker?: string;
  model?: string;
  permissionMode?: PermissionMode;
  extraArgs?: string[];
  waitSeconds?: number;
  async?: boolean;
  timeoutSeconds?: number;
  idleTimeoutSeconds?: number;
  newSession?: boolean;
}

export interface ReviewInput {
  baseRef?: string;
  reasoningEffort?: ReasoningEffort;
  structured?: boolean;
  onProgress?: ProgressListener;
  cwd: string;
  conversationId?: string;
  mode?: ReviewMode;
  scopeHint?: string;
  focus?: string;
  worker?: string;
  model?: string;
  extraArgs?: string[];
  waitSeconds?: number;
  async?: boolean;
  timeoutSeconds?: number;
  idleTimeoutSeconds?: number;
  freshSession?: boolean;
}

export interface SessionActionInput {
  action: "get" | "reset" | "bind" | "list" | "history";
  limit?: number;
  offset?: number;
  verbose?: boolean;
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
  reviewScope?: ReviewScope,
  structured = true,
): string {
  const scope =
    scopeHint?.trim() ||
    (reviewScope?.base_ref ? "branch changes from the resolved merge base through HEAD, plus current uncommitted changes"
      : "current uncommitted working tree changes and recent local diff");
  const evidence = reviewScope ? `Resolved review scope (use these pinned commits):\n${JSON.stringify(reviewScope, null, 2)}` : "";
  const output = structured ? [
    "End your response with a fenced ```json block containing exactly { verdict, summary, findings }.",
    "verdict must be APPROVE, REQUEST_CHANGES, or INCOMPLETE. findings must be an array.",
    "Each finding: { severity: critical|high|medium|low|info, file?: string, line?: positive integer, issue: string, suggestion?: string }.",
    "Use INCOMPLETE if you cannot finish the requested review; findings may be empty. Put no text after the JSON block.",
  ].join("\n") : "";
  const focusLine = focus?.trim()
    ? `\nSpecific review focus:\n${focus.trim()}\n`
    : "";

  if (mode === "standard") {
    return [
      "You are performing a READ-ONLY code review. Do NOT modify any files.",
      `Review scope: ${scope}.`,
      focusLine,
      evidence,
      "Inspect the relevant code and git diff, then report:",
      "1. Concrete bugs, regressions, or missing error handling (with file:line).",
      "2. Missing tests or verification gaps.",
      "3. Clear verdict: APPROVE or REQUEST_CHANGES.",
      output,
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    "You are performing a SKEPTICAL ADVERSARIAL CODE REVIEW (read-only). Do NOT modify any files.",
    `Review scope: ${scope}.`,
    focusLine,
    evidence,
    "Assume subtle bugs exist. Actively hunt for:",
    "- Architecture flaws, leaky abstractions, and violated invariants",
    "- Race conditions, async/cleanup leaks, process/file locking bugs",
    "- Edge cases, silent failures, and security/data-loss hazards",
    "- Missing tests or unverified claims",
    "",
    "Only cite issues you directly observed in files or diff, with exact file paths and line numbers.",
    "Conclude with severity-ranked findings and verdict: APPROVE or REQUEST_CHANGES.",
    output,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Orchestrates 1:1 paired worker sessions bound to Antigravity conversations,
 * serial turn execution, Auto-Async deferral, workspace drift sync, and git evidence.
 */
export class JobManager {
  private readonly waitBridge: WaitBridge;
  private closing = false;
  private readonly orphanJobs = new Map<string, JobMeta>();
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
  ) {
    this.waitBridge = new WaitBridge(config.waitDir);
    this.reconcileOrphans(true);
  }

  async send(input: SendInput): Promise<JobBrief> {
    const cwd = this.validateCwd(input.cwd);
    const conversationId = normalizeConversationId(input.conversationId, cwd);
    const repoRoot = resolveGitRootSync(cwd);
    this.assertNotBusy(conversationId, repoRoot ?? cwd);

    const workerName = input.worker ?? this.config.defaultWorker;
    const driver = this.registry.get(workerName);
    const permissionMode = input.permissionMode ?? this.config.defaultPermissionMode;
    const readOnly = permissionMode === "read-only";
    if (readOnly && driver.capabilities && !driver.capabilities.readOnly) {
      throw new Error(`Worker "${driver.name}" does not support read-only mode`);
    }

    return this.launchAndWait({
      kind: "send",
      bindingOrigin: input.conversationId?.trim() ? "conversation" : "cwd",
      useExistingBinding: !input.newSession,
      cwd,
      repoRoot,
      conversationId,
      prompt: input.message,
      contextPacket: input.contextPacket,
      reasoningEffort: input.reasoningEffort,
      allowedPaths: input.allowedPaths,
      onProgress: input.onProgress,
      worker: driver.name,
      model: input.model ?? this.config.defaultModel,
      permissionMode,
      networkAccess: input.networkAccess !== undefined ? input.networkAccess
        : permissionMode === "workspace-write" && this.config.defaultWorkspaceNetwork ? true : undefined,
      extraArgs: input.extraArgs ?? this.config.extraArgs,

      waitSeconds: input.async === true ? 0 : input.waitSeconds,
      timeoutSeconds: input.timeoutSeconds,
      idleTimeoutSeconds: input.idleTimeoutSeconds,
      readOnly,
      persistBinding: true,
    });
  }

  async review(input: ReviewInput): Promise<JobBrief> {
    const cwd = this.validateCwd(input.cwd);
    const conversationId = normalizeConversationId(input.conversationId, cwd);
    const repoRoot = resolveGitRootSync(cwd);
    this.assertNotBusy(conversationId, repoRoot ?? cwd);

    const driver = this.registry.get(input.worker ?? this.config.defaultWorker);
    if (driver.capabilities && !driver.capabilities.readOnly) {
      throw new Error(`Worker "${driver.name}" does not support read-only mode`);
    }

    const mode: ReviewMode = input.mode ?? "adversarial";
    const prompt = buildReviewPrompt(mode, input.scopeHint, input.focus);

    const effectiveExtraArgs =
      input.extraArgs ??
      (driver.sanitizeReadOnlyArgs
        ? driver.sanitizeReadOnlyArgs(this.config.extraArgs)
        : this.config.extraArgs);

    return this.launchAndWait({
      kind: "review",
      bindingOrigin: input.conversationId?.trim() ? "conversation" : "cwd",
      useExistingBinding: !input.freshSession,
      cwd,
      repoRoot,
      conversationId,
      prompt,
      reviewInput: input,
      reasoningEffort: input.reasoningEffort,
      onProgress: input.onProgress,
      worker: driver.name,
      model: input.model ?? this.config.defaultModel,
      permissionMode: "read-only",
      extraArgs: effectiveExtraArgs,

      waitSeconds: input.async === true ? 0 : input.waitSeconds,
      timeoutSeconds: input.timeoutSeconds,
      idleTimeoutSeconds: input.idleTimeoutSeconds,
      readOnly: true,
      persistBinding: false,
    });
  }

  session(input: SessionActionInput): Record<string, unknown> {
    this.reconcileOrphans();
    if (input.action === "history") {
      const conversationId = input.conversationId?.trim() || (input.cwd ? `cwd:${this.validateCwd(input.cwd)}` : undefined);
      const all = this.store.queryRuns({ conversationId, worker: input.worker, limit: Infinity });
      const offset = Math.max(0, input.offset ?? 0);
      const limit = Math.min(200, Math.max(1, input.limit ?? 20));
      return { conversation_id: conversationId, total: all.length, offset, limit,
        usage_totals: aggregateConversationUsage(all), recent_trend: computeRecentTrend(all),
        jobs: all.slice(offset, offset + limit).map((meta) => {
          const brief = this.briefForMeta(meta);
          return input.verbose ? brief : historyRow(meta, brief);
        }) };
    }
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
      const { last_git_files, ...bindingView } = binding ?? {};
      const activeJobId = this.activeByConversation.get(conversationId);
      const all = this.store.queryRuns({ conversationId, limit: Infinity });
      return {
        conversation_id: conversationId,
        bound: Boolean(binding),
        binding: binding ? { ...bindingView, last_git_files_count: last_git_files?.length ?? 0 } : null,
        usage_totals: aggregateConversationUsage(all),
        recent_trend: computeRecentTrend(all),
        active_job_id: activeJobId ?? null,
        binding_origin: conversationId.startsWith("cwd:") ? "cwd" : "conversation",
        permission_mode: activeJobId ? this.store.getMeta(activeJobId)?.permission_mode : binding?.last_permission_mode,
        takeover_command: binding
          ? this.resolveTakeoverCommand(binding.worker, binding.session_id, binding.cwd)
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
      const lock = this.acquireSlotLock(`conversation:${conversationId}`);
      try {
        const prev = this.bindingStore.get(conversationId);
        const removed = this.bindingStore.delete(conversationId);
        return { reset: removed, conversation_id: conversationId, previous_session_id: prev?.session_id ?? null };
      } finally { lock.release(); }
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
    const lock = this.acquireSlotLock(`conversation:${conversationId}`);
    try {
      const existing = this.bindingStore.get(conversationId);
      const binding: SessionBinding = {
        conversation_id: conversationId,
        worker: driver.name,
        session_id: input.sessionId.trim(),
        cwd,
        turn_count: existing?.session_id === input.sessionId.trim() && existing.worker === driver.name ? existing.turn_count : 0,
        last_job_id: existing?.session_id === input.sessionId.trim() && existing.worker === driver.name ? existing.last_job_id : "",
        latest_job_id: existing?.latest_job_id,
        last_session_turn_job_id: undefined,
        last_session_usage: undefined,
        last_session_usage_job_id: undefined,
        created_at: existing?.created_at ?? now,
        updated_at: now,
      };
      this.bindingStore.set(binding);
      return {
        bound: true,
        binding,
        takeover_command: driver.takeoverCommand(binding.session_id, cwd),
      };
    } finally { lock.release(); }
  }

  async wait(
    jobId?: string,
    waitSeconds?: number,
    conversationId?: string,
    onProgress?: ProgressListener,
  ): Promise<JobBrief> {
    this.reconcileOrphans();
    const resolvedJobId = this.resolveJobIdForControl(jobId, conversationId);
    const active = this.activeJobs.get(resolvedJobId);
    if (!active) {
      if (this.orphanJobs.has(resolvedJobId)) {
        const deadline = Date.now() + this.clampWaitSeconds(waitSeconds ?? this.config.defaultWaitSeconds) * 1000;
        let lastProgress = -Infinity;
        while (Date.now() < deadline && this.orphanJobs.has(resolvedJobId)) {
          if (onProgress && Date.now() - lastProgress >= 1500) {
            this.deliverProgress(onProgress, this.briefForMeta(this.store.getMeta(resolvedJobId)!));
            lastProgress = Date.now();
          }
          await new Promise((resolve) => setTimeout(resolve, Math.min(200, deadline - Date.now())));
          this.reconcileOrphans();
        }
        return this.briefForMeta(this.store.getMeta(resolvedJobId)!);
      }
      const meta = this.store.getMeta(resolvedJobId);
      if (meta) return this.briefForMeta(meta);
      throw new Error(`Job "${resolvedJobId}" not found.`);
    }

    const boundedWait = this.clampWaitSeconds(
      waitSeconds ?? this.config.defaultWaitSeconds,
    );
    const unsubscribe = this.subscribeProgress(active, onProgress);
    try { return await this.waitForCompletionOrDefer(active, boundedWait); }
    finally { unsubscribe(); }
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
    this.reconcileOrphans();
    if (conversationId !== undefined && !conversationId.trim()) throw new Error("conversation_id must not be empty");
    if (jobId) {
      jobId = this.resolveJobIdForControl(jobId, conversationId);
      const active = this.activeJobs.get(jobId);
      if (active) {
        return this.buildRunningBrief(active);
      }
      const meta = this.store.getMeta(jobId);
      if (meta) return this.briefForMeta(meta);
      throw new Error(`Job "${jobId}" not found.`);
    }

    const trimmedConv = conversationId?.trim();
    const binding = trimmedConv ? this.bindingStore.get(trimmedConv) ?? null : null;
    const activeJobId = trimmedConv
      ? this.activeByConversation.get(trimmedConv) ?? null
      : null;

    const metas = this.store.queryRuns({ conversationId: trimmedConv, limit });
    const jobs = metas.map((meta) => {
      const active = this.activeJobs.get(meta.job_id);
      if (active) return this.buildRunningBrief(active);
      return this.briefForMeta(meta);
    });
    return {
      conversation_id: trimmedConv,
      binding,
      active_job_id: activeJobId,
      jobs,
    };
  }

  async cancel(jobId?: string, conversationId?: string): Promise<JobBrief> {
    this.reconcileOrphans();
    const resolvedJobId = this.resolveJobIdForControl(jobId, conversationId);
    const active = this.activeJobs.get(resolvedJobId);
    if (!active) {
      const meta = this.store.getMeta(resolvedJobId);
      if (!meta) {
        throw new Error(`Job "${resolvedJobId}" not found.`);
      }
      if (meta.status === "running") {
        if (this.workerAlive(meta)) {
          killProcessGroup(meta.pgid ?? meta.pid, 500);
          const deadline = Date.now() + 2000;
          while (this.workerAlive(meta) && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          if (this.workerAlive(meta)) throw new Error("Worker is still alive; cancellation has not completed");
        } else if (isProcessAlive(meta.owner_pid)) {
          throw new Error("This job is being prepared by another live supervisor; cancel it there");
        }
        this.forgetOrphan(meta);
        meta.status = "cancelled";
        meta.finished_at = new Date().toISOString();
        meta.updated_at = meta.finished_at;
        meta.error = "Cancelled; worker process is no longer alive";
        this.store.writeMeta(meta);
        const brief = this.briefFromStoredMeta(meta);
        this.store.writeSummary(resolvedJobId, brief);
        this.waitBridge.writeTerminal(brief);
        return brief;
      }
      return this.store.getSummary(resolvedJobId) ?? this.briefFromStoredMeta(meta);
    }

    if (active.settled) return active.completionPromise;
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
        live_workspace: true,
        error: diff.error,
        content: diff.content,
        truncated: diff.truncated,
      };
    }

    if (section === "failed_commands") {
      const commands: { command: string; exit_code: number; output_tail: string }[] = [];
      let raw = "";
      try { raw = fs.readFileSync(this.store.artifactPath(jobId, "events.jsonl"), "utf8"); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
      const seen = new Set<string>();
      for (const line of raw.split("\n").reverse()) {
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        const item = obj?.item;
        if (!item || typeof item.command !== "string" || !Number.isFinite(item.exit_code) || item.exit_code === 0) continue;
        if (typeof item.id === "string") {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
        }
        commands.unshift({ command: item.command, exit_code: item.exit_code,
          output_tail: String(item.aggregated_output ?? item.output ?? "").slice(-1500) });
        if (commands.length === 10) break;
      }
      const maxChars = Math.max(2, options.maxChars ?? 12000);
      let truncated = meta.logs_truncated === true;
      while (JSON.stringify(commands).length > maxChars) {
        truncated = true;
        if (commands.length > 1) { commands.shift(); continue; }
        const item = commands[0], over = JSON.stringify(commands).length - maxChars;
        if (item.output_tail) item.output_tail = item.output_tail.slice(over);
        else if (item.command) item.command = item.command.slice(0, Math.max(0, item.command.length - over));
        else commands.shift();
      }
      return { job_id: jobId, section, count: commands.length, commands, truncated };
    }

    const artifact = this.store.readArtifact(jobId, section, options);
    return {
      job_id: jobId,
      section,
      ...artifact,
    };
  }

  async shutdown(graceMs = 2000): Promise<void> {
    this.closing = true;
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
    this.waitBridge.close();
  }

  private acquireSlotLock(key: string): FileLock {
    const name = crypto.createHash("sha256").update(key).digest("hex");
    return acquireFileLock(path.join(this.config.runsDir, ".locks", `${name}.lock`), 0);
  }

  private workerAlive(meta: JobMeta): boolean {
    return isProcessAlive(meta.pid) || (meta.pgid !== undefined && isProcessAlive(-meta.pgid));
  }

  private workspaceKey(meta: JobMeta): string {
    if (meta.workspace_root) return meta.workspace_root;
    // Older running artifacts did not persist the repository root.
    for (let dir = meta.cwd; ; dir = path.dirname(dir)) {
      const git = path.join(dir, ".git");
      if (fs.existsSync(path.join(git, "HEAD"))) return dir;
      try { if (fs.statSync(git).isFile() && fs.readFileSync(git, "utf8").startsWith("gitdir:")) return dir; } catch {}
      if (path.dirname(dir) === dir) return meta.cwd;
    }
  }

  private forgetOrphan(meta: JobMeta): void {
    this.orphanJobs.delete(meta.job_id);
    const workspace = this.workspaceKey(meta);
    if (this.activeByCwd.get(workspace) === meta.job_id) this.activeByCwd.delete(workspace);
    if (meta.conversation_id && this.activeByConversation.get(meta.conversation_id) === meta.job_id) {
      this.activeByConversation.delete(meta.conversation_id);
    }
  }

  /** Retain live processes as reservations; a restart is not proof that a worker exited. */
  private reconcileOrphans(scan = false): void {
    const metas = scan ? this.store.listRuns(Infinity) : [...this.orphanJobs.values()];
    for (const previous of metas) {
      if (this.activeJobs.has(previous.job_id)) continue;
      const meta = this.store.getMeta(previous.job_id) ?? previous;
      if (meta.status !== "running") {
        this.forgetOrphan(previous);
        continue;
      }
      if (this.workerAlive(meta) || isProcessAlive(meta.owner_pid)) {
        try { meta.cwd = fs.realpathSync.native(meta.cwd); } catch { meta.cwd = path.resolve(meta.cwd); }
        this.orphanJobs.set(meta.job_id, meta);
        this.activeByCwd.set(this.workspaceKey(meta), meta.job_id);
        if (meta.conversation_id) this.activeByConversation.set(meta.conversation_id, meta.job_id);
      } else {
        this.forgetOrphan(previous);
        meta.status = "failed";
        meta.finished_at = new Date().toISOString();
        meta.updated_at = meta.finished_at;
        meta.duration_ms = Math.max(0, Date.now() - Date.parse(meta.created_at));
        meta.error = "Supervisor disconnected and worker is no longer alive; exit status is unavailable";
        meta.current_activity = "interrupted";
        this.store.writeMeta(meta);
        this.store.writeSummary(meta.job_id, this.briefFromStoredMeta(meta));
        this.waitBridge.writeTerminal(this.briefFromStoredMeta(meta));
      }
    }
  }

  private briefForMeta(meta: JobMeta): JobBrief {
    const active = this.activeJobs.get(meta.job_id);
    if (active) return this.buildRunningBrief(active);
    const summary = meta.status === "running" ? undefined : this.store.getSummary(meta.job_id);
    return { ...(summary ?? this.briefFromStoredMeta(meta)), ...activityFields(meta),
      takeover_command: meta.session_id ? this.resolveTakeoverCommand(meta.worker, meta.session_id, meta.cwd) : undefined };
  }

  private updateLatestJob(active: ActiveJob): void {
    if (!active.meta.conversation_id) return;
    this.bindingStore.update(active.meta.conversation_id, (binding) => ({
      ...binding, latest_job_id: active.meta.job_id,
      ...(binding.session_id === active.meta.session_id ? { last_session_turn_job_id: active.meta.job_id } : {}),
      ...(active.meta.session_usage && binding.session_id === active.meta.session_id ? {
        last_session_usage: active.meta.session_usage, last_session_usage_job_id: active.meta.job_id,
      } : {}),
      last_permission_mode: active.meta.permission_mode, updated_at: new Date().toISOString(),
    }));
  }

  private deliverProgress(listener: ProgressListener, brief: JobBrief): void {
    try { void Promise.resolve(listener(brief)).catch(() => {}); }
    catch { /* Observers cannot affect a worker turn. */ }
  }

  private notifyProgress(active: ActiveJob): void {
    if (!active.progressListeners.size || Date.now() - active.lastProgressAt < 1500) return;
    active.lastProgressAt = Date.now();
    const brief = this.buildRunningBrief(active);
    for (const listener of active.progressListeners) this.deliverProgress(listener, brief);
  }

  private subscribeProgress(active: ActiveJob, listener?: ProgressListener): () => void {
    if (!listener) return () => {};
    active.progressListeners.add(listener);
    this.deliverProgress(listener, this.buildRunningBrief(active));
    active.lastProgressAt = Date.now();
    active.progressTimer ??= setInterval(() => this.notifyProgress(active), 1500);
    active.progressTimer.unref();
    return () => {
      active.progressListeners.delete(listener);
      if (!active.progressListeners.size) {
        clearInterval(active.progressTimer);
        active.progressTimer = undefined;
      }
    };
  }

  private recordActivity(active: ActiveJob, event?: ParsedEvent): void {
    if (active.settled) return;
    const now = Date.now();
    active.meta.last_activity_at = new Date(now).toISOString();
    active.meta.updated_at = active.meta.last_activity_at;
    const prevPhase = active.meta.phase;
    if (event) {
      if (["command", "file_change", "reasoning", "agent_message", "turn_completed"].includes(event.kind) && active.meta.phase === "reconnecting") {
        active.meta.last_error = undefined;
      }
      switch (event.kind) {
        case "command": {
          const command = event.command ?? "command";
          const completed = event.exitCode !== undefined || /^(completed|failed|cancelled|item\.completed)$/i.test(event.status ?? "");
          if (completed) {
            const key = event.itemId ?? [...active.activeCommands].find(([, value]) => value.command === command)?.[0]
              ?? active.activeCommands.keys().next().value;
            if (key !== undefined) active.activeCommands.delete(key);
          } else {
            const phase = /\b(vitest|jest|pytest|playwright|mocha|ava|tap|cargo\s+test|go\s+test|node\s+--test|npm\s+test|pnpm\s+test|yarn\s+test|bun\s+test)\b/i.test(command) ? "testing"
              : /\bapply_patch\b/i.test(command) ? "editing" : "executing";
            active.activeCommands.set(event.itemId ?? command, { command, phase });
          }
          const current = [...active.activeCommands.values()].at(-1);
          active.meta.phase = current?.phase ?? "thinking";
          active.meta.current_activity = current ? `running: ${current.command}`.slice(0, 300) : "thinking";
          break;
        }
        case "file_change": active.meta.phase = "editing"; active.meta.current_activity = `editing: ${event.files?.join(", ") ?? "files"}`.slice(0, 300); break;
        case "reasoning": active.meta.phase = "thinking"; active.meta.current_activity = "thinking"; break;
        case "agent_message": active.meta.phase = "responding"; active.meta.current_activity = "responding"; break;
        case "turn_started": active.meta.phase = "preparing"; active.meta.current_activity = "working"; break;
        case "turn_completed": active.meta.phase = "finalizing"; active.meta.current_activity = "finalizing workspace evidence"; break;
        case "error": case "turn_failed":
          active.meta.last_error = clipLabel(event.text ?? "Unknown worker error", 200);
          active.meta.current_activity = "worker reported an error";
          if (event.kind === "error" && isReconnectMessage(event.text ?? "")) {
            active.lastReconnectError = event.text;
            active.meta.phase = "reconnecting";
            active.meta.reconnect_count = (active.meta.reconnect_count ?? 0) + 1;
            active.meta.current_activity = "reconnecting: " + clipLabel(event.text!, 120);
          }
          break;
      }
    }
    if (active.meta.status === "running" && (active.meta.phase !== prevPhase || now - active.lastBridgeWriteMs >= 1000)) {
      this.waitBridge.writeRunning(active.meta);
      active.lastBridgeWriteMs = now;
    }
    this.notifyProgress(active);
    const persist = () => {
      active.activityTimer = undefined;
      if (active.settled) return;
      try { this.store.writeMeta(active.meta); active.lastActivityPersistMs = Date.now(); }
      catch (err) { console.error("[commandcodex] activity persistence failed:", err); }
    };
    if (now - active.lastActivityPersistMs >= 500) {
      clearTimeout(active.activityTimer);
      persist();
    } else if (!active.activityTimer) {
      active.activityTimer = setTimeout(persist, 500 - (now - active.lastActivityPersistMs));
      active.activityTimer.unref();
    }
  }

  private recordStderr(active: ActiveJob, chunk: string): void {
    active.stderrBuffer += chunk;
    const lines = active.stderrBuffer.split(/\r?\n|\r/);
    active.stderrBuffer = lines.pop()!.slice(-4096);
    for (const line of lines) {
      if (isReconnectMessage(line)) {
        this.recordActivity(active, { kind: "error", timestamp: new Date().toISOString(), text: line });
      }
    }
  }

  private resetIdleTimer(active: ActiveJob): void {
    if (active.settled || active.meta.status !== "running") return;
    const idleTimeoutSec = active.meta.idle_timeout_seconds ?? 0;
    if (idleTimeoutSec <= 0) return;
    clearTimeout(active.idleTimer);
    active.idleTimer = setTimeout(() => {
      if (active.settled || active.meta.status !== "running") return;
      active.meta.status = "timed_out";
      const elapsedSec = Math.round((Date.now() - active.startedAtMs) / 1000);
      active.meta.error = `Timed out after ${idleTimeoutSec}s of inactivity (elapsed ${elapsedSec}s)`;
      this.scheduleGroupCleanup(active.meta.job_id, active.handle, 3200);
      active.handle.cancel();
    }, idleTimeoutSec * 1000);
    active.idleTimer.unref();
  }

  private assertNotBusy(conversationId: string, cwd: string): void {
    if (this.closing) throw new Error("Supervisor is shutting down");
    this.reconcileOrphans();
    const convJob = this.activeByConversation.get(conversationId);
    if (convJob) {
      throw new Error(
        `Conversation "${conversationId}" already has an active turn running (job: ${convJob}). ` +
          `await_command: ${this.waitBridge.awaitCommand(convJob)}. ` +
          "Wait for it with worker_wait or abort it with worker_cancel before sending another turn.",
      );
    }
    const cwdJob = this.activeByCwd.get(cwd);
    if (cwdJob) {
      throw new Error(
        `Working directory "${cwd}" already has an active turn running (job: ${cwdJob}). ` +
          `await_command: ${this.waitBridge.awaitCommand(cwdJob)}. ` +
          "Wait for it with worker_wait or abort it with worker_cancel before sending another turn.",
      );
    }
  }

  private resolveJobIdForControl(
    explicitJobId?: string,
    conversationId?: string,
  ): string {
    const trimmedConv = conversationId?.trim();
    if (conversationId !== undefined && !trimmedConv) throw new Error("conversation_id must not be empty");
    if (explicitJobId?.trim()) {
      const id = explicitJobId.trim();
      const meta = this.activeJobs.get(id)?.meta ?? this.store.getMeta(id);
      if (meta && trimmedConv && meta.conversation_id !== trimmedConv) {
        throw new Error(`Job "${id}" belongs to a different conversation`);
      }
      return id;
    }
    if (trimmedConv) {
      const activeForConv = this.activeByConversation.get(trimmedConv);
      if (activeForConv) return activeForConv;
      const binding = this.bindingStore.get(trimmedConv);
      const latest = this.store.queryRuns({ conversationId: trimmedConv, limit: 1 })[0];
      if (latest) return latest.job_id;
      if (binding?.latest_job_id || binding?.last_job_id) return binding.latest_job_id || binding.last_job_id;
      throw new Error(`No job found for conversation "${trimmedConv}"`);
    }
    const activeIds = [...this.activeJobs.keys(), ...this.orphanJobs.keys()];
    if (activeIds.length === 1) return activeIds[0];
    const jobs = this.store.listRuns(Infinity);
    if (jobs.length && new Set(jobs.map((meta) => meta.conversation_id)).size === 1) return jobs[0].job_id;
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
    try { return fs.realpathSync.native(resolved); }
    catch { return resolved; }
  }

  private clampWaitSeconds(seconds: number): number {
    if (!Number.isFinite(seconds)) return this.config.defaultWaitSeconds;
    return Math.min(this.config.maxWaitSeconds, Math.max(0, seconds));
  }

  private recordUsage(active: ActiveJob, usage: TokenUsage): void {
    active.meta.usage = usage;
    active.meta.turn_usage = undefined;
    if (active.driver.capabilities?.usageMode !== "cumulative") {
      active.meta.turn_usage = usage;
      return;
    }
    active.meta.session_usage = usage;
    if (!active.resumedSession) {
      active.meta.turn_usage = usage;
      return;
    }
    const baseline = active.sessionUsageBaseline;
    const fields = ["input_tokens", "cached_input_tokens", "output_tokens"] as const;
    if (baseline && fields.every((field) => usage[field] === undefined ||
        (baseline[field] !== undefined && usage[field]! >= baseline[field]!))) {
      active.meta.turn_usage = Object.fromEntries(fields.filter((field) => usage[field] !== undefined)
        .map((field) => [field, usage[field]! - baseline[field]!]));
    }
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
      turn_count: active.resumedSession ? Math.max(prev?.turn_count ?? 0, active.meta.turn_number) : active.meta.turn_number,
      latest_job_id: active.meta.job_id,
      last_permission_mode: active.meta.permission_mode,
      last_job_id: active.meta.job_id,
      last_session_turn_job_id: active.meta.job_id,
      last_session_usage: active.meta.session_usage ??
        (active.resumedSession && prev?.session_id === active.meta.session_id ? prev.last_session_usage : undefined),
      last_session_usage_job_id: active.meta.session_usage ? active.meta.job_id
        : active.resumedSession && prev?.session_id === active.meta.session_id ? prev.last_session_usage_job_id : undefined,
      last_git_fingerprint: fp?.fingerprint ?? (active.resumedSession ? prev?.last_git_fingerprint : undefined),
      last_git_files: fp?.files ?? (active.resumedSession ? prev?.last_git_files : undefined),
      created_at: active.existingCreatedAt ?? (active.resumedSession ? prev?.created_at : undefined) ?? now,
      updated_at: now,
    };
    this.bindingStore.set(binding);
  }

  private async launchAndWait(params: {
    kind: JobKind;
    bindingOrigin: BindingOrigin;
    useExistingBinding: boolean;
    cwd: string;
    repoRoot?: string;
    conversationId: string;
    prompt: string;
    contextPacket?: ContextPacket;
    reviewInput?: ReviewInput;
    reasoningEffort?: ReasoningEffort;
    allowedPaths?: string[];
    onProgress?: ProgressListener;
    worker: string;
    model?: string;
    permissionMode: PermissionMode;
    networkAccess?: boolean;
    extraArgs: string[];

    waitSeconds?: number;
    timeoutSeconds?: number;
    idleTimeoutSeconds?: number;
    readOnly: boolean;
    persistBinding: boolean;
  }): Promise<JobBrief> {
    const driver = this.registry.get(params.worker);

    const workspace = params.repoRoot ?? params.cwd;
    this.assertNotBusy(params.conversationId, workspace);
    const jobId = this.store.createJobId();
    const locks: FileLock[] = [];
    try {
      for (const key of [`cwd:${workspace}`, `conversation:${params.conversationId}`]) {
        locks.push(this.acquireSlotLock(key));
      }
    } catch (err) {
      for (const lock of locks) lock.release();
      throw err;
    }
    // Reserve synchronously, before snapshotting, resume drift checks, or spawning.
    this.activeByCwd.set(workspace, jobId);
    this.activeByConversation.set(params.conversationId, jobId);
    const existingBinding = params.useExistingBinding ? this.bindingStore.get(params.conversationId) : undefined;
    const resume = Boolean(existingBinding && existingBinding.worker === driver.name && driver.capabilities?.resume !== false);
    const sessionId = resume ? existingBinding!.session_id : undefined;
    const parentJobId = resume ? existingBinding!.latest_job_id || existingBinding!.last_job_id : undefined;
    const sessionUsageBaseline = resume && existingBinding?.last_session_usage &&
      existingBinding.session_id === sessionId && existingBinding.last_session_usage_job_id ===
        (existingBinding.last_session_turn_job_id ?? existingBinding.latest_job_id ?? existingBinding.last_job_id)
      ? existingBinding.last_session_usage : undefined;
    const turnNumber = resume ? existingBinding!.turn_count + 1 : 1;
    const now = new Date().toISOString();
    const meta: JobMeta = {
      job_id: jobId,
      worker: driver.name,
      kind: params.kind,
      cwd: params.cwd,
      workspace_root: workspace,
      status: "running",
      permission_mode: params.permissionMode,
      reasoning_effort: params.reasoningEffort,
      allowed_paths: params.allowedPaths ? [...params.allowedPaths] : undefined,
      binding_origin: params.bindingOrigin,
      owner_pid: process.pid,
      last_activity_at: now,
      current_activity: "preparing workspace snapshot",
      phase: "preparing",
      timeout_seconds: params.timeoutSeconds ?? this.config.defaultTimeoutSeconds,
      idle_timeout_seconds: params.idleTimeoutSeconds ?? this.config.defaultIdleTimeoutSeconds,
      model: params.model,
      conversation_id: params.conversationId,
      session_id: sessionId,
      parent_job_id: parentJobId,
      turn_number: turnNumber,
      read_only: params.readOnly,
      created_at: now,
      updated_at: now,
    };

    try {
      this.store.createRun(meta, params.prompt);
    } catch (err) {
      this.activeByCwd.delete(workspace);
      this.activeByConversation.delete(params.conversationId);
      for (const lock of locks) lock.release();
      meta.status = "failed";
      meta.error = err instanceof Error ? err.message : String(err);
      this.waitBridge.writeTerminal(this.briefFromStoredMeta(meta));
      throw err;
    }

    const parser = new JsonlStreamParser();
    let resolveCompletion!: (brief: JobBrief) => void;
    const completionPromise = new Promise<JobBrief>((resolve) => {
      resolveCompletion = resolve;
    });

    const timeoutSec = params.timeoutSeconds ?? this.config.defaultTimeoutSeconds;
    let timeoutTimer: NodeJS.Timeout | undefined;
    if (timeoutSec > 0) {
      timeoutTimer = setTimeout(() => {
        const job = this.activeJobs.get(jobId);
        if (!job || job.settled || job.meta.status !== "running") return;
        job.meta.status = "timed_out";
        job.meta.error = `Timed out after ${timeoutSec}s`;
        this.scheduleGroupCleanup(jobId, job.handle, 3200);
        job.handle.cancel();
      }, timeoutSec * 1000);
      timeoutTimer.unref();
    }

    const active: ActiveJob = {
      meta,
      driver,
      parser,
      handle: { pid: undefined, cancel: () => {} },
      startedAtMs: Date.now(),
      completionPromise,
      resolveCompletion,
      timeoutTimer,
      activeCommands: new Map(),
      lastActivityPersistMs: Date.now(),
      lastBridgeWriteMs: Date.now(),
      locks,
      settled: false,
      persistBinding: params.persistBinding,
      resumedSession: resume,
      sessionUsageBaseline,
      existingCreatedAt: resume ? existingBinding?.created_at : undefined,
      structuredReview: params.reviewInput?.structured !== false,
      progressListeners: new Set(),
      lastProgressAt: -Infinity,
      stderrBuffer: "",
    };
    this.activeJobs.set(jobId, active);
    this.waitBridge.writeRunning(meta);

    const unsubscribe = this.subscribeProgress(active, params.onProgress);
    try {
      try {
        active.before = await collectWorkspaceSnapshot(params.cwd);
        active.meta.turn_baseline_ref = active.before.baseline;
        if (params.reviewInput) {
          active.meta.review_scope = await resolveReviewScope(params.cwd, params.reviewInput.baseRef);
          params.prompt = buildReviewPrompt(params.reviewInput.mode ?? "adversarial", params.reviewInput.scopeHint,
            params.reviewInput.focus, active.meta.review_scope, params.reviewInput.structured !== false);
        }
        if (!resume && params.contextPacket) params.prompt = `${formatContextPacket(params.contextPacket)}\n\n${params.prompt}`;
        if (!resume && params.kind === "send" && this.config.executorCharter) {
          params.prompt = `${this.config.executorCharter}\n\n${params.prompt}`;
        }
        if (params.kind === "send" && params.allowedPaths?.length) {
          params.prompt = `[Scope guardrail: Only modify files within allowed_paths: ${params.allowedPaths.join(", ")}. Do not modify files outside this scope, including gitignored local docs/configs, unless explicitly instructed.]\n\n${params.prompt}`;
        }
        this.store.writeMeta(active.meta);
        fs.writeFileSync(this.store.artifactPath(jobId, "prompt.md"), params.prompt, "utf8");
        if (resume && existingBinding && !active.before.error) {
          const note = buildDriftSyncNote(existingBinding, params.cwd, fingerprintSnapshot(active.before));
          if (note) {
            params.prompt = note + params.prompt;
            fs.writeFileSync(this.store.artifactPath(jobId, "prompt.md"), params.prompt, "utf8");
          }
        }
        if (active.meta.status !== "running" || this.closing) {
          if (this.closing) active.meta.status = "cancelled";
          await this.finalizeJob(active, { exitCode: null, signal: null });
          return active.completionPromise;
        }
        if (params.kind === "review") this.updateLatestJob(active);
        let spawned = false;
        if (resume && existingBinding && existingBinding.session_id === sessionId) {
          this.bindingStore.update(params.conversationId, (binding) => binding.session_id === sessionId
            ? { ...binding, last_session_turn_job_id: jobId } : binding);
        }
        const handle = driver.start(
          {
            jobId,
            kind: params.kind,
            resume: resume,
            cwd: params.cwd,
            prompt: params.prompt,
            sessionId: sessionId,
            model: params.model,
            reasoningEffort: params.reasoningEffort,
            permissionMode: params.permissionMode,
            networkAccess: params.networkAccess,
            extraArgs: params.extraArgs,
          },
          {
            onActivity: () => {
              this.resetIdleTimer(active);
              this.recordActivity(active);
            },
            onSpawned: (pid) => {
              spawned = true;
              this.resetIdleTimer(active);
              active.meta.pid = pid;
              active.meta.pgid = pid;
              for (const lock of active.locks) {
                try { lock.setWorkerPid(pid); }
                catch (err) { console.error("[commandcodex] worker ownership persistence failed:", err); }
              }
              this.recordActivity(active, { kind: "turn_started", timestamp: new Date().toISOString() });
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
              this.resetIdleTimer(active);
              this.recordActivity(active);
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
                  this.recordActivity(active, ev);
                  if (ev.sessionId && active.meta.session_id !== ev.sessionId) {
                    active.sessionUsageBaseline = undefined;
                    active.meta.session_id = ev.sessionId;
                    metaChanged = true;
                    sessionCaptured = true;
                  }
                  if (ev.usage) {
                    this.recordUsage(active, ev.usage);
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
              this.resetIdleTimer(active);
              this.recordActivity(active);
              this.recordStderr(active, chunk);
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
        if (!spawned) this.resetIdleTimer(active);
      } catch (err) {
        active.settled = true;
        clearTimeout(timeoutTimer);
        clearTimeout(active.idleTimer);
        clearTimeout(active.activityTimer);
        for (const lock of locks) lock.release();
        this.activeJobs.delete(jobId);
        if (this.activeByCwd.get(workspace) === jobId) {
          this.activeByCwd.delete(workspace);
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
        const failedBrief = this.briefFromStoredMeta(active.meta);
        this.waitBridge.writeTerminal(failedBrief);
        active.resolveCompletion(failedBrief);
        throw err;
      }

      const waitSeconds = this.clampWaitSeconds(
        params.waitSeconds ?? this.config.defaultWaitSeconds,
      );
      return await this.waitForCompletionOrDefer(active, waitSeconds);
    } finally { unsubscribe(); }
  }

  private async waitForCompletionOrDefer(
    active: ActiveJob,
    waitSeconds: number,
  ): Promise<JobBrief> {
    if (waitSeconds <= 0) {
      return this.buildRunningBrief(active);
    }

    const sentinel = Symbol("timeout");
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        active.completionPromise,
        new Promise<typeof sentinel>((resolve) => {
          timer = setTimeout(() => resolve(sentinel), waitSeconds * 1000);
          timer.unref();
        }),
      ]);
      return result === sentinel ? this.buildRunningBrief(active) : result;
    } finally {
      clearTimeout(timer);
    }
  }

  private async finalizeJob(
    active: ActiveJob,
    exitResult: DriverExitResult,
  ): Promise<void> {
    if (active.settled) return;
    this.recordStderr(active, "\n");
    active.settled = true;
    clearTimeout(active.timeoutTimer);
    clearTimeout(active.idleTimer);
    clearTimeout(active.activityTimer);

    let brief: JobBrief | undefined;
    const durationMs = Date.now() - active.startedAtMs;

    try {
      active.parser.flush();
      const snap = active.parser.getSnapshot();

      if (snap.sessionId && !active.meta.session_id) {
        active.meta.session_id = snap.sessionId;
      }
      if (snap.usage) {
        this.recordUsage(active, snap.usage);
      }

      const finishedAt = new Date().toISOString();
      let status: JobStatus = active.meta.status;
      if (status === "running") {
        status =
          exitResult.error || exitResult.exitCode !== 0 || snap.turnFailed ? "failed" : "completed";
      }

      active.meta.status = status;
      if (status === "completed") active.meta.phase = undefined;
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
      const reconnectError = active.lastReconnectError ?? snap.lastReconnectError;
      const errors = snap.errors.length ? snap.errors
        : (status === "failed" || status === "timed_out") && reconnectError ? [reconnectError] : undefined;
      if (status === "failed" && !active.meta.error) active.meta.error = errors?.at(-1);

      const fullMessage =
        snap.lastAgentMessage ||
        (snap.rawTailLines.length > 0 ? snap.rawTailLines.join("\n") : "");

      const artifactErrors: string[] = [];
      if (active.meta.kind === "review" && active.structuredReview) {
        active.meta.review_result = parseReviewResult(fullMessage);
        if (status !== "completed") active.meta.review_result = { ...active.meta.review_result,
          verdict: "INCOMPLETE", parse_error: active.meta.review_result.parse_error ?? `Worker turn ${status}` };
      }
      if (snap.reasoningBlocks.length) {
        try {
          this.store.writeReasoning(active.meta.job_id, snap.reasoningBlocks.join("\n\n---\n\n"));
          active.meta.has_reasoning = true;
        } catch (err) { artifactErrors.push(`writeReasoning failed: ${err instanceof Error ? err.message : String(err)}`); }
      }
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
      let outsideRepo: string[] = [];
      try {
        const after = await collectWorkspaceSnapshot(active.meta.cwd);
        gitEvidence = await collectGitEvidence(active.meta.cwd);
        gitEvidence.repo_dirty_count = gitEvidence.changed_files?.length ?? 0;
        gitEvidence.turn_changed_files = active.before ? await collectTurnChangedFiles(active.before, after) : undefined;
        gitEvidence.turn_baseline_ref = active.meta.turn_baseline_ref;
        const touched = after.root
          ? await collectTouchedIgnoredFiles(after.root, active.meta.cwd, snap.filesTouched)
          : { ignored: [], outsideRepo: [] };
        outsideRepo = touched.outsideRepo;
        if (touched.ignored.length) gitEvidence.edited_ignored_files = touched.ignored;
        if (touched.error) gitEvidence.error = [gitEvidence.error, touched.error].filter(Boolean).join("; ");
        const removed = active.before && gitEvidence.turn_changed_files
          ? await collectRemovedUntrackedFiles(active.before, after, gitEvidence.turn_changed_files) : [];
        if (removed.length) gitEvidence.removed_untracked_files = removed;
        const removedSet = new Set(removed);
        if (gitEvidence.turn_changed_files || touched.ignored.length || outsideRepo.length) {
          gitEvidence.unexpected_changed_files = findUnexpectedChangedFiles([
            ...(gitEvidence.turn_changed_files ?? []),
            ...touched.ignored, ...outsideRepo,
          ].filter((file) => !removedSet.has(file)), active.meta.allowed_paths,
          path.relative(active.before?.root ?? active.meta.cwd, active.meta.cwd).replaceAll(path.sep, "/"));
        }
        if (gitEvidence.turn_changed_files) {
          const excluded = new Set([...touched.ignored, ...outsideRepo]);
          const patchFiles = gitEvidence.turn_changed_files.filter((file) => !excluded.has(file));
          if (patchFiles.length) {
            try {
              gitEvidence.turn_diff_stat = await collectTurnDiffStat(active.meta.cwd, active.meta.turn_baseline_ref,
                patchFiles, active.before?.untracked);
            } catch (err) { artifactErrors.push(`collectTurnDiffStat failed: ${err instanceof Error ? err.message : String(err)}`); }
            try {
              const patch = await collectTurnPatch(active.meta.cwd, active.meta.turn_baseline_ref, patchFiles,
                undefined, active.before?.untracked);
              this.store.writeTurnPatch(active.meta.job_id, patch);
              active.meta.has_turn_diff = true;
            } catch (err) { artifactErrors.push(`writeTurnPatch failed: ${err instanceof Error ? err.message : String(err)}`); }
          }
        }
        const snapshotErrors = [active.before?.error, after.error].filter(Boolean);
        if (snapshotErrors.length) gitEvidence.error = [gitEvidence.error, ...snapshotErrors].filter(Boolean).join("; ");
        if (active.persistBinding && active.meta.session_id && !after.error) {
          try { this.persistBindingRecord(active, fingerprintSnapshot(after)); }
          catch (err) { artifactErrors.push(`persistBinding failed: ${err instanceof Error ? err.message : String(err)}`); }
        }
        const boundedDiffStat = truncateHead(
          gitEvidence.diff_stat ?? "",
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

      if (gitEvidence.unexpected_changed_files?.length) {
        const patchPath = this.store.artifactPath(active.meta.job_id, "turn.patch");
        const ignored = new Set(gitEvidence.edited_ignored_files ?? []);
        const outside = new Set(outsideRepo);
        const paths = gitEvidence.unexpected_changed_files.filter((file) => !ignored.has(file) && !outside.has(file) &&
          !path.isAbsolute(file) && file !== ".." && !file.startsWith("../")).map(shellQuote).join(" ");
        const patchHint = active.meta.has_turn_diff ? `Inspect the saved turn patch at ${patchPath}; ` : "";
        const diffHint = paths ? `compare with git diff ${active.meta.turn_baseline_ref ?? "HEAD"} -- ${paths} before choosing any rollback.` : "";
        const ignoredHint = gitEvidence.unexpected_changed_files.filter((file) => ignored.has(file));
        const outsideHint = gitEvidence.unexpected_changed_files.filter((file) => outside.has(file));
        resumeHint = [resumeHint, `Changes outside allowed_paths: ${gitEvidence.unexpected_changed_files.join(", ")}. ` +
          patchHint + diffHint,
          ignoredHint.length ? `Ignored edits (not included in the saved patch): ${ignoredHint.join(", ")}.` : undefined,
          outsideHint.length ? `Paths outside the repository (not included in the saved patch): ${outsideHint.join(", ")}.` : undefined,
        ].filter(Boolean).join("\n");
      }
      const boundedMsg = truncateHead(fullMessage, this.config.maxBriefChars ?? DEFAULT_MAX_BRIEF_MESSAGE_CHARS);
      const takeover = active.meta.session_id
        ? active.driver.takeoverCommand(active.meta.session_id, active.meta.cwd)
        : "";

      brief = {
        job_id: active.meta.job_id,
        ...activityFields(active.meta),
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
        turn_usage: active.meta.turn_usage,
        session_usage: active.meta.session_usage,
        git_evidence: gitEvidence,
        commands_run: snap.commandsRun.slice(-8).map((c) => clipLabel(c, 120)),
        last_message: boundedMsg.content || undefined,
        last_message_truncated: boundedMsg.truncated || undefined,
        logs_truncated: active.meta.logs_truncated || undefined,
        errors,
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
      if (artifactErrors.length) brief.error = [active.meta.error, ...artifactErrors].filter(Boolean).join("; ");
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
        brief.error = [active.meta.error, joined].filter(Boolean).join("; ");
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
      clearInterval(active.progressTimer);
      active.progressListeners.clear();
      try { this.updateLatestJob(active); }
      catch (err) { console.error("[commandcodex] latest job persistence failed:", err); }
      for (const lock of active.locks) {
        try { lock.release(); } catch (err) { console.error("[commandcodex] lock cleanup failed:", err); }
      }
      const workspace = this.workspaceKey(active.meta);
      if (this.activeByCwd.get(workspace) === active.meta.job_id) {
        this.activeByCwd.delete(workspace);
      }
      if (
        active.meta.conversation_id &&
        this.activeByConversation.get(active.meta.conversation_id) ===
          active.meta.job_id
      ) {
        this.activeByConversation.delete(active.meta.conversation_id);
      }
      this.activeJobs.delete(active.meta.job_id);
      const terminal = brief ?? this.briefFromStoredMeta(active.meta);
      this.waitBridge.writeTerminal(terminal);
      active.resolveCompletion(terminal);
    }
  }

  private resolveTakeoverCommand(worker: string, sessionId: string, cwd?: string): string | undefined {
    try {
      const command = this.registry.get(worker).takeoverCommand(sessionId, cwd);
      return command || undefined;
    } catch {
      return undefined;
    }
  }

  private buildRunningBrief(active: ActiveJob): JobBrief {
    const snap = active.parser.getSnapshot();
    const sessionId = active.meta.session_id ?? snap.sessionId;
    const takeover = sessionId ? active.driver.takeoverCommand(sessionId, active.meta.cwd) : "";
    return {
      job_id: active.meta.job_id,
      ...activityFields(active.meta),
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
      turn_usage: active.meta.turn_usage,
      session_usage: active.meta.session_usage,
      logs_truncated: active.meta.logs_truncated || undefined,
      commands_run: snap.commandsRun.slice(-3).map((c) => clipLabel(c, 100)),
      recent_activity: [...new Set(snap.recentActivity)].slice(-3).map((a) => clipLabel(a, 120)),
      errors: snap.errors.length > 0 ? snap.errors : undefined,
      takeover_command: takeover || undefined,
      watch_command: `commandcodex watch ${active.meta.job_id}`,
      await_command: this.waitBridge.awaitCommand(active.meta.job_id),
      artifacts_dir: this.store.runDir(active.meta.job_id),
      hint:
        "Still running. For zero-polling wakeup, run await_command in background (WaitMsBeforeAsync=500, NotificationTimeoutSeconds=300) and wait for completion; or call worker_wait later.",
    };
  }

  private briefFromStoredMeta(meta: JobMeta): JobBrief {
    return {
      job_id: meta.job_id,
      ...activityFields(meta),
      worker: meta.worker,
      kind: meta.kind,
      status: meta.status,
      cwd: meta.cwd,
      conversation_id: meta.conversation_id,
      session_id: meta.session_id,
      parent_job_id: meta.parent_job_id,
      turn_number: meta.turn_number,
      duration_ms: meta.duration_ms ?? (meta.status === "running" ? Math.max(0, Date.now() - Date.parse(meta.created_at)) : 0),
      exit_code: meta.exit_code,
      usage: meta.usage,
      turn_usage: meta.turn_usage,
      session_usage: meta.session_usage,
      logs_truncated: meta.logs_truncated || undefined,
      commands_run: [],
      error: meta.error,
      takeover_command: meta.session_id
        ? this.resolveTakeoverCommand(meta.worker, meta.session_id, meta.cwd)
        : undefined,
      watch_command: `commandcodex watch ${meta.job_id}`,
      await_command: meta.status === "running" ? this.waitBridge.awaitCommand(meta.job_id) : undefined,
      artifacts_dir: this.store.runDir(meta.job_id),
    };
  }
}
