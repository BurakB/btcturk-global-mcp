---
description: Summarize BtcTurk Global account balances and open orders
---

Fetch the user's current BtcTurk Global portfolio:
1. Call `btcturk_get_balances` with `nonZeroOnly: true`.
2. Call `btcturk_get_open_orders`.
Present a clear table of non-zero balances (`asset`, `balance`, `free`, `locked`, `orderFund`, `requestFund`) and all active open orders (`id`, `pairSymbol`, `type`, `method`, `price`, `quantity`, `leftAmount`, `status`).
