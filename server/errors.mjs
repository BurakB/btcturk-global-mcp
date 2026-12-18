/**
 * Complete catalog of BtcTurk Global & BtcTurk Kripto API error codes and RFC 7807 problem types
 * documented at https://global.btcturk.com/apidoc/llms-full.txt and https://docs.btcturk.com.
 */

export const ERROR_CATALOG = {
  500: {
    message: 'INTERNAL_ERROR',
    meaning: 'Unexpected server error or temporarily unavailable feed. Check Get All Orders / List Crypto Withdrawals before retrying.'
  },
  1000: {
    message: 'INVALID_MODEL',
    meaning: 'A request field is missing or malformed; inspect `data` for field-level details.'
  },
  1027: {
    message: 'PAIR_NOT_FOUND_ERROR',
    meaning: 'The trading pair does not exist.'
  },
  1028: {
    message: 'TICKER_NOT_FOUND_ERROR',
    meaning: 'The pair exists, but has no ticker yet.'
  },
  1038: {
    message: 'INVALID_REQUEST_ERROR',
    meaning: 'A parameter or request body is missing/invalid (also used for INVALID_WITHDRAWAL_AMOUNT, WITHDRAWAL_AMOUNT_EXCEEDED, INVALID_ADDRESS_TAG).'
  },
  1051: {
    message: 'ORDER_COULD_NOT_BE_CANCELED',
    meaning: 'The order cannot be cancelled: it is a market order, already filled, or a temporary failure occurred.'
  },
  1052: {
    message: 'NO_ORDER_MATCHES_YOUR_REQUEST',
    meaning: 'The order to cancel does not exist or does not belong to this account.'
  },
  1055: {
    message: 'BALANCE_NOT_ENOUGH',
    meaning: 'Insufficient free balance to cover the order/withdrawal (plus fee/commission).'
  },
  1059: {
    message: 'EXIST_PENDING_REQUEST',
    meaning: 'Another crypto withdrawal for this currency and network is already pending.'
  },
  1064: {
    message: 'CURRENCY_NOT_FOUND',
    meaning: 'The currency symbol does not exist.'
  },
  1068: {
    message: 'AMOUNT_BELOW_MINIMUM_WITHDRAWAL_AMOUNT',
    meaning: 'The withdrawal amount is below the minimum withdrawal limit for this asset.'
  },
  1079: {
    message: 'PAIR_SYMBOL_IS_NECESSARY',
    meaning: 'The `pairSymbol` parameter is required.'
  },
  1081: {
    message: 'CURRENCY_CHANNEL_NOT_FOUND',
    meaning: 'The currency channel (`asset` / network) does not exist.'
  },
  1091: {
    message: 'WITHDRAWAL_ADDRESS_NOT_WHITELISTED',
    meaning: 'Destination address (and tag) must first be whitelisted in the BtcTurk Global app with 2FA.'
  },
  1095: {
    message: 'ADDRESS_IS_NOT_VALID',
    meaning: 'The destination address is not valid for the selected network.'
  },
  1096: {
    message: 'ADDRESS_CAN_NOT_BE_INTERNAL',
    meaning: 'The destination address belongs to BtcTurk and cannot be used for external withdrawal.'
  },
  1117: {
    message: 'FAILED_SET_ORDER_UNEXPECTED',
    meaning: 'Unexpected error while placing the order; check All Orders by `orderClientId` before retrying.'
  },
  1118: {
    message: 'FAILED_MARKET_ORDER',
    meaning: 'The market order was rejected; check `quantity` and `pairSymbol`.'
  },
  1120: {
    message: 'FAILED_LIMIT_ORDER',
    meaning: 'The limit order was rejected; check `price`, `quantity`, and `pairSymbol`.'
  },
  1122: {
    message: 'FAILED_ORDER_WITH_OPEN_ORDERS',
    meaning: 'Insufficient free balance because part of your balance is locked in open orders.'
  },
  1123: {
    message: 'FAILED_MIN_TOTAL_AMOUNT',
    meaning: 'Order value (price * quantity) is below the pair `minExchangeValue`.'
  },
  1124: {
    message: 'FAILED_STOP_PRICE_GREATER_THAN_BEST_ASK',
    meaning: 'Stop price violates best ask boundary for this stop order direction.'
  },
  1125: {
    message: 'FAILED_STOP_PRICE_LESS_THAN_BEST_BID',
    meaning: 'Stop price violates best bid boundary for this stop order direction.'
  },
  1126: {
    message: 'FAILED_INVALID_PRICE_SCALE',
    meaning: 'Price has more decimal places than the pair `denominatorScale` allows.'
  },
  1127: {
    message: 'FAILED_INVALID_QUANTITY_SCALE',
    meaning: 'Quantity has more decimal places than allowed (`denominatorScale` for market buy, `numeratorScale` otherwise).'
  },
  1128: {
    message: 'FAILED_INVALID_STOP_PRICE_SCALE',
    meaning: 'Stop price has more decimal places than the pair `denominatorScale` allows.'
  },
  1134: {
    message: 'ORDER_METHOD_NOT_SUPPORTED',
    meaning: 'Order method is unknown, disallowed for this pair, or a stop order (`stoplimit`/`stopmarket`) on BtcTurk Global API (stop orders are supported on BtcTurk Kripto only).'
  },
  1152: {
    message: 'ORDER_NOT_FOUND',
    meaning: 'The order does not exist or does not belong to this account.'
  },
  1193: {
    message: 'ORDER_TYPE_NOT_SUPPORTED',
    meaning: '`orderType` must be `buy` or `sell`.'
  },
  1211: {
    message: 'GLVL1_CRYPTO_WTH_30D_LIMIT_EXCEED',
    meaning: '30-day crypto withdrawal limit exceeded; `data` holds the remaining limit.'
  },
  1212: {
    message: 'GLVL1_CRYPTO_WTH_24H_LIMIT_EXCEED',
    meaning: '24-hour crypto withdrawal limit exceeded; `data` holds the remaining limit.'
  },
  1218: {
    message: 'ACCESS_DENIED',
    meaning: 'Operation denied or withdrawals are unavailable for this asset on your account.'
  },
  1226: {
    message: 'PRICE_MUST_BE_LESS_THAN_MAXPRICE',
    meaning: 'A limit buy price cannot exceed the pair `filters[].maxPrice`.'
  },
  1227: {
    message: 'PRICE_MUST_BE_GREATER_THAN_MINPRICE',
    meaning: 'A limit sell price cannot be below the pair `filters[].minPrice`.'
  },
  1229: {
    message: 'BLOCKED_CRYPTO_WITHDRAWAL',
    meaning: 'Crypto withdrawals are blocked for your account; `data` holds the end date.'
  },
  1232: {
    message: 'CURRENCY_WITHDRAWAL_DISABLED',
    meaning: 'Withdrawals are currently disabled for this network.'
  },
  1240: {
    message: 'SUSPENDED_WITHDRAW_CRYPTO',
    meaning: 'Crypto withdrawals are suspended for your account; `data` holds the end date.'
  },
  1242: {
    message: 'BALANCE_NOT_ENOUGH_DUE_TO_OPEN_ORDERS',
    meaning: 'Free balance is insufficient because funds are reserved by open orders; `data` holds the reserved amount.'
  },
  1245: {
    message: 'DUPLICATE_WITHDRAWAL_TRANSACTION',
    meaning: '`uniqueTransactionId` was already used; check List Crypto Withdrawals with that id.'
  },
  1246: {
    message: 'DUPLICATE_CLIENT_ORDER_ID',
    meaning: '`newOrderClientId` was already used within the last 24 hours; check `data.id` or query Open/All Orders.'
  },
  8003: {
    message: 'ORDER_MAX_PRICE_EXCEEDED',
    meaning: 'Limit price exceeds `maximumLimitOrderPrice`.'
  },
  8004: {
    message: 'ORDER_MIN_PRICE_EXCEEDED',
    meaning: 'Limit price is below `minimumLimitOrderPrice`.'
  },
  8005: {
    message: 'ORDER_INSERT_BLOCKED',
    meaning: 'Order placement on this pair is paused for maintenance.'
  },
  8006: {
    message: 'ORDER_CANCEL_BLOCKED',
    meaning: 'Order cancellation on this pair is paused for maintenance.'
  },
  8009: {
    message: 'SUSPICIOUS_ADDRESS',
    meaning: 'The destination withdrawal address is flagged as suspicious.'
  },
  8015: {
    message: 'CRYPTO_WITHDRAWAL_BLOCKED_ADDRESS',
    meaning: 'Withdrawals to this address are blocked.'
  },
  8018: {
    message: 'TOO_MANY_REQUESTS',
    meaning: 'Rate limit exceeded (or repeated invalid signatures); wait for `Retry-After` seconds.'
  }
};

export const RFC7807_PROBLEM_TYPES = {
  'symbol-not-found': 400,
  'currency-channel-not-found': 400,
  'crypto-deposit-address-not-found': 404,
  'crypto-withdrawal-address-not-found': 404,
  'crypto-withdrawal-not-found': 404,
  'withdrawal-address-blocked': 403,
  'suspicious-address': 403,
  'user-blocked': 403,
  'tag-can-not-be-empty': 400,
  'tag-must-be-empty': 400,
  'address-cannot-be-deposit-address': 400,
  'internal-server-error': 500
};

/**
 * Structured error representing BtcTurk API HTTP, envelope, RFC 7807, or local validation failures.
 */
export class BtcTurkApiError extends Error {
  /**
   * @param {string} message
   * @param {{
   *   status?: number,
   *   source?: 'api' | 'local',
   *   code?: number | null,
   *   apiMessage?: string | null,
   *   problemType?: string | null,
   *   detail?: string | null,
   *   data?: unknown,
   *   retryAfterSeconds?: number | null,
   *   fieldErrors?: Array<{ field: string, message: string }> | null,
   *   hint?: string | null
   * }} [options]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = 'BtcTurkApiError';
    this.status = options.status ?? 400;
    this.source = options.source ?? 'api';
    this.code = options.code ?? null;
    this.apiMessage = options.apiMessage ?? null;
    this.problemType = options.problemType ?? null;
    this.detail = options.detail ?? null;
    this.data = options.data ?? null;
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
    this.fieldErrors = options.fieldErrors ?? null;
    this.hint = options.hint ?? null;
  }

  toJSON() {
    return {
      error: true,
      name: this.name,
      source: this.source,
      message: this.message,
      status: this.status,
      ...(this.code !== null ? { code: this.code } : {}),
      ...(this.apiMessage ? { apiMessage: this.apiMessage } : {}),
      ...(this.problemType ? { problemType: this.problemType } : {}),
      ...(this.detail ? { detail: this.detail } : {}),
      ...(this.data !== null && this.data !== undefined ? { data: this.data } : {}),
      ...(this.retryAfterSeconds !== null ? { retryAfterSeconds: this.retryAfterSeconds } : {}),
      ...(this.fieldErrors ? { fieldErrors: this.fieldErrors } : {}),
      ...(this.hint ? { hint: this.hint } : {})
    };
  }
}

const MAX_RAW_ERROR_BODY_CHARS = 450;

/**
 * Strips ASCII/C1 control characters (collapsing CR/LF/TAB to spaces) and caps length
 * so gateway HTML pages or untrusted error strings cannot flood context or inject control sequences.
 * @param {unknown} value
 * @param {number} [maxLength=450]
 * @returns {string}
 */
export function sanitizeErrorText(value, maxLength = MAX_RAW_ERROR_BODY_CHARS) {
  if (typeof value !== 'string') {
    return '';
  }
  const maxScan = Math.max(maxLength * 8, 4096);
  const wasPreSliced = value.length > maxScan;
  const sample = wasPreSliced ? value.slice(0, maxScan) : value;
  const cleaned = sample
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) {
    return '';
  }
  const suffix = '... [truncated]';
  if (!wasPreSliced && cleaned.length <= maxLength) {
    return cleaned;
  }
  if (maxLength <= suffix.length) {
    return cleaned.slice(0, maxLength);
  }
  return `${cleaned.slice(0, maxLength - suffix.length)}${suffix}`;
}

function getHeaderCaseInsensitive(headers, targetName) {
  if (!headers) {
    return null;
  }
  if (typeof headers.get === 'function') {
    return headers.get(targetName);
  }
  const lowerTarget = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lowerTarget) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return null;
}

/**
 * Parses an HTTP error response (or envelope failure) into a `BtcTurkApiError`.
 * Always keys lookup on numeric `code` rather than `message` string, per API docs.
 *
 * @param {number} status
 * @param {unknown} body
 * @param {Headers | Record<string, string> | null} [headers]
 * @param {string | null} [requiredPermission]
 * @returns {BtcTurkApiError}
 */
export function parseApiError(status, body, headers = null, requiredPermission = null) {
  const retryAfterRaw = getHeaderCaseInsensitive(headers, 'retry-after');
  const retryAfterTrimmed = typeof retryAfterRaw === 'string' ? retryAfterRaw.trim() : retryAfterRaw !== null ? String(retryAfterRaw).trim() : '';
  const retryAfterNum = retryAfterTrimmed !== '' ? Number(retryAfterTrimmed) : NaN;
  const retryAfterSeconds = Number.isFinite(retryAfterNum) && retryAfterNum >= 0 ? retryAfterNum : null;

  if (status === 401) {
    const bodyObj = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
    const numericCode = typeof bodyObj?.code === 'number' && Number.isFinite(bodyObj.code) ? bodyObj.code : null;
    const rawApiMessage = typeof bodyObj?.message === 'string'
      ? bodyObj.message
      : typeof bodyObj?.title === 'string'
        ? bodyObj.title
        : typeof body === 'string'
          ? body
          : '';
    const apiMessage = sanitizeErrorText(rawApiMessage, 256) || null;
    const detail = typeof bodyObj?.detail === 'string' ? (sanitizeErrorText(bodyObj.detail, 256) || null) : null;
    const permNote = requiredPermission
      ? ` Verify the key includes the "${requiredPermission}" permission group.`
      : '';
    const apiSuffix = numericCode !== null || apiMessage
      ? ` (code ${numericCode ?? 'unknown'}${apiMessage ? `, ${apiMessage}` : ''}${detail ? `: ${detail}` : ''})`
      : '';
    return new BtcTurkApiError(
      `HTTP 401 Unauthorized from BtcTurk API${apiSuffix}.${permNote}`,
      {
        status: 401,
        code: numericCode,
        apiMessage,
        detail,
        data: bodyObj?.data ?? null,
        hint: [
          'Check in order:',
          '1) X-PCK, X-Stamp, and X-Signature headers are present;',
          '2) System clock is synced with UTC via NTP (default backward window 5000ms, max 60000ms via X-Nonce; fixed 5000ms forward);',
          '3) Signature is Base64(HMAC-SHA256(Base64Decode(apiSecret), apiKey + X-Stamp));',
          '4) Current egress IP matches the API key IP whitelist (if enabled);',
          `5) API key has the required permission group${requiredPermission ? ` (${requiredPermission})` : ''}.`
        ].join(' ')
      }
    );
  }

  // Withdrawal field validation array: [{ field, message }]
  if (Array.isArray(body) && body.length > 0 && typeof body[0]?.field === 'string') {
    const sanitizedEntries = body.slice(0, 25).map((entry) => ({
      field: sanitizeErrorText(String(entry?.field ?? ''), 64),
      message: sanitizeErrorText(String(entry?.message ?? ''), 160)
    }));
    const summary = sanitizeErrorText(
      sanitizedEntries.map((entry) => `${entry.field}: ${entry.message}`).join('; '),
      MAX_RAW_ERROR_BODY_CHARS
    );
    return new BtcTurkApiError(`HTTP ${status} validation error: ${summary}`, {
      status,
      fieldErrors: sanitizedEntries
    });
  }

  // RFC 7807 Problem Document: { title, type, status, detail }
  if (body && typeof body === 'object' && typeof body.type === 'string' && ('title' in body || 'detail' in body)) {
    const problemStatus = typeof body.status === 'number' && Number.isFinite(body.status) ? body.status : status;
    const cleanType = sanitizeErrorText(body.type, 120);
    const cleanTitle = typeof body.title === 'string' ? sanitizeErrorText(body.title, 200) : '';
    const cleanDetail = typeof body.detail === 'string' ? sanitizeErrorText(body.detail, 300) : '';
    const msg = `HTTP ${problemStatus} [${cleanType}] ${cleanTitle}${cleanDetail ? `: ${cleanDetail}` : ''}`.trim();
    return new BtcTurkApiError(msg, {
      status: problemStatus,
      problemType: cleanType,
      detail: cleanDetail || null,
      hint: Object.prototype.hasOwnProperty.call(RFC7807_PROBLEM_TYPES, cleanType)
        ? `Documented RFC 7807 problem type (${cleanType}).`
        : null
    });
  }

  // Standard BtcTurk envelope error: { success: false, code, message, data }
  if (body && typeof body === 'object' && ('code' in body || 'message' in body)) {
    const numericCode = typeof body.code === 'number' && Number.isFinite(body.code) ? body.code : null;
    const apiMessage = typeof body.message === 'string' ? (sanitizeErrorText(body.message, 256) || null) : null;
    const catalogEntry = numericCode !== null && Object.prototype.hasOwnProperty.call(ERROR_CATALOG, numericCode)
      ? ERROR_CATALOG[numericCode]
      : null;
    const hint = catalogEntry?.meaning ?? null;
    const retryNote = retryAfterSeconds !== null ? ` Retry after ${retryAfterSeconds}s.` : '';
    const msg = `BtcTurk API error (HTTP ${status}, code ${numericCode ?? 'unknown'}${apiMessage ? `, ${apiMessage}` : ''})${hint ? `: ${hint}` : ''}${retryNote}`;

    return new BtcTurkApiError(msg, {
      status,
      code: numericCode,
      apiMessage,
      data: body.data ?? null,
      retryAfterSeconds,
      hint
    });
  }

  const sanitizedRaw = typeof body === 'string' ? sanitizeErrorText(body, MAX_RAW_ERROR_BODY_CHARS) : '';
  const rawText = sanitizedRaw || 'No error body returned.';
  return new BtcTurkApiError(`HTTP ${status} error from BtcTurk API: ${rawText}`, {
    status,
    retryAfterSeconds
  });
}
