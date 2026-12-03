const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const speakeasy = require('speakeasy');
const app = require('../app');
const User = require('../models/User');
const Company = require('../models/Company');
const Membership = require('../models/Membership');
const Customer = require('../models/Customer');
const Invoice = require('../models/Invoice');
const { signToken } = require('../middleware/auth');
const { dropTestDatabase } = require('./helpers/testDb');

const TEST_DB_URI = process.env.TEST_MONGODB_URI ||
  'mongodb://127.0.0.1:27017/freight_crm_phase34_test_' + process.pid;

let server;
let baseUrl;
let ownerA, viewerA, ownerB, standaloneUser;
let tokenOwnerA, tokenViewerA, tokenOwnerB, tokenStandalone;
let companyA, companyB;
let customerA;

const api = async (method, path, { token, companyId, body } = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (companyId) headers['X-Company-Id'] = String(companyId);
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
};

before(async () => {
  if (mongoose.connection.readyState !== 0) await mongoose.connection.close();
  await mongoose.connect(TEST_DB_URI, { autoIndex: false });
  await Promise.all([User.createIndexes(), Company.createIndexes(), Membership.createIndexes()]);

  const passHash = await User.hashPassword('SecurePass123!');
  ownerA = await User.create({ name: 'Owner A', email: 'p34-ownera@test.local', passwordHash: passHash, role: 'broker_owner' });
  viewerA = await User.create({ name: 'Viewer A', email: 'p34-viewera@test.local', passwordHash: passHash, role: 'viewer' });
  ownerB = await User.create({ name: 'Owner B', email: 'p34-ownerb@test.local', passwordHash: passHash, role: 'broker_owner' });
  standaloneUser = await User.create({ name: 'Solo User', email: 'p34-solo@test.local', passwordHash: passHash, role: 'broker' });

  tokenOwnerA = signToken(ownerA);
  tokenViewerA = signToken(viewerA);
  tokenOwnerB = signToken(ownerB);
  tokenStandalone = signToken(standaloneUser);

  companyA = await Company.create({ name: 'P34 Co A', slug: 'p34-a-' + Date.now(), type: 'brokerage', status: 'active', owner: ownerA._id });
  companyB = await Company.create({ name: 'P34 Co B', slug: 'p34-b-' + Date.now(), type: 'brokerage', status: 'active', owner: ownerB._id });

  await Membership.create({ user: ownerA._id, company: companyA._id, role: 'broker_owner', isActive: true });
  await Membership.create({ user: viewerA._id, company: companyA._id, role: 'viewer', isActive: true });
  await Membership.create({ user: ownerB._id, company: companyB._id, role: 'broker_owner', isActive: true });

  customerA = await Customer.create({
    company: companyA._id, name: 'Cust A', type: 'shipper', status: 'active', isDemoData: false
  });

  await new Promise((resolve) => {
    server = app.listen(0, () => { baseUrl = `http://localhost:${server.address().port}`; resolve(); });
  });
});

after(async () => {
  if (server) {
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await dropTestDatabase(TEST_DB_URI, mongoose.connection.name);
});

describe('Phase 3 & 4 Security, RBAC, MFA & Account Lifecycle', () => {
  it('enforces RBAC permissions on financial and CRM mutations', async () => {
    const viewerCreateCust = await api('POST', '/api/crm/customers', {
      token: tokenViewerA,
      companyId: companyA._id,
      body: { name: 'Blocked Cust', type: 'shipper' },
    });
    assert.equal(viewerCreateCust.status, 403);
    assert.equal(viewerCreateCust.data.code, 'FORBIDDEN_PERMISSION');

    const viewerCreateInv = await api('POST', '/api/invoices', {
      token: tokenViewerA,
      companyId: companyA._id,
      body: { customer: customerA._id, lineItems: [{ description: 'Freight', quantity: 1, unitPrice: 100 }] },
    });
    assert.equal(viewerCreateInv.status, 403);
    assert.equal(viewerCreateInv.data.code, 'FORBIDDEN_PERMISSION');

    const ownerCreateInv = await api('POST', '/api/invoices', {
      token: tokenOwnerA,
      companyId: companyA._id,
      body: { customer: customerA._id, lineItems: [{ description: 'Freight', quantity: 1, unitPrice: 1500 }] },
    });
    assert.equal(ownerCreateInv.status, 201);
    const invId = ownerCreateInv.data.invoice._id || ownerCreateInv.data.invoice.id;

    // Cross-tenant invoice read denied
    const crossInv = await api('GET', `/api/invoices/${invId}`, {
      token: tokenOwnerB,
      companyId: companyB._id,
    });
    assert.ok([403, 404].includes(crossInv.status));
  });

  it('blocks writes for suspended companies while preserving read access', async () => {
    await Company.findByIdAndUpdate(companyB._id, { status: 'suspended' });
    const blockedWrite = await api('POST', '/api/crm/customers', {
      token: tokenOwnerB,
      companyId: companyB._id,
      body: { name: 'Suspended Co Cust', type: 'shipper' },
    });
    assert.equal(blockedWrite.status, 403);
    assert.equal(blockedWrite.data.code, 'COMPANY_STATUS_FORBIDDEN');

    const allowedRead = await api('GET', '/api/crm/customers', {
      token: tokenOwnerB,
      companyId: companyB._id,
    });
    assert.equal(allowedRead.status, 200);
    await Company.findByIdAndUpdate(companyB._id, { status: 'active' });
  });

  it('enforces company-wide MFA policy once configured', async () => {
    const policyRes = await api('PATCH', `/api/companies/${companyA._id}/security-settings`, {
      token: tokenOwnerA,
      companyId: companyA._id,
      body: { requireMfa: true },
    });
    assert.equal(policyRes.status, 200);
    assert.equal(policyRes.data.securitySettings.requireMfa, true);

    // Unverified MFA token rejected on company-scoped endpoint
    const rejected = await api('GET', '/api/crm/customers', {
      token: tokenOwnerA,
      companyId: companyA._id,
    });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.data.code, 'MFA_REQUIRED_BY_COMPANY');

    // Setup and confirm MFA for ownerA
    const setup = await api('POST', '/api/auth/mfa/setup', { token: tokenOwnerA });
    assert.equal(setup.status, 200);
    const totpCode = speakeasy.totp({ secret: setup.data.secret, encoding: 'base32' });
    const confirm = await api('POST', '/api/auth/mfa/confirm', {
      token: tokenOwnerA,
      body: { code: totpCode },
    });
    assert.equal(confirm.status, 200);

    // Login triggers MFA challenge, verify returns MFA-verified session token
    const loginRes = await api('POST', '/api/auth/login', {
      body: { email: 'p34-ownera@test.local', password: 'SecurePass123!', companyId: String(companyA._id) },
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.data.requiresMfa, true);
    assert.ok(loginRes.data.sessionId);

    // Use a backup code for the immediate login challenge (same 30s TOTP step is blocked against replay)
    const verifyRes = await api('POST', '/api/auth/mfa/verify', {
      body: { sessionId: loginRes.data.sessionId, code: setup.data.backupCodes[0], method: 'backup_code' },
    });
    assert.equal(verifyRes.status, 200);
    const mfaToken = verifyRes.data.accessToken;
    assert.ok(mfaToken);

    const allowed = await api('GET', '/api/crm/customers', {
      token: mfaToken,
      companyId: companyA._id,
    });
    assert.equal(allowed.status, 200);

    // Revoking session immediately invalidates the access token
    const logoutRes = await api('POST', '/api/auth/logout', {
      token: mfaToken,
      body: { allSessions: false },
    });
    assert.equal(logoutRes.status, 200);

    const afterRevoke = await api('GET', '/api/auth/me', { token: mfaToken });
    assert.equal(afterRevoke.status, 401);
    assert.equal(afterRevoke.data.code, 'SESSION_REVOKED');
  });

  it('supports sanitized account data export and sole-owner-safe account deletion', async () => {
    const exp = await api('GET', '/api/auth/account/export', { token: tokenOwnerA });
    assert.equal(exp.status, 200);
    assert.equal(exp.data.account.email, 'p34-ownera@test.local');
    assert.equal(exp.data.account.passwordHash, undefined);
    assert.equal(exp.data.account.mfaSecret, undefined);
    assert.ok(Array.isArray(exp.data.memberships));

    // Sole owner of companyA with active viewerA cannot delete account yet
    const blockedDel = await api('POST', '/api/auth/account/delete', {
      token: tokenOwnerA,
      body: { password: 'SecurePass123!', confirm: true },
    });
    assert.equal(blockedDel.status, 409);
    assert.equal(blockedDel.data.code, 'SOLE_OWNER_CANNOT_DELETE');

    // Standalone user can export and delete account
    const delSolo = await api('DELETE', '/api/auth/account', {
      token: tokenStandalone,
      body: { password: 'SecurePass123!', confirm: true },
    });
    assert.equal(delSolo.status, 200);
    assert.equal(delSolo.data.success, true);

    const loginAfter = await api('POST', '/api/auth/login', {
      body: { email: 'p34-solo@test.local', password: 'SecurePass123!' },
    });
    assert.ok([401, 403].includes(loginAfter.status));
  });
});
