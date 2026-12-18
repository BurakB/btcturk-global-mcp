---
description: Check BtcTurk Global & Kripto API setup, credential status, permissions, and server clock sync
argument-hint: "[global|kripto]"
---

Run `btcturk_account_status` with `checkServerTime: true` (and `platform` from `$ARGUMENTS` if provided).
Report:
1. Configuration and credential source for both `global` and `kripto` (`credentialSource`, `secretStorage`, masked public keys `maskedApiKey`). Never reveal any secret.
2. Trading/withdrawal safety flags (`allowTrading`, `allowWithdrawals`, `maxOrderNotional`).
3. Connectivity and `estimatedClockSkewMs` relative to `serverTime`.
4. If not configured, guide the user through creating an API key (`https://global.btcturk.com/account/api-access` for Global or `https://kripto.btcturk.com/hesap/api-erisimi` for Kripto) and running `node ./bin/install.mjs --target <platform> --configure --platform <global|kripto>`.
