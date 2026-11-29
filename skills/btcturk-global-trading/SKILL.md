---
name: btcturk-global-trading
description: Execute validated spot trades, manage open orders, check balances/fills, and safely handle errors and WebSocket events on BtcTurk Global. Use whenever the user asks to buy, sell, place/cancel orders, check portfolio balances, or inspect order history on BtcTurk Global.
---

# BtcTurk Global Spot Trading Workflow

Use `https://global.btcturk.com/apidoc/llms-full.txt` (and MCP resources `btcturk://docs/api-reference`, `btcturk://docs/error-codes`, `btcturk://docs/permissions`) as the single source of truth. Never invent endpoints, parameters, or error codes.

## Pre-Trade Checklist (Mandatory)

1. **Check Pair Rules (`btcturk_get_exchange_info`):**
   - Pass `pairSymbol` (e.g. `BTCUSDT` or `BTC_USDT`) to fetch:
     - `status` (must be `TRADING`)
     - `orderMethods` (e.g. `["MARKET", "LIMIT"]`; stop orders `stoplimit`/`stopmarket` are **not** accepted by the API and return `1134 ORDER_METHOD_NOT_SUPPORTED`)
     - `numeratorScale` (max base decimals) & `denominatorScale` (max price decimals, AND max decimals for market BUY `quantity`)
     - `filters[].minPrice`, `filters[].maxPrice`, `filters[].minExchangeValue`
     - `minimumLimitOrderPrice`, `maximumLimitOrderPrice`
2. **Understand the Market BUY `quantity` Rule:**
   - **Market BUY (`orderMethod="market"`, `orderType="buy"`):** `quantity` is the **quote asset** amount to spend (at most `denominatorScale` decimals, e.g. `"100"` on `BTCUSDT` spends 100 USDT). `price` is ignored.
   - **Market SELL and all LIMIT orders:** `quantity` is the **base asset** amount (at most `numeratorScale` decimals).
3. **Check Balances (`btcturk_get_balances`):**
   - Verify `free` balance covers the order total plus trading fees (`1055 BALANCE_NOT_ENOUGH`, or `1122 FAILED_ORDER_WITH_OPEN_ORDERS` if funds are locked in open orders).
4. **Validate Before Submitting (`btcturk_validate_order` or `dryRun: true`):**
   - Run `btcturk_validate_order` first and present the exact pair, side, method, quantity (with asset symbol), price (if limit), estimated quote notional, and `newOrderClientId` to the user for explicit confirmation before calling `btcturk_submit_order` with `dryRun: false`.

## Safe Retries & Idempotency
- Always provide or record `newOrderClientId` (<= 50 chars, unique per account for 24h).
- If a submission times out or returns `1117 FAILED_SET_ORDER_UNEXPECTED`, check `btcturk_get_open_orders` or `btcturk_get_all_orders` before placing a new order with a new client id. If you retry with the same `newOrderClientId` and the original succeeded, the API returns `1246 DUPLICATE_CLIENT_ORDER_ID` with `data.id`.
- Cancelling multiple orders (`btcturk_cancel_multiple_orders`) is **not atomic**: inspect both `success` and `data.uncancelledOrders` even when HTTP status is `200`.

## Realtime Account Monitoring (`btcturk_ws_snapshot`)
- WebSocket URL: `wss://ws.global.btcturk.com` (HTTP/1.1 only; requires `WebSocket` permission for login type `114`).
- Login reply carries type `114` (not `115`).
- `201` (Balance Updated): opaque payload — re-read `btcturk_get_balances`.
- `423` (User Trade): no `type` inside payload; `id` is a 19-digit string; REST trade history is authoritative for fees.
- `451` / `452` (Order Inserted / Cancelled): `numLeft` is unfilled base amount, while `denomLeft` is the order's total quote value (not a remainder).
