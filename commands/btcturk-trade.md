---
description: Validate and dry-run a BtcTurk Global spot order before confirming execution
argument-hint: "<buy|sell> <limit|market> <PAIR> <QUANTITY> [PRICE]"
---

Parse the trade request from `$ARGUMENTS`:
1. Inspect `btcturk_get_exchange_info` for the requested pair and `btcturk_get_ticker` for current market context.
2. Check available `free` balance via `btcturk_get_balances` (quote asset for buy, base asset for sell).
3. Call `btcturk_validate_order` (and/or `btcturk_submit_order` with `dryRun: true`). Remember: market BUY `quantity` is in the quote asset (`denominatorScale`), whereas market SELL and all LIMIT orders use the base asset (`numeratorScale`); stop orders are not supported by the API.
4. Present the validated order details and ask the user for explicit confirmation before executing `btcturk_submit_order` with `dryRun: false`.
