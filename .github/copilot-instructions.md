# GitHub Copilot Instructions — BtcTurk Global Trading Plugin

When helping the user inspect markets or trade with BtcTurk Global:
- Use the `btcturk-global` MCP tools (`btcturk_get_ticker`, `btcturk_get_exchange_info`, `btcturk_validate_order`, `btcturk_submit_order`, `btcturk_get_balances`, etc.).
- Follow `https://global.btcturk.com/apidoc/llms-full.txt` strictly; never invent endpoints, parameters, or error codes.
- Always validate orders via `btcturk_validate_order` and ask explicit confirmation before submitting or cancelling orders or initiating withdrawals.
- Note that market BUY `quantity` is quote asset (`denominatorScale`), while market SELL and LIMIT orders use base asset (`numeratorScale`). Stop orders are not supported by the API.
