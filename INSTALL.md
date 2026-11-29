# BtcTurk Global Agent Plugin — From-Scratch Setup Guide

> **Disclaimer:** This is an unofficial, community-maintained open-source project and is not affiliated with BtcTurk.
> Türkçe rehber için: [INSTALL_TR.md](INSTALL_TR.md) · Interactive offline setup page: [docs/setup.html](docs/setup.html)

This guide walks you through installing and verifying the **BtcTurk Global** MCP server and agent plugin across Claude Cowork, Claude Code, Claude Desktop, Google Antigravity, Gemini CLI, Cursor, VS Code / GitHub Copilot, OpenAI Codex CLI, Windsurf, Cline, Zed, and Docker.

---

## 1. Prerequisites

- **Node.js >= 20.0.0** (`node -v` to verify).
- **Zero runtime dependencies** — no `npm install` is required.
- Repository directory: `/path/to/btcturk-global-mcp`

```bash
git clone https://github.com/BurakB/btcturk-global-mcp.git
cd /path/to/btcturk-global-mcp
node -v
```

---

## 2. (Optional) Create a BtcTurk Global API Key

> **Public market data needs no API key.** Tickers, order books, public trades, exchange limits, currency/crypto channels, and public WebSocket channels work immediately without keys.

For balances, open orders, trading, or private WebSocket streams:

1. Log in to your account at `https://global.btcturk.com`.
2. Open `https://global.btcturk.com/account/api-access` **after** logging in (opening that URL while logged out lands on the home page after sign-in, so open it again once signed in).
3. Create an API key and enable only the permission groups you need:

| Permission Group | Endpoints Covered |
| --- | --- |
| **Total Funds** | `GET /api/v1/users/balances` |
| **Trade** | `POST /api/v1/order`, `DELETE /api/v1/order`, `DELETE /api/v1/order/{id}`, `GET /api/v1/openOrders`, `GET /api/v1/allOrders`, `GET /api/v1/order/{orderId}` |
| **Account** | `GET /api/v1/users/transactions/trade`, `GET /api/v1/users/transactions/crypto`, `GET /api/v1/volumes` |
| **WebSocket** | Authenticated WebSocket login (message type `114`) |
| **Crypto Asset Withdrawal** | Deposit address lookups, whitelisted withdrawal address lookups, and creating/reading crypto withdrawals |

*(Leave **Crypto Asset Withdrawal** disabled unless you explicitly intend to initiate withdrawals from an agent.)*

---

## 3. Save Credentials Once (OS Keychain + `0600` Fallback)

```bash
node ./bin/install.mjs --configure
```

The interactive configurator prompts for:
1. **API Public Key (`X-PCK`)**
2. **API Secret (Base64)** — stored in your OS keychain (`security` on macOS, `secret-tool` on Linux, `PasswordVault` on Windows). Pass `--no-keychain` to write only to `~/.config/btcturk-global/credentials.json` (mode `0600`).
3. **Allow spot trading?** (`Y/n` — choose `n` for read-only testing).
4. **Allow crypto withdrawals?** (`y/N` — disabled by default for safety; live withdrawals still require e-mail confirmation within 1 hour).
5. **Max order notional cap (`BTCTURK_MAX_ORDER_NOTIONAL`)** — optional server-side cap such as `USDT:50,TRY:2000` that blocks oversized orders even if an agent client auto-approves tool calls.

Once saved, every installed agent platform reads from the same credential store automatically. You can also supply `BTCTURK_API_KEY` and `BTCTURK_API_SECRET` together via environment variables (never mix one half from env and one half from disk).

---

## 4. Install Into Your Agent Platform

### Claude Desktop (`.mcpb` one-click bundle)
```bash
npm run pack:mcpb
open ./dist/btcturk-global.mcpb
```
*(Or register via `claude_desktop_config.json`: `node ./bin/install.mjs --target claude-desktop`)*

### Claude Code / Claude Cowork
- Load the full plugin (MCP server + skills + slash commands + subagent):
  ```bash
  claude --plugin-dir /path/to/btcturk-global-mcp
  ```
- Or print the non-destructive MCP registration command:
  ```bash
  node ./bin/install.mjs --target claude-code
  ```
  *(Pass `--write-claude-json` only if you want the script to edit `~/.claude.json` directly.)*

### Google Antigravity
```bash
node ./bin/install.mjs --target antigravity
```
Copies a self-contained bundle (including `server/` and `package.json`) into `~/.gemini/config/plugins/btcturk-global/`.

### Google Gemini CLI
```bash
gemini extensions install https://github.com/BurakB/btcturk-global-mcp
# or from a local clone / ~/.gemini/settings.json:
gemini extensions install /path/to/btcturk-global-mcp
node ./bin/install.mjs --target gemini
```

### Cursor
```bash
node ./bin/install.mjs --target cursor
```

### VS Code / GitHub Copilot
```bash
node ./bin/install.mjs --target vscode
```
Writes to your user-level `Code/User/mcp.json` (`"servers"`) without touching the repository's `.vscode/mcp.json`.

### OpenAI Codex CLI
```bash
node ./bin/install.mjs --target codex
```

### Windsurf / Cline / Zed / Generic MCP Clients
```bash
node ./bin/install.mjs --target windsurf     # or cline, zed
node ./bin/install.mjs --target print-config # Print JSON snippets
```

### Docker (Minimal `node:24-alpine` Container)
```bash
npm run docker:build
docker run -i --rm --read-only \
  -e BTCTURK_API_KEY \
  -e BTCTURK_API_SECRET \
  -e BTCTURK_MAX_ORDER_NOTIONAL=USDT:50 \
  btcturk-global-mcp:latest
```

---

## 5. Verify Installation

### Terminal Checks
```bash
npm test              # Offline unit & integration suite (28 tests)
npm run smoke -- --ws # Live read-only public REST + WebSocket check (11 checks)
npm run docker:smoke  # Full offline suite + live public REST/WS inside Alpine Linux
```

### First Prompt Inside Your Agent
Restart or reload your agent client, then run:
> *"Check my BtcTurk Global connection (`btcturk_account_status`), fetch the BTCUSDT ticker, and list my non-zero balances."*

Test order validation safely with `dryRun`:
> *"Validate a 15 USDT market buy on BTCUSDT using `btcturk_validate_order` and show the estimated fill price and slippage without submitting an order."*

---

## 6. Critical API Rules & Troubleshooting

- **Market BUY `quantity` is quote currency:** `orderMethod="market"` + `orderType="buy"` uses `denominatorScale` (quote asset, e.g., USDT). Market `sell` and all `limit` orders use `numeratorScale` (base asset, e.g., BTC).
- **Stop orders are unsupported via API:** `stoplimit` and `stopmarket` always return `400 ORDER_METHOD_NOT_SUPPORTED` (`1134`).
- **Rate limits:** `3` requests / `500` ms and `60` requests / `10` s (enforced automatically by the server).
- **Troubleshooting `401 Unauthorized`:**
  1. Verify system clock sync with UTC via NTP (`X-Stamp` allows `-5000` ms default, up to `60000` ms via `X-Nonce`, and `+5000` ms forward). Inside a Docker/Colima VM, pass `-e BTCTURK_NONCE_MS=60000` or restart the VM if its clock drifted.
  2. Confirm the API key has the required permission group (`Total Funds`, `Trade`, `Account`, `WebSocket`, or `Crypto Asset Withdrawal`).
  3. If IP whitelisting is enabled on the key, verify your current egress IP is whitelisted.
  *(Warning: `10` invalid-signature or unknown-key requests within `1` minute trigger a `60`-second `429` block.)*
