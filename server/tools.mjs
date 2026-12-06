import { normalizeNonceMs } from './auth.mjs';
import { maskApiKey, resolveMaxOrderNotional } from './config.mjs';
import { BtcTurkApiError, sanitizeErrorText } from './errors.mjs';
import {
  assertSafeSymbol,
  compareDecimals,
  estimateMarketOrderFill,
  normalizePairSymbol,
  validateOrderInput,
  validateToolArguments,
  validateWithdrawalInput
} from './validation.mjs';
import { captureWebSocketSnapshot } from './ws-client.mjs';

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true
};

const READ_LIVE = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true
};

const WRITE_NON_IDEMPOTENT = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true
};

const WRITE_IDEMPOTENT = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true
};

function evaluateNotionalCap(capConfig, quoteSymbol, estimatedNotional) {
  const cap = resolveMaxOrderNotional(capConfig, quoteSymbol)
    ?? capConfig?.defaultCap
    ?? (capConfig?.invalid || capConfig?.failClosed ? '0' : null);
  if (!cap) {
    return { configured: false, cap: null, quoteAsset: quoteSymbol, estimatedNotional, withinLimit: true };
  }
  if (!estimatedNotional || capConfig?.invalid || capConfig?.failClosed) {
    return { configured: true, cap, quoteAsset: quoteSymbol, estimatedNotional: estimatedNotional ?? null, withinLimit: false };
  }
  return {
    configured: true,
    cap,
    quoteAsset: quoteSymbol,
    estimatedNotional,
    withinLimit: compareDecimals(estimatedNotional, cap) <= 0
  };
}

function resolveMarketSellCapEstimate(marketEstimate, capConfig, quoteSymbol, fallbackNotional) {
  if (!marketEstimate) {
    return { estimatedNotional: fallbackNotional, depthInsufficient: false };
  }
  const hasQuote = marketEstimate.estimatedQuoteAmount && Number(marketEstimate.estimatedQuoteAmount) > 0;
  const partialQuote = hasQuote ? marketEstimate.estimatedQuoteAmount : null;
  if (marketEstimate.fullyFilled) {
    return { estimatedNotional: partialQuote ?? fallbackNotional, depthInsufficient: false };
  }
  const cap = resolveMaxOrderNotional(capConfig, quoteSymbol);
  if (cap && partialQuote && compareDecimals(partialQuote, cap) > 0) {
    return { estimatedNotional: partialQuote, depthInsufficient: true };
  }
  if (cap) {
    // Remaining base quantity is uncovered by top-100 bids -> fail closed rather than underestimating.
    return { estimatedNotional: null, depthInsufficient: true };
  }
  return { estimatedNotional: partialQuote ?? fallbackNotional, depthInsufficient: true };
}

/**
 * Creates the full BtcTurk Global MCP tool registry (29 tools) bound to a REST client and config.
 * @param {{
 *   client: import('./client.mjs').BtcTurkGlobalClient,
 *   config: ReturnType<import('./config.mjs').loadConfig>,
 *   wsCaptureFn?: typeof captureWebSocketSnapshot
 * }} deps
 */
export function createTools({ client, config, wsCaptureFn = captureWebSocketSnapshot }) {
  async function computeMarketEstimate(symbolInfo, orderType, normalizedQuantity) {
    try {
      const obRes = await client.getOrderbook({ pairSymbol: symbolInfo.name, limit: 100 });
      const orderbook = obRes?.data ?? obRes;
      return estimateMarketOrderFill({
        orderType,
        quantity: normalizedQuantity,
        orderbook,
        numeratorScale: symbolInfo.numeratorScale,
        denominatorScale: symbolInfo.denominatorScale
      });
    } catch (err) {
      return {
        orderType,
        fullyFilled: false,
        levelsConsumed: 0,
        estimatedBaseAmount: null,
        estimatedQuoteAmount: null,
        warning: `Could not fetch live orderbook for market fill estimate: ${err?.message || err}`
      };
    }
  }

  const definitions = [
    // -------------------------------------------------------------------------
    // Public Market Data & Reference Tools (9)
    // -------------------------------------------------------------------------
    {
      name: 'btcturk_get_exchange_info',
      description: 'Get tradable pairs, quantity/price scales (numeratorScale/denominatorScale), filters (minPrice/maxPrice/minExchangeValue), currencies, and currencyOperationBlocks. Public endpoint.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pairSymbol: {
            type: 'string',
            maxLength: 20,
            description: 'Optional filter for a specific pair (e.g. "BTCUSDT" or "BTC_USDT") to return compact metadata instead of the full list.'
          },
          currencySymbol: {
            type: 'string',
            maxLength: 20,
            description: 'Optional filter for a specific currency symbol (e.g. "BTC", "USDT").'
          },
          summaryOnly: {
            type: 'boolean',
            description: 'Return compact symbol summaries without full currency arrays (defaults to true when no filter or full=true is provided).'
          },
          full: {
            type: 'boolean',
            default: false,
            description: 'If true and no pair/currency filter is provided, return the complete raw ExchangeInfo payload (~350KB).'
          },
          forceRefresh: {
            type: 'boolean',
            description: 'Bypass the 30-second client cache.'
          }
        }
      },
      handler: async (args = {}) => {
        const cleanPairArg = typeof args.pairSymbol === 'string' && args.pairSymbol.trim()
          ? assertSafeSymbol(args.pairSymbol, 'pairSymbol', 20)
          : null;
        const cleanCurrArg = typeof args.currencySymbol === 'string' && args.currencySymbol.trim()
          ? assertSafeSymbol(args.currencySymbol, 'currencySymbol', 20)
          : null;
        const res = await client.getExchangeInfo({ forceRefresh: Boolean(args.forceRefresh) });
        const hasFilter = Boolean(cleanPairArg || cleanCurrArg);
        const useSummary = args.summaryOnly === true || (!hasFilter && !args.full && args.summaryOnly !== false);
        if (!hasFilter && !useSummary) {
          return res;
        }
        const data = res?.data ?? {};
        const pairFilter = cleanPairArg ? normalizePairSymbol(cleanPairArg) : null;
        const currFilter = cleanCurrArg ? cleanCurrArg.toUpperCase() : null;
        const filteredSymbols = pairFilter
          ? (data.symbols ?? []).filter((s) => normalizePairSymbol(s.name) === pairFilter)
          : (data.symbols ?? []);

        if (useSummary) {
          return {
            ...res,
            data: {
              timeZone: data.timeZone,
              serverTime: data.serverTime,
              symbols: filteredSymbols.map((s) => {
                const pf = Array.isArray(s.filters) ? s.filters.find((f) => f.filterType === 'PRICE_FILTER') || s.filters[0] : null;
                return {
                  name: s.name,
                  status: s.status,
                  numerator: s.numerator,
                  denominator: s.denominator,
                  numeratorScale: s.numeratorScale,
                  denominatorScale: s.denominatorScale,
                  orderMethods: s.orderMethods,
                  minExchangeValue: pf?.minExchangeValue ?? null
                };
              }),
              ...(!hasFilter && args.summaryOnly === undefined
                ? { note: 'Returned compact summary to keep context small. Pass pairSymbol, currencySymbol, or full: true for full metadata.' }
                : {})
            }
          };
        }

        return {
          ...res,
          data: {
            timeZone: data.timeZone,
            serverTime: data.serverTime,
            symbols: filteredSymbols,
            currencies: currFilter
              ? (data.currencies ?? []).filter((c) => c.symbol?.toUpperCase() === currFilter)
              : data.currencies,
            currencyOperationBlocks: currFilter
              ? (data.currencyOperationBlocks ?? []).filter((b) =>
                  b.currencySymbol?.toUpperCase().includes(currFilter)
                )
              : data.currencyOperationBlocks
          }
        };
      }
    },
    {
      name: 'btcturk_get_ticker',
      description: 'Get 24h ticker snapshot (last, best bid/ask, high, low, open, volume, daily, dailyPercent) for one pair or all pairs. Public endpoint.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pairSymbol: {
            type: 'string',
            maxLength: 20,
            description: 'Optional pair symbol (e.g. "BTCUSDT" or "BTC_USDT"). Omit for all pairs.'
          },
          quoteAsset: {
            type: 'string',
            maxLength: 20,
            description: 'Optional local filter by quote asset (denominatorSymbol, e.g. "USDT", "TRY").'
          },
          limit: {
            type: 'integer',
            minimum: 1,
            description: 'Optional local limit on returned ticker entries.'
          }
        }
      },
      handler: async (args = {}) => {
        const cleanQuote = typeof args.quoteAsset === 'string' && args.quoteAsset.trim()
          ? assertSafeSymbol(args.quoteAsset, 'quoteAsset', 20)
          : null;
        const res = await client.getTicker({ pairSymbol: args.pairSymbol });
        if (!Array.isArray(res?.data) || (!cleanQuote && !args.limit)) {
          return res;
        }
        let items = res.data;
        if (cleanQuote) {
          const qa = cleanQuote.toUpperCase();
          items = items.filter((item) => item.denominatorSymbol?.toUpperCase() === qa);
        }
        if (args.limit !== undefined && args.limit !== null) {
          items = items.slice(0, Math.max(1, Number(args.limit)));
        }
        return { ...res, data: items };
      }
    },
    {
      name: 'btcturk_get_ticker_by_currency',
      description: 'Get tickers for every pair matching a quote currency symbol (denominator, e.g. "USDT" or "TRY"). Public endpoint.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['symbol'],
        properties: {
          symbol: {
            type: 'string',
            description: 'Quote currency symbol (e.g. "USDT", "TRY").'
          }
        }
      },
      handler: async (args) => client.getTickerByCurrency({ symbol: args.symbol })
    },
    {
      name: 'btcturk_get_orderbook',
      description: 'Get current order book snapshot (bids and asks as [price, amount] string tuples) for a pair. Public endpoint.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['pairSymbol'],
        properties: {
          pairSymbol: { type: 'string', description: 'Pair symbol, e.g. "BTCUSDT".' },
          limit: {
            type: 'integer',
            minimum: 1,
            description: 'Levels per side (default 100; values > 100 are clamped to 100 by the API).'
          }
        }
      },
      handler: async (args) => client.getOrderbook({ pairSymbol: args.pairSymbol, limit: args.limit })
    },
    {
      name: 'btcturk_get_trades',
      description: 'Get recent public trades for a pair (`side` is the taker side). Public endpoint.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['pairSymbol'],
        properties: {
          pairSymbol: { type: 'string', description: 'Pair symbol, e.g. "BTCUSDT".' },
          last: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            description: 'Number of recent trades to return (1-50, default 50).'
          }
        }
      },
      handler: async (args) => client.getTrades({ pairSymbol: args.pairSymbol, last: args.last })
    },
    {
      name: 'btcturk_get_pairs',
      description: 'Get tradable pairs with numeratorPrecision, denominatorPrecision, and isEnabled. Public endpoint.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {}
      },
      handler: async () => client.getPairs()
    },
    {
      name: 'btcturk_get_currencies',
      description: 'Get available currencies with precision, type (Crypto/Fiat), and isEnabled status. Public endpoint.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {}
      },
      handler: async () => client.getCurrencies()
    },
    {
      name: 'btcturk_get_currency_channels',
      description: 'Get deposit/withdrawal currency channels (`id` for deposit addresses, `channelSymbol` as `asset` for withdrawals). Public endpoint.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {}
      },
      handler: async () => client.getCurrencyChannels()
    },
    {
      name: 'btcturk_get_crypto_channels',
      description: 'Get blockchain network list (`id` used as `cryptoChannelId` in withdrawal addresses). Public endpoint.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {}
      },
      handler: async () => client.getCryptoChannels()
    },

    // -------------------------------------------------------------------------
    // Private Account, Orders & Wallet Read Tools (13)
    // -------------------------------------------------------------------------
    {
      name: 'btcturk_get_balances',
      description: 'Get asset balances (balance, free, locked, orderFund, requestFund, averageCosts). Requires Total Funds API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          symbol: {
            type: 'string',
            description: 'Optional asset symbol (e.g. "BTC", "USDT"). Unknown symbol returns 400 symbol-not-found.'
          },
          nonZeroOnly: {
            type: 'boolean',
            description: 'Optional local filter to return only assets with balance > 0.'
          }
        }
      },
      handler: async (args = {}) => {
        const res = await client.getBalances({ symbol: args.symbol });
        if (args.nonZeroOnly && Array.isArray(res?.data)) {
          return {
            ...res,
            data: res.data.filter((item) => Number(item.balance) > 0)
          };
        }
        return res;
      }
    },
    {
      name: 'btcturk_get_trade_transactions',
      description: 'Get authenticated user trade (fill) history (max 200, newest first). Requires Account API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          orderId: {
            type: 'integer',
            description: 'Filter by order id. Must be sent ALONE (cannot combine with type, symbol, pairSymbol, startDate, endDate).'
          },
          type: {
            type: 'array',
            items: { type: 'string', enum: ['buy', 'sell'] },
            description: 'Filter by side ("buy", "sell").'
          },
          symbol: {
            type: 'array',
            items: { type: 'string' },
            description: 'Currency symbols (e.g. ["btc", "usdt"]). Cannot combine with pairSymbol.'
          },
          pairSymbol: {
            type: 'string',
            description: 'Pair symbol (e.g. "BTCUSDT"). Cannot combine with symbol.'
          },
          startDate: { type: 'integer', description: 'Unix timestamp in milliseconds (UTC).' },
          endDate: { type: 'integer', description: 'Unix timestamp in milliseconds (UTC).' }
        }
      },
      handler: async (args = {}) => client.getTradeTransactions(args)
    },
    {
      name: 'btcturk_get_crypto_transactions',
      description: 'Get confirmed crypto deposit/withdrawal ledger (max 200, newest first). Requires Account API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          type: {
            type: 'array',
            items: { type: 'string', enum: ['deposit', 'withdrawal'] },
            description: 'Filter by "deposit" or "withdrawal".'
          },
          symbol: {
            type: 'array',
            items: { type: 'string' },
            description: 'Currency symbols (e.g. ["btc", "usdt"]).'
          },
          startDate: { type: 'integer', description: 'Unix timestamp in milliseconds (UTC).' },
          endDate: { type: 'integer', description: 'Unix timestamp in milliseconds (UTC).' }
        }
      },
      handler: async (args = {}) => client.getCryptoTransactions(args)
    },
    {
      name: 'btcturk_get_trade_volumes',
      description: 'Get daily traded volume for a date range (max 30 days, >= 2009-01-09). Requires Account API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['startDate', 'endDate'],
        properties: {
          startDate: { type: 'string', description: 'ISO-8601 date/time string (e.g. "2026-01-01").' },
          endDate: { type: 'string', description: 'ISO-8601 date/time string (e.g. "2026-01-30").' },
          pairId: { type: 'integer', description: 'Optional numeric pair id.' }
        }
      },
      handler: async (args) => client.getTradeVolumes(args)
    },
    {
      name: 'btcturk_get_open_orders',
      description: 'List current open (unsettled) bids and asks. Requires Trade API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pairSymbol: { type: 'string', description: 'Optional pair symbol; omit to list open orders across all pairs.' }
        }
      },
      handler: async (args = {}) => client.getOpenOrders(args)
    },
    {
      name: 'btcturk_get_all_orders',
      description: 'List orders of any status (Untouched, Partial, Closed, Canceled) for a required pair. Requires Trade API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['pairSymbol'],
        properties: {
          pairSymbol: { type: 'string', description: 'Required pair symbol, e.g. "BTCUSDT".' },
          orderId: { type: 'integer', description: 'Return orders with id >= orderId.' },
          startTime: { type: 'integer', description: 'Unix timestamp in milliseconds.' },
          endTime: { type: 'integer', description: 'Unix timestamp in milliseconds.' },
          page: { type: 'integer', minimum: 0, description: 'Zero-based page number (default 0).' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Page size 1-50 (default 50).' }
        }
      },
      handler: async (args) => client.getAllOrders(args)
    },
    {
      name: 'btcturk_get_order',
      description: 'Get details for a single order by orderId. Requires Trade API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['orderId'],
        properties: {
          orderId: { type: 'integer', minimum: 1, description: 'Order id.' }
        }
      },
      handler: async (args) => client.getOrder(args)
    },
    {
      name: 'btcturk_list_crypto_deposit_addresses',
      description: 'List existing crypto deposit addresses for a currencyChannelId. Requires Crypto Asset Withdrawal API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['currencyChannelId'],
        properties: {
          currencyChannelId: { type: 'integer', minimum: 1, description: 'id from btcturk_get_currency_channels.' }
        }
      },
      handler: async (args) => client.listCryptoDepositAddresses(args)
    },
    {
      name: 'btcturk_get_crypto_deposit_address',
      description: 'Get a crypto deposit address by id. Requires Crypto Asset Withdrawal API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'integer', minimum: 1, description: 'Deposit address id.' }
        }
      },
      handler: async (args) => client.getCryptoDepositAddress(args)
    },
    {
      name: 'btcturk_list_crypto_withdrawal_addresses',
      description: 'List whitelisted crypto withdrawal addresses configured in the BtcTurk Global app. Requires Crypto Asset Withdrawal API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          currencySymbol: { type: 'string', maxLength: 10, description: 'Asset symbol filter, e.g. "BTC".' },
          cryptoChannelId: { type: 'integer', description: 'Network id from btcturk_get_crypto_channels.' },
          page: { type: 'integer', minimum: 1, description: 'Page number starting at 1 (default 1).' },
          pageSize: { type: 'integer', minimum: 1, maximum: 100, description: 'Page size 1-100 (default 100).' },
          orderBy: { type: 'string', enum: ['Id'], description: 'Only "Id" is accepted.' },
          order: { type: 'string', enum: ['Asc', 'Desc'], description: 'Sort direction.' }
        }
      },
      handler: async (args = {}) => client.listCryptoWithdrawalAddresses(args)
    },
    {
      name: 'btcturk_get_crypto_withdrawal_address',
      description: 'Get a whitelisted crypto withdrawal address by id. Requires Crypto Asset Withdrawal API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'integer', minimum: 1, description: 'Withdrawal address id.' }
        }
      },
      handler: async (args) => client.getCryptoWithdrawalAddress(args)
    },
    {
      name: 'btcturk_list_crypto_withdrawals',
      description: 'Look up crypto withdrawal requests by uniqueTransactionId (GUID). Requires Crypto Asset Withdrawal API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['uniqueTransactionId'],
        properties: {
          uniqueTransactionId: { type: 'string', description: 'GUID used when creating the withdrawal.' }
        }
      },
      handler: async (args) => client.listCryptoWithdrawals(args)
    },
    {
      name: 'btcturk_get_crypto_withdrawal',
      description: 'Get status and details of a crypto withdrawal by id. Requires Crypto Asset Withdrawal API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'integer', minimum: 1, description: 'Withdrawal id.' }
        }
      },
      handler: async (args) => client.getCryptoWithdrawal(args)
    },

    // -------------------------------------------------------------------------
    // Private Write Tools (4)
    // -------------------------------------------------------------------------
    {
      name: 'btcturk_submit_order',
      description: 'Submit a limit or market spot order (stop orders are NOT accepted by API). Validates scale/price/filters against ExchangeInfo, enforces BTCTURK_MAX_ORDER_NOTIONAL if set, and supports dryRun=true. Requires Trade permission.',
      annotations: WRITE_NON_IDEMPOTENT,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['pairSymbol', 'orderType', 'orderMethod', 'quantity'],
        properties: {
          pairSymbol: { type: 'string', description: 'Trading pair, e.g. "BTCUSDT" or "BTC_USDT".' },
          orderType: { type: 'string', enum: ['buy', 'sell'], description: 'Order side.' },
          orderMethod: { type: 'string', enum: ['limit', 'market'], description: 'Order method (stop orders are rejected by API).' },
          quantity: {
            type: 'string',
            description: 'Decimal string with ".". IMPORTANT: For market BUY, quantity is QUOTE amount (denominatorScale); for all other orders, quantity is BASE amount (numeratorScale).'
          },
          price: { type: 'string', description: 'Decimal string with ".". Required for limit orders; ignored for market orders.' },
          newOrderClientId: { type: 'string', maxLength: 50, description: 'Optional unique id (<=50 chars, unique 24h). Auto-generated UUID if omitted.' },
          validateBeforeSubmit: { type: 'boolean', default: true, description: 'Pre-validate against live ExchangeInfo before POST.' },
          dryRun: { type: 'boolean', default: false, description: 'If true, validate locally and return prepared payload without placing the order.' }
        }
      },
      handler: async (args) => {
        const shouldValidate = args.validateBeforeSubmit !== false;
        const needSymbolInfo = shouldValidate || Boolean(args.dryRun) || Boolean(config.maxOrderNotional);
        let symbolInfo = null;
        if (needSymbolInfo) {
          symbolInfo = await client.findSymbolInfo(args.pairSymbol);
          if (!symbolInfo) {
            throw new BtcTurkApiError(`Pair "${args.pairSymbol}" was not found in ExchangeInfo.`, {
              status: 400,
              source: 'local',
              code: 1027,
              apiMessage: 'PAIR_NOT_FOUND_ERROR'
            });
          }
        }

        const validation = validateOrderInput(args, shouldValidate ? symbolInfo : null);
        const method = args.orderMethod.trim().toLowerCase();
        const type = args.orderType.trim().toLowerCase();

        let marketEstimate = null;
        let estimatedNotional = validation.estimatedTotal;
        let depthInsufficient = false;

        if (method === 'market' && type === 'sell' && symbolInfo && (args.dryRun || config.maxOrderNotional)) {
          marketEstimate = await computeMarketEstimate(symbolInfo, 'sell', validation.normalizedQuantity);
          const resolved = resolveMarketSellCapEstimate(marketEstimate, config.maxOrderNotional, symbolInfo.denominator, estimatedNotional);
          estimatedNotional = resolved.estimatedNotional;
          depthInsufficient = resolved.depthInsufficient;
        } else if (method === 'market' && type === 'buy' && symbolInfo && args.dryRun) {
          marketEstimate = await computeMarketEstimate(symbolInfo, 'buy', validation.normalizedQuantity);
        }

        const quoteSymbol = symbolInfo?.denominator || '';
        const notionalCap = evaluateNotionalCap(config.maxOrderNotional, quoteSymbol, estimatedNotional);

        if (args.dryRun) {
          if (notionalCap.configured && !notionalCap.withinLimit) {
            validation.warnings.push(
              depthInsufficient && notionalCap.estimatedNotional === null
                ? `Visible orderbook depth did not cover full market sell order; blocked by BTCTURK_MAX_ORDER_NOTIONAL (${notionalCap.cap} ${quoteSymbol}).`
                : `Estimated notional (${notionalCap.estimatedNotional ?? 'unknown'} ${quoteSymbol}) exceeds BTCTURK_MAX_ORDER_NOTIONAL (${notionalCap.cap} ${quoteSymbol}).`
            );
          }
          return {
            dryRun: true,
            executed: false,
            validation,
            ...(marketEstimate ? { marketEstimate } : {}),
            notionalCap,
            preparedOrder: {
              pairSymbol: args.pairSymbol.trim(),
              orderType: type,
              orderMethod: method,
              quantity: validation.normalizedQuantity,
              ...(method === 'limit' ? { price: validation.normalizedPrice } : {}),
              ...(args.newOrderClientId ? { newOrderClientId: args.newOrderClientId } : {})
            }
          };
        }

        if (!config.allowTrading) {
          throw new BtcTurkApiError(
            'Trading mutations are disabled (BTCTURK_ALLOW_TRADING=false). Enable trading or pass dryRun=true.',
            { status: 403, source: 'local' }
          );
        }

        if (notionalCap.configured && !notionalCap.withinLimit) {
          const msg = depthInsufficient && notionalCap.estimatedNotional === null
            ? `Blocked by BTCTURK_MAX_ORDER_NOTIONAL (${notionalCap.cap} ${quoteSymbol}): visible order book depth is insufficient to cover full market sell order.`
            : notionalCap.estimatedNotional === null
              ? `Blocked by BTCTURK_MAX_ORDER_NOTIONAL (${notionalCap.cap} ${quoteSymbol}): could not estimate quote notional from order book.`
              : `Blocked by BTCTURK_MAX_ORDER_NOTIONAL: estimated order notional (${notionalCap.estimatedNotional} ${quoteSymbol}) exceeds cap (${notionalCap.cap} ${quoteSymbol}).`;
          throw new BtcTurkApiError(msg, {
            status: 403,
            source: 'local',
            data: notionalCap
          });
        }

        return client.submitOrder(args);
      }
    },
    {
      name: 'btcturk_cancel_order',
      description: 'Cancel a single open order by id (`DELETE /api/v1/order/{id}`). Requires Trade API key permission.',
      annotations: WRITE_IDEMPOTENT,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'integer', minimum: 1, description: 'Open order id to cancel.' }
        }
      },
      handler: async (args) => {
        if (!config.allowTrading) {
          throw new BtcTurkApiError('Trading mutations are disabled (BTCTURK_ALLOW_TRADING=false).', {
            status: 403,
            source: 'local'
          });
        }
        return client.cancelOrder(args);
      }
    },
    {
      name: 'btcturk_cancel_multiple_orders',
      description: 'Cancel multiple open orders in one request (`DELETE /api/v1/order`). Non-atomic: check `success` and `data.uncancelledOrders`. Requires Trade API key permission.',
      annotations: WRITE_IDEMPOTENT,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['ids'],
        properties: {
          ids: {
            type: 'array',
            minItems: 1,
            maxItems: 500,
            items: { type: 'integer', minimum: 1 },
            description: 'Array of open order ids to cancel.'
          }
        }
      },
      handler: async (args) => {
        if (!config.allowTrading) {
          throw new BtcTurkApiError('Trading mutations are disabled (BTCTURK_ALLOW_TRADING=false).', {
            status: 403,
            source: 'local'
          });
        }
        return client.cancelMultipleOrders(args);
      }
    },
    {
      name: 'btcturk_create_crypto_withdrawal',
      description: 'Create a crypto withdrawal request to a whitelisted address (`POST /api/v1/crypto-withdrawals`). Disabled by default unless BTCTURK_ALLOW_WITHDRAWALS=true. Requires e-mail confirmation within 1 hour. Requires Crypto Asset Withdrawal permission.',
      annotations: WRITE_NON_IDEMPOTENT,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['asset', 'amount', 'address'],
        properties: {
          asset: { type: 'string', description: 'Case-sensitive `channelSymbol` from btcturk_get_currency_channels (e.g. "TRC20USDT", "BTC").' },
          amount: { type: 'string', description: 'Decimal string with "." (fee is debited in addition to amount).' },
          address: { type: 'string', minLength: 10, maxLength: 250, description: 'Whitelisted destination address.' },
          addressTag: { type: 'string', maxLength: 200, description: 'Optional memo/tag if required by network.' },
          uniqueTransactionId: { type: 'string', description: 'Optional GUID for idempotent lookup; auto-generated if omitted.' },
          dryRun: { type: 'boolean', default: false, description: 'If true, validate locally without submitting.' }
        }
      },
      handler: async (args) => {
        validateWithdrawalInput(args);
        if (args.dryRun) {
          return {
            dryRun: true,
            executed: false,
            note: 'Withdrawal is valid locally. Live submission requires BTCTURK_ALLOW_WITHDRAWALS=true and confirmation via e-mail within 1 hour.',
            preparedWithdrawal: {
              asset: args.asset.trim(),
              amount: args.amount,
              address: args.address.trim(),
              ...(args.addressTag ? { addressTag: args.addressTag } : {}),
              ...(args.uniqueTransactionId ? { uniqueTransactionId: args.uniqueTransactionId } : {})
            }
          };
        }
        if (!config.allowWithdrawals) {
          throw new BtcTurkApiError(
            'Crypto withdrawals are disabled by safety default (BTCTURK_ALLOW_WITHDRAWALS is not true). Set BTCTURK_ALLOW_WITHDRAWALS=true to enable, or use dryRun=true.',
            { status: 403, source: 'local' }
          );
        }
        const res = await client.createCryptoWithdrawal(args);
        return {
          ...res,
          confirmationNote: 'A confirmation e-mail was sent to the account holder. Funds leave only after confirming within 1 hour.'
        };
      }
    },

    // -------------------------------------------------------------------------
    // Utility & Realtime WebSocket Tools (3)
    // -------------------------------------------------------------------------
    {
      name: 'btcturk_validate_order',
      description: 'Read-only pre-flight check of an order against live ExchangeInfo scale, price filter, orderMethods, BTCTURK_MAX_ORDER_NOTIONAL, and live orderbook fill/slippage estimates for market orders.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['pairSymbol', 'orderType', 'orderMethod', 'quantity'],
        properties: {
          pairSymbol: { type: 'string' },
          orderType: { type: 'string', enum: ['buy', 'sell'] },
          orderMethod: { type: 'string', enum: ['limit', 'market'] },
          quantity: { type: 'string' },
          price: { type: 'string' },
          newOrderClientId: { type: 'string', maxLength: 50 },
          estimateFill: {
            type: 'boolean',
            default: true,
            description: 'For market orders, walk live orderbook levels to estimate fill price, slippage %, and quote/base totals.'
          }
        }
      },
      handler: async (args) => {
        const symbolInfo = await client.findSymbolInfo(args.pairSymbol);
        if (!symbolInfo) {
          throw new BtcTurkApiError(`Pair "${args.pairSymbol}" was not found in ExchangeInfo.`, {
            status: 400,
            source: 'local',
            code: 1027,
            apiMessage: 'PAIR_NOT_FOUND_ERROR'
          });
        }
        const validation = validateOrderInput(args, symbolInfo);
        const method = args.orderMethod.trim().toLowerCase();
        const type = args.orderType.trim().toLowerCase();

        let marketEstimate = null;
        let estimatedNotional = validation.estimatedTotal;
        let depthInsufficient = false;

        if (method === 'market' && args.estimateFill !== false) {
          marketEstimate = await computeMarketEstimate(symbolInfo, type, validation.normalizedQuantity);
          if (type === 'sell') {
            const resolved = resolveMarketSellCapEstimate(marketEstimate, config.maxOrderNotional, symbolInfo.denominator, estimatedNotional);
            estimatedNotional = resolved.estimatedNotional;
            depthInsufficient = resolved.depthInsufficient;
            if (marketEstimate.estimatedQuoteAmount && Number(marketEstimate.estimatedQuoteAmount) > 0) {
              const pf = Array.isArray(symbolInfo.filters)
                ? symbolInfo.filters.find((f) => f.filterType === 'PRICE_FILTER') || symbolInfo.filters[0]
                : null;
              if (pf?.minExchangeValue != null && compareDecimals(marketEstimate.estimatedQuoteAmount, pf.minExchangeValue) < 0) {
                validation.warnings.push(
                  `Estimated market sell proceeds (${marketEstimate.estimatedQuoteAmount} ${symbolInfo.denominator}) are below minExchangeValue (${pf.minExchangeValue} ${symbolInfo.denominator}).`
                );
              }
            }
          }
        }

        const notionalCap = evaluateNotionalCap(config.maxOrderNotional, symbolInfo.denominator, estimatedNotional);
        if (notionalCap.configured && !notionalCap.withinLimit) {
          validation.warnings.push(
            depthInsufficient && notionalCap.estimatedNotional === null
              ? `Visible orderbook depth did not cover full market sell order; blocked by BTCTURK_MAX_ORDER_NOTIONAL (${notionalCap.cap} ${symbolInfo.denominator}).`
              : `Estimated notional (${notionalCap.estimatedNotional ?? 'unknown'} ${symbolInfo.denominator}) exceeds BTCTURK_MAX_ORDER_NOTIONAL (${notionalCap.cap} ${symbolInfo.denominator}).`
          );
        }

        return {
          ...validation,
          ...(marketEstimate ? { marketEstimate } : {}),
          notionalCap
        };
      }
    },
    {
      name: 'btcturk_ws_snapshot',
      description: 'Connect to wss://ws.global.btcturk.com over HTTP/1.1, subscribe to public channels (ticker, trade, orderbook, obdiff) and/or authenticate via type 114 for private events (201, 423, 441, 451, 452), collect messages briefly, and disconnect.',
      annotations: READ_LIVE,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          authenticate: {
            type: 'boolean',
            default: false,
            description: 'If true, send HMAC login (type 114; requires WebSocket API key permission).'
          },
          subscriptions: {
            type: 'array',
            maxItems: 50,
            description: 'Channels to join (e.g. [{"channel":"ticker","event":"BTCUSDT"}]).',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['channel', 'event'],
              properties: {
                channel: { type: 'string', enum: ['ticker', 'trade', 'orderbook', 'obdiff'] },
                event: { type: 'string', minLength: 1, maxLength: 20, description: 'Pair symbol like "BTCUSDT", or "all" for ticker.' }
              }
            }
          },
          durationMs: {
            type: 'integer',
            minimum: 250,
            maximum: 15000,
            default: 2000,
            description: 'Capture window in milliseconds (250-15000, default 2000).'
          },
          maxMessages: {
            type: 'integer',
            minimum: 1,
            maximum: 200,
            default: 50,
            description: 'Maximum decoded messages to capture (1-200).'
          }
        }
      },
      handler: async (args = {}) => {
        if (
          !config.wsUrl ||
          typeof config.wsUrl !== 'string' ||
          config.wsUrl.length > 2048 ||
          /[\x00-\x1f\x7f\\\s]/.test(config.wsUrl)
        ) {
          throw new BtcTurkApiError('Invalid wsUrl configuration.', { status: 400, source: 'local' });
        }
        let parsedWsUrl;
        try {
          parsedWsUrl = new URL(config.wsUrl);
        } catch {
          throw new BtcTurkApiError('Invalid wsUrl configuration: must be a valid URL.', {
            status: 400,
            source: 'local'
          });
        }
        if (parsedWsUrl.protocol !== 'wss:' && parsedWsUrl.protocol !== 'ws:') {
          throw new BtcTurkApiError(`Unsupported wsUrl protocol "${parsedWsUrl.protocol}". Expected wss:.`, {
            status: 400,
            source: 'local'
          });
        }
        if (
          !parsedWsUrl.hostname ||
          parsedWsUrl.username ||
          parsedWsUrl.password ||
          parsedWsUrl.hash ||
          config.wsUrl.includes('@') ||
          config.wsUrl.includes('#')
        ) {
          throw new BtcTurkApiError(
            'Invalid wsUrl configuration: embedded credentials and URL fragments are forbidden.',
            { status: 400, source: 'local' }
          );
        }
        const wantAuth = Boolean(args.authenticate);
        if (wantAuth && parsedWsUrl.protocol !== 'wss:' && config.allowInsecureUrls !== true) {
          throw new BtcTurkApiError(
            'Refusing authenticated WebSocket connection over non-WSS wsUrl. Use wss:// or set allowInsecureUrls=true for local testing.',
            { status: 400, source: 'local' }
          );
        }
        if (wantAuth && (config.credentialError || !config.apiKey || !config.apiSecret)) {
          throw new BtcTurkApiError(
            config.credentialError || 'WebSocket authentication requires BTCTURK_API_KEY and BTCTURK_API_SECRET with the WebSocket permission.',
            { status: 401, source: 'local' }
          );
        }
        const safeSubscriptions = (args.subscriptions ?? []).map((sub) => ({
          channel: sub.channel,
          event: assertSafeSymbol(sub.event, 'event', 20)
        }));
        return wsCaptureFn({
          wsUrl: config.wsUrl,
          ...(wantAuth ? { apiKey: config.apiKey, apiSecret: config.apiSecret } : {}),
          nonceMs: config.nonceMs,
          nextStamp: client.nextStamp,
          authenticate: wantAuth,
          subscriptions: safeSubscriptions,
          durationMs: args.durationMs ?? 2000,
          maxMessages: args.maxMessages ?? 50,
          ...(config.allowInsecureUrls === true ? { allowInsecureWs: true, allowInsecureUrls: true } : {})
        });
      }
    },
    {
      name: 'btcturk_account_status',
      description: 'Check local BtcTurk Global plugin configuration (credential source, secret storage, masked public key, safety flags, max order notional cap) and optionally check clock skew against live ExchangeInfo serverTime.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          checkServerTime: {
            type: 'boolean',
            default: true,
            description: 'Call public /api/v2/server/exchangeinfo to measure local clock skew vs serverTime.'
          }
        }
      },
      handler: async (args = {}) => {
        const status = {
          configured: Boolean(config.apiKey && config.apiSecret && !config.credentialError && !config.configError),
          credentialSource: config.credentialSource,
          secretStorage: config.secretStorage,
          credentialError: config.credentialError ?? null,
          ...(config.configError ? { configError: config.configError } : {}),
          ...(config.securityWarning ? { securityWarning: config.securityWarning } : {}),
          maskedApiKey: maskApiKey(config.apiKey),
          credentialsFile: config.credentialsFile,
          restBaseUrl: config.restBaseUrl,
          wsUrl: config.wsUrl,
          nonceMs: normalizeNonceMs(config.nonceMs) ?? 5000,
          allowTrading: config.allowTrading,
          allowWithdrawals: config.allowWithdrawals,
          maxOrderNotional: config.maxOrderNotional ?? null
        };
        if (args.checkServerTime !== false) {
          try {
            const { timing } = await client.getExchangeInfoWithMeta({ forceRefresh: true });
            status.connectivity = {
              reachable: true,
              serverTime: timing.serverTime,
              cdnAgeSeconds: timing.cdnAgeSeconds,
              cfCacheStatus: timing.cfCacheStatus,
              adjustedServerTimeMs: timing.adjustedServerTimeMs,
              localTimeMs: timing.localTimeMs,
              estimatedClockSkewMs: timing.estimatedClockSkewMs,
              uncertaintyMs: timing.uncertaintyMs,
              roundTripMs: timing.roundTripMs,
              interpretation: timing.interpretation
            };
          } catch (err) {
            status.connectivity = {
              reachable: false,
              error: sanitizeErrorText(err?.message || String(err))
            };
          }
        }
        return status;
      }
    }
  ];

  const byName = new Map(definitions.map((d) => [d.name, d]));

  return {
    listTools() {
      return definitions.map(({ name, description, inputSchema, annotations }) => ({
        name,
        description,
        inputSchema,
        annotations
      }));
    },
    async callTool(name, args) {
      const tool = byName.get(name);
      if (!tool) {
        throw new BtcTurkApiError(`Unknown tool: ${name}`, { status: 404, source: 'local' });
      }
      const validatedArgs = validateToolArguments(tool.inputSchema, args, name);
      return tool.handler(validatedArgs);
    }
  };
}
