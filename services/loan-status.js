'use strict';

const store = require('./store');

const NOT_FOUND_MESSAGE = 'No loan matches that phone number or note number.';

function phoneKey(value) {
  const raw = String(value ?? '').trim();
  if (!raw || !/^[+\d\s().-]+$/.test(raw)) return '';
  let digits = raw.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  return digits.length === 10 ? digits : '';
}

function noteKey(value) {
  return String(value ?? '').trim().toLowerCase();
}

function dateOnly(value) {
  const text = String(value || '');
  if (!text) return null;
  if (text.includes('T')) return store.chicagoDate(text);
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(text);
  return match ? match[1] : null;
}

function noteMatches(note, identifier) {
  const phone = phoneKey(identifier);
  const borrowerPhone = phoneKey(note && note.borrower && note.borrower.phone);
  if (phone && borrowerPhone && phone === borrowerPhone) return true;
  const asked = noteKey(identifier);
  const noteId = noteKey(note && note.noteId);
  return Boolean(asked && noteId && asked === noteId);
}

function notFound() {
  return { found: false, message: NOT_FOUND_MESSAGE };
}

function paymentStatus(last, draft, money) {
  const pendingAmount = draft && draft.amount != null ? money(draft.amount) : null;
  if (last) {
    return {
      lastPaymentDate: dateOnly(last.date || last.postedAt),
      lastPaymentAmount: money(last.amount),
      lastPaymentPosting: 'posted',
      bankDraftPending: Boolean(draft),
      pendingDraftAmount: pendingAmount,
    };
  }
  if (draft) {
    return {
      lastPaymentDate: dateOnly(draft.createdAt),
      lastPaymentAmount: pendingAmount,
      lastPaymentPosting: 'pending',
      bankDraftPending: true,
      pendingDraftAmount: pendingAmount,
    };
  }
  return {
    lastPaymentDate: null,
    lastPaymentAmount: null,
    lastPaymentPosting: 'none',
    bankDraftPending: false,
    pendingDraftAmount: null,
  };
}

/**
 * Read-only status for the one loan that matches a phone number or note number.
 * Uses the portal helpers for amount due, minimum payment, and open bank drafts.
 */
function lookupLoanStatus(identifier, options = {}) {
  const data = options.store || store;
  const now = options.now instanceof Date ? options.now : new Date();
  const note = data.getNote();
  const notes = note && note.noteId ? [note] : [];
  const hits = notes.filter((item) => noteMatches(item, identifier));
  if (hits.length !== 1) return notFound();

  const loan = hits[0];
  const due = data.computeAmountDue(loan, now);
  const choices = data.paymentChoices(due);
  const recent = data.recentPayments(1);
  const last = recent && recent.length ? recent[0] : null;
  const draft = data.getOpenAchIntent(loan.noteId);
  const balance = loan.state ? loan.state.currentPrincipalBalance : 0;

  return {
    found: true,
    asOf: due.asOf,
    amountDue: choices.balance,
    principalBalance: data.money(balance || 0),
    minimumPayment: choices.minimum,
    lateFeesDue: choices.lateFees,
    nextDueDate: dateOnly(loan.state && loan.state.nextPaymentDueDate),
    monthlyPayment: choices.monthly,
    paymentStatus: paymentStatus(last, draft, (amount) => data.money(amount)),
  };
}

module.exports = {
  lookupLoanStatus,
  NOT_FOUND_MESSAGE,
};
