import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function createMockCodex(dir: string): string {
  const scriptPath = path.join(dir, "mock-codex.mjs");
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => {
  const isResume = args.includes("resume");
  const sessionId = isResume ? args[args.length - 2] : "sess-e2e-1";
  console.log(JSON.stringify({ type: "thread.started", thread_id: sessionId }));
  console.log(JSON.stringify({
    type: "item.completed",
    item: { id: "a1", type: "agent_message", text: (isResume ? "FOLLOWUP:" : "EXEC:") + input.trim() }
  }));
  console.log(JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 5, output_tokens: 3 }
  }));
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

test("MCP Stdio server exposes 7 worker tools and executes delegate/followup/status/inspect end-to-end", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-mcp-e2e-"));
  const mockBin = createMockCodex(tmpDir);
  const runsDir = path.join(tmpDir, "runs");
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const serverEntry = path.resolve(process.cwd(), "dist", "index.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry, "mcp"],
    env: {
      ...process.env,
      COMMANDCODEX_CODEX_BIN: mockBin,
      COMMANDCODEX_RUNS_DIR: runsDir,
      COMMANDCODEX_WORKERS_FILE: path.join(tmpDir, "missing-workers.json"),
      COMMANDCODEX_WORKERS_JSON: "",
    },
    stderr: "pipe",
  });

  const client = new Client({ name: "commandcodex-test-client", version: "0.1.0" });

  try {
    await client.connect(transport);

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "worker_cancel",
      "worker_delegate",
      "worker_followup",
      "worker_inspect",
      "worker_review",
      "worker_status",
      "worker_wait",
    ]);

    const delegateRes = await client.callTool({
      name: "worker_delegate",
      arguments: {
        task: "hello from mcp",
        cwd: repoDir,
        wait_seconds: 10,
      },
    });
    const delegateText = (delegateRes.content as Array<{ text: string }>)[0].text;
    const delegateJson = JSON.parse(delegateText);
    assert.equal(delegateJson.status, "completed");
    assert.equal(delegateJson.session_id, "sess-e2e-1");
    assert.equal(delegateJson.last_message, "EXEC:hello from mcp");

    const followupRes = await client.callTool({
      name: "worker_followup",
      arguments: {
        job_id: delegateJson.job_id,
        feedback: "tighten edge cases",
      },
    });
    const followupText = (followupRes.content as Array<{ text: string }>)[0].text;
    const followupJson = JSON.parse(followupText);
    assert.equal(followupJson.status, "completed");
    assert.equal(followupJson.rework_round, 1);
    assert.equal(followupJson.last_message, "FOLLOWUP:tighten edge cases");

    const statusRes = await client.callTool({
      name: "worker_status",
      arguments: { limit: 5 },
    });
    const statusJson = JSON.parse(
      (statusRes.content as Array<{ text: string }>)[0].text,
    );
    assert.equal(statusJson.jobs.length, 2);

    const inspectRes = await client.callTool({
      name: "worker_inspect",
      arguments: {
        job_id: delegateJson.job_id,
        section: "last_message",
      },
    });
    const inspectJson = JSON.parse(
      (inspectRes.content as Array<{ text: string }>)[0].text,
    );
    assert.equal(inspectJson.content, "EXEC:hello from mcp");
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP loads configured workers, keeps warnings on stderr, and reports capped logs end-to-end", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-mcp-generic-"));
  const scriptPath = path.join(tmpDir, "generic.mjs");
  fs.writeFileSync(scriptPath, `
const args = process.argv.slice(2);
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { prompt += chunk; });
process.stdin.on("end", () => {
  const resumeIndex = args.indexOf("--resume");
  const session = resumeIndex < 0 ? "generic-session" : args[resumeIndex + 1];
  console.log(JSON.stringify({ type: "thread.started", thread_id: session }));
  console.log(JSON.stringify({ type: "item.completed", item: {
    type: "agent_message", text: JSON.stringify({ prompt, args })
  } }));
  process.stderr.write("x".repeat(8192));
});`);
  const workersFile = path.join(tmpDir, "workers.json");
  fs.writeFileSync(workersFile, JSON.stringify([{
    name: "generic", command: process.execPath, args: [scriptPath, "--base"],
    readOnlyArgs: ["--read-only"], resumeArgs: ["--resume", "{{session_id}}"],
    takeoverTemplate: "generic attach {{session_id}}",
  }]));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve(process.cwd(), "dist", "index.js"), "mcp"],
    env: {
      ...process.env,
      COMMANDCODEX_CODEX_BIN: createMockCodex(tmpDir),
      COMMANDCODEX_RUNS_DIR: path.join(tmpDir, "runs"),
      COMMANDCODEX_DEFAULT_WORKER: "generic",
      COMMANDCODEX_MAX_LOG_BYTES: "4096",
      COMMANDCODEX_WORKERS_FILE: workersFile,
      COMMANDCODEX_WORKERS_JSON: JSON.stringify([
        { name: "codex", command: "must-not-replace-codex" },
        { name: "bare", command: process.execPath, args: [scriptPath] },
      ]),
      COMMANDCODEX_EXTRA_ARGS: "[]",
    },
    stderr: "pipe",
  });
  let diagnostics = "";
  transport.stderr?.on("data", (chunk: Buffer) => { diagnostics += chunk.toString(); });
  const client = new Client({ name: "commandcodex-generic-test", version: "0.1.0" });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const body = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    return { result, body };
  };
  try {
    await client.connect(transport);
    const { body: delegated } = await call("worker_delegate", {
      task: "hello generic", cwd: tmpDir, wait_seconds: 5, model: "no-invented-flags",
      extra_args: ["--literal", "$(never-run)"],
    });
    assert.equal(delegated.status, "completed");
    assert.equal(delegated.worker, "generic");
    assert.equal(delegated.logs_truncated, true);
    assert.equal(delegated.takeover_command, "generic attach generic-session");
    assert.deepEqual(JSON.parse(delegated.last_message), {
      prompt: "hello generic", args: ["--base", "--literal", "$(never-run)"],
    });
    const { body: resumed } = await call("worker_followup", {
      job_id: delegated.job_id, feedback: "follow up", wait_seconds: 5,
    });
    assert.equal(resumed.status, "completed");
    assert.deepEqual(JSON.parse(resumed.last_message).args, ["--base", "--resume", "generic-session"]);
    const { body: review } = await call("worker_review", { cwd: tmpDir, wait_seconds: 5 });
    assert.equal(review.status, "completed");
    assert.deepEqual(JSON.parse(review.last_message).args, ["--base", "--read-only"]);

    const unsupportedReview = await call("worker_review", { cwd: tmpDir, worker: "bare" });
    assert.equal(unsupportedReview.result.isError, true);
    assert.equal(unsupportedReview.body.error, 'Worker "bare" does not support read-only mode');
    const unsupportedResume = await call("worker_followup", {
      cwd: tmpDir, worker: "bare", session_id: "session", feedback: "retry",
    });
    assert.equal(unsupportedResume.result.isError, true);
    assert.equal(unsupportedResume.body.error, 'Worker "bare" does not support session resume');

    const { body: inspected } = await call("worker_inspect", { job_id: delegated.job_id, section: "stderr" });
    assert.match(inspected.content, /log truncated at 4096 bytes/);
    const { body: codex } = await call("worker_delegate", {
      task: "built-in still works", cwd: tmpDir, worker: "codex", wait_seconds: 5,
    });
    assert.equal(codex.status, "completed");
    assert.equal(codex.worker, "codex");
    assert.match(diagnostics, /Skipping duplicate worker "codex"/);
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
