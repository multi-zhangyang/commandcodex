import type { ParsedEvent, TokenUsage } from "../types.js";
import { StringDecoder } from "node:string_decoder";

export interface JsonlSnapshot {
  reconnectCount: number;
  lastReconnectError?: string;
  sessionId?: string;
  usage?: TokenUsage;
  lastAgentMessage?: string;
  commandsRun: string[];
  filesTouched: string[];
  recentActivity: string[];
  rawTailLines: string[];
  errors: string[];
  reasoningBlocks: string[];
  turnFailed: boolean;
}

const MAX_COMMANDS = 30;
const MAX_FILES = 100;
const MAX_ACTIVITY = 25;
const MAX_RAW_TAIL = 40;
const MAX_ERRORS = 20;

export function isReconnectMessage(text: string): boolean {
  return /reconnecting|waiting for network|connection failed|error sending request/i.test(text);
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return undefined;
}

function safeToString(val: unknown): string {
  if (typeof val === "string") return val;
  if (
    typeof val === "number" ||
    typeof val === "boolean" ||
    typeof val === "bigint"
  ) {
    return `${val}`;
  }
  try {
    return JSON.stringify(val) ?? "";
  } catch {
    return "[unprintable]";
  }
}

function asString(val: unknown): string | undefined {
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

function asNumber(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function extractTextFromContent(val: unknown): string | undefined {
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    const chunks: string[] = [];
    for (const part of val) {
      const rec = asRecord(part);
      const t = asString(rec?.text) ?? asString(rec?.content);
      if (t) chunks.push(t);
    }
    return chunks.length > 0 ? chunks.join("\n") : undefined;
  }
  return undefined;
}

function pushBounded(list: string[], item: string, limit: number): void {
  if (!item) return;
  list.push(item);
  if (list.length > limit) {
    list.splice(0, list.length - limit);
  }
}

function pushUniqueBounded(list: string[], item: string, limit: number): void {
  if (!item) return;
  if (!list.includes(item)) {
    pushBounded(list, item, limit);
  }
}

function parseUsage(raw: unknown): TokenUsage | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const input = asNumber(rec.input_tokens);
  const cached = asNumber(rec.cached_input_tokens) ?? asNumber(rec.cache_read_input_tokens);
  const output = asNumber(rec.output_tokens);
  if (input === undefined && cached === undefined && output === undefined) {
    return undefined;
  }
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
  };
}

/**
 * Tolerant, duck-typed JSONL stream parser.
 * Never throws on malformed lines or future CLI schema changes.
 */
export class JsonlStreamParser {
  private buffer = "";
  private sessionId?: string;
  private usage?: TokenUsage;
  private lastAgentMessage?: string;
  private readonly commandsRun: string[] = [];
  private readonly filesTouched: string[] = [];
  private readonly recentActivity: string[] = [];
  private readonly rawTailLines: string[] = [];
  private readonly errors: string[] = [];
  private readonly reasoning: { id?: string; text: string }[] = [];
  private turnFailed = false;
  private reconnectCount = 0;
  private lastReconnectError?: string;
  private extraEvents: ParsedEvent[] = [];

  private captureReasoning(text: string, id?: string): void {
    const maxBytes = 128 * 1024;
    const bytes = Buffer.from(text, "utf8");
    const bounded = bytes.length > maxBytes
      ? new StringDecoder("utf8").write(bytes.subarray(0, maxBytes)) : text;
    let index = id ? this.reasoning.findIndex((entry) => entry.id === id) : -1;
    if (index < 0) index = this.reasoning.findIndex((entry) => entry.text === bounded);
    if (index < 0 && !id && this.reasoning.at(-1) && bounded.startsWith(this.reasoning.at(-1)!.text)) {
      index = this.reasoning.length - 1;
    }
    if (index >= 0) this.reasoning.splice(index, 1);
    this.reasoning.push({ id, text: bounded });
    let total = this.reasoning.reduce((sum, entry) => sum + Buffer.byteLength(entry.text), 0);
    while (this.reasoning.length > 80 || total > maxBytes) total -= Buffer.byteLength(this.reasoning.shift()!.text);
  }

  push(chunk: string): ParsedEvent[] {
    this.buffer += chunk;
    const events: ParsedEvent[] = [];
    let idx = this.buffer.indexOf("\n");
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      if (line.trim().length > 0) {
        events.push(this.parseLine(line), ...this.extraEvents);
      }
      idx = this.buffer.indexOf("\n");
    }
    return events;
  }

  flush(): ParsedEvent[] {
    const remaining = this.buffer.replace(/\r$/, "").trim();
    this.buffer = "";
    if (!remaining) return [];
    return [this.parseLine(remaining), ...this.extraEvents];
  }

  parseLine(line: string): ParsedEvent {
    this.extraEvents = [];
    const timestamp = new Date().toISOString();
    pushBounded(this.rawTailLines, line, MAX_RAW_TAIL);

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      pushBounded(this.recentActivity, line.slice(0, 200), MAX_ACTIVITY);
      return { kind: "raw", timestamp, text: line };
    }

    const obj = asRecord(parsed);
    if (!obj) {
      return { kind: "raw", timestamp, text: line };
    }

    const sessionId =
      asString(obj.thread_id) ??
      asString(obj.session_id) ??
      asString(asRecord(obj.thread)?.id) ??
      asString(asRecord(obj.session)?.id);
    if (sessionId) {
      this.sessionId = sessionId;
    }

    const usage =
      parseUsage(obj.usage) ?? parseUsage(asRecord(obj.turn)?.usage);
    if (usage) {
      this.usage = usage;
    }

    const type = asString(obj.type) ?? "";

    if (type === "system" && obj.subtype === "init") {
      pushBounded(this.recentActivity, `session started: ${sessionId ?? ""}`, MAX_ACTIVITY);
      return { kind: "thread_started", timestamp, sessionId, raw: obj };
    }

    const message = asRecord(obj.message);
    if (type === "assistant" && Array.isArray(message?.content)) {
      const messageUsage = parseUsage(message.usage);
      if (messageUsage) this.usage = messageUsage;
      const events: ParsedEvent[] = [];
      const texts: string[] = [];
      for (const [index, value] of message.content.entries()) {
        const block = asRecord(value);
        if (!block) continue;
        let item: Record<string, unknown> | undefined;
        if (block.type === "text" && typeof block.text === "string") {
          texts.push(block.text);
          item = { type: "agent_message", text: block.text };
        } else if (block.type === "thinking" && typeof block.thinking === "string") {
          item = { type: "reasoning", text: block.thinking, id: `${message.id ?? "claude"}:${index}` };
        } else if (block.type === "tool_use") {
          const input = asRecord(block.input);
          if (block.name === "Bash" && typeof input?.command === "string") {
            item = { type: "command_execution", command: input.command };
          } else if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(String(block.name))) {
            item = { type: "file_change", path: input?.file_path ?? input?.path };
          }
        }
        if (item) {
          const event = this.parseItemEvent(block.type === "tool_use" ? "item.started" : "item.completed", { item }, timestamp);
          events.push({ ...event, sessionId, usage: messageUsage, raw: obj });
        }
      }
      if (texts.length) this.lastAgentMessage = texts.join("\n");
      this.extraEvents = events.slice(1);
      return events[0] ?? { kind: "unknown", timestamp, sessionId, usage: messageUsage, raw: obj };
    }

    if (type === "result") {
      if (!this.lastAgentMessage && typeof obj.result === "string") this.lastAgentMessage = obj.result;
      if (obj.is_error === true || String(obj.subtype).startsWith("error_")) {
        this.turnFailed = true;
        const text = (Array.isArray(obj.errors) ? obj.errors.map(safeToString).join("\n") : "") ||
          asString(obj.result) || `Claude result: ${obj.subtype ?? "error"}`;
        pushBounded(this.errors, text, MAX_ERRORS);
        pushBounded(this.recentActivity, `error: ${text}`, MAX_ACTIVITY);
        return { kind: "turn_failed", timestamp, sessionId, usage, text, raw: obj };
      }
      pushBounded(this.recentActivity, "turn completed", MAX_ACTIVITY);
      return { kind: "turn_completed", timestamp, sessionId, usage, raw: obj };
    }

    if (type === "thread.started" || type === "session.started") {
      pushBounded(
        this.recentActivity,
        `session started${sessionId ? `: ${sessionId}` : ""}`,
        MAX_ACTIVITY,
      );
      return { kind: "thread_started", timestamp, sessionId, raw: obj };
    }

    if (type === "turn.started") {
      pushBounded(this.recentActivity, "turn started", MAX_ACTIVITY);
      return { kind: "turn_started", timestamp, raw: obj };
    }

    if (type === "turn.completed") {
      pushBounded(this.recentActivity, "turn completed", MAX_ACTIVITY);
      return { kind: "turn_completed", timestamp, usage, raw: obj };
    }

    if (type === "turn.failed" || type === "error") {
      if (type === "turn.failed") this.turnFailed = true;
      const errMsg =
        asString(asRecord(obj.error)?.message) ??
        asString(obj.message) ??
        asString(obj.error) ??
        "Unknown worker error";
      if (type === "error" && isReconnectMessage(errMsg)) {
        this.reconnectCount++;
        this.lastReconnectError = errMsg;
      } else {
        pushBounded(this.errors, errMsg, MAX_ERRORS);
      }
      pushBounded(this.recentActivity, `error: ${errMsg}`, MAX_ACTIVITY);
      return { kind: type === "turn.failed" ? "turn_failed" : "error", timestamp, text: errMsg, raw: obj };
    }

    if (type.startsWith("item.") || asRecord(obj.item)) {
      return this.parseItemEvent(type, obj, timestamp);
    }

    // Fallback: extract any plausible assistant message field from unfamiliar schemas.
    const fallbackText =
      asString(obj.text) ??
      asString(obj.message) ??
      extractTextFromContent(obj.content);
    if (fallbackText) {
      this.lastAgentMessage = fallbackText;
      pushBounded(this.recentActivity, fallbackText.slice(0, 160), MAX_ACTIVITY);
    }

    return {
      kind: "unknown",
      timestamp,
      sessionId,
      usage,
      text: fallbackText,
      raw: obj,
    };
  }

  private parseItemEvent(
    eventType: string,
    obj: Record<string, unknown>,
    timestamp: string,
  ): ParsedEvent {
    const item = asRecord(obj.item) ?? obj;
    const itemType = asString(item.type) ?? "";
    const status = asString(item.status) ?? eventType;

    if (
      itemType === "agent_message" ||
      itemType === "assistant_message" ||
      itemType === "message"
    ) {
      const text =
        asString(item.text) ??
        extractTextFromContent(item.content) ??
        asString(item.message);
      if (text) {
        this.lastAgentMessage = text;
        pushBounded(this.recentActivity, `message: ${text.slice(0, 140)}`, MAX_ACTIVITY);
      }
      return { kind: "agent_message", timestamp, text, status, raw: obj };
    }

    if (itemType === "reasoning") {
      const text =
        asString(item.text) ?? extractTextFromContent(item.content);
      if (text) {
        this.captureReasoning(text, asString(item.id));
        pushBounded(this.recentActivity, `thinking: ${text.slice(0, 120)}`, MAX_ACTIVITY);
      }
      return { kind: "reasoning", timestamp, text, status, raw: obj };
    }

    if (
      itemType === "command_execution" ||
      itemType === "command" ||
      itemType === "shell" ||
      asString(item.command)
    ) {
      const command =
        asString(item.command) ??
        (Array.isArray(item.cmd) ? item.cmd.map(safeToString).join(" ") : undefined) ??
        asString(item.aggregated_output);
      const exitCode = asNumber(item.exit_code);
      if (command) {
        const compactCmd = command.replace(/\s+/g, " ").trim();
        const clippedCmd =
          compactCmd.length > 180 ? `${compactCmd.slice(0, 177)}...` : compactCmd;
        const label =
          exitCode !== undefined ? `${clippedCmd} (exit ${exitCode})` : clippedCmd;
        const isCompleted =
          eventType === "item.completed" ||
          exitCode !== undefined ||
          (!eventType.startsWith("item.started") && !eventType.startsWith("item.updated"));
        if (isCompleted) {
          pushUniqueBounded(this.commandsRun, label, MAX_COMMANDS);
        }
        if (isCompleted || eventType === "item.started") {
          pushBounded(this.recentActivity, `cmd: ${label.slice(0, 140)}`, MAX_ACTIVITY);
        }
      }
      return {
        kind: "command",
        timestamp,
        command,
        exitCode,
        status,
        raw: obj,
      };
    }

    if (
      itemType === "file_change" ||
      itemType === "patch" ||
      itemType === "edit" ||
      Array.isArray(item.changes)
    ) {
      const files: string[] = [];
      if (Array.isArray(item.changes)) {
        for (const ch of item.changes) {
          const rec = asRecord(ch);
          const fp = asString(rec?.path) ?? asString(rec?.file);
          if (fp) files.push(fp);
        }
      }
      const singlePath = asString(item.path) ?? asString(item.file);
      if (singlePath) files.push(singlePath);

      for (const f of files) {
        pushUniqueBounded(this.filesTouched, f, MAX_FILES);
      }
      if (files.length > 0) {
        pushBounded(
          this.recentActivity,
          `files: ${files.join(", ").slice(0, 140)}`,
          MAX_ACTIVITY,
        );
      }
      return { kind: "file_change", timestamp, files, status, raw: obj };
    }

    if (itemType === "error") {
      const errMsg = asString(item.message) ?? asString(item.text) ?? "item error";
      pushBounded(this.errors, errMsg, MAX_ERRORS);
      return { kind: "error", timestamp, text: errMsg, status, raw: obj };
    }

    const fallbackText =
      asString(item.text) ?? extractTextFromContent(item.content);
    return {
      kind: "unknown",
      timestamp,
      text: fallbackText,
      status,
      raw: obj,
    };
  }

  getSnapshot(): JsonlSnapshot {
    return {
      reconnectCount: this.reconnectCount,
      lastReconnectError: this.lastReconnectError,
      sessionId: this.sessionId,
      usage: this.usage,
      lastAgentMessage: this.lastAgentMessage,
      commandsRun: [...this.commandsRun],
      filesTouched: [...this.filesTouched],
      recentActivity: [...this.recentActivity],
      rawTailLines: [...this.rawTailLines],
      errors: [...this.errors],
      reasoningBlocks: this.reasoning.map((entry) => entry.text),
      turnFailed: this.turnFailed,
    };
  }
}
