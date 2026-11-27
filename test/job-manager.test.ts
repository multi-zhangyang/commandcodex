import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CodexExecDriver } from "../src/drivers/codex.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { JobManager } from "../src/jobs/manager.js";
import { RunStore } from "../src/store/run-store.js";
import type { AppConfig } from "../src/types.js";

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
  const store = new RunStore(runsDir);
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
    assert.ok(fs.existsSync(store.artifactPath(brief.job_id, "meta.json")));
    assert.ok(fs.existsSync(store.artifactPath(brief.job_id, "events.jsonl")));
    assert.ok(fs.existsSync(store.artifactPath(brief.job_id, "summary.json")));

    const inspected = await manager.inspect(brief.job_id, "prompt");
    assert.equal(inspected.content, "implement feature A");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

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
