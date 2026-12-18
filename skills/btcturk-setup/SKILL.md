---
name: btcturk-setup
description: Guide the user to create BtcTurk Global and BtcTurk Kripto API keys, configure permissions, check NTP clock sync, and install or troubleshoot btcturk-mcp across any agent platform.
---

# BtcTurk API Setup & Troubleshooting (Global & Kripto)

## 1. Creating an API Key
Direct the user to the appropriate portal:
- **BtcTurk Global:** Log in at `https://global.btcturk.com`, then open `https://global.btcturk.com/account/api-access`
- **BtcTurk Kripto:** Log in at `https://kripto.btcturk.com`, then open `https://kripto.btcturk.com/hesap/api-erisimi`

*(Note: opening the API access link while logged out redirects to the home page after login, so open it again once logged in.)*

Enable only the permission groups needed:
- **Total Funds**: `GET /api/v1/users/balances`
- **Trade**: `POST /api/v1/order`, `DELETE /api/v1/order`, `DELETE /api/v1/order/{id}`, `GET /api/v1/openOrders`, `GET /api/v1/allOrders`, `GET /api/v1/order/{orderId}`
- **Account**: `GET /api/v1/users/transactions/trade`, `GET /api/v1/users/transactions/crypto`, `GET /api/v1/users/transactions/fiat` (Kripto), `GET /api/v1/volumes`
- **WebSocket**: Authenticated WebSocket login (type `114`)
- **Crypto Asset Withdrawal**: Deposit/withdrawal address lookups, creating/reading crypto withdrawals, and Travel Rule deposit declarations (Kripto)

## 2. Configuring Credentials
Both platforms can be configured independently in one server:
- **Environment variables:**
  - Global: `BTCTURK_API_KEY`, `BTCTURK_API_SECRET`
  - Kripto: `BTCTURK_KRIPTO_API_KEY`, `BTCTURK_KRIPTO_API_SECRET`
  - Optional shared settings: `BTCTURK_PLATFORM` (`global` or `kripto`, default `global`), `BTCTURK_ALLOW_TRADING=true`, `BTCTURK_ALLOW_WITHDRAWALS=false`, `BTCTURK_MAX_ORDER_NOTIONAL`, `BTCTURK_NONCE_MS=5000`
- **Universal installer CLI:**
  - Global: `node ./bin/install.mjs --target <platform> --configure --platform global`
  - Kripto: `node ./bin/install.mjs --target <platform> --configure --platform kripto`
  - Stores secrets in your OS keychain (with `0600` JSON fallback at `~/.config/btcturk/credentials.json`).
- **Native platform secret prompts:** Claude Desktop `.mcpb` `user_config`, Gemini CLI `settings` keychain, VS Code `inputs`.

## 3. Troubleshooting `401 Unauthorized`
Run `btcturk_account_status` (`checkServerTime: true`, with `platform: "global"` or `"kripto"`) and check in order:
1. `X-PCK`, `X-Stamp`, `X-Signature` headers are present.
2. Local clock is synced with UTC via NTP (`now - X-Nonce <= X-Stamp <= now + 5000`, where `X-Nonce` defaults to `5000` ms and caps at `60000` ms).
3. Signature matches `Base64(HMAC-SHA256(Base64Decode(apiSecret), apiKey + X-Stamp))`.
4. Egress IP matches the API key IP allowlist.
5. The API key belongs to the matching platform (Global keys do not work on Kripto and vice versa) and includes the required permission group.
*(Warning: 10 invalid-signature or unknown-key requests in 1 minute triggers a 60-second `429` block.)*
