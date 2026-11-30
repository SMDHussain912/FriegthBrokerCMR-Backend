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
const Load = require('../models/Load');
const Tender = require('../models/Tender');
const LoadTemplate = require('../models/LoadTemplate');
const Customer = require('../models/Customer');
const Quote = require('../models/Quote');
const Invoice = require('../models/Invoice');
const Payable = require('../models/Payable');
const NumberSequence = require('../models/NumberSequence');
const { signToken } = require('../middleware/auth');
const { dropTestDatabase } = require('./helpers/testDb');

const TEST_DB_URI = process.env.TEST_MONGODB_URI ||
  'mongodb://127.0.0.1:27017/freight_crm_phase7_test_' + process.pid;

let server;
let baseUrl;
let brokerUser, brokerToken;
let outsiderUser, outsiderToken;
let companyA, companyB;
let carrierA, carrierB;

const api = async (method, urlPath, { token, companyId, body, headers: extraHeaders = {} } = {}) => {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (companyId) headers['X-Company-Id'] = String(companyId);
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
};

before(async () => {
  if (mongoose.connection.readyState !== 0) await mongoose.connection.close();
  await mongoose.connect(TEST_DB_URI, { autoIndex: false, autoCreate: false });
  await Promise.all([
    User.createIndexes(),
    Company.createIndexes(),
    Membership.createIndexes(),
    Carrier.createIndexes(),
  ]);

  const passHash = await User.hashPassword('BrokerPass123!');
  brokerUser = await User.create({ name: 'Workflow Broker', email: 'p7-broker@test.local', passwordHash: passHash, role: 'broker' });
  outsiderUser = await User.create({ name: 'Outsider Broker', email: 'p7-outsider@test.local', passwordHash: passHash, role: 'broker' });

  brokerToken = signToken(brokerUser);
  outsiderToken = signToken(outsiderUser);

  companyA = await Company.create({ name: 'Phase 7 Logistics', slug: 'p7-a-' + Date.now(), type: 'brokerage', status: 'active', owner: brokerUser._id });
  companyB = await Company.create({ name: 'Competitor Logistics', slug: 'p7-b-' + Date.now(), type: 'brokerage', status: 'active', owner: outsiderUser._id });

  await Membership.create({ user: brokerUser._id, company: companyA._id, role: 'broker_owner', isActive: true });
  await Membership.create({ user: outsiderUser._id, company: companyB._id, role: 'broker_owner', isActive: true });

  const nextYear = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
  const lastYear = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);

  carrierA = await Carrier.create({
    company: companyA._id,
    dotNumber: '7700011',
    mcNumber: 'MC7700011',
    legalName: 'Phase 7 Reliable Transport LLC',
    authorityStatus: 'ACTIVE',
    authorityGrantDate: new Date('2020-01-01'),
    safetyRating: 'SATISFACTORY',
    equipment: [{ unitNumber: 'TRK-1', equipmentType: 'DRY_VAN', status: 'active' }],
    insurancePolicies: [
      {
        policyType: 'AUTO_LIABILITY',
        policyNumber: 'AL-7701',
        insuranceProvider: 'PROGRESSIVE',
        coverageLimit: 1000000,
        effectiveDate: lastYear,
        expirationDate: nextYear,
        verificationStatus: 'VERIFIED',
        verifiedAt: new Date(),
      },
      {
        policyType: 'CARGO',
        policyNumber: 'CG-7701',
        insuranceProvider: 'PROGRESSIVE',
        coverageLimit: 250000,
        effectiveDate: lastYear,
        expirationDate: nextYear,
        verificationStatus: 'VERIFIED',
        verifiedAt: new Date(),
      },
    ],
    isDemoData: false,
  });

  carrierB = await Carrier.create({
    company: companyB._id,
    dotNumber: '7700022',
    mcNumber: 'MC7700022',
    legalName: 'Company B Secret Carrier',
    authorityStatus: 'ACTIVE',
    authorityGrantDate: new Date('2020-01-01'),
    safetyRating: 'SATISFACTORY',
    isDemoData: false,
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

describe('Phase 7 Complete Core Freight Workflow (E2E)', () => {
  it('runs customer -> quote -> template/load -> tender -> counter/accept -> dispatch -> POD -> auto financials -> reconcile', async () => {
    // 1. Customer & Quote
    const custRes = await api('POST', '/api/crm/customers', {
      token: brokerToken,
      companyId: companyA._id,
      body: { name: 'Acme Manufacturing Corp', type: 'shipper', email: 'shipping@acme.test', creditLimit: 50000 },
    });
    assert.equal(custRes.status, 201);
    const customerId = custRes.data.customer._id;

    const quoteRes = await api('POST', '/api/crm/quotes', {
      token: brokerToken,
      companyId: companyA._id,
      body: {
        customer: customerId,
        origin: { city: 'Chicago', state: 'IL' },
        destination: { city: 'Dallas', state: 'TX' },
        equipmentType: 'DRY_VAN',
        quotedRate: 3200,
        validUntil: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      },
    });
    assert.equal(quoteRes.status, 201);

    // 2. Load Template -> create-load
    const tplRes = await api('POST', '/api/load-templates', {
      token: brokerToken,
      companyId: companyA._id,
      body: {
        name: 'CHI-DAL Standard Lane',
        shipperName: 'Acme Manufacturing Corp',
        customer: customerId,
        origin: { city: 'Chicago', state: 'IL' },
        destination: { city: 'Dallas', state: 'TX' },
        commodity: 'Auto Parts',
        equipmentType: 'DRY_VAN',
        declaredCargoValue: 85000,
        customerRate: 3200,
      },
    });
    assert.equal(tplRes.status, 201);

    const tplLoadRes = await api('POST', `/api/load-templates/${tplRes.data.template._id}/create-load`, {
      token: brokerToken,
      companyId: companyA._id,
      body: { overrides: { notes: 'Created from recurring lane template' } },
    });
    assert.equal(tplLoadRes.status, 201);
    assert.equal(tplLoadRes.data.load.status, 'POSTED');

    // 3. Create primary workflow load with idempotency key
    const idempKey = 'load-create-p7-001';
    const loadPayload = {
      shipperName: 'Acme Manufacturing Corp',
      customer: customerId,
      quoteId: quoteRes.data.quote._id,
      origin: { city: 'Chicago', state: 'IL', pickupDate: new Date(Date.now() + 86400000).toISOString() },
      destination: { city: 'Dallas', state: 'TX', deliveryDate: new Date(Date.now() + 3 * 86400000).toISOString() },
      commodity: 'Industrial Machinery',
      equipmentType: 'DRY_VAN',
      declaredCargoValue: 95000,
      customerRate: 3500,
      carrierCost: 2400,
    };

    const loadRes1 = await api('POST', '/api/workflow/loads', {
      token: brokerToken,
      companyId: companyA._id,
      headers: { 'X-Idempotency-Key': idempKey },
      body: loadPayload,
    });
    assert.equal(loadRes1.status, 201);
    const loadId = loadRes1.data.load._id;

    // Repeat with same idempotency key -> same load ID returned
    const loadRes2 = await api('POST', '/api/workflow/loads', {
      token: brokerToken,
      companyId: companyA._id,
      headers: { 'X-Idempotency-Key': idempKey },
      body: loadPayload,
    });
    assert.equal(loadRes2.status, 201);
    assert.equal(String(loadRes2.data.load._id), String(loadId));

    // 4. Load board, search, eligible carriers
    const boardRes = await api('GET', '/api/workflow/load-board?originState=IL', {
      token: brokerToken,
      companyId: companyA._id,
    });
    assert.equal(boardRes.status, 200);
    assert.ok(boardRes.data.loads.some((l) => String(l._id) === String(loadId)));

    const searchRes = await api('GET', '/api/workflow/search?q=Industrial', {
      token: brokerToken,
      companyId: companyA._id,
    });
    assert.equal(searchRes.status, 200);
    assert.ok(searchRes.data.loads.some((l) => String(l._id) === String(loadId)));

    const eligibleRes = await api('GET', `/api/workflow/loads/${loadId}/eligible-carriers`, {
      token: brokerToken,
      companyId: companyA._id,
    });
    assert.equal(eligibleRes.status, 200);
    assert.ok(eligibleRes.data.carriers.some((c) => String(c.carrier.id) === String(carrierA._id) && c.evaluation.overallStatus === 'PASS'));
    assert.equal(eligibleRes.data.carriers.some((c) => String(c.carrier.id) === String(carrierB._id)), false);

    // 5. Tender -> View -> Counter -> Accept Counter
    const tenderRes = await api('POST', `/api/workflow/loads/${loadId}/tender`, {
      token: brokerToken,
      companyId: companyA._id,
      headers: { 'X-Idempotency-Key': 'tender-p7-001' },
      body: { carrierId: carrierA._id, offeredRate: 2400 },
    });
    assert.equal(tenderRes.status, 201);
    const tenderId = tenderRes.data.tender._id;
    assert.equal(tenderRes.data.load.status, 'TENDERED');

    const viewRes = await api('POST', `/api/tenders/${tenderId}/view`, {
      token: brokerToken,
      companyId: companyA._id,
    });
    assert.equal(viewRes.status, 200);
    assert.equal(viewRes.data.tender.status, 'VIEWED');

    const counterRes = await api('POST', `/api/tenders/${tenderId}/counter`, {
      token: brokerToken,
      companyId: companyA._id,
      body: { rate: 2600, reason: 'Fuel surcharge adjustment' },
    });
    assert.equal(counterRes.status, 200);
    assert.equal(counterRes.data.tender.status, 'COUNTERED');

    const acceptCounterRes = await api('POST', `/api/tenders/${tenderId}/accept-counter`, {
      token: brokerToken,
      companyId: companyA._id,
    });
    assert.equal(acceptCounterRes.status, 200);
    assert.equal(acceptCounterRes.data.tender.status, 'ACCEPTED');

    // 6. Status progression DISPATCHED -> PICKED_UP -> IN_TRANSIT -> DELIVERED
    for (const status of ['DISPATCHED', 'PICKED_UP', 'IN_TRANSIT', 'DELIVERED']) {
      const stRes = await api('PATCH', `/api/workflow/loads/${loadId}/status`, {
        token: brokerToken,
        companyId: companyA._id,
        body: { status, notes: `Updated to ${status}` },
      });
      assert.equal(stRes.status, 200, `Expected 200 for status ${status}, got ${JSON.stringify(stRes.data)}`);
      assert.equal(stRes.data.load.status, status);
    }

    // 7. Record POD -> auto-create Invoice & Payable -> INVOICED
    const podRes = await api('POST', `/api/workflow/loads/${loadId}/pod`, {
      token: brokerToken,
      companyId: companyA._id,
      body: { signedBy: 'J. Receiver', documentUri: '/uploads/pod-7001.pdf', conditionAtDelivery: 'GOOD', notes: 'Clean delivery' },
    });
    assert.equal(podRes.status, 200);
    assert.equal(podRes.data.load.status, 'INVOICED');
    assert.ok(podRes.data.invoice?._id);
    assert.ok(podRes.data.payable?._id);
    assert.equal(podRes.data.invoice.amount, 3500);
    assert.equal(podRes.data.payable.amount, 2600);

    // 8. Reconcile load -> RECONCILED
    const recRes = await api('POST', `/api/workflow/loads/${loadId}/reconcile`, {
      token: brokerToken,
      companyId: companyA._id,
      body: { notes: 'AR/AP matched for settlement' },
    });
    assert.equal(recRes.status, 200);
    assert.equal(recRes.data.load.status, 'RECONCILED');

    // 9. Profitability & Timeline
    const profRes = await api('GET', `/api/workflow/loads/${loadId}/profitability`, {
      token: brokerToken,
      companyId: companyA._id,
    });
    assert.equal(profRes.status, 200);
    assert.equal(profRes.data.profitability.revenue, 3500);
    assert.equal(profRes.data.profitability.carrierCost, 2600);
    assert.equal(profRes.data.profitability.grossMargin, 900);

    const tlRes = await api('GET', `/api/workflow/loads/${loadId}/timeline`, {
      token: brokerToken,
      companyId: companyA._id,
    });
    assert.equal(tlRes.status, 200);
    assert.ok(tlRes.data.timeline.length >= 6);

    // 10. Cancel flow withdraws open tender
    const tplTender = await api('POST', `/api/workflow/loads/${tplLoadRes.data.load._id}/tender`, {
      token: brokerToken,
      companyId: companyA._id,
      body: { carrierId: carrierA._id, offeredRate: 2200 },
    });
    assert.equal(tplTender.status, 201);

    const cancelRes = await api('POST', `/api/workflow/loads/${tplLoadRes.data.load._id}/cancel`, {
      token: brokerToken,
      companyId: companyA._id,
      body: { reason: 'Shipper cancelled order' },
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.data.load.status, 'CANCELLED');

    const withdrawnCheck = await Tender.findById(tplTender.data.tender._id);
    assert.equal(withdrawnCheck.status, 'WITHDRAWN');

    // 11. Cross-tenant isolation: Company B user cannot view or mutate Company A loads
    const crossProf = await api('GET', `/api/workflow/loads/${loadId}/profitability`, {
      token: outsiderToken,
      companyId: companyB._id,
    });
    assert.ok(crossProf.status === 404 || crossProf.status === 403 || crossProf.status === 500);

    const crossHeader = await api('GET', `/api/workflow/loads/${loadId}/profitability`, {
      token: outsiderToken,
      companyId: companyA._id,
    });
    assert.equal(crossHeader.status, 403);
  });
});
