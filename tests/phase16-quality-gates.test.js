const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);

const app = require('../app');
const User = require('../models/User');
const Company = require('../models/Company');
const Membership = require('../models/Membership');
const { signToken } = require('../middleware/auth');

const TEST_DB_URI = process.env.TEST_MONGODB_URI ||
  `mongodb://127.0.0.1:27017/freight_crm_phase16_test_${process.pid}`;

let server;
let baseUrl;
let tokenA;
let companyA;
let companyB;

describe('Phase 16 — Quality, Observability, Security Headers & Release Gates', () => {
  before(async () => {
    await mongoose.connect(TEST_DB_URI);
    await new Promise((resolve) => {
      server = app.listen(0, () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });

    const userA = await User.create({
      name: 'QA Gate User',
      email: `qa16-${Date.now()}@example.com`,
      passwordHash: 'hashed-password',
      role: 'broker_owner',
      isActive: true,
    });
    companyA = await Company.create({
      name: 'QA Company A',
      slug: `qaa-${Date.now()}`,
      type: 'brokerage',
      status: 'active',
      owner: userA._id,
    });
    companyB = await Company.create({
      name: 'QA Company B',
      slug: `qab-${Date.now()}`,
      type: 'brokerage',
      status: 'active',
      owner: userA._id,
    });
    await Membership.create({ user: userA._id, company: companyA._id, role: 'broker_owner', isActive: true });
    tokenA = signToken(userA);
  });

  after(async () => {
    if (server) { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); }
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('verifies health, readiness, metrics, tracing headers, security headers, and cross-tenant isolation', async () => {
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
    assert.ok(health.headers.get('x-request-id'));
    assert.ok(health.headers.get('x-content-type-options'));

    const ready = await fetch(`${baseUrl}/api/health/ready`);
    assert.equal(ready.status, 200);
    const readyBody = await ready.json();
    assert.equal(readyBody.ready, true);

    // Concurrent load smoke check
    const burst = await Promise.all(
      Array.from({ length: 15 }, () => fetch(`${baseUrl}/api/health`))
    );
    assert.ok(burst.every((r) => r.status === 200));

    const metricsRes = await fetch(`${baseUrl}/api/health/metrics`);
    assert.equal(metricsRes.status, 200);
    const metricsBody = await metricsRes.json();
    assert.ok(metricsBody.metrics.totalRequests >= 17);
    assert.equal(metricsBody.metrics.errorRatePct, 0);

    // Cross-tenant contract enforcement across Phase 10-15 endpoints
    const crossChecks = [
      '/api/admin/config',
      '/api/adapters/health',
      '/api/ai/models/metrics',
      '/api/finance/aging',
      '/api/tms/dispatch-board',
    ];
    for (const path of crossChecks) {
      const r = await fetch(`${baseUrl}${path}`, {
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'X-Company-Id': String(companyB._id),
        },
      });
      assert.equal(r.status, 403, `Expected 403 cross-tenant denial on ${path}, got ${r.status}`);
    }
  });
});
