<div align="center">

# `agy-bot`

**Turn official Google Antigravity CLI (`agy`) into your 24/7 multi-bot, multi-IM, self-evolving AI team.**

Native `agy acp` · Isolated Multi-Bot Workspaces · Feishu Card 2.0 + Live CoT · Weixin & Telegram Long-Polling · Local Web Console · External Webhooks · Shared-Brain `acp-proxy` · Hermes-Style Memory & Self-Evolution · Native Cron & Quota Alerts

**English** | [简体中文](./README.zh-CN.md) | [Changelog](./CHANGELOG.md) | [Deployment Guide](./docs/DEPLOYMENT.md) | [Security & Permissions](./docs/SECURITY_AND_PERMISSIONS.md) | [Contributing](./CONTRIBUTING.md)

[![npm](https://img.shields.io/npm/v/agy-bot)](https://www.npmjs.com/package/agy-bot)
[![Release](https://img.shields.io/github/v/release/HateYouLittle/agy-bot)](https://github.com/HateYouLittle/agy-bot/releases)
[![CI](https://github.com/HateYouLittle/agy-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/HateYouLittle/agy-bot/actions/workflows/ci.yml)
[![Node.js >=22.13](https://img.shields.io/badge/node.js-%3E%3D22.13-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-ESM-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

</div>

> **100% Official `agy` Interfaces · ToS-Friendly Design**
> `agy-bot` strictly drives unmodified official Antigravity CLI commands (`agy acp`, `agy -p --output-format json`, `agy usage --json`), binds its local Control Plane strictly to `127.0.0.1`, performs zero OAuth token extraction, and never exposes an external model proxy.

---

## Screenshots

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Subscription Quota Dashboard (<code>/usage</code>)</strong><br />
      Native Feishu Card 2.0 multi-pool monitor with live reset countdowns &amp; in-place refresh.<br /><br />
      <img src="./docs/images/feishu-usage-card.png" alt="Feishu /usage Quota Card" />
    </td>
    <td width="50%" valign="top">
      <strong>Self-Evolution Approval Card (<code>/evolve</code>)</strong><br />
      Diff preview, rationale, one-tap approval, and automatic Git commit snapshot for instant <code>/rollback</code>.<br /><br />
      <img src="./docs/images/feishu-evolution-card.png" alt="Feishu Self-Evolution Proposal Card" />
    </td>
  </tr>
</table>

<p align="center">
  <strong>Local Web Console 2.0 (<code>127.0.0.1:18790</code>)</strong><br />
  Zero-bundler dashboard with SSE live logs, multi-pool quota bars, Memory CRUD, Cron editor &amp; evolution rollback.<br /><br />
  <img src="./docs/images/web-console-2.png" alt="agy-bot Web Console 2.0" width="100%" />
</p>

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Feishu Card 2.0 Live Streaming &amp; Table Demo</strong><br />
      Thinking state with in-card <code>■ 停止</code> button, live streaming, 3-row table &amp; footer stats.<br /><br />
      <img src="./docs/images/feishu-stream-demo.gif" alt="Feishu Card 2.0 Streaming Demo" />
    </td>
    <td width="50%" valign="top">
      <strong>Interactive Control Menu (<code>/m</code>)</strong><br />
      Session controls, model/effort/mode selectors &amp; persistent approval policy in one card.<br /><br />
      <img src="./docs/images/feishu-menu-card.png" alt="Feishu /m Interactive Menu Card" />
    </td>
  </tr>
</table>

<p align="center">
  <strong>Memory Governance Diagnostics (<code>/memory stats</code>)</strong><br />
  <img src="./docs/images/feishu-memory-stats.png" alt="Feishu /memory stats Card" width="70%" />
</p>

<p align="center">
  <strong>Multimodal Vision + Native Live CoT + Streaming Card 2.0 Reply</strong><br />
  <img src="./docs/images/feishu-multimodal-cot.png" alt="Feishu Multimodal Vision, Live CoT and Streaming Reply" width="100%" />
</p>

---

## Why `agy-bot`?

- **Multi-Bot Strong Isolation + Optional Shared Pool**
  - Every bot gets an isolated home (`~/.agy-bot/bots/<bot-id>/`) with its own `SOUL.md`, `USER.md`, `MEMORY.md`, SQLite + FTS5 `state.db`, `.agents/skills/`, `.agents/rules/`, and `workspace/`.
  - Shields host `~/.gemini/config/` by default (`shieldHostGeminiConfig: true`) while allowing explicit whitelisted mounting from `~/.agy-bot/shared/`.
- **Deep Native IM Experience (No Public IP / Reverse Proxy Required)**
  - **Feishu / Lark**: Outbound WebSocket long-connection (`@larksuiteoapi/node-sdk`), Card Schema 2.0 streaming cards with **UTF-8 byte-safe 26 KB chunking**, **in-card `■ 停止` button**, **runtime footer stats (`⏱ / 🔧 / 🤖`)**, **transient 5xx/429 retry**, **in-place recovery on `300309 streaming mode is closed` (>10 min long turns)**, optional **post-card completion push (`completionNotify`)**, **per-group `@mention` exemption (`mentionFreeGroups`)**, clean `THINKING` / `CrossMark` reaction lifecycle, native `message_cot` live thinking/tool progress, interactive approval/question/menu/usage/cron/quota cards, `/` slash panel sync, Card 2.0 backfill, `merge_forward` expansion, and preflight authorization before any REST/media fetch.
  - **Weixin (iLink ClawBot)**: Zero-dependency long-polling adapter, terminal QR onboarding (`agy-bot bot channel add-weixin`), owner allowlist, **native Markdown & horizontal-scroll table rendering** (`/wx mode native|plain`, `/wx table auto|native|card`) with bare-underscore italic protection, native table views for `/u` & `/m`, mobile short commands (`/m`, `/u`, `/s`, `/n`, `/x`, `/wx`, `继续`), atomic multi-bubble splitting, typing keepalive, encrypted CDN image/file/video bidirectional media, raw `voice_item` audio download, and quoted message media extraction.
  - **Telegram (Bot API)**: Zero-dependency long-polling adapter (`agy-bot bot channel add-telegram`), preflight authorization before `getFile` media download, streaming edit-in-place with typing indicator, 64-byte-safe inline keyboards (approvals, menus, usage, cron, quota, proposals), and native multipart photo/document upload.
- **Built-in Local Web Console, Webhooks & Shared-Brain `acp-proxy`**
  - **Web Console (`http://127.0.0.1:18790/`)**: Zero-bundler single-file dashboard mounted on the Control Plane with live SSE event feed, multi-pool quota bars, `SOUL.md`/`USER.md`/`MEMORY.md` editor (auto Git snapshots), Cron/Quota manager, Evolution approval & Git rollback, and Webhook manager.
  - **External Webhooks (`POST /api/v1/hooks/:botId/:hookId`)**: Per-hook secret (`Bearer` / `X-Webhook-Secret`) and GitHub HMAC-SHA256 (`X-Hub-Signature-256`) verification, template rendering, optional AI summarization with `[NO_ALERT]` suppression, and automatic IM card delivery (supports direct reply continuation).
  - **Shared-Brain Stdio ACP Proxy (`agy-bot acp-proxy <botId>`)**: Exposes a bot's isolated workspace, `SOUL.md`/`USER.md`/`MEMORY.md`, skills, and `hermes-memory` MCP over standard stdio ACP so desktop/IDE ACP clients share the exact same brain with your IM bots.
- **Hermes-Style Long-Term Memory, Governance, Self-Evolution & Skill Telemetry**
  - Online `hermes-memory` stdio MCP server per bot (`memory_*`, `session_search`, `skill_list`, `skill_propose_*`, `rule_propose_update`, `artifact_send`).
  - **Memory Governance (`/memory stats` & `/memory compact [--dry-run]`)**: Capacity utilization & truncation diagnostics, stale-note decay tracking, LLM-backed deduplication/conflict merging with scope-isolated deletion, 65% net-drop safety guardrail, pre-compaction JSON backups + Git snapshots, and optional background auto-consolidation.
  - Configurable offline reflection (`evolution.reflectionModel`, adaptive output language), three-layer anti-duplication, approval-first skill/rule proposals with Git snapshots & `/rollback`.
  - Automatic **skill usage telemetry** + read-only `/skills audit` (`agy-bot skills audit <botId>`) to catch missing frontmatter, shadowed/broken mounts, oversized skills, and stale skills.
- **Native Cron Scheduler & Proactive Quota Alerts (Zero Extra Dependencies)**
  - Timezone-aware 5-field Cron scheduler (`prompt`, `text`, and `usage_report` jobs), lightweight shell **`--preflight`** gating (zero tokens spent when condition isn't met), **`[NO_ALERT]`** silent suppression, delivery retries, and **direct reply to cron/quota cards** to continue the conversation with full broadcast context.
  - Built-in `/usage` dashboard + `/quota` background monitor for both **low/critical quota alerts** and **pre-reset weekly surplus reminders** (with per-reset-cycle deduplication).
- **One-Command Diagnostics & Service Management**
  - `agy-bot doctor` checks Node.js, `agy` CLI, `.env` `0600` permissions, bot configs, credentials, skill audits, gateway connectivity, and OS daemon state.
  - `agy-bot service install|start|stop|restart|status|logs` manages `systemd --user` (Linux) and `launchd` (macOS).

---

## Architecture

```text
Feishu (WS Card 2.0 + CoT) / Weixin (iLink) / Telegram (Long-Poll) / Webhooks / Web Console
                        │
                        ▼
        ┌───────────────────────────────┐
        │   agy-bot Gateway Daemon      │
        │  • Preflight Auth & Router    │
        │  • TurnCoordinator & Commands │
        │  • Cron, Quota & Webhooks     │
        │  • Control Plane & Web UI     │
        └───────────────┬───────────────┘
                        │  JSON-RPC stdio (`agy acp` / `agy-bot acp-proxy`) + `agy -p` + `agy usage`
                        ▼
        ┌───────────────────────────────┐
        │  Isolated Bot Runtime(s)      │
        │  • ~/.agy-bot/bots/<bot-id>/  │
        │  • hermes-memory stdio MCP    │
        │  • SQLite FTS5 + Git History  │
        └───────────────────────────────┘
```

---

## Quick Start

### Prerequisites

- **Node.js `>= 22.13.0`** (required for built-in `node:sqlite`)
- **Google Antigravity CLI (`agy`)** installed and authenticated (`agy login`)

### 1. Install

```bash
# Install globally via npm (recommended)
npm i -g agy-bot

# Or one-line install from GitHub
curl -fsSL https://raw.githubusercontent.com/HateYouLittle/agy-bot/main/install.sh | bash

# Or install from a local clone
git clone https://github.com/HateYouLittle/agy-bot.git
cd agy-bot
bash install.sh --local .
```

### 2. Interactive Setup & Health Check

```bash
agy-bot setup            # Create bot, bind Feishu (QR) or Weixin (QR), configure defaults
agy-bot doctor           # Verify Node, agy CLI, .env permissions, bots & credentials
agy-bot service install  # Install & start systemd (Linux) or launchd (macOS) background service
```

---

## IM Slash Commands

| Command | Description |
| --- | --- |
| `/m` or `/menu` | Open interactive control menu card |
| `/new [title]` / `/stop` / `/steer <note>` | Session lifecycle, cancel active run, or inject live steering |
| `/model` · `/effort` · `/permission` | View or switch model, reasoning effort, or execution mode (persisted as bot default) |
| `/approval [smart\|turbo\|strict]` (`/turbo`, `/smart`) | Switch tool approval policy |
| `/usage` | Show Antigravity quota dashboard card with in-place refresh |
| `/cron [list\|add\|run\|pause\|resume\|del\|logs]` | Manage scheduled jobs (`--type=prompt\|text\|usage`, `--model`, `--preflight`, `--silent`, `--tz`) |
| `/quota [status\|on\|off\|check\|set]` | Configure low-quota alerts & weekly pre-reset surplus reminders |
| `/memory [query\|stats\|compact]` · `/skills [audit]` | Search memory, inspect budget health, compact/dedup notes, view skill stats, or audit skills |
| `/wx [mode\|table\|links\|split]` · `/more` (`继续`) | Configure Weixin native Markdown/table/bubble UX or continue long replies |
| `/evolve` · `/evo [list\|show\|approve\|reject]` · `/rollback` | Trigger reflection, review/apply proposals, or roll back via Git snapshots |
| `/compact` · `/history [N]` · `/status` · `/help` | Context compaction, recent DM history, status panel, and help |

---

## CLI Reference

```bash
agy-bot setup | new | onboard              # Interactive onboarding & bot wizard
agy-bot doctor [--json]                    # Full environment, security & gateway diagnostics
agy-bot service install|start|stop|restart|status|logs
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

## License

[MIT](./LICENSE) © 2026 Yida Wang (`HateYouLittle`). See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for third-party protocol notices.
