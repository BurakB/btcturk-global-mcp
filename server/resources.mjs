import { ERROR_CATALOG, RFC7807_PROBLEM_TYPES } from './errors.mjs';

const API_REFERENCE_DOC = `# BtcTurk Global API Reference (Authoritative Summary)

Source of truth: https://global.btcturk.com/apidoc/llms-full.txt

- **REST Base URL:** \`https://api.global.btcturk.com\`
- **WebSocket URL:** \`wss://ws.global.btcturk.com\` (HTTP/1.1 only; HTTP/2 is rejected with 400)
- **Authentication V1:** \`X-PCK\`, \`X-Stamp\` (UTC ms), \`X-Signature\` (Base64 HMAC-SHA256 of \`apiKey + X-Stamp\` signed with Base64-decoded secret), optional \`X-Nonce\` (default 5000, max 60000; fixed +5000ms forward tolerance).
- **Rate Limits:** 3 requests / 500ms AND 60 requests / 10 seconds (min 200ms spacing recommended). Shared across IP and API key. WebSocket: 20 connections/IP, 50 subscriptions/conn, 10 outbound msgs/sec.
- **Pair Format:** \`BTCUSDT\` or \`BTC_USDT\`.
- **Number Precision:** Prices, amounts, fees, balances, and 19-digit trade \`id\`s are strings — parse with decimal types, never float.

## Public Endpoints (No Auth)
- \`GET /api/v2/server/exchangeinfo\` (30s cache)
- \`GET /api/v2/ticker\` (\`?pairSymbol=\`)
- \`GET /api/v2/ticker/currency\` (\`?symbol=\`)
- \`GET /api/v2/orderbook\` (\`?pairSymbol=&limit=\`, limit clamped to 100)
- \`GET /api/v2/trades\` (\`?pairSymbol=&last=\`, last 1..50)
- \`GET /api/v1/pairs\` (raw array)
- \`GET /api/v1/currencies\` (raw array)
- \`GET /api/v2/currency-channels\` (raw array)
- \`GET /api/v2/crypto-channels\` (raw array)

## Private Endpoints (HMAC Auth)
- \`GET /api/v1/users/balances\` (Total Funds)
- \`GET /api/v1/users/transactions/trade\` (Account; \`orderId\` must be sent alone)
- \`GET /api/v1/users/transactions/crypto\` (Account)
- \`GET /api/v1/volumes\` (Account; raw array; max 30 days; >= 2009-01-09)
- \`GET /api/v1/openOrders\` (Trade)
- \`GET /api/v1/allOrders\` (Trade; \`pairSymbol\` required, limit 1..50)
- \`GET /api/v1/order/{orderId}\` (Trade)
- \`POST /api/v1/order\` (Trade; \`limit\` and \`market\` only; market BUY \`quantity\` uses \`denominatorScale\` quote asset)
- \`DELETE /api/v1/order/{id}\` (Trade; single cancel)
- \`DELETE /api/v1/order\` (Trade; multi-cancel JSON body \`{ id: [...] }\`, non-atomic)
- \`GET /api/v1/crypto-deposit-addresses\` & \`/{id}\` (Crypto Asset Withdrawal; raw)
- \`GET /api/v1/crypto-withdrawal-addresses\` & \`/{id}\` (Crypto Asset Withdrawal; raw)
- \`POST /api/v1/crypto-withdrawals\` (Crypto Asset Withdrawal; email confirmation within 1h)
- \`GET /api/v1/crypto-withdrawals\` (\`?uniqueTransactionId=\`) & \`/{id}\` (Crypto Asset Withdrawal; raw)
`;

const ERROR_CODES_DOC = [
  '# BtcTurk Global API Error Codes',
  '',
  'Always handle errors by numeric `code` rather than `message` string.',
  '',
  '| Code | Message | Meaning |',
  '| --- | --- | --- |',
  ...Object.entries(ERROR_CATALOG).map(([code, info]) => `| ${code} | \`${info.message}\` | ${info.meaning} |`),
  '',
  '## RFC 7807 Problem Types',
  '',
  '| Type | HTTP Status |',
  '| --- | --- |',
  ...Object.entries(RFC7807_PROBLEM_TYPES).map(([type, status]) => `| \`${type}\` | ${status} |`)
].join('\n');

const PERMISSIONS_DOC = `# BtcTurk Global API Key Permission Groups

Create keys at: https://global.btcturk.com/account/api-access

| Permission Group | Required For |
| --- | --- |
| **Total Funds** | \`GET /api/v1/users/balances\` |
| **Trade** | \`POST /api/v1/order\`, \`DELETE /api/v1/order\`, \`DELETE /api/v1/order/{id}\`, \`GET /api/v1/openOrders\`, \`GET /api/v1/allOrders\`, \`GET /api/v1/order/{orderId}\` |
| **Account** | \`GET /api/v1/users/transactions/trade\`, \`GET /api/v1/users/transactions/crypto\`, \`GET /api/v1/volumes\` |
| **WebSocket** | Authenticated WebSocket login (message type \`114\`) |
| **Crypto Asset Withdrawal** | \`GET /api/v1/crypto-deposit-addresses*\`, \`GET /api/v1/crypto-withdrawal-addresses*\`, \`POST /api/v1/crypto-withdrawals\`, \`GET /api/v1/crypto-withdrawals*\` |
`;

function sanitizePromptArg(value, fallback, maxLength = 40) {
  if (typeof value !== 'string') {
    return fallback;
  }
  const cleaned = value.replace(/[\x00-\x1f\x7f-\x9f`]/g, '').trim().slice(0, maxLength);
  return cleaned || fallback;
}

export function createResourcesAndPrompts() {
  const resources = [
    {
      uri: 'btcturk://docs/api-reference',
      name: 'BtcTurk Global API Reference',
      description: 'Concise reference of all public/private REST endpoints, auth, rate limits, and WebSocket protocol.',
      mimeType: 'text/markdown',
      content: API_REFERENCE_DOC
    },
    {
      uri: 'btcturk://docs/error-codes',
      name: 'BtcTurk Global Error Codes',
      description: 'Complete documented numeric error codes and RFC 7807 problem types.',
      mimeType: 'text/markdown',
      content: ERROR_CODES_DOC
    },
    {
      uri: 'btcturk://docs/permissions',
      name: 'BtcTurk Global API Permission Groups',
      description: 'Mapping between BtcTurk Global API endpoints and API key permission groups.',
      mimeType: 'text/markdown',
      content: PERMISSIONS_DOC
    }
  ];

  const prompts = [
    {
      name: 'setup-btcturk-api',
      description: 'Walk through creating BtcTurk Global API keys, verifying clock sync, and configuring this plugin.',
      arguments: [],
      render: () => ({
        description: 'Guide user through BtcTurk Global API setup',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: 'Check my BtcTurk Global connection status with btcturk_account_status, explain how to create an API key at https://global.btcturk.com/account/api-access with the needed permission groups (Total Funds, Trade, Account, WebSocket, and optionally Crypto Asset Withdrawal), and verify my local clock skew.'
            }
          }
        ]
      })
    },
    {
      name: 'market-overview',
      description: 'Inspect live ticker, orderbook spread/depth, pair trading rules, and recent trades for a pair.',
      arguments: [
        { name: 'pairSymbol', description: 'Trading pair such as BTCUSDT', required: true }
      ],
      render: (args = {}) => {
        const safeArgs = args && typeof args === 'object' ? args : {};
        const pair = sanitizePromptArg(safeArgs.pairSymbol, 'BTCUSDT', 20);
        return {
          description: `Market overview for ${pair}`,
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Provide a concise market overview for ${pair} using btcturk_get_exchange_info (filtered to ${pair}), btcturk_get_ticker, btcturk_get_orderbook (limit 20), and btcturk_get_trades (last 20). Summarize bid/ask spread, minExchangeValue, scales, and recent taker flow.`
              }
            }
          ]
        };
      }
    },
    {
      name: 'prepare-limit-order',
      description: 'Safely validate and dry-run a limit order against live ExchangeInfo and account balances before asking confirmation.',
      arguments: [
        { name: 'pairSymbol', description: 'Trading pair such as BTCUSDT', required: true },
        { name: 'orderType', description: 'buy or sell', required: true },
        { name: 'quantity', description: 'Base asset quantity string', required: true },
        { name: 'price', description: 'Limit price string', required: true }
      ],
      render: (args = {}) => {
        const safeArgs = args && typeof args === 'object' ? args : {};
        const side = sanitizePromptArg(safeArgs.orderType, 'buy', 10);
        const pair = sanitizePromptArg(safeArgs.pairSymbol, 'BTCUSDT', 20);
        const qty = sanitizePromptArg(safeArgs.quantity, '0.001', 32);
        const px = sanitizePromptArg(safeArgs.price, '85000', 32);
        return {
          description: 'Prepare and dry-run a BtcTurk Global limit order',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Validate a ${side} limit order on ${pair} for quantity=${qty} at price=${px} using btcturk_validate_order and btcturk_get_balances. Present the exact notional total, rules check, and ask for explicit confirmation before calling btcturk_submit_order.`
              }
            }
          ]
        };
      }
    },
    {
      name: 'portfolio-summary',
      description: 'Summarize non-zero asset balances and current open orders on BtcTurk Global.',
      arguments: [],
      render: () => ({
        description: 'Portfolio balances and open orders summary',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: 'Fetch my non-zero balances with btcturk_get_balances (nonZeroOnly=true) and my open orders with btcturk_get_open_orders, then present a clear summary of free vs locked funds and active orders.'
            }
          }
        ]
      })
    }
  ];

  return {
    listResources() {
      return resources.map(({ uri, name, description, mimeType }) => ({ uri, name, description, mimeType }));
    },
    readResource(uri) {
      const found = resources.find((r) => r.uri === uri);
      if (!found) {
        return null;
      }
      return {
        contents: [
          {
            uri: found.uri,
            mimeType: found.mimeType,
            text: found.content
          }
        ]
      };
    },
    listPrompts() {
      return prompts.map(({ name, description, arguments: promptArgs }) => ({
        name,
        description,
        arguments: promptArgs
      }));
    },
    getPrompt(name, args) {
      const found = prompts.find((p) => p.name === name);
      if (!found) {
        return null;
      }
      return found.render(args);
    }
  };
}
