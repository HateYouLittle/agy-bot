# `agy-bot`

基于 **Antigravity CLI (`agy`)** 构建的**多 Bot、多 IM 渠道、类 Hermes Agent 自进化**智能体网关平台。

> 详细安装、飞书配置、后台常驻部署（`launchd` / `systemd`）、升级与排查见：[部署与运维指南](docs/DEPLOYMENT.md)

## 核心特性

1. **多 Bot 强隔离 + 可选公共资产池**
   - 每个 Bot 拥有独立根目录 `~/.agy-bot/bots/<bot-id>/`，内置独立 `SOUL.md`、`USER.md`、`MEMORY.md`、`state.db`（SQLite + FTS5）、`.agents/skills/`、`.agents/rules/` 与独立工作区 `workspace/`。
   - 默认**完全屏蔽宿主机 `~/.gemini/config/`**，避免跨 Bot 或与宿主机个人配置互相污染。
   - 支持在 `~/.agy-bot/shared/` 维护公共技能、规则与 MCP 池，由各 Bot 通过白名单按需挂载。

2. **统一语义核心 + 飞书原生体验（参考 `xmanrui/dsh-im`）**
   - 出站 WebSocket 长连接（`@larksuiteoapi/node-sdk`），无需公网 IP 或反向代理。
   - Card Schema 2.0 流式回复卡片：单写队列串行化、审批/提问中途自动换卡定格、28,000 字符 UTF-16 安全分段。
   - 工具执行审批卡、Agent 提问卡、`/m` 交互式主菜单卡、原生 `/` 命令面板同步、`message_cot` 思考过程展示（失败自动优雅降级）。
   - 支持私聊、群聊 `@机器人` 与话题隔离、图片及文件双向收发（严格遵循显式 `artifact_send` MCP 工具出站安全边界）。

3. **类 Hermes Agent 记忆与分层自进化**
   - **在线层**：每个 Bot 自动挂载专属 `hermes-memory` stdio MCP Server（`memory_read/upsert/delete/search`、`session_search`、`skill_list`、`skill_propose_create/patch`、`rule_propose_update`、`artifact_send`）。
   - **离线反思层**：复杂任务结束后或执行 `/evolve` 时，调用 `agy -p --output-format json --json-schema` 进行结构化反思，自动更新记忆并生成技能/规则提案。
   - **分层治理 + Git 回滚**：记忆变更自动落盘并 Git 提交；技能/规则演化默认通过飞书审批卡片确认后写入 `.agents/`，支持 `/rollback` 一键回退。

## 快速开始

```bash
npm install
npm run build
ln -sf "$(pwd)/dist/bin/agy-bot.js" ~/.local/bin/agy-bot

# 1. 打开全流程交互式引导控制台（同 hermes gateway setup 体验）
agy-bot setup          # 或直接运行 agy-bot / agy-bot gateway setup

# 2. 直接进入新建 Bot + 飞书扫码绑定向导
agy-bot new

# 3. 启动网关（后台运行可查看状态与零停机热加载）
agy-bot start          # 等价于 agy-bot gateway start
agy-bot status         # 等价于 agy-bot gateway status
agy-bot reload         # 等价于 agy-bot gateway reload
```

## 常用飞书斜杠命令

- `/m` / `/menu`：打开交互控制台菜单卡
- `/new [标题]`：开启新会话
- `/stop`：中止当前运行中的任务
- `/steer <指令>`：在任务执行过程中注入补充引导
- `/model` / `/effort` / `/permission`：查看或切换模型、推理等级、权限模式（自动持久化为 Bot 默认）
- `/approval [smart|turbo|strict]`（快捷 `/turbo`、`/smart`）：切换工具审批策略
- `/compact`：压缩总结当前会话并切换干净上下文
- `/history [N]`：查看最近历史消息（仅私聊）
- `/memory [关键词]`：查看或检索当前 Bot 专属长期记忆
- `/skills`：查看私有与挂载技能列表
- `/evolve`：手动触发后台反思与自进化
- `/rollback [序号|SHA]`：查看演化历史或回滚快照
- `/status` / `/help`：状态面板与命令帮助
- `/usage`：查看当前 Antigravity 订阅额度与刷新时间
