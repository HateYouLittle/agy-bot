# Contributing to `agy-bot`

Thank you for considering contributing to `agy-bot`!

## Development Setup

Requirements:
- Node.js `>= 22.13.0`
- Git

```bash
git clone https://github.com/HateYouLittle/agy-bot.git
cd agy-bot
npm install
npm run typecheck && npm test && npm run build
```

## Architecture Principles

1. **100% Official `agy` Interfaces**: Only invoke unmodified `agy` CLI commands (`agy acp`, `agy -p`, `agy usage`). Do not add OAuth token scraping or unauthorized API proxies.
2. **Channel Adapter Abstraction**: Implement `ChannelAdapter` (`src/semantic/channel-adapter.ts`) and register new channels in `src/channels/factory.ts`.
3. **Security First**: Always validate inbound authorization before downloading attachments or expanding remote messages, and keep secrets referenced via `env:VAR_NAME` in `0600` `.env` files.
4. **Tests Required**: Every bug fix or feature should include unit tests under `tests/unit/` and pass `npm run typecheck && npm test && npm run build`.

## Good First Areas

- Additional IM channel adapters (Telegram, Discord, Slack, WeCom, DingTalk)
- External webhook triggers on `ControlPlaneServer`
- Voice message STT/TTS pipeline
- Lightweight local Web dashboard backed by `/api/v1/*` and SSE `/api/v1/events`
