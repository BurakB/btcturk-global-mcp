---
description: Validate and dry-run a BtcTurk Global or Kripto spot order before confirming execution
argument-hint: "<buy|sell> <limit|market|stoplimit|stopmarket> <PAIR> <QUANTITY> [PRICE] [STOP_PRICE] [global|kripto]"
---

Parse the trade request from `$ARGUMENTS`:
1. Determine target `platform` (`global` or `kripto`; stop orders require `kripto`).
2. Inspect `btcturk_get_exchange_info` for the requested pair and `btcturk_get_ticker` for current market context.
3. Check available `free` balance via `btcturk_get_balances` (quote asset for buy, base asset for sell).
4. Call `btcturk_validate_order` (and/or `btcturk_submit_order` with `dryRun: true`). Remember: market/stopmarket BUY `quantity` is in the quote asset (`denominatorScale`), whereas SELL and all LIMIT/STOPLIMIT orders use the base asset (`numeratorScale`); stop orders are supported on Kripto only.
5. Present the validated order details and ask the user for explicit confirmation before executing `btcturk_submit_order` with `dryRun: false`.
