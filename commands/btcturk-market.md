---
description: Inspect BtcTurk Global or Kripto ticker, order book, trading rules, and recent trades for a pair
argument-hint: "<PAIR_SYMBOL e.g. BTCUSDT or BTCTRY> [global|kripto]"
---

Inspect the BtcTurk market for `$ARGUMENTS` (default to `BTCUSDT` on `global`, or infer `kripto` if pair ends with `TRY` or `kripto` is specified):
1. Call `btcturk_get_exchange_info` with `pairSymbol` and `platform` to inspect `status`, `orderMethods`, `numeratorScale`, `denominatorScale`, and `filters`.
2. Call `btcturk_get_ticker` with `pairSymbol` and `platform`.
3. Call `btcturk_get_orderbook` with `pairSymbol`, `platform`, and `limit: 20`.
4. Call `btcturk_get_trades` with `pairSymbol`, `platform`, and `last: 20`.
5. On Kripto, optionally call `btcturk_get_klines` (with Unix seconds `from`/`to`) for candlestick trend context.
Summarize last price, 24h change, top-of-book bid/ask spread, minimum order notional (`minExchangeValue`), and recent taker buy/sell flow.
