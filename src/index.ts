#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { runDoctor, runList, runWatch } from "./cli/watch.js";
import { CodexExecDriver } from "./drivers/codex.js";
import { DriverRegistry } from "./drivers/driver.js";
import { JobManager } from "./jobs/manager.js";
import { runMcpStdioServer } from "./mcp/server.js";
import { RunStore } from "./store/run-store.js";

function printHelp(): void {
  console.error(`commandcodex — Antigravity supervisor MCP & live spectator CLI

Usage:
  commandcodex [mcp]             Start the MCP stdio server (default)
  commandcodex watch [job_id]    Stream live events for the latest or given job
  commandcodex list [limit]      List recent worker jobs
  commandcodex doctor            Inspect Node, Codex CLI, agy CLI, and RunStore health
  commandcodex --help            Show this help message
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "mcp";

  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    printHelp();
    return;
  }

  const config = loadConfig();
  const registry = new DriverRegistry();
  registry.register(new CodexExecDriver(config.codexBin));

  if (cmd === "mcp") {
    const store = new RunStore(config.runsDir);
    const jobManager = new JobManager(config, store, registry);
    await runMcpStdioServer(jobManager);
    return;
  }

  if (cmd === "watch") {
    const code = await runWatch(config, args[1]);
    process.exitCode = code;
    return;
  }

  if (cmd === "list") {
    const limit = args[1] ? Number.parseInt(args[1], 10) : 20;
    const code = runList(
      config,
      Number.isFinite(limit) && limit > 0 ? limit : 20,
    );
    process.exitCode = code;
    return;
  }

  if (cmd === "doctor") {
    const code = await runDoctor(config, registry);
    process.exitCode = code;
    return;
  }

  console.error(`Unknown subcommand: ${cmd}`);
  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
