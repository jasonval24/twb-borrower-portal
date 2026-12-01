'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const square = require('../services/square');

test('toCents rounds note amounts to cents and rejects a zero or oversized draft', () => {
  assert.equal(square.toCents(612.28), 61228);
  assert.equal(square.toCents(2399.12), 239912);
  assert.equal(square.toCents('562.28'), 56228);
  assert.throws(() => square.toCents(0), /greater than zero/);
  assert.throws(() => square.toCents(50000.01), /50,000/);
});

test('webhook signature matches Square HMAC of url plus body', () => {
  const key = 'test-signature-key';
  const url = 'https://servicing.txwbllc.com/webhooks/square';
  const body = '{"type":"payment.updated"}';
  const signature = crypto.createHmac('sha256', key).update(url + body).digest('base64');
  assert.equal(
    square.verifyWebhookSignature({
      rawBody: body,
      signature,
      signatureKey: key,
      notificationUrl: url,
    }),
    true
  );
  assert.equal(
    square.verifyWebhookSignature({
      rawBody: body,
      signature: signature.slice(0, -1) + 'A',
      signatureKey: key,
      notificationUrl: url,
    }),
    false
  );
  assert.equal(
    square.verifyWebhookSignature({
      rawBody: body,
      signature,
      signatureKey: '',
      notificationUrl: url,
    }),
    false
  );
});

test('a bank draft updates the note only after Square says completed for the same amount', () => {
  const intent = { status: 'PENDING', amountCents: 61228 };
  const payment = {
    id: 'pay_1',
    status: 'PENDING',
    amount_money: { amount: 61228, currency: 'USD' },
  };
  assert.deepEqual(square.decideSettlement(intent, payment), { action: 'pending' });
  assert.deepEqual(square.decideSettlement(intent, { ...payment, status: 'COMPLETED' }), { action: 'apply' });
  assert.deepEqual(square.decideSettlement(intent, { ...payment, status: 'FAILED' }), { action: 'fail' });
  assert.deepEqual(
    square.decideSettlement(intent, {
      ...payment,
      status: 'COMPLETED',
      amount_money: { amount: 100, currency: 'USD' },
    }),
    { action: 'hold', reason: 'amount' }
  );
  assert.deepEqual(square.decideSettlement({ ...intent, status: 'COMPLETED' }, payment), { action: 'noop' });
});
