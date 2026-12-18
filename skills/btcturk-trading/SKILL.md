---
name: btcturk-trading
description: Execute validated spot trades, stop orders (Kripto only), open order management, balances/fills, and WebSocket events on BtcTurk Global and BtcTurk Kripto. Use whenever the user asks to buy, sell, place/cancel orders, check portfolio balances, or inspect order history on BtcTurk.
---

# BtcTurk Spot Trading Workflow (Global & Kripto)

Use `https://global.btcturk.com/apidoc/llms-full.txt` (Global), `https://docs.btcturk.com` (Kripto), and MCP resources `btcturk://docs/api-reference`, `btcturk://docs/error-codes`, `btcturk://docs/permissions` as the single source of truth. Never invent endpoints, parameters, or error codes.

## Platform Selection
- Every tool accepts optional `platform: "global" | "kripto"` (defaults to `BTCTURK_PLATFORM`, which defaults to `"global"`).
- Always confirm which platform (`global` for USDT/USDC pairs like `BTCUSDT`, or `kripto` for TRY/USDT pairs like `BTCTRY`) before staging an order.

## Pre-Trade Checklist (Mandatory)

1. **Check Pair Rules (`btcturk_get_exchange_info`):**
   - Pass `platform` and `pairSymbol` (e.g. `BTCUSDT`, `BTCTRY`, `BTC_TRY`) to fetch:
     - `status` (must be `TRADING`)
     - `orderMethods` (Global: `limit` / `market` only; Kripto: also `stoplimit` / `stopmarket`)
     - `numeratorScale` (max base decimals) & `denominatorScale` (max price/stopPrice decimals, AND max decimals for market/stopmarket BUY `quantity`)
     - `filters[].minPrice`, `filters[].maxPrice`, `filters[].minExchangeValue`
     - `minimumLimitOrderPrice`, `maximumLimitOrderPrice`
2. **Stop Orders (Kripto Only):**
   - **BtcTurk Global:** Stop orders (`stoplimit`, `stopmarket`) are **not** accepted and return `1134 ORDER_METHOD_NOT_SUPPORTED`.
   - **BtcTurk Kripto:** `stoplimit` (requires `price` + `stopPrice`) and `stopmarket` (requires `stopPrice`) are supported. `stopPrice` precision must not exceed `denominatorScale` (`1128`). Trigger boundary errors return `1124` or `1125`.
3. **Understand the Market BUY `quantity` Rule:**
   - **Market / StopMarket BUY (`orderMethod="market"` or `"stopmarket"`, `orderType="buy"`):** `quantity` is the **quote asset** amount to spend (at most `denominatorScale` decimals, e.g. `"100"` on `BTCUSDT` spends 100 USDT, `"1000"` on `BTCTRY` spends 1000 TRY). `price` is ignored.
   - **Market / StopMarket SELL and all LIMIT / STOPLIMIT orders:** `quantity` is the **base asset** amount (at most `numeratorScale` decimals).
4. **Check Balances (`btcturk_get_balances`):**
   - Verify `free` balance covers the order total plus trading fees (`1055 BALANCE_NOT_ENOUGH`, or `1122 FAILED_ORDER_WITH_OPEN_ORDERS` if funds are locked in open orders).
5. **Validate Before Submitting (`btcturk_validate_order` or `dryRun: true`):**
   - Run `btcturk_validate_order` first and present the exact platform, pair, side, method, quantity (with asset symbol), price / stopPrice, estimated quote notional, and `newOrderClientId` to the user for explicit confirmation before calling `btcturk_submit_order` with `dryRun: false`.

## Travel Rule Deposit Declarations (Kripto Only)
- On BtcTurk Kripto, crypto deposits may require a Travel Rule declaration before funds reflect in the wallet:
  1. List supported source exchanges with `btcturk_get_exchanges`.
  2. List pending declarations with `btcturk_list_crypto_deposit_declarations`.
  3. Stage with `btcturk_confirm_crypto_deposit_declaration` (`dryRun: true`) and obtain explicit user confirmation before submitting live.

## Safe Retries & Idempotency
- Always provide or record `newOrderClientId` (<= 50 chars, unique per account for 24h).
- If a submission times out or returns `1117 FAILED_SET_ORDER_UNEXPECTED`, check `btcturk_get_open_orders` or `btcturk_get_all_orders` before placing a new order with a new client id. If you retry with the same `newOrderClientId` and the original succeeded, the API returns `1246 DUPLICATE_CLIENT_ORDER_ID` with `data.id`.
- Cancelling multiple orders (`btcturk_cancel_multiple_orders`) is **not atomic**: inspect both `success` and `data.uncancelledOrders` even when HTTP status is `200`.

## Realtime Account Monitoring (`btcturk_ws_snapshot`)
- WebSocket URLs (HTTP/1.1 only; requires `WebSocket` permission for login type `114`):
  - Global: `wss://ws.global.btcturk.com`
  - Kripto: `wss://ws-feed-pro.btcturk.com`
- Login reply carries type `114` (not `115`).
- `201` (Balance Updated): opaque payload — re-read `btcturk_get_balances`.
- `423` (User Trade): no `type` inside payload; `id` is a 19-digit string; REST trade history is authoritative for fees.
- `451` / `452` (Order Inserted / Cancelled): `numLeft` is unfilled base amount, while `denomLeft` is the order's total quote value (not a remainder). `428` is TradingView candle stream and `453` is order updated on Kripto.
