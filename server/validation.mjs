import { BtcTurkApiError } from './errors.mjs';

const DECIMAL_REGEX = /^\d{1,12}(\.\d{1,16})?$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const SAFE_SYMBOL_REGEX = /^[A-Za-z0-9_-]+$/;
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_DECIMAL_EXPONENT = 36;
const MAX_DECIMAL_DIGITS = 36;
const MAX_DECIMAL_INPUT_LENGTH = 64;

/**
 * Returns true if `value` is a plain object (`{}` or `Object.create(null)`).
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Rejects own properties that could trigger prototype pollution (`__proto__`, `constructor`, `prototype`).
 * @param {unknown} value
 * @param {string} [path='arguments']
 */
export function assertNoPrototypePollution(value, path = 'arguments') {
  if (value === null || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoPrototypePollution(value[i], `${path}[${i}]`);
    }
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      throw new BtcTurkApiError(`Forbidden property "${key}" in ${path}.`, {
        status: 400,
        source: 'local',
        code: 1000,
        apiMessage: 'INVALID_MODEL'
      });
    }
    assertNoPrototypePollution(value[key], `${path}.${key}`);
  }
}

/**
 * Validates and URL-encodes a single URL path segment or strict identifier,
 * rejecting `/`, `\`, `.`, `..`, `%`, `?`, `#`, `&`, `=`, whitespace, and control chars
 * so untrusted parameters can never traverse REST paths or inject query segments.
 *
 * @param {unknown} value
 * @param {string} [fieldName='parameter']
 * @returns {string}
 */
export function encodeSafePathSegment(value, fieldName = 'parameter') {
  let raw;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new BtcTurkApiError(`${fieldName} must be a valid safe identifier.`, {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    raw = String(value);
  } else if (typeof value === 'string') {
    if (CONTROL_CHAR_REGEX.test(value)) {
      throw new BtcTurkApiError(`${fieldName} contains invalid control characters.`, {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    raw = value.trim();
  } else {
    throw new BtcTurkApiError(`${fieldName} must be a non-empty string or integer.`, {
      status: 400,
      source: 'local',
      code: 1038,
      apiMessage: 'INVALID_REQUEST_ERROR'
    });
  }

  if (
    !raw ||
    raw.length > 128 ||
    raw === '.' ||
    raw.includes('..') ||
    raw.includes('/') ||
    raw.includes('\\') ||
    raw.includes('%') ||
    raw.includes('?') ||
    raw.includes('#') ||
    raw.includes('&') ||
    raw.includes('=') ||
    /\s/.test(raw)
  ) {
    throw new BtcTurkApiError(`${fieldName} contains disallowed path or URL characters.`, {
      status: 400,
      source: 'local',
      code: 1038,
      apiMessage: 'INVALID_REQUEST_ERROR'
    });
  }

  return encodeURIComponent(raw);
}

/**
 * Validates a pair symbol, currency symbol, or channel symbol (`[A-Za-z0-9_-]`),
 * rejecting path traversal, percent-encoding, control characters, and whitespace.
 *
 * @param {unknown} value
 * @param {string} [fieldName='symbol']
 * @param {number} [maxLength=20]
 * @returns {string}
 */
export function assertSafeSymbol(value, fieldName = 'symbol', maxLength = 20) {
  if (typeof value !== 'string' || CONTROL_CHAR_REGEX.test(value)) {
    throw new BtcTurkApiError(`${fieldName} must be a valid symbol string.`, {
      status: 400,
      source: 'local',
      code: 1038,
      apiMessage: 'INVALID_REQUEST_ERROR'
    });
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || !SAFE_SYMBOL_REGEX.test(trimmed)) {
    throw new BtcTurkApiError(`${fieldName} must contain only alphanumeric, underscore, or hyphen characters (max ${maxLength}).`, {
      status: 400,
      source: 'local',
      code: 1038,
      apiMessage: 'INVALID_REQUEST_ERROR'
    });
  }
  return trimmed;
}

function throwSchemaError(toolName, path, reason) {
  throw new BtcTurkApiError(`Invalid arguments for ${toolName} at "${path}": ${reason}`, {
    status: 400,
    source: 'local',
    code: 1000,
    apiMessage: 'INVALID_MODEL'
  });
}

function validateSchemaNode(schema, value, path, toolName) {
  if (!schema || typeof schema !== 'object') {
    return;
  }

  if (isPlainObject(value)) {
    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        throwSchemaError(toolName, path, `forbidden property "${key}"`);
      }
    }
  }

  switch (schema.type) {
    case 'object': {
      if (!isPlainObject(value)) {
        throwSchemaError(toolName, path, 'expected a JSON object');
      }
      const properties = schema.properties ?? {};
      if (Array.isArray(schema.required)) {
        for (const reqKey of schema.required) {
          if (!Object.prototype.hasOwnProperty.call(value, reqKey) || value[reqKey] === undefined) {
            throwSchemaError(toolName, `${path}.${reqKey}`, 'missing required property');
          }
        }
      }
      const ownKeys = Object.keys(value);
      if (schema.additionalProperties === false) {
        for (const key of ownKeys) {
          if (!Object.prototype.hasOwnProperty.call(properties, key)) {
            throwSchemaError(toolName, `${path}.${key}`, 'unexpected property is not allowed');
          }
        }
      }
      for (const key of ownKeys) {
        const propVal = value[key];
        if (propVal === undefined) {
          continue;
        }
        const propSchema = Object.prototype.hasOwnProperty.call(properties, key) ? properties[key] : null;
        if (propSchema) {
          validateSchemaNode(propSchema, propVal, `${path}.${key}`, toolName);
        }
      }
      break;
    }

    case 'string': {
      if (typeof value !== 'string') {
        throwSchemaError(toolName, path, 'expected a string');
      }
      if (value.includes('\x00')) {
        throwSchemaError(toolName, path, 'NUL control characters are not allowed');
      }
      if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
        throwSchemaError(toolName, path, `string length must be >= ${schema.minLength}`);
      }
      if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
        throwSchemaError(toolName, path, `string length must be <= ${schema.maxLength}`);
      }
      if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
        throwSchemaError(toolName, path, `must be one of [${schema.enum.join(', ')}]`);
      }
      break;
    }

    case 'boolean': {
      if (typeof value !== 'boolean') {
        throwSchemaError(toolName, path, 'expected a boolean');
      }
      break;
    }

    case 'integer': {
      if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isSafeInteger(value)) {
        throwSchemaError(toolName, path, 'expected a safe integer');
      }
      if (typeof schema.minimum === 'number' && value < schema.minimum) {
        throwSchemaError(toolName, path, `must be >= ${schema.minimum}`);
      }
      if (typeof schema.maximum === 'number' && value > schema.maximum) {
        throwSchemaError(toolName, path, `must be <= ${schema.maximum}`);
      }
      if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
        throwSchemaError(toolName, path, `must be one of [${schema.enum.join(', ')}]`);
      }
      break;
    }

    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throwSchemaError(toolName, path, 'expected a finite number');
      }
      if (typeof schema.minimum === 'number' && value < schema.minimum) {
        throwSchemaError(toolName, path, `must be >= ${schema.minimum}`);
      }
      if (typeof schema.maximum === 'number' && value > schema.maximum) {
        throwSchemaError(toolName, path, `must be <= ${schema.maximum}`);
      }
      if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
        throwSchemaError(toolName, path, `must be one of [${schema.enum.join(', ')}]`);
      }
      break;
    }

    case 'array': {
      if (!Array.isArray(value)) {
        throwSchemaError(toolName, path, 'expected an array');
      }
      if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
        throwSchemaError(toolName, path, `array length must be >= ${schema.minItems}`);
      }
      if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
        throwSchemaError(toolName, path, `array length must be <= ${schema.maxItems}`);
      }
      if (schema.items) {
        for (let i = 0; i < value.length; i += 1) {
          if (value[i] === undefined) {
            throwSchemaError(toolName, `${path}[${i}]`, 'array element cannot be undefined');
          }
          validateSchemaNode(schema.items, value[i], `${path}[${i}]`, toolName);
        }
      }
      break;
    }

    default:
      break;
  }
}

/**
 * Validates runtime tool `args` strictly against an MCP tool JSON Schema before invoking its handler.
 * @param {Record<string, any>} inputSchema
 * @param {unknown} args
 * @param {string} [toolName='tool']
 * @returns {Record<string, any>}
 */
export function validateToolArguments(inputSchema, args, toolName = 'tool') {
  const effectiveArgs = args === undefined ? {} : args;
  if (!isPlainObject(effectiveArgs)) {
    throwSchemaError(toolName, 'arguments', 'tool arguments must be a plain JSON object');
  }
  validateSchemaNode(inputSchema, effectiveArgs, 'arguments', toolName);
  return effectiveArgs;
}

function trimTrailingZeros(str) {
  let end = str.length;
  while (end > 0 && str.charCodeAt(end - 1) === 48) {
    end -= 1;
  }
  return end === str.length ? str : str.slice(0, end);
}

function trimLeadingZerosKeepOne(str) {
  let start = 0;
  const last = str.length - 1;
  while (start < last && str.charCodeAt(start) === 48) {
    start += 1;
  }
  return start === 0 ? str : str.slice(start);
}

/**
 * Normalizes a non-negative decimal string by trimming whitespace, stripping
 * leading integer zeros (keeping `"0"`), and stripping trailing fractional zeros
 * (e.g. `"12.50"` -> `"12.5"`, `"12.00"` -> `"12"`, `"005.10"` -> `"5.1"`).
 * @param {string} value
 * @returns {string}
 */
export function normalizeDecimalString(value) {
  const trimmed = String(value).trim();
  if (trimmed.length > MAX_DECIMAL_INPUT_LENGTH || !/^\d+(\.\d+)?$/.test(trimmed)) {
    return trimmed;
  }
  const [rawInt, rawFrac = ''] = trimmed.split('.');
  const intPart = trimLeadingZerosKeepOne(rawInt) || '0';
  const fracPart = trimTrailingZeros(rawFrac);
  return fracPart ? `${intPart}.${fracPart}` : intPart;
}

/**
 * Validates that `value` is a positive decimal string matching `^\d{1,12}(\.\d{1,16})?$`
 * (strictly > 0, using dot `.` as decimal separator).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidPositiveDecimalString(value) {
  if (typeof value !== 'string' || CONTROL_CHAR_REGEX.test(value)) {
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
 * Bounds input size and exponent magnitude to prevent BigInt/repeat DoS.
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
    throw new BtcTurkApiError('Invalid decimal value: expected string or number.', { status: 400, source: 'local' });
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_DECIMAL_INPUT_LENGTH) {
    throw new BtcTurkApiError('Invalid decimal value: exceeds maximum allowed length.', { status: 400, source: 'local' });
  }
  const match = trimmed.match(/^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/);
  if (!match) {
    throw new BtcTurkApiError('Invalid decimal value.', { status: 400, source: 'local' });
  }
  const [, rawInt, rawFrac = '', rawExp] = match;
  if (rawInt.length + rawFrac.length > MAX_DECIMAL_DIGITS) {
    throw new BtcTurkApiError('Invalid decimal value: exceeds maximum significant digits.', { status: 400, source: 'local' });
  }
  if (rawExp === undefined) {
    const intPart = trimLeadingZerosKeepOne(rawInt) || '0';
    const fracPart = trimTrailingZeros(rawFrac);
    return fracPart ? `${intPart}.${fracPart}` : intPart;
  }
  const exp = Number(rawExp);
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > MAX_DECIMAL_EXPONENT) {
    throw new BtcTurkApiError('Invalid decimal value: exponent out of supported range.', { status: 400, source: 'local' });
  }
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
  const normInt = trimLeadingZerosKeepOne(pInt) || '0';
  const normFrac = trimTrailingZeros(pFrac);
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
  if (!Number.isSafeInteger(scale) || scale < 0 || scale > MAX_DECIMAL_EXPONENT * 2) {
    throw new BtcTurkApiError(`Invalid decimal scale: ${scale}`, { status: 400, source: 'local' });
  }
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
  if (typeof value !== 'bigint' || value < 0n) {
    throw new BtcTurkApiError('Invalid scaled BigInt value.', { status: 400, source: 'local' });
  }
  if (!Number.isSafeInteger(scale) || scale < 0 || scale > MAX_DECIMAL_EXPONENT * 4) {
    throw new BtcTurkApiError(`Invalid formatting scale: ${scale}`, { status: 400, source: 'local' });
  }
  if (scale === 0) {
    return value.toString();
  }
  const raw = value.toString().padStart(scale + 1, '0');
  const intPart = raw.slice(0, -scale) || '0';
  let fracPart = raw.slice(-scale);
  if (maxDecimals < scale) {
    fracPart = fracPart.slice(0, Math.max(0, maxDecimals));
  }
  fracPart = trimTrailingZeros(fracPart);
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
 * Validates order submission parameters against documented BtcTurk API rules and,
 * when available, the live pair metadata from `/api/v2/server/exchangeinfo`.
 *
 * Stop orders (`stoplimit`, `stopmarket` with `stopPrice`) are rejected with `1134`
 * on `'global'` and validated on `'kripto'`.
 *
 * @param {{
 *   pairSymbol: string,
 *   orderType: string,
 *   orderMethod: string,
 *   quantity: string,
 *   price?: string,
 *   stopPrice?: string,
 *   newOrderClientId?: string
 * }} input
 * @param {Record<string, any> | null} [symbolInfo]
 * @param {{ platform?: 'global' | 'kripto' }} [options]
 */
export function validateOrderInput(input, symbolInfo = null, options = {}) {
  const warnings = [];
  const platform = options?.platform === 'kripto' ? 'kripto' : 'global';

  if (!isPlainObject(input)) {
    throw new BtcTurkApiError('Order payload must be a plain object.', { status: 400, source: 'local', code: 1000 });
  }
  assertNoPrototypePollution(input, 'order');

  if (typeof input.pairSymbol === 'string' && CONTROL_CHAR_REGEX.test(input.pairSymbol)) {
    throw new BtcTurkApiError('pairSymbol contains invalid control characters.', {
      status: 400,
      source: 'local',
      code: 1038,
      apiMessage: 'INVALID_REQUEST_ERROR'
    });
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
  assertSafeSymbol(pairSymbol, 'pairSymbol', 20);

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
  const isStopMethod = orderMethod === 'stoplimit' || orderMethod === 'stopmarket';
  if (isStopMethod && platform !== 'kripto') {
    throw new BtcTurkApiError(
      `Order method "${orderMethod}" is not supported on BtcTurk Global API (supported on BtcTurk Kripto only).`,
      { status: 400, source: 'local', code: 1134, apiMessage: 'ORDER_METHOD_NOT_SUPPORTED' }
    );
  }
  if (orderMethod !== 'limit' && orderMethod !== 'market' && !isStopMethod) {
    throw new BtcTurkApiError(
      platform === 'kripto'
        ? 'orderMethod must be "limit", "market", "stoplimit", or "stopmarket".'
        : 'orderMethod must be "limit" or "market".',
      {
        status: 400,
        source: 'local',
        code: 1134,
        apiMessage: 'ORDER_METHOD_NOT_SUPPORTED'
      }
    );
  }

  if (!isValidPositiveDecimalString(input.quantity)) {
    throw new BtcTurkApiError(
      'quantity must be a positive decimal string matching ^\\d{1,12}(\\.\\d{1,16})?$ using "." as decimal separator.',
      { status: 400, source: 'local', code: 1000, apiMessage: 'INVALID_MODEL', data: { quantity: ['INVALID_VALUE'] } }
    );
  }
  const normalizedQuantity = normalizeDecimalString(input.quantity);

  const needsLimitPrice = orderMethod === 'limit' || orderMethod === 'stoplimit';
  let normalizedPrice = null;
  if (needsLimitPrice) {
    if (!isValidPositiveDecimalString(input.price)) {
      throw new BtcTurkApiError(
        `price is required for ${orderMethod} orders as a positive decimal string matching ^\\d{1,12}(\\.\\d{1,16})?$.`,
        { status: 400, source: 'local', code: 1000, apiMessage: 'INVALID_MODEL', data: { price: ['INVALID_VALUE'] } }
      );
    }
    normalizedPrice = normalizeDecimalString(input.price);
  } else if (input.price !== undefined && input.price !== null && input.price !== '') {
    warnings.push(`price is ignored by BtcTurk API for ${orderMethod} orders.`);
  }

  let normalizedStopPrice = null;
  if (isStopMethod) {
    if (!isValidPositiveDecimalString(input.stopPrice)) {
      throw new BtcTurkApiError(
        `stopPrice is required for ${orderMethod} orders as a positive decimal string matching ^\\d{1,12}(\\.\\d{1,16})?$.`,
        { status: 400, source: 'local', code: 1000, apiMessage: 'INVALID_MODEL', data: { stopPrice: ['INVALID_VALUE'] } }
      );
    }
    normalizedStopPrice = normalizeDecimalString(input.stopPrice);
  } else if (input.stopPrice !== undefined && input.stopPrice !== null && input.stopPrice !== '') {
    warnings.push(`stopPrice is ignored for ${orderMethod} orders.`);
  }

  if (input.newOrderClientId !== undefined && input.newOrderClientId !== null) {
    if (
      typeof input.newOrderClientId !== 'string' ||
      input.newOrderClientId.length > 50 ||
      CONTROL_CHAR_REGEX.test(input.newOrderClientId) ||
      input.newOrderClientId.includes('..') ||
      input.newOrderClientId.includes('/') ||
      input.newOrderClientId.includes('\\')
    ) {
      throw new BtcTurkApiError('newOrderClientId must be a safe string of at most 50 characters.', {
        status: 400,
        source: 'local',
        code: 1000,
        apiMessage: 'INVALID_MODEL',
        data: { newOrderClientId: ['INVALID_VALUE'] }
      });
    }
  }

  const normalizedPair = normalizePairSymbol(pairSymbol);
  const isQuoteQuantity = (orderMethod === 'market' || orderMethod === 'stopmarket') && orderType === 'buy';
  let estimatedTotal = null;
  if (needsLimitPrice) {
    estimatedTotal = multiplyDecimals(normalizedPrice, normalizedQuantity);
  } else if (isQuoteQuantity) {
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
      const normalizedMethods = symbolInfo.orderMethods.map((m) => String(m).toLowerCase().replace(/_/g, ''));
      if (!normalizedMethods.includes(orderMethod)) {
        throw new BtcTurkApiError(
          `Order method "${orderMethod}" is not allowed on ${symbolInfo.name}. Allowed: ${symbolInfo.orderMethods.join(', ')}.`,
          { status: 400, source: 'local', code: 1134, apiMessage: 'ORDER_METHOD_NOT_SUPPORTED' }
        );
      }
    }

    const maxQtyDecimals = isQuoteQuantity ? symbolInfo.denominatorScale : symbolInfo.numeratorScale;
    if (typeof maxQtyDecimals === 'number' && countDecimalPlaces(normalizedQuantity) > maxQtyDecimals) {
      throw new BtcTurkApiError(
        `quantity "${normalizedQuantity}" has ${countDecimalPlaces(normalizedQuantity)} decimals, exceeding ${isQuoteQuantity ? `denominatorScale (${orderMethod} buy quote amount)` : 'numeratorScale'} (${maxQtyDecimals}) for ${symbolInfo.name}.`,
        { status: 400, source: 'local', code: 1127, apiMessage: 'FAILED_INVALID_QUANTITY_SCALE' }
      );
    }

    if (isStopMethod && typeof symbolInfo.denominatorScale === 'number' && countDecimalPlaces(normalizedStopPrice) > symbolInfo.denominatorScale) {
      throw new BtcTurkApiError(
        `stopPrice "${normalizedStopPrice}" has ${countDecimalPlaces(normalizedStopPrice)} decimals, exceeding denominatorScale (${symbolInfo.denominatorScale}) for ${symbolInfo.name}.`,
        { status: 400, source: 'local', code: 1128, apiMessage: 'FAILED_INVALID_STOP_PRICE_SCALE' }
      );
    }

    const priceFilter = Array.isArray(symbolInfo.filters)
      ? symbolInfo.filters.find((f) => f.filterType === 'PRICE_FILTER') || symbolInfo.filters[0]
      : null;

    if (needsLimitPrice) {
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
    } else if (isQuoteQuantity) {
      if (priceFilter?.minExchangeValue != null && compareDecimals(normalizedQuantity, priceFilter.minExchangeValue) < 0) {
        warnings.push(
          `${orderMethod} buy quantity (${normalizedQuantity} ${symbolInfo.denominator}) is below minExchangeValue (${priceFilter.minExchangeValue} ${symbolInfo.denominator}); the exchange may reject small orders.`
        );
      }
    }

    appliedRules.pair = symbolInfo.name;
    appliedRules.numeratorScale = symbolInfo.numeratorScale;
    appliedRules.denominatorScale = symbolInfo.denominatorScale;
    appliedRules.quantityAsset = isQuoteQuantity ? symbolInfo.denominator : symbolInfo.numerator;
    appliedRules.orderMethods = symbolInfo.orderMethods;
    if (priceFilter) {
      appliedRules.minExchangeValue = priceFilter.minExchangeValue;
      appliedRules.minPrice = priceFilter.minPrice;
      appliedRules.maxPrice = priceFilter.maxPrice;
    }
  }

  return {
    valid: true,
    platform,
    normalizedPair,
    normalizedQuantity,
    ...(normalizedPrice !== null ? { normalizedPrice } : {}),
    ...(normalizedStopPrice !== null ? { normalizedStopPrice } : {}),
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
  if (!isValidPositiveDecimalString(quantity)) {
    throw new BtcTurkApiError('quantity must be a positive decimal string for market order fill estimation.', {
      status: 400,
      source: 'local',
      code: 1000
    });
  }
  const S = 16;
  const UNIT = 10n ** BigInt(S);
  const type = String(orderType).trim().toLowerCase();
  const cleanQty = normalizeDecimalString(quantity);
  const rawSide = type === 'buy' ? orderbook?.asks : orderbook?.bids;
  const rawLevels = Array.isArray(rawSide) ? rawSide.slice(0, 500) : [];

  const parsedLevels = [];
  for (const lvl of rawLevels) {
    if (!Array.isArray(lvl) || lvl.length < 2) continue;
    try {
      const price = parseDecimalToBigInt(String(lvl[0]), S);
      const amount = parseDecimalToBigInt(String(lvl[1]), S);
      if (price > 0n && amount > 0n) {
        parsedLevels.push({ priceStr: String(lvl[0]).trim(), price, amount });
      }
    } catch {
      // Skip malformed orderbook level rather than crashing estimation.
    }
  }
  parsedLevels.sort((a, b) => (type === 'buy'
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
  if (!isPlainObject(input)) {
    throw new BtcTurkApiError('Withdrawal payload must be a plain object.', { status: 400, source: 'local', code: 1000 });
  }
  assertNoPrototypePollution(input, 'withdrawal');

  if (typeof input.asset !== 'string' || !input.asset.trim() || CONTROL_CHAR_REGEX.test(input.asset) || !/^[A-Za-z0-9_-]{1,40}$/.test(input.asset.trim())) {
    throw new BtcTurkApiError('asset (channelSymbol from currency-channels, case-sensitive) is required and must be a valid channel symbol.', {
      status: 400,
      source: 'local',
      code: 1038,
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
  if (CONTROL_CHAR_REGEX.test(input.address)) {
    throw new BtcTurkApiError('address contains invalid control characters.', {
      status: 400,
      source: 'local',
      code: 1038,
      fieldErrors: [{ field: 'Address', message: 'INVALID_ADDRESS' }]
    });
  }
  const addr = input.address.trim();
  if (/\s/.test(addr)) {
    throw new BtcTurkApiError('address must not contain whitespace.', {
      status: 400,
      source: 'local',
      code: 1038,
      fieldErrors: [{ field: 'Address', message: 'INVALID_ADDRESS' }]
    });
  }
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
    if (typeof input.addressTag !== 'string' || input.addressTag.length > 200 || CONTROL_CHAR_REGEX.test(input.addressTag)) {
      throw new BtcTurkApiError('addressTag must be a valid string of at most 200 characters without control characters.', {
        status: 400,
        source: 'local',
        fieldErrors: [{ field: 'AddressTag', message: 'MAX_LENGTH_200' }]
      });
    }
  }
  if (input.uniqueTransactionId !== undefined && input.uniqueTransactionId !== null && input.uniqueTransactionId !== '') {
    if (
      typeof input.uniqueTransactionId !== 'string' ||
      CONTROL_CHAR_REGEX.test(input.uniqueTransactionId) ||
      !UUID_REGEX.test(input.uniqueTransactionId.trim())
    ) {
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

/**
 * Validates BtcTurk Kripto Travel Rule crypto deposit declaration confirmation payload
 * before issuing `POST /api/v1/crypto-deposit-declarations/confirm`.
 *
 * @param {{
 *   cryptoDepositDeclarationId: number,
 *   addressType: 'Exchange' | 'IndividualWallet',
 *   isSelfSender: boolean,
 *   exchangeId?: number,
 *   exchangeOtherName?: string,
 *   firstName?: string,
 *   lastName?: string
 * }} input
 */
export function validateDepositDeclarationInput(input) {
  if (!isPlainObject(input)) {
    throw new BtcTurkApiError('Deposit declaration payload must be a plain object.', {
      status: 400,
      source: 'local',
      code: 1000,
      apiMessage: 'INVALID_MODEL'
    });
  }
  assertNoPrototypePollution(input, 'depositDeclaration');

  const id = input.cryptoDepositDeclarationId;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    throw new BtcTurkApiError('cryptoDepositDeclarationId must be a positive safe integer.', {
      status: 400,
      source: 'local',
      code: 1038,
      apiMessage: 'INVALID_REQUEST_ERROR'
    });
  }

  if (input.addressType !== 'Exchange' && input.addressType !== 'IndividualWallet') {
    throw new BtcTurkApiError('addressType must be "Exchange" or "IndividualWallet".', {
      status: 400,
      source: 'local',
      code: 1038,
      apiMessage: 'INVALID_REQUEST_ERROR'
    });
  }

  if (typeof input.isSelfSender !== 'boolean') {
    throw new BtcTurkApiError('isSelfSender must be a boolean.', {
      status: 400,
      source: 'local',
      code: 1038,
      apiMessage: 'INVALID_REQUEST_ERROR'
    });
  }

  const hasExchangeId = input.exchangeId !== undefined && input.exchangeId !== null;
  const rawExchangeOtherName = typeof input.exchangeOtherName === 'string' ? input.exchangeOtherName.trim() : '';
  const hasExchangeOther = input.exchangeOtherName !== undefined && input.exchangeOtherName !== null && input.exchangeOtherName !== '';

  if (input.addressType === 'Exchange') {
    if (hasExchangeId && hasExchangeOther) {
      throw new BtcTurkApiError('Provide either exchangeId OR exchangeOtherName (not both) when addressType is "Exchange".', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    if (!hasExchangeId && !hasExchangeOther) {
      throw new BtcTurkApiError('Either exchangeId or exchangeOtherName is required when addressType is "Exchange".', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    if (hasExchangeId && (typeof input.exchangeId !== 'number' || !Number.isSafeInteger(input.exchangeId) || input.exchangeId <= 0)) {
      throw new BtcTurkApiError('exchangeId must be a positive safe integer.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    if (hasExchangeOther) {
      if (
        typeof input.exchangeOtherName !== 'string' ||
        !rawExchangeOtherName ||
        rawExchangeOtherName.length > 100 ||
        CONTROL_CHAR_REGEX.test(input.exchangeOtherName)
      ) {
        throw new BtcTurkApiError('exchangeOtherName must be a non-empty string (max 100 characters) without control characters.', {
          status: 400,
          source: 'local',
          code: 1038,
          apiMessage: 'INVALID_REQUEST_ERROR'
        });
      }
    }
  } else if (hasExchangeId || hasExchangeOther) {
    throw new BtcTurkApiError('exchangeId and exchangeOtherName cannot be set when addressType is "IndividualWallet".', {
      status: 400,
      source: 'local',
      code: 1038,
      apiMessage: 'INVALID_REQUEST_ERROR'
    });
  }

  let cleanFirstName;
  let cleanLastName;
  if (!input.isSelfSender) {
    if (
      typeof input.firstName !== 'string' ||
      !input.firstName.trim() ||
      input.firstName.trim().length > 100 ||
      CONTROL_CHAR_REGEX.test(input.firstName)
    ) {
      throw new BtcTurkApiError('firstName is required when isSelfSender is false (max 100 characters).', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    if (
      typeof input.lastName !== 'string' ||
      !input.lastName.trim() ||
      input.lastName.trim().length > 100 ||
      CONTROL_CHAR_REGEX.test(input.lastName)
    ) {
      throw new BtcTurkApiError('lastName is required when isSelfSender is false (max 100 characters).', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    cleanFirstName = input.firstName.trim();
    cleanLastName = input.lastName.trim();
  }

  return {
    cryptoDepositDeclarationId: id,
    addressType: input.addressType,
    isSelfSender: input.isSelfSender,
    ...(hasExchangeId ? { exchangeId: input.exchangeId } : {}),
    ...(hasExchangeOther ? { exchangeOtherName: rawExchangeOtherName } : {}),
    ...(cleanFirstName ? { firstName: cleanFirstName } : {}),
    ...(cleanLastName ? { lastName: cleanLastName } : {})
  };
}
