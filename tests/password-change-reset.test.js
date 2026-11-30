const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const app = require('../app');
const { signToken } = require('../middleware/auth');
const emailService = require('../services/emailService');
const { dropTestDatabase } = require('./helpers/testDb');

const TEST_DB_URI = process.env.TEST_MONGODB_URI ||
  'mongodb://localhost:27017/freight_crm_password_test_' + process.pid;

const assertTestDatabase = () => {
  const name = mongoose.connection.name || '';
  assert.ok(name.includes('test'), 'Refusing cleanup: not a test database (got ' + name + ')');
};

let server;
let baseUrl;
let ownerId;
let ownerToken;
let companyA;

const insert = (model, doc) => mongoose.connection.collection(model).insertOne(doc);

before(async () => {
  emailService.clearOutbox();
  if (mongoose.connection.readyState !== 0) await mongoose.connection.close();
  await mongoose.connect(TEST_DB_URI);
  await mongoose.connection.asPromise();
  assertTestDatabase();

  const passHash = await (require('../models/User')).hashPassword('CurrentPass123!');
  const uRes = await insert('users', {
    name: 'Owner', email: 'pw-owner@test.local', passwordHash: passHash, role: 'broker_owner', status: 'active',
  });
  ownerId = uRes.insertedId;
  ownerToken = signToken({ _id: ownerId, email: 'pw-owner@test.local', role: 'broker_owner' });

  companyA = (await insert('companies', {
    name: 'Pass Co A', slug: 'pwa-' + Date.now(), type: 'brokerage', owner: ownerId,
  })).insertedId;

  await insert('memberships', { user: ownerId, company: companyA, role: 'broker_owner', isActive: true });

  await new Promise((resolve) => { server = app.listen(0, () => { baseUrl = `http://localhost:${server.address().port}`; resolve(); }); });
});

after(async () => {
  try {
    if (server) {
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  } catch {}
  assertTestDatabase();
  await dropTestDatabase(TEST_DB_URI, mongoose.connection.name);
});

const req = async (path, token, headers = {}) => {
  const h = { 'Content-Type': 'application/json', ...headers };
  delete h.body;
  if (token) h.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: h,
    body: JSON.stringify(headers.body || {}),
  });
  return { res, status: res.status, json: async () => await res.json() };
};

describe('Password Change / Reset', () => {
  it('1. Changes password with current password and refreshes session', async () => {
    const { status, json } = await req('/api/auth/password/change', ownerToken, {
      'X-Company-Id': String(companyA),
      body: { currentPassword: 'CurrentPass123!', newPassword: 'NewPass456!' },
    });
    assert.equal(status, 200);
    const body = await json();
    assert.equal(body.success, true);
    assert.equal(body.message, 'Password changed successfully');

    // Re-authenticate with the new password for subsequent authenticated checks
    const loginRes = await req('/api/auth/login', null, {
      body: { email: 'pw-owner@test.local', password: 'NewPass456!' },
    });
    assert.equal(loginRes.status, 200);
    const loginBody = await loginRes.json();
    ownerToken = loginBody.token || loginBody.accessToken;
    assert.ok(ownerToken);
  });

  it('2. Rejects wrong current password', async () => {
    const { status, json } = await req('/api/auth/password/change', ownerToken, {
      'X-Company-Id': String(companyA),
      body: { currentPassword: 'WrongPass!', newPassword: 'NewPass789!' },
    });
    assert.equal(status, 401);
    const body = await json();
    assert.equal(body.code, 'INVALID_PASSWORD');
  });

  it('3. Rejects new password same as current', async () => {
    const { status, json } = await req('/api/auth/password/change', ownerToken, {
      'X-Company-Id': String(companyA),
      body: { currentPassword: 'NewPass456!', newPassword: 'NewPass456!' },
    });
    assert.equal(status, 400);
    const body = await json();
    assert.equal(body.code, 'PASSWORD_UNCHANGED');
  });

  it('4. Rejects password too short', async () => {
    const { status, json } = await req('/api/auth/password/change', ownerToken, {
      'X-Company-Id': String(companyA),
      body: { currentPassword: 'NewPass456!', newPassword: 'short!' },
    });
    assert.equal(status, 400);
    const body = await json();
    assert.equal(body.code, 'PASSWORD_TOO_SHORT');
  });

  it('5. Issues reset token via email channel without exposing it in API response', async () => {
    emailService.clearOutbox();
    const { status, json } = await req('/api/auth/password/reset/request', null, {
      body: { email: 'pw-owner@test.local' },
    });
    assert.equal(status, 200);
    const body = await json();
    assert.equal(body.success, true);
    assert.equal(body.resetToken, undefined, 'API response must never leak reset token');

    const sent = emailService.getOutbox().find((m) => m.to === 'pw-owner@test.local' && m.category === 'password_reset');
    assert.ok(sent && sent.metadata?.token, 'Reset token must be delivered via email service');
    global.resetToken = sent.metadata.token;
  });

  it('6. Confirm reset with valid token (single-use enforced)', async () => {
    const token = global.resetToken;
    assert.ok(token, 'reset token should be set');
    const { status, json } = await req('/api/auth/password/reset/confirm', null, {
      body: { token, newPassword: 'ResetPass789!' },
    });
    assert.equal(status, 200);
    const body = await json();
    assert.equal(body.success, true);
    assert.equal(body.message, 'Password reset successfully');

    // Verify single-use enforcement
    const replay = await req('/api/auth/password/reset/confirm', null, {
      body: { token, newPassword: 'AnotherPass789!' },
    });
    assert.equal(replay.status, 400);
    const replayBody = await replay.json();
    assert.equal(replayBody.code, 'INVALID_RESET_TOKEN');
  });

  it('7. Rejects expired/invalid reset token', async () => {
    const { status, json } = await req('/api/auth/password/reset/confirm', null, {
      body: { token: 'invalidtoken123456789012345678901234', newPassword: 'NewPass456!' },
    });
    assert.equal(status, 400);
    const body = await json();
    assert.equal(body.code, 'INVALID_RESET_TOKEN');
  });

  it('8. Rejects reset without token', async () => {
    const { status, json } = await req('/api/auth/password/reset/confirm', null, {
      body: { newPassword: 'NewPass456!' },
    });
    assert.equal(status, 400);
    const body = await json();
    assert.equal(body.code, 'RESET_REQUIRED');
  });
});
