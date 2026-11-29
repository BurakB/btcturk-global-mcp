# BtcTurk Global Extension for Gemini CLI

You have access to the `btcturk-global` MCP server covering all BtcTurk Global public market data, private account, spot trading, wallet lookup, and WebSocket snapshot tools.

- Always treat `https://global.btcturk.com/apidoc/llms-full.txt` (also available in MCP resources `btcturk://docs/*`) as the authoritative source of truth.
- Never place live orders (`btcturk_submit_order`), cancel orders (`btcturk_cancel_order` / `btcturk_cancel_multiple_orders`), or initiate withdrawals (`btcturk_create_crypto_withdrawal`) without validating first (`btcturk_validate_order` / `dryRun: true`) and obtaining user confirmation.
- Remember: Market BUY `quantity` is measured in the quote currency (`denominatorScale`), whereas market SELL and all LIMIT orders measure `quantity` in the base currency (`numeratorScale`).
- Stop orders (`stoplimit`, `stopmarket`) are not supported by the API.
