import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig, loadGenericWorkerConfigs } from "../src/config.js";
import { CodexExecDriver } from "../src/drivers/codex.js";
import { createDriverRegistry } from "../src/drivers/registry.js";

test("loadConfig supplies bounded log limits and worker configuration sources", () => {
  const defaults = loadConfig({});
  assert.equal(defaults.maxLogBytes, 10 * 1024 * 1024);
  assert.equal(defaults.workersFile, path.join(os.homedir(), ".commandcodex", "workers.json"));
  assert.equal(defaults.workersJson, undefined);
  assert.equal(loadConfig({ COMMANDCODEX_MAX_LOG_BYTES: "1" }).maxLogBytes, 4096);
  assert.equal(loadConfig({ COMMANDCODEX_MAX_LOG_BYTES: "9999999999" }).maxLogBytes, 500 * 1024 * 1024);
  assert.equal(loadConfig({ COMMANDCODEX_MAX_LOG_BYTES: "invalid" }).maxLogBytes, defaults.maxLogBytes);
  const custom = loadConfig({
    COMMANDCODEX_MAX_LOG_BYTES: "8192",
    COMMANDCODEX_WORKERS_FILE: "~/custom/workers.json",
    COMMANDCODEX_WORKERS_JSON: "[]",
  });
  assert.equal(custom.maxLogBytes, 8192);
  assert.equal(custom.workersFile, path.join(os.homedir(), "custom", "workers.json"));
  assert.equal(custom.workersJson, "[]");
});

test("loadGenericWorkerConfigs combines validated file and inline workers", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workersFile = path.join(dir, "workers.json");
  const fileWorker = { name: "file-worker", command: "file-bin", args: ["--base"] };
  const inlineWorker = {
    name: "inline-worker", command: "inline-bin", readOnlyArgs: ["--read-only"],
    resumeArgs: ["resume", "{{session_id}}"], versionArgs: [], takeoverTemplate: "attach {{session_id}}",
  };
  fs.writeFileSync(workersFile, JSON.stringify([fileWorker]));
  assert.deepEqual(loadGenericWorkerConfigs({
    ...loadConfig({}), workersFile, workersJson: JSON.stringify([inlineWorker]),
  }), [fileWorker, inlineWorker]);
});

test("missing worker files are silent and do not prevent inline configuration", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-config-missing-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = { ...loadConfig({}), workersFile: path.join(dir, "missing.json") };
  const stdout = t.mock.method(process.stdout, "write", () => true);
  const stderr = t.mock.method(process.stderr, "write", () => true);
  try {
    assert.deepEqual(loadGenericWorkerConfigs(config), []);
    assert.deepEqual(loadGenericWorkerConfigs({
      ...config, workersJson: '[{"name":"inline","command":"worker"}]',
    }), [{ name: "inline", command: "worker" }]);
  } finally {
    stdout.mock.restore();
    stderr.mock.restore();
  }
  assert.equal(stdout.mock.callCount(), 0);
  assert.equal(stderr.mock.callCount(), 0);
});

test("malformed worker JSON, invalid shapes, and file errors warn only on stderr", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-config-invalid-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = { ...loadConfig({}), workersFile: undefined };
  const stdout = t.mock.method(process.stdout, "write", () => true);
  const stderr = t.mock.method(process.stderr, "write", () => true);
  let attempts = 0;
  try {
    for (const workersJson of ["{broken", "null", "{}", '[{"name":"missing-command"}]',
      '[{"name":"bad-args","command":"bin","args":"--flag"}]']) {
      assert.deepEqual(loadGenericWorkerConfigs({ ...config, workersJson }), []);
      attempts++;
    }
    const workersFile = path.join(dir, "bad.json");
    fs.writeFileSync(workersFile, "[broken");
    assert.deepEqual(loadGenericWorkerConfigs({
      ...config, workersFile, workersJson: '[{"name":"valid","command":"bin"}]',
    }), []);
    attempts++;
    assert.deepEqual(loadGenericWorkerConfigs({ ...config, workersFile: dir }), []);
    attempts++;
  } finally {
    stdout.mock.restore();
    stderr.mock.restore();
  }
  assert.equal(stdout.mock.callCount(), 0);
  assert.equal(stderr.mock.callCount(), attempts);
  assert.ok(stderr.mock.calls.every((call) => String(call.arguments[0]).includes("Failed to load generic workers")));
});

test("configured registries retain Codex and skip duplicate names with stderr warnings", (t) => {
  const config = {
    ...loadConfig({}), workersFile: undefined,
    workersJson: JSON.stringify([
      { name: "codex", command: "should-not-replace-codex" },
      { name: "custom", command: process.execPath, takeoverTemplate: "first {{session_id}}" },
      { name: "custom", command: "duplicate", takeoverTemplate: "second {{session_id}}" },
    ]),
  };
  const stdout = t.mock.method(process.stdout, "write", () => true);
  const stderr = t.mock.method(process.stderr, "write", () => true);
  try {
    const registry = createDriverRegistry(config);
    assert.deepEqual(registry.list(), ["codex", "custom"]);
    assert.ok(registry.get("codex") instanceof CodexExecDriver);
    assert.equal(registry.get("custom").takeoverCommand("sess"), "first sess");
  } finally {
    stdout.mock.restore();
    stderr.mock.restore();
  }
  assert.equal(stdout.mock.callCount(), 0);
  assert.equal(stderr.mock.callCount(), 2);
});
test("workspace-write and shared state-home configuration are explicit", () => {
  const config = loadConfig({ COMMANDCODEX_HOME: "/tmp/cc-home", COMMANDCODEX_PERMISSION_MODE: "workspace-write" });
  assert.equal(config.defaultPermissionMode, "workspace-write");
  assert.equal(config.bindingsFile, "/tmp/cc-home/bindings.json");
  assert.equal(config.runsDir, "/tmp/cc-home/runs");
});
