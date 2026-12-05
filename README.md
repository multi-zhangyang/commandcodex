# commandcodex 1.2.3

Antigravity ⇄ Codex CLI，1:1 持久结对。AGY 负责需求、架构与验收，Codex 负责实现和测试。
适配层只调用 `codex exec --json` / `codex exec resume --json`，不运行代理群或远程任务服务。

## 安装

需要 Node.js ≥22、Git、已配置好的 `agy` 与 `codex`。面向 Linux、macOS 和 WSL；原生 Windows 尚未验证。

```bash
npm i -g commandcodex
commandcodex install --help
commandcodex install                    # 默认 inherit，直接沿用 ~/.codex/config.toml（如 full access）
commandcodex install --permission-mode bypass   # 或在插件侧显式开启 full access
commandcodex doctor
```

也可克隆到稳定目录后执行 `npm ci && npm test && npm run install:agy`。
安装器先验证并安装插件，再替换 `~/.local/bin/commandcodex` 链接；从 npx 临时缓存安装会被拒绝。
`--permission-mode` 可选 `inherit`（默认，尊重 `~/.codex/config.toml`）、`read-only`、`workspace-write`、`bypass`（显式 full access）；`--skip-validate` 跳过插件校验，`--mcp-only` 只注册 MCP，不安装 hooks、规则或 Skill。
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
同一 conversation 后续 send 自动续聊；即使 cwd 是子目录，同一 Git 仓库仍互斥。`turn_number` 按派发顺序单调递增，失败或中断回合后的恢复回合不会复用旧编号。
`allowed_paths` 相对 cwd，已含当前子目录前缀的根相对路径也可用；`.` 仅覆盖 cwd 下的文件。这是变更报告边界，不是文件系统访问控制。
中大型任务优先传 `async:true` 或 `wait_seconds:0`，启动后立即取得 job_id 和 await_command；小改动可同步等 45–55s。
send/review 的 `timeout_seconds` 默认 3600，设 0 关闭墙钟限制；`idle_timeout_seconds` 默认 0，可设 600 自动终止连续静默任务。长构建、测试和推理通常保持 idle 关闭。
每个作业默认在独立的 per-job runner 进程中运行（`COMMANDCODEX_DETACH_JOBS=true`），宿主/MCP 短暂重启不会终止运行中的 worker；重启恢复时 `SessionStart` hook 直接带出运行中作业的 `await_command`（或已完成作业的 `last-message.md`），也可通过 `worker_status` / `worker_wait` 凭 `job_id` 重新附着，异常硬中断也会从持久化日志恢复最近命令（`commands_run`）、事件摘要（`recent_activity`）和尾部 stderr（`stderr_tail`）。

等待脚本位于 POSIX 的 `/tmp/commandcodex-<uid>`；可用 `COMMANDCODEX_WAIT_DIR` 指定双方共享目录。
它使用文件心跳跨 PID namespace 判断 supervisor 活性，默认无限等待终态；仅手工 `--timeout <正秒数>` 限制等待时间，不取消作业。
stderr 每 60s 输出去重进度，未变时仅短 `[hb]` 并附 `idle Xs` 活性秒数（不泄露 reasoning 内容）；静默满 600s 提示 `possible stall`，提示本身不终止作业。进入 reconnecting/finalizing 时立即显示，活动最多 80 字符；stdout 只输出一次终态 compact JSON。
退出 0 表示取得终态（结果看 status），1 表示记录缺失/读取错误，2 表示活性丢失，124 表示等待超时、作业可能仍在运行。
请求期间的 MCP progress 不承担后台唤醒。

## MCP 接口

| 工具 | 用途 |
| --- | --- |
| `worker_send` | 主入口；支持 async、timeout_seconds、idle_timeout_seconds、model、reasoning_effort、images（截图直传 `--image`）、首轮 context_packet、每轮 acceptance_criteria/verify_commands/on_failure、allowed_paths、new_session |
| `worker_review` | 只读复核；同样支持 async、images 与超时参数，可传 base_ref，返回 APPROVE / REQUEST_CHANGES / INCOMPLETE；fresh_session 开冷会话 |
| `worker_wait` | 有界等待；省略 job_id 时按 conversation 追踪最近一轮 |
| `worker_status` | 即时状态、phase、idle_seconds、reconnect_count 与 await_command |
| `worker_cancel` | 终止当前作业进程组 |
| `worker_session` | get/reset/bind/list/history；get/history 包含最近五轮成本与耗时趋势 |
| `worker_inspect` | 按需读取产物或失败命令 |

send/review/wait/status/cancel 默认 `detail:"compact"`；`"full"` 恢复完整返回。
`last_message` 默认上限 4800 字符，截断时优先按段落/换行边界切分（避免截断 Markdown 表格或链接），并在返回中直接附带 `last_message_file` 绝对路径。
完整 `summary.json` 和旧版产物保持可读；session get 只返回绑定文件数，持久化绑定不变。
inspect 支持 summary、last_message、reasoning、turn_diff、events、stderr、prompt、diff、failed_commands。
failed_commands 只返回受 max_chars 约束的最近最多十条失败命令及输出尾部，没有重复 content 字段。
turn_diff 是保存的本轮 patch；diff 是当前工作区实时差异。既有未跟踪文件无前像，patch 会跳过并注释，stat 仅附提示。
git_evidence 的 `removed_untracked_files` 标记删除原有未跟踪文件，保留在 turn_changed_files 中，但不触发越界告警；`edited_ignored_files` 根据手工编辑事件补报忽略文件并参与 allowed_paths 校验（正常构建生成的 `.gitignore` 产物不触发越界）。忽略文件和仓库外路径的内容不进入 turn patch。若检测到 Codex 使用只读/tmpfs/overlay `bwrap` 包装执行命令，返回体会附带 `warnings: ["isolated_bwrap_run_detected"]` 及核对真实构建产物的 `hint`。

Codex 的 `session_usage` 是会话累计；`turn_usage` 仅在紧邻基线已知时返回本轮增量，超时缺 usage、手工绑定等情况下省略，不减去更早成功轮次的累计值。`usage` 保留原始兼容值。会话汇总取最新累计值，recent_trend 仅采样已知单轮；绑定外部会话的累计包含绑定前用量。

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
完成时显示本轮 diff stat 和 Turn cache；仅有累计用量时显示 Session cache。--bell 仅在 TTY 响铃。takeover 仅打印接管命令，运行中会拒绝。
doctor 报告目录可写性、驱动、AGY、已安装插件版本、hooks 及本机 `~/.codex/config.toml` 当前生效的非敏感权限/模型配置；本机可写不等于宿主沙箱可读。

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
| `COMMANDCODEX_DEFAULT_TIMEOUT_SECONDS` | 3600，作业墙钟上限；0 关闭 |
| `COMMANDCODEX_DEFAULT_IDLE_TIMEOUT_SECONDS` | 0，默认关闭；正值启用空闲终止 |
| `COMMANDCODEX_MAX_BRIEF_CHARS` | 4800，最终回复摘要上限（按段落/行边界切分） |
| `COMMANDCODEX_DETACH_JOBS` | true；独立 per-job runner 进程存活，false 时随 MCP 退出取消 |
| `COMMANDCODEX_MAX_LOG_BYTES` | 10485760，每个事件/错误日志上限 |
| `COMMANDCODEX_DEFAULT_MODEL` | 不覆盖 CLI 默认模型 |
| `COMMANDCODEX_EXTRA_ARGS` | 额外 CLI 参数，推荐 JSON 数组 |
| `COMMANDCODEX_EXECUTOR_CHARTER` | 首轮执行宪章（严守规格、禁止浅层 undetermined 偷懒、参数边界自检、原生 apply_patch、放行构建产物并禁止只读 bwrap 套壳构建）；off 可关闭 |
| `COMMANDCODEX_BINDINGS_FILE` / `COMMANDCODEX_RUNS_DIR` | 可覆盖 HOME 下的默认位置 |

默认 `permission_mode` 为 `inherit`，直接尊重用户本机 `~/.codex/config.toml`（例如已配好的 full access）；如需在插件侧显式开启 full access，直接传 `--permission-mode bypass` 或 `permission_mode: "bypass"`。
若显式使用 `workspace-write`，`network_access` 为三态：true 开启一般网络及回环监听，false 显式关闭，省略则继承 CLI 配置或启用的环境默认值（不是仅回环隔离；read-only 拒绝 true）。仅在显式受限模式（`workspace-write` / `read-only`）下注入简短沙箱边界提示，`inherit` / `bypass` 零干扰。
两项超时环境变量接受整数 0 或 10–86400；正值按范围截取，非法值使用默认值。async:true 优先于 wait_seconds。
安装时显式设置的 permission mode、extra args、workspace network、wait dir、HOME、默认/最大等待、墙钟/空闲超时、摘要上限、detach 及 charter 配置会保存在 MCP 配置中。

## 验收

AGY 负责最终验收：浏览器布局需要 Playwright 加目视检查，依赖默认值需要实际 venv 导入/二进制探测，HTTP/E2E 需要真实回环服务验证。
趋势数据表示请求成本而非上下文窗口占用；不会自动重置会话。手工源码编辑使用 apply_patch，不用 Python/Perl 字符串替换。

开发验证：`npm run build && npm run build:test && npm test`。发布打包由 prepack 自动构建。

## 友链

- [LINUX DO](https://linux.do/)

[MIT](LICENSE)
