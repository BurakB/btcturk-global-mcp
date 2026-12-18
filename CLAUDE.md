# BtcTurk MCP Plugin for Claude Code & Claude Cowork

Use the bundled `btcturk-mcp` MCP server and skills (`skills/btcturk-*`) for all BtcTurk Global and BtcTurk Kripto API operations.

- **Single Source of Truth:** `https://global.btcturk.com/apidoc/llms-full.txt` (Global) and `https://docs.btcturk.com` (Kripto). Never guess endpoints, parameters, or error codes.
- **Dual Platform:** Pass `platform: "global"` or `"kripto"` (defaults to `BTCTURK_PLATFORM`, default `"global"`). Graph Klines/OHLC, Fiat transactions, Travel Rule declarations, and stop orders (`stoplimit`/`stopmarket` + `stopPrice`) are Kripto-only.
- **Before Placing Orders:** Always run `btcturk_validate_order` (or `btcturk_submit_order` with `dryRun: true`) and confirm details with the user.
- **Market Buy Rule:** For `orderMethod="market"` (or `"stopmarket"`) and `orderType="buy"`, `quantity` is in the **quote** asset (`denominatorScale`). All other orders use **base** asset (`numeratorScale`).
- **Stop Orders:** Unsupported on Global (`1134 ORDER_METHOD_NOT_SUPPORTED`); supported on Kripto with `stopPrice`.
- **Credentials:** Configured via `BTCTURK_API_KEY`/`BTCTURK_API_SECRET` (Global) and `BTCTURK_KRIPTO_API_KEY`/`BTCTURK_KRIPTO_API_SECRET` (Kripto), OS keychain + `~/.config/btcturk/credentials.json` (`node ./bin/install.mjs --configure --platform <global|kripto>`), or `BTCTURK_MAX_ORDER_NOTIONAL`. Never print or log API secrets.
