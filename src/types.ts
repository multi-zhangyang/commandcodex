export type PermissionMode = "inherit" | "read-only" | "bypass";

export type JobStatus =
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "timed_out";

export type JobKind = "delegate" | "followup" | "review";

export type ReviewMode = "adversarial" | "standard";

export type InspectSection =
  | "summary"
  | "last_message"
  | "events"
  | "stderr"
  | "prompt"
  | "diff";

export interface TokenUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
}

export type ParsedEventKind =
  | "thread_started"
  | "turn_started"
  | "turn_completed"
  | "turn_failed"
  | "reasoning"
  | "command"
  | "file_change"
  | "agent_message"
  | "error"
  | "raw"
  | "unknown";

export interface ParsedEvent {
  kind: ParsedEventKind;
  timestamp: string;
  sessionId?: string;
  usage?: TokenUsage;
  text?: string;
  command?: string;
  files?: string[];
  status?: string;
  exitCode?: number;
  raw?: unknown;
}

export interface GitEvidence {
  is_git_repo: boolean;
  branch?: string;
  changed_files: string[];
  diff_stat: string;
  error?: string;
}

export interface JobMeta {
  job_id: string;
  worker: string;
  kind: JobKind;
  cwd: string;
  status: JobStatus;
  permission_mode: PermissionMode;
  model?: string;
  session_id?: string;
  parent_job_id?: string;
  rework_round: number;
  max_rework_rounds: number;
  read_only: boolean;
  created_at: string;
  updated_at: string;
  finished_at?: string;
  duration_ms?: number;
  exit_code?: number | null;
  signal?: string | null;
  error?: string;
  usage?: TokenUsage;
  pid?: number;
  logs_truncated?: boolean;
}

export interface JobBrief {
  job_id: string;
  worker: string;
  kind: JobKind;
  status: JobStatus;
  cwd: string;
  session_id?: string;
  parent_job_id?: string;
  rework_round: number;
  max_rework_rounds: number;
  duration_ms: number;
  exit_code?: number | null;
  usage?: TokenUsage;
  git_evidence?: GitEvidence;
  commands_run: string[];
  recent_activity?: string[];
  last_message?: string;
  last_message_truncated?: boolean;
  logs_truncated?: boolean;
  errors?: string[];
  error?: string;
  takeover_command?: string;
  watch_command: string;
  artifacts_dir: string;
  circuit_breaker?: {
    triggered: boolean;
    rework_round: number;
    max_rework_rounds: number;
    hint: string;
  };
  hint?: string;
}

export interface WorkerRunRequest {
  jobId: string;
  kind: JobKind;
  cwd: string;
  prompt: string;
  sessionId?: string;
  model?: string;
  permissionMode: PermissionMode;
  extraArgs: string[];
  env?: NodeJS.ProcessEnv;
}

export interface DriverExitResult {
  exitCode: number | null;
  signal: string | null;
  error?: string;
}

export interface DriverCallbacks {
  onSpawned?: (pid: number | undefined) => void;
  onStdoutLine: (line: string) => void;
  onStderrChunk: (chunk: string) => void;
  onExit: (result: DriverExitResult) => void;
}

export interface WorkerHandle {
  readonly pid: number | undefined;
  cancel: (graceMs?: number) => void;
  forceKill?: () => void;
}

export interface DriverHealth {
  ok: boolean;
  worker: string;
  binPath?: string;
  version?: string;
  error?: string;
}

export interface DriverCapabilities {
  resume: boolean;
  readOnly: boolean;
}

export interface WorkerDriver {
  readonly name: string;
  readonly capabilities?: DriverCapabilities;
  sanitizeReadOnlyArgs?: (args: string[]) => string[];
  start(req: WorkerRunRequest, callbacks: DriverCallbacks): WorkerHandle;
  checkHealth(env?: NodeJS.ProcessEnv): Promise<DriverHealth>;
  takeoverCommand(sessionId: string): string;
}

export interface AppConfig {
  codexBin: string;
  runsDir: string;
  maxLogBytes: number;
  workersFile?: string;
  workersJson?: string;
  defaultWorker: string;
  defaultPermissionMode: PermissionMode;
  extraArgs: string[];
  defaultWaitSeconds: number;
  maxWaitSeconds: number;
  defaultTimeoutSeconds: number;
  defaultMaxRework: number;
  defaultModel?: string;
}
