# Security, Permissions & ToS Compliance

`agy-bot` is designed to run on a machine you control as a personal or team IM gateway powered by the **official Google Antigravity CLI (`agy`)**.

## 1. 100% Official Interface / ToS-Friendly Architecture

- Uses unmodified official `agy acp` (JSON-RPC over stdio), `agy -p --output-format json`, and `agy usage --json`.
- Performs **zero OAuth token extraction**, zero binary patching, and never exposes an unauthorized external API proxy.
- The local Control Plane API binds strictly to `127.0.0.1` by default and requires a generated Bearer token.

## 2. Multi-Bot Workspace & Configuration Isolation

Each bot lives under `~/.agy-bot/bots/<bot-id>/` with its own:

- `bot.json` (runtime, channels, evolution, quota alert config)
- `SOUL.md`, `USER.md`, `MEMORY.md` and SQLite `state.db`
- `workspace/` and `.agents/skills/` / `.agents/rules/`
- `.gemini-isolated/` (`0700`) — host `~/.gemini/config/` is shielded by default (`shieldHostGeminiConfig: true`, `includeDefaultCustomizations: false`) so bots never cross-contaminate each other or your personal CLI settings.

## 3. Inbound Authorization Preflight & Fail-Closed Defaults

- **Preflight before side effects**: Feishu and Weixin adapters verify sender/group allowlists **before** expanding `merge_forward` trees, backfilling Card 2.0 stubs, fetching quoted messages, or downloading inbound attachments to disk.
- **Fail-closed group allowlists**: When `groupPolicy` is set to `allowlist` with an empty `allowedGroups` list, all group messages are denied.
- **Recommended production setting**: Set `dmPolicy: "allowlist"` with your own user IDs. Run `agy-bot doctor` to flag any channel still using `dmPolicy: "open"` or loose `.env` permissions.

## 4. Credential Protection (`0600`)

- Store secrets in `~/.agy-bot/.env` (`chmod 600`) and reference them in `bot.json` via `env:VAR_NAME`.
- Never commit `~/.agy-bot/` or `.env` files.

## 5. Tool Approval Policies & Outbound File Boundary

Every bot supports three persistent approval policies (configurable via `/approval`, `/smart`, `/turbo`, or `agy-bot bot set`):

| Policy | Behavior |
| --- | --- |
| `strict` | Every write, command, and tool call requires explicit interactive approval. |
| `smart` *(default)* | Auto-approves read-only inspection, memory tools, and safe read commands; mutating or shell actions prompt for interactive approval. |
| `turbo` | Auto-approves all tool executions without prompting (only use in trusted private chats / isolated environments). |

Outbound files are **never** leaked implicitly by mentioning a path in text — a file is only uploaded to IM chat when the agent explicitly invokes the `artifact_send` MCP tool.
