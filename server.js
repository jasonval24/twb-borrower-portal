'use strict';

require('dotenv').config();

const crypto = require('crypto');
const path = require('path');
const express = require('express');
const session = require('express-session');
const store = require('./services/store');
const qbo = require('./services/qbo');
const square = require('./services/square');
const { createOAuthRouter } = require('./routes/oauth');
const { createAchRouter } = require('./routes/ach');
const { createMcpRouter } = require('./routes/mcp');
const { statementPdf, monthLabel } = require('./services/statement-pdf');
const { listBorrowerDocuments, resolveBorrowerDocument } = require('./services/borrower-documents');

const PORT = Number(process.env.PORT) || 3847;

const DEMO_PASSWORD = process.env.DEMO_BORROWER_PASSWORD || '';

function digitsOnly(value) {
  return String(value || '').replace(/\D/g, '');
}

function sameSecret(left, right) {
  const a = crypto.createHash('sha256').update(String(left), 'utf8').digest();
  const b = crypto.createHash('sha256').update(String(right), 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function adminUser(login, password) {
  const adminLogin = String(process.env.ADMIN_LOGIN || '').trim().toLowerCase();
  const adminPassword = String(process.env.ADMIN_PASSWORD || '');
  const typed = String(login || '').trim().toLowerCase();
  if (!adminLogin || !adminPassword || typed !== adminLogin || !sameSecret(password, adminPassword)) {
    return null;
  }
  return { role: 'admin', name: 'Texas Wealth Builders', phone: null, email: null };
}

function borrowerPhone() {
  const note = store.getNote();
  const fromNote = digitsOnly(note.borrower && note.borrower.phone);
  const fromEnv = digitsOnly(process.env.DEMO_BORROWER_PHONE);
  return fromNote || fromEnv;
}

function createApp() {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, 'views'));

  app.use(express.urlencoded({ extended: false }));
  // Before the borrower session, cookies, and the portal JSON parser.
  app.use('/mcp', createMcpRouter());
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        const webhookPath = req.originalUrl.split('?')[0];
        if (webhookPath === '/webhooks/square' || webhookPath === '/webhooks/square/production') {
          req.rawBody = Buffer.from(buf);
        }
      },
    })
  );
  app.use(express.static(path.join(__dirname, 'public')));
  app.use(
    session({
      name: 'twb.sid',
      secret: process.env.SESSION_SECRET || 'twb-dev-secret',
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        maxAge: 8 * 60 * 60 * 1000,
      },
    })
  );

  app.use((req, res, next) => {
    res.locals.demo = true;
    res.locals.user = req.session.user || null;
    res.locals.qboReady = qbo.isConfigured();
    res.locals.squareReady = square.isConfigured();
    res.locals.fmtMoney = (n) =>
      Number(n || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
    res.locals.fmtDate = (iso) => {
      if (!iso) return '—';
      const text = String(iso);
      if (text.includes('T') && Number.isNaN(new Date(text).getTime())) return '—';
      const ymd = text.includes('T') ? store.chicagoDate(text) : text.slice(0, 10);
      const [y, m, d] = String(ymd).split('-');
      if (!y || !m || !d) return '—';
      return `${m}/${d}/${y}`;
    };
    next();
  });

  function requireAuth(req, res, next) {
    if (!req.session.user) {
      if (req.path.startsWith('/api/')) {
        return res.status(401).json({ error: 'Sign in again to pay.' });
      }
      return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
    }
    next();
  }

  function renderPay(res, error, statusCode) {
    const note = store.getNote();
    const amountDue = store.computeAmountDue(note);
    const achConfig = square.publicConfig();
    const body = {
      title: 'Make a payment',
      note,
      amountDue,
      payments: store.recentPayments(12),
      paidThisMonth: store.hasPaidThisMonth(store.getPayments()),
      monthKey: store.monthKey(),
      error: error || null,
      openAch: store.getOpenAchIntent(note.noteId),
      paymentChoices: store.paymentChoices(amountDue),
      ach: {
        ready: achConfig.ready,
        applicationId: achConfig.applicationId,
        locationId: achConfig.locationId,
        webSdkUrl: achConfig.webSdkUrl,
        amount: amountDue.total.toFixed(2),
      },
    };
    if (statusCode) return res.status(statusCode).render('pay', body);
    return res.render('pay', body);
  }

  app.use(createOAuthRouter({ requireAuth }));

  app.get('/', (req, res) => {
    if (req.session.user) return res.redirect('/dashboard');
    return res.redirect('/login');
  });

  app.get('/login', (req, res) => {
    if (req.session.user) return res.redirect('/dashboard');
    const note = store.getNote();
    res.render('login', {
      title: 'Sign in',
      error: null,
      phone: note.borrower.phone || '',
    });
  });

  app.post('/login', (req, res) => {
    const phoneRaw = String(req.body.phone || '').trim();
    const phone = digitsOnly(phoneRaw);
    const password = String(req.body.password || '');
    const expectedPhone = borrowerPhone();
    const note = store.getNote();
    const admin = adminUser(phoneRaw, password);

    if (admin) {
      req.session.user = admin;
      const next = String(req.query.next || req.body.next || '/dashboard');
      const safeNext = next.startsWith('/') && !next.startsWith('//') ? next : '/dashboard';
      return res.redirect(safeNext);
    }

    if (!expectedPhone || !DEMO_PASSWORD) {
      return res.status(503).render('login', {
        title: 'Sign in',
        error: 'Borrower sign-in is not ready yet. Contact Texas Wealth Builders.',
        phone: phoneRaw,
      });
    }

    if (phone === expectedPhone && password === DEMO_PASSWORD) {
      req.session.user = {
        phone: expectedPhone,
        email: note.borrower.email || null,
        name: note.borrower.name,
      };
      const next = String(req.query.next || req.body.next || '/dashboard');
      const safeNext = next.startsWith('/') && !next.startsWith('//') ? next : '/dashboard';
      return res.redirect(safeNext);
    }
    res.status(401).render('login', {
      title: 'Sign in',
      error: 'Invalid cell phone or password.',
      phone: phoneRaw,
    });
  });

  app.post('/logout', (req, res) => {
    req.session.destroy(() => {
      res.clearCookie('twb.sid');
      res.redirect('/login');
    });
  });

  app.get('/dashboard', requireAuth, (req, res) => {
    const note = store.getNote();
    const payments = store.recentPayments(12);
    const paidThisMonth = store.hasPaidThisMonth(store.getPayments());
    const amountDue = store.computeAmountDue(note);
    res.render('dashboard', {
      title: 'Dashboard',
      note,
      payments,
      paidThisMonth,
      amountDue,
      monthKey: store.monthKey(),
      openAch: store.getOpenAchIntent(note.noteId),
      documents: listBorrowerDocuments(),
    });
  });

  app.get('/documents/:id', requireAuth, (req, res) => {
    const doc = resolveBorrowerDocument(req.params.id);
    if (!doc) {
      return res.status(404).render('error', {
        title: 'Document not found',
        message: 'That document is not available.',
      });
    }
    res.download(doc.filePath, doc.downloadName);
  });

  /** Amortization is independent of QBO — local schedule only. */
  app.get('/amortization', requireAuth, (req, res) => {
    const note = store.getNote();
    const amort = store.getAmortization();
    res.render('amortization', {
      title: 'Amortization schedule',
      note,
      amort,
    });
  });

  app.get('/pay', requireAuth, async (req, res) => {
    try {
      await store.reconcileAchFromSquare(store.getNote().noteId);
    } catch (err) {
      console.error('Square ACH reconcile failed', err.code || err.message);
    }
    renderPay(res);
  });

  app.use(createAchRouter({ store, square, requireAuth }));

  function statementContext() {
    const note = store.getNote();
    return {
      note,
      amountDue: store.computeAmountDue(note),
      payments: store.recentPayments(12),
      monthLabel,
      statementDate: new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Chicago',
        month: 'long',
        day: 'numeric',
        year: 'numeric',
      }).format(new Date()),
    };
  }

  app.get('/statement.pdf', requireAuth, (req, res) => {
    const ctx = statementContext();
    const pdf = statementPdf(ctx);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="borrower-statement.pdf"');
    res.send(pdf);
  });

  app.get('/statement', requireAuth, (req, res) => {
    res.render('statement', {
      title: 'Statement',
      ...statementContext(),
    });
  });

  app.get('/receipt/:id', requireAuth, (req, res) => {
    const payment = store.getPaymentByConfirmation(req.params.id);
    if (!payment) {
      return res.status(404).render('error', {
        title: 'Receipt not found',
        message: 'No payment found for that confirmation id.',
      });
    }
    const note = store.getNote();
    res.render('receipt', {
      title: 'Payment receipt',
      note,
      payment,
    });
  });

  app.get('/health', (_req, res) => {
    const status = qbo.connectionStatus();
    res.json({
      ok: true,
      service: 'twb-borrower-portal',
      noteId: store.getNote().noteId,
      qboConfigured: status.readyToPost,
      squareConfigured: square.isConfigured(),
      squareEnvironment: square.publicConfig().environment,
      qbo: {
        environment: status.environment,
        oauthAppReady: status.oauthAppReady,
        tokensPresent: status.tokensPresent,
        accountsMapped: status.accountsMapped,
        missing: status.missing,
      },
    });
  });

  app.use((req, res) => {
    res.status(404).render('error', {
      title: 'Not found',
      message: 'That page does not exist.',
    });
  });

  return app;
}

if (require.main === module) {
  if (store.reverseSandboxTestDraft()) {
    console.log('Removed the December 1 sandbox bank draft from the note and restored September.');
  }
  if (store.useBorrowerPhone()) {
    console.log('Borrower sign-in phone updated.');
  }
  if (store.useBorrowerGhlContactId()) {
    console.log('Borrower GoHighLevel contact id stored on the note.');
  }
  if (store.usePromissoryPaymentTerms()) {
    console.log('Base payment is $562.28. A $50 late fee applies more than 3 days after the due date.');
  }
  if (store.correctAchPaymentDates()) {
    console.log('ACH payment history now shows the date each bank draft was submitted.');
  }

  const app = createApp();
  app.listen(PORT, () => {
    console.log(`TWB Borrower Portal listening on http://localhost:${PORT}`);
    console.log(`Borrower login phone: ${borrowerPhone() || '(unset)'}`);
    console.log(`Admin login: ${process.env.ADMIN_LOGIN ? 'configured' : 'not set'}`);
    const status = qbo.connectionStatus();
    if (!square.isConfigured()) {
      console.log('Square: not configured — bank pay stays off until the application id, location id, access token, webhook URL, and webhook signature key are set');
    } else {
      console.log(`Square: ACH ready (${square.publicConfig().environment})`);
    }
    if (!status.readyToPost) {
      console.log(
        `QBO: not ready — settled bank drafts stay "Pending QuickBooks sync" (missing: ${
          status.missing.join(', ') || 'none'
        })`
      );
    }
  });
}

module.exports = { createApp };
