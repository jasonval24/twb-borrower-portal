'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { listBorrowerDocuments, resolveBorrowerDocument } = require('../services/borrower-documents');

test('the dashboard can link the signed deed and promissory note', () => {
  const docs = listBorrowerDocuments();
  assert.deepEqual(
    docs.map((doc) => doc.href),
    ['/documents/deed-of-trust', '/documents/promissory-note']
  );
  const dashboard = fs.readFileSync(require('path').join(__dirname, '..', 'views', 'dashboard.ejs'), 'utf8');
  assert.match(dashboard, /What you owe/);
  assert.match(dashboard, /doc\.href/);
  for (const doc of docs) {
    const file = resolveBorrowerDocument(doc.id);
    assert.ok(file);
    assert.equal(file.downloadName.endsWith('.pdf'), true);
    const header = fs.readFileSync(file.filePath).subarray(0, 5).toString();
    assert.equal(header, '%PDF-');
  }
  assert.equal(resolveBorrowerDocument('../note'), null);
  assert.equal(resolveBorrowerDocument('lien-report'), null);
  assert.equal(resolveBorrowerDocument('constructor'), null);
  assert.equal(resolveBorrowerDocument('toString'), null);
});
