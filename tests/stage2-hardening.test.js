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
const IntegrationConfig = require('../models/IntegrationConfig');
const emailService = require('../services/emailService');
const realtimeEventService = require('../services/realtimeEventService');
const { signToken, getJwtSecret } = require('../middleware/auth');
const jwt = require('jsonwebtoken');

const TEST_DB_URI = process.env.TEST_MONGODB_URI ||
  `mongodb://127.0.0.1:27017/freight_crm_stage2_test_${process.pid}`;

let server;
let baseUrl;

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
  return { status: res.status, data };
};

describe('Stage 2 Backend Hardening & Isolation Tests', () => {
  let userA;
  let userB;
  let companyA;
  let companyB;
  let tokenA;
  let tokenB;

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
      name: 'Stage2 Owner A',
      email: `s2_a_${process.pid}@test.local`,
      passwordHash: await User.hashPassword('StrongPass!1234'),
      role: 'broker_owner',
      emailVerified: true,
      status: 'active',
    });
    userB = await User.create({
      name: 'Stage2 Owner B',
      email: `s2_b_${process.pid}@test.local`,
      passwordHash: await User.hashPassword('StrongPass!1234'),
      role: 'broker_owner',
      emailVerified: true,
      status: 'active',
    });

    companyA = await Company.create({
      name: 'Stage2 Brokerage A',
      slug: `stage2-a-${process.pid}`,
      type: 'brokerage',
      status: 'active',
      owner: userA._id,
    });
    companyB = await Company.create({
      name: 'Stage2 Brokerage B',
      slug: `stage2-b-${process.pid}`,
      type: 'brokerage',
      status: 'active',
      owner: userB._id,
    });

    await Membership.create({
      user: userA._id,
      company: companyA._id,
      role: 'broker_owner',
      isActive: true,
    });
    await Membership.create({
      user: userB._id,
      company: companyB._id,
      role: 'broker_owner',
      isActive: true,
    });

    tokenA = signToken(userA);
    tokenB = signToken(userB);
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('emailService throws in production when EMAIL_PROVIDER is missing or console', async () => {
    const prevEnv = process.env.NODE_ENV;
    const prevProvider = process.env.EMAIL_PROVIDER;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.EMAIL_PROVIDER;
      await assert.rejects(
        () => emailService.sendPasswordResetEmail({ to: 'a@b.com', name: 'A', resetToken: 'tok' }),
        /EMAIL_PROVIDER must be configured/
      );

      process.env.EMAIL_PROVIDER = 'console';
      await assert.rejects(
        () => emailService.sendPasswordResetEmail({ to: 'a@b.com', name: 'A', resetToken: 'tok' }),
        /EMAIL_PROVIDER must be configured/
      );
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevProvider === undefined) delete process.env.EMAIL_PROVIDER;
      else process.env.EMAIL_PROVIDER = prevProvider;
    }
  });

  it('adapter execute returns 503 NOT_CONFIGURED when enabled without baseUrl (no fake success)', async () => {
    await IntegrationConfig.create({
      company: companyA._id,
      adapterType: 'fmcsa',
      providerName: 'fmcsa-test',
      enabled: true,
      baseUrl: '',
    });

    const res = await api('POST', '/api/adapters/fmcsa/execute', {
      token: tokenA,
      companyId: companyA._id,
      body: { payload: { dotNumber: '12345' } },
    });

    assert.equal(res.status, 503);
    assert.equal(res.data.code, 'NOT_CONFIGURED');
  });

  it('adapter isolation: company B cannot use company A adapter config', async () => {
    const resB = await api('POST', '/api/adapters/fmcsa/execute', {
      token: tokenB,
      companyId: companyB._id,
      body: { payload: { dotNumber: '12345' } },
    });

    assert.equal(resB.status, 503);
    assert.equal(resB.data.code, 'NOT_CONFIGURED');
  });

  it('SSE enforces per-user connection cap (429 TOO_MANY_CONNECTIONS) and cleans up on close', () => {
    const cleanups = [];
    const makeMockRes = () => ({
      statusCode: 200,
      headers: {},
      body: null,
      setHeader(k, v) { this.headers[k] = v; },
      write() {},
      end() {},
      status(code) { this.statusCode = code; return this; },
      json(data) { this.body = data; return this; },
    });
    const makeMockReq = () => ({
      user: { id: String(userA._id) },
      headers: {},
      on() {},
    });

    try {
      for (let i = 0; i < realtimeEventService.MAX_CONNECTIONS_PER_USER; i++) {
        const res = makeMockRes();
        const cleanup = realtimeEventService.subscribe(companyA._id, res, makeMockReq());
        assert.ok(typeof cleanup === 'function');
        cleanups.push(cleanup);
      }

      const overflowRes = makeMockRes();
      const overflow = realtimeEventService.subscribe(companyA._id, overflowRes, makeMockReq());
      assert.equal(overflow, null);
      assert.equal(overflowRes.statusCode, 429);
      assert.equal(overflowRes.body.code, 'TOO_MANY_CONNECTIONS');
    } finally {
      cleanups.forEach((fn) => fn());
    }
    assert.equal(realtimeEventService.getUserConnectionCount(userA._id), 0);
  });

  it('SSE verifySubscriptionStillValid rejects revoked session or removed membership', async () => {
    const session = await Session.create({
      user: userA._id,
      company: companyA._id,
      deviceId: 'test-device-1',
      tokenFamily: 'test-family-1',
      refreshTokenHash: 'test-hash-1',
      expiresAt: new Date(Date.now() + 60_000),
    });
    const sessionToken = jwt.sign(
      { sub: String(userA._id), sessionId: String(session._id) },
      getJwtSecret(),
      { algorithm: 'HS256', expiresIn: '15m' }
    );

    assert.equal(
      await realtimeEventService.verifySubscriptionStillValid({
        userId: String(userA._id),
        companyId: String(companyA._id),
        token: sessionToken,
      }),
      true
    );

    // Cross-company check must fail
    assert.equal(
      await realtimeEventService.verifySubscriptionStillValid({
        userId: String(userA._id),
        companyId: String(companyB._id),
        token: sessionToken,
      }),
      false
    );

    // Revoked session must fail
    session.revokedAt = new Date();
    session.revokedReason = 'user_revoke';
    await session.save();

    assert.equal(
      await realtimeEventService.verifySubscriptionStillValid({
        userId: String(userA._id),
        companyId: String(companyA._id),
        token: sessionToken,
      }),
      false
    );
  });

  it('rate limiter middleware exports express-rate-limit middleware and normalizes paths', async () => {
    const { rateLimiter, normalizePath } = require('../middleware/rateLimiter');
    assert.equal(typeof rateLimiter, 'function');
    assert.equal(
      normalizePath({ baseUrl: '/api/loads', path: '/65a1b2c3d4e5f60718293a4b/assign' }),
      '/api/loads/:id/assign'
    );
  });
});
