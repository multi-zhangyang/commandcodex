import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CodexExecDriver } from "../src/drivers/codex.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { JobManager } from "../src/jobs/manager.js";
import { RunStore } from "../src/store/run-store.js";
import type { AppConfig, DriverCallbacks, WorkerDriver, WorkerRunRequest } from "../src/types.js";

function createMockCodexScript(dir: string): string {
  const scriptPath = path.join(dir, "mock-codex.mjs");
  const script = `#!/usr/bin/env node
import fs from "node:fs";

const args = process.argv.slice(2);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", async () => {
  const isResume = args.includes("resume");
  const sessionId = isResume ? args[args.length - 2] : "sess-mock-" + process.pid;
  console.log(JSON.stringify({ type: "thread.started", thread_id: sessionId }));
  console.log(JSON.stringify({ type: "turn.started" }));

  if (input.includes("[SLOW]")) {
    await new Promise((r) => setTimeout(r, 1200));
  }
  if (input.includes("[SLEEP_FOREVER]")) {
    setInterval(() => {}, 1000);
    return;
  }
  if (input.includes("[IGNORE_SIGTERM]")) {
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    return;
  }

  console.log(JSON.stringify({
    type: "item.completed",
    item: { id: "m1", type: "agent_message", text: (isResume ? "RESUMED:" : "DONE:") + input.trim() }
  }));
  console.log(JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 5 }
  }));
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

function makeConfig(mockBin: string, runsDir: string): AppConfig {
  return {
    codexBin: mockBin,
    runsDir,
    maxLogBytes: 10 * 1024 * 1024,
    defaultWorker: "codex",
    defaultPermissionMode: "inherit",
    extraArgs: [],
    defaultWaitSeconds: 5,
    maxWaitSeconds: 55,
    defaultTimeoutSeconds: 30,
    defaultMaxRework: 3,
  };
}

function setupManager(tmpDir: string): {
  manager: JobManager;
  store: RunStore;
  repoDir: string;
  config: AppConfig;
} {
  const mockBin = createMockCodexScript(tmpDir);
  const runsDir = path.join(tmpDir, "runs");
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const config = makeConfig(mockBin, runsDir);
  const store = new RunStore(runsDir, config.maxLogBytes);
  const registry = new DriverRegistry();
  registry.register(new CodexExecDriver(mockBin));
  const manager = new JobManager(config, store, registry);
  return { manager, store, repoDir, config };
}

test("JobManager completes fast jobs synchronously and persists artifacts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-fast-"));
  try {
    const { manager, store, repoDir } = setupManager(tmpDir);
    const brief = await manager.delegate({
      task: "implement feature A",
      cwd: repoDir,
    });

    assert.equal(brief.status, "completed");
    assert.ok(brief.session_id?.startsWith("sess-mock-"));
    assert.equal(brief.last_message, "DONE:implement feature A");
    assert.equal(brief.logs_truncated, undefined);
    assert.ok(fs.existsSync(store.artifactPath(brief.job_id, "meta.json")));
    assert.ok(fs.existsSync(store.artifactPath(brief.job_id, "events.jsonl")));
    assert.ok(fs.existsSync(store.artifactPath(brief.job_id, "summary.json")));

    const inspected = await manager.inspect(brief.job_id, "prompt");
    assert.equal(inspected.content, "implement feature A");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function setupCustomManager(
  tmpDir: string,
  driver: WorkerDriver,
  maxLogBytes = 4096,
): { manager: JobManager; store: RunStore; registry: DriverRegistry; config: AppConfig } {
  const config = {
    ...makeConfig("unused", path.join(tmpDir, "runs")),
    defaultWorker: driver.name,
    maxLogBytes,
  };
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const registry = new DriverRegistry();
  registry.register(driver);
  return { config, store, registry, manager: new JobManager(config, store, registry) };
}

function completingDriver(overrides: Partial<WorkerDriver> = {}): WorkerDriver {
  return {
    name: "custom",
    capabilities: { resume: true, readOnly: true },
    checkHealth: async () => ({ ok: true, worker: "custom" }),
    takeoverCommand: (id) => `custom attach ${id}`,
    start: (_req, cb) => {
      queueMicrotask(() => {
        cb.onStdoutLine('{"type":"thread.started","thread_id":"custom-session"}');
        cb.onExit({ exitCode: 0, signal: null });
      });
      return { pid: undefined, cancel: () => {} };
    },
    ...overrides,
  };
}

test("JobManager rejects unsupported read-only and resume capabilities before creating a job", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-capabilities-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const driver = completingDriver({ capabilities: { resume: false, readOnly: false } });
  const start = t.mock.method(driver, "start");
  const { manager, store } = setupCustomManager(dir, driver);
  await assert.rejects(manager.review({ cwd: dir }), {
    message: 'Worker "custom" does not support read-only mode',
  });
  await assert.rejects(manager.followup({ sessionId: "session", cwd: dir, feedback: "retry", force: true }), {
    message: 'Worker "custom" does not support session resume',
  });
  await assert.rejects(manager.delegate({ cwd: dir, task: "review", permissionMode: "read-only" }), /read-only mode/);
  assert.equal(start.mock.callCount(), 0);
  assert.deepEqual(store.listRuns(), []);
});

test("JobManager delegates inherited review argument sanitization to the selected driver", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-sanitizer-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const requests: WorkerRunRequest[] = [];
  const base = completingDriver();
  const sanitize = t.mock.fn((args: string[]) => args.filter((arg) => arg !== "--custom-write"));
  const driver = completingDriver({
    sanitizeReadOnlyArgs: sanitize,
    start: (req, cb) => { requests.push(req); return base.start(req, cb); },
  });
  const { manager, config } = setupCustomManager(dir, driver);
  config.extraArgs = ["--custom-write", "--yolo", "--keep"];
  await manager.review({ cwd: dir });
  await manager.review({ cwd: dir, extraArgs: [] });
  await manager.review({ cwd: dir, extraArgs: ["--explicit"] });
  assert.equal(sanitize.mock.callCount(), 1);
  assert.deepEqual(requests.map((req) => req.extraArgs), [["--yolo", "--keep"], [], ["--explicit"]]);
  assert.ok(requests.every((req) => req.permissionMode === "read-only"));
  assert.deepEqual(config.extraArgs, ["--custom-write", "--yolo", "--keep"]);
});

test("JobManager preserves legacy drivers without capabilities or a sanitizer", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-legacy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const requests: WorkerRunRequest[] = [];
  const base = completingDriver();
  const driver = completingDriver({
    capabilities: undefined,
    start: (req, cb) => { requests.push(req); return base.start(req, cb); },
  });
  const { manager, config } = setupCustomManager(dir, driver);
  config.extraArgs = ["--yolo", "--worker-specific"];
  const review = await manager.review({ cwd: dir });
  assert.equal(review.status, "completed");
  assert.deepEqual(requests[0].extraArgs, config.extraArgs);
  const followup = await manager.followup({ jobId: review.job_id, feedback: "again" });
  assert.equal(followup.status, "completed");
  assert.equal(requests[1].sessionId, "custom-session");
});

test("JobManager restores takeover commands through the registry and tolerates unavailable drivers", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-takeover-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { manager, store, registry, config } = setupCustomManager(dir, completingDriver());
  const initial = await manager.delegate({ cwd: dir, task: "create stored session" });
  fs.rmSync(store.artifactPath(initial.job_id, "summary.json"));
  const restarted = new JobManager(config, new RunStore(config.runsDir), registry);
  const restored = restarted.status(initial.job_id);
  assert.ok("takeover_command" in restored);
  assert.equal(restored.takeover_command, "custom attach custom-session");
  assert.equal((await restarted.wait(initial.job_id)).takeover_command, restored.takeover_command);

  const missing = new JobManager(config, store, new DriverRegistry());
  const missingBrief = await missing.wait(initial.job_id);
  assert.equal(missingBrief.takeover_command, undefined);
  registry.register(completingDriver({ takeoverCommand: () => { throw new Error("unavailable"); } }));
  assert.equal((await restarted.wait(initial.job_id)).takeover_command, undefined);
});

test("JobManager review still applies the Codex driver's read-only policy", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-codex-review-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { manager, config, repoDir } = setupManager(dir);
  config.extraArgs = ["--yolo", "-sworkspace-write", "--skip-git-repo-check"];
  assert.equal((await manager.review({ cwd: repoDir })).status, "completed");
  await assert.rejects(manager.review({ cwd: repoDir, extraArgs: ["--yolo"] }), /unsafe extra_args in read-only mode/);
});

for (const stream of ["events", "stderr"] as const) {
  test(`JobManager persists and surfaces ${stream} truncation once while continuing to parse output`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cc-jm-cap-${stream}-`));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let callbacks!: DriverCallbacks;
    const driver = completingDriver({
      start: (_req, cb) => {
        callbacks = cb;
        return { pid: undefined, cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }) };
      },
    });
    const { manager, store, config, registry } = setupCustomManager(dir, driver, 256);
    t.after(() => manager.shutdown(50));
    let flaggedWrites = 0;
    const writeMeta = store.writeMeta.bind(store);
    store.writeMeta = (meta) => { if (meta.logs_truncated) flaggedWrites++; writeMeta(meta); };
    const initial = await manager.delegate({ cwd: dir, task: "noisy output", waitSeconds: 0 });
    callbacks.onStdoutLine('{"type":"thread.started","thread_id":"session"}');
    for (let i = 0; i < 5; i++) {
      if (stream === "events") callbacks.onStdoutLine(JSON.stringify({ text: "x".repeat(1024) }));
      else callbacks.onStderrChunk("é".repeat(1024));
    }
    assert.equal(flaggedWrites, 1);
    assert.equal(store.getMeta(initial.job_id)?.logs_truncated, true);
    const running = manager.status(initial.job_id);
    assert.ok("logs_truncated" in running);
    assert.equal(running.logs_truncated, true);
    assert.equal((await manager.wait(initial.job_id, 0)).logs_truncated, true);

    callbacks.onStdoutLine(JSON.stringify({ type: "item.completed", item: {
      type: "agent_message", text: "final message after the log cap",
    } }));
    assert.equal(flaggedWrites, 1);
    callbacks.onExit({ exitCode: 0, signal: null });
    const finished = await manager.wait(initial.job_id, 5);
    assert.equal(finished.status, "completed");
    assert.equal(finished.logs_truncated, true);
    assert.equal(finished.last_message, "final message after the log cap");
    assert.equal(store.getSummary(initial.job_id)?.logs_truncated, true);
    const restarted = new JobManager(config, new RunStore(config.runsDir, config.maxLogBytes), registry);
    assert.equal((await restarted.wait(initial.job_id)).logs_truncated, true);
    fs.rmSync(store.artifactPath(initial.job_id, "summary.json"));
    assert.equal((await restarted.wait(initial.job_id)).logs_truncated, true);
  });
}

test("JobManager supports Auto-Async deferral, wait, concurrent write lock, and cancel", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-async-"));
  try {
    const { manager, repoDir } = setupManager(tmpDir);

    const running = await manager.delegate({
      task: "[SLOW] heavy task",
      cwd: repoDir,
      waitSeconds: 0,
    });
    assert.equal(running.status, "running");

    // Same-cwd concurrent write should be blocked by default.
    await assert.rejects(
      () => manager.delegate({ task: "second write", cwd: repoDir }),
      /Write lock active/,
    );

    // Read-only review on the same cwd is allowed concurrently.
    const reviewBrief = await manager.review({
      cwd: repoDir,
      waitSeconds: 5,
    });
    assert.equal(reviewBrief.status, "completed");

    const finished = await manager.wait(running.job_id, 5);
    assert.equal(finished.status, "completed");
    assert.equal(finished.last_message, "DONE:[SLOW] heavy task");

    // Test cancel on an infinite job.
    const stuck = await manager.delegate({
      task: "[SLEEP_FOREVER]",
      cwd: repoDir,
      waitSeconds: 0,
    });
    assert.equal(stuck.status, "running");
    const cancelled = await manager.cancel(stuck.job_id);
    assert.equal(cancelled.status, "cancelled");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("JobManager persists session across restart, enforces circuit breaker, and allows force=true", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-rework-"));
  try {
    const { manager, store, repoDir, config } = setupManager(tmpDir);

    const initial = await manager.delegate({
      task: "initial work",
      cwd: repoDir,
      maxReworkRounds: 2,
    });
    assert.equal(initial.rework_round, 0);

    // Simulate MCP server restart with a fresh JobManager reading the same RunStore.
    const registry2 = new DriverRegistry();
    registry2.register(new CodexExecDriver(config.codexBin));
    const manager2 = new JobManager(config, store, registry2);

    const r1 = await manager2.followup({
      jobId: initial.job_id,
      feedback: "fix round 1",
    });
    assert.equal(r1.status, "completed");
    assert.equal(r1.rework_round, 1);
    assert.equal(r1.session_id, initial.session_id);
    assert.equal(r1.last_message, "RESUMED:fix round 1");

    const r2 = await manager2.followup({
      jobId: r1.job_id,
      feedback: "fix round 2",
    });
    assert.equal(r2.status, "completed");
    assert.equal(r2.rework_round, 2);

    // Round 3 exceeds maxReworkRounds=2 -> circuit breaker triggers.
    const tripped = await manager2.followup({
      jobId: r2.job_id,
      feedback: "fix round 3",
    });
    assert.equal(tripped.circuit_breaker?.triggered, true);

    // Explicit force=true bypasses the circuit breaker.
    const forced = await manager2.followup({
      jobId: r2.job_id,
      feedback: "forced round 3",
      force: true,
    });
    assert.equal(forced.status, "completed");
    assert.equal(forced.rework_round, 3);
    assert.equal(forced.last_message, "RESUMED:forced round 3");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("JobManager preserves write lock ownership across concurrent writers", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-lock-"));
  try {
    const { manager, repoDir } = setupManager(tmpDir);

    const jobA = await manager.delegate({
      task: "[SLOW] writer A",
      cwd: repoDir,
      waitSeconds: 0,
    });
    const jobB = await manager.delegate({
      task: "fast writer B",
      cwd: repoDir,
      allowConcurrent: true,
      waitSeconds: 5,
    });
    assert.equal(jobB.status, "completed");

    // Job A is still running, so a third writer without allowConcurrent must still be blocked.
    await assert.rejects(
      () => manager.delegate({ task: "writer C", cwd: repoDir }),
      /Write lock active/,
    );

    const finishedA = await manager.wait(jobA.job_id, 5);
    assert.equal(finishedA.status, "completed");

    // Once A finishes too, the lock is released and a new writer succeeds.
    const jobD = await manager.delegate({ task: "writer D", cwd: repoDir });
    assert.equal(jobD.status, "completed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("JobManager handles finalization I/O errors without unhandled rejection or lock leaks", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-ioerr-"));
  try {
    const { manager, store, repoDir } = setupManager(tmpDir);
    let unhandled: unknown;
    const onUnhandled = (err: unknown) => {
      unhandled = err;
    };
    process.on("unhandledRejection", onUnhandled);

    const origWriteSummary = store.writeSummary.bind(store);
    store.writeSummary = () => {
      throw new Error("simulated ENOSPC");
    };

    try {
      const brief = await manager.delegate({
        task: "write fails at summary",
        cwd: repoDir,
        waitSeconds: 5,
      });
      assert.equal(brief.status, "completed");
      assert.match(brief.error ?? "", /simulated ENOSPC/);
      assert.equal(unhandled, undefined);

      store.writeSummary = origWriteSummary;
      const nextBrief = await manager.delegate({
        task: "next job after io failure",
        cwd: repoDir,
      });
      assert.equal(nextBrief.status, "completed");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("JobManager rolls back state and write lock if driver.start throws synchronously", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-syncerr-"));
  try {
    const { manager, repoDir } = setupManager(tmpDir);

    await assert.rejects(
      () =>
        manager.delegate({
          task: "bad arg",
          cwd: repoDir,
          extraArgs: ["\0"],
        }),
      /null bytes/,
    );

    // Directory must not be wedged after synchronous spawn error.
    const next = await manager.delegate({
      task: "valid follow-up",
      cwd: repoDir,
    });
    assert.equal(next.status, "completed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("JobManager shutdown escalates to SIGKILL for SIGTERM-ignoring workers", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-shutdown-"));
  try {
    const { manager, repoDir } = setupManager(tmpDir);

    const stubborn = await manager.delegate({
      task: "[IGNORE_SIGTERM]",
      cwd: repoDir,
      waitSeconds: 0,
    });
    assert.equal(stubborn.status, "running");

    await manager.shutdown(400);

    const status = manager.status(stubborn.job_id);
    assert.ok("status" in status);
    assert.equal(status.status, "cancelled");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("JobManager shutdown invokes forceKill even if parent settled on SIGTERM", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-grandchild-"));
  try {
    const runsDir = path.join(tmpDir, "runs");
    const repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const config = makeConfig("mock", runsDir);
    const store = new RunStore(runsDir);
    const registry = new DriverRegistry();

    let forceKillCalls = 0;
    registry.register({
      name: "codex",
      takeoverCommand: (id) => `codex resume ${id}`,
      checkHealth: async () => ({ ok: true, worker: "codex" }),
      start: (_req, cb) => ({
        pid: 999999,
        cancel: () => {
          // Simulate parent exiting right away while a grandchild might survive.
          cb.onExit({ exitCode: null, signal: "SIGTERM" });
        },
        forceKill: () => {
          forceKillCalls++;
        },
      }),
    });

    const manager = new JobManager(config, store, registry);
    await manager.delegate({ task: "grandchild edge", cwd: repoDir, waitSeconds: 0 });
    await manager.shutdown(200);
    assert.equal(forceKillCalls, 1);

    // Also verify cancel() followed immediately by shutdown() still force-kills the group.
    const job2 = await manager.delegate({ task: "cancel then shutdown", cwd: repoDir, waitSeconds: 0 });
    await manager.cancel(job2.job_id);
    await manager.shutdown(200);
    assert.equal(forceKillCalls, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
