---
name: btcturk-market-analysis
description: Analyze BtcTurk Global and BtcTurk Kripto public market data, tickers, order books, spreads, recent trades, Kripto Graph API Klines/OHLC, currency/crypto channels, and realtime WebSocket feeds without needing API keys.
---

# BtcTurk Market Analysis (Global & Kripto)

All public market data and Graph API endpoints work without authentication. Pass `platform: "global"` (default) or `platform: "kripto"` on shared tools, or call Kripto Graph tools directly.

## Public Tool Workflow
1. **Exchange Metadata (`btcturk_get_exchange_info`):** Inspect `symbols`, `numeratorScale`, `denominatorScale`, `filters`, `orderMethods`, and `currencyOperationBlocks`. Cached 30s server-side per platform.
2. **Price Snapshot (`btcturk_get_ticker` / `btcturk_get_ticker_by_currency`):** Check `last`, `bid`, `ask`, `high`, `low`, `open`, `volume`, `daily`, and `dailyPercent`.
3. **Depth & Spread (`btcturk_get_orderbook`):** Up to 100 levels per side (`bids` and `asks` as `[price, amount]` string tuples). Prefer `btcturk_ws_snapshot` (`orderbook` / `obdiff` channels) for continuous monitoring instead of tight polling.
4. **Recent Taker Flow (`btcturk_get_trades`):** Returns `1`-`50` recent executions (`last` outside `1..50` is rejected, not clamped). `side` is the taker's side (`buy` = buyer took liquidity).
5. **Kripto Historical Chart Data (`btcturk_get_klines` & `btcturk_get_ohlc`, Kripto only):**
   - Hosted on `https://graph-api.btcturk.com` (`/v1/klines/history` and `/v1/ohlcs`).
   - **IMPORTANT:** `from` and `to` timestamps MUST be in **Unix seconds** (10 digits), NOT milliseconds.
   - `btcturk_get_klines` supports resolutions `1`, `5`, `15`, `30`, `60`, `240`, `1D`, `1W`, `1M`, `1Y`.
6. **Reference & Network Routes:**
   - **BtcTurk Global only** (on BtcTurk Kripto, use `btcturk_get_exchange_info` for pair & currency metadata):
     - `btcturk_get_pairs`: raw pair precision & `isEnabled`.
     - `btcturk_get_currencies`: raw currency list (`isEnabled: false` means suspended).
     - `btcturk_get_currency_channels`: `id` -> `currencyChannelId` for deposit addresses; `channelSymbol` -> `asset` for crypto withdrawals.
     - `btcturk_get_crypto_channels`: `id` -> `cryptoChannelId` for withdrawal addresses.
   - `btcturk_get_exchanges` (**BtcTurk Kripto only**): supported exchanges list for Travel Rule crypto deposit declarations.
