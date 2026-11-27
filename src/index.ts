#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { runDoctor, runList, runSessions, runWatch } from "./cli/watch.js";
import { createDriverRegistry } from "./drivers/registry.js";
import { JobManager } from "./jobs/manager.js";
import { runMcpStdioServer } from "./mcp/server.js";
import { BindingStore } from "./store/binding-store.js";
import { RunStore } from "./store/run-store.js";

function printHelp(): void {
  console.error(`commandcodex — Antigravity 1:1 paired CLI supervisor & live spectator

Usage:
  commandcodex [mcp]             Start the MCP stdio server (default)
  commandcodex watch [job_id]    Stream live events for the latest or given job
  commandcodex list [limit]      List recent worker turns
  commandcodex sessions          List 1:1 Antigravity conversation <-> worker session bindings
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
  const registry = createDriverRegistry(config);

  if (cmd === "mcp") {
    const store = new RunStore(config.runsDir, config.maxLogBytes);
    const bindingStore = new BindingStore(config.bindingsFile);
    const jobManager = new JobManager(config, store, bindingStore, registry);
    await runMcpStdioServer(jobManager);
    return;
  }

  if (cmd === "watch") {
    const code = await runWatch(config, args[1], registry);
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

  if (cmd === "sessions") {
    const code = runSessions(config);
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
