'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../services/store');
const { statementPdf } = require('../services/statement-pdf');

test('a borrower statement is a one-page PDF with the balance and a payment', () => {
  const note = store.getNote();
  const amountDue = store.computeAmountDue(note, new Date('2026-12-01T18:00:00Z'));
  const payments = store.recentPayments(12);
  const pdf = statementPdf({
    note,
    amountDue,
    payments,
    generatedAt: new Date('2026-12-01T18:00:00Z'),
  });
  const text = pdf.toString('latin1');
  assert.equal(text.startsWith('%PDF-1.4'), true);
  assert.match(text, /Jorge & Daniella Murillo/);
  assert.match(text, /MURILLO-PMT-0113/);
  assert.match(text, /Borrower statement/);
  assert.match(text, /November 2026 payment/);
  assert.match(text, /December 2026 payment/);
  assert.equal(text.includes('/receipt/'), false);
  const start = text.lastIndexOf('startxref');
  const xref = Number(text.slice(start).match(/startxref\n(\d+)/)[1]);
  assert.equal(text.slice(xref, xref + 4), 'xref');
});
