<div align="center">
  <img src="./plugin/assets/logo.svg" alt="commandcodex logo" width="88" height="88" />
  <h1>commandcodex</h1>
  <p><strong>Antigravity 出谋划策当主脑 · Codex CLI 稳扎稳打写代码与测试 · 1 对 1 持久结对搭档</strong></p>
  <p>1:1 Paired Session Binding · PreToolUse Hook 自动绑定 · Auto-Async · Workspace Drift Sync · 实时分屏围观</p>
</div>

---

## 为什么做 `commandcodex`？

和 AI 结对做项目，最舒服的分工是：
- **Antigravity (`agy`)**：擅长发散思考、理解人话、做架构取舍与最终验收；
- **Codex CLI (`codex`)**：像一个踏实硬核的后端与测试工程师，擅长深挖代码、批量实现与跑通验证。

但如果你把每次调用都做成“一次性子代理”，就会出现两个很蠢的问题：**每次派活 Codex 都要开新 Session 从零重读整个仓库**；或者恢复昨天的旧 `agy` 对话时，**找不到昨天已经培养好默契的那条 Codex Session**。

**`commandcodex` v0.8.0 采用「AGY 主脑节流 + 铁腕控剑（1 对 1 粘性结对）」模型**：

> **为什么这么设计？** Antigravity（Gemini）聪明、懂人话、替用户着想但**额度金贵**；Codex CLI 后端编码与代码审查硬核、**额度充裕**，却容易“防御性过度编码”、不够发散也不替人着想。`commandcodex` 让 **AGY 稳坐主脑掌舵省额度，把重度读仓/写码/跑测全压给 Codex 吃满缓存（90%+），同时用纪律铁律按住 Codex 不让它带偏节奏**。

- **首轮自动注入「执行官纪律铁律（Executor Charter）」+ 反带偏规则**：新建 Codex 会话首轮自动附带极简纪律约束（严禁防御性过度编码、严禁未经要求加哈希/审计壳子、严禁说教推诿、回复极简），后续轮次走 Prompt Cache 零负担；[AGENTS.md](./plugin/rules/AGENTS.md) 与 [SKILL.md](./plugin/skills/cli-supervisor/SKILL.md) 明确要求 AGY 把读仓与实现外包给 Codex、严格审核并打回臃肿设计。
- **共享 `/tmp` 完成唤醒 + 精简返回**：运行态返回 `await_command`，AGY 用 `run_command` 后台执行，完成通知唤醒主脑；默认 `detail: "compact"` 去掉全仓 `changed_files` / `diff_stat` 和完成态命令列表，保留本轮 `turn_changed_files` / `turn_diff_stat`、`repo_dirty_count` 和最终回复。`detail: "full"` 或 `worker_inspect(section="summary")` 可读取完整摘要，持久化产物格式兼容旧版。
- **真实运行阶段与网络选项**：`phase` / `reconnect_count` / `last_error` 透出测试、编辑与重连状态；`workspace-write` 可显式开启 `network_access: true`，支持本机端口集成测试，同时开放一般网络，保留工作区文件写入限制。
- **1:1 对话级持久绑定（`agy conversation_id ⇄ codex session_id`）**：
  - 新开 `agy` 对话首次调用自动建连并持久化 `~/.commandcodex/bindings.json`（跨进程文件锁、严格 1:1 唯一性与损坏备份保护）；后续第 2..N 轮及 `agy -c` / `agy -r` 恢复全部自动 `codex exec resume` 续聊（`SessionStart` Hook 自动提示恢复绑定）。
- **纯 Git 原生本轮差量 & 零副作用回看（`turn_diff`）**：彻底去掉全仓文件哈希，直接以原生 `git diff` + 轻量 `lstat` 识别 `turn_changed_files` 与越界 `allowed_paths`，并用只读 `git stash create` / `HEAD` 基线直出每轮不可变 `turn.patch`（`worker_inspect(section="turn_diff")` / `commandcodex diff <job_id>`）。
- **首轮结构化交底（`context_packet`）+ 分支基线裁决 + 推理钻取**：支持 `context_packet`、`worker_review(base_ref)` 结构化 `verdict + findings`、按轮 `reasoning_effort`、`worker_inspect(section="reasoning")`、MCP `notifications/progress` 进度推送、HUD 看板与 `commandcodex gc` 清理。
- **极薄抗变动适配**：只依赖稳定的 `codex exec --json -` 与 `codex exec resume --json <session_id> -`，提供 `inherit` / `read-only` / `workspace-write` / `bypass` 权限预设，兼容 `agy` CLI 与 Antigravity 2.0 IDE，并支持 `~/.commandcodex/workers.json` 零代码扩展其他 CLI。

---

## 🚀 一键 AI 自动部署（复制到你的 Antigravity CLI）

> **懒人推荐**：直接把下面任意一段 Prompt 复制发给**你本机的 Antigravity CLI (`agy`)**，它会自己检查环境、克隆仓库、跑通测试、校验并安装插件！

### 中文版 Prompt（直接复制发送给 `agy`）

```text
请帮我部署并安装开源项目 commandcodex（https://github.com/multi-zhangyang/commandcodex.git）到本机的 Antigravity CLI（agy）：
1. 检查本机环境：确认 Node.js >= 22、agy CLI 已安装，以及 codex CLI（或其他准备被调度的 CLI）可用。
2. 如果 ~/.local/share/commandcodex 不存在，克隆 https://github.com/multi-zhangyang/commandcodex.git 到 ~/.local/share/commandcodex；如果已存在，进入该目录执行 git pull --ff-only 更新到最新。
3. 在仓库目录执行 npm install && npm run build && npm test，确认全部测试通过。
4. 运行 node scripts/install-agy.mjs（如需写入 ~/.local/bin 和 ~/.gemini 请申请必要权限），校验并安装 Antigravity 插件及 commandcodex CLI 软链。
5. 运行 commandcodex doctor 和 agy plugin list --json 验证插件已启用且驱动健康。
6. 完成后提示我重载/重开一次 agy 会话，并告诉我如何用 worker_send / worker_review 和 commandcodex watch 开始 1 对 1 结对开发。
```

### English Prompt (Copy & paste into your `agy` session)

```text
Please deploy and install commandcodex (https://github.com/multi-zhangyang/commandcodex.git) into my local Antigravity CLI (agy):
1. Verify prerequisites: Node.js >= 22, `agy` CLI installed, and `codex` CLI (or another target worker CLI) available.
2. Clone https://github.com/multi-zhangyang/commandcodex.git to ~/.local/share/commandcodex (or pull latest if it already exists).
3. Inside that directory, run `npm install && npm run build && npm test` and verify all tests pass.
4. Run `node scripts/install-agy.mjs` to strictly validate and install the Antigravity plugin and symlink `~/.local/bin/commandcodex`.
5. Verify with `commandcodex doctor` and `agy plugin list --json` that the plugin is enabled and drivers are healthy.
6. Tell me to reload/restart my `agy` session and show how to start paired coding with `worker_send`, `worker_review`, and `commandcodex watch`.
```

---

## 系统架构

```mermaid
flowchart TB
    User["用户 (WSL / Linux / macOS)"] -->|"发散思考 / 拍板方向"| Agy["Antigravity CLI (agy)"]
    User -.->|"分屏实时围观"| Watch["commandcodex watch"]
    User -.->|"随时亲自接管"| Resume["codex resume <session_id>"]

    subgraph Plugin["Antigravity Plugin (commandcodex)"]
        Hook["hooks.json (PreToolUse + SessionStart)<br/>自动注入 conversationId / 恢复结对提示"]
        Rules["rules/AGENTS.md (1:1 结对路由)"]
        Skill["skills/cli-supervisor/SKILL.md (结对 SOP)"]
        MCPCfg["mcp_config.json (Stdio)"]
    end

    Agy <-->|"MCP Stdio JSON-RPC"| Server["commandcodex MCP Server (7 个结对工具)"]
    Agy -.->|"工具调用前自动注入"| Hook
    Agy -.->|"按需加载"| Skill

    subgraph Core["1:1 结对调度内核"]
        Server --> JM["JobManager<br/>1:1 会话自动续聊 / 串行保护 / 漂移同步 / Auto-Async"]
        JM --> Bind["BindingStore (~/.commandcodex/bindings.json)<br/>conversation_id ⇄ session_id + git 指纹"]
        JM --> Store["RunStore (~/.commandcodex/runs/)<br/>10 MiB 硬上限 + 按字节窗口读尾部"]
        JM --> Git["GitInspector<br/>独立采集 changed_files + diff --stat"]
        JM --> Reg["DriverRegistry (WorkerDriver + Capabilities)"]
    end

    Reg --> D1["CodexExecDriver<br/>exec --json / exec resume --json"]
    Reg --> D2["GenericExecDriver<br/>~/.commandcodex/workers.json 零代码扩展"]
    Store -.->|"fs.watch + 轮询"| Watch
```

---

## 手动安装与常用命令

```bash
git clone https://github.com/multi-zhangyang/commandcodex.git ~/.local/share/commandcodex
cd ~/.local/share/commandcodex
npm install
npm run build
npm test
npm run install:agy
```

常用终端命令：

```bash
commandcodex doctor                         # 检查 Node、Codex/其他驱动、agy、bindings 与运行日志目录
commandcodex sessions                       # 查看所有 agy 对话 ⇄ codex session 绑定表及累计 Token/缓存命中率
commandcodex history [--conversation <id>]  # 查看某条对话紧凑结对时间线与累计用量（支持 --json）
commandcodex diff <job_id>                  # 打印某一轮已落盘的不可变 turn.patch 独立改动
commandcodex gc [--keep 50] [--days 7]      # 清理旧运行日志目录（自动保留运行中与当前绑定关联的任务）
commandcodex list                           # 查看最近任务轮次列表
commandcodex watch [job_id] [--once]        # 持续分屏实时围观同一对话的多轮 HUD 与动态（--once 单轮退出）
commandcodex takeover [job_id]              # 安全检查当前运行态并打印可复制的人工接管命令
```

> **Antigravity 2.0 IDE & `agy` CLI 双端支持**：`node scripts/install-agy.mjs` 会通过 `agy plugin install` 安装标准化插件目录（含 `plugin.json`、`hooks.json`、`mcp_config.json`、`rules/AGENTS.md`、`skills/cli-supervisor`），在 `agy` CLI 与 Antigravity IDE 中均可共享这套 1:1 结对能力。

---

## MCP 工具列表（7 个 1:1 结对工具）

| 工具名 | 核心能力 |
| :--- | :--- |
| **`worker_send`** | **主力单一入口**：首次对话自动新建并绑定 Codex Session，后续所有轮次（含 `agy -c`/`agy -r`）自动 `resume` 同一个搭档 Session；支持首轮 `context_packet`、`allowed_paths`、`reasoning_effort`、MCP 实时进度推送与 `new_session: true` 手动重置 |
| **`worker_review`** | 只读评审（默认 `adversarial`）：支持 `base_ref` 分支基线与结构化裁决 `review_result`（`APPROVE \| REQUEST_CHANGES \| INCOMPLETE` + `findings`）、`reasoning_effort`；默认复用当前搭档 Session，传 `fresh_session: true` 可开冷会话盲审 |
| **`worker_session`** | 管理 1:1 绑定与时间线：`get` 查看当前绑定与累计用量、`reset` 解绑重开、`bind` 手动认领已有 `session_id`（严格 1:1 唯一性）、`list` 列出所有绑定、`history` 默认紧凑分页查询完整时间线（`verbose: true` 可展开） |
| **`worker_wait`** | 等待后台运行中的轮次完成（省略 `job_id` 时自动追踪当前对话最新 `latest_job_id`，含 Review），等待期间支持 MCP `notifications/progress` 推送 |
| **`worker_status`** | 查看单任务实时活动心跳（`last_activity_at`、`idle_seconds`、`current_activity`）或当前对话绑定状态 + 作用域内最近任务 |
| **`worker_cancel`** | 终止运行中的后台进程组（严格按当前 `conversation_id` 作用域取消，绝不误杀其他对话） |
| **`worker_inspect`** | 按需钻取 `summary` / `last_message` / `reasoning` / `turn_diff`（当轮独立 Patch）/ `events` / `stderr` / `prompt` / `diff`（实时工作区） |

---

## 权限预设与环境变量

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `COMMANDCODEX_PERMISSION_MODE` | `inherit` | `inherit`（沿用 `~/.codex/config.toml`）\| `read-only`（只读覆写）\| `workspace-write`（工作区可写免审批覆写）\| `bypass`（全放开免审批） |
| `COMMANDCODEX_EXTRA_ARGS` | 空 | 透传给 CLI 的额外参数，支持 JSON 数组或空格分隔字符串 |
| `COMMANDCODEX_CODEX_BIN` | `codex` | Codex 可执行文件名或绝对路径 |
| `COMMANDCODEX_BINDINGS_FILE` | `~/.commandcodex/bindings.json` | 1:1 对话绑定文件持久化路径 |
| `COMMANDCODEX_RUNS_DIR` | `~/.commandcodex/runs` | 运行事件流与产物落盘目录 |
| `COMMANDCODEX_WAIT_DIR` | `/tmp/commandcodex-<uid>`（`os.tmpdir()`） | 沙箱可读的 `wait.mjs` 与原子作业记录；目录权限 0700，超过 24h 的记录每小时至多清理一次 |
| `COMMANDCODEX_WORKSPACE_NETWORK` | `false` | `workspace-write` 默认是否开放一般网络及回环端口；单次可用 `network_access` 覆盖 |
| `COMMANDCODEX_MAX_LOG_BYTES` | `10485760` (10 MiB) | 单个任务 `events.jsonl` / `stderr.log` 的最大字节上限 |
| `COMMANDCODEX_DEFAULT_WAIT_SECONDS` | `45` | Auto-Async 默认同步等待秒数 |
| `COMMANDCODEX_MAX_WAIT_SECONDS` | `55` | 单次 `wait_seconds` 上限（可配范围 `5..300`） |
| `COMMANDCODEX_MAX_BRIEF_CHARS` | `3000` | 返回给主脑的 `last_message` 最大字符数（完整全文用 `worker_inspect` 读取） |
| `COMMANDCODEX_EXECUTOR_CHARTER` | 内置精悍约束 | 新建会话首轮注入的执行官纪律铁律（防防御性过度编码/说教，传 `off` 可禁用） |
| `COMMANDCODEX_DEFAULT_TIMEOUT_SECONDS` | `900` | 单次任务硬超时秒数 |
| `COMMANDCODEX_DEFAULT_MODEL` | 空 | 可选默认模型覆盖 |
| `COMMANDCODEX_WORKERS_FILE` | `~/.commandcodex/workers.json` | 通用可配置 CLI Worker 清单路径 |
| `COMMANDCODEX_WORKERS_JSON` | 空 | 内联 JSON 数组形式声明额外 CLI Worker |

> **小技巧**：如果希望全局默认免沙箱/免审批放开权限，安装时传入环境变量即可：
> ```bash
> COMMANDCODEX_PERMISSION_MODE=bypass node scripts/install-agy.mjs
> ```

---

## v0.8 完成通知与实战验收

`worker_send(wait_seconds=0)` 返回运行态后，将返回的 `await_command` 原样交给 Antigravity：

```text
run_command(CommandLine: <await_command>, WaitMsBeforeAsync: 500,
            NotificationTimeoutSeconds: 300, BypassSandbox: false)
```

等待该后台任务完成通知即可；若通知窗口到期，查看同一后台任务的 stderr：phase/activity 改变时输出一行进度，静默时每 30s 一行，stdout 始终只输出终态 JSON。脚本只依赖 `node` 和共享宿主 `/tmp`，不访问 Standard Sandbox 无权读取的 home 目录。默认等 1800s；执行超时超过 1700s 时，`await_command` 自动带执行超时加 60s。心跳每 10s 更新，60s 过期退出 2（进程可能退出或休眠）；记录 5s 未出现退出 1；等待超时退出 124，作业可能仍在运行。底层文件监听附带 500ms 检查，不需要主模型盲设定时器。macOS 等环境请用 `COMMANDCODEX_WAIT_DIR` 指向双方实际共享的目录。

MCP progress 仅在当前请求存续时有效。send/review/wait 默认等待 `COMMANDCODEX_DEFAULT_WAIT_SECONDS=45`，还受 `COMMANDCODEX_MAX_WAIT_SECONDS=55` 限制（可配 5–300）；等待结束返回 running，不会取消作业。执行硬超时另由 `timeout_seconds` 控制（默认 900s）。

`worker_send/review/wait/status` 支持 `detail: "compact"`（默认）与 `"full"`；`summary.json` 保留完整 brief，`worker_inspect(section="summary")` 读取它。`turn_diff_stat` 使用本轮基线运行原生 Git；修改既有未跟踪文件时仅附提示，因未保存其修改前内容。`phase` 包含 preparing、thinking、editing、testing、executing、reconnecting、responding、finalizing；没有对应事件时可缺省。重连恢复后清除当前错误，保留 `reconnect_count`，不将恢复过的重连当致命失败。

`workspace-write` 下 `network_access` 为三态：`true` 显式开启、`false` 显式关闭（覆盖 CLI 配置和 extra_args）、省略则继承 CLI 配置；若 `COMMANDCODEX_WORKSPACE_NETWORK=true`，省略时默认开启。开启同时放行 `127.0.0.1` 监听与一般出站网络，文件写入仍限工作区，不是仅回环隔离；read-only 拒绝 true。此选项只由 Codex adapter 实现。

`worker_inspect(section="failed_commands")` 按需从已有 events 读取最近最多 10 条非零退出命令，每条输出尾部最多 1500 字符。`worker_session(action="get" | "history")` 的 `recent_trend` 展示最近最多 5 轮 completed/failed 的平均耗时、最后输入/未缓存输入/输出和加权缓存命中率；这是成本趋势，不是上下文窗口占用估算，不会自动重置会话。

`commandcodex watch --bell` 在 TTY 中于一轮结束时响铃，并显示本轮 diff stat / 缓存命中率；历史 usage 缓存到下一轮完成才刷新。`commandcodex doctor` 检查 waitDir 可写性、已安装插件版本与 hooks 文件。`commandcodex install [--permission-mode workspace-write]` 转发安装参数，先验证/安装插件再替换 CLI 链接；安装时显式设置的 HOME、WAIT_DIR、WORKSPACE_NETWORK、EXTRA_ARGS 和等待配置（均带 `COMMANDCODEX_` 前缀）会保存在 MCP 配置中。

`turn.patch` 跳过既有未跟踪文件并附注释（无修改前内容），避免反向应用删除用户原文件；tracked 和新建文件仍生成原生 Git patch。

AGY 验收三条铁律：

1. CSS/布局修改必须实际跑 Playwright 并目视核对渲染结果。
2. 依赖默认值必须核对本机 `.venv` 导入与二进制版本，不能只看源码推断。
3. HTTP/E2E 必须实际验证 `127.0.0.1` 服务；内存单测和类型检查不能代替。

内置 charter 要求手工源码编辑使用原生 `apply_patch`，禁止 Bash Python/Perl 字符串替换（批量生成/格式化除外），避免重复切片读取，并先探测本地 runtime/venv。charter 只在新会话注入，已有会话需明确发送这些规则。

## 零代码扩展其他 CLI Worker

通过 `~/.commandcodex/workers.json`（或 `COMMANDCODEX_WORKERS_JSON`）即可直接接入任意 CLI 工具，无需修改 TypeScript 代码：

```json
[
  {
    "name": "claude",
    "command": "claude",
    "args": ["-p", "--verbose", "--output-format", "stream-json"],
    "readOnlyArgs": ["--permission-mode", "plan"],
    "resumeArgs": ["--resume", "{{session_id}}"],
    "takeoverTemplate": "claude --resume {{session_id}}"
  }
]
```

如需深度定制事件解析或协议（例如接入 `codex app-server`），实现 [src/drivers/driver.ts](./src/drivers/driver.ts) 中的 `WorkerDriver` 接口并在 [src/drivers/registry.ts](./src/drivers/registry.ts) 注册即可复用全套 MCP、1:1 会话绑定、Git 证据采集与 Watch 看板。

内置解析 Claude Code 的 init、assistant text/thinking/Bash/文件编辑、usage 与 result 成败；其他 CLI 的事件格式不自动兼容。跨模型复核可串行执行：

```text
worker_send(worker="codex", conversation_id="pair", cwd="/repo", message="实现指定功能")
# 等上轮完成后，再由 Claude 做独立只读复核；AGY 裁决并回交 Codex 修复
worker_review(worker="claude", conversation_id="pair", cwd="/repo", fresh_session=true)
```

---

## License

[MIT](./LICENSE)
