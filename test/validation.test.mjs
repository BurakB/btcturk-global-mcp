import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareDecimals,
  estimateMarketOrderFill,
  multiplyDecimals,
  normalizeDecimalString,
  validateOrderInput,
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
