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

**`commandcodex` v0.5 采用「1 对 1 粘性结对搭档」模型**：

- **1:1 对话级持久绑定（`agy conversation_id ⇄ codex session_id`）**：
  - 新开一个 `agy` 对话 → 首次调用自动新建一条 Codex Session，并持久化写入 `~/.commandcodex/bindings.json`（支持跨进程文件锁、严格 1:1 唯一性校验与损坏备份保护）。
  - 同一个 `agy` 对话里继续推进第 2、3、10、50 轮 → **全部自动 `codex exec resume` 续聊同一个搭档 Session**，完整保留上下文与 Prompt Cache（实测持续对话缓存命中率可达 90%+）。
  - 下次通过 `agy -c` / `agy -r` 回到旧对话 → **`SessionStart` Hook** 启动时自动提示已恢复的 1:1 绑定与上一轮进度，继续直接沿用原 Codex Session。
- **首轮结构化交底（`context_packet`）+ 改动边界提醒（`allowed_paths`）**：对话中途首次接入 Codex 时可通过 `context_packet` 一次性交齐目标、已拍板约束与验证命令（续聊不重复注入）；传入 `allowed_paths` 可自动标出越界文件 `unexpected_changed_files`。
- **分支基线评审 + 结构化裁决 + 推理钻取**：`worker_review` 支持 `base_ref`（解析 `merge-base` + 未提交改动）并输出校验后的 `review_result`（`APPROVE | REQUEST_CHANGES | INCOMPLETE` + `findings`）；支持按轮 `reasoning_effort`（`low | medium | high | xhigh`）与 `worker_inspect(section="reasoning")` 按需查看思考链。
- **零副作用回合基线 + 不可变每轮 Patch（`turn_diff`）**：每轮前通过只读 `git stash create` / `HEAD` 记录基线 SHA（不污染 `git stash list`），结束后持久化本轮 `turn.patch`，可用 `worker_inspect(section="turn_diff")` 或 `commandcodex diff <job_id>` 回看历史某轮独立改动。
- **MCP 实时进度推送 + HUD 多轮看板 + 累计缓存统计**：`worker_send` / `worker_review` / `worker_wait` 支持 MCP `notifications/progress` 节流推送；`commandcodex watch`、`history` 与 `sessions` 实时显示累计 Token 与加权缓存命中率；`history` 默认返回紧凑时间线保护主脑上下文。
- **`PreToolUse` + `SessionStart` 双 Hook 自动绑定 + 极薄抗变动适配**：支持 `inherit` / `read-only` / `workspace-write` / `bypass` 权限预设，兼容 `agy` CLI 与 Antigravity 2.0 IDE，并支持 `~/.commandcodex/workers.json` 零代码扩展其他 CLI。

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
| `COMMANDCODEX_MAX_LOG_BYTES` | `10485760` (10 MiB) | 单个任务 `events.jsonl` / `stderr.log` 的最大字节上限 |
| `COMMANDCODEX_DEFAULT_WAIT_SECONDS` | `45` | Auto-Async 默认同步等待秒数（上限 55s） |
| `COMMANDCODEX_DEFAULT_TIMEOUT_SECONDS` | `900` | 单次任务硬超时秒数 |
| `COMMANDCODEX_DEFAULT_MODEL` | 空 | 可选默认模型覆盖 |
| `COMMANDCODEX_WORKERS_FILE` | `~/.commandcodex/workers.json` | 通用可配置 CLI Worker 清单路径 |
| `COMMANDCODEX_WORKERS_JSON` | 空 | 内联 JSON 数组形式声明额外 CLI Worker |

> **小技巧**：如果希望全局默认免沙箱/免审批放开权限，安装时传入环境变量即可：
> ```bash
> COMMANDCODEX_PERMISSION_MODE=bypass node scripts/install-agy.mjs
> ```

---

## 零代码扩展其他 CLI Worker

通过 `~/.commandcodex/workers.json`（或 `COMMANDCODEX_WORKERS_JSON`）即可直接接入任意 CLI 工具，无需修改 TypeScript 代码：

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

如需深度定制事件解析或协议（例如接入 `codex app-server`），实现 [src/drivers/driver.ts](./src/drivers/driver.ts) 中的 `WorkerDriver` 接口并在 [src/drivers/registry.ts](./src/drivers/registry.ts) 注册即可复用全套 MCP、1:1 会话绑定、Git 证据采集与 Watch 看板。

---

## License

[MIT](./LICENSE)
