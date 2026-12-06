import { BtcTurkApiError } from './errors.mjs';

const DECIMAL_REGEX = /^\d{1,12}(\.\d{1,16})?$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Normalizes a non-negative decimal string by trimming whitespace, stripping
 * leading integer zeros (keeping `"0"`), and stripping trailing fractional zeros
 * (e.g. `"12.50"` -> `"12.5"`, `"12.00"` -> `"12"`, `"005.10"` -> `"5.1"`).
 * @param {string} value
 * @returns {string}
 */
export function normalizeDecimalString(value) {
  const trimmed = String(value).trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    return trimmed;
  }
  const [rawInt, rawFrac = ''] = trimmed.split('.');
  const intPart = rawInt.replace(/^0+(?=\d)/, '') || '0';
  const fracPart = rawFrac.replace(/0+$/, '');
  return fracPart ? `${intPart}.${fracPart}` : intPart;
}

/**
 * Validates that `value` is a positive decimal string matching `^\d{1,12}(\.\d{1,16})?$`
 * (strictly > 0, using dot `.` as decimal separator).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidPositiveDecimalString(value) {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  if (!DECIMAL_REGEX.test(trimmed)) {
    return false;
  }
  return parseDecimalToBigInt(trimmed, 16) > 0n;
}

/**
 * Counts decimal places after `.` in a decimal string.
 * @param {string} value
 * @returns {number}
 */
export function countDecimalPlaces(value) {
  const idx = value.indexOf('.');
  return idx === -1 ? 0 : value.length - idx - 1;
}

/**
 * Converts a non-negative decimal string or finite number (including scientific
 * notation such as `3.22e-7` from live exchange metadata) into a normalized
 * plain decimal string without floating-point rounding loss.
 * @param {string | number} value
 * @returns {string}
 */
export function toPlainDecimalString(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw new BtcTurkApiError(`Invalid decimal value: ${value}`, { status: 400, source: 'local' });
    }
    value = Object.is(value, -0) ? '0' : String(value);
  }
  if (typeof value !== 'string') {
    throw new BtcTurkApiError(`Invalid decimal value: ${value}`, { status: 400, source: 'local' });
  }
  const trimmed = value.trim();
  const match = trimmed.match(/^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/);
  if (!match) {
    throw new BtcTurkApiError(`Invalid decimal value: ${value}`, { status: 400, source: 'local' });
  }
  const [, rawInt, rawFrac = '', rawExp] = match;
  if (rawExp === undefined) {
    const intPart = rawInt.replace(/^0+(?=\d)/, '') || '0';
    const fracPart = rawFrac.replace(/0+$/, '');
    return fracPart ? `${intPart}.${fracPart}` : intPart;
  }
  const exp = Number(rawExp);
  const digits = `${rawInt}${rawFrac}`;
  if (!/[1-9]/.test(digits)) {
    return '0';
  }
  const decPos = rawInt.length + exp;
  let plain;
  if (decPos <= 0) {
    plain = `0.${'0'.repeat(-decPos)}${digits}`;
  } else if (decPos >= digits.length) {
    plain = `${digits}${'0'.repeat(decPos - digits.length)}`;
  } else {
    plain = `${digits.slice(0, decPos)}.${digits.slice(decPos)}`;
  }
  const [pInt, pFrac = ''] = plain.split('.');
  const normInt = pInt.replace(/^0+(?=\d)/, '') || '0';
  const normFrac = pFrac.replace(/0+$/, '');
  return normFrac ? `${normInt}.${normFrac}` : normInt;
}

/**
 * Parses a positive/non-negative decimal string or finite number into a BigInt scaled by `10^scale`.
 * Avoids IEEE-754 floating-point precision loss.
 * @param {string | number} value
 * @param {number} [scale=16]
 * @returns {bigint}
 */
export function parseDecimalToBigInt(value, scale = 16) {
  const str = toPlainDecimalString(value);
  const [intPart, fracPart = ''] = str.split('.');
  const paddedFrac = (fracPart + '0'.repeat(scale)).slice(0, scale);
  return BigInt(intPart + paddedFrac);
}

/**
 * Formats a scaled BigInt back into a normalized decimal string with up to `scale` decimals.
 * @param {bigint} value
 * @param {number} scale
 * @param {number} [maxDecimals]
 * @returns {string}
 */
export function formatScaledBigInt(value, scale, maxDecimals = scale) {
  const raw = value.toString().padStart(scale + 1, '0');
  const intPart = raw.slice(0, -scale) || '0';
  let fracPart = raw.slice(-scale);
  if (maxDecimals < scale) {
    fracPart = fracPart.slice(0, maxDecimals);
  }
  fracPart = fracPart.replace(/0+$/, '');
  return fracPart ? `${intPart}.${fracPart}` : intPart;
}

/**
 * Compares two decimal strings/numbers exactly. Returns -1, 0, or 1.
 * @param {string | number} a
 * @param {string | number} b
 * @returns {-1 | 0 | 1}
 */
export function compareDecimals(a, b) {
  const sa = toPlainDecimalString(a);
  const sb = toPlainDecimalString(b);
  const scale = Math.max(countDecimalPlaces(sa), countDecimalPlaces(sb));
  const ba = parseDecimalToBigInt(sa, scale);
  const bb = parseDecimalToBigInt(sb, scale);
  if (ba < bb) return -1;
  if (ba > bb) return 1;
  return 0;
}

/**
 * Multiplies two decimal strings/numbers exactly and returns a normalized decimal string.
 * @param {string | number} a
 * @param {string | number} b
 * @returns {string}
 */
export function multiplyDecimals(a, b) {
  const sa = toPlainDecimalString(a);
  const sb = toPlainDecimalString(b);
  const scaleA = countDecimalPlaces(sa);
  const scaleB = countDecimalPlaces(sb);
  const totalScale = scaleA + scaleB;
  const prod = parseDecimalToBigInt(sa, scaleA) * parseDecimalToBigInt(sb, scaleB);
  if (totalScale === 0) {
    return prod.toString();
  }
  return formatScaledBigInt(prod, totalScale);
}

/**
 * Normalizes a trading pair symbol by uppercasing and stripping underscores (e.g. `btc_usdt` -> `BTCUSDT`).
 * @param {string} pairSymbol
 * @returns {string}
 */
export function normalizePairSymbol(pairSymbol) {
  return String(pairSymbol).trim().toUpperCase().replace(/_/g, '');
}

/**
 * Validates order submission parameters against documented BtcTurk Global API rules and,
 * when available, the live pair metadata from `/api/v2/server/exchangeinfo`.
 *
 * All errors thrown here carry `source: 'local'` and only use documented API codes where
 * the documentation defines an exact 1:1 condition.
 *
 * @param {{
 *   pairSymbol: string,
 *   orderType: string,
 *   orderMethod: string,
 *   quantity: string,
 *   price?: string,
 *   newOrderClientId?: string
 * }} input
 * @param {Record<string, any> | null} [symbolInfo]
 */
export function validateOrderInput(input, symbolInfo = null) {
  const warnings = [];

  if (!input || typeof input !== 'object') {
    throw new BtcTurkApiError('Order payload must be an object.', { status: 400, source: 'local' });
  }

  const pairSymbol = typeof input.pairSymbol === 'string' ? input.pairSymbol.trim() : '';
  if (!pairSymbol) {
    throw new BtcTurkApiError('pairSymbol is required.', {
      status: 400,
      source: 'local',
      code: 1079,
      apiMessage: 'PAIR_SYMBOL_IS_NECESSARY'
    });
  }
  if (pairSymbol.length > 20) {
    throw new BtcTurkApiError('pairSymbol must be at most 20 characters.', { status: 400, source: 'local' });
  }

  const orderType = typeof input.orderType === 'string' ? input.orderType.trim().toLowerCase() : '';
  if (orderType !== 'buy' && orderType !== 'sell') {
    throw new BtcTurkApiError('orderType must be "buy" or "sell".', {
      status: 400,
      source: 'local',
      code: 1193,
      apiMessage: 'ORDER_TYPE_NOT_SUPPORTED'
    });
  }

  const orderMethod = typeof input.orderMethod === 'string' ? input.orderMethod.trim().toLowerCase() : '';
  if (orderMethod === 'stoplimit' || orderMethod === 'stopmarket') {
    throw new BtcTurkApiError(
      `Order method "${orderMethod}" is not supported through the API (stop orders are website-only).`,
      { status: 400, source: 'local', code: 1134, apiMessage: 'ORDER_METHOD_NOT_SUPPORTED' }
    );
  }
  if (orderMethod !== 'limit' && orderMethod !== 'market') {
    throw new BtcTurkApiError('orderMethod must be "limit" or "market".', {
      status: 400,
      source: 'local',
      code: 1134,
      apiMessage: 'ORDER_METHOD_NOT_SUPPORTED'
    });
  }

  if (!isValidPositiveDecimalString(input.quantity)) {
    throw new BtcTurkApiError(
      'quantity must be a positive decimal string matching ^\\d{1,12}(\\.\\d{1,16})?$ using "." as decimal separator.',
      { status: 400, source: 'local', code: 1000, apiMessage: 'INVALID_MODEL', data: { quantity: ['INVALID_VALUE'] } }
    );
  }
  const normalizedQuantity = normalizeDecimalString(input.quantity);

  let normalizedPrice = null;
  if (orderMethod === 'limit') {
    if (!isValidPositiveDecimalString(input.price)) {
      throw new BtcTurkApiError(
        'price is required for limit orders as a positive decimal string matching ^\\d{1,12}(\\.\\d{1,16})?$.',
        { status: 400, source: 'local', code: 1000, apiMessage: 'INVALID_MODEL', data: { price: ['INVALID_VALUE'] } }
      );
    }
    normalizedPrice = normalizeDecimalString(input.price);
  } else if (input.price !== undefined && input.price !== null && input.price !== '') {
    warnings.push('price is ignored by BtcTurk Global API for market orders.');
  }

  if (input.newOrderClientId !== undefined && input.newOrderClientId !== null) {
    if (typeof input.newOrderClientId !== 'string' || input.newOrderClientId.length > 50) {
      throw new BtcTurkApiError('newOrderClientId must be a string of at most 50 characters.', {
        status: 400,
        source: 'local',
        code: 1000,
        apiMessage: 'INVALID_MODEL',
        data: { newOrderClientId: ['INVALID_VALUE'] }
      });
    }
  }

  const normalizedPair = normalizePairSymbol(pairSymbol);
  let estimatedTotal = null;
  if (orderMethod === 'limit') {
    estimatedTotal = multiplyDecimals(normalizedPrice, normalizedQuantity);
  } else if (orderMethod === 'market' && orderType === 'buy') {
    estimatedTotal = normalizedQuantity;
  }
  const appliedRules = {};

  if (symbolInfo) {
    if (symbolInfo.status && symbolInfo.status !== 'TRADING') {
      throw new BtcTurkApiError(`Pair ${symbolInfo.name} status is "${symbolInfo.status}" (not "TRADING").`, {
        status: 400,
        source: 'local'
      });
    }

    if (Array.isArray(symbolInfo.orderMethods)) {
      const expectedMethod = orderMethod.toUpperCase();
      if (!symbolInfo.orderMethods.includes(expectedMethod)) {
        throw new BtcTurkApiError(
          `Order method "${orderMethod}" is not allowed on ${symbolInfo.name}. Allowed: ${symbolInfo.orderMethods.join(', ')}.`,
          { status: 400, source: 'local', code: 1134, apiMessage: 'ORDER_METHOD_NOT_SUPPORTED' }
        );
      }
    }

    const isMarketBuy = orderMethod === 'market' && orderType === 'buy';
    const maxQtyDecimals = isMarketBuy ? symbolInfo.denominatorScale : symbolInfo.numeratorScale;
    if (typeof maxQtyDecimals === 'number' && countDecimalPlaces(normalizedQuantity) > maxQtyDecimals) {
      throw new BtcTurkApiError(
        `quantity "${normalizedQuantity}" has ${countDecimalPlaces(normalizedQuantity)} decimals, exceeding ${isMarketBuy ? 'denominatorScale (market buy quote amount)' : 'numeratorScale'} (${maxQtyDecimals}) for ${symbolInfo.name}.`,
        { status: 400, source: 'local', code: 1127, apiMessage: 'FAILED_INVALID_QUANTITY_SCALE' }
      );
    }

    const priceFilter = Array.isArray(symbolInfo.filters)
      ? symbolInfo.filters.find((f) => f.filterType === 'PRICE_FILTER') || symbolInfo.filters[0]
      : null;

    if (orderMethod === 'limit') {
      if (typeof symbolInfo.denominatorScale === 'number' && countDecimalPlaces(normalizedPrice) > symbolInfo.denominatorScale) {
        throw new BtcTurkApiError(
          `price "${normalizedPrice}" has ${countDecimalPlaces(normalizedPrice)} decimals, exceeding denominatorScale (${symbolInfo.denominatorScale}) for ${symbolInfo.name}.`,
          { status: 400, source: 'local', code: 1126, apiMessage: 'FAILED_INVALID_PRICE_SCALE' }
        );
      }

      if (symbolInfo.minimumLimitOrderPrice != null && compareDecimals(normalizedPrice, symbolInfo.minimumLimitOrderPrice) < 0) {
        throw new BtcTurkApiError(
          `price "${normalizedPrice}" is below minimumLimitOrderPrice (${symbolInfo.minimumLimitOrderPrice}) for ${symbolInfo.name}.`,
          { status: 400, source: 'local', code: 8004, apiMessage: 'ORDER_MIN_PRICE_EXCEEDED' }
        );
      }

      if (symbolInfo.maximumLimitOrderPrice != null && compareDecimals(normalizedPrice, symbolInfo.maximumLimitOrderPrice) > 0) {
        throw new BtcTurkApiError(
          `price "${normalizedPrice}" is above maximumLimitOrderPrice (${symbolInfo.maximumLimitOrderPrice}) for ${symbolInfo.name}.`,
          { status: 400, source: 'local', code: 8003, apiMessage: 'ORDER_MAX_PRICE_EXCEEDED' }
        );
      }

      if (priceFilter) {
        if (orderType === 'buy' && priceFilter.maxPrice != null && compareDecimals(normalizedPrice, priceFilter.maxPrice) > 0) {
          throw new BtcTurkApiError(
            `Limit buy price "${normalizedPrice}" exceeds filters[].maxPrice (${priceFilter.maxPrice}) for ${symbolInfo.name}.`,
            { status: 400, source: 'local', code: 1226, apiMessage: 'PRICE_MUST_BE_LESS_THAN_MAXPRICE' }
          );
        }
        if (orderType === 'sell' && priceFilter.minPrice != null && compareDecimals(normalizedPrice, priceFilter.minPrice) < 0) {
          throw new BtcTurkApiError(
            `Limit sell price "${normalizedPrice}" is below filters[].minPrice (${priceFilter.minPrice}) for ${symbolInfo.name}.`,
            { status: 400, source: 'local', code: 1227, apiMessage: 'PRICE_MUST_BE_GREATER_THAN_MINPRICE' }
          );
        }
      }

      if (priceFilter?.minExchangeValue != null && compareDecimals(estimatedTotal, priceFilter.minExchangeValue) < 0) {
        throw new BtcTurkApiError(
          `Order total (${estimatedTotal} ${symbolInfo.denominator}) is below minExchangeValue (${priceFilter.minExchangeValue} ${symbolInfo.denominator}) for ${symbolInfo.name}.`,
          { status: 400, source: 'local', code: 1123, apiMessage: 'FAILED_MIN_TOTAL_AMOUNT' }
        );
      }
    } else if (isMarketBuy) {
      if (priceFilter?.minExchangeValue != null && compareDecimals(normalizedQuantity, priceFilter.minExchangeValue) < 0) {
        warnings.push(
          `Market buy quantity (${normalizedQuantity} ${symbolInfo.denominator}) is below minExchangeValue (${priceFilter.minExchangeValue} ${symbolInfo.denominator}); the exchange may reject small orders.`
        );
      }
    }

    appliedRules.pair = symbolInfo.name;
    appliedRules.numeratorScale = symbolInfo.numeratorScale;
    appliedRules.denominatorScale = symbolInfo.denominatorScale;
    appliedRules.quantityAsset = isMarketBuy ? symbolInfo.denominator : symbolInfo.numerator;
    appliedRules.orderMethods = symbolInfo.orderMethods;
    if (priceFilter) {
      appliedRules.minExchangeValue = priceFilter.minExchangeValue;
      appliedRules.minPrice = priceFilter.minPrice;
      appliedRules.maxPrice = priceFilter.maxPrice;
    }
  }

  return {
    valid: true,
    normalizedPair,
    normalizedQuantity,
    ...(normalizedPrice !== null ? { normalizedPrice } : {}),
    warnings,
    estimatedTotal,
    appliedRules
  };
}

/**
 * Estimates expected fill price, received/spent amounts, and slippage for a market order
 * by walking live order book levels using exact BigInt arithmetic (Idea B).
 *
 * @param {{
 *   orderType: 'buy' | 'sell',
 *   quantity: string,
 *   orderbook: { bids?: Array<[string, string]>, asks?: Array<[string, string]> },
 *   numeratorScale?: number,
 *   denominatorScale?: number
 * }} params
 */
export function estimateMarketOrderFill({
  orderType,
  quantity,
  orderbook,
  numeratorScale = 8,
  denominatorScale = 8
}) {
  const S = 16;
  const UNIT = 10n ** BigInt(S);
  const type = String(orderType).trim().toLowerCase();
  const cleanQty = normalizeDecimalString(quantity);
  const rawLevels = type === 'buy' ? (orderbook?.asks ?? []) : (orderbook?.bids ?? []);

  const parsedLevels = rawLevels
    .filter((lvl) => Array.isArray(lvl) && lvl.length >= 2)
    .map(([p, a]) => ({
      priceStr: String(p).trim(),
      price: parseDecimalToBigInt(String(p), S),
      amount: parseDecimalToBigInt(String(a), S)
    }))
    .filter((l) => l.price > 0n && l.amount > 0n)
    .sort((a, b) => (type === 'buy'
      ? (a.price < b.price ? -1 : a.price > b.price ? 1 : 0)
      : (a.price > b.price ? -1 : a.price < b.price ? 1 : 0)));

  if (parsedLevels.length === 0) {
    return {
      orderType: type,
      fullyFilled: false,
      levelsConsumed: 0,
      bestPrice: null,
      worstFillPrice: null,
      averageFillPrice: null,
      slippagePercent: null,
      estimatedBaseAmount: '0',
      estimatedQuoteAmount: '0',
      unfilledAmount: cleanQty,
      warning: 'Order book side is empty; cannot estimate market fill.'
    };
  }

  const bestPrice = parsedLevels[0].price;
  let remaining = parseDecimalToBigInt(cleanQty, S);
  let totalBase = 0n;
  let totalQuote = 0n;
  let levelsConsumed = 0;
  let worstPrice = bestPrice;

  for (const level of parsedLevels) {
    if (remaining <= 0n) {
      break;
    }
    if (type === 'buy') {
      // `remaining` is quote currency (e.g. USDT). levelQuote = level.price * level.amount / UNIT
      const levelQuote = (level.price * level.amount) / UNIT;
      if (levelQuote <= 0n) continue;
      levelsConsumed += 1;
      worstPrice = level.price;
      if (remaining >= levelQuote) {
        totalQuote += levelQuote;
        totalBase += level.amount;
        remaining -= levelQuote;
      } else {
        const baseFilled = (remaining * UNIT) / level.price;
        totalQuote += remaining;
        totalBase += baseFilled;
        remaining = 0n;
      }
    } else {
      // `remaining` is base currency (e.g. BTC).
      levelsConsumed += 1;
      worstPrice = level.price;
      if (remaining >= level.amount) {
        totalBase += level.amount;
        totalQuote += (level.price * level.amount) / UNIT;
        remaining -= level.amount;
      } else {
        totalBase += remaining;
        totalQuote += (level.price * remaining) / UNIT;
        remaining = 0n;
      }
    }
  }

  const avgPriceScaled = totalBase > 0n ? (totalQuote * UNIT) / totalBase : 0n;
  let slippageBpsScaled = 0n;
  if (avgPriceScaled > 0n && bestPrice > 0n) {
    const diff = type === 'buy' ? avgPriceScaled - bestPrice : bestPrice - avgPriceScaled;
    const clampedDiff = diff > 0n ? diff : 0n;
    // percent with 4 decimals: (diff * 100 * 10^4) / bestPrice
    slippageBpsScaled = (clampedDiff * 100n * 10_000n) / bestPrice;
  }

  return {
    orderType: type,
    fullyFilled: remaining === 0n,
    levelsConsumed,
    bestPrice: formatScaledBigInt(bestPrice, S, Math.max(denominatorScale, 4)),
    worstFillPrice: formatScaledBigInt(worstPrice, S, Math.max(denominatorScale, 4)),
    averageFillPrice: avgPriceScaled > 0n ? formatScaledBigInt(avgPriceScaled, S, Math.max(denominatorScale, 4)) : null,
    slippagePercent: formatScaledBigInt(slippageBpsScaled, 4, 4),
    estimatedBaseAmount: formatScaledBigInt(totalBase, S, Math.max(numeratorScale, 8)),
    estimatedQuoteAmount: formatScaledBigInt(totalQuote, S, Math.max(denominatorScale, 4)),
    unfilledAmount: formatScaledBigInt(remaining, S, type === 'buy' ? Math.max(denominatorScale, 4) : Math.max(numeratorScale, 8)),
    ...(remaining > 0n ? { warning: 'Top 100 order book levels do not fully cover the requested order size.' } : {})
  };
}

/**
 * Validates crypto withdrawal payload locally against documented constraints
 * before issuing `POST /api/v1/crypto-withdrawals`.
 *
 * @param {{
 *   asset: string,
 *   amount: string,
 *   address: string,
 *   addressTag?: string,
 *   uniqueTransactionId?: string
 * }} input
 */
export function validateWithdrawalInput(input) {
  if (!input || typeof input !== 'object') {
    throw new BtcTurkApiError('Withdrawal payload must be an object.', { status: 400, source: 'local' });
  }
  if (typeof input.asset !== 'string' || !input.asset.trim()) {
    throw new BtcTurkApiError('asset (channelSymbol from currency-channels, case-sensitive) is required.', {
      status: 400,
      source: 'local',
      fieldErrors: [{ field: 'Asset', message: 'INVALID_ASSET' }]
    });
  }
  if (!isValidPositiveDecimalString(input.amount)) {
    throw new BtcTurkApiError('amount must be a positive decimal string matching ^\\d{1,12}(\\.\\d{1,16})?$.', {
      status: 400,
      source: 'local',
      code: 1038,
      apiMessage: 'INVALID_WITHDRAWAL_AMOUNT'
    });
  }
  if (typeof input.address !== 'string' || !input.address.trim()) {
    throw new BtcTurkApiError('address is required.', {
      status: 400,
      source: 'local',
      fieldErrors: [{ field: 'Address', message: 'ADDRESS_REQUIRED' }]
    });
  }
  const addr = input.address.trim();
  if (addr.length < 10) {
    throw new BtcTurkApiError('address must be at least 10 characters.', {
      status: 400,
      source: 'local',
      fieldErrors: [{ field: 'Address', message: 'MIN_LENGTH_10' }]
    });
  }
  if (addr.length > 250) {
    throw new BtcTurkApiError('address must be at most 250 characters.', {
      status: 400,
      source: 'local',
      fieldErrors: [{ field: 'Address', message: 'MAX_LENGTH_250' }]
    });
  }
  if (input.addressTag !== undefined && input.addressTag !== null) {
    if (typeof input.addressTag !== 'string' || input.addressTag.length > 200) {
      throw new BtcTurkApiError('addressTag must be at most 200 characters.', {
        status: 400,
        source: 'local',
        fieldErrors: [{ field: 'AddressTag', message: 'MAX_LENGTH_200' }]
      });
    }
  }
  if (input.uniqueTransactionId !== undefined && input.uniqueTransactionId !== null && input.uniqueTransactionId !== '') {
    if (typeof input.uniqueTransactionId !== 'string' || !UUID_REGEX.test(input.uniqueTransactionId.trim())) {
      throw new BtcTurkApiError('uniqueTransactionId must be a valid GUID/UUID.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
  }
  return true;
}
