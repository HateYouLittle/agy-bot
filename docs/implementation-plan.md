# `agy-bot` 开发实施方案：基于 `agy` CLI 的多 Bot、多渠道、可自进化 Agent 系统

## 1. 目标与背景

本项目以本地 **Antigravity CLI（`agy`）** 为核心推理与工具执行底座，构建一套类 **Nous Research Hermes Agent** 的常驻多 Bot 平台（`agy-bot`）：

1. **多 Bot 强隔离 + 共享资产池**：每个 Bot 拥有独立的灵魂人设（`SOUL.md`）、用户画像（`USER.md`）、长期记忆（`MEMORY.md` + SQLite FTS5）、工作区、技能（`SKILL.md`）、规则、MCP 工具与权限策略，默认完全屏蔽宿主机 `~/.gemini/config/`；同时支持维护全局公共技能/规则/MCP 池，由各 Bot 按白名单显式挂载。
2. **多渠道 IM 网关（首批标杆：飞书 IM）**：参考 `xmanrui/dsh-im` 的「统一语义核心 + 渠道原生适配」架构，单个 Bot 可绑定多个 IM 渠道实例；首期聚焦飞书原生体验（WSClient 长连接、Card Schema 2.0 流式回复与换卡定格、Live CoT / 步骤进度、审批与提问交互卡、`/m` 主菜单卡与原生 `/` 面板同步、核心命令、私聊/群聊 `@` 与话题隔离、图片/文件收发）。
3. **类 Hermes Agent 的分层自进化闭环**：
   - **在线层**：每个 Bot 挂载专属的本地 Memory & Evolution MCP Server（`memory_*`、`session_search`、`skill_list`、`skill_propose_*`、`rule_propose_update`、`artifact_send`）。
   - **离线反思层**：复杂任务结束后、定期整合或手动 `/evolve` 时触发后台 `agy -p --output-format json --json-schema` 反思任务。
   - **分层治理**：记忆层默认自动生效并纳入 Git 快照；技能与规则演化默认通过**飞书审批卡片**经人工确认后生效（支持按 Bot 切换为全自动 + 一键 `/rollback` 回滚）。
4. **控制面与可扩展性**：首期提供 `agy-bot` CLI + 配置文件 + 本地 HTTP/SSE 控制面 API（`127.0.0.1:18790`），为二期 Web 管理面板与更多 IM 渠道提供标准底座。

## 2. 总体架构

```
IM 渠道层 (飞书 WSClient 多实例 / 未来 Telegram, Slack, 企微...)
        │
        ▼
统一语义核心 & 路由层 (BotChannelRouter / TurnCoordinator / BusyDispatcher / CommandRouter)
        │
        ▼
多 Bot 编排 & 控制面 (BotRegistry / SharedPool / BotRuntimePool / ControlPlane HTTP+SSE)
        │
        ├──▶ Bot A (bots/bot-a/): agy acp (cwd=workspace) + Hermes MCP + state.db (FTS5) + Git
        └──▶ Bot B (bots/bot-b/): agy acp (cwd=workspace) + Hermes MCP + state.db (FTS5) + Git
```

## 3. 实施阶段

- **Phase 1**：TS 工程脚手架、Zod 配置、`BotRegistry`、`SharedPool`、`WorkspaceSync`、`GitVersioner`、`AcpClient`、`BotRuntimePool`、`HeadlessRunner`，及宿主机 `~/.gemini/config/` 隔离实测。
- **Phase 2**：`ChannelAdapter` 统一语义核心、路由与忙碌调度、飞书 WSClient、Card 2.0 流式卡片（串行队列 + 换卡定格 + 28000 字符代理对安全分段）、Live CoT 降级、`/m` 与核心命令、审批/提问卡、群聊 `@`/话题与多媒体收发。
- **Phase 3**：SQLite FTS5 `MemoryStore`、`MarkdownSync`、`TranscriptLogger`、`HermesMcpServer`、`PromptComposer`、`/memory` 与 `/skills`。
- **Phase 4**：`EvolutionEngine`、`ProposalManager`、飞书演化提案审批卡、`GitVersioner` 回滚、`/evolve` 与 `/rollback`。
- **Phase 5**：本地 HTTP/SSE Control Plane API、`agy-bot` 完整 CLI、文档与全量测试，并复用本机 Hermes 飞书测试应用完成真机联调准备。
