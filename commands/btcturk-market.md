---
description: Inspect BtcTurk Global ticker, order book, trading rules, and recent trades for a pair
argument-hint: "<PAIR_SYMBOL e.g. BTCUSDT>"
---

Inspect the BtcTurk Global market for `$ARGUMENTS` (default to `BTCUSDT` if empty):
1. Call `btcturk_get_exchange_info` with `pairSymbol` to inspect `status`, `orderMethods`, `numeratorScale`, `denominatorScale`, and `filters`.
2. Call `btcturk_get_ticker` with `pairSymbol`.
3. Call `btcturk_get_orderbook` with `pairSymbol` and `limit: 20`.
4. Call `btcturk_get_trades` with `pairSymbol` and `last: 20`.
Summarize last price, 24h change, top-of-book bid/ask spread, minimum order notional (`minExchangeValue`), and recent taker buy/sell flow.
