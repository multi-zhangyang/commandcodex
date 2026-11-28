import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { shellQuote } from "../drivers/shell-quote.js";
import { projectBriefForMcp } from "./manager.js";
import type { JobBrief, JobMeta } from "../types.js";

const HEARTBEAT_INTERVAL_MS = 10_000;
const HEARTBEAT_TTL_MS = 60_000;

const WAIT_SCRIPT = `import fs from "node:fs";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("./", import.meta.url));
const jobs = root + "jobs/";
const [jobId, flag, seconds] = process.argv.slice(2);
const timeout = flag === "--timeout" ? Number(seconds) : 1800;
const finish = (code, record) => { fs.writeSync(1, JSON.stringify(record, null, 2) + "\\n"); process.exit(code); };
if (!/^[A-Za-z0-9_-]+$/.test(jobId ?? "") || !Number.isFinite(timeout) || timeout <= 0)
  finish(1, { error: "Usage: wait.mjs <jobId> [--timeout <positive seconds>]" });
const started = Date.now();
let seen = false, lastOwnerCheck = -Infinity, lastProgress = -Infinity, lastActivity;
const tick = () => {
  try {
    const record = JSON.parse(fs.readFileSync(jobs + jobId + ".json", "utf8"));
    seen = true;
    if (record.status !== "running") finish(0, record.brief ?? record);
    const activity = JSON.stringify([record.phase, record.current_activity]);
    if (activity !== lastActivity || Date.now() - lastProgress >= 30000) {
      lastActivity = activity;
      lastProgress = Date.now();
      const elapsedSec = Math.max(0, Math.floor((Date.now() - (record.started_at ?? started)) / 1000));
      const act = String(record.current_activity ?? "").replace(/\\s+/g, " ").slice(0, 200);
      fs.writeSync(2, "[commandcodex] " + jobId + " phase=" + (record.phase ?? "-") + " elapsed=" + elapsedSec + "s reconnects=" + (record.reconnect_count ?? 0) + (act ? " " + act : "") + "\\n");
    }
    if (Date.now() - lastOwnerCheck >= 2000) {
      lastOwnerCheck = Date.now();
      if (typeof record.heartbeat_file === "string" && /^[A-Za-z0-9._-]+$/.test(record.heartbeat_file)) {
        const ttl = Number.isFinite(record.heartbeat_ttl_ms) && record.heartbeat_ttl_ms > 0 ? record.heartbeat_ttl_ms : 60000;
        let alive = false;
        try { alive = Date.now() - fs.statSync(root + record.heartbeat_file).mtimeMs <= ttl; } catch {}
        if (!alive) finish(2, { job_id: jobId, status: "orphaned", error: "Supervisor heartbeat expired (process may have exited or suspended)" });
      } else if (Number.isInteger(record.owner_pid) && record.owner_pid > 0) {
        try { process.kill(record.owner_pid, 0); }
        catch (err) {
          if (err.code === "ESRCH") finish(2, { job_id: jobId, status: "orphaned", error: "Supervisor process exited before job finished" });
        }
      }
    }
  } catch (err) {
    if (err.code !== "ENOENT") finish(1, { job_id: jobId, error: err.message });
  }
  if (!seen && Date.now() - started >= 5000) finish(1, { job_id: jobId, error: "Job file did not appear within 5s" });
  if (Date.now() - started >= timeout * 1000) finish(124, { job_id: jobId, status: "timed_out", error: "Wait timed out; job may still be running (check worker_status or worker_wait)" });
};
try { fs.watch(jobs, tick).on("error", () => {}); } catch {}
setInterval(tick, 500);
tick();
`;

let lastCleanup = -Infinity;

/** Shared /tmp completion records readable by a sandboxed host task across PID namespaces. */
export class WaitBridge {
  private readonly waitDir: string;
  private readonly jobsDir: string;
  private readonly scriptPath: string;
  private readonly hbFile: string;
  private readonly hbPath: string;
  private readonly runningIds = new Set<string>();
  private hbTimer?: NodeJS.Timeout;

  constructor(waitDir = path.join(os.tmpdir(), "commandcodex-" + (process.getuid?.() ?? "user"))) {
    this.waitDir = waitDir;
    this.jobsDir = path.join(waitDir, "jobs");
    this.scriptPath = path.join(waitDir, "wait.mjs");
    this.hbFile = `supervisor-${process.pid}.hb`;
    this.hbPath = path.join(waitDir, this.hbFile);
    try {
      fs.mkdirSync(this.jobsDir, { recursive: true, mode: 0o700 });
      try { fs.chmodSync(waitDir, 0o700); }
      catch (err) { console.error("[commandcodex] wait bridge chmod failed:", err); }
      this.atomicWrite(this.scriptPath, WAIT_SCRIPT);
    } catch (err) { console.error("[commandcodex] wait bridge setup failed:", err); }
  }

  awaitCommand(jobId: string, timeoutSeconds?: number): string {
    return `node ${shellQuote(this.scriptPath)} ${shellQuote(jobId)}` +
      (timeoutSeconds && timeoutSeconds > 1700 ? ` --timeout ${Math.ceil(timeoutSeconds) + 60}` : "");
  }

  writeRunning(meta: JobMeta): void {
    this.runningIds.add(meta.job_id);
    this.ensureHeartbeat();
    this.write(meta.job_id, { job_id: meta.job_id, status: "running", owner_pid: process.pid,
      heartbeat_file: this.hbFile, heartbeat_ttl_ms: HEARTBEAT_TTL_MS,
      started_at: Date.parse(meta.created_at), reconnect_count: meta.reconnect_count,
      phase: meta.phase, current_activity: meta.current_activity, updated_at: meta.updated_at });
  }

  writeTerminal(brief: JobBrief): void {
    this.runningIds.delete(brief.job_id);
    if (!this.runningIds.size) this.stopHeartbeat(false);
    this.write(brief.job_id, { job_id: brief.job_id, status: brief.status, owner_pid: process.pid,
      finished_at: new Date().toISOString(), brief: projectBriefForMcp(brief, "compact") });
  }

  close(): void {
    this.runningIds.clear();
    this.stopHeartbeat(true);
  }

  private touchHeartbeat(): void {
    try { fs.writeFileSync(this.hbPath, `${Date.now()}\n`, { mode: 0o600 }); }
    catch (err) { console.error("[commandcodex] wait bridge heartbeat failed:", err); }
  }

  private ensureHeartbeat(): void {
    this.touchHeartbeat();
    if (this.hbTimer) return;
    this.hbTimer = setInterval(() => this.touchHeartbeat(), HEARTBEAT_INTERVAL_MS);
    this.hbTimer.unref();
  }

  private stopHeartbeat(unlinkFile: boolean): void {
    if (this.hbTimer) {
      clearInterval(this.hbTimer);
      this.hbTimer = undefined;
    }
    if (unlinkFile) {
      try { fs.unlinkSync(this.hbPath); } catch { /* Best-effort cleanup. */ }
    }
  }

  private atomicWrite(file: string, content: string): void {
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, content, { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  private write(jobId: string, record: unknown): void {
    try {
      this.atomicWrite(path.join(this.jobsDir, `${jobId}.json`), JSON.stringify(record));
      if (Date.now() - lastCleanup < 3600_000) return;
      lastCleanup = Date.now();
      for (const name of fs.readdirSync(this.jobsDir)) {
        if (!name.endsWith(".json")) continue;
        const file = path.join(this.jobsDir, name);
        try {
          if (Date.now() - fs.statSync(file).mtimeMs > 86400_000) fs.unlinkSync(file);
        } catch { /* Ignore concurrent cleanup races. */ }
      }
      for (const name of fs.readdirSync(this.waitDir)) {
        if (!name.endsWith(".hb")) continue;
        const file = path.join(this.waitDir, name);
        try {
          if (Date.now() - fs.statSync(file).mtimeMs > 86400_000) fs.unlinkSync(file);
        } catch { /* Ignore concurrent cleanup races. */ }
      }
    } catch (err) { console.error("[commandcodex] wait bridge write failed:", err); }
  }
}
