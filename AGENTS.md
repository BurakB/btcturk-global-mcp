# BtcTurk MCP Agent Plugin (Global & Kripto)

This repository provides a universal, zero-dependency MCP server (`btcturk-mcp`) and cross-platform agent plugin for trading and market data on both **BtcTurk Global** (`https://api.global.btcturk.com`, `wss://ws.global.btcturk.com`) and **BtcTurk Kripto** (`https://api.btcturk.com`, `https://graph-api.btcturk.com`, `wss://ws-feed-pro.btcturk.com`).

## Authoritative Reference
- BtcTurk Global API docs: `https://global.btcturk.com/apidoc/llms-full.txt`
- BtcTurk Kripto API docs: `https://docs.btcturk.com`
- Built-in MCP resources: `btcturk://docs/api-reference`, `btcturk://docs/error-codes`, `btcturk://docs/permissions`

## Critical Trading & Integration Rules
- **Dual-platform routing:** Every tool accepts optional `platform: "global" | "kripto"` (defaults to `BTCTURK_PLATFORM`, default `"global"`). Kripto-only tools (`btcturk_get_klines`, `btcturk_get_ohlc`, `btcturk_get_fiat_transactions`, `btcturk_get_exchanges`, `btcturk_list_crypto_deposit_declarations`, `btcturk_confirm_crypto_deposit_declaration`) default to `"kripto"`.
- **Validate orders first:** Use `btcturk_get_exchange_info` and `btcturk_validate_order` (or `dryRun: true`) before `btcturk_submit_order`.
- **Market buy quantity is quote currency:** `orderMethod="market"` (or `"stopmarket"` on Kripto) + `orderType="buy"` uses `denominatorScale` (quote asset, e.g. USDT/TRY). Market sell and limit/stoplimit orders use `numeratorScale` (base asset, e.g. BTC).
- **Stop orders by platform:** Unsupported on **Global** (`1134 ORDER_METHOD_NOT_SUPPORTED`); supported on **Kripto** (`stoplimit`, `stopmarket` with `stopPrice`).
- **Graph API timestamps:** `btcturk_get_klines` and `btcturk_get_ohlc` require Unix timestamps in **seconds**, not milliseconds.
- **Rate limits:** Global enforces 3 requests / 500ms and 60 requests / 10s; Kripto enforces endpoint-specific windows (handled automatically per platform by the MCP server).
- **Partial cancel:** `btcturk_cancel_multiple_orders` (`DELETE /api/v1/order`) is non-atomic and can return HTTP 200 with `success: false` and `data.uncancelledOrders`.
- **WebSocket quirks:** HTTP/1.1 only; login reply type is `114` (not `115`); message `423` has no `type` inside its payload object; `201` payload is opaque (re-fetch balances); in `451`/`452`, `numLeft` is unfilled base amount while `denomLeft` is total quote value; Kripto adds `428` (`tradingView`) and `453` (`orderUpdated`).
- **Safety:** Never expose `BTCTURK_API_SECRET` or `BTCTURK_KRIPTO_API_SECRET`. Ask for confirmation before live order placement, cancellation, withdrawal, or deposit declaration confirmation.
