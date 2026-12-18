# GitHub Copilot Instructions — BtcTurk MCP Trading Plugin (Global & Kripto)

When helping the user inspect markets or trade with BtcTurk Global or BtcTurk Kripto:
- Use the `btcturk-mcp` MCP tools (`btcturk_get_ticker`, `btcturk_get_exchange_info`, `btcturk_get_klines`, `btcturk_validate_order`, `btcturk_submit_order`, `btcturk_get_balances`, etc.), passing `platform: "global"` or `"kripto"` as needed.
- Follow `https://global.btcturk.com/apidoc/llms-full.txt` (Global) and `https://docs.btcturk.com` (Kripto) strictly; never invent endpoints, parameters, or error codes.
- Always validate orders via `btcturk_validate_order` and ask explicit confirmation before submitting or cancelling orders, initiating withdrawals, or confirming Travel Rule deposit declarations.
- Note that market/stopmarket BUY `quantity` is quote asset (`denominatorScale`), while SELL and LIMIT/STOPLIMIT orders use base asset (`numeratorScale`). Stop orders (`stoplimit`, `stopmarket`) are not supported on BtcTurk Global (`1134`) and are supported on BtcTurk Kripto only.
