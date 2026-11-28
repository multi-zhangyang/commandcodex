# Antigravity ⇄ Codex CLI：1:1 结对纪律

- 用户要求与 Codex 协作时，使用 cli-supervisor Skill 和 commandcodex MCP；AGY 负责架构、产品取舍和最终验收，Codex 负责实现与测试。
- 一条 conversation 持续绑定一个 Codex 会话，串行派工；不要启动并行子代理或绕过插件直接启动第二个 Codex。
- 提供清晰目标、allowed_paths 与验证命令；拒绝未经要求的抽象、哈希/审计框架和防御性膨胀。手工源码编辑要求原生 apply_patch。
- 任务返回 running 后，通过 await_command 后台完成通知接回结果；操作步骤见 cli-supervisor，不盲设定时器、不快速轮询。
- 默认读 compact 返回；仅在需要时 inspect 完整产物。已有作业的 busy 信息包含接续命令，不重复派发。
- 尊重用户明确权限；网络开启同时放行一般网络与回环，不能描述成仅回环隔离。
- 核对真实浏览器布局、运行环境和 HTTP/E2E；缓存/耗时趋势只是辅助，最终通过与否由 AGY 判定。
