<div align="center">

# `agy-bot`

**把官方 Google Antigravity CLI (`agy`) 变成你的 7×24 小时多 Bot、多 IM 自进化 AI 团队。**

原生 `agy acp` · 多 Bot 强隔离 · 飞书 Card 2.0 + 实时 CoT · 微信/Telegram 免公网长轮询 · 轻量 Web 控制台 · 外部 Webhook · 共享大脑 `acp-proxy` · 类 Hermes 记忆与自进化 · 原生 Cron & 额度预警

[English](./README.md) | **简体中文** | [更新日志](./CHANGELOG.md) | [部署与运维指南](./docs/DEPLOYMENT.md) | [安全与权限边界](./docs/SECURITY_AND_PERMISSIONS.md) | [贡献指南](./CONTRIBUTING.md)

[![npm](https://img.shields.io/npm/v/agy-bot)](https://www.npmjs.com/package/agy-bot)
[![Release](https://img.shields.io/github/v/release/HateYouLittle/agy-bot)](https://github.com/HateYouLittle/agy-bot/releases)
[![CI](https://github.com/HateYouLittle/agy-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/HateYouLittle/agy-bot/actions/workflows/ci.yml)
[![Node.js >=22.13](https://img.shields.io/badge/node.js-%3E%3D22.13-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-ESM-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

</div>

> **100% 官方 `agy` 接口 · ToS 友好设计**
> `agy-bot` 仅通过未修改的官方 Antigravity CLI 接口（`agy acp`、`agy -p --output-format json`、`agy usage --json`）运行，本地控制面默认仅监听 `127.0.0.1`，零 OAuth 凭证窃取、零二进制魔改、不暴露外部反代。

---

## 飞书实机截图

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>订阅额度监控面板（<code>/usage</code>）</strong><br />
      飞书原生 Card 2.0 多池额度面板，带刷新倒计时与原地一键刷新。<br /><br />
      <img src="./docs/images/feishu-usage-card.png" alt="飞书 /usage 订阅额度面板" />
    </td>
    <td width="50%" valign="top">
      <strong>自进化提案审批卡（<code>/evolve</code>）</strong><br />
      Diff 预览、提炼依据、一键审批生效，并自动生成 Git 快照支持 <code>/rollback</code>。<br /><br />
      <img src="./docs/images/feishu-evolution-card.png" alt="飞书自进化提案审批卡" />
    </td>
  </tr>
</table>

<p align="center">
  <strong>本地 Web Console 2.0（<code>127.0.0.1:18790</code>）</strong><br />
  免打包单文件控制台，集成 SSE 实时日志、多池额度监控、记忆 CRUD、Cron 编辑器与自进化回滚。<br /><br />
  <img src="./docs/images/web-console-2.png" alt="agy-bot Web Console 2.0 控制台" width="100%" />
</p>

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>飞书 Card 2.0 流式输出与表格实录</strong><br />
      思考态 + 卡内 <code>■ 停止</code> 按钮 → 流式出字 → 表格排版与页脚耗时/工具/模型统计。<br /><br />
      <img src="./docs/images/feishu-stream-demo.gif" alt="飞书 Card 2.0 流式输出动图" />
    </td>
    <td width="50%" valign="top">
      <strong>交互控制菜单（<code>/m</code>）</strong><br />
      新会话、停止、压缩、反思进化、模型/思考强度/模式与持久化审批策略一卡搞定。<br /><br />
      <img src="./docs/images/feishu-menu-card.png" alt="飞书 /m 交互控制台卡片" />
    </td>
  </tr>
</table>

<p align="center">
  <strong>长期记忆健康度体检（<code>/memory stats</code>）</strong><br />
  <img src="./docs/images/feishu-memory-stats.png" alt="飞书 /memory stats 记忆健康度卡片" width="70%" />
</p>

<p align="center">
  <strong>多模态识图 + 原生实时 CoT 思考过程 + Card 2.0 流式回复</strong><br />
  <img src="./docs/images/feishu-multimodal-cot.png" alt="飞书多模态识图与实时 CoT 流式回复" width="100%" />
</p>

---

## 核心特性

1. **多 Bot 强隔离 + 可选公共资产池**
   - 每个 Bot 拥有独立根目录 `~/.agy-bot/bots/<bot-id>/`，内置独立 `SOUL.md`、`USER.md`、`MEMORY.md`、`state.db`（SQLite + FTS5）、`.agents/skills/`、`.agents/rules/` 与独立 `workspace/`。
   - 默认屏蔽宿主机 `~/.gemini/config/`（`shieldHostGeminiConfig: true`），避免跨 Bot 或与宿主机个人配置互相污染；支持在 `~/.agy-bot/shared/` 维护公共技能/规则/MCP 池并按白名单挂载。

2. **多 IM 深度原生体验（免公网 IP / 免反代）**
   - **飞书 / Lark**：出站 WebSocket 长连接、Card Schema 2.0 流式回复卡片（**UTF-8 26 KB 字节安全分段**、**卡内一键 `■ 停止` 按钮**、**底部耗时/工具/模型页脚统计**、**瞬时 5xx/429 指数退避重试**、**超长回合 >10 分钟 `300309` 服务端关流自动原地 `PATCH` 续写不裂卡**、可选**长任务完成推送提醒 `completionNotify`**、**分群免 `@` 白名单 `mentionFreeGroups`**、干净的 `THINKING`/`CrossMark` 表情生命周期）、`message_cot` 实时思考/工具进度、交互式审批/提问/菜单/额度/Cron 卡片、`/` 斜杠命令面板自动同步、Card 2.0 内容回填、`merge_forward` 合并转发展开、以及**入站鉴权前置**（未授权消息零 API/媒体下载副作用）。
   - **微信（iLink ClawBot）**：零额外依赖长轮询适配、终端扫码一键绑定（`agy-bot bot channel add-weixin`）、Owner 白名单、**原生 Markdown 与横滑表格渲染**（`/wx mode native|plain`、`/wx table auto|native|card`）及单词内裸下划线防误斜体保护、`/u` 与 `/m` 原生表格视图、手机极简短命令（`/m`/`/u`/`/s`/`/n`/`/x`/`/wx`/`继续`）、原子级多气泡拆分、Typing 保活、AES 加密 CDN 图片/文件/视频双向收发、无转写语音条原始音频下载及引用历史消息媒体提取。
   - **Telegram（Bot API）**：零额外依赖长轮询适配（`agy-bot bot channel add-telegram`）、入站媒体下载前鉴权前置、流式原地编辑与输入状态保活、64 字节安全内联按钮（审批/菜单/额度/Cron/自进化提案）与多模态图片/文件双向收发。

3. **内置轻量 Web 控制台、外部 Webhook 与共享大脑 `acp-proxy`**
   - **本地 Web 控制台（`http://127.0.0.1:18790/`）**：零前端打包依赖，直接挂载于 Control Plane，支持 SSE 实时事件流、订阅额度监控、`SOUL.md`/`USER.md`/`MEMORY.md` 在线编辑（保存自动 Git 快照）、定时任务与额度预警管理、自进化审批/Git 回滚及 Webhook 配置。
   - **外部 Webhook 触发器（`POST /api/v1/hooks/:botId/:hookId`）**：支持每 Hook 独立 `Bearer` / `X-Webhook-Secret` 与 GitHub `X-Hub-Signature-256` HMAC 校验、模板渲染、AI 摘要（支持 `[NO_ALERT]` 静默过滤）及自动推送至 IM 卡片（支持直接回复卡片延续上下文）。
   - **共享大脑 Stdio ACP Proxy（`agy-bot acp-proxy <botId>`）**：将指定 Bot 的隔离工作区、`SOUL/USER/MEMORY`、技能与 `hermes-memory` MCP 通过标准 stdio ACP 暴露给桌面端或 IDE 客户端，实现桌面与飞书/微信/Telegram 共用同一颗大脑。

4. **类 Hermes 长期记忆、记忆治理、分层自进化与技能体检**
   - **在线层**：每个 Bot 自动挂载专属 `hermes-memory` stdio MCP（`memory_*`、`session_search`、`skill_list`、`skill_propose_*`、`rule_propose_update`、`artifact_send`）。
   - **记忆治理（`/memory stats` & `/memory compact [--dry-run]`）**：容量占用与截断隐藏检测、过期低权重候选分析、语义合并去重与冲突消解、作用域隔离删除、65% 净删减安全护栏、整理前 JSON 备份 + Git 快照，支持后台定时自动整理。
   - **离线反思层**：支持独立低配额反思模型（`evolution.reflectionModel`）、自适应输出语言与三层防重复提案机制；技能/规则提案经交互卡片审批后生效，全量 Git 快照支持 `/rollback` 一键回退。
   - **技能调用遥测 + `/skills audit`**：自动记录各技能触发频次与最近使用时间，提供只读体检快速揪出缺 frontmatter、悬空挂载、命名覆盖、体积过大或长期僵死的技能。

5. **原生 Cron 定时任务 + 额度预警（零新增 npm 依赖）**
   - 内置时区感知 5 段 Cron 调度器（支持 `prompt` / `text` / `usage_report` 三类任务）、轻量 shell **`--preflight`** 预检过滤（条件不满足零 token 静默跳过）、**`[NO_ALERT]`** 静默抑制、推送失败重试，以及**在飞书直接引用回复定时卡片无缝延续上下文**。
   - 内置 `/usage` 额度面板与 `/quota` 后台巡检，同时覆盖 **低额度/严重低额度预警** 与 **周额重置前余量提醒**（按重置周期自动去重不刷屏）。

6. **一键体检与后台服务运维**
   - `agy-bot doctor` 一键体检 Node 版本、`agy` CLI、`.env` `0600` 权限、所有 Bot 配置与凭据解析、技能健康度、网关连接与系统服务状态。
   - `agy-bot service install|start|stop|restart|status|logs` 一键管理 Linux `systemd --user` 与 macOS `launchd` 常驻服务。

---

## 快速开始

### 前置条件

- **Node.js `>= 22.13.0`**（内置 `node:sqlite`）
- 本机已安装并完成登录的 **Google Antigravity CLI (`agy`)**（`agy login`）

### 1. 一键安装

```bash
# 通过 npm 全局安装（推荐）
npm i -g agy-bot

# 或从 GitHub 一键脚本安装到 ~/.agy-bot/app 并链接 ~/.local/bin/agy-bot
curl -fsSL https://raw.githubusercontent.com/HateYouLittle/agy-bot/main/install.sh | bash

# 或从本地源码安装
git clone https://github.com/HateYouLittle/agy-bot.git
cd agy-bot
bash install.sh --local .
```

### 2. 引导配置、体检与后台常驻

```bash
agy-bot setup            # 交互式创建 Bot、扫码绑定飞书或微信、配置默认参数
agy-bot doctor           # 一键自检运行环境、凭据、权限与网关健康状态
agy-bot service install  # 安装并启动 systemd (Linux) / launchd (macOS) 常驻服务
```

---

## 常用 IM 斜杠命令

- **对话与控制**：`/m`（交互主菜单）、`/new [标题]`、`/stop`、`/steer <指令>`、`/compact`、`/history [N]`
- **模型与权限**：`/model`、`/effort`、`/permission`、`/approval [smart|turbo|strict]`（快捷 `/turbo`、`/smart`）
- **定时任务**：
  - `/cron` 或 `/cron list` — 打开定时任务卡片面板
  - `/cron add 0 9 * * 1-5 --model=gemini-helium-medium --preflight="git status -s | grep -q ." 检查未提交改动`
  - `/cron add 0 10 * * 1 --type=usage 每周一订阅额度播报`
  - `/cron run|pause|resume|del|logs <ID或序号>`
- **额度与提醒**：
  - `/usage` — 查看 Antigravity 订阅额度卡片（支持原地刷新）
  - `/quota on` / `/quota off` / `/quota check` / `/quota set low=20 critical=10 prereset=24 minpct=30`
- **记忆与自进化**：`/memory [关键词|stats|compact [--dry-run]]`、`/skills`、`/skills audit`、`/evolve`、`/evo [list|show|approve|reject]`、`/rollback [序号|SHA]`、`/status`、`/help`
- **微信快捷与排版**：`/m`、`/u`、`/s`、`/n`、`/x`、`/wx [mode|table|links|split]`、`继续` / `/more`

---

## 宿主机 CLI 常用命令

```bash
agy-bot doctor [--json]
agy-bot service install|uninstall|start|stop|restart|status|logs
agy-bot bot list|show|set|create|delete|mount
agy-bot bot channel add|add-weixin|add-telegram|qr|remove
agy-bot hook list|add|delete|test <botId>
agy-bot acp-proxy <botId> [--cwd <dir>]
agy-bot cron list|add|run|pause|resume|delete|logs <botId>
agy-bot quota show|set|check <botId>
agy-bot memory stats|compact <botId> [--dry-run] [--force]
agy-bot skills audit|stats <botId>
agy-bot evolution list|run|approve|reject|rollback <botId>
```

---

## 开源协议

[MIT](./LICENSE) © 2026 Yida Wang (`HateYouLittle`)。第三方协议声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
