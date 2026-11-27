import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { InspectSection, JobBrief, JobMeta } from "../types.js";

const DEFAULT_INSPECT_MAX_CHARS = 12_000;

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

/**
 * Persistent disk repository for run artifacts under `<runsDir>/<jobId>/`.
 */
export class RunStore {
  constructor(readonly runsDir: string) {}

  ensureReady(): void {
    fs.mkdirSync(this.runsDir, { recursive: true });
  }

  createJobId(now = new Date()): string {
    const suffix = crypto.randomBytes(3).toString("hex");
    return `${formatTimestampForId(now)}-${suffix}`;
  }

  runDir(jobId: string): string {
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
      | "summary.json",
  ): string {
    return path.join(this.runDir(jobId), file);
  }

  createRun(meta: JobMeta, prompt: string): void {
    this.ensureReady();
    const dir = this.runDir(meta.job_id);
    fs.mkdirSync(dir, { recursive: true });
    this.writeMeta(meta);
    fs.writeFileSync(this.artifactPath(meta.job_id, "prompt.md"), prompt, "utf8");
    fs.writeFileSync(this.artifactPath(meta.job_id, "events.jsonl"), "", "utf8");
    fs.writeFileSync(this.artifactPath(meta.job_id, "stderr.log"), "", "utf8");
  }

  writeMeta(meta: JobMeta): void {
    writeFileAtomic(
      this.artifactPath(meta.job_id, "meta.json"),
      `${JSON.stringify(meta, null, 2)}\n`,
    );
  }

  appendEventLine(jobId: string, line: string): void {
    fs.appendFileSync(
      this.artifactPath(jobId, "events.jsonl"),
      line.endsWith("\n") ? line : `${line}\n`,
      "utf8",
    );
  }

  appendStderr(jobId: string, chunk: string): void {
    fs.appendFileSync(this.artifactPath(jobId, "stderr.log"), chunk, "utf8");
  }

  writeLastMessage(jobId: string, content: string): void {
    writeFileAtomic(this.artifactPath(jobId, "last-message.md"), content);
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
    if (!fs.existsSync(this.runsDir)) return [];
    const entries = fs.readdirSync(this.runsDir, { withFileTypes: true });
    const metas: JobMeta[] = [];

    // Directory names start with YYYYMMDD-HHmmss-, so descending sort gives newest first.
    const dirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a));

    for (const dirName of dirs) {
      const meta = this.getMeta(dirName);
      if (meta) {
        metas.push(meta);
        if (metas.length >= limit) break;
      }
    }
    return metas;
  }

  findLatestBySessionId(sessionId: string): JobMeta | undefined {
    if (!fs.existsSync(this.runsDir)) return undefined;
    const dirs = fs
      .readdirSync(this.runsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a));

    for (const dirName of dirs) {
      const meta = this.getMeta(dirName);
      if (meta?.session_id === sessionId) {
        return meta;
      }
    }
    return undefined;
  }

  readArtifact(
    jobId: string,
    section: Exclude<InspectSection, "diff">,
    options: { tailLines?: number; maxChars?: number } = {},
  ): {
    file_path: string;
    content: string;
    truncated: boolean;
  } {
    const maxChars = options.maxChars ?? DEFAULT_INSPECT_MAX_CHARS;
    const fileMap: Record<Exclude<InspectSection, "diff">, string> = {
      summary: this.artifactPath(jobId, "summary.json"),
      last_message: this.artifactPath(jobId, "last-message.md"),
      events: this.artifactPath(jobId, "events.jsonl"),
      stderr: this.artifactPath(jobId, "stderr.log"),
      prompt: this.artifactPath(jobId, "prompt.md"),
    };

    const filePath = fileMap[section];
    if (!fs.existsSync(filePath)) {
      return {
        file_path: filePath,
        content: `(artifact "${section}" does not exist yet for job ${jobId})`,
        truncated: false,
      };
    }

    let raw = fs.readFileSync(filePath, "utf8");
    let linesTruncated = false;

    if (options.tailLines && options.tailLines > 0) {
      const lines = raw.split("\n");
      if (lines.length > options.tailLines) {
        raw = lines.slice(lines.length - options.tailLines).join("\n");
        linesTruncated = true;
      }
    }

    const bounded =
      section === "events" || section === "stderr"
        ? truncateTail(raw, maxChars)
        : truncateHead(raw, maxChars);

    return {
      file_path: filePath,
      content: bounded.content,
      truncated: linesTruncated || bounded.truncated,
    };
  }
}
