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
const Invoice = require('../models/Invoice');
const Payable = require('../models/Payable');
const { signToken } = require('../middleware/auth');
const { dropTestDatabase } = require('./helpers/testDb');

const TEST_DB_URI = process.env.TEST_MONGODB_URI ||
  'mongodb://127.0.0.1:27017/freight_crm_phase1112_test_' + process.pid;

let server, baseUrl;
let brokerUser, brokerToken, outsiderUser, outsiderToken;
let companyA, companyB, carrierA, customerA;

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

before(async () => {
  if (mongoose.connection.readyState !== 0) await mongoose.connection.close();
  await mongoose.connect(TEST_DB_URI, { autoIndex: false, autoCreate: false });
  await Promise.all([User.createIndexes(), Company.createIndexes(), Membership.createIndexes(), Carrier.createIndexes()]);

  const passHash = await User.hashPassword('DispatchFin123!');
  brokerUser = await User.create({ name: 'Ops Finance Lead', email: 'p1112-ops@test.local', passwordHash: passHash, role: 'broker' });
  outsiderUser = await User.create({ name: 'Outsider', email: 'p1112-out@test.local', passwordHash: passHash, role: 'broker' });
  brokerToken = signToken(brokerUser);
  outsiderToken = signToken(outsiderUser);

  companyA = await Company.create({ name: 'Phase 11-12 Brokerage', slug: 'p1112-a-' + Date.now(), type: 'brokerage', status: 'active', owner: brokerUser._id });
  companyB = await Company.create({ name: 'Other Brokerage', slug: 'p1112-b-' + Date.now(), type: 'brokerage', status: 'active', owner: outsiderUser._id });
  await Membership.create({ user: brokerUser._id, company: companyA._id, role: 'broker_owner', isActive: true });
  await Membership.create({ user: outsiderUser._id, company: companyB._id, role: 'broker_owner', isActive: true });

  carrierA = await Carrier.create({
    company: companyA._id,
    dotNumber: '1112001',
    mcNumber: 'MC1112001',
    legalName: 'Midwest Express LLC',
    authorityStatus: 'ACTIVE',
    authorityGrantDate: new Date('2020-01-01'),
    safetyRating: 'SATISFACTORY',
    overallStatus: 'PASS',
    isDemoData: false,
  });

  customerA = await Customer.create({
    company: companyA._id,
    name: 'Lakeside Foods',
    type: 'shipper',
    status: 'active',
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

describe('Phases 11 & 12 Dispatch Command Center & Finance Reporting', () => {
  it('operates dispatch board, late alerts, live tracking/ETA, accessorial charges, aging, lane profit, period close, and QBO export', async () => {
    // 1. Create a late posted load + assigned load
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const loadRes = await api('POST', '/api/workflow/loads', {
      token: brokerToken,
      companyId: companyA._id,
      body: {
        shipperName: 'Lakeside Foods',
        customer: customerA._id,
        origin: { city: 'Milwaukee', state: 'WI', pickupDate: yesterday },
        destination: { city: 'Nashville', state: 'TN', deliveryDate: tomorrow },
        commodity: 'Dairy',
        equipmentType: 'DRY_VAN',
        declaredCargoValue: 60000,
        customerRate: 2200,
        carrierCost: 1500,
      },
    });
    assert.equal(loadRes.status, 201);
    const loadId = loadRes.data.load._id;

    // 2. Update GPS tracking, ETA, and driver note
    const trackRes = await api('PATCH', `/api/tms/loads/${loadId}/tracking`, {
      token: brokerToken,
      companyId: companyA._id,
      body: {
        provider: 'SAMSARA',
        trackingId: 'TRK-8821',
        currentLocation: { city: 'Indianapolis', state: 'IN', lat: 39.7684, lng: -86.1581 },
        eta: tomorrow,
        driverPhone: '555-0192',
        communicationNote: 'Driver passed Indianapolis scale on schedule',
      },
    });
    assert.equal(trackRes.status, 200);
    assert.equal(trackRes.data.load.tracking.currentLocation.city, 'Indianapolis');

    // 3. Dispatch Command Center returns KPIs, unassignedQueue, atRisk (late pickup), schedule & timeline
    const boardRes = await api('GET', '/api/tms/dispatch-board', {
      token: brokerToken,
      companyId: companyA._id,
    });
    assert.equal(boardRes.status, 200);
    assert.ok(boardRes.data.kpis.unassignedCount >= 1);
    assert.ok(boardRes.data.atRiskLoads.some((r) => String(r._id) === String(loadId) && r.riskReason === 'LATE_PICKUP'));
    assert.ok(boardRes.data.timeline.length >= 1);

    // 4. Phase 12: Add detention & fuel surcharge charges
    const chargeRes = await api('POST', `/api/finance/loads/${loadId}/charges`, {
      token: brokerToken,
      companyId: companyA._id,
      body: { chargeType: 'DETENTION', amount: 150, billableToCustomer: true, payableToCarrier: false },
    });
    assert.equal(chargeRes.status, 201);
    assert.equal(chargeRes.data.load.accessorials, 150);
    assert.equal(chargeRes.data.load.margin, 850); // 2200 + 150 - 1500

    // 5. Create an overdue invoice & payable for Aging Report + QuickBooks Export
    await Invoice.create({
      company: companyA._id,
      customer: customerA._id,
      invoiceNumber: 'INV-P12-1',
      status: 'overdue',
      dueDate: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
      lineItems: [{ description: 'Linehaul + Detention', quantity: 1, unitPrice: 2350 }],
      isDemoData: false,
    });
    await Payable.create({
      company: companyA._id,
      carrier: carrierA._id,
      payableNumber: 'PAY-P12-1',
      status: 'approved',
      dueDate: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
      lineItems: [{ description: 'Carrier Pay', quantity: 1, unitPrice: 1500 }],
      isDemoData: false,
    });

    const agingRes = await api('GET', '/api/finance/aging', { token: brokerToken, companyId: companyA._id });
    assert.equal(agingRes.status, 200);
    assert.equal(agingRes.data.aging.ar.buckets['31_60'], 2350);
    assert.equal(agingRes.data.aging.ap.buckets.current, 1500);

    const summaryRes = await api('GET', '/api/finance/summary', { token: brokerToken, companyId: companyA._id });
    assert.equal(summaryRes.status, 200);
    assert.equal(summaryRes.data.summary.invoicedTotal, 2350);
    assert.equal(summaryRes.data.summary.netOperatingProfit, 850);

    const profRes = await api('GET', '/api/finance/profitability', { token: brokerToken, companyId: companyA._id });
    assert.equal(profRes.status, 200);
    assert.ok(profRes.data.profitability.byCustomer.some((c) => c.customer === 'Lakeside Foods'));
    assert.ok(profRes.data.profitability.byLane.some((l) => l.lane === 'WI -> TN'));

    const qboRes = await api('GET', '/api/finance/accounting-export?format=qbo_iif', { token: brokerToken, companyId: companyA._id });
    assert.equal(qboRes.status, 200);
    assert.ok(String(qboRes.data).includes('!TRNS'));
    assert.ok(String(qboRes.data).includes('INV-P12-1'));

    const closeRes = await api('POST', '/api/finance/period-close', {
      token: brokerToken,
      companyId: companyA._id,
      body: { startDate: new Date(Date.now() - 86400000).toISOString(), endDate: new Date().toISOString(), currency: 'USD' },
    });
    assert.equal(closeRes.status, 200);

    // Cross-tenant access denied cleanly
    const crossDispatch = await api('GET', '/api/tms/dispatch-board', { token: outsiderToken, companyId: companyA._id });
    assert.equal(crossDispatch.status, 403);
    const crossAging = await api('GET', '/api/finance/aging', { token: outsiderToken, companyId: companyB._id });
    assert.equal(crossAging.status, 200);
    assert.equal(crossAging.data.aging.ar.buckets.total, 0);
  });
});
