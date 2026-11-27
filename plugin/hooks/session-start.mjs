#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const expand = (value) => value === "~" ? os.homedir()
  : value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;

function restoreNotice() {
  try {
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    const conversationId = typeof input?.conversationId === "string" ? input.conversationId.trim() : "";
    if (!conversationId) return {};
    const stateDir = expand(process.env.COMMANDCODEX_HOME?.trim() || "~/.commandcodex");
    const file = expand(process.env.COMMANDCODEX_BINDINGS_FILE?.trim() || path.join(stateDir, "bindings.json"));
    const bindings = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!bindings || typeof bindings !== "object" || !Object.hasOwn(bindings, conversationId)) return {};
    const binding = bindings[conversationId];
    if (!binding || typeof binding.session_id !== "string" || !binding.session_id || typeof binding.cwd !== "string") return {};
    const jobId = binding.latest_job_id || binding.last_job_id;
    let lastJob = "";
    if (typeof jobId === "string" && jobId && path.basename(jobId) === jobId && jobId !== "." && jobId !== "..") {
      try {
        const runs = expand(process.env.COMMANDCODEX_RUNS_DIR?.trim() || path.join(stateDir, "runs"));
        const meta = JSON.parse(fs.readFileSync(path.join(runs, jobId, "meta.json"), "utf8"));
        if (meta.conversation_id === conversationId) lastJob = ` (${meta.kind}, ${meta.status})`;
      } catch { /* A binding remains useful when run artifacts were removed. */ }
    }
    const message = [
      "Restored commandcodex 1:1 pairing.",
      `Conversation: ${conversationId}`,
      `Worker: ${binding.worker || "codex"}; session: ${binding.session_id}`,
      `Workspace: ${binding.cwd}`,
      `Send turns: ${binding.turn_count ?? 0}; last job: ${jobId || "none"}${lastJob}`,
      "Continue through worker_send using this conversation ID. Check worker_status before starting another turn.",
    ].join("\n");
    return { injectSteps: [{ systemMessage: { systemMessage: message, metadata: { user_markdown: message } } }] };
  } catch { return {}; }
}

process.stdout.write(`${JSON.stringify(restoreNotice())}\n`);
