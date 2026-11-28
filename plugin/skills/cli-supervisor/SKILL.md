---
name: cli-supervisor
description: Collaborate serially with a persistent paired Codex CLI session through commandcodex, keeping Antigravity responsible for architecture and final verification.
---

# Antigravity ⇄ Codex CLI SOP

## 派工

1. 使用 worker_send，传当前 conversation_id、cwd、具体目标和 allowed_paths；这些边界相对 cwd，Git 仓库内的子目录共享互斥。
2. 首轮可传 context_packet（goal / decisions / constraints / files / verify_commands）；后续继续同一个绑定，只有明确需要全新上下文才传 new_session。
3. 跨只读回合恢复编辑时显式传 permission_mode:"workspace-write"。network_access:true 同时开启一般网络与回环，false 显式关闭；省略时沿用配置。
4. 要求原生 apply_patch 编辑源码；批量生成/格式化之外不用 Python/Perl 字符串替换。先探测本机 runtime/venv，再确定依赖默认值。

## 完成唤醒

收到 running 后，将 await_command 原样交给 run_command：
`WaitMsBeforeAsync:500, NotificationTimeoutSeconds:300, BypassSandbox:false`。
等待同一后台任务完成通知；通知窗口到期可查看它的 stderr 进度，不重复发 send，也不盲设定时器。
busy 错误中的 job_id / await_command 可直接接续。脚本依赖 node 与共享 /tmp，不依赖宿主 home 目录可读。
常规进度每 20s 一条，重连/收尾立即提示；stdout 仅有终态 JSON。等待超时不会取消作业。
MCP progress 只在当前请求期间有效。

## 结果与复核

- 默认 compact；需要全量时传 detail:"full"。worker_inspect 的 last_message、turn_diff、reasoning、failed_commands 用于定点查看；summary 是完整持久化摘要，diff 是实时工作区。
- worker_session(get/history).recent_trend 只用于观察成本、缓存与耗时；不自动重置会话。
- worker_review 可传 base_ref 做只读分支复核，fresh_session:true 用于冷会话盲审；AGY 判断 findings，继续通过 worker_send 修正。
- 同一问题连续失败 3 次时，停止继续空耗轮次，向用户总结具体阻塞并给出 `takeover_command`。
- 验收必须覆盖实际浏览器布局（Playwright + 目视）、本地 venv/二进制依赖，以及真实回环 HTTP/E2E；不能拿纯单测/类型检查冒充。

## 人工观察

`commandcodex watch --bell` 显示原位状态、本轮差量与缓存率；非 TTY 保持节制的普通日志。
`commandcodex doctor` 检查路径、驱动、插件版本和 hooks；本机路径可写不证明沙箱可读。
安装参数见 `commandcodex install --help`；完整 CLI/MCP 与环境配置见项目 README。
