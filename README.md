<div align="center">
  <a href="https://github.com/multi-zhangyang/commandcodex">
    <img src="./docs/assets/banner.svg" alt="commandcodex — Antigravity ⇄ Codex CLI 1:1 Persistent Pairing" width="100%" />
  </a>

  <br />
  <br />

  <p>
    <strong>让 Antigravity (AGY) 掌舵架构、UI 视觉与真机终验，1:1 绑定持久 Codex CLI 会话专攻多文件实现与批跑测试。</strong>
  </p>
  <p>
    极薄适配层 · 97–99% 跨轮缓存复用 · 零轮询后台唤醒 · 跨重启独立保活 · 原生 Git 证据审计 · 多模态看图施工
  </p>

  <p>
    <a href="https://github.com/multi-zhangyang/commandcodex/releases/tag/v2.0.0">
      <img src="https://img.shields.io/badge/release-v2.0.0-0EA5E9?style=flat-square&logo=github" alt="Release v2.0.0" />
    </a>
    <img src="https://img.shields.io/badge/node-%3E%3D22-22C55E?style=flat-square&logo=node.js&logoColor=white" alt="Node >= 22" />
    <img src="https://img.shields.io/badge/tests-295%20passing-10B981?style=flat-square" alt="295 tests passing" />
    <img src="https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20WSL-64748B?style=flat-square" alt="Linux | macOS | WSL" />
    <a href="./LICENSE">
      <img src="https://img.shields.io/badge/license-MIT-F59E0B?style=flat-square" alt="MIT License" />
    </a>
    <a href="https://linux.do/">
      <img src="https://img.shields.io/badge/community-LINUX%20DO-6366F1?style=flat-square" alt="LINUX DO" />
    </a>
  </p>

  <p>
    <a href="#-一键让-agent-自动安装推荐">一键 AI 安装</a> ·
    <a href="#-为什么用-commandcodex">核心痛点</a> ·
    <a href="#-核心能力一览">特性矩阵</a> ·
    <a href="#-真实全栈高压实战表现">实战数据</a> ·
    <a href="#-系统架构与协作闭环">架构与工作流</a> ·
    <a href="#-mcp-工具全览7-个核心工具">MCP 工具</a> ·
    <a href="#-终端-cli-与人工旁路观察">CLI 观察</a> ·
    <a href="#-配置与权限参考">配置参考</a> ·
    <a href="#-友链">友链</a>
  </p>
</div>

---

## ⚡ 一键让 Agent 自动安装（推荐）

> **零手工折腾**：直接把下面任意一段 Prompt 复制发给你本机的 **Antigravity CLI (`agy`)**，它会自己检查前置环境、拉取仓库、构建并跑通全部 295 项测试、严格校验并安装插件与 CLI 软链，最后运行 `commandcodex doctor` 给你出体检报告。

### 中文版 Prompt（复制直接发给 `agy`）

```text
请帮我部署并安装开源项目 commandcodex（https://github.com/multi-zhangyang/commandcodex.git）到本机的 Antigravity CLI（agy）：
1. 检查前置环境：确认 Node.js >= 22、git、agy CLI 以及 codex CLI（或其他外部 Worker CLI）均可用。
2. 若 ~/.local/share/commandcodex 不存在，克隆 https://github.com/multi-zhangyang/commandcodex.git 到该目录；若已存在，进入目录执行 git pull --ff-only 拉取最新代码。
3. 在仓库目录执行 npm ci && npm test，确认 TypeScript 构建与全部测试通过。
4. 执行 npm run install:agy（默认 permission-mode=inherit，完整尊重 ~/.codex/config.toml，不擅自降配；如需写入 ~/.gemini 和 ~/.local/bin 请申请必要权限），严格校验并安装 Antigravity 插件与 ~/.local/bin/commandcodex 软链。
5. 运行 commandcodex doctor 核对 repo_version 与 plugin_version 一致、hooks 已就位、codex 驱动与本地配置健康。
6. 完成后提醒我重开/重载一次 agy 会话使插件生效，并给出用 worker_review 和 commandcodex watch 做首次试跑的示例。
```

### English Prompt (Copy & paste into your `agy` session)

```text
Please install and configure commandcodex (https://github.com/multi-zhangyang/commandcodex.git) for my local Antigravity CLI (agy):
1. Verify prerequisites: Node.js >= 22, git, `agy` CLI, and `codex` CLI (or another target worker CLI) are available.
2. Clone https://github.com/multi-zhangyang/commandcodex.git into ~/.local/share/commandcodex (or run `git pull --ff-only` if it already exists).
3. Inside ~/.local/share/commandcodex, run `npm ci && npm test` and verify the build and full test suite pass.
4. Run `npm run install:agy` (keeps default `permission-mode=inherit`, respecting ~/.codex/config.toml without silent downgrades) to strictly validate and install the Antigravity plugin plus the `~/.local/bin/commandcodex` symlink.
5. Run `commandcodex doctor` to confirm `plugin_version_match: true`, hooks installed, and the Codex driver healthy.
6. Remind me to restart/reload my `agy` session to load the plugin, and show a quick smoke-test example using `worker_review` and `commandcodex watch`.
```

<details>
<summary><strong>或者：手动克隆与安装命令（展开查看选项）</strong></summary>

需要 **Node.js ≥ 22**、**Git**、已配置好的 **`agy`** 与 **`codex`**。面向 **Linux / macOS / WSL**（原生 Windows 尚未验证）。

```bash
git clone https://github.com/multi-zhangyang/commandcodex.git ~/.local/share/commandcodex
cd ~/.local/share/commandcodex
npm ci && npm test
npm run install:agy
commandcodex doctor
```

支持在安装时显式定制参数（查看全部选项：`commandcodex install --help`）：

```bash
commandcodex install                             # 默认 inherit，直接沿用 ~/.codex/config.toml
commandcodex install --permission-mode bypass    # 在插件侧显式开启 full access
commandcodex install --permission-mode workspace-write
commandcodex install --mcp-only                  # 仅注册 MCP，不安装 hooks / rules / skill
commandcodex install --skip-validate             # 跳过 agy plugin validate --strict
```

> 安装器会先执行 `agy plugin validate --strict`，通过后再替换 `~/.local/bin/commandcodex` 软链；拒绝从 `npx` 临时缓存目录安装。安装目录与 Node 路径需长期保留，安装后重开 `agy` 会话即可生效。

</details>

---

## 🎯 为什么用 `commandcodex`？

当你想让两个顶尖 Coding Agent 协同干重活——**让 Antigravity 管全局设计、UI 审美与终验，让 Codex CLI 啃多文件重构、底层算法和大批量单测**——直接裸跑子 CLI 或上多代理蜂群，往往会撞上一连串工程暗坑：

| 痛点维度 | 裸调子 CLI / 多代理蜂群常见翻车 | `commandcodex` 1:1 持久结对方案 |
| :--- | :--- | :--- |
| **会话连续性与成本** | 每次重新拉起子进程，反复全仓重读，上下文断裂且 token 爆炸 | **1:1 会话绑定**：一条 AGY 对话持久绑定同一 `session_id`（`agy -c` / `-r` 自动恢复），实测 **97%–99% 缓存命中** |
| **主控上下文隔离** | 把子代理满屏思维链、构建日志和脏文件列表倒进主控对话 | **黑盒思考 + 块安全截断**：`reasoning` 只落盘不进主控；默认 `detail: "compact"` + **6000 字符 Markdown 块安全截断** + `worker_inspect(offset=...)` 无限分页续读 |
| **长任务等待与抗重启** | 轮询空转烧 token；宿主一重启，跑了 20 分钟的子任务直接断掉 | **零轮询唤醒 + 阶段里程碑**：`/tmp` 跨 PID namespace `wait.mjs` 后台唤醒（`verifying` 里程碑、`files=N`、`same cmd Xm` / `repeated xN` / `timeout in Xm` 预警）；**per-job `_runner` 独立进程**跨宿主/MCP 重启存活 |
| **反惰性与反偷懒治理** | 改一半停工问“是否继续”、遇错打太极、乱改范围外文件、套 `bwrap` 假构建 | **每轮硬契约 + 双层审计**：`acceptance_criteria` / `verify_commands` / `on_failure` 钉死闭环；原生 Git `allowed_paths` 审计 + `isolated_bwrap_run_detected` 后置告警 |
| **前端视觉盲区** | 纯文本盲改 UI 导致叠层、裁切、深色主题残留白底 | **多模态看图施工**：`images` 直传 Codex `--image=`，配合前端多断点前置自检与 AGY Playwright 截屏终验 |
| **配置尊重与抗变动** | 擅自降权限、降思考强度，或重度耦合 CLI 私有内部状态一升级就崩 | **极薄适配 + 全量继承**：只调用 `codex exec --json -` / `exec resume --json`；默认 `inherit` 零擅自降配 |

---

## ✨ 核心能力一览

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🔗 1:1 持久绑定 &amp; 无感续接</h3>
      <code>PreToolUse</code> hook 自动注入当前 <code>conversation_id</code>，首轮自动建会话并绑定，后续自动 <code>resume</code> 同一线程；宿主重开时 <code>SessionStart</code> 自动带出进行中作业的 <code>await_command</code> 或终态 <code>last-message.md</code> 路径，即使在子目录执行也按 Git 仓库根目录互斥。
    </td>
    <td width="50%" valign="top">
      <h3>⚡ 零轮询后台唤醒 &amp; 独立 Runner</h3>
      中大型任务传 <code>async: true</code> 立即返回 <code>await_command</code>，交给宿主后台任务等待终态通知，彻底告别盲轮询与定时重试。每个作业默认运行在独立 <code>_runner</code> 进程（<code>COMMANDCODEX_DETACH_JOBS=true</code>），宿主/MCP 短暂重启不中断执行。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🔍 原生 Git 证据 &amp; <code>bwrap</code> 假构建拦截</h3>
      使用原生 <code>git stash create</code> / <code>git diff</code> / <code>git check-ignore</code> 零全仓哈希生成本轮 <code>turn_changed_files</code>、不可变 <code>turn.patch</code> 与 <code>unexpected_changed_files</code>。明确放行正常构建生成的 <code>.gitignore</code> 产物，并对只读/tmpfs/overlay <code>bwrap</code> 隔离执行发出 <code>warnings: ["isolated_bwrap_run_detected"]</code> 告警。
    </td>
    <td width="50%" valign="top">
      <h3>📋 每轮硬验收契约 &amp; 对抗式复核</h3>
      首轮支持 <code>context_packet</code> 注入架构决策与本地工具链避坑清单；每轮支持 <code>acceptance_criteria</code>、<code>verify_commands</code>、<code>on_failure</code>（<code>diagnose_and_fix</code> / <code>report</code>）锁死闭环；<code>worker_review</code> 提供只读对抗式审查并返回强校验 JSON 裁决（<code>APPROVE</code> / <code>REQUEST_CHANGES</code> / <code>INCOMPLETE</code>）。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🖼️ 多模态看图施工</h3>
      <code>worker_send</code> 与 <code>worker_review</code> 均支持 <code>images: [...]</code>，自动校验并透传 Codex 原生 <code>--image=</code>，把 Playwright 实测截图或设计稿直接交给 Codex 对照修改，告别纯文字盲写前端样式。
    </td>
    <td width="50%" valign="top">
      <h3>🧩 极薄内核 &amp; 通用 Worker 扩展</h3>
      核心编排与具体 CLI 完全解耦：内置 <code>CodexExecDriver</code> 仅依赖最稳定的 <code>exec --json</code> 表面；同时可通过 <code>~/.commandcodex/workers.json</code> 零代码接入其他支持 stdin Prompt 的外部 CLI Worker。
    </td>
  </tr>
</table>

---

## 📊 真实全栈高压实战表现

以下指标来自真实全栈项目（TypeScript / Next.js / React / Vite / Three.js / SQLite FTS5 / Python / 本地 ONNX GPU / ROS 2 / MuJoCo）的连续多轮实测记录：

| 实战场景 | 连续轮次 | 累计输入 Tokens | 缓存命中率 | 越界文件数 | 交付结果 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **24 轮 10 小时全栈记忆引擎 + 本地 GPU 消融马拉松**（108 文件，203 次改动，跨两天零失联） | 24 轮同一会话 | 321.41M | **97.10%**（312.09M） | **0** | **22 完成 / 2 硬超时无缝续接**（最长单轮 49m 07s，0 崩溃） |
| **全栈 Stage 3 重构 + 仿真核心算法 + 二进制 3D 流式导出**（50 文件 `+3,681 / -734` 行） | 5 轮同一会话 | 37.20M | **97.64%**（36.32M） | **0** | **5/5 闭环交付**（最长单轮 37m 41s 异步唤醒零掉线） |
| **长程物理仿真消融与算法迭代**（24 文件，50+ 轮真机物理仿真闭环） | 10 轮同一会话 | 119M | **99.2%**（118M） | **0** | 跨里程碑上下文无损衔接，流断自动重连恢复 |

---

## 🏗️ 系统架构与协作闭环

```mermaid
flowchart TB
    User["开发者 (Linux / macOS / WSL)"] -->|"定方向 / 拍板验收"| AGY["Antigravity CLI (agy)<br/>架构 · 视觉 · 最终验收"]
    User -.->|"旁路终端实时围观"| Watch["commandcodex watch --bell<br/>HUD + 思考摘要 + 差量统计"]
    User -.->|"必要时人工接管"| Takeover["codex resume &lt;session_id&gt;"]

    subgraph Plugin["Antigravity Plugin (plugin/)"]
        Hooks["PreToolUse / SessionStart Hooks<br/>自动注入 conversation_id &amp; 重启恢复"]
        Rules["rules/AGENTS.md &amp; skills/cli-supervisor<br/>主从分工 · 波次粒度 · 防污染纪律"]
    end

    AGY --- Plugin
    AGY <-->|"MCP Stdio (7 Tools)"| MCP["commandcodex MCP Server"]
    MCP --> JM["JobManager<br/>1:1 绑定 · 仓根锁 · 每轮契约 · Git 审计"]
    JM --> Runner["Detached _runner 进程<br/>跨宿主重启保活 · 进程组清理"]
    Runner --> Driver["CodexExecDriver / GenericExecDriver<br/>codex exec [--json] / resume"]
    Runner --> Store["RunStore (~/.commandcodex/runs/)<br/>meta · events · reasoning · turn.patch · summary"]
    Runner --> Bridge["WaitBridge (/tmp/commandcodex-&lt;uid&gt;/wait.mjs)<br/>跨沙箱文件心跳 · verifying/卡死预警 · 终态 JSON"]
    Bridge -.->|"后台完成通知 (零轮询)"| AGY
    Store -.->|"fs.watch 实时流"| Watch
```

### 一轮典型协作长什么样？

```text
# 1. AGY 派发中大型任务（默认继承 ~/.codex/config.toml，async: true 立刻返回）
worker_send(
  cwd="/repo/apps/web",
  allowed_paths=["src/features/editor", "test/editor.test.ts"],
  context_packet={
    "goal": "重构编辑器状态机并补齐回归测试",
    "constraints": ["离线环境勿调 pnpm，直调 ./node_modules/.bin/vitest", "临时目录用 TMPDIR=/tmp"]
  },
  acceptance_criteria=["全部 editor 单测通过", "无未授权文件改动"],
  verify_commands=["./node_modules/.bin/vitest run test/editor.test.ts", "npm run build"],
  on_failure="diagnose_and_fix",
  async=true
)

# 2. 收到 running 后，将返回的 await_command 原样交给后台任务等待完成直达唤醒（省略 NotificationTimeoutSeconds，无定时打扰）
run_command(
  CommandLine="node /tmp/commandcodex-1000/wait.mjs 20261205-114841-6fb2f7",
  WaitMsBeforeAsync=500, BypassSandbox=false
)
# stderr 每 60s 吐 1 行极简活性心跳，进入 verify_commands 时即时播报里程碑，不污染 AGY 上下文：
#   [commandcodex] 90s phase=thinking thinking
#   [hb] 150s thinking (idle 12s)
#   [commandcodex] 215s phase=verifying files=4 verifying (1/2): ./node_modules/.bin/vitest run ...
#   [hb] 275s verifying verify=1/2 files=4 (idle 18s)
# 完成后 stdout 一次性吐出终态 compact JSON（超 4 KB 自动紧凑输出防宿主截断），自动唤醒 AGY 验收！

# 3. 按需做只读对抗式复核（复用同一会话省 token，或 fresh_session=true 冷盲审）
worker_review(cwd="/repo/apps/web", mode="adversarial", base_ref="main", async=true)
```

> **分工最佳实践（已内置进 `cli-supervisor` Skill）**
> - **甜点波次**：单轮聚焦 1–2 个强耦合子目标、4–8 个文件（约 5–15 分钟），避免把多个松耦合问题硬塞一轮。
> - **AGY 自做阈值**：≤50 行、1–2 个文件的精准小修（如漏 import、几行 CSS、真机联调微调）直接由 AGY 本地修改并提交，下一轮 `Workspace sync note` 自动把变动/已提交文件名同步给 Codex，不付多分钟推理前摇。
> - **最终验收**：AGY 负责真实浏览器（Playwright + 目视）、真实回环 HTTP/E2E 与真实本地依赖探测，不轻信纯单测口头汇报。

---

## 🧰 MCP 工具全览（7 个核心工具）

| 工具 | 核心用途与关键参数 |
| :--- | :--- |
| **`worker_send`** | 主派工入口：自动建链/续聊；支持 `async`、`timeout_seconds`、`idle_timeout_seconds`、`allowed_paths`、`images`（截图直传 `--image=`）、首轮 `context_packet`、每轮 `acceptance_criteria` / `verify_commands` / `on_failure`、`new_session`、可选 `model` / `reasoning_effort` / `permission_mode` |
| **`worker_review`** | 只读复核（默认 `adversarial` 对抗式审查）：支持 `base_ref`（锁定分支提交 + 脏工作区）、`images`、`fresh_session: true`（冷盲审），返回强校验 JSON 裁决 `APPROVE` / `REQUEST_CHANGES` / `INCOMPLETE` |
| **`worker_wait`** | 有界同步等待（省略 `job_id` 自动追踪当前会话最近一轮） |
| **`worker_status`** | 非阻塞查看即时状态、`phase`、`idle_seconds`、`reconnect_count`、`warnings` 与 `await_command`；省略 `job_id` 返回绑定摘要与精简历史列表 |
| **`worker_cancel`** | 按进程组（PGID）优雅/强制终止运行中作业与独立 `_runner` 并释放锁 |
| **`worker_session`** | `get` / `reset` / `bind` / `list` / `history` 管理 1:1 绑定；`get` 与 `history` 附带最近 5 轮成本与耗时趋势 |
| **`worker_inspect`** | 按需定点分页读取磁盘产物（受 `conversation_id` 会话隔离保护）：`summary`、`last_message`、`reasoning`、`turn_diff`、`events`、`stderr`、`prompt`、`diff`（实时工作区）、`failed_commands`（最近最多 20 条失败命令 × 4000 字符尾）；支持 `offset` 无限分页与 `max_chars` 最高 `200000` |

<details>
<summary><strong>返回体细节、用量口径与 <code>wait.mjs</code> 退出码约定</strong></summary>

- **精简返回体（`detail: "compact"`，默认）**：省略全仓无关脏文件列表、已完成作业命令明细等冗余元数据，**不压缩任何对话上下文**；需全量字段时传 `detail: "full"`。启动回包、终态 compact JSON 与 `history` 均透出生效 `model`；跨模型续聊提示归入 `warnings: ["model_mismatch_on_resume"]`，不污染 `errors` / `last_error`。`last_message` 默认上限 `6000` 字符并按 Markdown 代码块/表格/段落与 UTF-16 代理对安全边界切分；被截断时支持通过 `worker_inspect(job_id, section='last_message', offset=..., max_chars=200000)` 无限分页读取（返回含 `total_chars` / `next_offset`，并附 `last_message_file` 绝对路径）。
- **诚实用量口径**：Codex 的 `session_usage` 为会话累计；`turn_usage` 仅在紧邻基线有效且满足单调性与 `cached <= input` 时计算本轮增量；超时缺 usage、手动 `bind` 或基线异常时诚实省略 `turn_usage`，同时给出 `turn_usage_unavailable_reason` 与跨轮参考 `usage_delta_since_last_recorded`（及 `usage_delta_since_job_id`）；`usage` 保留原始兼容值。
- **Git 审计与 `bwrap` 告警**：
  - `removed_untracked_files` 标记清理原有未跟踪文件，不触发越界；
  - `edited_ignored_files` 仅针对手工编辑事件补报忽略文件并参与 `allowed_paths` 校验（正常构建生成的 `.gitignore` 产物不触发越界），且内容不进入 `turn.patch`；
  - 若检测到只读/tmpfs/overlay `bwrap` 隔离执行，返回体附带 `warnings: ["isolated_bwrap_run_detected"]` 及核对真实构建产物的 `hint`（持久化在 `meta.json`，跨长日志与崩溃恢复不丢失）。
- **`wait.mjs` 退出码**：
  - `0`：取得终态（stdout 一次性输出 compact JSON，具体成败看 `status`）
  - `1`：作业记录缺失或读取异常
  - `2`：supervisor/runner 心跳失活（跨 PID namespace 文件心跳判定）
  - `124`：手工 `--timeout <正秒数>` 等待超时（不取消后台作业，默认无等待上限）

</details>

---

## 🖥️ 终端 CLI 与人工旁路观察

AGY 保持干净黑盒的同时，开发者随时可在另一块终端分屏实时围观 Codex 的全部动作、思考摘要、命令输出与缓存命中率：

```bash
commandcodex watch [job_id] [--conversation ID] [--once] [--bell]   # 分屏彩色实时追踪（TTY 原位状态 + 完成响铃）
commandcodex takeover [job_id] [--conversation ID]                  # 打印安全人工接管命令（运行中会拒绝）
commandcodex history [--conversation ID] [--limit N] [--offset N] [--json]
commandcodex diff <job_id>                                          # 查看某轮不可变 turn.patch
commandcodex sessions                                               # 列出全部 1:1 会话绑定与累计用量
commandcodex list [limit]                                           # 列出最近作业
commandcodex gc [--keep N] [--days D] [--dry-run]                   # 清理旧运行产物（严格保护运行中与绑定作业，绑定损坏时拒删）
commandcodex doctor                                                 # 一键体检 Node / Codex / agy / 插件版本 / hooks / config.toml
```

示例 `commandcodex watch` 旁路输出：

```text
Watching job 20261205-114841-6fb2f7 (codex/review, turn 1) in /repo/commandcodex
[hud] session=01a24451... turn=1 permission=read-only effort=default phase=thinking reconnects=0 tokens=1835532 (in=1811677, out=23855) cache=92.3%
[thinking] Checking shell wrapper tokenization and bwrap option arities...
[cmd] npm test -> exit 0
[completed] job=20261205-114841-6fb2f7 duration=329510ms exit=0
Turn cache: 92.3%
Takeover command: cd /repo/commandcodex && codex resume 01a24451-8216-78b1-a922-30c89dc8e764
```

---

## ⚙️ 配置与权限参考

### 权限模式（4 档清晰语义）

| 模式 | 行为说明 | 适用场景 |
| :--- | :--- | :--- |
| **`inherit`（默认）** | 完整尊重本机 `~/.codex/config.toml`（例如你已配好的 `danger-full-access` / 模型 / 思考强度），并在 `worker_review` 后自动恢复续聊沙箱，零擅自降配 | **日常主力推荐** |
| **`workspace-write`** | 写入限定在工作区内；`network_access` 支持三态（`true` 同时放行一般网络与 `127.0.0.1` 回环 / `false` 显式关网 / 省略沿用 CLI 或环境默认） | 需沙箱写入边界隔离的项目 |
| **`read-only`** | 严格只读（`worker_review` 强制使用），拒绝 `network_access: true` 及不安全的 `extra_args` | 代码审查与只读诊断 |
| **`bypass`** | 插件侧显式开启 full access（`--dangerously-bypass-approvals-and-sandbox`） | 本机未配默认 full access 但需显式放开时 |

<details>
<summary><strong>完整环境变量列表（点击展开）</strong></summary>

| 环境变量 | 默认值 / 说明 |
| :--- | :--- |
| `COMMANDCODEX_HOME` | `~/.commandcodex`，存放绑定与运行产物 |
| `COMMANDCODEX_CODEX_BIN` | `codex`（可覆盖为绝对路径） |
| `COMMANDCODEX_PERMISSION_MODE` | `inherit`；可选 `read-only` / `workspace-write` / `bypass` |
| `COMMANDCODEX_WORKSPACE_NETWORK` | `false`；设 `true` 时 `workspace-write` 默认开启网络 |
| `COMMANDCODEX_WAIT_DIR` | POSIX 默认 `/tmp/commandcodex-<uid>`；可指定宿主与沙箱共享目录 |
| `COMMANDCODEX_DEFAULT_WAIT_SECONDS` | `45`，同步等待默认秒数 |
| `COMMANDCODEX_MAX_WAIT_SECONDS` | `55`，同步等待上限（可配 `5–300`） |
| `COMMANDCODEX_DEFAULT_TIMEOUT_SECONDS` | `3600`，作业墙钟超时上限；`0` 关闭 |
| `COMMANDCODEX_DEFAULT_IDLE_TIMEOUT_SECONDS` | `0`（默认关闭）；正值（`10–86400`）启用连续静默自动终止 |
| `COMMANDCODEX_MAX_BRIEF_CHARS` | `6000`，最终回复摘要上限（可配 `500–50000`，按 Markdown 代码块/表格/段落边界安全切分） |
| `COMMANDCODEX_DETACH_JOBS` | `true`；独立 per-job `_runner` 进程存活，设 `false` 时随 MCP 退出取消 |
| `COMMANDCODEX_MAX_LOG_BYTES` | `52428800`（50 MiB），每个事件/stderr 日志上限（`events.jsonl` 另保留 256 KiB 关键终态事件保底配额） |
| `COMMANDCODEX_DEFAULT_MODEL` | 不覆盖 CLI 默认模型 |
| `COMMANDCODEX_EXTRA_ARGS` | 额外 CLI 透传参数，推荐 JSON 数组 |
| `COMMANDCODEX_EXECUTOR_CHARTER` | 首轮执行宪章（严守规格、禁半途停工、禁打太极、原生 `apply_patch`、放行构建产物并禁只读 `bwrap` 套壳）；设 `off` 可关闭 |
| `COMMANDCODEX_BINDINGS_FILE` / `COMMANDCODEX_RUNS_DIR` | 分别覆盖默认绑定文件与运行目录 |
| `COMMANDCODEX_WORKERS_FILE` / `COMMANDCODEX_WORKERS_JSON` | 配置 `~/.commandcodex/workers.json` 或内联 JSON 接入自定义外部 CLI Worker |

> 安装时显式设置的环境变量会被持久化写入插件 `mcp_config.json`（路径型变量自动解析为绝对路径）。

</details>

---

## ❓ 常见问题（FAQ）

<details>
<summary><strong>为什么 AGY 侧看不到 Codex 完整的实时思考（thinking）过程？</strong></summary>

这是刻意设计：**上下文强隔离**是 `commandcodex` 的核心原则。Codex 的 `reasoning` 全量持久化在每次运行的 `reasoning.md`，不会喂入 AGY 主对话，避免白耗主控上下文或把防御式废话带偏 AGY。
- 后台 `wait.mjs` 每 60s 只吐一行 `[hb] 211s thinking (idle 15s)`，进入 `verify_commands` 时播报 `phase=verifying` 与 `files=N`，长命令/重复循环/临近超时给出 `same cmd Xm` / `repeated xN` / `timeout in Xm` 预警，绝不泄露思考正文；
- 人类想实时围观思考摘要，开一个终端跑 `commandcodex watch` 即可；
- AGY 事后真要排查细节，随时按需调 `worker_inspect(job_id, section="reasoning", offset=0)` 分页读取。

</details>

<details>
<summary><strong>宿主 AGY 重启后，正在跑的长任务会中断吗？</strong></summary>

不会。默认启用 `COMMANDCODEX_DETACH_JOBS=true`，每个作业在独立的 `_runner` 进程中运行。宿主/MCP 短暂重启后，新会话触发 `SessionStart` hook 会直接带出进行中作业的 `await_command`（或已完成作业的 `last-message.md`），也可随时通过 `worker_status` / `worker_wait` 无缝重新附着。

</details>

<details>
<summary><strong><code>allowed_paths</code> 会强制拦截 Codex 写文件吗？</strong></summary>

不会。`allowed_paths` 是基于原生 Git 快照与编辑事件的**事后审计护栏**，会把范围外改动精准报告在 `git_evidence.unexpected_changed_files` 并给出只读 diff 对比命令，绝不擅自回滚用户或 Worker 的文件。需要内核级写入隔离时，请使用 `permission_mode: "workspace-write"` 或 `"read-only"`。

</details>

---

## 🛠️ 开发与验证

```bash
npm ci
npm run build && npm run build:test && npm test
agy plugin validate plugin --strict
```

发布打包由 `prepack` 自动触发 `npm run build`。

## 🤝 友链

- **[LINUX DO](https://linux.do/)** — 新的理想型社区

---

<div align="center">
  <img src="./plugin/assets/logo.svg" alt="commandcodex" width="36" height="36" />
  <br />
  <sub>Released under the <a href="./LICENSE">MIT License</a> · Built for Antigravity ⇄ Codex CLI 1:1 Pairing</sub>
</div>
