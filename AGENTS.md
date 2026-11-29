# BtcTurk Global Agent Plugin

This repository provides a universal, zero-dependency MCP server and cross-platform agent plugin for trading and market data on the **BtcTurk Global API** (`https://api.global.btcturk.com` and `wss://ws.global.btcturk.com`).

## Authoritative Reference
- Complete API docs: `https://global.btcturk.com/apidoc/llms-full.txt`
- Page index: `https://global.btcturk.com/apidoc/llms.txt`
- Built-in MCP resources: `btcturk://docs/api-reference`, `btcturk://docs/error-codes`, `btcturk://docs/permissions`

## Critical Trading & Integration Rules
- **Validate orders first:** Use `btcturk_get_exchange_info` and `btcturk_validate_order` (or `dryRun: true`) before `btcturk_submit_order`.
- **Market buy quantity is quote currency:** `orderMethod="market"` + `orderType="buy"` uses `denominatorScale` (quote asset, e.g. USDT). Market sell and limit orders use `numeratorScale` (base asset, e.g. BTC).
- **Stop orders unsupported:** Never attempt `stoplimit` or `stopmarket` via API (`1134 ORDER_METHOD_NOT_SUPPORTED`).
- **Rate limits:** 3 requests / 500ms and 60 requests / 10s (handled automatically by the MCP server).
- **Partial cancel:** `btcturk_cancel_multiple_orders` (`DELETE /api/v1/order`) is non-atomic and can return HTTP 200 with `success: false` and `data.uncancelledOrders`.
- **WebSocket quirks:** HTTP/1.1 only; login reply type is `114` (not `115`); message `423` has no `type` inside its payload object; `201` payload is opaque (re-fetch balances); in `451`/`452`, `numLeft` is unfilled base amount while `denomLeft` is total quote value.
- **Safety:** Never expose `BTCTURK_API_SECRET`. Ask for confirmation before live order placement, cancellation, or withdrawal.
