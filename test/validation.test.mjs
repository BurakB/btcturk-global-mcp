import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertSafeSymbol,
  compareDecimals,
  encodeSafePathSegment,
  estimateMarketOrderFill,
  multiplyDecimals,
  normalizeDecimalString,
  parseDecimalToBigInt,
  toPlainDecimalString,
  validateDepositDeclarationInput,
  validateOrderInput,
  validateToolArguments,
  validateWithdrawalInput
} from '../server/validation.mjs';

const BTCUSDT_INFO = {
  id: 19,
  name: 'BTCUSDT',
  nameNormalized: 'BTC_USDT',
  status: 'TRADING',
  numerator: 'BTC',
  denominator: 'USDT',
  numeratorScale: 8,
  denominatorScale: 0,
  filters: [
    {
      filterType: 'PRICE_FILTER',
      minPrice: '68253.568',
      maxPrice: '102380.352',
      tickSize: '1',
      minExchangeValue: '9.91'
    }
  ],
  orderMethods: ['MARKET', 'LIMIT'],
  maximumLimitOrderPrice: 853560.0,
  minimumLimitOrderPrice: 8535.6
};

test('BigInt decimal math avoids IEEE-754 floating-point rounding bugs', () => {
  assert.equal(multiplyDecimals('0.1', '0.2'), '0.02');
  assert.equal(multiplyDecimals('85400', '0.00012345'), '10.54263');
  assert.equal(compareDecimals('9.9100', '9.91'), 0);
  assert.equal(compareDecimals('9.9099999999999999', '9.91'), -1);
  assert.equal(normalizeDecimalString('12.500'), '12.5');
  assert.equal(normalizeDecimalString('12.00'), '12');
  assert.equal(normalizeDecimalString('005.10'), '5.1');
});

test('validateOrderInput normalizes trailing zeros before checking scale and tags errors source=local', () => {
  // Market buy on BTCUSDT has denominatorScale = 0: "12.00" normalizes to "12" and passes!
  const normalizedBuy = validateOrderInput(
    { pairSymbol: 'BTCUSDT', orderType: 'buy', orderMethod: 'market', quantity: '12.00' },
    BTCUSDT_INFO
  );
  assert.equal(normalizedBuy.normalizedQuantity, '12');

  // "12.50" normalizes to "12.5" -> still 1 decimal > denominatorScale 0 -> fails 1127 with source='local'
  assert.throws(
    () =>
      validateOrderInput(
        { pairSymbol: 'BTCUSDT', orderType: 'buy', orderMethod: 'market', quantity: '12.50' },
        BTCUSDT_INFO
      ),
    (err) => err.code === 1127 && err.source === 'local'
  );

  // Market buy < minExchangeValue warns rather than throwing hard error (1123 is limit price*qty in docs)
  const smallMarketBuy = validateOrderInput(
    { pairSymbol: 'BTCUSDT', orderType: 'buy', orderMethod: 'market', quantity: '9' },
    BTCUSDT_INFO
  );
  assert.equal(smallMarketBuy.valid, true);
  assert.ok(smallMarketBuy.warnings.some((w) => w.includes('minExchangeValue')));
});

test('validateOrderInput rejects non-TRADING status as local error without invented code 8005', () => {
  assert.throws(
    () =>
      validateOrderInput(
        { pairSymbol: 'BTCUSDT', orderType: 'buy', orderMethod: 'limit', quantity: '0.001', price: '85000' },
        { ...BTCUSDT_INFO, status: 'PRE_TRADING' }
      ),
    (err) => err.source === 'local' && err.code === null
  );
});

test('validateOrderInput enforces stop order rejection (1134) and price limits (1226, 1227, 8003, 8004, 1126)', () => {
  assert.throws(
    () =>
      validateOrderInput(
        { pairSymbol: 'BTCUSDT', orderType: 'buy', orderMethod: 'stoplimit', quantity: '0.001', price: '85000' },
        BTCUSDT_INFO
      ),
    (err) => err.code === 1134 && err.source === 'local'
  );

  assert.throws(
    () =>
      validateOrderInput(
        { pairSymbol: 'BTCUSDT', orderType: 'buy', orderMethod: 'limit', quantity: '0.001', price: '85400.5' },
        BTCUSDT_INFO
      ),
    (err) => err.code === 1126 && err.source === 'local'
  );

  assert.throws(
    () =>
      validateOrderInput(
        { pairSymbol: 'BTCUSDT', orderType: 'buy', orderMethod: 'limit', quantity: '0.001', price: '110000' },
        BTCUSDT_INFO
      ),
    (err) => err.code === 1226 && err.source === 'local'
  );

  assert.throws(
    () =>
      validateOrderInput(
        { pairSymbol: 'BTCUSDT', orderType: 'sell', orderMethod: 'limit', quantity: '0.001', price: '65000' },
        BTCUSDT_INFO
      ),
    (err) => err.code === 1227 && err.source === 'local'
  );

  assert.throws(
    () =>
      validateOrderInput(
        { pairSymbol: 'BTCUSDT', orderType: 'buy', orderMethod: 'limit', quantity: '0.01', price: '8000' },
        BTCUSDT_INFO
      ),
    (err) => err.code === 8004 && err.source === 'local'
  );

  assert.throws(
    () =>
      validateOrderInput(
        { pairSymbol: 'BTCUSDT', orderType: 'sell', orderMethod: 'limit', quantity: '0.01', price: '900000' },
        BTCUSDT_INFO
      ),
    (err) => err.code === 8003 && err.source === 'local'
  );
});

test('estimateMarketOrderFill walks orderbook levels accurately for buy, sell, partial fill, and empty book', () => {
  const orderbook = {
    asks: [
      ['100', '1'], // 100 quote
      ['110', '2'] // 220 quote
    ],
    bids: [
      ['99', '1'],
      ['90', '2']
    ]
  };

  // Market buy spending 210 quote: 1 @ 100 + 1 @ 110 = 2 base, avg 105, slippage 5%
  const buyEst = estimateMarketOrderFill({
    orderType: 'buy',
    quantity: '210',
    orderbook,
    numeratorScale: 8,
    denominatorScale: 0
  });
  assert.equal(buyEst.fullyFilled, true);
  assert.equal(buyEst.levelsConsumed, 2);
  assert.equal(buyEst.estimatedBaseAmount, '2');
  assert.equal(buyEst.averageFillPrice, '105');
  assert.equal(buyEst.slippagePercent, '5');

  // Market sell of 2 base: 1 @ 99 + 1 @ 90 = 189 quote, avg 94.5
  const sellEst = estimateMarketOrderFill({
    orderType: 'sell',
    quantity: '2',
    orderbook,
    numeratorScale: 8,
    denominatorScale: 0
  });
  assert.equal(sellEst.fullyFilled, true);
  assert.equal(sellEst.estimatedQuoteAmount, '189');
  assert.equal(sellEst.averageFillPrice, '94.5');

  // Partial fill warning
  const partial = estimateMarketOrderFill({ orderType: 'sell', quantity: '10', orderbook });
  assert.equal(partial.fullyFilled, false);
  assert.equal(partial.unfilledAmount, '7');
  assert.ok(partial.warning);

  // Empty book
  const empty = estimateMarketOrderFill({ orderType: 'buy', quantity: '100', orderbook: { asks: [], bids: [] } });
  assert.equal(empty.fullyFilled, false);
  assert.equal(empty.levelsConsumed, 0);
});

test('validateWithdrawalInput checks documented field constraints', () => {
  assert.equal(
    validateWithdrawalInput({
      asset: 'TRC20USDT',
      amount: '25.5',
      address: 'TXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
      uniqueTransactionId: 'b1a2c3d4-e5f6-4789-8abc-def123456789'
    }),
    true
  );

  assert.throws(
    () => validateWithdrawalInput({ asset: 'BTC', amount: '0.1', address: 'short' }),
    (err) => err.fieldErrors?.[0]?.message === 'MIN_LENGTH_10' && err.source === 'local'
  );
});

test('Decimal math and validateOrderInput handle scientific notation (SHIBUSDT / PEPEUSDT / BONKUSDT)', () => {
  assert.equal(compareDecimals('0.0000004', 3.22e-7), 1);
  assert.equal(compareDecimals('0.000000322', 3.22e-7), 0);
  assert.equal(multiplyDecimals(1e-8, '1000000'), '0.01');
  assert.equal(multiplyDecimals(1.5e7, '0.000001'), '15');

  const shibInfo = {
    id: 500,
    name: 'SHIBUSDT',
    status: 'TRADING',
    numerator: 'SHIB',
    denominator: 'USDT',
    numeratorScale: 0,
    denominatorScale: 8,
    filters: [
      {
        filterType: 'PRICE_FILTER',
        minPrice: '0.000005',
        maxPrice: '0.00005',
        tickSize: '0.00000001',
        minExchangeValue: '10'
      }
    ],
    orderMethods: ['MARKET', 'LIMIT'],
    minimumLimitOrderPrice: 3.22e-7,
    maximumLimitOrderPrice: 0.0001
  };

  const validShib = validateOrderInput(
    { pairSymbol: 'SHIBUSDT', orderType: 'buy', orderMethod: 'limit', quantity: '1000000', price: '0.00002' },
    shibInfo
  );
  assert.equal(validShib.valid, true);
  assert.equal(validShib.estimatedTotal, '20');

  assert.throws(
    () =>
      validateOrderInput(
        { pairSymbol: 'SHIBUSDT', orderType: 'buy', orderMethod: 'limit', quantity: '100000000', price: '0.0000002' },
        shibInfo
      ),
    (err) => err.code === 8004 && err.source === 'local'
  );
});

test('encodeSafePathSegment and assertSafeSymbol block path traversal, percent encoding, and control chars', () => {
  assert.equal(encodeSafePathSegment(12345, 'orderId'), '12345');
  assert.equal(encodeSafePathSegment('b1a2c3d4-e5f6-4789-8abc-def123456789', 'id'), 'b1a2c3d4-e5f6-4789-8abc-def123456789');
  assert.equal(assertSafeSymbol('BTC_USDT', 'pairSymbol'), 'BTC_USDT');

  for (const payload of [
    '../v1/order',
    'BTC/../../v1/order',
    'BTC\\..\\v1\\order',
    'BTC%2f..%2fv1',
    'BTC?admin=true',
    'BTC#frag',
    'BTC&extra=1',
    'BTC=1',
    '.',
    '..',
    'BTC USDT',
    'BTC\r\nX:1',
    'BTC\x00USDT'
  ]) {
    assert.throws(() => encodeSafePathSegment(payload, 'id'), (err) => err.status === 400 && err.source === 'local');
    assert.throws(() => assertSafeSymbol(payload, 'pairSymbol'), (err) => err.status === 400 && err.source === 'local');
  }
});

test('toPlainDecimalString and parseDecimalToBigInt bound exponents to prevent scientific-notation OOM DoS', () => {
  for (const dosValue of ['1e999999999', '1e-999999999', '9e100', '1e-100', `${'9'.repeat(80)}`]) {
    assert.throws(
      () => toPlainDecimalString(dosValue),
      (err) => err.status === 400 && err.source === 'local'
    );
  }
  assert.throws(() => parseDecimalToBigInt('1.5', -1), (err) => err.status === 400 && err.source === 'local');
  assert.throws(() => parseDecimalToBigInt('1.5', 500), (err) => err.status === 400 && err.source === 'local');
});

test('validateOrderInput and validateWithdrawalInput reject control chars, traversal, and prototype pollution while allowing TON Base64 addresses', () => {
  assert.throws(
    () =>
      validateOrderInput({
        pairSymbol: 'BTC/../USDT',
        orderType: 'buy',
        orderMethod: 'market',
        quantity: '10'
      }),
    (err) => err.status === 400 && err.source === 'local'
  );

  assert.throws(
    () =>
      validateOrderInput({
        pairSymbol: 'BTCUSDT',
        orderType: 'buy',
        orderMethod: 'market',
        quantity: '10',
        newOrderClientId: 'cid\r\ninjected'
      }),
    (err) => err.status === 400 && err.source === 'local' && err.code === 1000
  );

  const pollutedOrder = JSON.parse('{"pairSymbol":"BTCUSDT","orderType":"buy","orderMethod":"market","quantity":"10","__proto__":{"admin":true}}');
  assert.throws(() => validateOrderInput(pollutedOrder), (err) => err.status === 400 && err.code === 1000);

  // TON Base64 address with / and = is valid in JSON body when free of whitespace/control chars
  assert.equal(
    validateWithdrawalInput({
      asset: 'TON',
      amount: '5',
      address: 'EQDtFpEwcFAEcRe5mLVh2N6C0x-_hJEM7W61_JLnSF74p4q2'
    }),
    true
  );

  assert.throws(
    () =>
      validateWithdrawalInput({
        asset: 'TRC20/../BTC',
        amount: '5',
        address: 'TXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX'
      }),
    (err) => err.status === 400 && err.source === 'local'
  );

  assert.throws(
    () =>
      validateWithdrawalInput({
        asset: 'TRC20USDT',
        amount: '5',
        address: 'TXXXXXXXXXX\r\nYYYYYYYYYYYYYYYYYYYYY'
      }),
    (err) => err.status === 400 && err.source === 'local'
  );
});

test('validateToolArguments enforces strict JSON Schema types, bounds, additionalProperties, and prototype-pollution guards', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['pairSymbol'],
    properties: {
      pairSymbol: { type: 'string', minLength: 3, maxLength: 20 },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
      side: { type: 'string', enum: ['buy', 'sell'] },
      dryRun: { type: 'boolean' },
      tags: {
        type: 'array',
        minItems: 1,
        maxItems: 2,
        items: { type: 'string', maxLength: 10 }
      }
    }
  };

  // Valid plain object & null-prototype object
  assert.deepEqual(validateToolArguments(schema, { pairSymbol: 'BTCUSDT', limit: 10, side: 'buy', dryRun: true }, 'test_tool'), {
    pairSymbol: 'BTCUSDT',
    limit: 10,
    side: 'buy',
    dryRun: true
  });
  const nullProto = Object.assign(Object.create(null), { pairSymbol: 'BTCUSDT' });
  assert.equal(validateToolArguments(schema, nullProto, 'test_tool').pairSymbol, 'BTCUSDT');

  // Invalid root values and forbidden keys
  for (const badRoot of [
    null,
    [],
    'BTCUSDT',
    123,
    true,
    JSON.parse('{"pairSymbol":"BTCUSDT","__proto__":{"x":1}}'),
    { pairSymbol: 'BTCUSDT', constructor: {} },
    { pairSymbol: 'BTCUSDT', prototype: {} },
    { pairSymbol: 'BTCUSDT', unexpected: 'field' },
    {}, // missing required
    { pairSymbol: 12345 }, // number instead of string
    { pairSymbol: 'BT' }, // minLength
    { pairSymbol: 'BTC\x00USDT' }, // NUL byte
    { pairSymbol: 'BTCUSDT', limit: 1.5 }, // non-integer
    { pairSymbol: 'BTCUSDT', limit: 0 }, // minimum
    { pairSymbol: 'BTCUSDT', limit: 51 }, // maximum
    { pairSymbol: 'BTCUSDT', side: 'hold' }, // enum
    { pairSymbol: 'BTCUSDT', dryRun: 'true' }, // boolean mismatch
    { pairSymbol: 'BTCUSDT', tags: [] }, // minItems
    { pairSymbol: 'BTCUSDT', tags: ['a', 'b', 'c'] }, // maxItems
    { pairSymbol: 'BTCUSDT', tags: [123] } // nested item type
  ]) {
    assert.throws(
      () => validateToolArguments(schema, badRoot, 'test_tool'),
      (err) => err.status === 400 && err.source === 'local' && err.code === 1000
    );
  }
});

test('validateOrderInput supports stop orders (stoplimit/stopmarket) on Kripto while keeping Global 1134 rejection', () => {
  const kriptoPairInfo = {
    id: 1,
    name: 'BTCTRY',
    status: 'TRADING',
    numerator: 'BTC',
    denominator: 'TRY',
    numeratorScale: 8,
    denominatorScale: 0,
    filters: [{ filterType: 'PRICE_FILTER', minPrice: '1000000', maxPrice: '5000000', minExchangeValue: '100' }],
    orderMethods: ['MARKET', 'LIMIT', 'STOPLIMIT', 'STOPMARKET'],
    minimumLimitOrderPrice: 100000,
    maximumLimitOrderPrice: 10000000
  };

  // Global still rejects stoplimit & stopmarket with 1134
  assert.throws(
    () =>
      validateOrderInput(
        { pairSymbol: 'BTCTRY', orderType: 'sell', orderMethod: 'stopmarket', quantity: '0.01', stopPrice: '3000000' },
        kriptoPairInfo,
        { platform: 'global' }
      ),
    (err) => err.code === 1134 && err.source === 'local'
  );

  // Kripto accepts stoplimit with valid price & stopPrice
  const sl = validateOrderInput(
    { pairSymbol: 'BTCTRY', orderType: 'buy', orderMethod: 'stoplimit', quantity: '0.0100', price: '3100000', stopPrice: '3050000' },
    kriptoPairInfo,
    { platform: 'kripto' }
  );
  assert.equal(sl.valid, true);
  assert.equal(sl.platform, 'kripto');
  assert.equal(sl.normalizedQuantity, '0.01');
  assert.equal(sl.normalizedPrice, '3100000');
  assert.equal(sl.normalizedStopPrice, '3050000');
  assert.equal(sl.estimatedTotal, '31000');

  // Kripto stopmarket BUY uses denominatorScale (quote TRY)
  const smBuy = validateOrderInput(
    { pairSymbol: 'BTCTRY', orderType: 'buy', orderMethod: 'stopmarket', quantity: '1000', stopPrice: '3050000' },
    kriptoPairInfo,
    { platform: 'kripto' }
  );
  assert.equal(smBuy.estimatedTotal, '1000');
  assert.equal(smBuy.appliedRules.quantityAsset, 'TRY');

  // Kripto stopPrice scale violation -> 1128
  assert.throws(
    () =>
      validateOrderInput(
        { pairSymbol: 'BTCTRY', orderType: 'sell', orderMethod: 'stopmarket', quantity: '0.01', stopPrice: '3050000.5' },
        kriptoPairInfo,
        { platform: 'kripto' }
      ),
    (err) => err.code === 1128 && err.source === 'local'
  );
});

test('validateDepositDeclarationInput enforces exclusive exchangeId/exchangeOtherName and sender names', () => {
  const validSelfEx = validateDepositDeclarationInput({
    cryptoDepositDeclarationId: 42,
    addressType: 'Exchange',
    isSelfSender: true,
    exchangeId: 5
  });
  assert.equal(validSelfEx.cryptoDepositDeclarationId, 42);
  assert.equal(validSelfEx.exchangeId, 5);

  const validThirdPartyWallet = validateDepositDeclarationInput({
    cryptoDepositDeclarationId: 43,
    addressType: 'IndividualWallet',
    isSelfSender: false,
    firstName: 'Ada',
    lastName: 'Lovelace'
  });
  assert.equal(validThirdPartyWallet.firstName, 'Ada');

  // Both exchangeId and exchangeOtherName -> reject
  assert.throws(
    () =>
      validateDepositDeclarationInput({
        cryptoDepositDeclarationId: 44,
        addressType: 'Exchange',
        isSelfSender: true,
        exchangeId: 5,
        exchangeOtherName: 'Other'
      }),
    (err) => err.status === 400 && err.source === 'local'
  );

  // Neither exchangeId nor exchangeOtherName -> reject
  assert.throws(
    () =>
      validateDepositDeclarationInput({
        cryptoDepositDeclarationId: 45,
        addressType: 'Exchange',
        isSelfSender: true
      }),
    (err) => err.status === 400 && err.source === 'local'
  );

  // isSelfSender=false without firstName/lastName -> reject
  assert.throws(
    () =>
      validateDepositDeclarationInput({
        cryptoDepositDeclarationId: 46,
        addressType: 'IndividualWallet',
        isSelfSender: false
      }),
    (err) => err.status === 400 && err.source === 'local'
  );
});
