# BtcTurk MCP Extension for Gemini CLI

You have access to the `btcturk-mcp` MCP server covering both **BtcTurk Global** (`platform="global"`) and **BtcTurk Kripto** (`platform="kripto"`) public market data, Graph Klines/OHLC, private account, spot trading, Travel Rule declarations, wallet lookup, and WebSocket snapshot tools.

- Always treat `https://global.btcturk.com/apidoc/llms-full.txt` (Global), `https://docs.btcturk.com` (Kripto), and MCP resources `btcturk://docs/*` as the authoritative source of truth.
- Never place live orders (`btcturk_submit_order`), cancel orders (`btcturk_cancel_order` / `btcturk_cancel_multiple_orders`), initiate withdrawals (`btcturk_create_crypto_withdrawal`), or confirm Travel Rule declarations (`btcturk_confirm_crypto_deposit_declaration`) without validating first (`btcturk_validate_order` / `dryRun: true`) and obtaining user confirmation.
- Remember: Market/StopMarket BUY `quantity` is measured in the quote currency (`denominatorScale`), whereas SELL and LIMIT/STOPLIMIT orders measure `quantity` in the base currency (`numeratorScale`).
- Stop orders (`stoplimit`, `stopmarket`) are unsupported on BtcTurk Global (`1134 ORDER_METHOD_NOT_SUPPORTED`) and supported on BtcTurk Kripto with `stopPrice`.
