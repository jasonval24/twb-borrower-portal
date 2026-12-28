'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { lookupLoanStatus, NOT_FOUND_MESSAGE } = require('../services/loan-status');
const { createApp } = require('../server');

const TOKEN = 'test-agent-token';
const DATA_FILES = ['note.json', 'payments.json', 'amortization.json', 'ach-intents.json'];
const FOUND_KEYS = [
  'found',
  'asOf',
  'amountDue',
  'principalBalance',
  'minimumPayment',
  'lateFeesDue',
  'nextDueDate',
  'monthlyPayment',
  'paymentStatus',
];
const PAYMENT_KEYS = [
  'lastPaymentDate',
  'lastPaymentAmount',
  'lastPaymentPosting',
  'bankDraftPending',
  'pendingDraftAmount',
];

process.env.AGENT_API_TOKEN = TOKEN;

function dataHash() {
  const hash = crypto.createHash('sha256');
  for (const name of DATA_FILES) {
    hash.update(fs.readFileSync(path.join(__dirname, '..', 'data', name)));
  }
  return hash.digest('hex');
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function mcpRequest(port, { token, body, accept, cookie, method = 'POST' }) {
  const headers = { 'content-type': 'application/json' };
  if (accept !== undefined) headers.accept = accept;
  else headers.accept = 'application/json, text/event-stream';
  if (token !== undefined) headers.authorization = token;
  if (cookie) headers.cookie = cookie;
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method,
    headers,
    body: method === 'GET' || method === 'HEAD' ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, json };
}

function callTool(identifier) {
  return {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'get_loan_status', arguments: { identifier } },
  };
}

function payloadOf(response) {
  assert.equal(response.status, 200, response.text);
  const result = response.json && response.json.result;
  assert.ok(result, response.text);
  assert.equal(result.isError, undefined);
  const text = result.content && result.content[0] && result.content[0].text;
  assert.equal(text, JSON.stringify(result.structuredContent));
  return result.structuredContent;
}

test('phone numbers and the note number resolve to the same whitelisted status', () => {
  const store = require('../services/store');
  const now = new Date(2026, 11, 8, 15, 0, 0);
  const note = store.getNote();
  const due = store.computeAmountDue(note, now);
  const choices = store.paymentChoices(due);
  const canonical = lookupLoanStatus('9563633095', { store, now });

  assert.equal(canonical.found, true);
  assert.deepEqual(Object.keys(canonical), FOUND_KEYS);
  assert.deepEqual(Object.keys(canonical.paymentStatus), PAYMENT_KEYS);
  assert.equal(canonical.asOf, due.asOf);
  assert.equal(canonical.amountDue, choices.balance);
  assert.equal(canonical.minimumPayment, choices.minimum);
  assert.equal(canonical.lateFeesDue, choices.lateFees);
  assert.equal(canonical.monthlyPayment, choices.monthly);
  assert.equal(canonical.minimumPayment, store.money(canonical.monthlyPayment + canonical.lateFeesDue));
  assert.equal(canonical.principalBalance, store.money(note.state.currentPrincipalBalance));
  assert.equal(canonical.nextDueDate, note.state.nextPaymentDueDate);
  assert.deepEqual(canonical.paymentStatus, {
    lastPaymentDate: '2026-10-02',
    lastPaymentAmount: 612.28,
    lastPaymentPosting: 'posted',
    bankDraftPending: false,
    pendingDraftAmount: null,
  });

  for (const identifier of [
    '(956) 363-3095',
    '+19563633095',
    '+1 (956) 363-3095',
    '1-956-363-3095',
    '956.363.3095',
    'NOTE-MURILLO-405-HABANERO',
    ' note-murillo-405-habanero ',
  ]) {
    assert.deepEqual(lookupLoanStatus(identifier, { store, now }), canonical, identifier);
  }
});

test('an unknown phone or note number returns no loan data', () => {
  const now = new Date(2026, 11, 8, 15, 0, 0);
  for (const identifier of ['9565550100', 'NOTE-OTHER', '405 Habanero', 'Jorge Murillo', '', '956363309']) {
    assert.deepEqual(lookupLoanStatus(identifier, { now }), {
      found: false,
      message: NOT_FOUND_MESSAGE,
    });
  }
});

test('a pending bank draft is reported without ledger or processor fields', () => {
  const money = (n) => Math.round(Number(n) * 100) / 100;
  const status = lookupLoanStatus('5551112222', {
    now: new Date(2026, 11, 8, 15, 0, 0),
    store: {
      getNote: () => ({
        noteId: 'NOTE-1',
        borrower: { phone: '(555) 111-2222' },
        state: { currentPrincipalBalance: 1000, nextPaymentDueDate: '2026-12-01' },
      }),
      computeAmountDue: () => ({
        total: 100,
        lateFees: 0,
        onTimePayment: 100,
        asOf: '2026-12-08T15:00:00.000Z',
      }),
      paymentChoices: (due) => ({
        monthly: due.onTimePayment,
        lateFees: due.lateFees,
        minimum: due.onTimePayment,
        balance: due.total,
      }),
      recentPayments: () => [
        {
          date: '2026-11-01',
          amount: 100,
          principal: 40,
          interest: 60,
          qboStatus: 'pending',
          qboTxnId: 'je-999',
          confirmationId: 'SECRET-CONFIRMATION',
          method: 'ACH bank transfer',
        },
      ],
      getOpenAchIntent: () => ({
        amount: 100,
        createdAt: '2026-12-02T18:00:00.000Z',
        status: 'PENDING',
        squarePaymentId: 'sq-secret',
        accountHolderName: 'Should Not Leak',
        snapshot: { interest: 12 },
      }),
      money,
    },
  });

  assert.deepEqual(status, {
    found: true,
    asOf: '2026-12-08T15:00:00.000Z',
    amountDue: 100,
    principalBalance: 1000,
    minimumPayment: 100,
    lateFeesDue: 0,
    nextDueDate: '2026-12-01',
    monthlyPayment: 100,
    paymentStatus: {
      lastPaymentDate: '2026-11-01',
      lastPaymentAmount: 100,
      lastPaymentPosting: 'posted',
      bankDraftPending: true,
      pendingDraftAmount: 100,
    },
  });
  const encoded = JSON.stringify(status).toLowerCase();
  for (const secret of ['secret', 'qbo', 'square', 'interest', 'should not leak', 'je-999']) {
    assert.equal(encoded.includes(secret), false, secret);
  }
});

test('an open draft with no posted payment is pending', () => {
  const money = (n) => Math.round(Number(n) * 100) / 100;
  const status = lookupLoanStatus('NOTE-1', {
    store: {
      getNote: () => ({
        noteId: 'NOTE-1',
        borrower: { phone: '5551112222' },
        state: { currentPrincipalBalance: 10, nextPaymentDueDate: null },
      }),
      computeAmountDue: () => ({ total: 0, lateFees: 0, onTimePayment: 50, asOf: '2026-12-08T00:00:00.000Z' }),
      paymentChoices: () => ({ monthly: 50, lateFees: 0, minimum: 50, balance: 0 }),
      recentPayments: () => [],
      getOpenAchIntent: () => ({ amount: 50, createdAt: '2026-12-03T12:30:00.000Z' }),
      money,
    },
  });
  assert.equal(status.paymentStatus.lastPaymentPosting, 'pending');
  assert.equal(status.paymentStatus.bankDraftPending, true);
  assert.equal(status.paymentStatus.lastPaymentDate, '2026-12-03');
  assert.equal(status.paymentStatus.lastPaymentAmount, 50);
  assert.equal(status.nextDueDate, null);
});

test('a late-evening Central draft reports the Chicago submission date', () => {
  const money = (n) => Math.round(Number(n) * 100) / 100;
  const status = lookupLoanStatus('NOTE-1', {
    store: {
      getNote: () => ({
        noteId: 'NOTE-1',
        borrower: { phone: '5551112222' },
        state: { currentPrincipalBalance: 10, nextPaymentDueDate: null },
      }),
      computeAmountDue: () => ({ total: 0, lateFees: 0, onTimePayment: 50, asOf: '2026-12-08T00:00:00.000Z' }),
      paymentChoices: () => ({ monthly: 50, lateFees: 0, minimum: 50, balance: 0 }),
      recentPayments: () => [],
      getOpenAchIntent: () => ({ amount: 50, createdAt: '2026-12-03T02:24:45Z' }),
      money,
    },
  });
  assert.equal(status.paymentStatus.lastPaymentPosting, 'pending');
  assert.equal(status.paymentStatus.lastPaymentDate, '2026-12-02');
});

test('lookup calls only the read helpers', () => {
  const real = require('../services/store');
  const calls = [];
  const data = new Proxy(real, {
    get(target, prop, receiver) {
      if (typeof prop === 'string') calls.push(prop);
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const status = lookupLoanStatus('+19563633095', { store: data, now: new Date(2026, 11, 8, 15, 0, 0) });
  assert.equal(status.found, true);
  const allowed = new Set([
    'getNote',
    'computeAmountDue',
    'paymentChoices',
    'recentPayments',
    'getOpenAchIntent',
    'money',
  ]);
  assert.deepEqual([...new Set(calls.filter((name) => !allowed.has(name)))], []);
});

test('the agent route rejects missing, wrong, and unset tokens', async () => {
  const app = createApp();
  const names = app._router.stack.map((layer) => ({
    name: layer.name,
    route: layer.regexp ? String(layer.regexp) : '',
  }));
  const mcp = names.findIndex((layer) => layer.route.includes('\\/mcp'));
  const session = names.findIndex((layer) => layer.name === 'session');
  assert.ok(mcp >= 0, JSON.stringify(names));
  assert.ok(session > mcp, JSON.stringify(names));

  const server = await listen(app);
  const port = server.address().port;
  try {
    const missing = await mcpRequest(port, { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    assert.equal(missing.status, 401);
    assert.deepEqual(missing.json, { error: 'Unauthorized' });
    assert.equal(missing.headers.get('set-cookie'), null);

    const wrong = await mcpRequest(port, {
      token: 'Bearer wrong-token',
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.headers.get('set-cookie'), null);

    const shortToken = await mcpRequest(port, {
      token: 'Bearer x',
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    assert.equal(shortToken.status, 401);

    const longToken = await mcpRequest(port, {
      token: `Bearer ${'a'.repeat(200)}`,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    assert.equal(longToken.status, 401);

    const basic = await mcpRequest(port, {
      token: `Basic ${TOKEN}`,
      cookie: 'twb.sid=borrower-session',
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    assert.equal(basic.status, 401);

    const query = await fetch(`http://127.0.0.1:${port}/mcp?access_token=${TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(query.status, 401);

    const previous = process.env.AGENT_API_TOKEN;
    try {
      delete process.env.AGENT_API_TOKEN;
      const closed = await mcpRequest(port, {
        token: `Bearer ${TOKEN}`,
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
      assert.equal(closed.status, 401);
      process.env.AGENT_API_TOKEN = '   ';
      const blank = await mcpRequest(port, {
        token: 'Bearer    ',
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
      assert.equal(blank.status, 401);
    } finally {
      process.env.AGENT_API_TOKEN = previous;
    }
  } finally {
    await close(server);
  }
});

test('the tool returns the seed loan and does not write the ledger', async () => {
  const before = dataHash();
  const app = createApp();
  const server = await listen(app);
  const port = server.address().port;
  try {
    const listed = await mcpRequest(port, {
      token: `Bearer ${TOKEN}`,
      body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    });
    assert.equal(listed.status, 200);
    assert.equal(listed.headers.get('set-cookie'), null);
    const tools = listed.json.result.tools;
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ['get_loan_status']
    );
    assert.equal(tools[0].annotations.readOnlyHint, true);
    assert.equal(tools[0].annotations.destructiveHint, false);
    assert.equal(tools[0].inputSchema.required.includes('identifier'), true);
    assert.equal(Object.keys(tools[0].inputSchema.properties).join(','), 'identifier');

    const started = Date.now();
    const called = await mcpRequest(port, {
      token: `bearer ${TOKEN}`,
      accept: 'application/json',
      body: callTool('(956) 363-3095'),
    });
    const status = payloadOf(called);
    assert.equal(status.found, true);
    assert.deepEqual(Object.keys(status), FOUND_KEYS);
    assert.deepEqual(Object.keys(status.paymentStatus), PAYMENT_KEYS);
    assert.equal(status.monthlyPayment, 562.28);
    assert.equal(status.paymentStatus.lastPaymentDate, '2026-10-02');
    assert.equal(status.paymentStatus.lastPaymentAmount, 612.28);
    assert.equal(status.paymentStatus.lastPaymentPosting, 'posted');
    assert.equal(status.paymentStatus.bankDraftPending, false);
    assert.equal(status.nextDueDate, '2026-10-01');
    const asOf = Date.parse(status.asOf);
    assert.ok(asOf >= started - 2000 && asOf <= Date.now() + 2000);

    const note = require('../services/store').getNote();
    const encoded = JSON.stringify(status).toLowerCase();
    for (const secret of [
      note.borrower.name,
      note.borrower.email,
      note.property.address,
      note.terms.servicer,
      note.terms.interestRateDisplay,
      note.billing.notes,
      note.billing.qboCustomerName,
      'arias',
      'sn servicing',
      'settlement',
      'lien',
      '9563633095',
    ]) {
      assert.equal(encoded.includes(String(secret).toLowerCase()), false, secret);
    }

    const missed = await mcpRequest(port, {
      token: `Bearer ${TOKEN}`,
      body: callTool('9560000000'),
    });
    assert.deepEqual(payloadOf(missed), { found: false, message: NOT_FOUND_MESSAGE });

    const otherMethod = await mcpRequest(port, { token: `Bearer ${TOKEN}`, method: 'GET' });
    assert.equal(otherMethod.status, 405);
    assert.equal(otherMethod.headers.get('set-cookie'), null);

    const login = await fetch(`http://127.0.0.1:${port}/login`);
    assert.equal(login.status, 200);
    assert.match(await login.text(), /Sign in/);
  } finally {
    await close(server);
  }
  assert.equal(dataHash(), before);
});
