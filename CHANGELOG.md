# Changelog

All notable changes to `agy-bot` (`HateYouLittle/agy-bot`) are documented in this file.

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
