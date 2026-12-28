'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_FILES = ['note.json', 'payments.json', 'amortization.json', 'ach-intents.json'];
const SUBMITTED_AT = '2026-12-03T02:24:45Z';

function copySeed(dir) {
  for (const file of DATA_FILES) {
    fs.copyFileSync(path.join(__dirname, '..', 'data', file), path.join(dir, file));
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twb-ghl-'));
copySeed(dataDir);
process.env.TWB_DATA_DIR = dataDir;

const store = require('../services/store');
const square = require('../services/square');
const ghlSms = require('../services/ghl-sms');

const ENV_KEYS = ['GHL_API_TOKEN', 'GHL_TWB_PIT_TOKEN', 'GHL_FROM_NUMBER', 'GHL_BORROWER_CONTACT_ID'];
const previousEnv = {};
for (const key of ENV_KEYS) previousEnv[key] = process.env[key];

function restoreEnv() {
  for (const key of ENV_KEYS) {
    if (previousEnv[key] == null) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
}

function configureGhl() {
  process.env.GHL_API_TOKEN = 'test-ghl-token';
  delete process.env.GHL_TWB_PIT_TOKEN;
  delete process.env.GHL_FROM_NUMBER;
  delete process.env.GHL_BORROWER_CONTACT_ID;
}

function clearGhl() {
  for (const key of ENV_KEYS) delete process.env[key];
}

function writeJson(file, data) {
  fs.writeFileSync(path.join(dataDir, file), JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function resetLedger() {
  copySeed(dataDir);
}

function monthlyIntent(overrides = {}) {
  const note = store.getNote();
  const due = store.computeAmountDue(note, new Date(2026, 11, 2, 20, 24, 45));
  const selection = store.selectPayment(due, 'monthly');
  const intent = {
    id: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
    noteId: note.noteId,
    status: 'PENDING',
    squarePaymentId: 'pay_sms_1',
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

test.after(() => {
  restoreEnv();
  ghlSms.setTransport(null);
});

test('submitted, cleared, and failed texts use the owner templates, MM/DD/YYYY, and text-only contact', () => {
  const intent = {
    amount: 612.28,
    createdAt: SUBMITTED_AT,
    squarePaymentId: 'pay_dec2_evening',
  };
  const submitted = ghlSms.formatSms('submitted', intent);
  const cleared = ghlSms.formatSms('cleared', intent);
  const failed = ghlSms.formatSms('failed', intent);

  assert.equal(
    submitted,
    'Texas Wealth Builders LLC: Recibimos su pago por transferencia bancaria ACH de $612.28 el 12/02/2026 a las 8:24 PM CT (Confirmación: pay_dec2_evening). El pago está en proceso y normalmente tarda de 2 a 3 días hábiles en acreditarse; su saldo se actualizará al completarse con la fecha en que lo envió. Consulte su cuenta en servicing.txwbllc.com o envíe un mensaje de texto al (956) 300-1976 para preguntas o avisos de error.'
  );
  assert.equal(
    cleared,
    'Texas Wealth Builders LLC: Su pago ACH de $612.28 enviado el 12/02/2026 ya se acreditó y quedó aplicado a su cuenta (Confirmación: pay_dec2_evening). Puede ver su saldo e historial actualizados en servicing.txwbllc.com o enviar un mensaje de texto al (956) 300-1976 si tiene preguntas.'
  );
  assert.equal(
    failed,
    'Texas Wealth Builders LLC: Su transferencia bancaria ACH de $612.28 enviada el 12/02/2026 no pudo completarse por su banco y no se aplicó a su cuenta. Puede volver a intentarlo en servicing.txwbllc.com o enviar un mensaje de texto al (956) 300-1976.'
  );

  assert.equal(ghlSms.chicagoDate(SUBMITTED_AT), '12/02/2026');
  assert.equal(ghlSms.chicagoTime(SUBMITTED_AT), '8:24 PM');
  assert.equal(/^\d{2}\/\d{2}\/\d{4}$/.test(ghlSms.chicagoDate(SUBMITTED_AT)), true);
  assert.equal(ghlSms.chicagoDate(SUBMITTED_AT).startsWith('02/12/'), false);

  for (const message of [submitted, cleared, failed]) {
    assert.match(message, /12\/02\/2026/);
    assert.equal(/02\/12\/2026/.test(message), false);
    assert.equal(/\bllame\b|\bcomunicarse\b|\bllamar\b/i.test(message), false);
    assert.match(message, /mensaje de texto al \(956\) 300-1976/);
    assert.equal(/routing|account number|cuenta bancaria \d|amenaza|cobranza/i.test(message), false);
  }
});

test('GHL stays off when the token or contact id is missing', async () => {
  resetLedger();
  clearGhl();
  const calls = [];
  ghlSms.setTransport(async (...args) => {
    calls.push(args);
    return { ok: true, status: 200 };
  });
  const intent = monthlyIntent();
  const skipped = await ghlSms.notifyIntent(store, intent, 'submitted');
  assert.equal(skipped.sent, false);
  assert.equal(skipped.reason, 'unconfigured');
  assert.equal(calls.length, 0);

  process.env.GHL_TWB_PIT_TOKEN = 'fallback-token';
  const note = store.getNote();
  delete note.borrower.ghlContactId;
  fs.writeFileSync(path.join(dataDir, 'note.json'), JSON.stringify(note, null, 2) + '\n');
  const stillOff = await ghlSms.notifyIntent(store, intent, 'submitted');
  assert.equal(stillOff.reason, 'unconfigured');
  assert.equal(ghlSms.fromNumber(), '+19563001976');
});

test('a configured send uses the Lead Connector payload and does not repeat the same state', async () => {
  resetLedger();
  configureGhl();
  const calls = [];
  ghlSms.setTransport(async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 201 };
  });

  const intent = monthlyIntent();
  const first = await ghlSms.notifyIntent(store, intent, 'submitted');
  assert.equal(first.sent, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://services.leadconnectorhq.com/conversations/messages');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-ghl-token');
  assert.equal(calls[0].options.headers.Version, '2021-04-15');
  assert.equal(calls[0].options.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].options.headers.Accept, 'application/json');
  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual(Object.keys(body).sort(), ['contactId', 'fromNumber', 'message', 'type']);
  assert.equal(body.type, 'SMS');
  assert.equal(body.contactId, '0AtQaVfF2JqJuzjE6dXR');
  assert.equal(body.fromNumber, '+19563001976');
  assert.match(body.message, /transferencia bancaria ACH/);
  assert.equal(JSON.stringify(calls[0]).includes('test-ghl-token'), true);
  assert.equal(body.message.includes('test-ghl-token'), false);

  const saved = store.getAchIntents().find((item) => item.id === intent.id);
  assert.ok(saved.smsSubmittedSentAt);

  const second = await ghlSms.notifyIntent(store, saved, 'submitted');
  assert.equal(second.sent, false);
  assert.equal(second.reason, 'duplicate');
  assert.equal(calls.length, 1);
});

test('settle still records the payment when GHL times out or rejects', async () => {
  resetLedger();
  configureGhl();
  ghlSms.setTransport(async () => {
    const err = new Error('aborted');
    err.name = 'AbortError';
    throw err;
  });

  const intent = monthlyIntent();
  const pending = store.settleAchFromSquare(squarePayment(intent, 'PENDING'));
  assert.equal(pending.status, 'pending');
  await ghlSms.flush();
  const afterPending = store.getAchIntents().find((item) => item.id === intent.id);
  assert.equal(afterPending.status, 'PENDING');
  assert.equal(Boolean(afterPending.smsSubmittedSentAt), false);

  ghlSms.setTransport(async () => ({ ok: false, status: 500 }));
  const applied = store.settleAchFromSquare(squarePayment(intent, 'COMPLETED'));
  assert.equal(applied.status, 'applied');
  await ghlSms.flush();
  const payment = store.getPaymentByConfirmation(intent.squarePaymentId);
  assert.ok(payment);
  assert.equal(payment.date, '2026-12-02');
  const afterClear = store.getAchIntents().find((item) => item.id === intent.id);
  assert.equal(afterClear.status, 'COMPLETED');
  assert.equal(Boolean(afterClear.smsClearedSentAt), false);
});

test('webhook-style settle sends submitted then cleared once each', async () => {
  resetLedger();
  configureGhl();
  const messages = [];
  ghlSms.setTransport(async (_url, options) => {
    messages.push(JSON.parse(options.body).message);
    return { ok: true, status: 200 };
  });

  const intent = monthlyIntent();
  const pending = store.settleAchFromSquare(squarePayment(intent, 'PENDING'));
  await ghlSms.flush();
  const applied = store.settleAchFromSquare(squarePayment(intent, 'COMPLETED'));
  await ghlSms.flush();
  store.settleAchFromSquare(squarePayment(intent, 'COMPLETED'));
  await ghlSms.flush();
  await ghlSms.notifySettleOutcome(store, squarePayment(intent, 'COMPLETED'), applied);

  assert.equal(messages.length, 2);
  assert.match(messages[0], /Recibimos su pago por transferencia bancaria ACH/);
  assert.match(messages[0], /12\/02\/2026/);
  assert.match(messages[0], /8:24 PM CT/);
  assert.match(messages[1], /ya se acreditó y quedó aplicado/);
  assert.match(messages[1], /12\/02\/2026/);
  const saved = store.getAchIntents().find((item) => item.id === intent.id);
  assert.ok(saved.smsSubmittedSentAt);
  assert.ok(saved.smsClearedSentAt);
});

test('a later completed webhook retries a cleared SMS that did not send', async () => {
  resetLedger();
  configureGhl();
  const messages = [];
  ghlSms.setTransport(async () => ({ ok: false, status: 500 }));

  const intent = monthlyIntent();
  store.settleAchFromSquare(squarePayment(intent, 'PENDING'));
  await ghlSms.flush();
  store.settleAchFromSquare(squarePayment(intent, 'COMPLETED'));
  await ghlSms.flush();
  assert.equal(Boolean(store.getAchIntents().find((item) => item.id === intent.id).smsClearedSentAt), false);

  ghlSms.setTransport(async (_url, options) => {
    messages.push(JSON.parse(options.body).message);
    return { ok: true, status: 200 };
  });
  const retry = store.settleAchFromSquare(squarePayment(intent, 'COMPLETED'));
  assert.equal(retry.status, 'noop');
  await ghlSms.flush();
  assert.equal(messages.length, 2);
  assert.match(messages[0], /Recibimos su pago por transferencia bancaria ACH/);
  assert.match(messages[1], /ya se acreditó y quedó aplicado/);
  const saved = store.getAchIntents().find((item) => item.id === intent.id);
  assert.ok(saved.smsSubmittedSentAt);
  assert.ok(saved.smsClearedSentAt);

  store.settleAchFromSquare(squarePayment(intent, 'COMPLETED'));
  await ghlSms.flush();
  assert.equal(messages.length, 2);
});

test('a failed bank draft sends one neutral not-completed notice', async () => {
  resetLedger();
  configureGhl();
  const messages = [];
  ghlSms.setTransport(async (_url, options) => {
    messages.push(JSON.parse(options.body).message);
    return { ok: true, status: 200 };
  });
  const intent = monthlyIntent();
  const failed = store.settleAchFromSquare(squarePayment(intent, 'FAILED'));
  assert.equal(failed.status, 'failed');
  await ghlSms.flush();
  store.settleAchFromSquare(squarePayment(intent, 'FAILED'));
  await ghlSms.flush();
  assert.equal(messages.length, 1);
  assert.match(messages[0], /no pudo completarse por su banco y no se aplicó/);
  assert.match(messages[0], /12\/02\/2026/);
  assert.equal(/\bllame\b|\bcomunicarse\b/i.test(messages[0]), false);
  assert.equal(store.getPayments().some((row) => row.confirmationId === intent.squarePaymentId), false);
});
