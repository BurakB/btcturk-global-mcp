---
description: Check BtcTurk Global API setup, credential status, permissions, and server clock sync
---

Run `btcturk_account_status` with `checkServerTime: true`.
Report:
1. Whether credentials are configured (and which source: env vs credentials file) with masked public key (`maskedApiKey`). Never reveal any secret.
2. Trading/withdrawal safety flags (`allowTrading`, `allowWithdrawals`).
3. Connectivity and `estimatedClockSkewMs` relative to `serverTime`.
4. If not configured, guide the user through creating an API key at `https://global.btcturk.com/account/api-access` and running `node ./bin/install.mjs --target <platform> --configure` (or setting `BTCTURK_API_KEY` and `BTCTURK_API_SECRET`).
