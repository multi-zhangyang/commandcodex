import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BindingStore } from "../src/store/binding-store.js";
import type { SessionBinding } from "../src/types.js";

test("BindingStore persists, lists newest-first, deletes, and recovers from corrupt JSON", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-bindings-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, "bindings.json");
  const store = new BindingStore(filePath);

  assert.equal(store.get("conv-1"), undefined);
  assert.deepEqual(store.list(), []);

  const b1: SessionBinding = {
    conversation_id: "conv-1",
    worker: "codex",
    session_id: "sess-1",
    cwd: "/repo/a",
    turn_count: 1,
    last_job_id: "job-1",
    created_at: "2026-11-28T00:00:00.000Z",
    updated_at: "2026-11-28T00:00:00.000Z",
  };
  const b2: SessionBinding = {
    conversation_id: "conv-2",
    worker: "codex",
    session_id: "sess-2",
    cwd: "/repo/b",
    turn_count: 3,
    last_job_id: "job-2",
    created_at: "2026-11-28T00:01:00.000Z",
    updated_at: "2026-11-28T00:05:00.000Z",
  };

  store.set(b1);
  store.set(b2);

  // Fresh instance simulates process restart.
  const reloaded = new BindingStore(filePath);
  assert.deepEqual(reloaded.get("conv-1"), b1);
  assert.deepEqual(
    reloaded.list().map((b) => b.conversation_id),
    ["conv-2", "conv-1"],
  );

  assert.equal(reloaded.delete("conv-1"), true);
  assert.equal(reloaded.delete("conv-1"), false);
  assert.equal(reloaded.get("conv-1"), undefined);

  // Corrupt JSON degrades safely without crashing.
  const stderr = t.mock.method(console, "error", () => {});
  try {
    fs.writeFileSync(filePath, "{broken json");
    assert.equal(reloaded.get("conv-2"), undefined);
    assert.deepEqual(reloaded.list(), []);
    assert.ok(stderr.mock.callCount() > 0);
  } finally {
    stderr.mock.restore();
  }
});
