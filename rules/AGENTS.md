# BtcTurk API Trading Rules (Global & Kripto)

Always follow the official BtcTurk Global (`https://global.btcturk.com/apidoc/llms-full.txt`) and BtcTurk Kripto (`https://docs.btcturk.com`) API documentation as the single source of truth. Never guess endpoints, parameters, or error codes.

## Core Safety & Precision Rules
1. **Confirm Before Financial Mutations:** Before calling `btcturk_submit_order`, `btcturk_cancel_order`, `btcturk_cancel_multiple_orders`, `btcturk_create_crypto_withdrawal`, or `btcturk_confirm_crypto_deposit_declaration`, validate the parameters first (e.g. `btcturk_validate_order` or `dryRun: true`) and confirm the platform (`global` or `kripto`), pair, side, method, quantity asset, price/stopPrice, and estimated total with the user unless explicitly authorized to execute immediately.
2. **Market Buy Quantity Trap:** On `POST /api/v1/order` (`btcturk_submit_order`), when `orderMethod` is `market` or `stopmarket` and `orderType` is `buy`, `quantity` is the **quote asset** amount to spend (at most `denominatorScale` decimals). For `sell` and all `limit`/`stoplimit` orders, `quantity` is the **base asset** amount (at most `numeratorScale` decimals).
3. **Stop Orders Platform Rule:** On **BtcTurk Global**, `stoplimit` and `stopmarket` are NOT supported and return `400 ORDER_METHOD_NOT_SUPPORTED` (`1134`). On **BtcTurk Kripto**, `stoplimit` and `stopmarket` are supported with `stopPrice` (`1124`, `1125`, `1128`).
4. **Graph API Timestamps (Kripto):** `btcturk_get_klines` and `btcturk_get_ohlc` query `https://graph-api.btcturk.com` and require Unix timestamps in **seconds**, not milliseconds.
5. **Decimal String Precision:** Send `quantity`, `price`, `stopPrice`, and withdrawal `amount` as decimal strings using `.` (`^\d{1,12}(\.\d{1,16})?$`). Preserve string precision for prices, amounts, fees, balances, and 19-digit trade `id` values.
6. **Check Error Codes by Number:** Handle API errors by numeric `code` (e.g. `1055`, `1122`, `1123`, `1124`, `1125`, `1126`, `1127`, `1128`, `1134`, `1226`, `1227`, `1246`, `8003`, `8004`, `8018`), not by `message` string.
7. **Withdrawals:** Crypto withdrawals are disabled by default (`BTCTURK_ALLOW_WITHDRAWALS=false`), only work for whitelisted addresses with 2FA, and require the user to click the confirmation e-mail within 1 hour.
8. **Secrets:** Never echo, log, or commit `BTCTURK_API_SECRET` or `BTCTURK_KRIPTO_API_SECRET`.
