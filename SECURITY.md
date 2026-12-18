# Security Policy

## Scope & Architecture

- **Zero third-party runtime dependencies:** The MCP server and CLI tools rely exclusively on built-in Node.js modules (`>=20.0.0`), eliminating transitive npm supply-chain risk.
- **Direct exchange communication:** Requests are signed locally using Authentication V1 HMAC-SHA256 (`X-PCK`, `X-Stamp`, `X-Signature`, `X-Nonce`) and sent directly to `https://api.global.btcturk.com` / `wss://ws.global.btcturk.com` (Global) and `https://api.btcturk.com` / `https://graph-api.btcturk.com` / `wss://ws-feed-pro.btcturk.com` (Kripto).

## Enforced Security Controls

- **Keychain & CLI secret isolation:**
  - OS keychain writes pass secrets strictly over `stdin` (`security -i` hex stdin on macOS, `secret-tool` stdin on Linux, single-quoted PowerShell `PasswordVault` stdin on Windows) with `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/` validation on `service`/`account` identifiers (`global-api-secret`, `kripto-api-secret`) and stdout-redacted error reporting.
  - `node ./bin/install.mjs --configure` supports `--api-secret-stdin` (non-TTY pipe) and `BTCTURK_API_SECRET` / `BTCTURK_KRIPTO_API_SECRET` environment variable input so secrets stay out of `ps` process listings and shell history; deprecated `--api-secret` argv usage emits a security warning.
  - Printed CLI setup commands shell-quote paths containing spaces or metacharacters.
- **Filesystem & symlink protection:**
  - `credentials.json` and installer target configs check `fs.lstatSync` (`O_NOFOLLOW` on POSIX reads) and refuse to read or overwrite symbolic links.
  - Plaintext fallback credentials (`--no-keychain`) and backups are written via exclusive (`wx`) `0600` temporary files inside a `0700` directory before atomic `renameSync`, and group/other-readable POSIX credential files are automatically tightened to `0600`.
  - Partial environment credentials never mix with stored file/keychain secrets on either platform.
- **Transport, redirect & URL hardening:**
  - Authenticated REST and WebSocket operations enforce `https:` and `wss:` (TLS >= 1.2 with certificate verification and SNI), refusing plaintext `http:`/`ws:` unless `BTCTURK_ALLOW_INSECURE_URLS=true` is explicitly set for local testing.
  - REST `fetch` sets `redirect: 'error'` so HTTP 30x redirects cannot leak `X-PCK`/`X-Signature` headers or pivot to unintended hosts.
  - Base URLs reject non-HTTP(S)/WS(S) schemes, embedded credentials, query strings, and fragments; URL path segments reject traversal characters (`/`, `\`, `..`, `%`, control bytes).
- **Protocol, schema & memory limits:**
  - MCP stdio enforces maximum JSON-RPC line length, batch request count limits, prototype-pollution (`__proto__`/`constructor`/`prototype`) rejection, sanitized `-32603` internal errors, and strict runtime `inputSchema` validation across all 35 tools.
  - HTTP responses enforce a maximum body byte cap and truncate/sanitize non-JSON error pages; RFC 6455 WebSocket connections validate `Sec-WebSocket-Accept`, reject server-masked or non-zero RSV frames, and cap frame/fragment payload sizes.
- **Fail-closed trading safeguards:**
  - Crypto withdrawals (`BTCTURK_ALLOW_WITHDRAWALS`) default to `false`.
  - Malformed `BTCTURK_MAX_ORDER_NOTIONAL`, `BTCTURK_ALLOW_TRADING`, `BTCTURK_ALLOW_WITHDRAWALS`, or `BTCTURK_PLATFORM` values fail closed (`0` notional cap, disabled mutations, or `global` default with `configError`) rather than uncapping orders.
- **Container & CI/CD supply-chain hardening:**
  - Container images keep `/app` root-owned and immutable under non-root `USER node`, with `read_only: true`, `tmpfs` (`noexec,nosuid`), `cap_drop: ["ALL"]`, `no-new-privileges:true`, `pids_limit: 64`, and `mem_limit: 256m` in `compose.yaml`.
  - GitHub Actions pin third-party actions to full 40-char commit SHAs, scope `permissions` minimally (`contents: read` default), and set `persist-credentials: false` on every `actions/checkout` step.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities or suspected credential leaks.

Report vulnerabilities privately through [GitHub Security Advisories](https://github.com/BurakB/btcturk-mcp/security/advisories/new), including:

1. Affected file(s) or MCP tool(s).
2. Reproduction steps or proof of concept (never include live API keys or secrets).
3. Impact assessment.

If you ever pasted live API keys into a terminal, chat log, or issue, revoke and rotate them immediately at `https://global.btcturk.com/account/api-access` (Global) or `https://kripto.btcturk.com/hesap/api-erisimi` (Kripto).
