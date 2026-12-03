const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const mongoose = require('mongoose');
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);

const app = require('../app');
const User = require('../models/User');
const Company = require('../models/Company');
const Membership = require('../models/Membership');
const { signToken } = require('../middleware/auth');

const TEST_DB_URI = process.env.TEST_MONGODB_URI ||
  `mongodb://127.0.0.1:27017/freight_crm_phase14_test_${process.pid}`;

let server;
let baseUrl;
let mockServer;
let mockBaseUrl;
let mockBehavior = 'ok';
let mockCallCount = 0;
let user;
let company;
let token;

const api = async (method, urlPath, { headers: extra = {}, body } = {}) => {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Company-Id': String(company._id), ...extra };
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

describe('Phase 14 — Real External Integrations E2E', () => {
  before(async () => {
    process.env.ALLOW_INSECURE_LOCAL_ADAPTER_IN_TEST = 'true';
    await mongoose.connect(TEST_DB_URI);

    await new Promise((resolve) => {
      mockServer = http.createServer((req, res) => {
        mockCallCount += 1;
        if (mockBehavior === 'fail_once' && mockCallCount === 1) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'transient' }));
        }
        if (mockBehavior === 'always_fail') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'outage' }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          verified: true,
          sourceTimestamp: '2026-11-30T12:00:00.000Z',
          receivedAuth: req.headers.authorization || null,
        }));
      });
      mockServer.listen(0, () => {
        mockBaseUrl = `http://127.0.0.1:${mockServer.address().port}`;
        resolve();
      });
    });

    await new Promise((resolve) => {
      server = app.listen(0, () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });

    user = await User.create({
      name: 'Integrations Admin',
      email: `int14-${Date.now()}@example.com`,
      passwordHash: 'hashed-password',
      role: 'broker_owner',
      isActive: true,
    });
    company = await Company.create({
      name: 'Integrations Co',
      slug: `intco-${Date.now()}`,
      type: 'brokerage',
      status: 'active',
      owner: user._id,
    });
    await Membership.create({ user: user._id, company: company._id, role: 'broker_owner', isActive: true });
    token = signToken(user);
  });

  after(async () => {
    delete process.env.ALLOW_INSECURE_LOCAL_ADAPTER_IN_TEST;
    if (server) { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); }
    if (mockServer) { mockServer.closeAllConnections?.(); await new Promise((r) => mockServer.close(r)); }
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('encrypts credentials, retries transient 503, enforces idempotency, and trips circuit breaker on outage', async () => {
    // 1. Configure FMCSA with real mock endpoint & encrypted API key
    const cfgRes = await api('PUT', '/api/adapters/fmcsa/config', {
      body: {
        providerName: 'fmcsa_live',
        baseUrl: mockBaseUrl,
        enabled: true,
        timeoutMs: 2000,
        maxRetries: 2,
        failureThreshold: 2,
        credentials: { apiKey: 'super-secret-fmcsa-key-9999' },
      },
    });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.data.config.configured, true);
    assert.ok(!JSON.stringify(cfgRes.data).includes('super-secret-fmcsa-key-9999'), 'Plaintext secret must never leak');
    assert.ok(cfgRes.data.config.credentialMask.includes('9999'));

    // 2. Retry transient 503 on idempotent GET -> succeeds on 2nd attempt + idempotency key
    mockBehavior = 'fail_once';
    mockCallCount = 0;
    const exec1 = await api('POST', '/api/adapters/fmcsa/execute', {
      headers: { 'Idempotency-Key': 'idem-key-1' },
      body: { payload: { method: 'GET', dotNumber: '123456' } },
    });
    assert.equal(exec1.status, 200);
    assert.equal(exec1.data.simulated, false);
    assert.equal(exec1.data.sourceTimestamp, '2026-11-30T12:00:00.000Z');
    assert.equal(mockCallCount, 2);

    // 3. Idempotent replay does not hit mock server again
    const execReplay = await api('POST', '/api/adapters/fmcsa/execute', {
      headers: { 'Idempotency-Key': 'idem-key-1' },
      body: { payload: { method: 'GET', dotNumber: '123456' } },
    });
    assert.equal(execReplay.status, 200);
    assert.equal(execReplay.data.idempotentReplay, true);
    assert.equal(mockCallCount, 2);

    // 4. Outage trips circuit breaker after 2 failures
    mockBehavior = 'always_fail';
    const fail1 = await api('POST', '/api/adapters/fmcsa/execute', { body: { payload: { dotNumber: '111' } } });
    assert.equal(fail1.status, 503);
    const fail2 = await api('POST', '/api/adapters/fmcsa/execute', { body: { payload: { dotNumber: '222' } } });
    assert.equal(fail2.status, 503);

    const callsBeforeCircuit = mockCallCount;
    const circuitBlocked = await api('POST', '/api/adapters/fmcsa/execute', { body: { payload: { dotNumber: '333' } } });
    assert.equal(circuitBlocked.status, 503);
    assert.equal(circuitBlocked.data.code, 'CIRCUIT_OPEN');
    assert.equal(mockCallCount, callsBeforeCircuit, 'Circuit OPEN must block upstream call');

    // 5. Reset circuit & verify health endpoint
    mockBehavior = 'ok';
    await api('PUT', '/api/adapters/fmcsa/config', { body: { resetCircuit: true } });
    const testRes = await api('POST', '/api/adapters/fmcsa/test');
    assert.equal(testRes.status, 200);
    assert.equal(testRes.data.status, 'healthy');
  });
});
