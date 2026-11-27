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
