---
name: btcturk-global-market-analysis
description: Analyze BtcTurk Global public market data, tickers, order books, spreads, recent trades, currency/crypto channels, and realtime WebSocket feeds without needing API keys.
---

# BtcTurk Global Market Analysis

All public market data endpoints work without authentication. Remember that public and private requests share the global rate limits (3 requests per 500ms, 60 per 10 seconds).

## Public Tool Workflow
1. **Exchange Metadata (`btcturk_get_exchange_info`):** Inspect `symbols`, `numeratorScale`, `denominatorScale`, `filters`, `orderMethods`, and `currencyOperationBlocks` (case-insensitive match against `channelSymbol` from `btcturk_get_currency_channels`). Cached 30s server-side.
2. **Price Snapshot (`btcturk_get_ticker` / `btcturk_get_ticker_by_currency`):** Check `last`, `bid`, `ask`, `high`, `low`, `open`, `volume`, `daily`, and `dailyPercent`.
3. **Depth & Spread (`btcturk_get_orderbook`):** Up to 100 levels per side (`bids` and `asks` as `[price, amount]` string tuples). Prefer `btcturk_ws_snapshot` (`orderbook` / `obdiff` channels) for continuous monitoring instead of tight polling.
4. **Recent Taker Flow (`btcturk_get_trades`):** Returns `1`-`50` recent executions (`last` outside `1..50` is rejected, not clamped). `side` is the taker's side (`buy` = buyer took liquidity).
5. **Reference & Network Routes:**
   - `btcturk_get_pairs`: raw pair precision & `isEnabled`.
   - `btcturk_get_currencies`: raw currency list (`isEnabled: false` means suspended).
   - `btcturk_get_currency_channels`: `id` -> `currencyChannelId` for deposit addresses; `channelSymbol` -> `asset` for crypto withdrawals.
   - `btcturk_get_crypto_channels`: `id` -> `cryptoChannelId` for withdrawal addresses.
