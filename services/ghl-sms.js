'use strict';

const GHL_MESSAGES_URL = 'https://services.leadconnectorhq.com/conversations/messages';
const GHL_VERSION = '2021-04-15';
const DEFAULT_FROM_NUMBER = '+19563001976';
const SERVICER = 'Texas Wealth Builders LLC';
const PORTAL = 'servicing.txwbllc.com';
const PHONE = '(956) 300-1976';
const SMS_TIMEOUT_MS = 8000;

const FLAG_BY_KIND = {
  submitted: 'smsSubmittedSentAt',
  cleared: 'smsClearedSentAt',
  failed: 'smsFailedSentAt',
};

let transport = defaultTransport;
const pendingJobs = new Set();
const inFlight = new Set();

function defaultTransport(url, options) {
  return fetch(url, options);
}

function setTransport(fn) {
  transport = typeof fn === 'function' ? fn : defaultTransport;
}

function apiToken() {
  return String(process.env.GHL_API_TOKEN || process.env.GHL_TWB_PIT_TOKEN || '').trim();
}

function fromNumber() {
  const configured = String(process.env.GHL_FROM_NUMBER || '').trim();
  if (configured) return configured;
  return apiToken() ? DEFAULT_FROM_NUMBER : '';
}

function contactIdFor(note) {
  const fromNote = String((note && note.borrower && note.borrower.ghlContactId) || '').trim();
  if (fromNote) return fromNote;
  return String(process.env.GHL_BORROWER_CONTACT_ID || '').trim();
}

function isConfigured(note) {
  return Boolean(apiToken() && contactIdFor(note) && fromNumber());
}

function money(amount) {
  return `$${Number(amount || 0).toFixed(2)}`;
}

function chicagoParts(iso) {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    month: '2-digit',
    day: '2-digit',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(date);
  const value = (type) => (parts.find((part) => part.type === type) || {}).value || '';
  return {
    date: `${value('month')}/${value('day')}/${value('year')}`,
    time: `${value('hour')}:${value('minute')} ${value('dayPeriod')}`,
  };
}

function chicagoDate(iso) {
  const parts = chicagoParts(iso);
  return parts ? parts.date : '';
}

function chicagoTime(iso) {
  const parts = chicagoParts(iso);
  return parts ? parts.time : '';
}

function confirmationId(intent) {
  return String((intent && (intent.squarePaymentId || intent.confirmationId || intent.id)) || '').trim();
}

function formatSms(kind, intent) {
  const amount = money(intent && intent.amount);
  const submittedAt = intent && intent.createdAt;
  const date = chicagoDate(submittedAt);
  const time = chicagoTime(submittedAt);
  const paymentId = confirmationId(intent);
  switch (kind) {
    case 'submitted':
      return (
        `${SERVICER}: Recibimos su pago por transferencia bancaria ACH de ${amount} el ${date} a las ${time} CT ` +
        `(Confirmación: ${paymentId}). El pago está en proceso y normalmente tarda de 2 a 3 días hábiles en acreditarse; ` +
        `su saldo se actualizará al completarse con la fecha en que lo envió. Consulte su cuenta en ${PORTAL} o envíe un mensaje de texto al ${PHONE} para preguntas o avisos de error.`
      );
    case 'cleared':
      return (
        `${SERVICER}: Su pago ACH de ${amount} enviado el ${date} ya se acreditó y quedó aplicado a su cuenta ` +
        `(Confirmación: ${paymentId}). Puede ver su saldo e historial actualizados en ${PORTAL} o enviar un mensaje de texto al ${PHONE} si tiene preguntas.`
      );
    case 'failed':
      return (
        `${SERVICER}: Su transferencia bancaria ACH de ${amount} enviada el ${date} no pudo completarse por su banco y no se aplicó a su cuenta. ` +
        `Puede volver a intentarlo en ${PORTAL} o enviar un mensaje de texto al ${PHONE}.`
      );
    default: {
      const exhaustive = kind;
      throw new Error(`Unknown SMS kind: ${exhaustive}`);
    }
  }
}

function kindForSettleStatus(status, intent) {
  if (status === 'pending') return ['submitted'];
  if (status === 'applied') return ['submitted', 'cleared'];
  if (status === 'failed') return ['failed'];
  if (status === 'noop' && intent) {
    if (intent.status === 'COMPLETED') return ['submitted', 'cleared'];
    if (intent.status === 'FAILED' || intent.status === 'CANCELED') return ['failed'];
    if (intent.status === 'PENDING') return ['submitted'];
  }
  return [];
}

async function sendSms({ contactId, message, from }) {
  const token = apiToken();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SMS_TIMEOUT_MS);
  try {
    const response = await transport(GHL_MESSAGES_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Version: GHL_VERSION,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        type: 'SMS',
        contactId,
        message,
        fromNumber: from,
      }),
      signal: controller.signal,
    });
    if (!response || response.ok === false || (response.status && (response.status < 200 || response.status >= 300))) {
      const err = new Error('GHL did not accept the SMS.');
      err.code = 'GHL_SMS_REJECTED';
      err.status = response && response.status;
      throw err;
    }
    return true;
  } finally {
    clearTimeout(timer);
  }
}

async function notifyIntent(store, intent, kind, note) {
  const flag = FLAG_BY_KIND[kind];
  if (!flag || !intent) return { sent: false, reason: 'skip' };
  const current =
    (typeof store.getAchIntents === 'function' ? store.getAchIntents() : []).find((item) => item.id === intent.id) ||
    intent;
  const key = `${current.id}:${kind}`;
  if (current[flag] || inFlight.has(key)) return { sent: false, reason: 'duplicate' };
  intent = current;
  const loan = note || store.getNote();
  if (!isConfigured(loan)) return { sent: false, reason: 'unconfigured' };

  inFlight.add(key);
  const message = formatSms(kind, intent);
  try {
    await sendSms({
      contactId: contactIdFor(loan),
      message,
      from: fromNumber(),
    });
    store.updateAchIntent(intent.id, { [flag]: new Date().toISOString() });
    return { sent: true, kind };
  } catch (err) {
    const detail = err && err.name === 'AbortError' ? 'timeout' : (err && (err.code || err.message)) || 'error';
    console.error('GHL SMS failed', kind, detail);
    return { sent: false, reason: 'error' };
  } finally {
    inFlight.delete(key);
  }
}

async function notifySettleOutcome(store, payment, outcome) {
  if (!store || !outcome) return [];
  const intents = typeof store.getAchIntents === 'function' ? store.getAchIntents() : [];
  const intent =
    intents.find(
      (item) =>
        (payment && payment.id && item.squarePaymentId === payment.id) ||
        (payment && payment.reference_id && item.id === payment.reference_id) ||
        (outcome.confirmationId && item.confirmationId === outcome.confirmationId)
    ) || null;
  if (!intent) return [];
  const kinds = kindForSettleStatus(outcome.status, intent);
  if (!kinds.length) return [];
  const note = store.getNote();
  const results = [];
  for (const kind of kinds) {
    const latest =
      (typeof store.getAchIntents === 'function' ? store.getAchIntents() : []).find((item) => item.id === intent.id) ||
      intent;
    results.push(await notifyIntent(store, latest, kind, note));
  }
  return results;
}

function scheduleSettleSms(store, payment, outcome) {
  const job = Promise.resolve()
    .then(() => notifySettleOutcome(store, payment, outcome))
    .catch((err) => {
      console.error('GHL SMS failed', (err && err.message) || 'error');
    })
    .finally(() => {
      pendingJobs.delete(job);
    });
  pendingJobs.add(job);
  return job;
}

async function flush() {
  await Promise.all([...pendingJobs]);
}

module.exports = {
  GHL_MESSAGES_URL,
  GHL_VERSION,
  DEFAULT_FROM_NUMBER,
  setTransport,
  apiToken,
  fromNumber,
  contactIdFor,
  isConfigured,
  formatSms,
  chicagoDate,
  chicagoTime,
  notifyIntent,
  notifySettleOutcome,
  scheduleSettleSms,
  flush,
  kindForSettleStatus,
};
