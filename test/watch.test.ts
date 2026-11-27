import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runWatch } from "../src/cli/watch.js";
import { loadConfig } from "../src/config.js";
import { RunStore } from "../src/store/run-store.js";
import type { JobMeta } from "../src/types.js";

for (const configured of [true, false]) {
  test(`watch uses the recorded worker for messages and ${configured ? "configured" : "unavailable"} takeover commands`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-watch-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const config = {
      ...loadConfig({}), runsDir: dir, workersFile: undefined,
      workersJson: configured ? JSON.stringify([{
        name: "custom", command: process.execPath, takeoverTemplate: "custom attach {{session_id}}",
      }]) : undefined,
    };
    const store = new RunStore(dir, config.maxLogBytes);
    const now = new Date().toISOString();
    const meta: JobMeta = {
      job_id: "watch-job", worker: "custom", kind: "delegate", cwd: dir,
      status: "completed", permission_mode: "inherit", session_id: "custom-session",
      rework_round: 0, max_rework_rounds: 3, read_only: false, created_at: now, updated_at: now,
    };
    store.createRun(meta, "test");
    store.appendEventLine(meta.job_id, JSON.stringify({
      type: "item.completed", item: { type: "agent_message", text: "worker message" },
    }));
    const output: string[] = [];
    t.mock.method(console, "log", (line: string) => { output.push(line); });
    assert.equal(await runWatch(config, meta.job_id), 0);
    const text = output.join("\n");
    assert.match(text, /\[custom\] worker message/);
    if (configured) assert.match(text, /Takeover command: custom attach custom-session/);
    else assert.doesNotMatch(text, /Takeover command:/);
  });
}
