import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig, PermissionMode } from "./types.js";

const VALID_PERMISSION_MODES = new Set<PermissionMode>([
  "inherit",
  "read-only",
  "bypass",
]);

/**
 * Expand a leading `~/` against the current home directory.
 */
export function expandHome(p: string, homeDir = os.homedir()): string {
  if (p === "~") return homeDir;
  if (p.startsWith("~/")) return path.join(homeDir, p.slice(2));
  return p;
}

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
  const maxWaitSeconds = parseIntBounded(
    env.COMMANDCODEX_MAX_WAIT_SECONDS,
    55,
    5,
    55,
  );
  const defaultWaitSeconds = parseIntBounded(
    env.COMMANDCODEX_DEFAULT_WAIT_SECONDS,
    35,
    0,
    maxWaitSeconds,
  );

  return {
    codexBin: expandHome(env.COMMANDCODEX_CODEX_BIN?.trim() || "codex", homeDir),
    runsDir: expandHome(
      env.COMMANDCODEX_RUNS_DIR?.trim() || "~/.commandcodex/runs",
      homeDir,
    ),
    defaultWorker: env.COMMANDCODEX_DEFAULT_WORKER?.trim() || "codex",
    defaultPermissionMode: parsePermissionMode(
      env.COMMANDCODEX_PERMISSION_MODE?.trim(),
    ),
    extraArgs: parseExtraArgs(env.COMMANDCODEX_EXTRA_ARGS),
    defaultWaitSeconds,
    maxWaitSeconds,
    defaultTimeoutSeconds: parseIntBounded(
      env.COMMANDCODEX_DEFAULT_TIMEOUT_SECONDS,
      900,
      10,
      7200,
    ),
    defaultMaxRework: parseIntBounded(
      env.COMMANDCODEX_DEFAULT_MAX_REWORK,
      3,
      1,
      20,
    ),
    defaultModel: env.COMMANDCODEX_DEFAULT_MODEL?.trim() || undefined,
  };
}
