# BtcTurk Global Universal Agent Plugin

A **zero-dependency**, cross-platform AI agent plugin and **Model Context Protocol (MCP)** server built strictly from the official [BtcTurk Global API Documentation](https://global.btcturk.com/apidoc/llms-full.txt).

> **Disclaimer:** This is an unofficial, community-maintained open-source project and is not affiliated with, sponsored by, or endorsed by BtcTurk.

> **Setup Guides:** [English (INSTALL.md)](INSTALL.md) · [Türkçe (INSTALL_TR.md)](INSTALL_TR.md) · [Interactive Single-HTML Setup Page (docs/setup.html)](docs/setup.html)

---

## Requirements

- **Node.js >= 20.0.0** (uses only Node.js built-ins; zero `npm install` runtime dependencies)
- A BtcTurk Global API key from `https://global.btcturk.com/account/api-access` (optional for public market data; required for account, order, wallet, and private WebSocket endpoints)

---

## Quick Installation

### 1. Clone & Configure Credentials (Optional — Public Market Data Works Without Keys)
```bash
git clone https://github.com/BurakB/btcturk-global-mcp.git
cd btcturk-global-mcp
node ./bin/install.mjs --configure
```
By default on macOS (`security`), Linux (`secret-tool`), and Windows (`PasswordVault`), your API secret is stored in your **OS keychain** and non-secret metadata is written to `~/.config/btcturk-global/credentials.json` (`0600`). Pass `--no-keychain` to store only in the `0600` JSON file, or set `BTCTURK_API_KEY` and `BTCTURK_API_SECRET` environment variables together.

### 2. Install Into Your Agent Platform

> **Path note:** Bundled root/workspace manifests (`mcp.json`, `mcp_config.json`, `.cursor/mcp.json`) reference `./server/index.mjs` and assume the client's working directory is this repository root. Running `node ./bin/install.mjs --target <platform>` writes resolved absolute paths (and self-contained copies for Antigravity) so the server runs from any directory.

| Platform | Command / Method | Verification Status |
| --- | --- | --- |
| **MCP Stdio Protocol** | `node ./server/index.mjs` | Tested (automated stdio harness) |
| **Claude Desktop (`.mcpb`)** | `npm run pack:mcpb` then open `dist/btcturk-global.mcpb`, or `node ./bin/install.mjs --target claude-desktop` | `.mcpb` archive & `manifest.json` validated offline; Desktop UI unverified |
| **Claude Code / Cowork** | `claude --plugin-dir /path/to/btcturk-global-mcp` or `node ./bin/install.mjs --target claude-code` (prints `claude mcp add`; pass `--write-claude-json` to merge directly) | Manifests parsed offline; live Claude Code / Cowork VM unverified |
| **Google Antigravity** | `node ./bin/install.mjs --target antigravity` (installs self-contained copy into `~/.gemini/config/plugins/btcturk-global/`) | Plugin layout & installer tested offline; UI toggle unverified |
| **Google Gemini CLI** | `gemini extensions install https://github.com/BurakB/btcturk-global-mcp` or `node ./bin/install.mjs --target gemini` | `gemini-extension.json` parsed offline; Gemini CLI load unverified |
| **Cursor** | `node ./bin/install.mjs --target cursor` (or open repo with `.cursor/`) | Configs parsed offline; Cursor UI unverified |
| **VS Code / GitHub Copilot** | Open repo (auto-loads `.vscode/mcp.json`) or run `node ./bin/install.mjs --target vscode` (writes user `Code/User/mcp.json`, never touches repo) | `.vscode/mcp.json` & user-config installer tested offline; Copilot plugin registry unverified |
| **OpenAI Codex CLI** | `node ./bin/install.mjs --target codex` | TOML installer & manifest tested offline; Codex CLI unverified |
| **Windsurf / Cline / Zed** | `node ./bin/install.mjs --target windsurf` (or `cline`, `zed`) | Installer tested offline; client UIs unverified |
| **Generic MCP Client** | `node ./bin/install.mjs --target print-config` | Prints standard JSON snippet |

---

## Safety Guardrails & Features

- **Server-side order notional cap (`BTCTURK_MAX_ORDER_NOTIONAL`):** Optionally enforce a hard per-order notional limit in the server (e.g., `BTCTURK_MAX_ORDER_NOTIONAL=100` or per-quote `USDT:100,TRY:3500`). Even if an agent client auto-approves tool calls, orders exceeding the cap are blocked before `POST /api/v1/order`.
- **Market order book fill & slippage estimate:** `btcturk_validate_order` (and `btcturk_submit_order` with `dryRun: true`) walks live `/api/v2/orderbook` levels for market `buy` and `sell` orders to report `averageFillPrice`, `bestPrice`, `worstFillPrice`, `slippagePercent`, and liquidity sufficiency.
- **Withdrawals disabled by default:** `BTCTURK_ALLOW_WITHDRAWALS` defaults to `false`. Set `BTCTURK_ALLOW_WITHDRAWALS=true` explicitly to enable `btcturk_create_crypto_withdrawal` (live withdrawals still require 1-hour e-mail confirmation).
- **Market BUY `quantity` rule:** Market `buy` `quantity` is measured in the **quote** currency (`denominatorScale`, e.g., `USDT` on `BTCUSDT`), whereas market `sell` and all `limit` orders specify `quantity` in the **base** currency (`numeratorScale`).
- **Stop orders unsupported:** `stoplimit` and `stopmarket` are not accepted by `POST /api/v1/order` (`1134 ORDER_METHOD_NOT_SUPPORTED`).
- **Automatic rate limiting & `GET` `429` retry:** Sliding-window limiter (`3` req / `500` ms, `60` req / `10` s, `200` ms spacing), monotonic `X-Stamp`, and single `Retry-After` retry for idempotent `GET` requests (`POST`/`DELETE` never auto-retry).
- **Idempotency recovery:** `submitOrder` and `createCryptoWithdrawal` always attach `newOrderClientId` / `uniqueTransactionId` on timeout or network errors so you can safely check `btcturk_get_open_orders` / `btcturk_list_crypto_withdrawals` before retrying.

---

## API Key Permission Groups

| Group | Used By |
| --- | --- |
| **Total Funds** | `btcturk_get_balances` |
| **Trade** | `btcturk_get_open_orders`, `btcturk_get_all_orders`, `btcturk_get_order`, `btcturk_submit_order`, `btcturk_cancel_order`, `btcturk_cancel_multiple_orders` |
| **Account** | `btcturk_get_trade_transactions`, `btcturk_get_crypto_transactions`, `btcturk_get_trade_volumes` |
| **WebSocket** | `btcturk_ws_snapshot` with `authenticate: true` (type `114` login) |
| **Crypto Asset Withdrawal** | `btcturk_list_crypto_deposit_addresses`, `btcturk_get_crypto_deposit_address`, `btcturk_list_crypto_withdrawal_addresses`, `btcturk_get_crypto_withdrawal_address`, `btcturk_create_crypto_withdrawal`, `btcturk_list_crypto_withdrawals`, `btcturk_get_crypto_withdrawal` |

---

## Docker (Minimal Alpine Linux)

You can run the MCP server inside a minimal `node:24-alpine` non-root container (`Dockerfile` / `compose.yaml`):

```bash
# Build runtime image
npm run docker:build

# Run MCP stdio server interactively (read-only rootfs, optional API keys via env)
docker run -i --rm --read-only \
  -e BTCTURK_API_KEY \
  -e BTCTURK_API_SECRET \
  btcturk-global-mcp:latest

# Automatically build & run the full test suite inside Alpine Linux
npm run docker:test

# Run offline tests + live public REST/WebSocket smoke check inside Alpine Linux
npm run docker:smoke
```

---

## Development & Verification

```bash
npm test          # Run offline unit & integration tests (node --test)
npm run pack:mcpb # Build dist/btcturk-global.mcpb
npm run smoke     # Run live read-only public API smoke test (add -- --ws for WebSocket check)
npm run docker:test   # Build & run full test suite inside node:24-alpine
npm run docker:smoke  # Same as docker:test plus live public API/WS smoke test
```
