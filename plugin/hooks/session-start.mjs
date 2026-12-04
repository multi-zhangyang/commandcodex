#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const expand = (value) => value === "~" ? os.homedir()
  : value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;

const quote = (value) => /^[A-Za-z0-9_./:-]+$/.test(value)
  ? value
  : `'${value.replaceAll("'", "'\\''")}'`;

function defaultWaitDir() {
  return path.join(
    process.platform === "win32" ? os.tmpdir() : "/tmp",
    `commandcodex-${process.getuid?.() ?? "user"}`,
  );
}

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
    const extraLines = [];
    if (typeof jobId === "string" && jobId && path.basename(jobId) === jobId && jobId !== "." && jobId !== "..") {
      try {
        const runs = expand(process.env.COMMANDCODEX_RUNS_DIR?.trim() || path.join(stateDir, "runs"));
        const jobDir = path.join(runs, jobId);
        const meta = JSON.parse(fs.readFileSync(path.join(jobDir, "meta.json"), "utf8"));
        if (meta.conversation_id === conversationId) {
          lastJob = ` (${meta.kind}, ${meta.status})`;
          if (meta.status === "running") {
            const waitDir = expand(process.env.COMMANDCODEX_WAIT_DIR?.trim() || defaultWaitDir());
            const waitScript = path.join(waitDir, "wait.mjs");
            const waitRecord = path.join(waitDir, "jobs", `${jobId}.json`);
            const act = typeof meta.current_activity === "string" && meta.current_activity.trim()
              ? ` (${meta.current_activity.replace(/\s+/g, " ").trim().slice(0, 120)})`
              : "";
            extraLines.push(`Active job phase: ${meta.phase || "running"}${act}`);
            extraLines.push(fs.existsSync(waitScript) && fs.existsSync(waitRecord)
              ? `Resume waiting with await_command: node ${quote(waitScript)} ${quote(jobId)}`
              : `Resume waiting with: worker_wait(job_id=${JSON.stringify(jobId)})`);
          } else {
            const lastReply = path.join(jobDir, "last-message.md");
            if (fs.existsSync(lastReply)) {
              extraLines.push(`Last reply file: ${lastReply}`);
            }
          }
        }
      } catch { /* A binding remains useful when run artifacts were removed. */ }
    }
    const message = [
      "Restored commandcodex 1:1 pairing.",
      `Conversation: ${conversationId}`,
      `Worker: ${binding.worker || "codex"}; session: ${binding.session_id}`,
      `Workspace: ${binding.cwd}`,
      `Send turns: ${binding.turn_count ?? 0}; last job: ${jobId || "none"}${lastJob}`,
      ...extraLines,
      "Continue through worker_send using this conversation ID. Check worker_status before starting another turn.",
    ].join("\n");
    return { injectSteps: [{ systemMessage: { systemMessage: message, metadata: { user_markdown: message } } }] };
  } catch { return {}; }
}

process.stdout.write(`${JSON.stringify(restoreNotice())}\n`);
