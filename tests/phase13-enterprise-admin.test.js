const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);

const app = require('../app');
const User = require('../models/User');
const Company = require('../models/Company');
const Membership = require('../models/Membership');
const Session = require('../models/Session');
const { signToken } = require('../middleware/auth');
const { dropTestDatabase } = require('./helpers/testDb');

const TEST_DB_URI = process.env.TEST_MONGODB_URI ||
  `mongodb://127.0.0.1:27017/freight_crm_phase13_test_${process.pid}`;

let server;
let baseUrl;
let adminUser;
let otherUser;
let companyA;
let companyB;
let tokenA;
let tokenB;

const api = async (method, urlPath, { token, companyId, body } = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (companyId) headers['X-Company-Id'] = String(companyId);
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, text };
};

describe('Phase 13 — Enterprise Administration E2E', () => {
  before(async () => {
    await mongoose.connect(TEST_DB_URI);
    await new Promise((resolve) => {
      server = app.listen(0, () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });

    adminUser = await User.create({
      name: 'Enterprise Admin',
      email: `admin13-${Date.now()}@example.com`,
      passwordHash: 'hashed-password',
      role: 'broker_owner',
      isActive: true,
    });
    otherUser = await User.create({
      name: 'Other Tenant Admin',
      email: `other13-${Date.now()}@example.com`,
      passwordHash: 'hashed-password',
      role: 'broker_owner',
      isActive: true,
    });

    companyA = await Company.create({
      name: 'Enterprise Alpha',
      slug: `alpha-${Date.now()}`,
      type: 'brokerage',
      status: 'pending',
      owner: adminUser._id,
    });
    companyB = await Company.create({
      name: 'Enterprise Beta',
      slug: `beta-${Date.now()}`,
      type: 'brokerage',
      status: 'active',
      owner: otherUser._id,
    });

    await Membership.create({ user: adminUser._id, company: companyA._id, role: 'broker_owner', isActive: true });
    await Membership.create({ user: otherUser._id, company: companyB._id, role: 'broker_owner', isActive: true });

    tokenA = signToken(adminUser);
    tokenB = signToken(otherUser);
  });

  after(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('manages config, custom roles, sessions, retention, audit export, usage, onboarding & offboarding', async () => {
    // 1. Complete onboarding
    const onboardRes = await api('POST', '/api/admin/onboarding', {
      token: tokenA,
      companyId: companyA._id,
      body: { branding: { primaryColor: '#10B981', supportEmail: 'ops@alpha.test' } },
    });
    assert.equal(onboardRes.status, 200);
    assert.equal(onboardRes.data.config.status, 'active');
    assert.equal(onboardRes.data.config.branding.primaryColor, '#10B981');

    // 2. Update feature flags & approval rules
    const flagRes = await api('PATCH', '/api/admin/config/featureFlags', {
      token: tokenA,
      companyId: companyA._id,
      body: { ai_rate_advisor: true },
    });
    assert.equal(flagRes.status, 200);
    assert.equal(flagRes.data.config.featureFlags.ai_rate_advisor, true);

    const approvalRes = await api('PATCH', '/api/admin/config/approvalRules', {
      token: tokenA,
      companyId: companyA._id,
      body: { highValueLoadThreshold: 30000, requireDualApprovalAbove: 75000 },
    });
    assert.equal(approvalRes.status, 200);
    assert.equal(approvalRes.data.config.approvalRules.highValueLoadThreshold, 30000);

    // 3. Custom RBAC role creation & deletion
    const badRole = await api('POST', '/api/admin/roles', {
      token: tokenA,
      companyId: companyA._id,
      body: { name: 'Bad Role', permissions: ['NON_EXISTENT_PERM'] },
    });
    assert.equal(badRole.status, 400);

    const roleRes = await api('POST', '/api/admin/roles', {
      token: tokenA,
      companyId: companyA._id,
      body: { name: 'Regional Lead', description: 'Manages regional loads', permissions: ['VIEW_LOADS', 'EDIT_LOAD'] },
    });
    assert.equal(roleRes.status, 201);
    const roleId = roleRes.data.role.id;

    const listRoles = await api('GET', '/api/admin/roles', { token: tokenA, companyId: companyA._id });
    assert.equal(listRoles.status, 200);
    assert.equal(listRoles.data.roles.length, 1);

    // 4. Session management & revocation
    const session = await Session.create({
      user: adminUser._id,
      company: companyA._id,
      deviceId: `dev-${Date.now()}`,
      tokenFamily: `fam-${Date.now()}`,
      refreshTokenHash: `hash-${Date.now()}`,
      expiresAt: new Date(Date.now() + 3600_000),
      ipAddress: '127.0.0.1',
    });
    const sessList = await api('GET', '/api/admin/sessions', { token: tokenA, companyId: companyA._id });
    assert.equal(sessList.status, 200);
    assert.ok(sessList.data.sessions.some((s) => s.id === String(session._id)));

    const revokeRes = await api('DELETE', `/api/admin/sessions/${session._id}`, { token: tokenA, companyId: companyA._id });
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.data.revoked, true);

    // 5. Retention dry-run & Usage summary
    const retRes = await api('POST', '/api/admin/retention/run', {
      token: tokenA,
      companyId: companyA._id,
      body: { dryRun: true },
    });
    assert.equal(retRes.status, 200);
    assert.equal(retRes.data.result.dryRun, true);

    const usageRes = await api('GET', '/api/admin/usage', { token: tokenA, companyId: companyA._id });
    assert.equal(usageRes.status, 200);
    assert.equal(usageRes.data.usage.activeUsers, 1);

    // 6. Audit search & CSV export
    const csvRes = await api('GET', '/api/admin/audit-logs?format=csv', { token: tokenA, companyId: companyA._id });
    assert.equal(csvRes.status, 200);
    assert.ok(csvRes.text.includes('TENANT_ONBOARDED'));

    // 7. Cross-tenant isolation: tokenB cannot access companyA
    const crossRes = await api('GET', '/api/admin/config', { token: tokenB, companyId: companyA._id });
    assert.equal(crossRes.status, 403);

    // 8. Delete custom role & offboard tenant
    const delRole = await api('DELETE', `/api/admin/roles/${roleId}`, { token: tokenA, companyId: companyA._id });
    assert.equal(delRole.status, 200);

    const offboardRes = await api('POST', '/api/admin/offboarding', {
      token: tokenA,
      companyId: companyA._id,
      body: { reason: 'E2E test cleanup' },
    });
    assert.equal(offboardRes.status, 200);
    assert.equal(offboardRes.data.status, 'suspended');
  });
});
