'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const square = require('./square');
const ghlSms = require('./ghl-sms');

const SEED_DIR = path.join(__dirname, '..', 'data');
const DATA = process.env.TWB_DATA_DIR ? path.resolve(process.env.TWB_DATA_DIR) : SEED_DIR;
const NOTE_PATH = path.join(DATA, 'note.json');
const PAYMENTS_PATH = path.join(DATA, 'payments.json');
const AMORT_PATH = path.join(DATA, 'amortization.json');
const ACH_PATH = path.join(DATA, 'ach-intents.json');
const OPEN_ACH_STATUSES = new Set(['submitting', 'PENDING', 'unknown', 'COMPLETED_UNAPPLIED']);

function ensureDataFile(file) {
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const seed = path.join(SEED_DIR, path.basename(file));
  if (fs.existsSync(seed)) {
    fs.copyFileSync(seed, file);
    return;
  }
  if (path.basename(file) === 'ach-intents.json') {
    fs.writeFileSync(file, JSON.stringify({ intents: [] }, null, 2) + '\n', 'utf8');
  }
}

function readJson(file) {
  ensureDataFile(file);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function getNote() {
  return readJson(NOTE_PATH);
}

function getPayments() {
  return readJson(PAYMENTS_PATH).payments || [];
}

function getAmortization() {
  return readJson(AMORT_PATH);
}

function money(n) {
  return Math.round(Number(n) * 100) / 100;
}

/** Calendar month key in America/Chicago-ish local box time: YYYY-MM */
function monthKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function hasPaidThisMonth(payments, now = new Date()) {
  const key = monthKey(now);
  return payments.some((p) => {
    const d = (p.date || p.postedAt || '').slice(0, 7);
    return d === key && !p.coversArrearsOnly;
  });
}

function findAmortRow(paymentNumber) {
  const amort = getAmortization();
  return (amort.schedule || []).find((r) => r.paymentNumber === paymentNumber);
}

function parseMonth(ym) {
  const [y, m] = String(ym).split('-').map(Number);
  return { y, m };
}

function addMonths(ym, n) {
  const { y, m } = parseMonth(ym);
  const idx = y * 12 + (m - 1) + n;
  const ny = Math.floor(idx / 12);
  const nm = (idx % 12) + 1;
  return `${ny}-${String(nm).padStart(2, '0')}`;
}

function monthsBetweenInclusive(startYm, endYm) {
  const a = parseMonth(startYm);
  const b = parseMonth(endYm);
  const start = a.y * 12 + (a.m - 1);
  const end = b.y * 12 + (b.m - 1);
  if (end < start) return [];
  const out = [];
  for (let i = start; i <= end; i += 1) {
    const y = Math.floor(i / 12);
    const m = (i % 12) + 1;
    out.push(`${y}-${String(m).padStart(2, '0')}`);
  }
  return out;
}


function buildPaymentSplit(due, note = getNote()) {
  const billing = note.billing || {};
  const map = billing.qboInvoiceMap || {};
  const onTime = money(
    due.onTimePayment != null
      ? due.onTimePayment
      : billing.onTimePayment != null
        ? billing.onTimePayment
        : due.regularPayment || billing.regularPayment || 0
  );
  const lateFeeAmount = money(due.lateFeeAmount != null ? due.lateFeeAmount : billing.lateFeeAmount || 0);
  const allocations = [];

  for (const ym of due.unpaidMonths || []) {
    const mapped = map[ym] || {};
    const isLate = (due.openLateFeeMonthKeys || []).includes(ym);
    const lateFeeAttach = money(isLate ? lateFeeAmount : 0);
    const baseAmount = money(
      mapped.onTimeAmount != null
        ? mapped.onTimeAmount
        : mapped.baseAmount != null
          ? mapped.baseAmount
          : onTime
    );
    allocations.push({
      month: ym,
      label: mapped.label || ym,
      invoiceDocNumber: mapped.docNumber || null,
      invoiceId: mapped.id || null,
      amount: baseAmount,
      lateFee: lateFeeAttach,
      total: money(baseAmount + lateFeeAttach),
      // Jason 2026-10-02: no invoice creation/drafting from the portal.
      createIfMissing: false,
      txnDate: mapped.txnDate || `${ym}-01`,
      isLate,
    });
  }

  const invoicePortion = money(allocations.reduce((s, a) => s + a.total, 0));

  return {
    allocations,
    invoicePortion,
    accruedLateFees: 0,
    accruedLateFeeMonths: [],
    total: invoicePortion,
  };
}

const PROMISSORY_BASE_PAYMENT = 562.28;
const LATE_FEE_GRACE_DAYS = 3;

function lateFeeGraceDays(billing) {
  if (billing && billing.lateFeeGraceDays != null && billing.lateFeeGraceDays !== '') {
    return Number(billing.lateFeeGraceDays);
  }
  return LATE_FEE_GRACE_DAYS;
}

/** True once the installment has remained unpaid more than graceDays after its due date. */
function lateFeeIsDue(year, month, dueDay, graceDays, asOf) {
  const due = new Date(year, month - 1, dueDay);
  const threshold = new Date(due.getFullYear(), due.getMonth(), due.getDate() + Number(graceDays) + 1);
  const day = new Date(asOf.getFullYear(), asOf.getMonth(), asOf.getDate());
  return day.getTime() >= threshold.getTime();
}

/**
 * Amount due from calendar billing rules (independent of QBO UI).
 * On-time installment (dueDay): onTimePayment. A flat late fee is added only after
 * that installment is unpaid more than lateFeeGraceDays after its due date.
 * The late fee is never folded into the base installment.
 */
function computeAmountDue(note = getNote(), asOf = new Date()) {
  const billing = note.billing || {};
  const onTime = money(
    billing.onTimePayment != null
      ? billing.onTimePayment
      : billing.regularPayment != null
        ? billing.regularPayment
        : note.state.nextPaymentAmount || 0
  );
  const lateFeeAmount = money(billing.lateFeeAmount != null ? billing.lateFeeAmount : 0);
  const lateAmount = money(onTime + lateFeeAmount);
  const graceDays = lateFeeGraceDays(billing);
  const dueDay = Number(billing.dueDay != null ? billing.dueDay : 1);
  const startYm = billing.billingStartMonth || String(note.terms.firstPaymentDate || '').slice(0, 7);
  const paidInstallments = Number(
    billing.paidInstallments != null ? billing.paidInstallments : note.state.lastPaymentNumber || 0
  );

  if (!startYm || !onTime) {
    return {
      total: money(note.state.nextPaymentAmount || 0),
      missedPayments: 0,
      missedAmount: money(note.state.nextPaymentAmount || 0),
      lateFeeMonths: 0,
      lateFees: 0,
      onTimePayment: money(note.state.nextPaymentAmount || 0),
      regularPayment: money(note.state.nextPaymentAmount || 0),
      lateAmount: money(note.state.nextPaymentAmount || 0),
      unpaidMonths: [],
      lateFeeMonthKeys: [],
      asOf: asOf.toISOString(),
    };
  }

  const asOfYm = monthKey(asOf);
  const asOfDay = asOf.getDate();
  // A month is "due" once its due day has arrived (or any later day in/after that month).
  let endYm = asOfYm;
  if (asOfDay < dueDay) {
    endYm = addMonths(asOfYm, -1);
  }

  const allDueMonths = monthsBetweenInclusive(startYm, endYm);
  const unpaidMonths = allDueMonths.slice(paidInstallments);
  const missedPayments = unpaidMonths.length;

  // Late fee applies only after the installment is unpaid more than graceDays past its due date.
  // A fee already collected with an earlier payment is not charged again.
  const satisfiedLateFees = new Set(billing.satisfiedLateFeeMonths || []);
  const openLateFeeMonthKeys = unpaidMonths.filter((ym) => {
    if (satisfiedLateFees.has(ym)) return false;
    const { y, m } = parseMonth(ym);
    return lateFeeIsDue(y, m, dueDay, graceDays, asOf);
  });

  // Informational only — never part of the payable total (Jason 2026-10-02).
  const accruedLateFeeMonths = [];
  const accruedLateFees = 0;

  const openLateFees = money(openLateFeeMonthKeys.length * lateFeeAmount);
  const lateFees = openLateFees;
  const lateFeeMonthKeys = openLateFeeMonthKeys.slice().sort();
  const lateFeeMonths = lateFeeMonthKeys.length;

  // Per-month due: the base installment, plus the flat late fee once the grace has passed.
  const missedAmount = money(
    unpaidMonths.reduce((sum, ym) => {
      return sum + (openLateFeeMonthKeys.includes(ym) ? lateAmount : onTime);
    }, 0)
  );
  const total = missedAmount;

  const base = {
    total,
    missedPayments,
    missedAmount,
    lateFeeMonths,
    lateFees,
    lateFeeAmount,
    accruedLateFees,
    accruedLateFeeMonths,
    openLateFees,
    openLateFeeMonthKeys,
    onTimePayment: onTime,
    regularPayment: onTime,
    lateAmount,
    unpaidMonths,
    lateFeeMonthKeys,
    paidInstallments,
    monthsDue: allDueMonths.length,
    asOf: asOf.toISOString(),
    asOfMonth: asOfYm,
  };
  base.paymentSplit = buildPaymentSplit(base, note);
  return base;
}

/**
 * Apply a successful payment against the next scheduled installment(s) / arrears.
 * Returns { payment, note, alreadyPaid }.
 */
function applyPayment({ confirmationId, method, cardBrand, cardLast4, amount }) {
  const note = getNote();
  const payments = getPayments();
  const due = computeAmountDue(note);

  if (due.missedPayments === 0) {
    if (hasPaidThisMonth(payments)) {
      return { alreadyPaid: true, note, payments };
    }
  }

  const nextNum = note.state.nextPaymentNumber;
  const row = findAmortRow(nextNum);
  if (!row && due.missedPayments === 0) {
    throw new Error('No remaining scheduled payments on this note.');
  }

  const catchUp = Math.max(1, due.missedPayments || 1);
  let principal = 0;
  let interest = 0;
  let lastRow = row;
  for (let i = 0; i < catchUp; i += 1) {
    const r = findAmortRow(nextNum + i);
    if (!r) break;
    principal = money(principal + r.principal);
    interest = money(interest + r.interest);
    lastRow = r;
  }

  const payAmt = money(amount != null ? amount : due.total || (row && row.payment));

  const split = due.paymentSplit || buildPaymentSplit(due, note);
  const payment = {
    paymentNumber: nextNum,
    paymentNumbersCovered: catchUp,
    date: new Date().toISOString().slice(0, 10),
    dueDate: row ? row.dueDate : due.unpaidMonths[0] || null,
    amount: payAmt,
    principal,
    interest,
    lateFees: due.lateFees,
    missedPayments: due.missedPayments,
    qboAllocation: split,
    confirmationId,
    method: method || `${cardBrand || 'Card'} ****${cardLast4 || '0000'}`,
    cardBrand: cardBrand || null,
    cardLast4: cardLast4 || null,
    postedAt: new Date().toISOString(),
    qboStatus: 'pending',
    qboMessage: null,
    qboTxnId: null,
  };

  payments.push(payment);
  writeJson(PAYMENTS_PATH, { payments });

  if (note.billing) {
    note.billing.paidInstallments = Number(note.billing.paidInstallments || 0) + catchUp;
  }

  const newBalance = lastRow ? money(lastRow.balance) : note.state.currentPrincipalBalance;
  const year = new Date().getFullYear();
  let ytd = note.state.ytdInterestPaid || 0;
  if (note.state.ytdYear !== year) {
    ytd = 0;
    note.state.ytdYear = year;
  }
  ytd = money(ytd + interest);

  const following = findAmortRow((nextNum || 0) + catchUp);

  note.state.currentPrincipalBalance = newBalance;
  note.state.lastPaymentNumber = (nextNum || 0) + catchUp - 1;
  note.state.ytdInterestPaid = ytd;
  note.state.ytdYear = year;

  if (following) {
    note.state.nextPaymentNumber = following.paymentNumber;
    note.state.nextPaymentDueDate = following.dueDate;
    note.state.nextPaymentAmount = following.payment;
    note.state.nextPrincipal = following.principal;
    note.state.nextInterest = following.interest;
  } else {
    note.state.nextPaymentNumber = null;
    note.state.nextPaymentDueDate = null;
    note.state.nextPaymentAmount = 0;
    note.state.nextPrincipal = 0;
    note.state.nextInterest = 0;
  }

  writeJson(NOTE_PATH, note);

  return { alreadyPaid: false, payment, note, payments, amountDue: computeAmountDue(note) };
}

function updatePaymentQbo(confirmationId, { qboStatus, qboMessage, qboTxnId }) {
  const store = readJson(PAYMENTS_PATH);
  const p = (store.payments || []).find((x) => x.confirmationId === confirmationId);
  if (!p) return null;
  p.qboStatus = qboStatus;
  p.qboMessage = qboMessage || null;
  p.qboTxnId = qboTxnId || null;
  writeJson(PAYMENTS_PATH, store);
  return p;
}

function getPaymentByConfirmation(confirmationId) {
  return getPayments().find((p) => p.confirmationId === confirmationId) || null;
}

function asDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (value == null || value === '') return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** Calendar date in America/Chicago as YYYY-MM-DD. Accepts a Date or an ISO timestamp. */
function chicagoDate(value = new Date()) {
  const d = asDate(value) || new Date();
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(d);
}

function submissionTimestamp(intent, payment) {
  if (payment && payment.created_at) return payment.created_at;
  if (intent && intent.createdAt) return intent.createdAt;
  return null;
}

function submissionDate(intent, payment) {
  const ts = submissionTimestamp(intent, payment);
  return ts ? chicagoDate(ts) : chicagoDate();
}

function readAch() {
  try {
    const data = readJson(ACH_PATH);
    if (!data || !Array.isArray(data.intents)) return { intents: [] };
    return data;
  } catch (err) {
    if (err.code === 'ENOENT') return { intents: [] };
    throw err;
  }
}

function getAchIntents() {
  return readAch().intents;
}

function writeAch(data) {
  writeJson(ACH_PATH, data);
}

function paymentChoices(due) {
  const monthly = money(due.onTimePayment || due.regularPayment || 0);
  const lateFees = money(due.lateFees || 0);
  const minimum = money(monthly + lateFees);
  const balance = money(due.total || 0);
  return { monthly, lateFees, minimum, balance, nextPayment: minimum };
}

function selectPayment(due, choice, customAmount) {
  const choices = paymentChoices(due);
  if (!(choices.balance > 0) || !(choices.monthly > 0)) {
    const err = new Error('Nothing is due right now.');
    err.code = 'NOTHING_DUE';
    throw err;
  }
  if (choice === 'monthly') {
    return { choice, amount: choices.minimum, installments: 1 };
  }
  if (choice === 'balance') {
    return {
      choice,
      amount: choices.balance,
      installments: Math.max(1, due.missedPayments || 1),
    };
  }
  if (choice === 'other') {
    const amount = money(customAmount);
    const monthlyCents = Math.round(choices.monthly * 100);
    const lateCents = Math.round(choices.lateFees * 100);
    const cents = Math.round(amount * 100);
    const baseCents = cents - lateCents;
    if (cents > Math.round(choices.balance * 100)) {
      const err = new Error('That amount is more than the current balance due.');
      err.code = 'ABOVE_BALANCE';
      throw err;
    }
    if (cents < Math.round(choices.minimum * 100)) {
      const err = new Error(
        `The smallest payment is ${choices.minimum.toFixed(2)}, the monthly payment plus late fees.`
      );
      err.code = 'BELOW_MINIMUM';
      throw err;
    }
    if (!monthlyCents || baseCents <= 0 || baseCents % monthlyCents !== 0) {
      const err = new Error(
        lateCents > 0
          ? `Enter one or more payments of ${choices.monthly.toFixed(2)} plus the ${choices.lateFees.toFixed(2)} late fees.`
          : `Enter a multiple of ${choices.monthly.toFixed(2)}. Partial payments are not accepted.`
      );
      err.code = 'NOT_MULTIPLE';
      throw err;
    }
    return { choice, amount, installments: baseCents / monthlyCents };
  }
  const err = new Error('Choose a payment amount.');
  err.code = 'BAD_CHOICE';
  throw err;
}

function buildDueSnapshot(note, due, selection) {
  const nextNum = note.state.nextPaymentNumber;
  const requested =
    selection && selection.installments
      ? selection.installments
      : Math.max(1, due.missedPayments || 1);
  let principal = 0;
  let interest = 0;
  let lastRow = null;
  let covered = 0;
  for (let i = 0; i < requested; i += 1) {
    const row = findAmortRow(nextNum + i);
    if (!row) break;
    principal = money(principal + row.principal);
    interest = money(interest + row.interest);
    lastRow = row;
    covered += 1;
  }
  const months = (due.unpaidMonths || []).slice(0, covered);
  const lateKeys = due.openLateFeeMonthKeys || [];
  const lateFeeAmount = money(due.lateFeeAmount || 0);
  const coveredLate = lateKeys.filter((ym) => months.includes(ym));
  const uncoveredLate = lateKeys.filter((ym) => !months.includes(ym));
  const lateFees = money(due.lateFees != null ? due.lateFees : lateKeys.length * lateFeeAmount);
  const split = buildPaymentSplit(
    {
      ...due,
      unpaidMonths: months,
      openLateFeeMonthKeys: coveredLate,
      lateFees: money(coveredLate.length * lateFeeAmount),
    },
    note
  );
  for (const ym of uncoveredLate) {
    split.allocations.push({
      month: ym,
      label: `${ym} late fee`,
      invoiceDocNumber: null,
      invoiceId: null,
      amount: 0,
      lateFee: lateFeeAmount,
      total: lateFeeAmount,
      createIfMissing: false,
      txnDate: `${ym}-01`,
      isLate: true,
    });
  }
  if (uncoveredLate.length) {
    split.invoicePortion = money(split.allocations.reduce((sum, line) => sum + line.total, 0));
    split.total = split.invoicePortion;
  }
  const amount =
    selection && selection.amount != null ? money(selection.amount) : money(split.total || due.total);
  return {
    nextPaymentNumber: nextNum,
    catchUp: covered,
    principal,
    interest,
    lateFees,
    amount,
    unpaidMonths: months,
    lastBalance: lastRow ? money(lastRow.balance) : money(note.state.currentPrincipalBalance),
    paymentSplit: split,
    collectedLateFeeMonths: lateKeys.slice(),
    dueDate: months[0] || (lastRow && lastRow.dueDate) || null,
  };
}

function getOpenAchIntent(noteId) {
  const intents = readAch().intents.filter((intent) => !noteId || intent.noteId === noteId);
  return (
    intents
      .filter((intent) => OPEN_ACH_STATUSES.has(intent.status))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] || null
  );
}

function updateAchIntent(id, patch) {
  const data = readAch();
  const intent = data.intents.find((item) => item.id === id);
  if (!intent) return null;
  Object.assign(intent, patch, { updatedAt: new Date().toISOString() });
  writeAch(data);
  return intent;
}

function createAchIntent({ note, due, accountHolderName, selection }) {
  const snapshot = buildDueSnapshot(note, due, selection);
  if (!snapshot.catchUp || !(snapshot.amount > 0)) {
    const err = new Error('Nothing is due right now.');
    err.code = 'NOTHING_DUE';
    throw err;
  }
  if (getOpenAchIntent(note.noteId)) {
    const err = new Error('A bank draft is already processing.');
    err.code = 'ACH_OPEN';
    throw err;
  }
  const intent = {
    id: crypto.randomUUID(),
    noteId: note.noteId,
    idempotencyKey: crypto.randomUUID(),
    accountHolderName,
    status: 'submitting',
    squarePaymentId: null,
    squareStatus: null,
    amount: snapshot.amount,
    amountCents: square.toCents(snapshot.amount),
    snapshot,
    confirmationId: null,
    failureMessage: null,
    smsSubmittedSentAt: null,
    smsClearedSentAt: null,
    smsFailedSentAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const data = readAch();
  data.intents.push(intent);
  writeAch(data);
  return intent;
}

function collectedLateFeeMonths(snapshot) {
  if (Array.isArray(snapshot.collectedLateFeeMonths) && snapshot.collectedLateFeeMonths.length) {
    return snapshot.collectedLateFeeMonths;
  }
  const lines = snapshot.paymentSplit && snapshot.paymentSplit.allocations;
  if (!Array.isArray(lines)) return [];
  return lines.filter((line) => Number(line.lateFee) > 0 && line.month).map((line) => line.month);
}

function advanceNote(note, snapshot, payDate) {
  if (note.billing) {
    note.billing.paidInstallments = Number(note.billing.paidInstallments || 0) + snapshot.catchUp;
    const collected = collectedLateFeeMonths(snapshot);
    if (collected.length) {
      const prior = Array.isArray(note.billing.satisfiedLateFeeMonths) ? note.billing.satisfiedLateFeeMonths : [];
      note.billing.satisfiedLateFeeMonths = [...new Set([...prior, ...collected])].sort();
    }
  }

  const year = Number(payDate.slice(0, 4));
  let ytd = note.state.ytdInterestPaid || 0;
  if (note.state.ytdYear !== year) ytd = 0;
  ytd = money(ytd + snapshot.interest);

  const following = findAmortRow((snapshot.nextPaymentNumber || 0) + snapshot.catchUp);
  note.state.currentPrincipalBalance = snapshot.lastBalance;
  note.state.lastPaymentNumber = (snapshot.nextPaymentNumber || 0) + snapshot.catchUp - 1;
  note.state.ytdInterestPaid = ytd;
  note.state.ytdYear = year;

  if (following) {
    note.state.nextPaymentNumber = following.paymentNumber;
    note.state.nextPaymentDueDate = following.dueDate;
    note.state.nextPaymentAmount = following.payment;
    note.state.nextPrincipal = following.principal;
    note.state.nextInterest = following.interest;
  } else {
    note.state.nextPaymentNumber = null;
    note.state.nextPaymentDueDate = null;
    note.state.nextPaymentAmount = 0;
    note.state.nextPrincipal = 0;
    note.state.nextInterest = 0;
  }
  return note;
}

function applySettledPayment(intent, squarePaymentId) {
  const confirmationId = squarePaymentId;
  const snapshot = intent.snapshot;
  if (!snapshot) {
    const err = new Error('This bank draft has no note snapshot.');
    err.code = 'SCHEDULE_MOVED';
    throw err;
  }
  const existing = getPaymentByConfirmation(confirmationId);
  const note = getNote();
  const noteAtSnapshot = note.state.nextPaymentNumber === snapshot.nextPaymentNumber;
  const plan = square.planSettlementWrite({ paymentExists: Boolean(existing), noteAtSnapshot });

  if (plan === 'already-applied') {
    const err = new Error('This bank draft is already on the note.');
    err.code = 'ALREADY_APPLIED';
    throw err;
  }
  if (plan === 'schedule-moved') {
    const err = new Error('The note changed before this bank draft cleared.');
    err.code = 'SCHEDULE_MOVED';
    throw err;
  }

  const submittedAt = submissionTimestamp(intent);
  const payDate = submissionDate(intent);
  const clearedAt = new Date().toISOString();
  if (plan === 'finish-note') {
    if (existing) {
      existing.date = payDate;
      if (submittedAt) existing.submittedAt = submittedAt;
      if (!existing.clearedAt) existing.clearedAt = existing.postedAt || clearedAt;
      const store = readJson(PAYMENTS_PATH);
      const row = (store.payments || []).find((item) => item.confirmationId === confirmationId);
      if (row) {
        row.date = existing.date;
        if (existing.submittedAt) row.submittedAt = existing.submittedAt;
        if (existing.clearedAt) row.clearedAt = existing.clearedAt;
        writeJson(PAYMENTS_PATH, store);
      }
    }
    advanceNote(note, snapshot, payDate);
    writeJson(NOTE_PATH, note);
    return { payment: existing, note };
  }

  const payments = getPayments();
  const payment = {
    paymentNumber: snapshot.nextPaymentNumber,
    paymentNumbersCovered: snapshot.catchUp,
    date: payDate,
    dueDate: snapshot.dueDate,
    amount: snapshot.amount,
    principal: snapshot.principal,
    interest: snapshot.interest,
    lateFees: snapshot.lateFees,
    missedPayments: snapshot.catchUp,
    qboAllocation: snapshot.paymentSplit,
    confirmationId,
    method: 'ACH bank transfer',
    cardBrand: null,
    cardLast4: null,
    squarePaymentId,
    achIntentId: intent.id,
    submittedAt: submittedAt || null,
    postedAt: clearedAt,
    clearedAt,
    qboStatus: 'pending',
    qboMessage: 'Recorded when Square marked the bank draft complete. Not posted to QuickBooks from the portal.',
    qboTxnId: null,
  };
  payments.push(payment);
  writeJson(PAYMENTS_PATH, { payments });
  advanceNote(note, snapshot, payDate);
  writeJson(NOTE_PATH, note);
  return { payment, note };
}

function findAchIntent(data, payment) {
  return data.intents.find(
    (item) =>
      (payment.id && item.squarePaymentId === payment.id) ||
      (payment.reference_id && item.id === payment.reference_id)
  );
}

function restoreAchIntent(payment) {
  const decoded = square.decodeAchNote(payment);
  if (!decoded) return null;
  const data = readAch();
  const existing = findAchIntent(data, payment) || data.intents.find((item) => item.id === decoded.id);
  if (existing) {
    if (payment.created_at && (existing.createdAt !== payment.created_at || existing.createdAtUntrusted)) {
      existing.createdAt = payment.created_at;
      existing.createdAtUntrusted = false;
      existing.updatedAt = new Date().toISOString();
      writeAch(data);
    }
    return existing;
  }
  const intent = {
    id: decoded.id,
    noteId: decoded.noteId,
    idempotencyKey: null,
    accountHolderName: null,
    status: 'PENDING',
    squarePaymentId: payment.id || null,
    squareStatus: payment.status || null,
    amount: decoded.amount,
    amountCents: decoded.amountCents,
    snapshot: decoded.snapshot,
    confirmationId: null,
    failureMessage: null,
    smsSubmittedSentAt: null,
    smsClearedSentAt: null,
    smsFailedSentAt: null,
    createdAt: payment.created_at || new Date().toISOString(),
    createdAtUntrusted: !payment.created_at,
    updatedAt: new Date().toISOString(),
  };
  data.intents.push(intent);
  writeAch(data);
  return intent;
}

async function reconcileAchFromSquare(noteId) {
  if (!square.isConfigured()) return;
  const recent = await square.listRecentPayments();
  for (const payment of recent) {
    const decoded = square.decodeAchNote(payment);
    if (!decoded || (noteId && decoded.noteId !== noteId)) continue;
    settleAchFromSquare(payment);
  }
}

const SANDBOX_TEST_DRAFT_ID = 'u0nCHaWOsWihdptzAdiAvXboDXUZY';

function sameMoney(left, right) {
  return Math.round(Number(left) * 100) === Math.round(Number(right) * 100);
}

function sandboxTestDraft(note, payments) {
  const draft = payments.find(
    (payment) =>
      payment.confirmationId === SANDBOX_TEST_DRAFT_ID || payment.squarePaymentId === SANDBOX_TEST_DRAFT_ID
  );
  if (!draft || !note || !note.state) return null;
  const later = payments.some(
    (payment) => payment !== draft && Number(payment.paymentNumber) >= Number(draft.paymentNumber)
  );
  if (
    later ||
    Number(draft.paymentNumber) !== 113 ||
    !sameMoney(draft.amount, 2399.12) ||
    !sameMoney(draft.principal, 812.33) ||
    !sameMoney(note.state.currentPrincipalBalance, 44018.88)
  ) {
    return null;
  }
  return draft;
}

function reverseSandboxTestDraft() {
  const payments = getPayments();
  const note = getNote();
  const draft = sandboxTestDraft(note, payments);
  if (!draft) return false;

  const seedPayments = readJson(path.join(SEED_DIR, 'payments.json')).payments || [];
  const september = seedPayments.find((payment) => payment.confirmationId === 'MURILLO-PMT-0113');
  const kept = payments.filter((payment) => payment !== draft);
  if (september && !kept.some((payment) => payment.confirmationId === september.confirmationId)) {
    kept.push(september);
  }
  writeJson(PAYMENTS_PATH, { payments: kept });

  const seedNote = readJson(path.join(SEED_DIR, 'note.json'));
  note.state = seedNote.state;
  note.billing.paidInstallments = seedNote.billing.paidInstallments;
  note.billing.notes = seedNote.billing.notes;
  note.billing.qboInvoiceMap = seedNote.billing.qboInvoiceMap;
  writeJson(NOTE_PATH, note);

  const ach = readAch();
  let changedIntent = false;
  for (const intent of ach.intents) {
    if (intent.squarePaymentId === SANDBOX_TEST_DRAFT_ID || intent.confirmationId === SANDBOX_TEST_DRAFT_ID) {
      intent.status = 'REVERSED';
      intent.failureMessage = 'Sandbox test draft removed from the note.';
      intent.updatedAt = new Date().toISOString();
      changedIntent = true;
    }
  }
  if (changedIntent) writeAch(ach);
  return true;
}

function settleAchFromSquare(payment) {
  const outcome = settleAchFromSquareNow(payment);
  ghlSms.scheduleSettleSms(module.exports, payment, outcome);
  return outcome;
}

function settleAchFromSquareNow(payment) {
  if (payment && payment.id === SANDBOX_TEST_DRAFT_ID) return { status: 'ignored' };
  let data = readAch();
  let intent = findAchIntent(data, payment);
  if (!intent) {
    restoreAchIntent(payment);
    data = readAch();
    intent = findAchIntent(data, payment);
  }
  if (!intent) return { status: 'ignored' };

  const decision = square.decideSettlement(intent, payment);
  if (decision.action === 'ignore') {
    return { status: 'ignore' };
  }

  intent.squarePaymentId = payment.id || intent.squarePaymentId;
  intent.squareStatus = payment.status || intent.squareStatus;
  if (payment.created_at) {
    intent.createdAt = payment.created_at;
    intent.createdAtUntrusted = false;
  }
  intent.updatedAt = new Date().toISOString();

  if (decision.action === 'noop') {
    writeAch(data);
    correctAchPaymentDates();
    return { status: 'noop' };
  }

  if (decision.action === 'pending') {
    intent.status = 'PENDING';
    writeAch(data);
    return { status: 'pending' };
  }
  if (decision.action === 'fail') {
    intent.status = String(payment.status || 'FAILED').toUpperCase();
    intent.failureMessage = 'The bank did not complete this draft.';
    writeAch(data);
    return { status: 'failed' };
  }
  if (decision.action === 'hold') {
    intent.status = 'COMPLETED_UNAPPLIED';
    intent.failureMessage = 'Square reported a different amount than this draft.';
    writeAch(data);
    return { status: 'held' };
  }

  try {
    const result = applySettledPayment(intent, payment.id);
    intent.status = 'COMPLETED';
    intent.squareStatus = 'COMPLETED';
    intent.confirmationId = result.payment.confirmationId;
    intent.failureMessage = null;
    writeAch(data);
    return { status: 'applied', confirmationId: result.payment.confirmationId };
  } catch (err) {
    if (err.code === 'ALREADY_APPLIED') {
      intent.status = 'COMPLETED';
      intent.failureMessage = null;
      writeAch(data);
      correctAchPaymentDates();
      return { status: 'applied' };
    }
    if (err.code === 'SCHEDULE_MOVED') {
      intent.status = 'COMPLETED_UNAPPLIED';
      intent.failureMessage = err.message;
      writeAch(data);
      return { status: 'held' };
    }
    throw err;
  }
}

function usePromissoryPaymentTerms() {
  const note = getNote();
  if (!note.billing) note.billing = {};
  const billing = note.billing;
  let changed = false;

  function unstack(obj, key) {
    if (obj && sameMoney(obj[key], 612.28)) {
      obj[key] = PROMISSORY_BASE_PAYMENT;
      changed = true;
    }
  }

  unstack(billing, 'onTimePayment');
  unstack(billing, 'regularPayment');
  unstack(note.terms, 'monthlyPayment');
  unstack(note.state, 'nextPaymentAmount');
  for (const entry of Object.values(billing.qboInvoiceMap || {})) {
    unstack(entry, 'onTimeAmount');
    unstack(entry, 'baseAmount');
  }
  if (Number(billing.lateFeeGraceDays) !== LATE_FEE_GRACE_DAYS) {
    billing.lateFeeGraceDays = LATE_FEE_GRACE_DAYS;
    changed = true;
  }
  if (billing.lateFeeDay != null) {
    delete billing.lateFeeDay;
    changed = true;
  }
  const noteText =
    'On-time $562.28 (1st). $50 late fee when an installment is unpaid more than 3 days after its due date. September 2026 paid 2026-10-02 for $612.28 (#113). No $400 in totals. No portal invoice creation. History = payments actually received through Sep 2026 (#113).';
  if (billing.notes !== noteText) {
    billing.notes = noteText;
    changed = true;
  }
  if (!changed) return false;
  writeJson(NOTE_PATH, note);
  return true;
}

function useBorrowerPhone() {
  const note = getNote();
  if (!note.borrower) return false;
  const current = String(note.borrower.phone || '').replace(/\D/g, '');
  if (current !== '9565550100') return false;
  note.borrower.phone = '9563633095';
  note.borrower.phoneNote = 'Borrower cell for portal sign-in.';
  writeJson(NOTE_PATH, note);
  return true;
}

function useBorrowerGhlContactId() {
  const note = getNote();
  if (!note || note.noteId !== 'NOTE-MURILLO-405-HABANERO' || !note.borrower) return false;
  if (String(note.borrower.ghlContactId || '').trim()) return false;
  note.borrower.ghlContactId = '0AtQaVfF2JqJuzjE6dXR';
  writeJson(NOTE_PATH, note);
  return true;
}

function timestampMs(value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function submittedAtIsTrusted(submittedAt, payment, intent) {
  if (!submittedAt) return false;
  if (intent && intent.createdAtUntrusted && intent.createdAt === submittedAt) return false;
  const submittedMs = timestampMs(submittedAt);
  if (submittedMs == null) return false;
  const clearedMs = timestampMs(payment.clearedAt || payment.postedAt);
  // A restore/discovery timestamp lands at or after settlement, not when the borrower paid.
  if (clearedMs != null && submittedMs > clearedMs) return false;
  return true;
}

function trustedSubmittedAt(payment, intent) {
  const candidates = [];
  if (intent && intent.createdAt) candidates.push(intent.createdAt);
  if (payment.submittedAt) candidates.push(payment.submittedAt);
  return candidates.find((value) => submittedAtIsTrusted(value, payment, intent)) || null;
}

function findIntentForPayment(payment, intents) {
  return (
    intents.find(
      (intent) =>
        (payment.achIntentId && intent.id === payment.achIntentId) ||
        (payment.squarePaymentId && intent.squarePaymentId === payment.squarePaymentId) ||
        (payment.confirmationId && intent.squarePaymentId === payment.confirmationId) ||
        (payment.confirmationId && intent.confirmationId === payment.confirmationId)
    ) || null
  );
}

/**
 * ACH history should show the day the borrower submitted the draft, not the day it cleared.
 * Rewrites stored ACH rows from the intent / Square created_at when that timestamp is known.
 */
function correctAchPaymentDates() {
  const store = readJson(PAYMENTS_PATH);
  const payments = store.payments || [];
  const intents = readAch().intents;
  let changed = false;
  for (const payment of payments) {
    const isAch =
      payment.method === 'ACH bank transfer' || Boolean(payment.squarePaymentId) || Boolean(payment.achIntentId);
    if (!isAch) continue;
    const intent = findIntentForPayment(payment, intents);
    const submittedAt = trustedSubmittedAt(payment, intent);
    if (!submittedAt) continue;
    const submittedDate = chicagoDate(submittedAt);
    if (payment.date !== submittedDate) {
      payment.date = submittedDate;
      changed = true;
    }
    if (payment.submittedAt !== submittedAt) {
      payment.submittedAt = submittedAt;
      changed = true;
    }
    if (!payment.clearedAt && payment.postedAt) {
      payment.clearedAt = payment.postedAt;
      changed = true;
    }
  }
  if (changed) writeJson(PAYMENTS_PATH, { payments });
  return changed;
}

function recentPayments(limit = 12) {
  const payments = getPayments()
    .slice()
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));
  return payments.slice(0, limit);
}

module.exports = {
  getNote,
  getPayments,
  getAmortization,
  applyPayment,
  updatePaymentQbo,
  getPaymentByConfirmation,
  recentPayments,
  hasPaidThisMonth,
  monthKey,
  money,
  computeAmountDue,
  paymentChoices,
  selectPayment,
  buildDueSnapshot,
  advanceNote,
  buildPaymentSplit,
  getOpenAchIntent,
  getAchIntents,
  createAchIntent,
  updateAchIntent,
  settleAchFromSquare,
  reconcileAchFromSquare,
  reverseSandboxTestDraft,
  useBorrowerPhone,
  useBorrowerGhlContactId,
  usePromissoryPaymentTerms,
  chicagoDate,
  correctAchPaymentDates,
  restoreAchIntent,
};
