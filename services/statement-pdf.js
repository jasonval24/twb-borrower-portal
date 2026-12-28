'use strict';

function pdfEscape(value) {
  return String(value == null ? '' : value)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/[^\x20-\x7E]/g, '');
}

function money(n) {
  return Number(n || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function monthLabel(ym) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(ym || ''));
  if (!match) return String(ym || '');
  const month = MONTHS[Number(match[2]) - 1];
  return month ? `${month} ${match[1]}` : String(ym);
}

function shortDate(iso) {
  if (!iso) return '';
  const text = String(iso);
  const ymd = text.includes('T')
    ? new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date(text))
    : text.slice(0, 10);
  const [y, m, d] = String(ymd).split('-');
  if (!y || !m || !d) return String(iso);
  return `${m}/${d}/${y}`;
}

function statementDate(generatedAt) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(generatedAt);
}

function buildPdf(stream) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>`,
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(body));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n`;
  body += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}

function statementPdf({ note, amountDue, payments, generatedAt = new Date() }) {
  const borrower = note.borrower || {};
  const property = note.property || {};
  const terms = note.terms || {};
  const state = note.state || {};
  const address = [property.address, property.city, property.state, property.zip].filter(Boolean).join(', ');
  const commands = [];
  let y = 740;

  function text(value, size, x) {
    commands.push('BT');
    commands.push(`/F1 ${size} Tf`);
    commands.push(`1 0 0 1 ${x} ${y} Tm`);
    commands.push(`(${pdfEscape(value)}) Tj`);
    commands.push('ET');
  }

  function line(value, size, gap) {
    text(value, size, 54);
    y -= gap;
  }

  function pair(label, value, size) {
    text(label, size, 54);
    const shown = pdfEscape(value);
    const width = shown.length * size * 0.52;
    text(value, size, Math.max(280, 558 - width));
    y -= size + 8;
  }

  function rule() {
    commands.push('0.91 0.88 0.83 RG');
    commands.push(`54 ${y + 4} m 558 ${y + 4} l S`);
    commands.push('0 0 0 RG');
    y -= 12;
  }

  line('Texas Wealth Builders', 18, 24);
  line('Borrower statement', 13, 18);
  line(statementDate(generatedAt), 11, 16);
  rule();
  line(borrower.name || 'Borrower', 12, 16);
  if (address) line(address, 11, 15);
  line(`Note ${note.noteId || ''}`, 11, 18);

  line('Account', 12, 18);
  pair('Current principal', money(state.currentPrincipalBalance), 11);
  pair('Monthly payment', money(terms.monthlyPayment), 11);
  pair('Interest rate', terms.interestRateDisplay || '', 11);
  pair('Next due', state.nextPaymentDueDate ? shortDate(state.nextPaymentDueDate) : 'None', 11);
  pair('Amount due', money(amountDue && amountDue.total), 11);
  y -= 6;

  line('Amount due', 12, 18);
  const allocations = (amountDue && amountDue.paymentSplit && amountDue.paymentSplit.allocations) || [];
  if (!allocations.length || !(amountDue && amountDue.total > 0)) {
    line('Nothing is due right now.', 11, 16);
  } else {
    allocations.forEach((item) => {
      const label = `${monthLabel(item.month)} payment`;
      const late = item.lateFee > 0 ? ` (includes ${money(item.lateFee)} late fee)` : '';
      pair(`${label}${late}`, money(item.total != null ? item.total : item.amount), 11);
    });
    pair('Total due', money(amountDue.total), 12);
  }
  y -= 6;

  line('Recent payments', 12, 18);
  if (!payments || !payments.length) {
    line('No payments posted yet.', 11, 16);
  } else {
    payments.slice(0, 12).forEach((payment) => {
      if (y < 64) return;
      const label = `${shortDate(payment.date)}   ${money(payment.amount)}   ${payment.method || 'Payment'}`;
      pair(label, payment.confirmationId || '', 10);
    });
  }

  y = Math.max(y - 8, 48);
  line('This statement is a copy of the note on the date above.', 9, 12);

  const stream = `${commands.join('\n')}\n`;
  return buildPdf(stream);
}

module.exports = { statementPdf, pdfEscape, monthLabel };
