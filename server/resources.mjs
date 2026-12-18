import { ERROR_CATALOG, RFC7807_PROBLEM_TYPES } from './errors.mjs';

const API_REFERENCE_DOC = `# BtcTurk Global & BtcTurk Kripto API Reference

Authoritative sources:
- BtcTurk Global: https://global.btcturk.com/apidoc/llms-full.txt
- BtcTurk Kripto: https://docs.btcturk.com

## Platforms & Endpoints
| Platform | REST Base URL | Graph API Base URL | WebSocket URL |
| --- | --- | --- | --- |
| \`global\` | \`https://api.global.btcturk.com\` | — | \`wss://ws.global.btcturk.com\` |
| \`kripto\` | \`https://api.btcturk.com\` | \`https://graph-api.btcturk.com\` | \`wss://ws-feed-pro.btcturk.com\` |

- **Authentication V1:** \`X-PCK\`, \`X-Stamp\` (UTC ms), \`X-Signature\` (Base64 HMAC-SHA256 of \`apiKey + X-Stamp\` signed with Base64-decoded secret), optional \`X-Nonce\` (default 5000, max 60000; fixed +5000ms forward tolerance).
- **Rate Limits:**
  - Global: 3 requests / 500ms AND 60 requests / 10 seconds (min 200ms spacing). WebSocket: 20 connections/IP, 50 subscriptions/conn, 10 outbound msgs/sec.
  - Kripto: Endpoint-based (Orders: 10/1s & 300/60s, Balances: 120/60s, OpenOrders: 330/60s, Trades: 90/60s; WS: 15 connections/min).
- **Pair Format:** \`BTCUSDT\`, \`BTC_USDT\`, \`BTCTRY\`, \`BTC_TRY\`.
- **Number Precision:** Prices, amounts, fees, balances, and 19-digit trade \`id\`s are strings — parse with decimal types, never float.

## Shared Public Endpoints (No Auth)
- \`GET /api/v2/server/exchangeinfo\` (30s cache)
- \`GET /api/v2/ticker\` (\`?pairSymbol=\`)
- \`GET /api/v2/ticker/currency\` (\`?symbol=\`)
- \`GET /api/v2/orderbook\` (\`?pairSymbol=&limit=\`, limit clamped to 100)
- \`GET /api/v2/trades\` (\`?pairSymbol=&last=\`, last 1..50)

## Global-Only Public Endpoints
Note: On BtcTurk Kripto, pair and currency metadata is served by \`GET /api/v2/server/exchangeinfo\`.
- \`GET /api/v1/pairs\` (raw array)
- \`GET /api/v1/currencies\` (raw array)
- \`GET /api/v2/currency-channels\` (raw array)
- \`GET /api/v2/crypto-channels\` (raw array)

## Kripto-Only Public & Graph Endpoints
- \`GET https://graph-api.btcturk.com/v1/klines/history\` (\`?symbol=&resolution=&from=&to=\`, **Unix seconds**)
- \`GET https://graph-api.btcturk.com/v1/ohlcs\` (\`?pair=&from=&to=\`, **Unix seconds**)
- \`GET /api/v1/exchanges\` (supported exchanges for Travel Rule declarations)

## Shared Private Endpoints (HMAC Auth)
- \`GET /api/v1/users/balances\` (Total Funds)
- \`GET /api/v1/users/transactions/trade\` (Account; \`orderId\` must be sent alone)
- \`GET /api/v1/users/transactions/crypto\` (Account)
- \`GET /api/v1/volumes\` (Account; raw array; max 30 days; >= 2009-01-09)
- \`GET /api/v1/openOrders\` (Trade)
- \`GET /api/v1/allOrders\` (Trade; \`pairSymbol\` required, limit 1..50)
- \`GET /api/v1/order/{orderId}\` (Trade)
- \`POST /api/v1/order\` (Trade; Global: \`limit\`/\`market\` only; Kripto: also \`stoplimit\`/\`stopmarket\` with \`stopPrice\`; market/stopmarket BUY \`quantity\` uses \`denominatorScale\` quote asset)
- \`DELETE /api/v1/order/{id}\` (Trade; single cancel)
- \`DELETE /api/v1/order\` (Trade; multi-cancel JSON body \`{ id: [...] }\`, non-atomic)
- \`GET /api/v1/crypto-deposit-addresses\` & \`/{id}\` (Crypto Asset Withdrawal; raw)
- \`GET /api/v1/crypto-withdrawal-addresses\` & \`/{id}\` (Crypto Asset Withdrawal; raw)
- \`POST /api/v1/crypto-withdrawals\` (Crypto Asset Withdrawal; email confirmation within 1h)
- \`GET /api/v1/crypto-withdrawals\` (\`?uniqueTransactionId=\`) & \`/{id}\` (Crypto Asset Withdrawal; raw)

## Kripto-Only Private Endpoints
- \`GET /api/v1/users/transactions/fiat\` (Account; \`balanceTypes\`, \`currencySymbols\`, \`startDate\`, \`endDate\`)
- \`GET /api/v1/crypto-deposit-declarations\` (Crypto Asset Withdrawal; Travel Rule list)
- \`POST /api/v1/crypto-deposit-declarations/confirm\` (Crypto Asset Withdrawal; Travel Rule confirmation)

## WebSocket Protocol (HTTP/1.1 Only)
- Message types: \`100\` subscriptionResult, \`114\` HMAC login, \`151\` subscribe, \`201\` balanceUpdated (opaque), \`401\` allTickers, \`402\` pairTicker, \`421\` recentTrades, \`422\` trade, \`423\` userTrade (no \`type\` inside payload), \`428\` tradingView (Kripto), \`431\` orderBook, \`432\` orderBookDifference, \`441\` orderMatched, \`451\` orderInserted, \`452\` orderCancelled, \`453\` orderUpdated (Kripto), \`991\` connectionInfo.
`;

const ERROR_CODES_DOC = [
  '# BtcTurk API Error Codes',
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

const PERMISSIONS_DOC = `# BtcTurk API Key Permission Groups

Create keys at:
- BtcTurk Global: https://global.btcturk.com/account/api-access
- BtcTurk Kripto: https://kripto.btcturk.com/hesap/api-erisimi

| Permission Group | Required For |
| --- | --- |
| **Total Funds** | \`GET /api/v1/users/balances\` |
| **Trade** | \`POST /api/v1/order\`, \`DELETE /api/v1/order\`, \`DELETE /api/v1/order/{id}\`, \`GET /api/v1/openOrders\`, \`GET /api/v1/allOrders\`, \`GET /api/v1/order/{orderId}\` |
| **Account** | \`GET /api/v1/users/transactions/trade\`, \`GET /api/v1/users/transactions/crypto\`, \`GET /api/v1/users/transactions/fiat\` (Kripto), \`GET /api/v1/volumes\` |
| **WebSocket** | Authenticated WebSocket login (message type \`114\`) |
| **Crypto Asset Withdrawal** | \`GET /api/v1/crypto-deposit-addresses*\`, \`GET /api/v1/crypto-withdrawal-addresses*\`, \`POST /api/v1/crypto-withdrawals\`, \`GET /api/v1/crypto-withdrawals*\`, \`GET /api/v1/crypto-deposit-declarations\` (Kripto), \`POST /api/v1/crypto-deposit-declarations/confirm\` (Kripto) |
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
      name: 'BtcTurk Global & Kripto API Reference',
      description: 'Concise reference of all public, Graph, and private REST endpoints, auth, rate limits, and WebSocket protocol for Global and Kripto.',
      mimeType: 'text/markdown',
      content: API_REFERENCE_DOC
    },
    {
      uri: 'btcturk://docs/error-codes',
      name: 'BtcTurk API Error Codes',
      description: 'Complete documented numeric error codes and RFC 7807 problem types for Global and Kripto.',
      mimeType: 'text/markdown',
      content: ERROR_CODES_DOC
    },
    {
      uri: 'btcturk://docs/permissions',
      name: 'BtcTurk API Permission Groups',
      description: 'Mapping between BtcTurk Global / Kripto API endpoints and API key permission groups.',
      mimeType: 'text/markdown',
      content: PERMISSIONS_DOC
    }
  ];

  const prompts = [
    {
      name: 'setup-btcturk-api',
      description: 'Walk through creating BtcTurk Global and/or BtcTurk Kripto API keys, verifying clock sync, and configuring this plugin.',
      arguments: [
        { name: 'platform', description: 'Optional platform: global or kripto', required: false }
      ],
      render: (args = {}) => {
        const safeArgs = args && typeof args === 'object' ? args : {};
        const platform = sanitizePromptArg(safeArgs.platform, 'global', 10);
        const portal = platform === 'kripto'
          ? 'https://kripto.btcturk.com/hesap/api-erisimi'
          : 'https://global.btcturk.com/account/api-access';
        return {
          description: `Guide user through BtcTurk (${platform}) API setup`,
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Check my BtcTurk connection status with btcturk_account_status (platform="${platform}"), explain how to create an API key at ${portal} with the needed permission groups (Total Funds, Trade, Account, WebSocket, and optionally Crypto Asset Withdrawal), and verify my local clock skew.`
              }
            }
          ]
        };
      }
    },
    {
      name: 'market-overview',
      description: 'Inspect live ticker, orderbook spread/depth, pair trading rules, and recent trades for a pair.',
      arguments: [
        { name: 'pairSymbol', description: 'Trading pair such as BTCUSDT or BTCTRY', required: true },
        { name: 'platform', description: 'Optional platform: global or kripto', required: false }
      ],
      render: (args = {}) => {
        const safeArgs = args && typeof args === 'object' ? args : {};
        const pair = sanitizePromptArg(safeArgs.pairSymbol, 'BTCUSDT', 20);
        const platform = sanitizePromptArg(safeArgs.platform, '', 10);
        const platNote = platform ? ` on platform="${platform}"` : '';
        return {
          description: `Market overview for ${pair}`,
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Provide a concise market overview for ${pair}${platNote} using btcturk_get_exchange_info (filtered to ${pair}), btcturk_get_ticker, btcturk_get_orderbook (limit 20), and btcturk_get_trades (last 20). Summarize bid/ask spread, minExchangeValue, scales, and recent taker flow.`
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
        { name: 'pairSymbol', description: 'Trading pair such as BTCUSDT or BTCTRY', required: true },
        { name: 'orderType', description: 'buy or sell', required: true },
        { name: 'quantity', description: 'Base asset quantity string', required: true },
        { name: 'price', description: 'Limit price string', required: true },
        { name: 'platform', description: 'Optional platform: global or kripto', required: false }
      ],
      render: (args = {}) => {
        const safeArgs = args && typeof args === 'object' ? args : {};
        const side = sanitizePromptArg(safeArgs.orderType, 'buy', 10);
        const pair = sanitizePromptArg(safeArgs.pairSymbol, 'BTCUSDT', 20);
        const qty = sanitizePromptArg(safeArgs.quantity, '0.001', 32);
        const px = sanitizePromptArg(safeArgs.price, '85000', 32);
        const platform = sanitizePromptArg(safeArgs.platform, '', 10);
        const platNote = platform ? ` (platform="${platform}")` : '';
        return {
          description: 'Prepare and dry-run a BtcTurk limit order',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Validate a ${side} limit order on ${pair}${platNote} for quantity=${qty} at price=${px} using btcturk_validate_order and btcturk_get_balances. Present the exact notional total, rules check, and ask for explicit confirmation before calling btcturk_submit_order.`
              }
            }
          ]
        };
      }
    },
    {
      name: 'portfolio-summary',
      description: 'Summarize non-zero asset balances and current open orders on BtcTurk Global or Kripto.',
      arguments: [
        { name: 'platform', description: 'Optional platform: global or kripto', required: false }
      ],
      render: (args = {}) => {
        const safeArgs = args && typeof args === 'object' ? args : {};
        const platform = sanitizePromptArg(safeArgs.platform, '', 10);
        const platNote = platform ? ` (platform="${platform}")` : '';
        return {
          description: 'Portfolio balances and open orders summary',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Fetch my non-zero balances with btcturk_get_balances (nonZeroOnly=true)${platNote} and my open orders with btcturk_get_open_orders${platNote}, then present a clear summary of free vs locked funds and active orders.`
              }
            }
          ]
        };
      }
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
