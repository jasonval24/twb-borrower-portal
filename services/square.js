'use strict';

const crypto = require('crypto');
const https = require('https');

const SQUARE_VERSION = '2026-01-22';
const ACH_LIMIT_CENTS = 5_000_000;

function environmentName() {
  const raw = String(process.env.SQUARE_ENVIRONMENT || 'production').trim().toLowerCase();
  return raw === 'sandbox' ? 'sandbox' : 'production';
}

function readConfig() {
  const environment = environmentName();
  const applicationId = String(process.env.SQUARE_APPLICATION_ID || '').trim();
  const locationId = String(process.env.SQUARE_LOCATION_ID || '').trim();
  const accessToken = String(process.env.SQUARE_ACCESS_TOKEN || '').trim();
  const webhookSignatureKey = String(process.env.SQUARE_WEBHOOK_SIGNATURE_KEY || '').trim();
  const webhookNotificationUrl = String(process.env.SQUARE_WEBHOOK_NOTIFICATION_URL || '').trim();
  const sandbox = environment === 'sandbox';
  return {
    environment,
    applicationId,
    locationId,
    accessToken,
    webhookSignatureKey,
    webhookNotificationUrl,
    apiHost: sandbox ? 'connect.squareupsandbox.com' : 'connect.squareup.com',
    webSdkUrl: sandbox
      ? 'https://sandbox.web.squarecdn.com/v1/square.js'
      : 'https://web.squarecdn.com/v1/square.js',
    ready: Boolean(
      applicationId && locationId && accessToken && webhookSignatureKey && webhookNotificationUrl
    ),
  };
}

function publicConfig() {
  const cfg = readConfig();
  return {
    environment: cfg.environment,
    applicationId: cfg.applicationId,
    locationId: cfg.locationId,
    webSdkUrl: cfg.webSdkUrl,
    ready: cfg.ready,
  };
}

function isConfigured() {
  return readConfig().ready;
}

function webhookConfig() {
  const cfg = readConfig();
  return {
    signatureKey: cfg.webhookSignatureKey,
    notificationUrl: cfg.webhookNotificationUrl,
  };
}

function toCents(dollars) {
  const n = Number(dollars);
  if (!Number.isFinite(n)) {
    const err = new Error('Amount is not a number.');
    err.code = 'BAD_AMOUNT';
    throw err;
  }
  const cents = Math.round((n + Number.EPSILON) * 100);
  if (cents <= 0) {
    const err = new Error('Amount must be greater than zero.');
    err.code = 'BAD_AMOUNT';
    throw err;
  }
  if (cents > ACH_LIMIT_CENTS) {
    const err = new Error('Amount is over the $50,000 bank-transfer limit.');
    err.code = 'ACH_LIMIT';
    throw err;
  }
  return cents;
}

function verifyWebhookSignature({ rawBody, signature, signatureKey, notificationUrl }) {
  if (!rawBody || !signature || !signatureKey || !notificationUrl) return false;
  const payload = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  const expected = crypto
    .createHmac('sha256', signatureKey)
    .update(notificationUrl + payload)
    .digest('base64');
  const actual = Buffer.from(String(signature));
  const wanted = Buffer.from(expected);
  if (actual.length !== wanted.length) return false;
  return crypto.timingSafeEqual(actual, wanted);
}

/**
 * What to do with a Square payment object for an ACH intent we created.
 * The note balance changes only on action "apply".
 */
function decideSettlement(intent, payment) {
  if (!intent || !payment) return { action: 'ignore' };
  if (intent.status === 'COMPLETED') return { action: 'noop' };
  const money = payment.amount_money || {};
  if (money.amount !== intent.amountCents || money.currency !== 'USD') {
    return { action: 'hold', reason: 'amount' };
  }
  const status = String(payment.status || '').toUpperCase();
  if (status === 'COMPLETED') return { action: 'apply' };
  if (status === 'FAILED' || status === 'CANCELED') return { action: 'fail' };
  if (status === 'PENDING' || status === 'APPROVED') return { action: 'pending' };
  return { action: 'ignore' };
}

function lateFeeCode(ym) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(ym || ''));
  if (!match) return '';
  const month = Number(match[2]);
  if (month < 1 || month > 12) return '';
  return match[1].slice(-2) + match[2];
}

function expandLateFeeCodes(value) {
  if (Array.isArray(value)) return value.filter((ym) => lateFeeCode(ym)).map((ym) => String(ym));
  const text = String(value || '');
  const months = [];
  for (let i = 0; i + 4 <= text.length; i += 4) {
    const code = text.slice(i, i + 4);
    if (!/^\d{4}$/.test(code)) continue;
    const month = Number(code.slice(2));
    if (month < 1 || month > 12) continue;
    months.push(`20${code.slice(0, 2)}-${code.slice(2)}`);
  }
  return months;
}

function lateFeeCodesForNote(snapshot) {
  const months = Array.isArray(snapshot.collectedLateFeeMonths) ? snapshot.collectedLateFeeMonths : [];
  const covered = new Set(snapshot.unpaidMonths || []);
  const uncovered = [];
  const rest = [];
  for (const ym of months) {
    const code = lateFeeCode(ym);
    if (!code) continue;
    if (covered.has(ym)) rest.push(code);
    else uncovered.push(code);
  }
  return uncovered.concat(rest).join('');
}

function encodeAchNote(intent) {
  const snapshot = intent.snapshot || {};
  const payload = {
    v: 1,
    noteId: intent.noteId,
    intentId: intent.id,
    next: snapshot.nextPaymentNumber,
    n: snapshot.catchUp,
    p: snapshot.principal,
    i: snapshot.interest,
    f: snapshot.lateFees,
    a: snapshot.amount,
    c: intent.amountCents,
    b: snapshot.lastBalance,
    d: snapshot.dueDate || null,
  };
  const codes = lateFeeCodesForNote(snapshot);
  const withFees = (feeCodes) => {
    const body = feeCodes ? { ...payload, lf: feeCodes } : payload;
    return `TWB1 ${JSON.stringify(body)}`;
  };
  let text = withFees(codes);
  if (text.length > 500 && codes) {
    let keep = 0;
    let limit = codes.length / 4;
    while (keep < limit) {
      const mid = Math.ceil((keep + limit) / 2);
      if (withFees(codes.slice(0, mid * 4)).length <= 500) keep = mid;
      else limit = mid - 1;
    }
    text = withFees(keep ? codes.slice(0, keep * 4) : '');
  }
  if (text.length > 500) {
    const err = new Error('Payment note is too long.');
    err.code = 'NOTE_TOO_LONG';
    throw err;
  }
  return text;
}

function decodeAchNote(payment) {
  const text = String((payment && payment.note) || '');
  if (!text.startsWith('TWB1 ')) return null;
  let payload;
  try {
    payload = JSON.parse(text.slice(5));
  } catch (_err) {
    return null;
  }
  if (!payload || payload.v !== 1 || !payload.noteId || !payload.intentId) return null;
  return {
    id: payload.intentId,
    noteId: payload.noteId,
    amount: payload.a,
    amountCents: payload.c,
    squarePaymentId: (payment && payment.id) || null,
    status: 'PENDING',
    snapshot: {
      nextPaymentNumber: payload.next,
      catchUp: payload.n,
      principal: payload.p,
      interest: payload.i,
      lateFees: payload.f,
      amount: payload.a,
      lastBalance: payload.b,
      dueDate: payload.d,
      paymentSplit: null,
      unpaidMonths: [],
      collectedLateFeeMonths: expandLateFeeCodes(payload.lf),
    },
  };
}

function planSettlementWrite({ paymentExists, noteAtSnapshot }) {
  if (paymentExists && noteAtSnapshot) return 'finish-note';
  if (paymentExists && !noteAtSnapshot) return 'already-applied';
  if (!paymentExists && noteAtSnapshot) return 'write-both';
  return 'schedule-moved';
}

function requestJson(cfg, method, apiPath, body) {
  const payload = body == null ? null : JSON.stringify(body);
  const headers = {
    Authorization: 'Bearer ' + cfg.accessToken,
    'Square-Version': SQUARE_VERSION,
  };
  if (payload != null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: cfg.apiHost,
        path: apiPath,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch (_err) {
            json = null;
          }
          resolve({ statusCode: res.statusCode, json });
        });
      }
    );
    req.setTimeout(20000, () => {
      req.destroy(new Error('Square timed out'));
    });
    req.on('error', reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

async function listRecentPayments() {
  const cfg = readConfig();
  if (!cfg.ready) return [];
  const begin = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
  const params = new URLSearchParams({
    begin_time: begin,
    location_id: cfg.locationId,
    sort_order: 'DESC',
    limit: '100',
  });
  let response;
  try {
    response = await requestJson(cfg, 'GET', '/v2/payments?' + params.toString(), null);
  } catch (err) {
    const wrapped = new Error('Square did not respond.');
    wrapped.code = 'SQUARE_UNAVAILABLE';
    wrapped.cause = err;
    throw wrapped;
  }
  if (!response.json || response.statusCode < 200 || response.statusCode >= 300) {
    const err = new Error('Could not list Square payments.');
    err.code = 'SQUARE_UNAVAILABLE';
    throw err;
  }
  return response.json.payments || [];
}

async function createAchPayment({ sourceId, amountDollars, idempotencyKey, referenceId, note }) {
  const cfg = readConfig();
  if (!cfg.ready) {
    const err = new Error('Square is not configured.');
    err.code = 'SQUARE_NOT_CONFIGURED';
    throw err;
  }
  const token = String(sourceId || '');
  if (!token.startsWith('bauth:')) {
    const err = new Error('Bank authorization is missing.');
    err.code = 'BAD_TOKEN';
    throw err;
  }
  const body = {
    source_id: token,
    idempotency_key: idempotencyKey,
    amount_money: { amount: toCents(amountDollars), currency: 'USD' },
    location_id: cfg.locationId,
    autocomplete: true,
    reference_id: String(referenceId).slice(0, 40),
    note: String(note || 'TWB note payment'),
    statement_description_identifier: 'TWBNOTE',
  };
  let response;
  try {
    response = await requestJson(cfg, 'POST', '/v2/payments', body);
  } catch (err) {
    const wrapped = new Error('Square did not respond.');
    wrapped.code = 'SQUARE_UNAVAILABLE';
    wrapped.cause = err;
    throw wrapped;
  }
  const payment = response.json && response.json.payment;
  if (response.statusCode >= 200 && response.statusCode < 300 && payment && payment.id) {
    return { ok: true, payment };
  }
  const first = response.json && response.json.errors && response.json.errors[0];
  return {
    ok: false,
    statusCode: response.statusCode || 0,
    code: (first && first.code) || null,
  };
}

module.exports = {
  publicConfig,
  isConfigured,
  webhookConfig,
  toCents,
  verifyWebhookSignature,
  decideSettlement,
  encodeAchNote,
  decodeAchNote,
  planSettlementWrite,
  listRecentPayments,
  createAchPayment,
};
