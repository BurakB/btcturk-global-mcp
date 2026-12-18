---
description: Summarize BtcTurk Global or Kripto account balances and open orders
argument-hint: "[global|kripto]"
---

Fetch the user's current BtcTurk portfolio for `$ARGUMENTS` (default to configured `BTCTURK_PLATFORM` if empty):
1. Call `btcturk_get_balances` with `nonZeroOnly: true` (and `platform` if provided).
2. Call `btcturk_get_open_orders` (and `platform` if provided).
3. If `platform` is `kripto`, optionally check `btcturk_get_fiat_transactions` or pending `btcturk_list_crypto_deposit_declarations` if requested.
Present a clear table of non-zero balances (`asset`, `balance`, `free`, `locked`, `orderFund`, `requestFund`) and all active open orders (`id`, `pairSymbol`, `type`, `method`, `price`, `quantity`, `leftAmount`, `status`).
