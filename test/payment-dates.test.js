'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_FILES = ['note.json', 'payments.json', 'amortization.json', 'ach-intents.json'];
const SUBMITTED_AT = '2026-12-03T02:24:45Z';
const SUBMITTED_DATE = '2026-12-02';
const CLEARED_DATE = '2026-12-07';

function copySeed(dir) {
  for (const file of DATA_FILES) {
    fs.copyFileSync(path.join(__dirname, '..', 'data', file), path.join(dir, file));
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twb-dates-'));
copySeed(dataDir);
process.env.TWB_DATA_DIR = dataDir;
process.env.DEMO_BORROWER_PASSWORD = process.env.DEMO_BORROWER_PASSWORD || 'demo1234';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';

const store = require('../services/store');
const square = require('../services/square');
const { createApp } = require('../server');

function writeJson(file, data) {
  fs.writeFileSync(path.join(dataDir, file), JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.join(dataDir, file), 'utf8'));
}

function resetLedger() {
  copySeed(dataDir);
}

function monthlyIntent(overrides = {}) {
  const note = store.getNote();
  const due = store.computeAmountDue(note, new Date(2026, 11, 2, 20, 24, 45));
  const selection = store.selectPayment(due, 'monthly');
  const intent = {
    id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    noteId: note.noteId,
    idempotencyKey: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    accountHolderName: 'Daniella Murillo',
    status: 'PENDING',
    squarePaymentId: 'pay_dec2_evening',
    squareStatus: 'PENDING',
    amount: selection.amount,
    amountCents: square.toCents(selection.amount),
    snapshot: store.buildDueSnapshot(note, due, selection),
    confirmationId: null,
    failureMessage: null,
    createdAt: SUBMITTED_AT,
    updatedAt: SUBMITTED_AT,
    ...overrides,
  };
  writeJson('ach-intents.json', { intents: [intent] });
  return intent;
}

function squarePayment(intent, status) {
  return {
    id: intent.squarePaymentId,
    status,
    created_at: SUBMITTED_AT,
    reference_id: intent.id,
    amount_money: { amount: intent.amountCents, currency: 'USD' },
    note: square.encodeAchNote(intent),
  };
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function signIn(port) {
  const response = await fetch(`http://127.0.0.1:${port}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ phone: '9563633095', password: process.env.DEMO_BORROWER_PASSWORD }),
    redirect: 'manual',
  });
  const cookie = response.headers.get('set-cookie');
  assert.ok(cookie, 'expected a session cookie');
  return cookie.split(';')[0];
}

test('8:24 PM Central on December 2 is still December 2 in Chicago', () => {
  assert.equal(store.chicagoDate(SUBMITTED_AT), SUBMITTED_DATE);
  assert.equal(store.chicagoDate('2026-12-03T02:24:45.000Z'), SUBMITTED_DATE);
  assert.equal(store.chicagoDate(new Date(SUBMITTED_AT)), SUBMITTED_DATE);
  assert.notEqual(SUBMITTED_AT.slice(0, 10), SUBMITTED_DATE);
});

test('a settled ACH payment is dated the day the borrower submitted it', () => {
  resetLedger();
  const intent = monthlyIntent();
  const settled = store.settleAchFromSquare(squarePayment(intent, 'COMPLETED'));
  assert.equal(settled.status, 'applied');

  const payment = store.getPayments().find((row) => row.confirmationId === intent.squarePaymentId);
  assert.ok(payment);
  assert.equal(payment.date, SUBMITTED_DATE);
  assert.equal(payment.submittedAt, SUBMITTED_AT);
  assert.ok(payment.clearedAt);
  assert.ok(payment.postedAt);
  assert.equal(store.chicagoDate(payment.submittedAt), SUBMITTED_DATE);
  assert.notEqual(payment.date, CLEARED_DATE);
});

test('a restored Square draft keeps the processor created_at instead of the restore time', () => {
  resetLedger();
  writeJson('ach-intents.json', { intents: [] });
  const note = store.getNote();
  const due = store.computeAmountDue(note, new Date(2026, 11, 2, 20, 24, 45));
  const selection = store.selectPayment(due, 'monthly');
  const ghost = {
    id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    noteId: note.noteId,
    amountCents: square.toCents(selection.amount),
    snapshot: store.buildDueSnapshot(note, due, selection),
  };
  const payment = {
    id: 'pay_restored',
    status: 'PENDING',
    created_at: SUBMITTED_AT,
    reference_id: ghost.id,
    amount_money: { amount: ghost.amountCents, currency: 'USD' },
    note: square.encodeAchNote(ghost),
  };

  const restored = store.restoreAchIntent(payment);
  assert.equal(restored.createdAt, SUBMITTED_AT);
  assert.equal(store.chicagoDate(restored.createdAt), SUBMITTED_DATE);

  const pending = store.settleAchFromSquare(payment);
  assert.equal(pending.status, 'pending');
  const open = store.getOpenAchIntent(note.noteId);
  assert.equal(open.createdAt, SUBMITTED_AT);

  const applied = store.settleAchFromSquare({ ...payment, status: 'COMPLETED' });
  assert.equal(applied.status, 'applied');
  const recorded = store.getPaymentByConfirmation('pay_restored');
  assert.equal(recorded.date, SUBMITTED_DATE);
  assert.equal(recorded.submittedAt, SUBMITTED_AT);
});

test('already posted ACH history is rewritten from the submission timestamp', () => {
  resetLedger();
  const intent = monthlyIntent({ status: 'COMPLETED', confirmationId: 'pay_dec2_evening' });
  const payments = readJson('payments.json');
  payments.payments.push({
    paymentNumber: 114,
    date: CLEARED_DATE,
    amount: intent.amount,
    principal: intent.snapshot.principal,
    interest: intent.snapshot.interest,
    confirmationId: intent.squarePaymentId,
    squarePaymentId: intent.squarePaymentId,
    achIntentId: intent.id,
    method: 'ACH bank transfer',
    postedAt: '2026-12-07T18:00:00.000Z',
  });
  writeJson('payments.json', payments);

  assert.equal(store.correctAchPaymentDates(), true);
  const corrected = store.getPaymentByConfirmation(intent.squarePaymentId);
  assert.equal(corrected.date, SUBMITTED_DATE);
  assert.equal(corrected.submittedAt, SUBMITTED_AT);
  assert.equal(corrected.clearedAt, '2026-12-07T18:00:00.000Z');
  assert.equal(corrected.postedAt, '2026-12-07T18:00:00.000Z');
  assert.equal(store.correctAchPaymentDates(), false);
});

test('a restored draft timestamp after settlement does not rewrite payment history', () => {
  resetLedger();
  const intent = monthlyIntent({
    status: 'COMPLETED',
    confirmationId: 'pay_dec2_evening',
    createdAt: '2026-12-07T18:05:00.000Z',
    createdAtUntrusted: true,
  });
  const payments = readJson('payments.json');
  payments.payments.push({
    paymentNumber: 114,
    date: CLEARED_DATE,
    amount: intent.amount,
    principal: intent.snapshot.principal,
    interest: intent.snapshot.interest,
    confirmationId: intent.squarePaymentId,
    squarePaymentId: intent.squarePaymentId,
    achIntentId: intent.id,
    method: 'ACH bank transfer',
    postedAt: '2026-12-07T18:00:00.000Z',
  });
  writeJson('payments.json', payments);

  store.correctAchPaymentDates();
  const kept = store.getPaymentByConfirmation(intent.squarePaymentId);
  assert.equal(kept.date, CLEARED_DATE);
  assert.equal(kept.submittedAt, undefined);
});

test('pending ACH notices and payment history show the submission date', async () => {
  resetLedger();
  monthlyIntent();
  const app = createApp();
  const server = await listen(app);
  const port = server.address().port;
  try {
    const cookie = await signIn(port);
    const pay = await fetch(`http://127.0.0.1:${port}/pay`, { headers: { cookie } });
    const payHtml = await pay.text();
    assert.equal(pay.status, 200);
    assert.match(payHtml, /submitted on 12\/02\/2026/);
    assert.match(payHtml, /is processing/);
    assert.equal(payHtml.includes('submitted on 12/03/2026'), false);

    const dashboard = await fetch(`http://127.0.0.1:${port}/dashboard`, { headers: { cookie } });
    const dashHtml = await dashboard.text();
    assert.equal(dashboard.status, 200);
    assert.match(dashHtml, /submitted on 12\/02\/2026/);
  } finally {
    await close(server);
  }
});

test('settled payment history, receipt, and statement use the submission date', async () => {
  resetLedger();
  const intent = monthlyIntent();
  store.settleAchFromSquare(squarePayment(intent, 'COMPLETED'));

  const app = createApp();
  const server = await listen(app);
  const port = server.address().port;
  try {
    const cookie = await signIn(port);
    const payHtml = await (await fetch(`http://127.0.0.1:${port}/pay`, { headers: { cookie } })).text();
    assert.match(payHtml, /12\/02\/2026/);
    assert.equal(payHtml.includes('12/07/2026'), false);

    const dashHtml = await (await fetch(`http://127.0.0.1:${port}/dashboard`, { headers: { cookie } })).text();
    assert.match(dashHtml, /12\/02\/2026/);

    const receipt = await fetch(`http://127.0.0.1:${port}/receipt/${intent.squarePaymentId}`, {
      headers: { cookie },
    });
    const receiptHtml = await receipt.text();
    assert.equal(receipt.status, 200);
    assert.match(receiptHtml, /12\/02\/2026/);

    const statement = await fetch(`http://127.0.0.1:${port}/statement`, { headers: { cookie } });
    const statementHtml = await statement.text();
    assert.equal(statement.status, 200);
    assert.match(statementHtml, /12\/02\/2026/);
  } finally {
    await close(server);
  }
});
