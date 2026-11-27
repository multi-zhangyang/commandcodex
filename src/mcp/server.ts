import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { JobManager } from "../jobs/manager.js";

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

const permissionModeSchema = z
  .enum(["inherit", "read-only", "bypass"])
  .optional()
  .describe(
    "Permission preset: 'inherit' (default, respects ~/.codex/config.toml), 'read-only', or 'bypass'.",
  );

/**
 * Create and configure the commandcodex MCP server with 7 generic supervisor tools.
 * IMPORTANT: Never log to process.stdout; stdio transport owns stdout exclusively.
 */
export function createMcpServer(jobManager: JobManager): McpServer {
  const server = new McpServer({
    name: "commandcodex",
    version: "0.1.0",
  });

  server.tool(
    "worker_delegate",
    "Delegate a bounded coding, refactoring, or debugging task to a CLI worker (default: codex). " +
      "Runs synchronously up to wait_seconds (default 35s) and seamlessly defers to a background job if still running.",
    {
      task: z.string().min(1).describe("Clear, self-contained work order for the worker."),
      cwd: z.string().min(1).describe("Target repository or working directory path."),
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
        .max(55)
        .optional()
        .describe("Max seconds to wait before returning a running job_id (default 35, max 55)."),
      timeout_seconds: z
        .number()
        .min(10)
        .max(7200)
        .optional()
        .describe("Hard execution timeout in seconds (default 900)."),
      max_rework_rounds: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe("Circuit-breaker limit for subsequent followup rework rounds (default 3)."),
      allow_concurrent: z
        .boolean()
        .optional()
        .describe("Override the per-cwd write lock if another write job is already active."),
    },
    async (args) => {
      try {
        const brief = await jobManager.delegate({
          task: args.task,
          cwd: args.cwd,
          worker: args.worker,
          model: args.model,
          permissionMode: args.permission_mode,
          extraArgs: args.extra_args,
          waitSeconds: args.wait_seconds,
          timeoutSeconds: args.timeout_seconds,
          maxReworkRounds: args.max_rework_rounds,
          allowConcurrent: args.allow_concurrent,
        });
        return okResult(brief);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "worker_followup",
    "Resume an existing worker session (by job_id or session_id) to request rework, fixes, or follow-up changes. " +
      "Enforces the rework circuit breaker unless force=true.",
    {
      feedback: z
        .string()
        .min(1)
        .describe("Concrete critique, failing test output, or next instruction for the worker."),
      job_id: z.string().optional().describe("Previous job_id to resume from."),
      session_id: z.string().optional().describe("Worker session_id to resume directly."),
      cwd: z.string().optional().describe("Working directory override (defaults to parent job cwd)."),
      worker: z.string().optional().describe("Worker driver name override."),
      model: z.string().optional().describe("Optional model override."),
      permission_mode: permissionModeSchema,
      extra_args: z.array(z.string()).optional().describe("Optional pass-through CLI flags."),
      wait_seconds: z
        .number()
        .min(0)
        .max(55)
        .optional()
        .describe("Max seconds to wait before returning running status (default 35, max 55)."),
      force: z
        .boolean()
        .optional()
        .describe("Bypass the rework circuit breaker when explicitly approved."),
      allow_concurrent: z
        .boolean()
        .optional()
        .describe("Override the per-cwd write lock."),
    },
    async (args) => {
      try {
        const brief = await jobManager.followup({
          feedback: args.feedback,
          jobId: args.job_id,
          sessionId: args.session_id,
          cwd: args.cwd,
          worker: args.worker,
          model: args.model,
          permissionMode: args.permission_mode,
          extraArgs: args.extra_args,
          waitSeconds: args.wait_seconds,
          force: args.force,
          allowConcurrent: args.allow_concurrent,
        });
        return okResult(brief);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "worker_review",
    "Run a read-only code review (default: skeptical adversarial review) on a directory using a worker CLI.",
    {
      cwd: z.string().min(1).describe("Target repository directory to review."),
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
      wait_seconds: z
        .number()
        .min(0)
        .max(55)
        .optional()
        .describe("Max seconds to wait before deferring (default 35, max 55)."),
    },
    async (args) => {
      try {
        const brief = await jobManager.review({
          cwd: args.cwd,
          mode: args.mode,
          scopeHint: args.scope_hint,
          focus: args.focus,
          worker: args.worker,
          model: args.model,
          extraArgs: args.extra_args,
          waitSeconds: args.wait_seconds,
        });
        return okResult(brief);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "worker_wait",
    "Wait for a running background job to finish (up to wait_seconds, default 45s).",
    {
      job_id: z.string().min(1).describe("The job_id returned by an earlier deferred call."),
      wait_seconds: z
        .number()
        .min(1)
        .max(55)
        .optional()
        .describe("Max seconds to wait (default 45, max 55)."),
    },
    async (args) => {
      try {
        const brief = await jobManager.wait(args.job_id, args.wait_seconds);
        return okResult(brief);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "worker_status",
    "Check non-blocking status of one job_id or list recent jobs.",
    {
      job_id: z.string().optional().describe("Specific job_id to inspect; omit to list recent jobs."),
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
        const res = jobManager.status(args.job_id, args.limit ?? 10);
        return okResult(res);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "worker_cancel",
    "Terminate a running background worker process group and mark the job cancelled.",
    {
      job_id: z.string().min(1).describe("The job_id to cancel."),
    },
    async (args) => {
      try {
        const brief = await jobManager.cancel(args.job_id);
        return okResult(brief);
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
        .enum(["summary", "last_message", "events", "stderr", "prompt", "diff"])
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

  await server.connect(transport);
}
