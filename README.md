# commandcodex

以 **Antigravity Plugin** 为核心形态的通用 CLI 监工系统（**Thick-Core, Thin-Adapter**）：由 Antigravity (`agy`) 担任架构师、需求翻译官与质检监工，通过宿主级 MCP Server 零沙箱摩擦地调度、监控、并多轮鞭策本机 **Codex CLI**（及未来可扩展的其他 CLI Worker）。

## 核心特性

- **Plugin-First**：打包为标准 Antigravity Plugin（MCP + 极简触发规则 + `cli-supervisor` 监工 Skill），一键安装全项目通用，随时 `agy plugin enable/disable commandcodex`。
- **极薄抗变动 Codex 适配**：只依赖最稳定的 `codex exec --json -` 与 `codex exec resume <session_id> --json -`；目录走 `spawn({ cwd })`，Prompt 走 `stdin`，权限默认 `inherit`（直接尊重 `~/.codex/config.toml`），并通过 `extra_args` / `COMMANDCODEX_EXTRA_ARGS` 纯透传适应未来版本变化。
- **Auto-Async 智能同步转异步**：≤ 35s 的快任务直接返回精简简报；超时自动切后台返回 `job_id`，绝不触发 MCP 超时。
- **独立证据采集 + 返工熔断**：任务结束自动独立执行 `git status` / `git diff --stat` 验证真实改动；`worker_followup` 默认最多返工 3 轮，超限触发熔断。
- **同目录写锁 + 实时围观**：同 `cwd` 默认防并发写撞车；任意终端执行 `commandcodex watch` 可实时彩色围观进度，随时可用 `codex resume <session_id>` 人工接管。

## 快速开始

```bash
npm install
npm run build
npm test
npm run install:agy
```

安装完成后新开一个 `agy` 会话即可使用，常用自检与围观命令：

```bash
commandcodex doctor          # 检查 Node、Codex、agy 与运行日志目录
commandcodex list            # 查看最近任务列表
commandcodex watch [job_id]  # 分屏实时围观 Codex 动态
```

## 常用环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `COMMANDCODEX_PERMISSION_MODE` | `inherit` | `inherit`（沿用 `~/.codex/config.toml`）\| `read-only` \| `bypass` |
| `COMMANDCODEX_EXTRA_ARGS` | 空 | 透传给 CLI 的额外参数，支持 JSON 数组或空格分隔字符串 |
| `COMMANDCODEX_CODEX_BIN` | `codex` | Codex 可执行文件名或绝对路径 |
| `COMMANDCODEX_RUNS_DIR` | `~/.commandcodex/runs` | 运行日志与产物落盘目录 |
| `COMMANDCODEX_DEFAULT_WAIT_SECONDS` | `35` | Auto-Async 默认同步等待秒数（上限 55s） |
| `COMMANDCODEX_DEFAULT_TIMEOUT_SECONDS` | `900` | 单次任务硬超时秒数 |
| `COMMANDCODEX_DEFAULT_MAX_REWORK` | `3` | 返工熔断上限轮次 |
| `COMMANDCODEX_DEFAULT_MODEL` | 空 | 可选默认模型覆盖 |
| `COMMANDCODEX_MAX_LOG_BYTES` | `10485760` (10 MiB) | 单个任务 `events.jsonl` / `stderr.log` 的最大字节上限 |
| `COMMANDCODEX_WORKERS_FILE` | `~/.commandcodex/workers.json` | 通用可配置 CLI Worker 清单路径 |
| `COMMANDCODEX_WORKERS_JSON` | 空 | 内联 JSON 数组形式声明额外 CLI Worker |

## MCP 工具列表

- `worker_delegate`：下发新任务（支持 `permission_mode`、`extra_args`、`wait_seconds`、`allow_concurrent`）
- `worker_followup`：按 `job_id` 或 `session_id` 续杯鞭策返工（带返工熔断）
- `worker_review`：只读评审（默认 `adversarial` 对抗式挑刺模式）
- `worker_wait`：等待后台任务完成
- `worker_status`：查看单任务或最近任务状态
- `worker_cancel`：按进程组终止卡死/跑偏任务
- `worker_inspect`：按需查看 `summary` / `last_message` / `events` / `stderr` / `prompt` / `diff`（对 `events` 与 `stderr` 按字节窗口直接读尾部）

## 零代码扩展其他 CLI Worker

通过 `~/.commandcodex/workers.json`（或 `COMMANDCODEX_WORKERS_JSON`）直接接入任意 CLI 工具，无需改 TypeScript 代码：

```json
[
  {
    "name": "claude",
    "command": "claude",
    "args": ["-p", "--output-format", "stream-json"],
    "readOnlyArgs": ["--permission-mode", "plan"],
    "resumeArgs": ["--resume", "{{session_id}}"],
    "takeoverTemplate": "claude --resume {{session_id}}"
  }
]
```

如需深度定制，也可实现 `src/drivers/driver.ts` 中的 `WorkerDriver` 接口，并在 `src/drivers/registry.ts` 中注册。
