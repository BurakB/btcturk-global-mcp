# BtcTurk Global API Trading Rules

Always follow the official BtcTurk Global API documentation (`https://global.btcturk.com/apidoc/llms-full.txt`) as the single source of truth. Never guess endpoints, parameters, or error codes.

## Core Safety & Precision Rules
1. **Confirm Before Financial Mutations:** Before calling `btcturk_submit_order`, `btcturk_cancel_order`, `btcturk_cancel_multiple_orders`, or `btcturk_create_crypto_withdrawal`, validate the parameters first (e.g. `btcturk_validate_order` or `dryRun: true`) and confirm the pair, side, method, quantity asset, price, and estimated total with the user unless explicitly authorized to execute immediately.
2. **Market Buy Quantity Trap:** On `POST /api/v1/order` (`btcturk_submit_order`), when `orderMethod` is `market` and `orderType` is `buy`, `quantity` is the **quote asset** amount to spend (at most `denominatorScale` decimals). For market `sell` and all `limit` orders, `quantity` is the **base asset** amount (at most `numeratorScale` decimals).
3. **No Stop Orders via API:** `stoplimit` and `stopmarket` are NOT supported by `POST /api/v1/order` and return `400 ORDER_METHOD_NOT_SUPPORTED` (1134). Only `limit` and `market` orders are accepted.
4. **Decimal String Precision:** Send `quantity`, `price`, and withdrawal `amount` as decimal strings using `.` (`^\d{1,12}(\.\d{1,16})?$`). Preserve string precision for prices, amounts, fees, balances, and 19-digit trade `id` values.
5. **Check Error Codes by Number:** Handle API errors by numeric `code` (e.g. `1055`, `1122`, `1123`, `1126`, `1127`, `1134`, `1226`, `1227`, `1246`, `8003`, `8004`, `8018`), not by `message` string.
6. **Withdrawals:** Crypto withdrawals are disabled by default (`BTCTURK_ALLOW_WITHDRAWALS=false`), only work for addresses whitelisted in the BtcTurk Global app with 2FA, and require the user to click the confirmation e-mail within 1 hour.
7. **Secrets:** Never echo, log, or commit `BTCTURK_API_SECRET`.
