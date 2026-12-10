# Antigravity Telegram Connect MCP

Zero-dependency Node.js (`>=18`) **MCP server** and **Telegram auto-reply daemon** driven by `.env`, supporting **Antigravity (`agy`)**, **Claude Code (`claude`)**, **OpenAI Codex (`codex`)**, and **custom AI CLIs**.

## Features

- **`.env`-based configuration**: Layered loading (`process.env` > `.env.local` > `.env` > `~/.config/antigravity-telegram-connect/.env` > `.agents/plugins/telegram-bot/mcp_config.json`).
- **Any AI backend (`AI_PROVIDER`)**:
  - `antigravity` (`agy -p --output-format json --sandbox --resume`)
  - `claude` (`claude -p --output-format json --resume`)
  - `codex` (`codex exec --json` / `codex exec resume --json`)
  - `custom` (`CUSTOM_AI_CMD` template or stdin)
- **Per-provider & per-workspace session continuity**: Sessions are keyed by `<provider>:<workdir>` so switching AI CLIs or projects keeps each session intact.
- **Telegram control commands**: `/new`, `/reset`, `/provider`, `/model`, `/workspace` (`/cd`), `/stop` (`/cancel`), `/status`, `/help`.
- **MCP tools (`mcp-server.js`)**: `get_bot_info`, `send_message` (with `format_markdown`), `get_updates`, `wait_for_instruction`, `ask_user`.
- **Clean mobile rendering**: Converts Markdown (headings, lists, blockquotes, balanced fenced code blocks) to Telegram HTML with plain-text fallback on parse errors.

## Quick Setup

1. Copy `.env.example` to `.env` and fill in your credentials:

```bash
cp .env.example .env
```

```env
TELEGRAM_BOT_TOKEN=123456:ABC...
AUTHORIZED_CHAT_ID=123456789
AI_PROVIDER=antigravity   # antigravity | claude | codex | custom
```

2. Run the background Telegram auto-reply daemon:

```bash
npm run daemon:start
npm run daemon:status
npm run daemon:stop
```

## Wire to Any MCP Client

> **Note:** Telegram allows only one `getUpdates` poller per bot token at a time. Stop the daemon (`npm run daemon:stop`) if an active MCP session is calling `get_updates`, `wait_for_instruction`, or `ask_user` with the same bot token.

### Antigravity (`mcp_config.json`)

```json
{
  "mcpServers": {
    "telegram-bot": {
      "command": "node",
      "args": ["/abs/path/to/antigravity_telegram_connect_mcp/mcp-server.js"]
    }
  }
}
```

### Claude Code (`.mcp.json` or `claude mcp add`)

```bash
claude mcp add telegram-bot -- node /abs/path/to/antigravity_telegram_connect_mcp/mcp-server.js
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.telegram-bot]
command = "node"
args = ["/abs/path/to/antigravity_telegram_connect_mcp/mcp-server.js"]
```

When configured via `.env`, you do not need to duplicate tokens inside every client's MCP config file.

## Tests

```bash
npm test
```
