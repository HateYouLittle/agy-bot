# Changelog

All notable changes to `agy-bot` (`HateYouLittle/agy-bot`) are documented in this file.

## [0.4.0] - 2027-01-02

### Added — v0.3 Stability, Routing & Modular Architecture
- **ACP Runtime Kernel**: Idle process reaping (`runtime.idleTimeoutMs`), unexpected-exit crash-loop tracking with cooldowns, single-flight startup, per-session permission/question handler routing (`AcpClient.registerSessionHandlers`), and graceful `GatewayDrainer` (`SIGINT`/`SIGTERM` 60s drain with second-signal immediate exit).
- **Model Fallback Router (`ModelRouter`)**: Quota-threshold initial routing (`runtime.autoFallback.onQuotaBelowPct`), entrypoint overrides (`chat`/`cron`/`webhook`/`delegation`), and automatic pre-side-effect retry on `429`/quota/`5xx`/timeout errors without clobbering persisted `session.model`.
- **SQLite Task Ledger & Watchdog**: Pure standard SQLite `task_runs` table (Node 22.14 portable, no FTS5) tracking IM turns, cron, webhook, and delegation runs with boot/shutdown interruption recovery, plus `WatchdogService` monitoring channel disconnects, ACP crash loops, auth failures, and Hindsight outages with cross-bot healthy channel alert fallback.
- **Ephemeral Background ACP Runners**: Cron jobs and external webhooks now support `executionMode: 'acp' | 'headless'` (default `'acp'` with backward-compatible `'headless'` fallback obeying `--mode accept-edits --dangerously-skip-permissions`), `[NO_ALERT]` suppression, artifact delivery, drain gating (`503` on webhooks before dedup), and active cancellation.
- **Webhook Zero-Token Sender Filtering (`87323c5`)**: Added `ignoreSenders` zero-token pre-filtering and `{{sender}}` template variable for external webhooks (e.g. skipping self-authored GitHub events before invoking AI).
- **Operator Controls & Modularization**: Added `/tasks [active|recent|cancel]`, `/model fallback`, Control Plane `/tasks`, `/watchdog`, `/drain`, `PATCH /api/v1/bots/:id`, CLI `tasks` & `service safe-restart`, and split `dashboard-html.ts` into zero-build `src/api/console/*` modules with hardened XSS escaping.

### Added — v0.4 Multi-Bot Collaboration & Delegation
- **Delegation Core (`DelegationStore` & `DelegationCoordinator`)**: Pure SQLite `delegation_sessions` reuse, fail-closed allowlists (`delegation.enabled`, `allowedTargets`), cycle & `maxDepth` detection, outgoing/incoming concurrency caps, warm ACP execution with `entrypoint: 'delegation'`, isolated prompt protocol, outbound artifact collection/delivery, sync timeouts, and async background completion with single-emit SSE events.
- **Shared `InteractionBridge` & Live Approval Proxying**: Sub-bot tool approvals and questions proxy cleanly to the origin IM chat with caller attribution and fail-closed `originUserId` operator checks, and can also be resolved via Control Plane `POST /api/v1/interactions/:id/respond`.
- **Conditional MCP Delegation Tools & Context Propagation**: Conditionally registers `bot_list`, `bot_delegate`, `bot_task_status`, and `bot_task_cancel` in `hermes-memory` MCP only when delegation is enabled with non-empty `allowedTargets`, propagating `AGY_BOT_CALL_CHAIN`, `AGY_BOT_PARENT_TASK_ID`, and `AGY_BOT_ORIGIN_*` across live IM turns and nested delegation chains.
- **Slash Commands, Console Panel & CLI**: Added `/ask <botId> [--async] [--continue] <task>`, cycle-safe parent-child `/tasks` tree, modular `src/semantic/commands/*`, Control Plane delegation/graph/interaction endpoints, Console `🤝 协作委派` tab, and CLI `bot delegation show|set` & `delegate`.

### Fixed & Security Hardening
- **Reverse-Proxied Webhooks (`63a602c`)**: Wired `controlPlane.allowedHosts` so trusted reverse-proxy hosts pass Host validation while preserving `403` DNS Rebinding protection for unknown hosts.
- **Headless CLI Flag Hygiene (`f774ce2`)**: Dropped ACP-only isolation flags (`--gemini-dir`, `--include-default-customizations`) from `agy -p` and `agy usage` invocations.
- **Cross-Model Audit & Runtime Hardening (`0ebd67d`, `2594d89`, `52b8889`, `81f79a7`, `a2c339a`)**: Resolved findings across two review passes including `kimi-k3.2-flash` cross-model audit — `AcpClient` stdout overflow cleanup, deduplicated `BotRuntimePool.stopClientOnce`, sync-only SQLite transaction enforcement, serialized `forceNew` session resets, strict offline-only CLI fallback, server-side delegation `callChain`/deadline enforcement, `botId` path traversal guards, and internal route/secret masking hardening.

### Docs & CI
- **Live Screenshots & Streaming Demo (`0d78180`)**: Added sanitized live screenshots, Feishu Card 2.0 streaming GIF, and Web Console 2.0 showcase to `README.md` and `README.zh-CN.md`.
- **Trusted Publishing (`614a60b`)**: Switched GitHub Actions release workflow to npm Trusted Publishing (OIDC) with provenance.

## [0.2.1] - 2026-12-30

### Added
- **Hindsight Semantic Graph Integration**: Added automatic semantic `auto-recall` and bounded async `auto-retain` alongside Hermes Markdown/SQLite dual-layer memory (`ee7d44f`).
- **Budget-Aware 2-Pass Memory Compaction**: Added 2-pass convergence compaction and memory length sorting in Web Console (`8b90d2a`).
- **Web Console 2.0 Upgrades**: Added live logs SSE stream, full Memory CRUD, and built-in Cron editor (`0acdeb1`).
- **Webhook `hmac-v2` & Deduplication**: Added `hmac-v2` signature verification, notification envelope extraction, and `X-Request-ID` deduplication (`0944163`).
- **Durable & In-Place Reflection Hardening**: Injected the full existing `[scope/category] key` index into reflection prompts (eliminating the `MEMORY.md` truncation blind spot), banned volatile/ephemeral facts, and enforced in-place key reuse over duplicate keys.
- **Docs**: Added npm install instructions (`acbfdb3`) and concise `AGENTS.md` router (`c38ef98`).

### Fixed
- **Feishu Quote-Replies**: Stopped promoting plain quote-replies carrying `root_id` (without native `thread_id`) into separate topic threads (`677a8af`).
- **Headless Cron Permissions**: Passed `--dangerously-skip-permissions` for non-strict headless cron prompt jobs (`0e3f50a`).
- **CLI Version Consistency**: `agy-bot --version` now reads dynamically from `package.json` instead of a hardcoded string.

### Security & Stability
- **Deep Repo Hardening** (`8f5f924`, `993e451`): Hardened admin/group command auth, card action operator checks, smart approval bypass guards (including `rg --pre`), symlink/path-traversal protections, Control Plane random token migration & DNS rebinding checks, Header-auth SSE with backpressure limits, single-flight ACP start, `0600` atomic writes, media download caps, Feishu streaming abort/mention fixes, busy-queue self-healing, SQLite PRAGMA/transaction safety, and Weixin/Telegram robustness.

## [0.2.0] - 2026-12-25

First official public release of `agy-bot` — turning Google Antigravity CLI (`agy`) into a 24/7 multi-bot, multi-IM, self-evolving AI gateway.

### Added
- **Long-Term Memory Governance & Auto-Consolidation**:
  - Added `/memory stats` and `/memory compact [--dry-run] [--force]` IM commands, `agy-bot memory stats|compact <botId>` CLI commands, and Control Plane endpoints (`GET /api/v1/bots/:id/memory/stats`, `POST /api/v1/bots/:id/memory/compact`).
  - Added capacity health analysis (rendered budget utilization, truncated/omitted note detection, stale low-salience decay candidates via `evolution.memoryDecayDays` and `evolution.memoryAutoCompactThresholdPct`).
  - Built LLM-backed semantic deduplication & conflict resolution with scope-isolated deletion, pre-compaction JSON backups (`evolution/memory-snapshots/`), pre/post Git snapshots for `/rollback`, and a 65% net-drop safety guardrail.
  - Background consolidators (`evolution.consolidationIntervalMinutes`) now automatically compact memory when utilization exceeds threshold or notes are truncated.
- **Feishu Card 2.0 Upgrades (ported from `hermes-feishu-card2` v0.2.2)**:
  - **In-Card Stop Generation Button (`ux.showStopButton`, default `true`)**: Embeds a subtle right-aligned `■ 停止` button on active streaming cards with chat-scoped `stream_stop` callback cancellation, automatically removed upon finish/abort/rotate.
  - **Runtime Footer Stats (`ux.showFooterStats`, default `true`)**: Appends a grey Card 2.0 footer (`⏱ duration · 🔧 tool calls · 🤖 model`) onto finalized reply cards with `<digit` sanitization.
  - **UTF-8 Byte-Safe CardKit Budget (`26,000` bytes)**: Prevents long CJK replies from exceeding Feishu's ~30 KB card JSON payload limit while preserving UTF-16 emoji surrogate pairs.
  - **Transient 5xx / 429 / Rate-Limit (`99991400`) Retries**: Exponential-backoff retry scoped strictly to idempotent CardKit `content`/`patch`/`settings`/`create`/`delete` calls, alongside existing `300317` sequence conflict recovery and `300309`/`200850` long-turn in-place `PATCH` recovery.
  - **Optional Post-Card Completion Push (`ux.completionNotify` & `ux.completionNotifyMinSeconds`)**: Sends a thread-aware completion ping for long turns so mobile/desktop Feishu triggers push notifications.
  - **Per-Group @Mention Exemption (`access.mentionFreeGroups`)**: Allows whitelisted group chats to respond without explicit `@mention` while respecting `groupPolicy` and `allowedGroups`.
  - **Clean Reaction Lifecycle**: Fixed `removeReaction` (LRU-tracked `reaction_id`) so `THINKING` reactions are cleanly removed on turn completion, and added `CrossMark` reactions on turn errors.
- **Weixin (iLink ClawBot) Native Markdown & Full Multimodal Support**:
  - Native Markdown rendering (`ux.renderMode: 'native' | 'plain'`) and table strategy (`ux.tableMode: 'auto' | 'native' | 'card'`), controllable live via `/wx mode` and `/wx table`.
  - Automatic bare-underscore protection (`escapeWeixinNativeUnderscores`) preventing identifiers like `context_token` from turning into stray italics in Weixin's native Markdown renderer.
  - Native Markdown table views for `/u` (usage) and `/m` (menu), mobile short commands (`/m`, `/u`, `/s`, `/n`, `/x`, `/wx`, `继续`), atomic multi-bubble splitting (never breaks fenced code blocks or strands headings).
  - Bidirectional video bubbles (`video_item`, automatic fallback to file upload), raw `voice_item` AES-128-ECB audio download with magic-byte detection (`.silk`/`.amr`/`.wav`/`.ogg`/`.mp3`/`.m4a`), and quoted message media extraction (`ref_msg.message_item`).
- **Telegram Adapter, External Webhooks, Local Web Console & Shared-Brain `acp-proxy`**:
  - Zero-dependency Telegram Bot API long-polling adapter with preflight authorization, streaming edits, 64-byte-safe inline keyboards, and photo/document upload.
  - External Webhook engine (`POST /api/v1/hooks/:botId/:hookId`) supporting `Bearer`, `X-Webhook-Secret`, and GitHub `X-Hub-Signature-256` HMAC verification with AI summarization and `[NO_ALERT]` suppression.
  - Built-in single-file Web Console (`http://127.0.0.1:18790/`) with SSE live feed, quota dashboard, identity file editor with auto Git snapshots, Cron/Quota/Webhook management, and evolution approval/rollback.
  - Shared-brain stdio ACP proxy (`agy-bot acp-proxy <botId>`) for desktop/IDE ACP clients.
- **Native Cron Scheduler, Quota Alerts, Skill Telemetry & Diagnostics**:
  - Timezone-aware 5-field Cron scheduler (`prompt`, `text`, `usage_report`), `--preflight` shell gating, `[NO_ALERT]` suppression, and broadcast reply context continuation.
  - Proactive `/quota` background monitor (low/critical alerts + weekly pre-reset surplus reminders).
  - Skill usage telemetry + read-only `/skills audit`, `agy-bot doctor`, and `agy-bot service` (`systemd --user` / `launchd`).

### Fixed
- **Feishu Live CoT Stability**: Batched `message_cot` updates, tolerated transient `PUT` failures, and prevented duplicate tool cards.
- **SQLite Portability**: Automatic fallback to `LIKE` search when Node 22.13–22.15 runtimes omit the SQLite FTS5 extension.
- **Self-Evolution Anti-Duplication**: Three-layer duplicate prevention (message watermark, existing skills/rules/proposals context injection, and ProposalManager dedup).
