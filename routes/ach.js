'use strict';

const express = require('express');

const HOLDER_NAME = /^[\p{L}][\p{L}\p{M} .'-]{1,79}$/u;

function createAchRouter({ store, square, requireAuth }) {
  const router = express.Router();

  router.post('/api/payments/ach', requireAuth, async (req, res) => {
    if (!square.isConfigured()) {
      return res.status(503).json({ error: 'Bank payments are not turned on yet.' });
    }

    const sourceId = String((req.body && req.body.sourceId) || '').trim();
    const accountHolderName = String((req.body && req.body.accountHolderName) || '').trim().replace(/\s+/g, ' ');
    const quotedAmount = String((req.body && req.body.amount) || '');
    const choice = String((req.body && req.body.choice) || '');
    const customAmount = req.body && req.body.customAmount;

    if (!HOLDER_NAME.test(accountHolderName)) {
      return res.status(400).json({ error: 'Enter the first and last name on the bank account.' });
    }
    if (!sourceId.startsWith('bauth:')) {
      return res.status(400).json({ error: 'Bank authorization is missing. Connect the bank account again.' });
    }

    const note = store.getNote();
    const due = store.computeAmountDue(note);
    let selection;
    try {
      selection = store.selectPayment(due, choice, choice === 'other' ? customAmount : quotedAmount);
    } catch (err) {
      const status = err.code === 'NOTHING_DUE' ? 400 : 422;
      return res.status(status).json({ error: err.message || 'Choose a payment amount.' });
    }
    if (quotedAmount !== selection.amount.toFixed(2)) {
      return res.status(409).json({ error: 'The amount due changed. Refresh this page before paying.' });
    }

    const open = store.getOpenAchIntent(note.noteId);
    if (open) {
      return res.status(409).json({
        error: 'A bank draft is already processing. The balance updates when it clears.',
      });
    }

    let recent;
    try {
      recent = await square.listRecentPayments();
    } catch (err) {
      console.error('Square ACH list failed', err.code || err.message);
      return res.status(503).json({
        error: 'Could not check for an existing bank draft. Nothing was charged.',
      });
    }
    const openRemote = recent.find((payment) => {
      const decoded = square.decodeAchNote(payment);
      if (!decoded || decoded.noteId !== note.noteId) return false;
      const status = String(payment.status || '').toUpperCase();
      if (status === 'FAILED' || status === 'CANCELED') return false;
      if (status === 'COMPLETED' && store.getPaymentByConfirmation(payment.id)) return false;
      return status === 'PENDING' || status === 'APPROVED' || status === 'COMPLETED';
    });
    if (openRemote) {
      let settled = { status: 'pending' };
      try {
        settled = store.settleAchFromSquare(openRemote);
      } catch (err) {
        console.error('Square ACH reconcile failed', err.message);
      }
      const cleared = settled.status === 'applied';
      return res.status(409).json({
        error: cleared
          ? 'That bank draft just cleared. Refresh this page before paying.'
          : 'A bank draft is already processing. The balance updates when it clears.',
      });
    }

    let intent;
    try {
      intent = store.createAchIntent({ note, due, accountHolderName, selection });
    } catch (err) {
      const status = err.code === 'ACH_OPEN' ? 409 : 400;
      return res.status(status).json({ error: err.message || 'This payment cannot be started.' });
    }

    let paymentNote;
    try {
      paymentNote = square.encodeAchNote(intent);
    } catch (err) {
      store.updateAchIntent(intent.id, {
        status: 'FAILED',
        failureMessage: 'The bank draft could not be prepared.',
      });
      console.error('Square ACH note failed', err.code || err.message);
      return res.status(400).json({ error: 'This payment could not be started. Nothing was charged.' });
    }

    let created;
    try {
      created = await square.createAchPayment({
        sourceId,
        amountDollars: selection.amount,
        idempotencyKey: intent.idempotencyKey,
        referenceId: intent.id,
        note: paymentNote,
      });
    } catch (err) {
      store.updateAchIntent(intent.id, {
        status: 'unknown',
        failureMessage: 'No response from Square.',
      });
      console.error('Square ACH request failed', err.code || err.message);
      return res.status(502).json({
        error: 'We could not confirm the bank draft. Do not try again yet. Contact Texas Wealth Builders.',
      });
    }

    if (!created.ok) {
      const declined = created.statusCode >= 400 && created.statusCode < 500;
      store.updateAchIntent(intent.id, {
        status: declined ? 'FAILED' : 'unknown',
        squareStatus: created.code,
        failureMessage: declined ? 'Square did not accept the bank draft.' : 'Square response was not confirmed.',
      });
      console.error('Square ACH create failed', created.statusCode, created.code);
      if (declined) {
        return res.status(402).json({
          error: 'The bank did not accept this draft. Nothing was charged. Try again.',
        });
      }
      return res.status(502).json({
        error: 'We could not confirm the bank draft. Do not try again yet. Contact Texas Wealth Builders.',
      });
    }

    store.updateAchIntent(intent.id, {
      status: 'PENDING',
      squarePaymentId: created.payment.id,
      squareStatus: created.payment.status || 'PENDING',
      ...(created.payment.created_at ? { createdAt: created.payment.created_at } : {}),
    });

    let settled;
    try {
      settled = store.settleAchFromSquare(created.payment);
    } catch (err) {
      console.error('Square ACH settle failed', err.message);
      return res.status(502).json({
        error: 'The bank draft started, and the note was not updated. Contact Texas Wealth Builders.',
      });
    }

    return res.json({
      ok: true,
      status: settled.status,
      amount: selection.amount,
    });
  });

  function receiveSquareWebhook(req, res) {
    const cfg = square.webhookConfig();
    const rawBody = req.rawBody || Buffer.alloc(0);
    const signature = req.get('x-square-hmacsha256-signature') || '';
    const valid = square.verifyWebhookSignature({
      rawBody,
      signature,
      signatureKey: cfg.signatureKey,
      notificationUrl: cfg.notificationUrl,
    });
    if (!valid) return res.status(403).json({ error: 'Invalid signature.' });

    let event;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch (_err) {
      return res.status(400).json({ error: 'Invalid JSON.' });
    }

    const type = event && event.type;
    if (type !== 'payment.updated' && type !== 'payment.created') {
      return res.json({ ok: true, ignored: true });
    }
    const payment = event.data && event.data.object && event.data.object.payment;
    if (!payment || !payment.id) return res.json({ ok: true, ignored: true });

    try {
      const settled = store.settleAchFromSquare(payment);
      return res.json({ ok: true, status: settled.status });
    } catch (err) {
      console.error('Square webhook settle failed', err.message);
      return res.status(500).json({ error: 'Could not record the bank draft.' });
    }
  }

  router.post('/webhooks/square', receiveSquareWebhook);
  router.post('/webhooks/square/production', receiveSquareWebhook);

  return router;
}

module.exports = { createAchRouter };
