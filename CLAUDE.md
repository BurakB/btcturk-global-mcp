# BtcTurk Global Plugin for Claude Code & Claude Cowork

Use the bundled `btcturk-global` MCP server and skills (`skills/btcturk-global-*`) for all BtcTurk Global API operations.

- **Single Source of Truth:** `https://global.btcturk.com/apidoc/llms-full.txt` (do not guess endpoints, parameters, or error codes).
- **Before Placing Orders:** Always run `btcturk_validate_order` (or `btcturk_submit_order` with `dryRun: true`) and confirm details with the user.
- **Market Buy Rule:** For `orderMethod="market"` and `orderType="buy"`, `quantity` is in the **quote** asset (`denominatorScale`). All other orders use **base** asset (`numeratorScale`).
- **Stop Orders:** Not supported via API (`1134 ORDER_METHOD_NOT_SUPPORTED`).
- **Credentials:** Configured via `BTCTURK_API_KEY` and `BTCTURK_API_SECRET` env vars, OS keychain + `~/.config/btcturk-global/credentials.json` (`node ./bin/install.mjs --configure`), or `BTCTURK_MAX_ORDER_NOTIONAL` for a hard order notional cap. Never print or log `BTCTURK_API_SECRET`.
