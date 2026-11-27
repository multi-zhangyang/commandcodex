import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

function hook(name: string, input: unknown, env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [path.resolve("plugin/hooks", name)], {
    input: typeof input === "string" ? input : JSON.stringify(input), encoding: "utf8", timeout: 3000,
    env: { ...process.env, COMMANDCODEX_BINDINGS_FILE: "", COMMANDCODEX_HOME: "", COMMANDCODEX_RUNS_DIR: "", ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

test("PreToolUse preserves string arguments, scopes exact server names, and preserves direct arguments", () => {
  const input = (server: string, args: unknown) => ({ conversationId: "pair", toolCall: { name: "call_mcp_tool",
    args: { ServerName: server, ToolName: "worker_send", Arguments: args } } });
  const args = { message: "keep this", cwd: "/repo", conversation_id: "incorrect" };
  for (const server of ["commandcodex", "commandcodex_commandcodex"]) {
    assert.deepEqual(hook("inject-conversation.mjs", input(server, JSON.stringify(args))), {
      decision: "allow", overwrite: { Arguments: { ...args, conversation_id: "pair" } },
    });
  }
  for (const server of ["evil-commandcodex", "commandcodex_other", "other_commandcodex", "COMMANDCODEX"]) {
    assert.deepEqual(hook("inject-conversation.mjs", input(server, args)), { decision: "allow" });
  }
  for (const malformed of ["{broken", "[]", "null", "42"]) {
    assert.deepEqual(hook("inject-conversation.mjs", input("commandcodex", malformed)), { decision: "allow" });
  }
  assert.deepEqual(hook("inject-conversation.mjs", { conversationId: "pair", toolCall: { name: "worker_send", args } }),
    { decision: "allow", overwrite: { ...args, conversation_id: "pair" } });
});

test("SessionStart restores the pairing through the exact injectSteps contract without modifying state", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-session-hook-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "bindings.json");
  const binding = { conversation_id: "pair", worker: "codex", session_id: "session-42", cwd: "/repo with spaces",
    last_job_id: "send-job", latest_job_id: "review-job", turn_count: 3 };
  fs.writeFileSync(file, JSON.stringify({ pair: binding }));
  fs.mkdirSync(path.join(dir, "runs", "review-job"), { recursive: true });
  fs.writeFileSync(path.join(dir, "runs", "review-job", "meta.json"), JSON.stringify({ conversation_id: "pair", kind: "review", status: "completed" }));
  const before = fs.statSync(file).mtimeMs;
  const result = hook("session-start.mjs", { conversationId: "pair" }, { COMMANDCODEX_HOME: dir });
  assert.equal(result.injectSteps.length, 1);
  const { systemMessage } = result.injectSteps[0];
  assert.equal(systemMessage.metadata.user_markdown, systemMessage.systemMessage);
  for (const expected of ["pair", "session-42", "/repo with spaces", "review-job", "review, completed", "Send turns: 3"]) {
    assert.ok(systemMessage.systemMessage.includes(expected));
  }
  assert.equal(fs.statSync(file).mtimeMs, before);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { pair: binding });
  assert.deepEqual(hook("session-start.mjs", { conversationId: "missing" }, { COMMANDCODEX_HOME: dir }), {});
  fs.renameSync(file, path.join(dir, "custom-bindings.json"));
  assert.ok(hook("session-start.mjs", { conversationId: "pair" }, {
    COMMANDCODEX_HOME: path.join(dir, "unused"), COMMANDCODEX_BINDINGS_FILE: path.join(dir, "custom-bindings.json"),
    COMMANDCODEX_RUNS_DIR: path.join(dir, "runs"),
  }).injectSteps);
  fs.writeFileSync(file, "{broken");
  for (const input of ["{malformed", {}, { conversationId: "pair" }]) {
    assert.deepEqual(hook("session-start.mjs", input, { COMMANDCODEX_HOME: dir }), {});
  }
  const manifest = JSON.parse(fs.readFileSync(path.resolve("plugin/hooks.json"), "utf8"))["commandcodex-conversation-bind"];
  assert.ok(manifest.PreToolUse.length);
  assert.deepEqual(manifest.SessionStart, [{ type: "command", command: "node ./hooks/session-start.mjs", timeout: 5 }]);
});
