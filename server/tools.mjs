import { normalizeNonceMs } from './auth.mjs';
import { maskApiKey, resolveMaxOrderNotional } from './config.mjs';
import { BtcTurkApiError, sanitizeErrorText } from './errors.mjs';
import {
  assertSafeSymbol,
  compareDecimals,
  estimateMarketOrderFill,
  normalizePairSymbol,
  validateDepositDeclarationInput,
  validateOrderInput,
  validateToolArguments,
  validateWithdrawalInput
} from './validation.mjs';
import { captureWebSocketSnapshot } from './ws-client.mjs';

const PLATFORM_PROP = {
  type: 'string',
  enum: ['global', 'kripto'],
  description: 'Target BtcTurk platform ("global" or "kripto"). Defaults to BTCTURK_PLATFORM (default: "global").'
};

const KRIPTO_ONLY_PLATFORM_PROP = {
  type: 'string',
  enum: ['global', 'kripto'],
  description: 'BtcTurk Kripto only (defaults to "kripto"; passing "global" is rejected).'
};

const GLOBAL_ONLY_PLATFORM_PROP = {
  type: 'string',
  enum: ['global', 'kripto'],
  description: 'BtcTurk Global only (defaults to "global"; passing "kripto" is rejected — use btcturk_get_exchange_info on Kripto).'
};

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
 * Creates the full BtcTurk MCP tool registry (35 tools) bound to per-platform REST clients and config.
 * @param {{
 *   client?: import('./client.mjs').BtcTurkClient,
 *   clients?: Partial<Record<'global' | 'kripto', import('./client.mjs').BtcTurkClient>>,
 *   config: ReturnType<import('./config.mjs').loadConfig>,
 *   wsCaptureFn?: typeof captureWebSocketSnapshot
 * }} deps
 */
export function createTools({ client, clients, config, wsCaptureFn = captureWebSocketSnapshot }) {
  const defaultPlatform = config?.defaultPlatform ?? client?.platform ?? 'global';
  const clientMap = clients
    ? { ...clients }
    : client
      ? { [client.platform ?? defaultPlatform]: client }
      : {};

  function resolvePlatformContext(args = {}, { kriptoOnly = false, globalOnly = false } = {}) {
    let targetPlatform;
    if (kriptoOnly) {
      if (args.platform !== undefined && args.platform !== 'kripto') {
        throw new BtcTurkApiError(
          'This tool is only available on BtcTurk Kripto (platform="kripto").',
          { status: 400, source: 'local', code: 1038, apiMessage: 'INVALID_REQUEST_ERROR' }
        );
      }
      targetPlatform = 'kripto';
    } else if (globalOnly) {
      if (args.platform !== undefined && args.platform !== 'global') {
        throw new BtcTurkApiError(
          'This tool is only available on BtcTurk Global (platform="global"). On BtcTurk Kripto, use btcturk_get_exchange_info instead.',
          { status: 400, source: 'local', code: 1038, apiMessage: 'INVALID_REQUEST_ERROR' }
        );
      }
      targetPlatform = 'global';
    } else {
      targetPlatform = args.platform ?? defaultPlatform;
    }

    const targetClient = clientMap[targetPlatform];
    if (!targetClient) {
      throw new BtcTurkApiError(
        `No client configured for BtcTurk platform "${targetPlatform}".`,
        { status: 400, source: 'local', code: 1038, apiMessage: 'INVALID_REQUEST_ERROR' }
      );
    }
    const targetConfig = config?.platforms?.[targetPlatform] ?? config ?? targetClient.config;
    return { platform: targetPlatform, client: targetClient, config: targetConfig };
  }

  async function computeMarketEstimate(targetClient, symbolInfo, orderType, normalizedQuantity) {
    try {
      const obRes = await targetClient.getOrderbook({ pairSymbol: symbolInfo.name, limit: 100 });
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
    // Public Market Data & Reference Tools (12: 5 shared + 4 Global-only + 3 Kripto-only)
    // -------------------------------------------------------------------------
    {
      name: 'btcturk_get_exchange_info',
      description: 'Get tradable pairs, quantity/price scales (numeratorScale/denominatorScale), filters (minPrice/maxPrice/minExchangeValue), currencies, and currencyOperationBlocks. Public endpoint.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          platform: PLATFORM_PROP,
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
        const { client: targetClient } = resolvePlatformContext(args);
        const cleanPairArg = typeof args.pairSymbol === 'string' && args.pairSymbol.trim()
          ? assertSafeSymbol(args.pairSymbol, 'pairSymbol', 20)
          : null;
        const cleanCurrArg = typeof args.currencySymbol === 'string' && args.currencySymbol.trim()
          ? assertSafeSymbol(args.currencySymbol, 'currencySymbol', 20)
          : null;
        const res = await targetClient.getExchangeInfo({ forceRefresh: Boolean(args.forceRefresh) });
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
          platform: PLATFORM_PROP,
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
        const { client: targetClient } = resolvePlatformContext(args);
        const cleanQuote = typeof args.quoteAsset === 'string' && args.quoteAsset.trim()
          ? assertSafeSymbol(args.quoteAsset, 'quoteAsset', 20)
          : null;
        const res = await targetClient.getTicker({ pairSymbol: args.pairSymbol });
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
          platform: PLATFORM_PROP,
          symbol: {
            type: 'string',
            description: 'Quote currency symbol (e.g. "USDT", "TRY").'
          }
        }
      },
      handler: async (args) => resolvePlatformContext(args).client.getTickerByCurrency({ symbol: args.symbol })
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
          platform: PLATFORM_PROP,
          pairSymbol: { type: 'string', description: 'Pair symbol, e.g. "BTCUSDT".' },
          limit: {
            type: 'integer',
            minimum: 1,
            description: 'Levels per side (default 100; values > 100 are clamped to 100 by the API).'
          }
        }
      },
      handler: async (args) => resolvePlatformContext(args).client.getOrderbook({ pairSymbol: args.pairSymbol, limit: args.limit })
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
          platform: PLATFORM_PROP,
          pairSymbol: { type: 'string', description: 'Pair symbol, e.g. "BTCUSDT".' },
          last: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            description: 'Number of recent trades to return (1-50, default 50).'
          }
        }
      },
      handler: async (args) => resolvePlatformContext(args).client.getTrades({ pairSymbol: args.pairSymbol, last: args.last })
    },
    {
      name: 'btcturk_get_pairs',
      description: 'Get tradable pairs with numeratorPrecision, denominatorPrecision, and isEnabled. BtcTurk Global only (use btcturk_get_exchange_info on Kripto). Public endpoint.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          platform: GLOBAL_ONLY_PLATFORM_PROP
        }
      },
      handler: async (args = {}) => resolvePlatformContext(args, { globalOnly: true }).client.getPairs()
    },
    {
      name: 'btcturk_get_currencies',
      description: 'Get available currencies with precision, type (Crypto/Fiat), and isEnabled status. BtcTurk Global only (use btcturk_get_exchange_info on Kripto). Public endpoint.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          platform: GLOBAL_ONLY_PLATFORM_PROP
        }
      },
      handler: async (args = {}) => resolvePlatformContext(args, { globalOnly: true }).client.getCurrencies()
    },
    {
      name: 'btcturk_get_currency_channels',
      description: 'Get deposit/withdrawal currency channels (`id` for deposit addresses, `channelSymbol` as `asset` for withdrawals). BtcTurk Global only. Public endpoint.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          platform: GLOBAL_ONLY_PLATFORM_PROP
        }
      },
      handler: async (args = {}) => resolvePlatformContext(args, { globalOnly: true }).client.getCurrencyChannels()
    },
    {
      name: 'btcturk_get_crypto_channels',
      description: 'Get blockchain network list (`id` used as `cryptoChannelId` in withdrawal addresses). BtcTurk Global only. Public endpoint.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          platform: GLOBAL_ONLY_PLATFORM_PROP
        }
      },
      handler: async (args = {}) => resolvePlatformContext(args, { globalOnly: true }).client.getCryptoChannels()
    },
    {
      name: 'btcturk_get_klines',
      description: 'Get historical candlestick (Kline) data from BtcTurk Kripto Graph API (`GET /v1/klines/history`). BtcTurk Kripto only. IMPORTANT: `from` and `to` must be Unix timestamps in SECONDS (not milliseconds).',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['symbol', 'resolution', 'from', 'to'],
        properties: {
          platform: KRIPTO_ONLY_PLATFORM_PROP,
          symbol: { type: 'string', description: 'Trading pair symbol, e.g. "BTCTRY" or "BTCUSDT".' },
          resolution: {
            type: 'string',
            enum: ['1', '5', '15', '30', '60', '240', '1D', '1W', '1M', '1Y'],
            description: 'Candle interval resolution.'
          },
          from: { type: 'integer', minimum: 1, description: 'Start time as Unix timestamp in SECONDS.' },
          to: { type: 'integer', minimum: 1, description: 'End time as Unix timestamp in SECONDS.' }
        }
      },
      handler: async (args) => resolvePlatformContext(args, { kriptoOnly: true }).client.getKlines(args)
    },
    {
      name: 'btcturk_get_ohlc',
      description: 'Get daily OHLC data from BtcTurk Kripto Graph API (`GET /v1/ohlcs`). BtcTurk Kripto only. Optional `from`/`to` must be Unix timestamps in SECONDS.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['pair'],
        properties: {
          platform: KRIPTO_ONLY_PLATFORM_PROP,
          pair: { type: 'string', description: 'Pair symbol, e.g. "BTC_TRY" or "BTCTRY".' },
          from: { type: 'integer', minimum: 1, description: 'Optional start time as Unix timestamp in SECONDS.' },
          to: { type: 'integer', minimum: 1, description: 'Optional end time as Unix timestamp in SECONDS.' }
        }
      },
      handler: async (args) => resolvePlatformContext(args, { kriptoOnly: true }).client.getOhlc(args)
    },
    {
      name: 'btcturk_get_exchanges',
      description: 'List supported external crypto exchanges (`GET /api/v1/exchanges`) for Travel Rule deposit declarations. BtcTurk Kripto only. Public endpoint.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          platform: KRIPTO_ONLY_PLATFORM_PROP
        }
      },
      handler: async (args = {}) => resolvePlatformContext(args, { kriptoOnly: true }).client.getExchanges()
    },

    // -------------------------------------------------------------------------
    // Private Account, Orders & Wallet Read Tools (15: 13 shared + 2 Kripto-only)
    // -------------------------------------------------------------------------
    {
      name: 'btcturk_get_balances',
      description: 'Get asset balances (balance, free, locked, orderFund, requestFund, averageCosts). Requires Total Funds API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          platform: PLATFORM_PROP,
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
        const res = await resolvePlatformContext(args).client.getBalances({ symbol: args.symbol });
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
          platform: PLATFORM_PROP,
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
      handler: async (args = {}) => resolvePlatformContext(args).client.getTradeTransactions(args)
    },
    {
      name: 'btcturk_get_crypto_transactions',
      description: 'Get confirmed crypto deposit/withdrawal ledger (max 200, newest first). Requires Account API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          platform: PLATFORM_PROP,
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
      handler: async (args = {}) => resolvePlatformContext(args).client.getCryptoTransactions(args)
    },
    {
      name: 'btcturk_get_fiat_transactions',
      description: 'Get fiat (TRY) deposit/withdrawal transaction history (`GET /api/v1/users/transactions/fiat`). BtcTurk Kripto only. Requires Account API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          platform: KRIPTO_ONLY_PLATFORM_PROP,
          balanceTypes: {
            type: 'array',
            items: { type: 'string', enum: ['deposit', 'withdrawal'] },
            description: 'Filter by "deposit" or "withdrawal".'
          },
          currencySymbols: {
            type: 'array',
            items: { type: 'string' },
            description: 'Fiat currency symbols (e.g. ["try"]).'
          },
          startDate: { type: 'integer', description: 'Unix timestamp in milliseconds (UTC). Defaults to last 30 days.' },
          endDate: { type: 'integer', description: 'Unix timestamp in milliseconds (UTC).' }
        }
      },
      handler: async (args = {}) => resolvePlatformContext(args, { kriptoOnly: true }).client.getFiatTransactions(args)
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
          platform: PLATFORM_PROP,
          startDate: { type: 'string', description: 'ISO-8601 date/time string (e.g. "2026-01-01").' },
          endDate: { type: 'string', description: 'ISO-8601 date/time string (e.g. "2026-01-30").' },
          pairId: { type: 'integer', description: 'Optional numeric pair id.' }
        }
      },
      handler: async (args) => resolvePlatformContext(args).client.getTradeVolumes(args)
    },
    {
      name: 'btcturk_get_open_orders',
      description: 'List current open (unsettled) bids and asks. Requires Trade API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          platform: PLATFORM_PROP,
          pairSymbol: { type: 'string', description: 'Optional pair symbol; omit to list open orders across all pairs.' }
        }
      },
      handler: async (args = {}) => resolvePlatformContext(args).client.getOpenOrders(args)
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
          platform: PLATFORM_PROP,
          pairSymbol: { type: 'string', description: 'Required pair symbol, e.g. "BTCUSDT".' },
          orderId: { type: 'integer', description: 'Return orders with id >= orderId.' },
          startTime: { type: 'integer', description: 'Unix timestamp in milliseconds.' },
          endTime: { type: 'integer', description: 'Unix timestamp in milliseconds.' },
          page: { type: 'integer', minimum: 0, description: 'Zero-based page number (default 0).' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Page size 1-50 (default 50).' }
        }
      },
      handler: async (args) => resolvePlatformContext(args).client.getAllOrders(args)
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
          platform: PLATFORM_PROP,
          orderId: { type: 'integer', minimum: 1, description: 'Order id.' }
        }
      },
      handler: async (args) => resolvePlatformContext(args).client.getOrder(args)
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
          platform: PLATFORM_PROP,
          currencyChannelId: { type: 'integer', minimum: 1, description: 'id from btcturk_get_currency_channels.' }
        }
      },
      handler: async (args) => resolvePlatformContext(args).client.listCryptoDepositAddresses(args)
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
          platform: PLATFORM_PROP,
          id: { type: 'integer', minimum: 1, description: 'Deposit address id.' }
        }
      },
      handler: async (args) => resolvePlatformContext(args).client.getCryptoDepositAddress(args)
    },
    {
      name: 'btcturk_list_crypto_deposit_declarations',
      description: 'List Travel Rule crypto deposit declarations (`GET /api/v1/crypto-deposit-declarations`). BtcTurk Kripto only. Requires Crypto Asset Withdrawal permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          platform: KRIPTO_ONLY_PLATFORM_PROP,
          currencySymbol: { type: 'string', maxLength: 10, description: 'Optional asset symbol filter, e.g. "BTC".' },
          status: {
            type: 'array',
            items: { type: 'string', enum: ['Pending', 'Confirmed', 'Rejected', 'Expired'] },
            description: 'Optional status filter.'
          },
          page: { type: 'integer', minimum: 1, description: 'Page number starting at 1.' },
          pageSize: { type: 'integer', minimum: 1, maximum: 100, description: 'Page size (1-100).' },
          orderBy: { type: 'string', maxLength: 32, description: 'Optional sort field.' }
        }
      },
      handler: async (args = {}) => resolvePlatformContext(args, { kriptoOnly: true }).client.listCryptoDepositDeclarations(args)
    },
    {
      name: 'btcturk_list_crypto_withdrawal_addresses',
      description: 'List whitelisted crypto withdrawal addresses configured in the BtcTurk app. Requires Crypto Asset Withdrawal API key permission.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          platform: PLATFORM_PROP,
          currencySymbol: { type: 'string', maxLength: 10, description: 'Asset symbol filter, e.g. "BTC".' },
          cryptoChannelId: { type: 'integer', description: 'Network id from btcturk_get_crypto_channels.' },
          page: { type: 'integer', minimum: 1, description: 'Page number starting at 1 (default 1).' },
          pageSize: { type: 'integer', minimum: 1, maximum: 100, description: 'Page size 1-100 (default 100).' },
          orderBy: { type: 'string', enum: ['Id'], description: 'Only "Id" is accepted.' },
          order: { type: 'string', enum: ['Asc', 'Desc'], description: 'Sort direction.' }
        }
      },
      handler: async (args = {}) => resolvePlatformContext(args).client.listCryptoWithdrawalAddresses(args)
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
          platform: PLATFORM_PROP,
          id: { type: 'integer', minimum: 1, description: 'Withdrawal address id.' }
        }
      },
      handler: async (args) => resolvePlatformContext(args).client.getCryptoWithdrawalAddress(args)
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
          platform: PLATFORM_PROP,
          uniqueTransactionId: { type: 'string', description: 'GUID used when creating the withdrawal.' }
        }
      },
      handler: async (args) => resolvePlatformContext(args).client.listCryptoWithdrawals(args)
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
          platform: PLATFORM_PROP,
          id: { type: 'integer', minimum: 1, description: 'Withdrawal id.' }
        }
      },
      handler: async (args) => resolvePlatformContext(args).client.getCryptoWithdrawal(args)
    },

    // -------------------------------------------------------------------------
    // Private Write Tools (5: 4 shared + 1 Kripto-only)
    // -------------------------------------------------------------------------
    {
      name: 'btcturk_submit_order',
      description: 'Submit a spot order (limit/market on Global & Kripto; stoplimit/stopmarket with stopPrice on Kripto only). Validates scale/price/filters against ExchangeInfo, enforces BTCTURK_MAX_ORDER_NOTIONAL if set, and supports dryRun=true. Requires Trade permission.',
      annotations: WRITE_NON_IDEMPOTENT,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['pairSymbol', 'orderType', 'orderMethod', 'quantity'],
        properties: {
          platform: PLATFORM_PROP,
          pairSymbol: { type: 'string', description: 'Trading pair, e.g. "BTCUSDT" or "BTC_USDT".' },
          orderType: { type: 'string', enum: ['buy', 'sell'], description: 'Order side.' },
          orderMethod: {
            type: 'string',
            enum: ['limit', 'market', 'stoplimit', 'stopmarket'],
            description: 'Order method. Stop orders (stoplimit/stopmarket) are supported on BtcTurk Kripto only and rejected on BtcTurk Global.'
          },
          quantity: {
            type: 'string',
            description: 'Decimal string with ".". IMPORTANT: For market/stopmarket BUY, quantity is QUOTE amount (denominatorScale); for all other orders, quantity is BASE amount (numeratorScale).'
          },
          price: { type: 'string', description: 'Decimal string with ".". Required for limit and stoplimit orders; ignored for market/stopmarket orders.' },
          stopPrice: { type: 'string', description: 'Decimal string with ".". Trigger price required for stoplimit and stopmarket orders on BtcTurk Kripto.' },
          newOrderClientId: { type: 'string', maxLength: 50, description: 'Optional unique id (<=50 chars, unique 24h). Auto-generated UUID if omitted.' },
          validateBeforeSubmit: { type: 'boolean', default: true, description: 'Pre-validate against live ExchangeInfo before POST.' },
          dryRun: { type: 'boolean', default: false, description: 'If true, validate locally and return prepared payload without placing the order.' }
        }
      },
      handler: async (args) => {
        const { platform, client: targetClient, config: targetConfig } = resolvePlatformContext(args);
        const shouldValidate = args.validateBeforeSubmit !== false;
        const needSymbolInfo = shouldValidate || Boolean(args.dryRun) || Boolean(targetConfig.maxOrderNotional);
        let symbolInfo = null;
        if (needSymbolInfo) {
          symbolInfo = await targetClient.findSymbolInfo(args.pairSymbol);
          if (!symbolInfo) {
            throw new BtcTurkApiError(`Pair "${args.pairSymbol}" was not found in ExchangeInfo (${platform}).`, {
              status: 400,
              source: 'local',
              code: 1027,
              apiMessage: 'PAIR_NOT_FOUND_ERROR'
            });
          }
        }

        const validation = validateOrderInput(args, shouldValidate ? symbolInfo : null, { platform });
        const method = args.orderMethod.trim().toLowerCase();
        const type = args.orderType.trim().toLowerCase();
        const needsLimitPrice = method === 'limit' || method === 'stoplimit';
        const isStopMethod = method === 'stoplimit' || method === 'stopmarket';
        const isMarketLike = method === 'market' || method === 'stopmarket';

        let marketEstimate = null;
        let estimatedNotional = validation.estimatedTotal;
        let depthInsufficient = false;

        if (isMarketLike && type === 'sell' && symbolInfo && (args.dryRun || targetConfig.maxOrderNotional)) {
          marketEstimate = await computeMarketEstimate(targetClient, symbolInfo, 'sell', validation.normalizedQuantity);
          const resolved = resolveMarketSellCapEstimate(marketEstimate, targetConfig.maxOrderNotional, symbolInfo.denominator, estimatedNotional);
          estimatedNotional = resolved.estimatedNotional;
          depthInsufficient = resolved.depthInsufficient;
        } else if (isMarketLike && type === 'buy' && symbolInfo && args.dryRun) {
          marketEstimate = await computeMarketEstimate(targetClient, symbolInfo, 'buy', validation.normalizedQuantity);
        }

        const quoteSymbol = symbolInfo?.denominator || '';
        const notionalCap = evaluateNotionalCap(targetConfig.maxOrderNotional, quoteSymbol, estimatedNotional);

        if (args.dryRun) {
          if (notionalCap.configured && !notionalCap.withinLimit) {
            validation.warnings.push(
              depthInsufficient && notionalCap.estimatedNotional === null
                ? `Visible orderbook depth did not cover full ${method} sell order; blocked by BTCTURK_MAX_ORDER_NOTIONAL (${notionalCap.cap} ${quoteSymbol}).`
                : `Estimated notional (${notionalCap.estimatedNotional ?? 'unknown'} ${quoteSymbol}) exceeds BTCTURK_MAX_ORDER_NOTIONAL (${notionalCap.cap} ${quoteSymbol}).`
            );
          }
          return {
            dryRun: true,
            executed: false,
            platform,
            validation,
            ...(marketEstimate ? { marketEstimate } : {}),
            notionalCap,
            preparedOrder: {
              pairSymbol: args.pairSymbol.trim(),
              orderType: type,
              orderMethod: method,
              quantity: validation.normalizedQuantity,
              ...(needsLimitPrice ? { price: validation.normalizedPrice } : {}),
              ...(isStopMethod ? { stopPrice: validation.normalizedStopPrice } : {}),
              ...(args.newOrderClientId ? { newOrderClientId: args.newOrderClientId } : {})
            }
          };
        }

        if (!targetConfig.allowTrading) {
          throw new BtcTurkApiError(
            'Trading mutations are disabled (BTCTURK_ALLOW_TRADING=false). Enable trading or pass dryRun=true.',
            { status: 403, source: 'local' }
          );
        }

        if (notionalCap.configured && !notionalCap.withinLimit) {
          const msg = depthInsufficient && notionalCap.estimatedNotional === null
            ? `Blocked by BTCTURK_MAX_ORDER_NOTIONAL (${notionalCap.cap} ${quoteSymbol}): visible order book depth is insufficient to cover full ${method} sell order.`
            : notionalCap.estimatedNotional === null
              ? `Blocked by BTCTURK_MAX_ORDER_NOTIONAL (${notionalCap.cap} ${quoteSymbol}): could not estimate quote notional from order book.`
              : `Blocked by BTCTURK_MAX_ORDER_NOTIONAL: estimated order notional (${notionalCap.estimatedNotional} ${quoteSymbol}) exceeds cap (${notionalCap.cap} ${quoteSymbol}).`;
          throw new BtcTurkApiError(msg, {
            status: 403,
            source: 'local',
            data: notionalCap
          });
        }

        return targetClient.submitOrder(args);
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
          platform: PLATFORM_PROP,
          id: { type: 'integer', minimum: 1, description: 'Open order id to cancel.' }
        }
      },
      handler: async (args) => {
        const { client: targetClient, config: targetConfig } = resolvePlatformContext(args);
        if (!targetConfig.allowTrading) {
          throw new BtcTurkApiError('Trading mutations are disabled (BTCTURK_ALLOW_TRADING=false).', {
            status: 403,
            source: 'local'
          });
        }
        return targetClient.cancelOrder(args);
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
          platform: PLATFORM_PROP,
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
        const { client: targetClient, config: targetConfig } = resolvePlatformContext(args);
        if (!targetConfig.allowTrading) {
          throw new BtcTurkApiError('Trading mutations are disabled (BTCTURK_ALLOW_TRADING=false).', {
            status: 403,
            source: 'local'
          });
        }
        return targetClient.cancelMultipleOrders(args);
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
          platform: PLATFORM_PROP,
          asset: { type: 'string', description: 'Case-sensitive `channelSymbol` from btcturk_get_currency_channels (e.g. "TRC20USDT", "BTC").' },
          amount: { type: 'string', description: 'Decimal string with "." (fee is debited in addition to amount).' },
          address: { type: 'string', minLength: 10, maxLength: 250, description: 'Whitelisted destination address.' },
          addressTag: { type: 'string', maxLength: 200, description: 'Optional memo/tag if required by network.' },
          uniqueTransactionId: { type: 'string', description: 'Optional GUID for idempotent lookup; auto-generated if omitted.' },
          dryRun: { type: 'boolean', default: false, description: 'If true, validate locally without submitting.' }
        }
      },
      handler: async (args) => {
        const { platform, client: targetClient, config: targetConfig } = resolvePlatformContext(args);
        validateWithdrawalInput(args);
        if (args.dryRun) {
          return {
            dryRun: true,
            executed: false,
            platform,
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
        if (!targetConfig.allowWithdrawals) {
          throw new BtcTurkApiError(
            'Crypto withdrawals are disabled by safety default (BTCTURK_ALLOW_WITHDRAWALS is not true). Set BTCTURK_ALLOW_WITHDRAWALS=true to enable, or use dryRun=true.',
            { status: 403, source: 'local' }
          );
        }
        const res = await targetClient.createCryptoWithdrawal(args);
        return {
          ...res,
          confirmationNote: 'A confirmation e-mail was sent to the account holder. Funds leave only after confirming within 1 hour.'
        };
      }
    },
    {
      name: 'btcturk_confirm_crypto_deposit_declaration',
      description: 'Confirm a Travel Rule crypto deposit declaration (`POST /api/v1/crypto-deposit-declarations/confirm`) so pending deposits reflect in your wallet. BtcTurk Kripto only. Supports dryRun=true. Requires Crypto Asset Withdrawal permission.',
      annotations: WRITE_NON_IDEMPOTENT,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['cryptoDepositDeclarationId', 'addressType', 'isSelfSender'],
        properties: {
          platform: KRIPTO_ONLY_PLATFORM_PROP,
          cryptoDepositDeclarationId: { type: 'integer', minimum: 1, description: 'Declaration ID from btcturk_list_crypto_deposit_declarations.' },
          addressType: { type: 'string', enum: ['Exchange', 'IndividualWallet'], description: 'Source address category.' },
          isSelfSender: { type: 'boolean', description: 'True if the sender is the account holder; false requires firstName and lastName.' },
          exchangeId: { type: 'integer', minimum: 1, description: 'Exchange id from btcturk_get_exchanges (mutually exclusive with exchangeOtherName when addressType="Exchange").' },
          exchangeOtherName: { type: 'string', maxLength: 100, description: 'Custom exchange name if not listed in btcturk_get_exchanges.' },
          firstName: { type: 'string', maxLength: 100, description: 'Sender first name (required when isSelfSender=false).' },
          lastName: { type: 'string', maxLength: 100, description: 'Sender last name (required when isSelfSender=false).' },
          dryRun: { type: 'boolean', default: false, description: 'If true, validate locally and return prepared declaration without submitting.' }
        }
      },
      handler: async (args) => {
        const { client: targetClient } = resolvePlatformContext(args, { kriptoOnly: true });
        const preparedDeclaration = validateDepositDeclarationInput(args);
        if (args.dryRun) {
          return {
            dryRun: true,
            executed: false,
            platform: 'kripto',
            preparedDeclaration
          };
        }
        return targetClient.confirmCryptoDepositDeclaration(args);
      }
    },

    // -------------------------------------------------------------------------
    // Utility & Realtime WebSocket Tools (3)
    // -------------------------------------------------------------------------
    {
      name: 'btcturk_validate_order',
      description: 'Read-only pre-flight check of an order against live ExchangeInfo scale, price filter, orderMethods (including Kripto stop orders), BTCTURK_MAX_ORDER_NOTIONAL, and live orderbook fill/slippage estimates for market orders.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['pairSymbol', 'orderType', 'orderMethod', 'quantity'],
        properties: {
          platform: PLATFORM_PROP,
          pairSymbol: { type: 'string' },
          orderType: { type: 'string', enum: ['buy', 'sell'] },
          orderMethod: { type: 'string', enum: ['limit', 'market', 'stoplimit', 'stopmarket'] },
          quantity: { type: 'string' },
          price: { type: 'string' },
          stopPrice: { type: 'string' },
          newOrderClientId: { type: 'string', maxLength: 50 },
          estimateFill: {
            type: 'boolean',
            default: true,
            description: 'For market/stopmarket orders, walk live orderbook levels to estimate fill price, slippage %, and quote/base totals.'
          }
        }
      },
      handler: async (args) => {
        const { platform, client: targetClient, config: targetConfig } = resolvePlatformContext(args);
        const symbolInfo = await targetClient.findSymbolInfo(args.pairSymbol);
        if (!symbolInfo) {
          throw new BtcTurkApiError(`Pair "${args.pairSymbol}" was not found in ExchangeInfo (${platform}).`, {
            status: 400,
            source: 'local',
            code: 1027,
            apiMessage: 'PAIR_NOT_FOUND_ERROR'
          });
        }
        const validation = validateOrderInput(args, symbolInfo, { platform });
        const method = args.orderMethod.trim().toLowerCase();
        const type = args.orderType.trim().toLowerCase();
        const isMarketLike = method === 'market' || method === 'stopmarket';

        let marketEstimate = null;
        let estimatedNotional = validation.estimatedTotal;
        let depthInsufficient = false;

        if (isMarketLike && args.estimateFill !== false) {
          marketEstimate = await computeMarketEstimate(targetClient, symbolInfo, type, validation.normalizedQuantity);
          if (type === 'sell') {
            const resolved = resolveMarketSellCapEstimate(marketEstimate, targetConfig.maxOrderNotional, symbolInfo.denominator, estimatedNotional);
            estimatedNotional = resolved.estimatedNotional;
            depthInsufficient = resolved.depthInsufficient;
            if (marketEstimate.estimatedQuoteAmount && Number(marketEstimate.estimatedQuoteAmount) > 0) {
              const pf = Array.isArray(symbolInfo.filters)
                ? symbolInfo.filters.find((f) => f.filterType === 'PRICE_FILTER') || symbolInfo.filters[0]
                : null;
              if (pf?.minExchangeValue != null && compareDecimals(marketEstimate.estimatedQuoteAmount, pf.minExchangeValue) < 0) {
                validation.warnings.push(
                  `Estimated ${method} sell proceeds (${marketEstimate.estimatedQuoteAmount} ${symbolInfo.denominator}) are below minExchangeValue (${pf.minExchangeValue} ${symbolInfo.denominator}).`
                );
              }
            }
          }
        }

        const notionalCap = evaluateNotionalCap(targetConfig.maxOrderNotional, symbolInfo.denominator, estimatedNotional);
        if (notionalCap.configured && !notionalCap.withinLimit) {
          validation.warnings.push(
            depthInsufficient && notionalCap.estimatedNotional === null
              ? `Visible orderbook depth did not cover full ${method} sell order; blocked by BTCTURK_MAX_ORDER_NOTIONAL (${notionalCap.cap} ${symbolInfo.denominator}).`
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
      description: 'Connect to BtcTurk WebSocket (Global wss://ws.global.btcturk.com or Kripto wss://ws-feed-pro.btcturk.com) over HTTP/1.1, subscribe to public channels and/or authenticate via type 114 for private events, collect messages briefly, and disconnect.',
      annotations: READ_LIVE,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          platform: PLATFORM_PROP,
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
        const { platform, client: targetClient, config: targetConfig } = resolvePlatformContext(args);
        if (
          !targetConfig.wsUrl ||
          typeof targetConfig.wsUrl !== 'string' ||
          targetConfig.wsUrl.length > 2048 ||
          /[\x00-\x1f\x7f\\\s]/.test(targetConfig.wsUrl)
        ) {
          throw new BtcTurkApiError('Invalid wsUrl configuration.', { status: 400, source: 'local' });
        }
        let parsedWsUrl;
        try {
          parsedWsUrl = new URL(targetConfig.wsUrl);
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
          targetConfig.wsUrl.includes('@') ||
          targetConfig.wsUrl.includes('#')
        ) {
          throw new BtcTurkApiError(
            'Invalid wsUrl configuration: embedded credentials and URL fragments are forbidden.',
            { status: 400, source: 'local' }
          );
        }
        const wantAuth = Boolean(args.authenticate);
        if (wantAuth && parsedWsUrl.protocol !== 'wss:' && targetConfig.allowInsecureUrls !== true) {
          throw new BtcTurkApiError(
            'Refusing authenticated WebSocket connection over non-WSS wsUrl. Use wss:// or set allowInsecureUrls=true for local testing.',
            { status: 400, source: 'local' }
          );
        }
        if (wantAuth && (targetConfig.credentialError || !targetConfig.apiKey || !targetConfig.apiSecret)) {
          const keyHint = platform === 'kripto'
            ? 'BTCTURK_KRIPTO_API_KEY and BTCTURK_KRIPTO_API_SECRET'
            : 'BTCTURK_API_KEY and BTCTURK_API_SECRET';
          throw new BtcTurkApiError(
            targetConfig.credentialError || `WebSocket authentication (${platform}) requires ${keyHint} with the WebSocket permission.`,
            { status: 401, source: 'local' }
          );
        }
        const safeSubscriptions = (args.subscriptions ?? []).map((sub) => ({
          channel: sub.channel,
          event: assertSafeSymbol(sub.event, 'event', 20)
        }));
        const snapshot = await wsCaptureFn({
          wsUrl: targetConfig.wsUrl,
          ...(wantAuth ? { apiKey: targetConfig.apiKey, apiSecret: targetConfig.apiSecret } : {}),
          nonceMs: targetConfig.nonceMs,
          nextStamp: targetClient.nextStamp,
          authenticate: wantAuth,
          subscriptions: safeSubscriptions,
          durationMs: args.durationMs ?? 2000,
          maxMessages: args.maxMessages ?? 50,
          ...(targetConfig.allowInsecureUrls === true ? { allowInsecureWs: true, allowInsecureUrls: true } : {})
        });
        return { platform, ...snapshot };
      }
    },
    {
      name: 'btcturk_account_status',
      description: 'Check local BtcTurk MCP configuration across Global and Kripto (credential source, secret storage, masked public keys, safety flags, max order notional cap) and optionally check clock skew against live ExchangeInfo serverTime.',
      annotations: READ_ONLY,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          platform: PLATFORM_PROP,
          checkServerTime: {
            type: 'boolean',
            default: true,
            description: 'Call public /api/v2/server/exchangeinfo to measure local clock skew vs serverTime.'
          }
        }
      },
      handler: async (args = {}) => {
        const { platform, client: targetClient, config: targetConfig } = resolvePlatformContext(args);
        const summarizePlatform = (pCfg) => ({
          configured: Boolean(pCfg.apiKey && pCfg.apiSecret && !pCfg.credentialError && !pCfg.configError),
          credentialSource: pCfg.credentialSource,
          secretStorage: pCfg.secretStorage,
          credentialError: pCfg.credentialError ?? null,
          maskedApiKey: maskApiKey(pCfg.apiKey),
          restBaseUrl: pCfg.restBaseUrl,
          ...(pCfg.graphBaseUrl ? { graphBaseUrl: pCfg.graphBaseUrl } : {}),
          wsUrl: pCfg.wsUrl
        });

        const status = {
          platform,
          defaultPlatform,
          configured: Boolean(targetConfig.apiKey && targetConfig.apiSecret && !targetConfig.credentialError && !targetConfig.configError),
          credentialSource: targetConfig.credentialSource,
          secretStorage: targetConfig.secretStorage,
          credentialError: targetConfig.credentialError ?? null,
          ...(targetConfig.configError ? { configError: targetConfig.configError } : {}),
          ...(targetConfig.securityWarning ? { securityWarning: targetConfig.securityWarning } : {}),
          maskedApiKey: maskApiKey(targetConfig.apiKey),
          credentialsFile: targetConfig.credentialsFile,
          restBaseUrl: targetConfig.restBaseUrl,
          ...(targetConfig.graphBaseUrl ? { graphBaseUrl: targetConfig.graphBaseUrl } : {}),
          wsUrl: targetConfig.wsUrl,
          nonceMs: normalizeNonceMs(targetConfig.nonceMs) ?? 5000,
          allowTrading: targetConfig.allowTrading,
          allowWithdrawals: targetConfig.allowWithdrawals,
          maxOrderNotional: targetConfig.maxOrderNotional ?? null,
          ...(config?.platforms
            ? {
                platforms: {
                  global: summarizePlatform(config.platforms.global),
                  kripto: summarizePlatform(config.platforms.kripto)
                }
              }
            : {})
        };
        if (args.checkServerTime !== false) {
          try {
            const { timing } = await targetClient.getExchangeInfoWithMeta({ forceRefresh: true });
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
