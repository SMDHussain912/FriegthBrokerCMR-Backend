const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);

const app = require('../app');
const User = require('../models/User');
const Company = require('../models/Company');
const Membership = require('../models/Membership');
const Carrier = require('../models/Carrier');
const Customer = require('../models/Customer');
const Load = require('../models/Load');
const { signToken } = require('../middleware/auth');

const TEST_DB_URI = process.env.TEST_MONGODB_URI ||
  `mongodb://127.0.0.1:27017/freight_crm_phase15_test_${process.pid}`;

let server;
let baseUrl;
let user;
let company;
let token;
let load;
let compliantCarrier;
let unapprovedCarrier;

const api = async (method, urlPath, { body } = {}) => {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'X-Company-Id': String(company._id),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
};

describe('Phase 15 — AI & Intelligent Freight Features E2E', () => {
  before(async () => {
    await mongoose.connect(TEST_DB_URI);
    await new Promise((resolve) => {
      server = app.listen(0, () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });

    user = await User.create({
      name: 'AI Ops User',
      email: `ai15-${Date.now()}@example.com`,
      passwordHash: 'hashed-password',
      role: 'broker_owner',
      isActive: true,
    });
    company = await Company.create({
      name: 'AI Freight Co',
      slug: `aico-${Date.now()}`,
      type: 'brokerage',
      status: 'active',
      owner: user._id,
    });
    await Membership.create({ user: user._id, company: company._id, role: 'broker_owner', isActive: true });
    token = signToken(user);

    const customer = await Customer.create({
      company: company._id,
      name: 'Acme Shippers',
      createdBy: user._id,
    });

    compliantCarrier = await Carrier.create({
      company: company._id,
      legalName: 'Compliant Hauling LLC',
      dotNumber: `DOT${Date.now()}1`,
      mcNumber: `MC${Date.now()}1`,
      authorityStatus: 'ACTIVE',
      authorityGrantDate: new Date('2020-01-01'),
      safetyRating: 'SATISFACTORY',
      overallStatus: 'PASS',
      equipment: [{ type: 'trailer', unitNumber: 'T1', status: 'active' }],
    });

    unapprovedCarrier = await Carrier.create({
      company: company._id,
      legalName: 'Unapproved Risky LLC',
      dotNumber: `DOT${Date.now()}2`,
      mcNumber: `MC${Date.now()}2`,
      authorityStatus: 'INACTIVE',
      authorityGrantDate: new Date('2023-01-01'),
      safetyRating: 'CONDITIONAL',
      overallStatus: 'NEEDS_REVIEW',
    });

    load = await Load.create({
      company: company._id,
      loadNumber: `LD-AI-${Date.now()}`,
      customer: customer._id,
      shipperName: 'Acme Shippers',
      commodity: 'Packaged Foods',
      declaredCargoValue: 50000,
      customerRate: 2400,
      carrierRate: 1900,
      equipmentType: 'DRY_VAN',
      origin: { city: 'Dallas', state: 'TX', zip: '75201' },
      destination: { city: 'Chicago', state: 'IL', zip: '60601', deliveryDate: new Date(Date.now() - 3600_000) },
      status: 'POSTED',
      createdBy: user._id,
    });
  });

  after(async () => {
    if (server) { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); }
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('produces explainable advisory-only AI outputs, enforces compliance guardrails, and logs human review', async () => {
    // 1. Carrier match excludes unapprovedCarrier and never auto-approves
    const matchRes = await api('POST', `/api/ai/carrier-match/${load._id}`);
    assert.equal(matchRes.status, 200);
    assert.equal(matchRes.data.advisory.advisoryOnly, true);
    assert.equal(matchRes.data.advisory.requiresHumanApproval, true);
    const ids = matchRes.data.advisory.recommendation.candidates.map((c) => c.carrierId);
    assert.ok(ids.includes(String(compliantCarrier._id)));
    assert.ok(!ids.includes(String(unapprovedCarrier._id)), 'Unapproved carrier must never be recommended');

    // 2. Carrier risk scoring
    const riskRes = await api('POST', `/api/ai/carrier-risk/${unapprovedCarrier._id}`);
    assert.equal(riskRes.status, 200);
    assert.equal(riskRes.data.advisory.recommendation.riskTier, 'HIGH');
    assert.equal(riskRes.data.advisory.recommendation.cannotAutoApprove, true);

    // 3. Rate & margin advisor
    const rateRes = await api('POST', '/api/ai/rate-recommendation', {
      body: { originState: 'TX', destinationState: 'IL', distanceMiles: 950, equipmentType: 'DRY_VAN' },
    });
    assert.equal(rateRes.status, 200);
    assert.ok(rateRes.data.advisory.recommendation.suggestedCustomerRate > rateRes.data.advisory.recommendation.suggestedCarrierPay);

    // 4. ETA risk prediction
    const etaRes = await api('POST', `/api/ai/eta-risk/${load._id}`);
    assert.equal(etaRes.status, 200);
    assert.equal(etaRes.data.advisory.recommendation.alertLevel, 'AT_RISK');

    // 5. Anomalies, Customer Profitability, NL Assistant
    const anomRes = await api('POST', '/api/ai/anomalies');
    assert.equal(anomRes.status, 200);

    const profRes = await api('POST', '/api/ai/customer-profitability');
    assert.equal(profRes.status, 200);
    assert.equal(profRes.data.advisory.recommendation.customers.length, 1);

    const nlRes = await api('POST', '/api/ai/assistant', { body: { question: 'How many unassigned loads?' } });
    assert.equal(nlRes.status, 200);
    assert.ok(nlRes.data.advisory.summary.includes('1 unassigned'));

    // 6. Human review & override + model metrics
    const reviewRes = await api('POST', `/api/ai/recommendations/${matchRes.data.advisory.id}/review`, {
      body: { action: 'overridden', overrideReason: 'Dispatcher chose preferred lane carrier' },
    });
    assert.equal(reviewRes.status, 200);
    assert.equal(reviewRes.data.recommendation.reviewStatus, 'overridden');

    const metricsRes = await api('GET', '/api/ai/models/metrics');
    assert.equal(metricsRes.status, 200);
    assert.equal(metricsRes.data.telemetry.overridden, 1);
  });
});
