import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createProgressReporter } from "./progress.js";
import { projectBriefForMcp, type JobManager } from "../jobs/manager.js";

function okResult(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: message }, null, 2),
      },
    ],
  };
}

const reasoningEffortSchema = z.enum(["low", "medium", "high", "xhigh"]).optional()
  .describe("Optional Codex reasoning effort override; omitted to retain model/CLI defaults.");
const contextPacketSchema = z.object({
  goal: z.string().optional(), decisions: z.array(z.string()).optional(), constraints: z.array(z.string()).optional(),
  files: z.array(z.string()).optional(), verify_commands: z.array(z.string()).optional(),
}).optional().describe("Bounded context handoff injected only when creating a fresh worker session.");

const permissionModeSchema = z
  .enum(["inherit", "read-only", "workspace-write", "bypass"])
  .optional()
  .describe(
    "Permission preset: 'inherit' (default, respects ~/.codex/config.toml), 'read-only', 'workspace-write' (explicit writable sandbox, including after read-only resume), or 'bypass'.",
  );

/**
 * Create and configure the commandcodex MCP server with 7 1:1 paired-copilot tools.
 * IMPORTANT: Never log to process.stdout; stdio transport owns stdout exclusively.
 */
export function createMcpServer(jobManager: JobManager): McpServer {
  const server = new McpServer({
    name: "commandcodex",
    version: "1.1.0",
  });

  server.tool(
    "worker_send",
    "Send a message or task to this Antigravity conversation's 1:1 paired Codex CLI session. " +
      "Automatically starts and binds a fresh worker session on the first turn, and automatically resumes that same bound session on every subsequent turn (including after `agy -c` / `agy -r`). " +
      "Waits up to wait_seconds (default from config, normally 45s), then returns running status with await_command.",
    {
      detail: z.enum(["compact", "full"]).optional(),
      network_access: z.boolean().optional().describe("Workspace-write network override: true enables loopback AND general network; false explicitly disables network, overriding CLI config/extra_args; omit to inherit CLI config unless COMMANDCODEX_WORKSPACE_NETWORK enables it. Filesystem writes stay restricted. Read-only rejects true. With network disabled, 127.0.0.1 listeners fail with EPERM."),
      context_packet: contextPacketSchema,
      reasoning_effort: reasoningEffortSchema,
      allowed_paths: z.array(z.string().min(1)).optional().describe("Advisory paths relative to cwd (repo-root-prefixed paths also accepted); unexpected changes are reported without reverting files."),
      message: z
        .string()
        .min(1)
        .describe("Clear instruction, architecture guidance, or review feedback for the paired worker."),
      cwd: z.string().min(1).describe("Target repository or working directory path."),
      conversation_id: z
        .string()
        .optional()
        .describe("Current Antigravity conversation ID (auto-injected by PreToolUse hook; pass explicitly if available)."),
      new_session: z
        .boolean()
        .optional()
        .describe("Set true ONLY to discard the current paired binding and start a brand new worker session."),
      worker: z.string().optional().describe("Worker driver name (default: 'codex')."),
      model: z.string().optional().describe("Optional model override."),
      permission_mode: permissionModeSchema,
      extra_args: z
        .array(z.string())
        .optional()
        .describe("Optional pass-through CLI flags appended to the worker command."),
      wait_seconds: z
        .number()
        .min(0)
        .max(300)
        .optional()
        .describe("Max seconds to wait (default from config, normally 45s; COMMANDCODEX_MAX_WAIT_SECONDS defaults to 55, configurable 5..300)."),
      timeout_seconds: z
        .number()
        .min(0)
        .max(86400)
        .refine((v) => v === 0 || v >= 10, "timeout_seconds must be 0 or between 10 and 86400")
        .optional()
        .describe("Hard execution timeout in seconds (default 3600; 0 disables the wall-clock timeout)."),
      idle_timeout_seconds: z.number().min(0).max(86400)
        .refine((v) => v === 0 || v >= 10, "idle_timeout_seconds must be 0 or between 10 and 86400")
        .optional().describe("Inactivity timeout in seconds (default 0, disabled; set e.g. 600 for automatic hang-kill)."),
      async: z.boolean().optional().describe("Return immediately after launch with running status and await_command (equivalent to wait_seconds=0; recommended for medium/large tasks)."),
    },
    async (args, extra) => {
      const progress = createProgressReporter(extra);
      try {
        const brief = await jobManager.send({
          message: args.message,
          contextPacket: args.context_packet,
          reasoningEffort: args.reasoning_effort,
          allowedPaths: args.allowed_paths,
          onProgress: progress.onProgress,
          cwd: args.cwd,
          conversationId: args.conversation_id,
          newSession: args.new_session,
          worker: args.worker,
          model: args.model,
          permissionMode: args.permission_mode,
          networkAccess: args.network_access,
          extraArgs: args.extra_args,
          waitSeconds: args.wait_seconds,
          async: args.async,
          timeoutSeconds: args.timeout_seconds,
          idleTimeoutSeconds: args.idle_timeout_seconds,
        });
        return okResult(projectBriefForMcp(brief, args.detail ?? "compact"));
      } catch (err) {
        return errResult(err);
      } finally { await progress.close(); }
    },
  );

  server.tool(
    "worker_review",
    "Run a read-only code review (default: skeptical adversarial review). " +
      "By default, reuses this conversation's bound paired session so the worker doesn't waste tokens re-reading the entire codebase; set fresh_session=true for a cold blind review.",
    {
      detail: z.enum(["compact", "full"]).optional(),
      base_ref: z.string().trim().min(1).optional().describe("Git base ref resolved to pinned commits; review includes branch changes and current dirty files."),
      reasoning_effort: reasoningEffortSchema,
      structured: z.boolean().optional().describe("Request and validate a trailing JSON review verdict (default true)."),
      cwd: z.string().min(1).describe("Target repository directory to review."),
      conversation_id: z
        .string()
        .optional()
        .describe("Current Antigravity conversation ID (auto-injected by hook)."),
      fresh_session: z
        .boolean()
        .optional()
        .describe("Set true to run an isolated cold review without reusing or altering the paired session."),
      mode: z
        .enum(["adversarial", "standard"])
        .optional()
        .describe("Review rigor: 'adversarial' (default) or 'standard'."),
      scope_hint: z
        .string()
        .optional()
        .describe("What to inspect, e.g. 'uncommitted changes', 'diff against main', or commit SHA."),
      focus: z
        .string()
        .optional()
        .describe("Optional specific concerns, files, or invariants to focus on."),
      worker: z.string().optional().describe("Worker driver name (default: 'codex')."),
      model: z.string().optional().describe("Optional model override."),
      extra_args: z.array(z.string()).optional().describe("Optional pass-through CLI flags."),
      timeout_seconds: z.number().min(0).max(86400)
        .refine((v) => v === 0 || v >= 10, "timeout_seconds must be 0 or between 10 and 86400")
        .optional().describe("Hard execution timeout in seconds (default 3600; 0 disables the wall-clock timeout)."),
      idle_timeout_seconds: z.number().min(0).max(86400)
        .refine((v) => v === 0 || v >= 10, "idle_timeout_seconds must be 0 or between 10 and 86400")
        .optional().describe("Inactivity timeout in seconds (default 0, disabled; set e.g. 600 for automatic hang-kill)."),
      async: z.boolean().optional().describe("Return immediately after launch with running status and await_command (equivalent to wait_seconds=0; recommended for medium/large tasks)."),
      wait_seconds: z
        .number()
        .min(0)
        .max(300)
        .optional()
        .describe("Max seconds to wait (default from config, normally 45s; capped by COMMANDCODEX_MAX_WAIT_SECONDS)."),
    },
    async (args, extra) => {
      const progress = createProgressReporter(extra);
      try {
        const brief = await jobManager.review({
          cwd: args.cwd,
          baseRef: args.base_ref,
          reasoningEffort: args.reasoning_effort,
          structured: args.structured,
          onProgress: progress.onProgress,
          conversationId: args.conversation_id,
          freshSession: args.fresh_session,
          mode: args.mode,
          scopeHint: args.scope_hint,
          focus: args.focus,
          worker: args.worker,
          model: args.model,
          extraArgs: args.extra_args,
          waitSeconds: args.wait_seconds,
          async: args.async,
          timeoutSeconds: args.timeout_seconds,
          idleTimeoutSeconds: args.idle_timeout_seconds,
        });
        return okResult(projectBriefForMcp(brief, args.detail ?? "compact"));
      } catch (err) {
        return errResult(err);
      } finally { await progress.close(); }
    },
  );

  server.tool(
    "worker_session",
    "Inspect, reset, or manually bind the 1:1 Antigravity conversation <-> worker session mapping.",
    {
      verbose: z.boolean().optional().describe("Return full briefs for history instead of compact rows (default false)."),
      action: z
        .enum(["get", "reset", "bind", "list", "history"])
        .describe("'get' current binding, 'reset' to unbind and start fresh next turn, 'bind' an existing session_id, 'list' all bindings, or 'history' for paginated conversation turns (including reviews and prior sessions)."),
      conversation_id: z
        .string()
        .optional()
        .describe("Current Antigravity conversation ID (auto-injected by hook)."),
      session_id: z
        .string()
        .optional()
        .describe("Existing worker session_id to bind (required when action='bind')."),
      cwd: z
        .string()
        .optional()
        .describe("Workspace directory path (required when action='bind', optional fallback for 'get'/'reset')."),
      worker: z.string().optional().describe("Worker driver name (default: 'codex')."),
      limit: z.number().int().min(1).max(200).optional().describe("History page size (default 20)."),
      offset: z.number().int().min(0).optional().describe("History offset, newest first (default 0)."),
    },
    async (args) => {
      try {
        const res = jobManager.session({
          action: args.action,
          verbose: args.verbose,
          limit: args.limit,
          offset: args.offset,
          conversationId: args.conversation_id,
          sessionId: args.session_id,
          cwd: args.cwd,
          worker: args.worker,
        });
        return okResult(res);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "worker_wait",
    "Wait for the paired Codex turn (default from config, normally 45s), or use await_command for background completion wakeup.",
    {
      detail: z.enum(["compact", "full"]).optional(),
      job_id: z
        .string()
        .optional()
        .describe("The job_id returned by an earlier deferred call; omit to infer from conversation_id."),
      conversation_id: z
        .string()
        .optional()
        .describe("Current Antigravity conversation ID (auto-injected by hook)."),
      wait_seconds: z
        .number()
        .min(1)
        .max(300)
        .optional()
        .describe("Max seconds to wait (default from config, normally 45s; capped by COMMANDCODEX_MAX_WAIT_SECONDS)."),
    },
    async (args, extra) => {
      const progress = createProgressReporter(extra);
      try {
        const brief = await jobManager.wait(
          args.job_id,
          args.wait_seconds,
          args.conversation_id,
          progress.onProgress,
        );
        return okResult(projectBriefForMcp(brief, args.detail ?? "compact"));
      } catch (err) {
        return errResult(err);
      } finally { await progress.close(); }
    },
  );

  server.tool(
    "worker_status",
    "Check non-blocking status of a job_id, or view the current conversation's bound session + recent jobs.",
    {
      detail: z.enum(["compact", "full"]).optional(),
      job_id: z.string().optional().describe("Specific job_id to inspect; omit to list recent jobs and binding."),
      conversation_id: z
        .string()
        .optional()
        .describe("Current Antigravity conversation ID (auto-injected by hook)."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Number of recent jobs to return when job_id is omitted (default 10)."),
    },
    async (args) => {
      try {
        const res = jobManager.status(
          args.job_id,
          args.limit ?? 10,
          args.conversation_id,
        );
        return okResult("jobs" in res
          ? { ...res, jobs: res.jobs.map((brief) => projectBriefForMcp(brief, args.detail ?? "compact")) }
          : projectBriefForMcp(res, args.detail ?? "compact"));
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "worker_cancel",
    "Terminate a running background worker turn process group and mark the job cancelled.",
    {
      detail: z.enum(["compact", "full"]).optional(),
      job_id: z
        .string()
        .optional()
        .describe("The job_id to cancel; omit to cancel the active turn for conversation_id."),
      conversation_id: z
        .string()
        .optional()
        .describe("Current Antigravity conversation ID (auto-injected by hook)."),
    },
    async (args) => {
      try {
        const brief = await jobManager.cancel(args.job_id, args.conversation_id);
        return okResult(projectBriefForMcp(brief, args.detail ?? "compact"));
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "worker_inspect",
    "Inspect persisted raw artifacts or full git diff for a job without polluting normal briefs.",
    {
      job_id: z.string().min(1).describe("Target job_id."),
      section: z
        .enum(["summary", "last_message", "events", "stderr", "prompt", "diff", "reasoning", "turn_diff", "failed_commands"])
        .describe("Which artifact or diff to read."),
      tail_lines: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe("Optional trailing lines to read (useful for events/stderr)."),
      max_chars: z
        .number()
        .int()
        .min(500)
        .max(50000)
        .optional()
        .describe("Maximum characters to return (default 12000; 20000 for diff)."),
    },
    async (args) => {
      try {
        const data = await jobManager.inspect(args.job_id, args.section, {
          tailLines: args.tail_lines,
          maxChars: args.max_chars,
        });
        return okResult(data);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  return server;
}

/**
 * Start the MCP stdio transport and wire graceful shutdown on signals.
 */
export async function runMcpStdioServer(jobManager: JobManager): Promise<void> {
  const server = createMcpServer(jobManager);
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await jobManager.shutdown();
    await server.close().catch(() => {});
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.stdin.once("end", () => void shutdown());
  process.stdin.once("close", () => void shutdown());

  await server.connect(transport);
}
