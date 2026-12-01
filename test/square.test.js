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

test('the pay button stays off until the webhook can be checked', () => {
  const keys = [
    'SQUARE_APPLICATION_ID',
    'SQUARE_LOCATION_ID',
    'SQUARE_ACCESS_TOKEN',
    'SQUARE_WEBHOOK_SIGNATURE_KEY',
    'SQUARE_WEBHOOK_NOTIFICATION_URL',
  ];
  const previous = {};
  keys.forEach((key) => {
    previous[key] = process.env[key];
  });
  process.env.SQUARE_APPLICATION_ID = 'app';
  process.env.SQUARE_LOCATION_ID = 'loc';
  process.env.SQUARE_ACCESS_TOKEN = 'token';
  delete process.env.SQUARE_WEBHOOK_SIGNATURE_KEY;
  delete process.env.SQUARE_WEBHOOK_NOTIFICATION_URL;
  assert.equal(square.isConfigured(), false);
  process.env.SQUARE_WEBHOOK_SIGNATURE_KEY = 'sig';
  process.env.SQUARE_WEBHOOK_NOTIFICATION_URL = 'https://servicing.txwbllc.com/webhooks/square';
  assert.equal(square.isConfigured(), true);
  keys.forEach((key) => {
    if (previous[key] == null) delete process.env[key];
    else process.env[key] = previous[key];
  });
});

test('a Square payment note can rebuild the draft after the local file is gone', () => {
  const intent = {
    id: '11111111-1111-1111-1111-111111111111',
    noteId: 'NOTE-MURILLO-405-HABANERO',
    amountCents: 239912,
    snapshot: {
      nextPaymentNumber: 113,
      catchUp: 4,
      principal: 800,
      interest: 1449.12,
      lateFees: 150,
      amount: 2399.12,
      lastBalance: 44000,
      dueDate: '2026-09',
    },
  };
  const note = square.encodeAchNote(intent);
  const decoded = square.decodeAchNote({ id: 'pay_1', note });
  assert.equal(decoded.noteId, intent.noteId);
  assert.equal(decoded.amountCents, 239912);
  assert.equal(decoded.snapshot.catchUp, 4);
  assert.equal(decoded.snapshot.lastBalance, 44000);
});

test('a recorded payment with an unmoved note still needs the balance update', () => {
  assert.equal(square.planSettlementWrite({ paymentExists: true, noteAtSnapshot: true }), 'finish-note');
  assert.equal(square.planSettlementWrite({ paymentExists: true, noteAtSnapshot: false }), 'already-applied');
  assert.equal(square.planSettlementWrite({ paymentExists: false, noteAtSnapshot: true }), 'write-both');
  assert.equal(square.planSettlementWrite({ paymentExists: false, noteAtSnapshot: false }), 'schedule-moved');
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
