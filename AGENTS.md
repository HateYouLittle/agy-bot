# AGENTS.md — agy-bot

Node.js (ESM + TypeScript) IM gateway for Google Antigravity CLI (`agy --acp`) supporting Feishu Card 2.0, Weixin iLink, Telegram, Web Console 2.0, Cron, Webhooks, and dual-layer memory (Markdown/SQLite + Hindsight).

## Architecture
- `src/channels/` — Channel adapters (`feishu/`, `weixin/`, `telegram/`), Card 2.0 builders & streaming (`feishu-stream-card.ts`, `feishu-cards.ts`), media download caps.
- `src/semantic/` — Inbound routing, fail-closed preflight access (`router.ts`), slash commands (`command-router.ts`), turn coordination & card action auth (`turn-coordinator.ts`), busy queue (`busy-dispatcher.ts`).
- `src/runtime/` — ACP process pool with single-flight cold start (`bot-runtime-pool.ts`, `acp-client.ts`) and headless cron runner (`headless-runner.ts`).
- `src/scheduler/` — Zero-dependency cron parser (`cron-expr.ts`), scheduler (`cron-service.ts`), quota alert state machine (`quota-monitor.ts`).
- `src/api/` — Control Plane HTTP API (`control-server.ts`) & Web Console 2.0 (`dashboard-html.ts`, Header-auth SSE).
- `src/memory/` & `src/evolution/` — SQLite store (FTS5 with LIKE fallback), two-stage budget compaction, Hindsight auto-recall/retain, self-evolution reflection.
- `src/mcp/` — Scoped `hermes-memory` MCP server.

## Verification Commands
```bash
npm run typecheck && npm run build && npm test
```
- CI runs on Node 22.14 & 24 (SQLite without FTS5 must degrade cleanly to LIKE).
- Run `npm test` after every non-trivial change; do not report done until typecheck, build, and all tests pass.

## Model & Review Routing
- Planning / architecture / root-cause debugging: `Gemini 4 Neon` (`high`).
- Routine implementation / tests / docs: `Gemini 4 Neon` (`medium`) or `Gemini Helium`.
- Before pushing major PRs or releases, run an independent cross-model diff review (e.g. via `opencode run`) and report findings.

## Non-Negotiable Safety Rules
1. **No unauthorized `git push` or `npm publish`**: Always verify locally and report to the user before pushing or publishing.
2. **Never sync-restart `agy-bot.service`**: Always use `systemd-run --user --on-active=30s systemctl --user restart agy-bot.service` (avoid cutting off active IM replies or in-flight GitHub webhooks).
3. **Fail-closed inbound auth**: Enforce `evaluateInboundPreflightAccess()` and card action operator checks BEFORE any REST fetch (`fetchMessageItems`) or media download.
4. **Media & Feishu contracts**: Sniff image magic bytes before setting MIME/ext; pass `card_msg_content_type=user_card_content` when fetching Card 2.0 messages; set `flex_mode` + `width: "fill"` on Card 2.0 button `column_set`s; handle `300309 streaming mode is closed` via in-place `cardElement.patch`.
5. **Secrets & Headless Cron**: Write `config.json`/`.env` atomically with `0600`; non-strict headless `agy -p` cron jobs must pass `--mode accept-edits --dangerously-skip-permissions`.
