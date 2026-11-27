import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { buildAugmentedEnv } from "../config.js";
import type { DriverRegistry } from "../drivers/driver.js";
import { JsonlStreamParser } from "../drivers/jsonl-parser.js";
import { createDriverRegistry } from "../drivers/registry.js";
import { BindingStore } from "../store/binding-store.js";
import { RunStore } from "../store/run-store.js";
import type { AppConfig, JobMeta, ParsedEvent } from "../types.js";

const execFileAsync = promisify(execFile);

const ANSI = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  magenta: "\x1b[35m",
};

function color(c: string, text: string, useColor: boolean): string {
  return useColor ? `${c}${text}${ANSI.reset}` : text;
}

function formatEventLine(ev: ParsedEvent, useColor: boolean, worker: string): string | undefined {
  switch (ev.kind) {
    case "thread_started":
      return color(
        ANSI.cyan,
        `[session] ${ev.sessionId ?? "started"}`,
        useColor,
      );
    case "turn_started":
      return color(ANSI.dim, "[turn] started", useColor);
    case "turn_completed": {
      const u = ev.usage;
      const usageStr = u
        ? ` (in=${u.input_tokens ?? "?"}, cached=${u.cached_input_tokens ?? "?"}, out=${u.output_tokens ?? "?"})`
        : "";
      return color(ANSI.green, `[turn] completed${usageStr}`, useColor);
    }
    case "turn_failed":
    case "error":
      return color(ANSI.red, `[error] ${ev.text ?? "unknown error"}`, useColor);
    case "reasoning":
      return ev.text
        ? color(ANSI.magenta, `[thinking] ${ev.text.replace(/\s+/g, " ").slice(0, 220)}`, useColor)
        : undefined;
    case "command": {
      if (!ev.command) return undefined;
      const status =
        ev.exitCode !== undefined ? ` -> exit ${ev.exitCode}` : ` (${ev.status ?? "running"})`;
      return color(ANSI.yellow, `[cmd] ${ev.command}${status}`, useColor);
    }
    case "file_change":
      return ev.files?.length
        ? color(ANSI.cyan, `[file] ${ev.files.join(", ")}`, useColor)
        : undefined;
    case "agent_message":
      return ev.text
        ? `${color(ANSI.green + ANSI.bold, `[${worker}]`, useColor)} ${ev.text}`
        : undefined;
    case "raw":
      return ev.text ? color(ANSI.dim, ev.text, useColor) : undefined;
    case "unknown":
      return ev.text ? color(ANSI.dim, `[event] ${ev.text}`, useColor) : undefined;
  }
}

function isTerminalStatus(status: JobMeta["status"]): boolean {
  return status !== "running";
}

function resolveWatchTarget(store: RunStore, explicitJobId?: string): JobMeta | undefined {
  if (explicitJobId) {
    return store.getMeta(explicitJobId);
  }
  const recent = store.listRuns(20);
  return recent.find((m) => m.status === "running") ?? recent[0];
}

/**
 * Live spectator command (`commandcodex watch [job_id]`).
 */
export async function runWatch(
  config: AppConfig,
  explicitJobId?: string,
  registry: DriverRegistry = createDriverRegistry(config),
): Promise<number> {
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const useColor = Boolean(process.stdout.isTTY);
  const meta = resolveWatchTarget(store, explicitJobId);

  if (!meta) {
    console.error(
      explicitJobId
        ? `Job "${explicitJobId}" not found in ${config.runsDir}`
        : `No jobs recorded yet in ${config.runsDir}`,
    );
    return 1;
  }

  console.log(
    color(
      ANSI.bold,
      `Watching job ${meta.job_id} (${meta.worker}/${meta.kind}) in ${meta.cwd}`,
      useColor,
    ),
  );
  console.log(color(ANSI.dim, `Artifacts: ${store.runDir(meta.job_id)}`, useColor));

  const eventsFile = store.artifactPath(meta.job_id, "events.jsonl");
  const parser = new JsonlStreamParser();
  let offset = 0;

  const drain = () => {
    if (!fs.existsSync(eventsFile)) return;
    const stat = fs.statSync(eventsFile);
    if (stat.size <= offset) return;
    const fd = fs.openSync(eventsFile, "r");
    try {
      const length = stat.size - offset;
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, offset);
      offset = stat.size;
      const events = parser.push(buf.toString("utf8"));
      for (const ev of events) {
        const line = formatEventLine(ev, useColor, meta.worker);
        if (line) console.log(line);
      }
    } finally {
      fs.closeSync(fd);
    }
  };

  drain();

  const initialMeta = store.getMeta(meta.job_id) ?? meta;
  if (isTerminalStatus(initialMeta.status)) {
    printWatchFooter(initialMeta, useColor, registry);
    return 0;
  }

  await new Promise<void>((resolve) => {
    let finished = false;
    let watcher: fs.FSWatcher | undefined;
    let pollTimer: NodeJS.Timeout;

    const cleanup = () => {
      if (finished) return;
      finished = true;
      clearInterval(pollTimer);
      watcher?.close();
      drain();
      const finalEvents = parser.flush();
      for (const ev of finalEvents) {
        const line = formatEventLine(ev, useColor, meta.worker);
        if (line) console.log(line);
      }
      const latestMeta = store.getMeta(meta.job_id) ?? initialMeta;
      printWatchFooter(latestMeta, useColor, registry);
      resolve();
    };

    try {
      watcher = fs.watch(path.dirname(eventsFile), () => {
        drain();
        const latest = store.getMeta(meta.job_id);
        if (latest && isTerminalStatus(latest.status)) {
          cleanup();
        }
      });
    } catch {
      // Polling fallback covers environments where fs.watch is unavailable.
    }

    pollTimer = setInterval(() => {
      drain();
      const latest = store.getMeta(meta.job_id);
      if (latest && isTerminalStatus(latest.status)) {
        cleanup();
      }
    }, 500);

    process.once("SIGINT", () => {
      console.log(color(ANSI.dim, "\nDetached from watch.", useColor));
      cleanup();
    });
  });

  return 0;
}

function printWatchFooter(meta: JobMeta, useColor: boolean, registry: DriverRegistry): void {
  const statusColor =
    meta.status === "completed"
      ? ANSI.green
      : meta.status === "running"
        ? ANSI.yellow
        : ANSI.red;
  console.log(
    color(
      statusColor,
      `\n[${meta.status}] job=${meta.job_id} duration=${meta.duration_ms ?? 0}ms exit=${meta.exit_code ?? "?"}`,
      useColor,
    ),
  );
  if (meta.session_id) {
    let command: string | undefined;
    try {
      command = registry.get(meta.worker).takeoverCommand(meta.session_id);
    } catch {
      // Historical jobs may refer to a driver that is no longer configured.
    }
    if (command) {
      console.log(color(ANSI.cyan, `Takeover command: ${command}`, useColor));
    }
  }
}

/**
 * Print recent jobs table (`commandcodex list`).
 */
export function runList(config: AppConfig, limit = 20): number {
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const runs = store.listRuns(limit);
  if (runs.length === 0) {
    console.log(`No runs found in ${config.runsDir}`);
    return 0;
  }

  for (const r of runs) {
    const dur = r.duration_ms !== undefined ? `${(r.duration_ms / 1000).toFixed(1)}s` : "-";
    const sess = r.session_id ? r.session_id.slice(0, 12) : "-";
    console.log(
      `${r.job_id}  ${r.status.padEnd(10)}  ${r.worker}/${r.kind.padEnd(8)}  t${r.turn_number}  ${dur.padStart(6)}  sess:${sess}  ${r.cwd}`,
    );
  }
  return 0;
}

/**
 * List 1:1 Antigravity conversation <-> worker session bindings (`commandcodex sessions`).
 */
export function runSessions(config: AppConfig): number {
  const bindingStore = new BindingStore(config.bindingsFile);
  const bindings = bindingStore.list();
  if (bindings.length === 0) {
    console.log(`No session bindings found in ${config.bindingsFile}`);
    return 0;
  }

  for (const b of bindings) {
    console.log(
      `conv:${b.conversation_id}  ${b.worker}  turns:${b.turn_count}  sess:${b.session_id}  ${b.cwd}`,
    );
  }
  return 0;
}

/**
 * Print environment and driver diagnostics (`commandcodex doctor`).
 */
export async function runDoctor(
  config: AppConfig,
  registry: DriverRegistry,
): Promise<number> {
  const env = buildAugmentedEnv(process.env);
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  let storeWritable = false;
  try {
    store.ensureReady();
    fs.accessSync(config.runsDir, fs.constants.W_OK);
    storeWritable = true;
  } catch {
    storeWritable = false;
  }

  let agyVersion = "not found";
  try {
    const { stdout } = await execFileAsync("agy", ["--version"], {
      env,
      timeout: 5000,
    });
    agyVersion = stdout.trim() || "ok";
  } catch {
    agyVersion = "not found or unavailable";
  }

  const drivers = await Promise.all(
    registry.list().map((name) => registry.get(name).checkHealth(env)),
  );

  const report = {
    node: process.version,
    runs_dir: config.runsDir,
    runs_dir_writable: storeWritable,
    bindings_file: config.bindingsFile,
    default_worker: config.defaultWorker,
    default_permission_mode: config.defaultPermissionMode,
    extra_args: config.extraArgs,
    default_wait_seconds: config.defaultWaitSeconds,
    agy_version: agyVersion,
    drivers,
  };

  console.log(JSON.stringify(report, null, 2));
  return storeWritable && drivers.every((d) => d.ok) ? 0 : 1;
}
