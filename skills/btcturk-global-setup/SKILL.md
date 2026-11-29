---
name: btcturk-global-setup
description: Guide the user to create BtcTurk Global API keys, configure permissions, check NTP clock sync, and install or troubleshoot the BtcTurk Global plugin across any agent platform.
---

# BtcTurk Global API Setup & Troubleshooting

## 1. Creating an API Key
Direct the user to:
1. Log in at `https://global.btcturk.com`
2. Open `https://global.btcturk.com/account/api-access` (note: opening this link while logged out redirects to the home page after login, so open it again once logged in)
3. Enable only the permission groups needed:
   - **Total Funds**: `GET /api/v1/users/balances`
   - **Trade**: `POST /api/v1/order`, `DELETE /api/v1/order`, `DELETE /api/v1/order/{id}`, `GET /api/v1/openOrders`, `GET /api/v1/allOrders`, `GET /api/v1/order/{orderId}`
   - **Account**: `GET /api/v1/users/transactions/trade`, `GET /api/v1/users/transactions/crypto`, `GET /api/v1/volumes`
   - **WebSocket**: Authenticated WebSocket login (type `114`)
   - **Crypto Asset Withdrawal**: Deposit address lookups, whitelisted withdrawal address lookups, and creating/reading crypto withdrawals

## 2. Configuring Credentials
Users can configure credentials in any of three ways:
- Environment variables: `BTCTURK_API_KEY`, `BTCTURK_API_SECRET` (optional: `BTCTURK_ALLOW_TRADING=true`, `BTCTURK_ALLOW_WITHDRAWALS=false`, `BTCTURK_MAX_ORDER_NOTIONAL`, `BTCTURK_NONCE_MS=5000`)
- Universal installer CLI: `node ./bin/install.mjs --target <platform> --configure` (stores the secret in your OS keychain when available with `0600` JSON fallback at `~/.config/btcturk-global/credentials.json`)
- Native platform secret prompts (Claude Desktop `.mcpb` `user_config`, Gemini CLI `settings` keychain, VS Code `inputs`)

## 3. Troubleshooting `401 Unauthorized`
Run `btcturk_account_status` (`checkServerTime: true`) and check in order:
1. `X-PCK`, `X-Stamp`, `X-Signature` headers are present.
2. Local clock is synced with UTC via NTP (`now - X-Nonce <= X-Stamp <= now + 5000`, where `X-Nonce` defaults to `5000` ms and caps at `60000` ms).
3. Signature matches `Base64(HMAC-SHA256(Base64Decode(apiSecret), apiKey + X-Stamp))`.
4. Egress IP matches the API key IP allowlist.
5. The API key has the exact permission group required by that endpoint.
*(Warning: 10 invalid-signature or unknown-key requests in 1 minute triggers a 60-second `429` block.)*
