#!/usr/bin/env node
import fs from "node:fs";

const TARGET_TOOLS = new Set([
  "worker_send",
  "worker_review",
  "worker_session",
  "worker_wait",
  "worker_status",
  "worker_cancel",
]);

function allow(overwrite) {
  const payload = overwrite
    ? { decision: "allow", overwrite }
    : { decision: "allow" };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function main() {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    allow();
    return;
  }

  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    allow();
    return;
  }

  const conversationId =
    typeof input?.conversationId === "string"
      ? input.conversationId.trim()
      : "";
  if (!conversationId) {
    allow();
    return;
  }

  const toolCall = input?.toolCall;
  const toolName = typeof toolCall?.name === "string" ? toolCall.name : "";
  const args =
    toolCall?.args && typeof toolCall.args === "object" ? toolCall.args : null;

  if (!args) {
    allow();
    return;
  }

  if (toolName === "call_mcp_tool") {
    const serverName =
      typeof args.ServerName === "string" ? args.ServerName : "";
    const mcpToolName = typeof args.ToolName === "string" ? args.ToolName : "";
    if (!serverName.includes("commandcodex") || !TARGET_TOOLS.has(mcpToolName)) {
      allow();
      return;
    }

    const innerArgs =
      args.Arguments && typeof args.Arguments === "object" && !Array.isArray(args.Arguments)
        ? args.Arguments
        : {};
    if (innerArgs.conversation_id === conversationId) {
      allow();
      return;
    }

    allow({
      Arguments: {
        ...innerArgs,
        conversation_id: conversationId,
      },
    });
    return;
  }

  if (TARGET_TOOLS.has(toolName)) {
    if (args.conversation_id === conversationId) {
      allow();
      return;
    }
    allow({ conversation_id: conversationId });
    return;
  }

  allow();
}

main();
