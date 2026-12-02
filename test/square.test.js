'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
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
  assert.deepEqual(decoded.snapshot.collectedLateFeeMonths, []);
});

test('a rebuilt Square draft still remembers late fees that were not on the covered installment', () => {
  const square = require('../services/square');
  const store = require('../services/store');
  const intent = {
    id: '22222222-2222-2222-2222-222222222222',
    noteId: 'NOTE-MURILLO-405-HABANERO',
    amountCents: 66228,
    snapshot: {
      nextPaymentNumber: 114,
      catchUp: 1,
      principal: 202.26,
      interest: 360.02,
      lateFees: 100,
      amount: 662.28,
      lastBalance: 44428.31,
      dueDate: '2026-10',
      collectedLateFeeMonths: ['2026-10', '2026-11'],
    },
  };
  const encoded = square.encodeAchNote(intent);
  assert.ok(encoded.length <= 500);
  const decoded = square.decodeAchNote({ id: 'pay_rebuilt', note: encoded });
  assert.deepEqual(decoded.snapshot.collectedLateFeeMonths, ['2026-10', '2026-11']);

  const borrower = {
    terms: { monthlyPayment: 562.28, firstPaymentDate: '2017-05-01' },
    state: { nextPaymentAmount: 562.28, nextPaymentNumber: 114, lastPaymentNumber: 113, ytdInterestPaid: 0, ytdYear: 2026 },
    billing: {
      onTimePayment: 562.28,
      regularPayment: 562.28,
      dueDay: 1,
      lateFeeAmount: 50,
      lateFeeGraceDays: 3,
      billingStartMonth: '2026-10',
      paidInstallments: 0,
    },
  };
  store.advanceNote(borrower, decoded.snapshot, '2026-12-04');
  const due = store.computeAmountDue(borrower, new Date(2026, 11, 4, 18));
  const november = due.paymentSplit.allocations.find((line) => line.month === '2026-11');
  assert.equal(november.lateFee, 0);
  assert.equal(due.lateFees, 0);

  const fromSplitOnly = {
    terms: borrower.terms,
    state: { ...borrower.state, nextPaymentNumber: 114, lastPaymentNumber: 113, currentPrincipalBalance: 44630.57 },
    billing: { ...borrower.billing, paidInstallments: 0, satisfiedLateFeeMonths: [] },
  };
  store.advanceNote(
    fromSplitOnly,
    {
      nextPaymentNumber: 114,
      catchUp: 1,
      principal: 202.26,
      interest: 360.02,
      lateFees: 100,
      amount: 662.28,
      lastBalance: 44428.31,
      paymentSplit: {
        allocations: [
          { month: '2026-10', lateFee: 50, total: 612.28 },
          { month: '2026-11', lateFee: 50, total: 50 },
        ],
      },
    },
    '2026-12-04'
  );
  assert.deepEqual(fromSplitOnly.billing.satisfiedLateFeeMonths, ['2026-10', '2026-11']);
});

test('a long late-fee list still fits in the Square note and does not block the draft', () => {
  const square = require('../services/square');
  const months = [];
  for (let i = 0; i < 120; i += 1) {
    const date = new Date(2017, 4 + i, 1);
    months.push(`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`);
  }
  const intent = {
    id: '33333333-3333-3333-3333-333333333333',
    noteId: 'NOTE-MURILLO-405-HABANERO',
    amountCents: 66228,
    snapshot: {
      nextPaymentNumber: 114,
      catchUp: 1,
      principal: 202.26,
      interest: 360.02,
      lateFees: 6000,
      amount: 662.28,
      lastBalance: 44428.31,
      dueDate: '2026-10',
      unpaidMonths: [months[0]],
      collectedLateFeeMonths: months,
    },
  };
  const encoded = square.encodeAchNote(intent);
  assert.ok(encoded.length <= 500);
  const decoded = square.decodeAchNote({ id: 'pay_long', note: encoded });
  assert.ok(decoded.snapshot.collectedLateFeeMonths.includes(months[1]));
  assert.equal(decoded.snapshot.collectedLateFeeMonths.includes(months[0]), false);
});

test('a recorded payment with an unmoved note still needs the balance update', () => {
  assert.equal(square.planSettlementWrite({ paymentExists: true, noteAtSnapshot: true }), 'finish-note');
  assert.equal(square.planSettlementWrite({ paymentExists: true, noteAtSnapshot: false }), 'already-applied');
  assert.equal(square.planSettlementWrite({ paymentExists: false, noteAtSnapshot: true }), 'write-both');
  assert.equal(square.planSettlementWrite({ paymentExists: false, noteAtSnapshot: false }), 'schedule-moved');
});

test('other amounts must be whole monthly payments and at least the monthly payment plus late fees', () => {
  const store = require('../services/store');
  const monthly = 562.28;
  const months = ['2026-09', '2026-10', '2026-11', '2026-12'];
  const allocations = months.map((month, index) => {
    const lateFee = index < 3 ? 50 : 0;
    return { month, lateFee, amount: monthly, total: monthly + lateFee };
  });
  const due = {
    onTimePayment: monthly,
    regularPayment: monthly,
    lateFeeAmount: 50,
    lateFees: 150,
    total: 2399.12,
    missedPayments: 4,
    unpaidMonths: months,
    openLateFeeMonthKeys: months.slice(0, 3),
    paymentSplit: { allocations },
  };
  const choices = store.paymentChoices(due);
  assert.equal(choices.monthly, 562.28);
  assert.equal(choices.lateFees, 150);
  assert.equal(choices.minimum, 712.28);
  assert.equal(choices.nextPayment, 712.28);
  assert.equal(choices.balance, 2399.12);
  assert.equal(store.selectPayment(due, 'monthly').amount, 712.28);
  assert.equal(store.selectPayment(due, 'balance').amount, 2399.12);
  assert.equal(store.selectPayment(due, 'other', '1274.56').installments, 2);
  assert.equal(store.selectPayment(due, 'other', '2399.12').installments, 4);
  assert.throws(() => store.selectPayment(due, 'other', '562.28'), /smallest payment/);
  assert.throws(() => store.selectPayment(due, 'other', '612.28'), /smallest payment/);
  assert.throws(() => store.selectPayment(due, 'other', '1124.56'), /one or more payments/);
  assert.throws(() => store.selectPayment(due, 'other', '2811.40'), /more than the current balance/);
});

test('a late fee is $50 more than 3 days after the due date and is not part of the $562.28 base', () => {
  const store = require('../services/store');
  const note = {
    terms: { monthlyPayment: 562.28, firstPaymentDate: '2017-05-01' },
    state: { nextPaymentAmount: 562.28, nextPaymentNumber: 114, lastPaymentNumber: 113 },
    billing: {
      onTimePayment: 562.28,
      regularPayment: 562.28,
      dueDay: 1,
      lateFeeAmount: 50,
      lateFeeGraceDays: 3,
      lateFeeDay: 10,
      billingStartMonth: '2026-10',
      paidInstallments: 0,
    },
  };
  const beforeGraceEnds = store.computeAmountDue(note, new Date(2026, 11, 4, 18));
  assert.equal(beforeGraceEnds.onTimePayment, 562.28);
  assert.equal(beforeGraceEnds.lateFees, 100);
  assert.equal(beforeGraceEnds.total, 1786.84);
  const december = beforeGraceEnds.paymentSplit.allocations.find((line) => line.month === '2026-12');
  assert.equal(december.amount, 562.28);
  assert.equal(december.lateFee, 0);

  const graceEnded = store.computeAmountDue(note, new Date(2026, 11, 5, 0, 1));
  const decemberLate = graceEnded.paymentSplit.allocations.find((line) => line.month === '2026-12');
  assert.equal(decemberLate.lateFee, 50);
  assert.equal(decemberLate.total, 612.28);
  assert.equal(graceEnded.lateFees, 150);
  assert.equal(graceEnded.onTimePayment, 562.28);

  const choices = store.paymentChoices(beforeGraceEnds);
  assert.equal(choices.monthly, 562.28);
  assert.equal(choices.minimum, 662.28);
  const selection = store.selectPayment(beforeGraceEnds, 'monthly');
  assert.equal(selection.amount, 662.28);
  const snapshot = store.buildDueSnapshot(note, beforeGraceEnds, selection);
  assert.equal(snapshot.catchUp, 1);
  assert.equal(snapshot.amount, 662.28);
  assert.equal(snapshot.lateFees, 100);
  assert.equal(Math.round((snapshot.principal + snapshot.interest) * 100), 56228);
  store.advanceNote(note, snapshot, '2026-12-04');
  const afterPayment = store.computeAmountDue(note, new Date(2026, 11, 4, 18));
  const november = afterPayment.paymentSplit.allocations.find((line) => line.month === '2026-11');
  assert.equal(november.amount, 562.28);
  assert.equal(november.lateFee, 0);
  assert.equal(afterPayment.lateFees, 0);
  assert.ok(note.billing.satisfiedLateFeeMonths.includes('2026-11'));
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

test('the December 1 sandbox draft is removed and September stays paid', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twb-note-'));
  for (const file of ['note.json', 'payments.json', 'amortization.json']) {
    fs.copyFileSync(path.join(__dirname, '..', 'data', file), path.join(dir, file));
  }
  const note = JSON.parse(fs.readFileSync(path.join(dir, 'note.json'), 'utf8'));
  note.state.currentPrincipalBalance = 44018.88;
  note.state.nextPaymentNumber = 117;
  note.billing.paidInstallments = 11;
  fs.writeFileSync(path.join(dir, 'note.json'), JSON.stringify(note));
  const payments = JSON.parse(fs.readFileSync(path.join(dir, 'payments.json'), 'utf8'));
  payments.payments = payments.payments.filter((payment) => payment.confirmationId !== 'MURILLO-PMT-0113');
  payments.payments.push({
    paymentNumber: 113,
    date: '2026-12-01',
    amount: 2399.12,
    principal: 812.33,
    interest: 1436.79,
    confirmationId: 'u0nCHaWOsWihdptzAdiAvXboDXUZY',
    squarePaymentId: 'u0nCHaWOsWihdptzAdiAvXboDXUZY',
    method: 'ACH bank transfer',
  });
  fs.writeFileSync(path.join(dir, 'payments.json'), JSON.stringify(payments));

  const child = spawnSync(
    process.execPath,
    [
      '-e',
      "const store=require('./services/store'); if(!store.reverseSandboxTestDraft()) process.exit(2); const note=store.getNote(); const ids=store.getPayments().map(p=>p.confirmationId); if(note.state.currentPrincipalBalance!==44630.57||note.state.nextPaymentNumber!==114) process.exit(3); if(ids.includes('u0nCHaWOsWihdptzAdiAvXboDXUZY')||!ids.includes('MURILLO-PMT-0113')) process.exit(4);",
    ],
    { cwd: path.join(__dirname, '..'), env: { ...process.env, TWB_DATA_DIR: dir }, encoding: 'utf8' }
  );
  assert.equal(child.status, 0, child.stderr || child.stdout);
});

test('the placeholder cell is replaced with the borrower cell and left alone after that', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twb-phone-'));
  fs.copyFileSync(path.join(__dirname, '..', 'data', 'note.json'), path.join(dir, 'note.json'));
  const note = JSON.parse(fs.readFileSync(path.join(dir, 'note.json'), 'utf8'));
  note.borrower.phone = '9565550100';
  fs.writeFileSync(path.join(dir, 'note.json'), JSON.stringify(note));
  const script =
    "const store=require('./services/store'); if(!store.useBorrowerPhone()) process.exit(2); const phone=store.getNote().borrower.phone; if(phone!=='9563633095') process.exit(3); if(store.useBorrowerPhone()) process.exit(4);";
  const child = spawnSync(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, TWB_DATA_DIR: dir },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
});

test('posted September payment 113 stays $612.28', () => {
  const payments = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'payments.json'), 'utf8'));
  const september = payments.payments.find((payment) => payment.confirmationId === 'MURILLO-PMT-0113');
  assert.equal(september.paymentNumber, 113);
  assert.equal(september.amount, 612.28);
  assert.equal(september.principal, 200.64);
  assert.equal(september.interest, 361.64);
  assert.equal(september.lateFees, 50);
  assert.equal(september.date, '2026-10-02');
});

test('a stored 10-day late fee and a stacked $612.28 base are corrected without touching the borrower phone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twb-terms-'));
  fs.copyFileSync(path.join(__dirname, '..', 'data', 'note.json'), path.join(dir, 'note.json'));
  fs.copyFileSync(path.join(__dirname, '..', 'data', 'payments.json'), path.join(dir, 'payments.json'));
  const note = JSON.parse(fs.readFileSync(path.join(dir, 'note.json'), 'utf8'));
  note.billing.onTimePayment = 612.28;
  note.billing.regularPayment = 612.28;
  note.billing.lateFeeDay = 10;
  delete note.billing.lateFeeGraceDays;
  note.borrower.phone = '9563633095';
  fs.writeFileSync(path.join(dir, 'note.json'), JSON.stringify(note));
  const script = [
    "const store=require('./services/store');",
    "if(!store.usePromissoryPaymentTerms()) process.exit(2);",
    "const note=store.getNote();",
    "if(note.billing.onTimePayment!==562.28||note.billing.regularPayment!==562.28) process.exit(3);",
    "if(note.billing.lateFeeGraceDays!==3||note.billing.lateFeeDay!=null) process.exit(4);",
    "if(note.borrower.phone!=='9563633095') process.exit(5);",
    "const september=store.getPayments().find(p=>p.confirmationId==='MURILLO-PMT-0113');",
    "if(!september||september.amount!==612.28) process.exit(6);",
    "if(store.usePromissoryPaymentTerms()) process.exit(7);",
  ].join('');
  const child = spawnSync(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, TWB_DATA_DIR: dir },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
});
