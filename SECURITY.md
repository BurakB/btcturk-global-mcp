# Security Policy

## Scope & Architecture

- **Zero third-party runtime dependencies:** The MCP server and CLI tools use only built-in Node.js modules (`>=20.0.0`).
- **Local credential storage:** When configured via `node ./bin/install.mjs --configure`, API secrets (`BTCTURK_API_SECRET`) are stored in the operating system keychain (`security` on macOS, `secret-tool` on Linux, `PasswordVault` on Windows) or, with `--no-keychain`, in a local `0600` JSON file (`~/.config/btcturk-global/credentials.json`).
- **Direct exchange communication:** Credentials are never sent to any third-party server. Requests are signed locally using Authentication V1 HMAC-SHA256 (`X-PCK`, `X-Stamp`, `X-Signature`) and sent directly to `https://api.global.btcturk.com` and `wss://ws.global.btcturk.com`.
- **Default safety controls:**
  - Crypto withdrawals (`BTCTURK_ALLOW_WITHDRAWALS`) are disabled by default (`false`).
  - Spot order notional limits can be capped server-side via `BTCTURK_MAX_ORDER_NOTIONAL`.
  - `btcturk_validate_order` and `dryRun: true` simulate order validation and order-book slippage without placing live orders.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities or suspected credential leaks.

Report vulnerabilities privately through [GitHub Security Advisories](https://github.com/BurakB/btcturk-global-mcp/security/advisories/new), including:

1. Affected file(s) or MCP tool(s).
2. Reproduction steps or proof of concept (never include live API keys or secrets).
3. Impact assessment.

If you ever pasted live BtcTurk Global API keys into a terminal, chat log, or issue, revoke and rotate them immediately at `https://global.btcturk.com/account/api-access`.
