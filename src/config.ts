import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { GenericWorkerConfig } from "./drivers/generic.js";
import type { AppConfig, PermissionMode } from "./types.js";

const VALID_PERMISSION_MODES = new Set<PermissionMode>([
  "inherit",
  "read-only",
  "workspace-write",
  "bypass",
]);

export function defaultWaitDir(): string {
  return path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "commandcodex-" + (process.getuid?.() ?? "user"));
}

export const DEFAULT_MAX_BRIEF_CHARS = 4800;

export const DEFAULT_EXECUTOR_CHARTER =
  "[Executor charter: You are the backend/implementation engineer paired 1:1 with the lead architect (Antigravity). " +
  "Execute the requested scope directly, minimally, and literally — finish ALL requested edits and verification commands end-to-end in this turn. " +
  "Never stop halfway with status updates, TODO placeholders, or 'should I continue?' check-ins unless blocked by a real external error. " +
  "Trust and strictly follow the architect's specified paths and plan, interfaces, shared design tokens/components, and UI specs; do not improvise layout/design or re-read unrelated docs. " +
  "Stay strictly within allowed_paths, including gitignored files. " +
  "Stop once requested edits and specified verification commands pass. " +
  "Do NOT add defensive over-engineering, unrequested hashing/audit/evidence frameworks, speculative abstractions, redundant try/catch, paper-trail/explanatory comments (especially in frontend JSX/TSX/CSS/HTML), or lecturing pushback. " +
  "Prefer native git/OS primitives and simple direct code. " +
  "Use native apply_patch for source edits; do not use bash python3/perl string-replace scripts for manual edits (bulk generation/formatting only). " +
  "Avoid repeatedly sed -n re-reading the same file slices. Probe local runtime/venv imports before hardcoding dependency defaults. " +
  "No hedging or shallow 'undetermined': do not hide behind evasive disclaimers ('insufficient to prove', 'cannot guarantee', 'undetermined'). When tests fail, target metrics miss, or anomalous outputs appear, inspect core source and intermediate data, form at least one falsifiable root-cause hypothesis backed by quantitative evidence, and either verify a fix within allowed_paths or report the exact fix needed. " +
  "Sanity-check fitted parameters and scoring rules: after changing thresholds, weights, or gating logic, check for degenerate boundaries (mutually shadowing thresholds, simplex/normalization violations, empty-set division by zero, metric false positives) against at least one real or boundary case. " +
  "Direct local binaries only: invoke local binaries directly (e.g. ./node_modules/.bin/*, local venv python) when package-manager checks fail; never copy node_modules or large directories into /tmp — report the exact blocker instead. " +
  "Lead with the point and keep your final reply terse: clear verdict first, changed files, exact verification output, and concrete blockers only.]";

export function parseExecutorCharter(raw: string | undefined): string | undefined {
  if (raw === undefined) return DEFAULT_EXECUTOR_CHARTER;
  const trimmed = raw.trim();
  if (!trimmed || /^(off|false|none|0)$/i.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Expand a leading `~/` against the current home directory.
 */
export function expandHome(p: string, homeDir = os.homedir()): string {
  if (p === "~") return homeDir;
  if (p.startsWith("~/")) return path.join(homeDir, p.slice(2));
  return p;
}

const CODEX_CONFIG_KEYS = new Set(["sandbox_mode", "approval_policy", "model", "model_reasoning_effort"]);
const TOML_STRINGS_AND_COMMENTS = /"""(?:\\[\s\S]|[^"\\]|"(?!""))*"{3,5}|'''[\s\S]*?'{3,5}|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*/g;

export function inspectCodexConfig(env: NodeJS.ProcessEnv = process.env): {
  path: string;
  exists: boolean;
  values: Record<string, string> | null;
} {
  const codexHome = expandHome(env.CODEX_HOME?.trim() || "~/.codex");
  const configPath = path.join(codexHome, "config.toml");
  if (!fs.existsSync(configPath)) return { path: configPath, exists: false, values: null };

  const values: Record<string, string> = {};
  try {
    const raw = fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, "")
      .replace(TOML_STRINGS_AND_COMMENTS, (token) => {
        if (!token.startsWith('"""') && !token.startsWith("'''")) return token;
        const value = token.slice(3, -3).replace(/^\r?\n/, "");
        return /[\r\n]/.test(value) ? '""' : token[0] + value + token[0];
      });
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("[")) break;
      const match = /^([A-Za-z0-9_]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(trimmed);
      if (match && CODEX_CONFIG_KEYS.has(match[1])) values[match[1]] = match[2] ?? match[3] ?? "";
    }
  } catch { /* The user config may be unreadable. */ }
  return { path: configPath, exists: true, values };
}

export { inspectCodexConfig as readCodexConfigDefaults };

/**
 * Split a shell-like argument string respecting single and double quotes.
 */
export function parseExtraArgs(raw?: string): string[] {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item));
      }
    } catch {
      // Fall through to shell-style splitting if JSON parse fails.
    }
  }

  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escape = false;

  for (const ch of trimmed) {
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    args.push(current);
  }
  return args;
}

function parseIntBounded(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function parseTimeoutSeconds(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) return fallback;
  return value === 0 ? 0 : Math.min(86400, Math.max(10, value));
}

function parsePermissionMode(raw: string | undefined): PermissionMode {
  if (raw && VALID_PERMISSION_MODES.has(raw as PermissionMode)) {
    return raw as PermissionMode;
  }
  return "inherit";
}

/**
 * Augment PATH with common user-local binary directories missing in non-login shells.
 */
export function buildAugmentedEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
): NodeJS.ProcessEnv {
  const existingPath = baseEnv.PATH ?? "";
  const parts = existingPath.split(path.delimiter).filter(Boolean);
  const additions = [
    path.join(homeDir, ".local", "bin"),
    path.join(homeDir, ".npm-global", "bin"),
    "/usr/local/bin",
  ];
  for (const dir of additions) {
    if (!parts.includes(dir)) {
      parts.unshift(dir);
    }
  }
  return {
    ...baseEnv,
    PATH: parts.join(path.delimiter),
  };
}

/**
 * Resolve an executable path either directly or across PATH.
 */
export function resolveBinary(
  binName: string,
  envPath = buildAugmentedEnv().PATH ?? "",
): string | undefined {
  const expanded = expandHome(binName);
  if (expanded.includes(path.sep)) {
    try {
      fs.accessSync(expanded, fs.constants.X_OK);
      return expanded;
    } catch {
      return undefined;
    }
  }

  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, expanded);
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isDirectory()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // Keep scanning PATH.
    }
  }
  return undefined;
}

/**
 * Load runtime configuration from environment variables with safe defaults.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const homeDir = os.homedir();
  const stateDir = path.resolve(expandHome(env.COMMANDCODEX_HOME?.trim() || "~/.commandcodex", homeDir));
  const codexBin = expandHome(env.COMMANDCODEX_CODEX_BIN?.trim() || "codex", homeDir);
  const maxWaitSeconds = parseIntBounded(
    env.COMMANDCODEX_MAX_WAIT_SECONDS,
    55,
    5,
    300,
  );
  const defaultWaitSeconds = parseIntBounded(
    env.COMMANDCODEX_DEFAULT_WAIT_SECONDS,
    45,
    0,
    maxWaitSeconds,
  );

  return {
    waitDir: path.resolve(expandHome(env.COMMANDCODEX_WAIT_DIR?.trim() || defaultWaitDir(), homeDir)),
    defaultWorkspaceNetwork: /^(true|1)$/i.test(env.COMMANDCODEX_WORKSPACE_NETWORK?.trim() ?? ""),
    detachJobs: !/^(false|0|off)$/i.test(env.COMMANDCODEX_DETACH_JOBS?.trim() ?? ""),
    codexBin: codexBin.includes(path.sep) ? path.resolve(codexBin) : codexBin,
    runsDir: path.resolve(expandHome(
      env.COMMANDCODEX_RUNS_DIR?.trim() || path.join(stateDir, "runs"),
      homeDir,
    )),
    bindingsFile: path.resolve(expandHome(
      env.COMMANDCODEX_BINDINGS_FILE?.trim() || path.join(stateDir, "bindings.json"),
      homeDir,
    )),
    maxLogBytes: parseIntBounded(
      env.COMMANDCODEX_MAX_LOG_BYTES,
      10 * 1024 * 1024,
      4096,
      500 * 1024 * 1024,
    ),
    workersFile: path.resolve(expandHome(
      env.COMMANDCODEX_WORKERS_FILE?.trim() || path.join(stateDir, "workers.json"),
      homeDir,
    )),
    workersJson: env.COMMANDCODEX_WORKERS_JSON,
    defaultWorker: env.COMMANDCODEX_DEFAULT_WORKER?.trim() || "codex",
    defaultPermissionMode: parsePermissionMode(
      env.COMMANDCODEX_PERMISSION_MODE?.trim(),
    ),
    extraArgs: parseExtraArgs(env.COMMANDCODEX_EXTRA_ARGS),
    defaultWaitSeconds,
    maxWaitSeconds,
    defaultTimeoutSeconds: parseTimeoutSeconds(
      env.COMMANDCODEX_DEFAULT_TIMEOUT_SECONDS,
      3600,
    ),
    defaultIdleTimeoutSeconds: parseTimeoutSeconds(
      env.COMMANDCODEX_DEFAULT_IDLE_TIMEOUT_SECONDS,
      0,
    ),
    defaultModel: env.COMMANDCODEX_DEFAULT_MODEL?.trim() || undefined,
    maxBriefChars: parseIntBounded(
      env.COMMANDCODEX_MAX_BRIEF_CHARS,
      DEFAULT_MAX_BRIEF_CHARS,
      500,
      20000,
    ),
    executorCharter: parseExecutorCharter(env.COMMANDCODEX_EXECUTOR_CHARTER),
  };
}

const genericWorkerConfigsSchema = z.array(z.object({
  name: z.string().trim().min(1),
  command: z.string().trim().min(1),
  args: z.array(z.string()).optional(),
  readOnlyArgs: z.array(z.string()).optional(),
  resumeArgs: z.array(z.string()).optional(),
  versionArgs: z.array(z.string()).optional(),
  takeoverTemplate: z.string().optional(),
}));

/** Load file workers followed by inline workers; reject invalid configuration safely. */
export function loadGenericWorkerConfigs(config: AppConfig): GenericWorkerConfig[] {
  try {
    const workers: GenericWorkerConfig[] = [];
    if (config.workersFile) {
      let raw: string | undefined;
      try {
        raw = fs.readFileSync(expandHome(config.workersFile), "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      if (raw !== undefined) {
        workers.push(...genericWorkerConfigsSchema.parse(JSON.parse(raw)));
      }
    }
    if (config.workersJson?.trim()) {
      workers.push(...genericWorkerConfigsSchema.parse(JSON.parse(config.workersJson)));
    }
    return workers;
  } catch (err) {
    console.error(
      "[commandcodex] Failed to load generic workers:",
      err instanceof Error ? err.message : String(err),
    );
    return [];
  }
}
