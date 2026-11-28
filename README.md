# commandcodex 1.0.0

Antigravity ⇄ Codex CLI，1:1 持久结对。AGY 负责需求、架构与验收，Codex 负责实现和测试。
适配层只调用 `codex exec --json` / `codex exec resume --json`，不运行代理群或远程任务服务。

## 安装

需要 Node.js ≥22、Git、已配置好的 `agy` 与 `codex`。面向 Linux、macOS 和 WSL；原生 Windows 尚未验证。

```bash
npm i -g commandcodex
commandcodex install --help
commandcodex install
commandcodex doctor
```

也可克隆到稳定目录后执行 `npm ci && npm test && npm run install:agy`。
安装器先验证并安装插件，再替换 `~/.local/bin/commandcodex` 链接；从 npx 临时缓存安装会被拒绝。
`--permission-mode` 选择权限预设，`--skip-validate` 跳过插件校验，`--mcp-only` 只注册 MCP，不安装 hooks、规则或 Skill。
安装后重开 AGY 会话。安装目录和 Node 路径需保持可用。

## 一轮任务

```text
worker_send(conversation_id="pair", cwd="/repo/apps/web",
            message="实现指定功能并运行测试", allowed_paths=["src"], wait_seconds=0)
# running 时，将返回的 await_command 原样交给：
run_command(CommandLine=<await_command>, WaitMsBeforeAsync=500,
            NotificationTimeoutSeconds=300, BypassSandbox=false)
```

完成通知直接携带紧凑终态 JSON；不要盲设定时器或连续轮询。
同一 conversation 后续 send 自动续聊；即使 cwd 是子目录，同一 Git 仓库仍互斥。
`allowed_paths` 相对 cwd，已含当前子目录前缀的根相对路径也可用；`.` 仅覆盖 cwd 下的文件。这是变更报告边界，不是文件系统访问控制。

等待脚本位于 POSIX 的 `/tmp/commandcodex-<uid>`；可用 `COMMANDCODEX_WAIT_DIR` 指定双方共享目录。
它使用文件心跳跨 PID namespace 判断 supervisor 活性，默认等 1800s；长任务自动附执行超时加 60s。
stderr 每 20s 最多一条常规进度，进入 reconnecting/finalizing 时立即提示，活动内容最多 80 字符；stdout 只输出终态 JSON。
退出 0 表示取得终态（结果看 status），1 表示记录缺失/读取错误，2 表示活性丢失，124 表示等待超时、作业可能仍在运行。
请求期间的 MCP progress 不承担后台唤醒。

## MCP 接口

| 工具 | 用途 |
| --- | --- |
| `worker_send` | 主入口；支持 model、reasoning_effort、首轮 context_packet、allowed_paths、new_session |
| `worker_review` | 只读复核；可传 base_ref，返回 APPROVE / REQUEST_CHANGES / INCOMPLETE；fresh_session 开冷会话 |
| `worker_wait` | 有界等待；省略 job_id 时按 conversation 追踪最近一轮 |
| `worker_status` | 即时状态、phase、idle_seconds、reconnect_count 与 await_command |
| `worker_cancel` | 终止当前作业进程组 |
| `worker_session` | get/reset/bind/list/history；get/history 包含最近五轮成本与耗时趋势 |
| `worker_inspect` | 按需读取产物或失败命令 |

send/review/wait/status/cancel 默认 `detail:"compact"`；`"full"` 恢复完整返回。
完整 `summary.json` 和旧版产物保持可读；session get 只返回绑定文件数，持久化绑定不变。
inspect 支持 summary、last_message、reasoning、turn_diff、events、stderr、prompt、diff、failed_commands。
failed_commands 只返回受 max_chars 约束的最近最多十条失败命令及输出尾部，没有重复 content 字段。
turn_diff 是保存的本轮 patch；diff 是当前工作区实时差异。既有未跟踪文件无前像，patch 会跳过并注释，stat 仅附提示。

## 终端命令

```bash
commandcodex watch [job_id] [--conversation ID] [--once] [--bell]
commandcodex history [--conversation ID] [--limit N] [--offset N] [--json]
commandcodex sessions
commandcodex list [limit]
commandcodex diff JOB_ID
commandcodex takeover [job_id] [--conversation ID]
commandcodex gc [--keep N] [--days D] [--dry-run]
```

watch 在 TTY 中原位显示状态，真实事件正常滚动；重定向时使用普通日志，重复静默状态每 30s 一条。
完成时显示本轮 diff stat 和缓存率，--bell 仅在 TTY 响铃。takeover 仅打印接管命令，运行中会拒绝。
doctor 报告目录可写性、驱动、AGY、已安装插件版本及 hooks；本机可写不等于宿主沙箱可读。

## 配置

| 环境变量 | 默认值 / 含义 |
| --- | --- |
| `COMMANDCODEX_HOME` | `~/.commandcodex`，保存绑定及运行产物 |
| `COMMANDCODEX_CODEX_BIN` | `codex` |
| `COMMANDCODEX_PERMISSION_MODE` | inherit；可选 read-only / workspace-write / bypass |
| `COMMANDCODEX_WORKSPACE_NETWORK` | false；true 时 workspace-write 默认开启网络 |
| `COMMANDCODEX_WAIT_DIR` | POSIX 使用 /tmp；Windows 使用系统临时目录 |
| `COMMANDCODEX_DEFAULT_WAIT_SECONDS` | 45，同步等待默认值 |
| `COMMANDCODEX_MAX_WAIT_SECONDS` | 55，上限可配 5–300 |
| `COMMANDCODEX_DEFAULT_TIMEOUT_SECONDS` | 900，作业硬超时 |
| `COMMANDCODEX_MAX_BRIEF_CHARS` | 3000，最终回复摘要上限 |
| `COMMANDCODEX_MAX_LOG_BYTES` | 10485760，每个事件/错误日志上限 |
| `COMMANDCODEX_DEFAULT_MODEL` | 不覆盖 CLI 默认模型 |
| `COMMANDCODEX_EXTRA_ARGS` | 额外 CLI 参数，推荐 JSON 数组 |
| `COMMANDCODEX_EXECUTOR_CHARTER` | 首轮执行约束；off 可关闭 |
| `COMMANDCODEX_BINDINGS_FILE` / `COMMANDCODEX_RUNS_DIR` | 可覆盖 HOME 下的默认位置 |

workspace-write 的 `network_access` 为三态：true 开启一般网络及回环监听，false 显式关闭，省略则继承 CLI 配置或启用的环境默认值。
这不是仅回环隔离；read-only 拒绝 true。文件系统限制由 Codex CLI 权限预设执行。
安装时显式设置的 permission mode、extra args、workspace network、wait dir、HOME、默认/最大等待会保存在 MCP 配置中。

## 验收

AGY 负责最终验收：浏览器布局需要 Playwright 加目视检查，依赖默认值需要实际 venv 导入/二进制探测，HTTP/E2E 需要真实回环服务验证。
趋势数据表示请求成本而非上下文窗口占用；不会自动重置会话。手工源码编辑使用 apply_patch，不用 Python/Perl 字符串替换。

开发验证：`npm run build && npm run build:test && npm test`。发布打包由 prepack 自动构建。
[MIT](LICENSE)
