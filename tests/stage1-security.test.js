const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const speakeasy = require('speakeasy');
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);

const app = require('../app');
const User = require('../models/User');
const Company = require('../models/Company');
const Membership = require('../models/Membership');
const Session = require('../models/Session');
const Carrier = require('../models/Carrier');
const CarrierDocument = require('../models/CarrierDocument');
const { signToken, getJwtSecret } = require('../middleware/auth');
const { getEffectiveRole } = require('../services/rbac');
const { validateOutboundUrl, safeFetch } = require('../services/urlSafety');
const { getTrustedClientIp, normalizePath } = require('../middleware/rateLimiter');
const { validateEnv } = require('../config/env');
const authService = require('../services/authService');

const TEST_DB_URI = process.env.TEST_MONGODB_URI ||
  `mongodb://127.0.0.1:27017/freight_crm_stage1_test_${process.pid}`;

let server;
let baseUrl;
let userA;
let userB;
let viewerA;
let companyA;
let companyB;
let tokenA;
let tokenB;
let tokenViewerA;
let carrierA1;
let carrierA2;
let carrierB1;
let docA2;
let docB1;

const api = async (method, urlPath, { token, companyId, headers: extra = {}, body } = {}) => {
  const headers = { 'Content-Type': 'application/json', ...extra };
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
  return { status: res.status, data };
};

describe('Stage 1 Security Hardening Verification', () => {
  before(async () => {
    await mongoose.connect(TEST_DB_URI);
    await mongoose.connection.dropDatabase();
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });

    userA = await User.create({
      name: 'Owner A',
      email: `ownera_${process.pid}@test.local`,
      passwordHash: await User.hashPassword('StrongPass!1234'),
      role: 'broker_owner',
      emailVerified: true,
      status: 'active',
    });
    userB = await User.create({
      name: 'Owner B',
      email: `ownerb_${process.pid}@test.local`,
      passwordHash: await User.hashPassword('StrongPass!1234'),
      role: 'broker_owner',
      emailVerified: true,
      status: 'active',
    });
    viewerA = await User.create({
      name: 'Viewer A',
      email: `viewera_${process.pid}@test.local`,
      passwordHash: await User.hashPassword('StrongPass!1234'),
      role: 'viewer',
      emailVerified: true,
      status: 'active',
    });

    companyA = await Company.create({ name: 'Stage1 Alpha', slug: `s1a-${process.pid}`, type: 'brokerage', status: 'active', owner: userA._id });
    companyB = await Company.create({ name: 'Stage1 Beta', slug: `s1b-${process.pid}`, type: 'brokerage', status: 'active', owner: userB._id });

    await Membership.create({ user: userA._id, company: companyA._id, role: 'broker_owner', isActive: true });
    await Membership.create({ user: viewerA._id, company: companyA._id, role: 'viewer', isActive: true });
    await Membership.create({ user: userB._id, company: companyB._id, role: 'broker_owner', isActive: true });

    tokenA = signToken(userA);
    tokenB = signToken(userB);
    tokenViewerA = signToken(viewerA);

    carrierA1 = await Carrier.create({ company: companyA._id, legalName: 'A1 Trucking', dotNumber: `111${process.pid}`.slice(0, 8), mcNumber: `MC111${process.pid}`.slice(0, 8), authorityGrantDate: new Date() });
    carrierA2 = await Carrier.create({ company: companyA._id, legalName: 'A2 Trucking', dotNumber: `222${process.pid}`.slice(0, 8), mcNumber: `MC222${process.pid}`.slice(0, 8), authorityGrantDate: new Date() });
    carrierB1 = await Carrier.create({ company: companyB._id, legalName: 'B1 Trucking', dotNumber: `333${process.pid}`.slice(0, 8), mcNumber: `MC333${process.pid}`.slice(0, 8), authorityGrantDate: new Date() });

    docA2 = await CarrierDocument.create({
      company: companyA._id,
      carrier: carrierA2._id,
      documentType: 'W9',
      originalFilename: 'a2.pdf',
      storageKey: 'test/a2.pdf',
      mimeType: 'application/pdf',
      fileSize: 100,
      uploadedBy: userA._id,
    });
    docB1 = await CarrierDocument.create({
      company: companyB._id,
      carrier: carrierB1._id,
      documentType: 'W9',
      originalFilename: 'b1.pdf',
      storageKey: 'test/b1.pdf',
      mimeType: 'application/pdf',
      fileSize: 100,
      uploadedBy: userB._id,
    });
  });

  after(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

  it('1. Blocks SSRF URLs (http, loopback, metadata, private IP, DNS-to-private, non-GET/POST)', async () => {
    await assert.rejects(() => validateOutboundUrl('http://example.com'), /https/);
    await assert.rejects(() => validateOutboundUrl('https://127.0.0.1/admin'), /Blocked/);
    await assert.rejects(() => validateOutboundUrl('https://169.254.169.254/latest/meta-data/'), /Blocked/);
    await assert.rejects(() => validateOutboundUrl('https://10.0.0.5/internal'), /Blocked/);
    await assert.rejects(() => validateOutboundUrl('https://[::1]/'), /Blocked/);
    await assert.rejects(() => validateOutboundUrl('https://[fe80::1]/'), /Blocked/);
    await assert.rejects(() => validateOutboundUrl('https://[fc00::1]/'), /Blocked/);
    await assert.rejects(() => validateOutboundUrl('https://[::ffff:127.0.0.1]/'), /Blocked/);
    await assert.rejects(() => validateOutboundUrl('https://2130706433/'), /Blocked/);
    await assert.rejects(() => validateOutboundUrl('https://0177.0.0.1/'), /Blocked/);
    await assert.rejects(
      () => validateOutboundUrl('https://evil.test/', { lookupFn: async () => [{ address: '192.168.1.10', family: 4 }] }),
      /blocked IP/i
    );
    await assert.rejects(() => safeFetch('https://example.com', { method: 'DELETE' }), /not allowed/i);

    // Pinned IP & streaming 1 MB cap test with mock transport
    const { EventEmitter } = require('events');
    let observedPinnedIp = null;
    const fakeTransport = {
      request(opts, cb) {
        opts.lookup('rebind.example', {}, (_err, ip) => { observedPinnedIp = ip; });
        const req = new EventEmitter();
        req.write = () => {};
        req.end = () => {
          const res = new EventEmitter();
          res.statusCode = 200;
          res.headers = {};
          res.destroy = () => { res.destroyed = true; };
          cb(res);
          // Stream > 1 MB in two chunks
          res.emit('data', Buffer.alloc(600 * 1024));
          res.emit('data', Buffer.alloc(600 * 1024));
          res.emit('end');
        };
        return req;
      },
    };
    await assert.rejects(
      () => safeFetch('https://rebind.example/data', { method: 'GET' }, {
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: fakeTransport,
      }),
      /maximum allowed size/i
    );
    assert.equal(observedPinnedIp, '93.184.216.34');
  });

  it('2. Disables demo mode in production and prevents RBAC role fallback', async () => {
    assert.equal(getEffectiveRole({ isDemoMode: true, user: { role: 'platform_admin' } }), null);

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const res = await api('GET', '/api/carriers?demo=true', { headers: { 'x-demo-mode': 'true' } });
      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'DEMO_MODE_DISABLED');
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('3. Blocks self-service platform company creation, requires verified email, and stops /register token', async () => {
    const reg = await api('POST', '/api/auth/register', {
      body: { name: 'Unverified', email: `unv_${process.pid}@test.local`, password: 'Password!12345' },
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.data.token, undefined);

    const unverifiedUser = await User.findOne({ email: `unv_${process.pid}@test.local` });
    const unverifiedToken = signToken(unverifiedUser);

    const unverifiedCo = await api('POST', '/api/companies', {
      token: unverifiedToken,
      body: { name: 'Should Fail', type: 'brokerage' },
    });
    assert.equal(unverifiedCo.status, 403);
    assert.equal(unverifiedCo.data.code, 'EMAIL_VERIFICATION_REQUIRED');

    const platformCo = await api('POST', '/api/companies', {
      token: tokenA,
      body: { name: 'Platform Escalation', type: 'platform' },
    });
    assert.equal(platformCo.status, 403);
    assert.equal(platformCo.data.code, 'PLATFORM_COMPANY_FORBIDDEN');
  });

  it('4. Trusts X-Client-IP only with valid BFF secret and normalizes path keys', () => {
    const prevSecret = process.env.BFF_PROXY_SECRET;
    process.env.BFF_PROXY_SECRET = 'super_secret_bff_key_1234567890';
    try {
      const untrustedIp = getTrustedClientIp({
        ip: '10.1.1.1',
        headers: { 'x-client-ip': '203.0.113.9', 'x-bff-proxy-secret': 'wrong' },
      });
      assert.notEqual(untrustedIp, '203.0.113.9');

      const trustedIp = getTrustedClientIp({
        ip: '10.1.1.1',
        headers: { 'x-client-ip': '203.0.113.9', 'x-bff-proxy-secret': 'super_secret_bff_key_1234567890' },
      });
      assert.equal(trustedIp, '203.0.113.9');
      assert.equal(normalizePath({ baseUrl: '/api/carriers', path: `/${carrierA1._id}/documents` }), '/api/carriers/:id/documents');
    } finally {
      if (prevSecret === undefined) delete process.env.BFF_PROXY_SECRET;
      else process.env.BFF_PROXY_SECRET = prevSecret;
    }
  });

  it('5. Rejects placeholder secrets and validates production env fail-fast', () => {
    const prevEnv = process.env.NODE_ENV;
    const prevJwt = process.env.JWT_SECRET;
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = 'replace_with_a_real_secret_that_is_over_32_chars';
    try {
      assert.throws(() => getJwtSecret(), /placeholder/i);
      assert.throws(() => validateEnv(), /ENV_VALIDATION_FAILED|Invalid production/);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevJwt === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevJwt;
    }
  });

  it('6. Fixes Session enums, device ownership IDOR, token reuse detection, MFA encryption & replay, anti-enumeration', async () => {
    // Setup MFA on userA and verify encrypted at rest + replay blocked + refreshToken returned
    const setup = await authService.setupMfa({ userId: userA._id });
    assert.equal(setup.success, true);

    const freshUserA = await User.findById(userA._id).select('+mfaSecret');
    assert.ok(freshUserA.mfaSecret.startsWith('enc:v1:'), 'mfaSecret must be encrypted at rest');

    const totpCode = speakeasy.totp({ secret: setup.secret, encoding: 'base32' });
    const confirm = await authService.confirmMfaSetup({ userId: userA._id, code: totpCode });
    assert.equal(confirm.success, true);

    // Replay of same TOTP code must fail
    const replayConfirm = await authService.confirmMfaSetup({ userId: userA._id, code: totpCode });
    assert.equal(replayConfirm.success, false);
    assert.equal(replayConfirm.code, 'MFA_CODE_REPLAYED');

    // Session enums: backup_code + user_revoke + reuse detection
    const { session, refreshToken } = await Session.createSession({
      user: userA._id,
      company: companyA._id,
      deviceId: 'dev-1',
      mfaVerified: true,
      mfaMethod: 'backup_code',
    });
    assert.equal(session.mfaMethod, 'backup_code');

    // Cross-user trustDevice/untrustDevice IDOR blocked
    await assert.rejects(() => Session.trustDevice({ sessionId: session._id, trustedBy: userB._id }), /unauthorized/i);
    await assert.rejects(() => Session.untrustDevice({ sessionId: session._id, userId: userB._id }), /unauthorized/i);

    // Atomic rotation + reuse detection
    const rot1 = await Session.verifyAndRotate({ refreshToken });
    assert.equal(rot1.success, true);
    const reuse = await Session.verifyAndRotate({ refreshToken });
    assert.equal(reuse.success, false);
    assert.equal(reuse.code, 'TOKEN_REUSE_DETECTED');

    const revoked = await Session.findById(session._id);
    assert.ok(revoked.revokedAt, 'entire session must be revoked on token reuse');

    // Revoke with user_revoke enum works
    const { session: s2 } = await Session.createSession({ user: userA._id, deviceId: 'dev-2' });
    const revOk = await Session.revokeSession({ sessionId: s2._id, revokedBy: userA._id, revokedReason: 'user_revoke' });
    assert.equal(revOk, true);

    // Anti-enumeration on inactive user reset
    const suspendedUser = await User.create({
      name: 'Suspended',
      email: `susp_${process.pid}@test.local`,
      passwordHash: await User.hashPassword('StrongPass!1234'),
      status: 'suspended',
    });
    const resetRes = await authService.requestPasswordReset({ email: suspendedUser.email });
    assert.equal(resetRes.success, true);
    assert.equal(resetRes.code, undefined);
  });

  it('7. Enforces document permissions, 404 cross-tenant masking, carrier ownership, operator sanitization, and pagination cap', async () => {
    // Viewer cannot archive or verify documents (403 FORBIDDEN_PERMISSION)
    const forbidVerify = await api('POST', `/api/carriers/${carrierA1._id}/documents/${docA2._id}/verify`, {
      token: tokenViewerA,
      companyId: companyA._id,
      body: { status: 'VERIFIED' },
    });
    assert.equal(forbidVerify.status, 403);

    // Cross-tenant carrier/document returns 404 (never 403 existence disclosure)
    const crossList = await api('GET', `/api/carriers/${carrierB1._id}/documents`, {
      token: tokenA,
      companyId: companyA._id,
    });
    assert.equal(crossList.status, 404);

    const crossDoc = await api('GET', `/api/carriers/${carrierB1._id}/documents/${docB1._id}`, {
      token: tokenA,
      companyId: companyA._id,
    });
    assert.equal(crossDoc.status, 404);

    // Same-company doc belonging to Carrier A2 cannot be accessed via Carrier A1 URL
    const wrongCarrierDoc = await api('GET', `/api/carriers/${carrierA1._id}/documents/${docA2._id}`, {
      token: tokenA,
      companyId: companyA._id,
    });
    assert.equal(wrongCarrierDoc.status, 404);

    // Pagination cap (limit=500 -> capped at 100)
    const capped = await api('GET', `/api/carriers/${carrierA1._id}/documents?limit=500&page=0`, {
      token: tokenA,
      companyId: companyA._id,
    });
    assert.equal(capped.status, 200);
    assert.equal(capped.data.limit, 100);
    assert.equal(capped.data.page, 1);

    // NoSQL operator injection ignored/sanitized (documentType[$ne]=W9)
    const noSql = await api('GET', `/api/carriers/${carrierA2._id}/documents?documentType[$ne]=W9`, {
      token: tokenA,
      companyId: companyA._id,
    });
    assert.equal(noSql.status, 200);
  });

  it('8. Supports email verification flow, legacy user backfill, backward-compatible plaintext mfaSecret, and optional REDIS_URL', async () => {
    const emailService = require('../services/emailService');
    emailService.clearOutbox();

    const regEmail = `verify_${process.pid}@test.local`;
    const reg = await api('POST', '/api/auth/register', {
      body: { name: 'Verify Me', email: regEmail, password: 'Password!12345' },
    });
    assert.equal(reg.status, 201);

    const outbox = emailService.getOutbox();
    const verMail = outbox.find((m) => m.to === regEmail && m.category === 'email_verification');
    assert.ok(verMail && verMail.metadata?.token, 'verification email must be queued in outbox');

    const confirm = await api('POST', '/api/auth/email/verify/confirm', {
      body: { token: verMail.metadata.token },
    });
    assert.equal(confirm.status, 200);
    assert.equal(confirm.data.user.emailVerified, true);

    // Legacy user without emailVerified field is backfilled by initializeDatabaseState
    await User.collection.insertOne({
      name: 'Legacy User',
      email: `legacy_${process.pid}@test.local`,
      passwordHash: await User.hashPassword('StrongPass!1234'),
      role: 'broker',
      status: 'active',
    });
    await app.initializeDatabaseState();
    const migrated = await User.findOne({ email: `legacy_${process.pid}@test.local` });
    assert.equal(migrated.emailVerified, true);

    // Backward-compatible plaintext mfaSecret still verifies TOTP
    const plainSecret = speakeasy.generateSecret({ length: 20 }).base32;
    const legacyMfaUser = await User.create({
      name: 'Legacy MFA',
      email: `legacymfa_${process.pid}@test.local`,
      passwordHash: await User.hashPassword('StrongPass!1234'),
      mfaEnabled: true,
      mfaSecret: plainSecret,
      emailVerified: true,
      status: 'active',
    });
    const { session: mfaSess } = await Session.createSession({ user: legacyMfaUser._id, deviceId: 'leg-dev' });
    const code = speakeasy.totp({ secret: plainSecret, encoding: 'base32' });
    const mfaRes = await authService.verifyMfa({ sessionId: mfaSess._id, code, method: 'totp' });
    assert.equal(mfaRes.success, true);
    assert.ok(mfaRes.refreshToken);

    // config/env.js allows REDIS_URL to be omitted in production
    const saved = { ...process.env };
    try {
      process.env.NODE_ENV = 'production';
      process.env.MONGODB_URI = 'mongodb+srv://u:p@cluster.mongodb.net/db';
      process.env.JWT_SECRET = 'a_real_random_jwt_secret_value_over_32_characters_long';
      process.env.INTEGRATION_ENCRYPTION_KEY = 'a_real_random_enc_key_value_over_32_characters_long';
      process.env.CORS_ORIGIN = 'https://app.example.com';
      process.env.APP_BASE_URL = 'https://app.example.com';
      process.env.EMAIL_PROVIDER = 'gmail';
      process.env.GMAIL_CLIENT_ID = 'client-id';
      process.env.GMAIL_CLIENT_SECRET = 'client-secret';
      process.env.GMAIL_REFRESH_TOKEN = 'refresh-token';
      process.env.GMAIL_USER = 'freight@gmail.com';
      process.env.STORAGE_PROVIDER = 'gcs';
      process.env.GCS_PROJECT_ID = 'freight-proj';
      process.env.GCS_BUCKET = 'freight-docs';
      process.env.GCS_CLIENT_EMAIL = 'svc@freight-proj.iam.gserviceaccount.com';
      process.env.GCS_PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----';
      delete process.env.REDIS_URL;
      assert.equal(validateEnv().valid, true);
    } finally {
      process.env = saved;
    }
  });
});
