import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ConversationUsageStats, HistoryRow, InspectSection, JobBrief, JobMeta, TokenUsage } from "../types.js";
import { withFileLock } from "./file-lock.js";

export interface RunQuery {
  conversationId?: string;
  worker?: string;
  sessionId?: string;
  limit?: number;
  offset?: number;
}

export function aggregateConversationUsage(metas: JobMeta[]): ConversationUsageStats {
  const unique = new Map<string, JobMeta>();
  for (const meta of metas) {
    const previous = unique.get(meta.job_id);
    if (!previous || meta.updated_at >= previous.updated_at) unique.set(meta.job_id, meta);
  }
  const total: ConversationUsageStats = { total_input_tokens: 0, total_cached_input_tokens: 0,
    total_output_tokens: 0, cache_hit_rate: null, jobs_with_usage: 0, jobs_missing_usage: 0, by_session: {} };
  const groups = new Map<string, JobMeta[]>();
  const sessionTotals = new Map<string, ConversationUsageStats["by_session"][string]>();
  const valid = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const validUsage = (usage: TokenUsage | undefined): usage is TokenUsage =>
    Boolean(usage && [usage.input_tokens, usage.cached_input_tokens, usage.output_tokens].some(valid));
  const add = (a: number, b: number) => Math.min(Number.MAX_SAFE_INTEGER, a + b);
  for (const meta of unique.values()) {
    const id = meta.session_id ?? "(unknown)";
    const group = groups.get(id) ?? [];
    group.push(meta);
    groups.set(id, group);
    if (validUsage(meta.session_usage ?? meta.turn_usage ?? meta.usage)) total.jobs_with_usage++;
    else total.jobs_missing_usage++;
  }
  for (const [id, metas] of groups) {
    const latest = metas.filter((meta) => validUsage(meta.session_usage)).sort((a, b) =>
      b.created_at.localeCompare(a.created_at) || (b.timeline_sequence ?? 0) - (a.timeline_sequence ?? 0) ||
      b.job_id.localeCompare(a.job_id))[0];
    const usages = latest ? [latest.session_usage!] : metas.map((meta) => meta.turn_usage ?? meta.usage).filter(validUsage);
    const group = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0,
      cache_hit_rate: null as number | null, jobs: metas.length };
    for (const usage of usages) {
      group.input_tokens = add(group.input_tokens, valid(usage.input_tokens) ? usage.input_tokens : 0);
      group.cached_input_tokens = add(group.cached_input_tokens, valid(usage.cached_input_tokens) ? usage.cached_input_tokens : 0);
      group.output_tokens = add(group.output_tokens, valid(usage.output_tokens) ? usage.output_tokens : 0);
    }
    group.cache_hit_rate = group.input_tokens > 0 ? group.cached_input_tokens / group.input_tokens : null;
    sessionTotals.set(id, group);
    total.total_input_tokens = add(total.total_input_tokens, group.input_tokens);
    total.total_cached_input_tokens = add(total.total_cached_input_tokens, group.cached_input_tokens);
    total.total_output_tokens = add(total.total_output_tokens, group.output_tokens);
  }
  total.cache_hit_rate = total.total_input_tokens > 0 ? total.total_cached_input_tokens / total.total_input_tokens : null;
  total.by_session = Object.fromEntries(sessionTotals);
  return total;
}

export function historyRow(meta: JobMeta, brief?: JobBrief): HistoryRow {
  return { job_id: meta.job_id, worker: meta.worker, kind: meta.kind, status: meta.status,
    conversation_id: meta.conversation_id, session_id: meta.session_id, turn_number: meta.turn_number,
    timeline_sequence: meta.timeline_sequence, created_at: meta.created_at, duration_ms: meta.duration_ms,
    permission_mode: meta.permission_mode, model: meta.model, reasoning_effort: meta.reasoning_effort, usage: meta.usage,
    turn_usage: meta.turn_usage, session_usage: meta.session_usage,
    review_verdict: meta.review_result?.verdict, has_turn_diff: meta.has_turn_diff, has_reasoning: meta.has_reasoning,
    last_message_preview: brief?.last_message?.replace(/\s+/g, " ").slice(0, 240) || undefined };
}

/** Recent request costs and cache use, not an estimate of context window occupancy. */
export function computeRecentTrend(metas: JobMeta[]) {
  const recent = metas.map((meta) => ({ ...meta,
    usage: meta.session_usage ? meta.turn_usage : (meta.turn_usage ?? meta.usage),
    turn_usage: undefined, session_usage: undefined,
  })).filter((m) => (m.status === "completed" || m.status === "failed") &&
    m.usage && Number.isFinite(m.duration_ms))
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || (b.timeline_sequence ?? 0) - (a.timeline_sequence ?? 0) ||
      b.job_id.localeCompare(a.job_id)).slice(0, 5);
  const usage = recent[0]?.usage;
  const totals = aggregateConversationUsage(recent);
  return {
    turns_sampled: recent.length,
    avg_duration_ms: recent.length ? Math.round(recent.reduce((sum, m) => sum + m.duration_ms!, 0) / recent.length) : null,
    last_input_tokens: usage?.input_tokens ?? null,
    last_uncached_input_tokens: usage?.input_tokens === undefined ? null : Math.max(0, usage.input_tokens - (usage.cached_input_tokens ?? 0)),
    last_output_tokens: usage?.output_tokens ?? null,
    recent_cache_hit_rate: totals.cache_hit_rate,
  };
}

const DEFAULT_INSPECT_MAX_CHARS = 12_000;

type LogFile = "events.jsonl" | "stderr.log";

interface LogState {
  bytes: number;
  truncated: boolean;
  endsWithNewline: boolean;
}

function formatTimestampForId(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/**
 * Write a file atomically via a temporary sibling file + rename.
 */
function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function truncateTail(text: string, maxChars: number): {
  content: string;
  truncated: boolean;
} {
  if (text.length <= maxChars) {
    return { content: text, truncated: false };
  }
  return {
    content: text.slice(text.length - maxChars),
    truncated: true,
  };
}

export function truncateHead(text: string, maxChars: number): {
  content: string;
  truncated: boolean;
} {
  if (text.length <= maxChars) {
    return { content: text, truncated: false };
  }
  return {
    content: text.slice(0, maxChars),
    truncated: true,
  };
}

function trimTrailingHighSurrogate(text: string): string {
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xD800 && last <= 0xDBFF ? text.slice(0, -1) : text;
}

function findStraddlingMarkdownLinkStart(text: string, maxChars: number): number | undefined {
  let i = 0;
  while (i < maxChars) {
    const openBracket = text.indexOf("[", i);
    if (openBracket < 0 || openBracket >= maxChars) return undefined;
    const closeBracket = text.indexOf("](", openBracket + 1);
    if (closeBracket < 0) return undefined;
    const label = text.slice(openBracket + 1, closeBracket);
    if (label.includes("[") || label.includes("]") || label.includes("\n")) {
      i = openBracket + 1;
      continue;
    }
    let depth = 1;
    let pos = closeBracket + 2;
    while (pos < text.length && depth > 0 && text[pos] !== "\n") {
      if (text[pos] === "(") depth += 1;
      else if (text[pos] === ")") depth -= 1;
      pos += 1;
    }
    if (depth === 0) {
      if (openBracket > 0 && pos > maxChars) return openBracket;
      i = pos;
    } else {
      i = openBracket + 1;
    }
  }
  return undefined;
}

/** Prefer paragraph or line boundaries and avoid slicing inside Markdown links when truncating briefs. */
export function truncateHeadAtBoundary(text: string, maxChars: number): {
  content: string;
  truncated: boolean;
} {
  if (text.length <= maxChars) {
    return { content: text, truncated: false };
  }
  if (maxChars <= 0) {
    return { content: "", truncated: true };
  }
  const head = text.slice(0, maxChars);
  if (text[maxChars] === "\n") {
    return { content: trimTrailingHighSurrogate(head.replace(/\r$/, "")), truncated: true };
  }

  const minKeep = Math.floor(maxChars * 0.5);
  const paragraphMin = Math.floor(maxChars * 0.65);

  const paragraphCut = head.lastIndexOf("\n\n");
  if (paragraphCut >= paragraphMin) {
    return { content: trimTrailingHighSurrogate(head.slice(0, paragraphCut).trimEnd()), truncated: true };
  }

  const lineCut = head.lastIndexOf("\n");
  if (lineCut >= minKeep) {
    return { content: trimTrailingHighSurrogate(head.slice(0, lineCut).replace(/\r$/, "")), truncated: true };
  }

  const straddlingLink = findStraddlingMarkdownLinkStart(text, maxChars);
  if (straddlingLink !== undefined) {
    const beforeLink = head.slice(0, straddlingLink).trimEnd();
    if (beforeLink) return { content: trimTrailingHighSurrogate(beforeLink), truncated: true };
  }

  return { content: trimTrailingHighSurrogate(head), truncated: true };
}

/**
 * Persistent disk repository for run artifacts under `<runsDir>/<jobId>/`.
 */
export class RunStore {
  private readonly logStates = new Map<string, LogState>();

  constructor(
    readonly runsDir: string,
    readonly maxLogBytes = 10 * 1024 * 1024,
  ) {
    if (!Number.isSafeInteger(maxLogBytes) || maxLogBytes <= 0) {
      throw new RangeError("maxLogBytes must be a positive safe integer");
    }
  }

  ensureReady(): void {
    fs.mkdirSync(this.runsDir, { recursive: true });
  }

  createJobId(now = new Date()): string {
    const suffix = crypto.randomBytes(3).toString("hex");
    return `${formatTimestampForId(now)}-${suffix}`;
  }

  runDir(jobId: string): string {
    if (!jobId || jobId === "." || jobId === ".." || path.basename(jobId) !== jobId) {
      throw new Error("Invalid job_id");
    }
    const safeId = path.basename(jobId);
    return path.join(this.runsDir, safeId);
  }

  artifactPath(
    jobId: string,
    file:
      | "meta.json"
      | "prompt.md"
      | "events.jsonl"
      | "stderr.log"
      | "last-message.md"
      | "reasoning.md"
      | "turn.patch"
      | "summary.json",
  ): string {
    return path.join(this.runDir(jobId), file);
  }

  private maxRecordedSequence(): number {
    if (!fs.existsSync(this.runsDir)) return 0;
    let max = 0;
    for (const entry of fs.readdirSync(this.runsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const seq = this.getMeta(entry.name)?.timeline_sequence;
      if (typeof seq === "number" && Number.isSafeInteger(seq) && seq > max) max = seq;
    }
    return max;
  }

  createRun(meta: JobMeta, prompt: string): void {
    this.ensureReady();
    meta.timeline_sequence = withFileLock(path.join(this.runsDir, ".sequence.lock"), () => {
      const file = path.join(this.runsDir, ".sequence");
      let previous = 0;
      try {
        const raw = fs.readFileSync(file, "utf8").trim();
        const parsed = raw ? Number(raw) : Number.NaN;
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          console.error(`[commandcodex] Recovering corrupt timeline sequence file (${file})`);
          previous = this.maxRecordedSequence();
        } else {
          previous = parsed;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        previous = this.maxRecordedSequence();
      }
      writeFileAtomic(file, String(previous + 1));
      return previous + 1;
    });
    const dir = this.runDir(meta.job_id);
    fs.mkdirSync(dir, { recursive: true });
    this.writeMeta(meta);
    fs.writeFileSync(this.artifactPath(meta.job_id, "prompt.md"), prompt, "utf8");
    fs.writeFileSync(this.artifactPath(meta.job_id, "events.jsonl"), "", "utf8");
    fs.writeFileSync(this.artifactPath(meta.job_id, "stderr.log"), "", "utf8");
    this.logStates.delete(this.artifactPath(meta.job_id, "events.jsonl"));
    this.logStates.delete(this.artifactPath(meta.job_id, "stderr.log"));
  }

  writeMeta(meta: JobMeta): void {
    writeFileAtomic(
      this.artifactPath(meta.job_id, "meta.json"),
      `${JSON.stringify(meta, null, 2)}\n`,
    );
  }

  appendEventLine(jobId: string, line: string): { truncated: boolean } {
    return this.appendLog(
      jobId,
      "events.jsonl",
      line.endsWith("\n") ? line : `${line}\n`,
    );
  }

  appendStderr(jobId: string, chunk: string): { truncated: boolean } {
    return this.appendLog(jobId, "stderr.log", chunk);
  }

  private appendLog(jobId: string, file: LogFile, text: string): { truncated: boolean } {
    const filePath = this.artifactPath(jobId, file);
    const message = `...(log truncated at ${this.maxLogBytes} bytes)`;
    const marker = file === "events.jsonl"
      ? `${JSON.stringify({ type: "warning", message })}\n`
      : `${message}\n`;
    const state = this.getLogState(filePath, marker);
    if (state.truncated) return { truncated: true };

    const bytes = Buffer.byteLength(text, "utf8");
    const remaining = Math.max(0, this.maxLogBytes - state.bytes);
    if (bytes < remaining) {
      fs.appendFileSync(filePath, text, "utf8");
      state.bytes += bytes;
      if (bytes > 0) state.endsWithNewline = text.endsWith("\n");
      return { truncated: false };
    }

    // Keep complete event lines; stderr can use the remaining UTF-8 byte budget.
    const payload = bytes <= remaining ? text : file === "events.jsonl"
      ? ""
      : new StringDecoder("utf8").write(Buffer.from(text, "utf8").subarray(0, remaining));
    const payloadBytes = Buffer.byteLength(payload, "utf8");
    const endsWithNewline = payloadBytes > 0 ? payload.endsWith("\n") : state.endsWithNewline;
    const separator = state.bytes + payloadBytes > 0 && !endsWithNewline ? "\n" : "";
    // The byte cap covers captured output, plus one bounded marker line.
    const append = payload + separator + marker;
    fs.appendFileSync(filePath, append, "utf8");
    state.bytes += Buffer.byteLength(append, "utf8");
    state.endsWithNewline = true;
    state.truncated = true;
    return { truncated: true };
  }

  private getLogState(filePath: string, marker: string): LogState {
    const cached = this.logStates.get(filePath);
    if (cached) return cached;
    const state: LogState = { bytes: 0, truncated: false, endsWithNewline: true };
    try {
      const fd = fs.openSync(filePath, "r");
      try {
        state.bytes = fs.fstatSync(fd).size;
        const tail = Buffer.alloc(Math.min(state.bytes, Buffer.byteLength(marker)));
        const read = fs.readSync(fd, tail, 0, tail.length, state.bytes - tail.length);
        state.truncated = tail.subarray(0, read).toString("utf8").endsWith(marker);
        if (state.bytes > 0) state.endsWithNewline = tail[read - 1] === 10;
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    this.logStates.set(filePath, state);
    return state;
  }

  writeLastMessage(jobId: string, content: string): void {
    writeFileAtomic(this.artifactPath(jobId, "last-message.md"), content);
  }

  writeReasoning(jobId: string, content: string): void {
    writeFileAtomic(this.artifactPath(jobId, "reasoning.md"), content);
  }

  writeTurnPatch(jobId: string, content: string): void {
    writeFileAtomic(this.artifactPath(jobId, "turn.patch"), content);
  }

  writeSummary(jobId: string, summary: JobBrief): void {
    writeFileAtomic(
      this.artifactPath(jobId, "summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
    );
  }

  getMeta(jobId: string): JobMeta | undefined {
    const metaFile = this.artifactPath(jobId, "meta.json");
    if (!fs.existsSync(metaFile)) return undefined;
    try {
      return JSON.parse(fs.readFileSync(metaFile, "utf8")) as JobMeta;
    } catch {
      return undefined;
    }
  }

  getSummary(jobId: string): JobBrief | undefined {
    const summaryFile = this.artifactPath(jobId, "summary.json");
    if (!fs.existsSync(summaryFile)) return undefined;
    try {
      return JSON.parse(fs.readFileSync(summaryFile, "utf8")) as JobBrief;
    } catch {
      return undefined;
    }
  }

  listRuns(limit = 20): JobMeta[] {
    return this.queryRuns({ limit });
  }

  queryRuns(query: RunQuery = {}): JobMeta[] {
    if (!fs.existsSync(this.runsDir)) return [];
    const entries = fs.readdirSync(this.runsDir, { withFileTypes: true });
    const metas: JobMeta[] = [];

    const dirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name);

    for (const dirName of dirs) {
      const meta = this.getMeta(dirName);
      if (meta && typeof meta.created_at === "string" &&
          (query.conversationId === undefined || meta.conversation_id === query.conversationId) &&
          (query.worker === undefined || meta.worker === query.worker) &&
          (query.sessionId === undefined || meta.session_id === query.sessionId)) {
        metas.push(meta);
      }
    }
    metas.sort((a, b) => b.created_at.localeCompare(a.created_at) ||
      (b.timeline_sequence ?? 0) - (a.timeline_sequence ?? 0) ||
      b.job_id.localeCompare(a.job_id));
    const offset = Math.max(0, query.offset ?? 0);
    return metas.slice(offset, offset + Math.max(0, query.limit ?? 20));
  }

  readArtifact(
    jobId: string,
    section: Exclude<InspectSection, "diff" | "failed_commands">,
    options: { tailLines?: number; maxChars?: number } = {},
  ): {
    file_path: string;
    content: string;
    truncated: boolean;
  } {
    const maxChars = options.maxChars ?? DEFAULT_INSPECT_MAX_CHARS;
    const fileMap: Record<Exclude<InspectSection, "diff" | "failed_commands">, string> = {
      summary: this.artifactPath(jobId, "summary.json"),
      last_message: this.artifactPath(jobId, "last-message.md"),
      events: this.artifactPath(jobId, "events.jsonl"),
      stderr: this.artifactPath(jobId, "stderr.log"),
      prompt: this.artifactPath(jobId, "prompt.md"),
      reasoning: this.artifactPath(jobId, "reasoning.md"),
      turn_diff: this.artifactPath(jobId, "turn.patch"),
    };

    const filePath = fileMap[section];
    if (!fs.existsSync(filePath)) {
      return {
        file_path: filePath,
        content: `(artifact "${section}" does not exist yet for job ${jobId})`,
        truncated: false,
      };
    }

    let raw: string;
    let bytesTruncated = false;
    if (section === "events" || section === "stderr") {
      const fd = fs.openSync(filePath, "r");
      try {
        const size = fs.fstatSync(fd).size;
        const readBytes = Math.max(maxChars * 4, 65536);
        const offset = Math.max(0, size - readBytes);
        const buffer = Buffer.alloc(Math.min(size, readBytes));
        let read = 0;
        while (read < buffer.length) {
          const n = fs.readSync(fd, buffer, read, buffer.length - read, offset + read);
          if (n === 0) break;
          read += n;
        }
        let tail = buffer.subarray(0, read);
        if (offset > 0) {
          bytesTruncated = true;
          const newline = tail.indexOf(10);
          tail = newline === -1 ? tail.subarray(tail.length) : tail.subarray(newline + 1);
        }
        raw = tail.toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    } else {
      raw = fs.readFileSync(filePath, "utf8");
    }
    let linesTruncated = false;

    if (options.tailLines && options.tailLines > 0) {
      const lines = raw.split("\n");
      const trailingNewline = raw.endsWith("\n");
      if (trailingNewline) lines.pop();
      if (lines.length > options.tailLines) {
        raw = lines.slice(-options.tailLines).join("\n") + (trailingNewline ? "\n" : "");
        linesTruncated = true;
      }
    }

    const bounded =
      section === "events" || section === "stderr"
        ? truncateTail(raw, maxChars)
        : truncateHead(raw, maxChars);
    if (section === "events" && bounded.truncated) {
      // Character clipping must not reintroduce a partial JSON event.
      const newline = raw.indexOf("\n", Math.max(0, raw.length - maxChars - 1));
      bounded.content = newline === -1 ? "" : raw.slice(newline + 1);
    }

    return {
      file_path: filePath,
      content: bounded.content,
      truncated: bytesTruncated || linesTruncated || bounded.truncated,
    };
  }
}
