const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);

const app = require('../app');

const TEST_DB_URI = process.env.TEST_MONGODB_URI ||
  `mongodb://127.0.0.1:27017/freight_crm_stage3_test_${process.pid}`;

let server;
let baseUrl;

describe('Stage 3 Release Readiness Headers & Health Probes', () => {
  before(async () => {
    await mongoose.connect(TEST_DB_URI);
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('GET /api/health and /api/health/ready return 200 with security headers', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.equal(res.headers.get('x-xss-protection'), null);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');

    const readyRes = await fetch(`${baseUrl}/api/health/ready`);
    assert.equal(readyRes.status, 200);
    const body = await readyRes.json();
    assert.equal(body.ready, true);
  });

  it('sets HSTS in production and Cache-Control: no-store on API responses', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const res = await fetch(`${baseUrl}/api/loads`, {
        headers: { Authorization: 'Bearer invalid-test-token' },
      });
      assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains; preload');
      assert.equal(res.headers.get('cache-control'), 'no-store');
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });
});
