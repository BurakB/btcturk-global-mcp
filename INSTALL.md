# BtcTurk Universal Agent Plugin (`btcturk-mcp`) — From-Scratch Setup Guide

> **Disclaimer:** This is an unofficial, community-maintained open-source project and is not affiliated with BtcTurk.
> Türkçe rehber için: [INSTALL_TR.md](INSTALL_TR.md) · Interactive offline setup page: [docs/setup.html](docs/setup.html)

This guide walks you through installing and verifying the **BtcTurk MCP** server and agent plugin (supporting both **BtcTurk Global** and **BtcTurk Kripto**) across Claude Cowork, Claude Code, Claude Desktop, Google Antigravity, Gemini CLI, Cursor, VS Code / GitHub Copilot, OpenAI Codex CLI, Windsurf, Cline, Zed, and Docker.

---

## 1. Prerequisites

- **Node.js >= 20.0.0** (`node -v` to verify).
- **Zero runtime dependencies** — no `npm install` is required.
- Repository directory: `/path/to/btcturk-mcp`

```bash
git clone https://github.com/BurakB/btcturk-mcp.git
cd /path/to/btcturk-mcp
node -v
```

---

## 2. (Optional) Create API Keys for BtcTurk Global and/or BtcTurk Kripto

> **Public market data needs no API key.** Tickers, order books, public trades, Kripto Graph Klines/OHLC, exchange limits, currency/crypto channels, supported exchanges, and public WebSocket channels work immediately without keys.

For balances, open orders, trading, Travel Rule deposit declarations, or private WebSocket streams:

- **BtcTurk Global:** Log in at `https://global.btcturk.com`, then open `https://global.btcturk.com/account/api-access`.
- **BtcTurk Kripto:** Log in at `https://kripto.btcturk.com`, then open `https://kripto.btcturk.com/hesap/api-erisimi`.

*(If you open the API access URL while logged out, you will be redirected to the home page after login — open the API access link again once signed in.)*

Enable only the permission groups you need:

| Permission Group | Endpoints Covered |
| --- | --- |
| **Total Funds** | `GET /api/v1/users/balances` |
| **Trade** | `POST /api/v1/order`, `DELETE /api/v1/order`, `DELETE /api/v1/order/{id}`, `GET /api/v1/openOrders`, `GET /api/v1/allOrders`, `GET /api/v1/order/{orderId}` |
| **Account** | `GET /api/v1/users/transactions/trade`, `GET /api/v1/users/transactions/crypto`, `GET /api/v1/users/transactions/fiat` (Kripto), `GET /api/v1/volumes` |
| **WebSocket** | Authenticated WebSocket login (message type `114`) |
| **Crypto Asset Withdrawal** | Deposit/withdrawal address lookups, creating/reading crypto withdrawals, and Travel Rule deposit declarations (Kripto) |

*(Leave **Crypto Asset Withdrawal** disabled unless you explicitly intend to initiate withdrawals or confirm Travel Rule declarations from an agent.)*

---

## 3. Save Credentials Once (OS Keychain + `0600` Fallback)

Configure either or both platforms into the same credential store:

```bash
# Configure BtcTurk Global
node ./bin/install.mjs --configure --platform global

# Configure BtcTurk Kripto (preserves Global credentials)
node ./bin/install.mjs --configure --platform kripto
```

The interactive configurator prompts for:
1. **API Public Key (`X-PCK`)**
2. **API Secret (Base64)** — stored in your OS keychain (`security` on macOS, `secret-tool` on Linux, `PasswordVault` on Windows) under `global-api-secret` / `kripto-api-secret`. Pass `--no-keychain` to write only to `~/.config/btcturk/credentials.json` (mode `0600`).
3. **Allow spot trading?** (`Y/n` — choose `n` for read-only testing).
4. **Allow crypto withdrawals?** (`y/N` — disabled by default for safety; live withdrawals still require e-mail confirmation within 1 hour).
5. **Max order notional cap (`BTCTURK_MAX_ORDER_NOTIONAL`)** — optional server-side cap such as `USDT:50,TRY:2000` that blocks oversized orders even if an agent client auto-approves tool calls.

You can also pass `BTCTURK_PLATFORM` (`global` or `kripto`), `BTCTURK_API_KEY`/`BTCTURK_API_SECRET` (Global), and `BTCTURK_KRIPTO_API_KEY`/`BTCTURK_KRIPTO_API_SECRET` (Kripto) via environment variables (never mix one half from env and one half from disk).

---

## 4. Install Into Your Agent Platform

### Claude Desktop (`.mcpb` one-click bundle)
```bash
npm run pack:mcpb
open ./dist/btcturk-mcp.mcpb
```
*(Or register via `claude_desktop_config.json`: `node ./bin/install.mjs --target claude-desktop`)*

### Claude Code / Claude Cowork
- Load the full plugin (MCP server + skills + slash commands + subagent):
  ```bash
  claude --plugin-dir /path/to/btcturk-mcp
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
Copies a self-contained bundle (including `server/` and `package.json`) into `~/.gemini/config/plugins/btcturk-mcp/`.

### Google Gemini CLI
```bash
gemini extensions install https://github.com/BurakB/btcturk-mcp
# or from a local clone / ~/.gemini/settings.json:
gemini extensions install /path/to/btcturk-mcp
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
  -e BTCTURK_PLATFORM=global \
  -e BTCTURK_API_KEY \
  -e BTCTURK_API_SECRET \
  -e BTCTURK_KRIPTO_API_KEY \
  -e BTCTURK_KRIPTO_API_SECRET \
  -e BTCTURK_MAX_ORDER_NOTIONAL=USDT:50,TRY:2000 \
  btcturk-mcp:latest
```

---

## 5. Verify Installation

### Terminal Checks
```bash
npm test                                    # Offline unit & integration suite
npm run smoke -- --platform=both --ws       # Live read-only public REST + Graph + WS check (Global & Kripto)
npm run docker:smoke                        # Full offline suite + live public REST/WS inside Alpine Linux
```

### First Prompt Inside Your Agent
Restart or reload your agent client, then run:
> *"Check my BtcTurk connection (`btcturk_account_status`), fetch the BTCUSDT ticker on Global and BTCTRY ticker on Kripto, and list my non-zero balances."*

Test order validation safely with `dryRun`:
> *"Validate a 15 USDT market buy on BTCUSDT using `btcturk_validate_order` and show the estimated fill price and slippage without submitting an order."*

---

## 6. Critical API Rules & Troubleshooting

- **Market BUY `quantity` is quote currency:** `orderMethod="market"` (or `"stopmarket"` on Kripto) + `orderType="buy"` uses `denominatorScale` (quote asset, e.g., USDT or TRY). Market `sell` and all `limit`/`stoplimit` orders use `numeratorScale` (base asset, e.g., BTC).
- **Stop orders by platform:** `stoplimit` and `stopmarket` are rejected on **Global** (`1134 ORDER_METHOD_NOT_SUPPORTED`) and supported on **Kripto** (with `stopPrice`).
- **Kripto Graph API timestamps:** `btcturk_get_klines` and `btcturk_get_ohlc` require Unix timestamps in **seconds**, not milliseconds.
- **Rate limits:** Global enforces `3` requests / `500` ms and `60` requests / `10` s; Kripto enforces endpoint-specific limits (handled automatically per platform by the server).
- **Troubleshooting `401 Unauthorized`:**
  1. Verify system clock sync with UTC via NTP (`X-Stamp` allows `-5000` ms default, up to `60000` ms via `X-Nonce`, and `+5000` ms forward). Inside a Docker/Colima VM, pass `-e BTCTURK_NONCE_MS=60000` or restart the VM if its clock drifted.
  2. Confirm the API key belongs to the matching platform (`global` vs `kripto`) and has the required permission group.
  3. If IP whitelisting is enabled on the key, verify your current egress IP is whitelisted.
  *(Warning: `10` invalid-signature or unknown-key requests within `1` minute trigger a `60`-second `429` block.)*
