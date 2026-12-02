'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

function sameSecret(left, right) {
  const a = crypto.createHash('sha256').update(String(left), 'utf8').digest();
  const b = crypto.createHash('sha256').update(String(right), 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function adminUser(login, password, adminLogin, adminPassword) {
  const expected = String(adminLogin || '').trim().toLowerCase();
  const typed = String(login || '').trim().toLowerCase();
  if (!expected || !adminPassword || typed !== expected || !sameSecret(password, adminPassword)) return null;
  return { role: 'admin', phone: null };
}

test('admin sign-in is separate from the borrower phone and password', () => {
  assert.equal(adminUser('twb-admin', 'staff-secret', 'twb-admin', 'staff-secret').role, 'admin');
  assert.equal(adminUser('TWB-ADMIN', 'staff-secret', 'twb-admin', 'staff-secret').role, 'admin');
  assert.equal(adminUser('9563633095', 'staff-secret', 'twb-admin', 'staff-secret'), null);
  assert.equal(adminUser('twb-admin', 'borrower-password', 'twb-admin', 'staff-secret'), null);
  assert.equal(adminUser('twb-admin', 'staff-secret', 'twb-admin', ''), null);
});
