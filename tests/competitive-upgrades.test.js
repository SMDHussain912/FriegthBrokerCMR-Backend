const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);

const app = require('../app');
const User = require('../models/User');
const Company = require('../models/Company');
const Membership = require('../models/Membership');
const Load = require('../models/Load');
const Customer = require('../models/Customer');
const Invoice = require('../models/Invoice');
const { signToken } = require('../middleware/auth');
const realtimeEventService = require('../services/realtimeEventService');

const TEST_DB_URI = process.env.TEST_MONGODB_URI ||
  `mongodb://127.0.0.1:27017/freight_crm_upgrades_test_${process.pid}`;

let server;
let baseUrl;
let userA;
let userB;
let companyA;
let companyB;
let tokenA;
let tokenB;
let loadA;
let customerA;

const api = async (method, urlPath, { token, companyId, body } = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (companyId) headers['X-Company-Id'] = String(companyId);
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString('utf8');
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, headers: res.headers, data, text, buf };
};

describe('Competitive Upgrades E2E (PDFs, SSE, Customer Portal, Credit & Margin)', () => {
  before(async () => {
    await mongoose.connect(TEST_DB_URI);
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });

    userA = await User.create({ name: 'Broker A', email: `brokera_${process.pid}@test.local`, passwordHash: 'hashed-password' });
    userB = await User.create({ name: 'Broker B', email: `brokerb_${process.pid}@test.local`, passwordHash: 'hashed-password' });

    companyA = await Company.create({
      name: 'Alpha Freight',
      slug: `alpha-freight-${process.pid}`,
      type: 'brokerage',
      status: 'active',
      owner: userA._id,
    });
    companyB = await Company.create({
      name: 'Beta Freight',
      slug: `beta-freight-${process.pid}`,
      type: 'brokerage',
      status: 'active',
      owner: userB._id,
    });

    await Membership.create({ user: userA._id, company: companyA._id, role: 'broker_owner', isActive: true });
    await Membership.create({ user: userB._id, company: companyB._id, role: 'broker_owner', isActive: true });

    tokenA = signToken(userA);
    tokenB = signToken(userB);

    customerA = await Customer.create({
      company: companyA._id,
      name: 'Acme Shipper',
      creditLimit: 5000,
      creditStatus: 'APPROVED',
    });

    await Invoice.create({
      company: companyA._id,
      customer: customerA._id,
      invoiceNumber: `INV-${process.pid}-1`,
      status: 'sent',
      lineItems: [{ description: 'Linehaul', quantity: 1, unitPrice: 350000, amount: 350000 }],
      amount: 350000,
      paidAmount: 0,
    });

    loadA = await Load.create({
      company: companyA._id,
      loadNumber: `LD-${process.pid}-1`,
      shipperName: 'Acme Shipper',
      commodity: 'Electronics',
      declaredCargoValue: 120000,
      equipmentType: 'DRY_VAN',
      origin: { city: 'Dallas', state: 'TX', pickupDate: new Date() },
      destination: { city: 'Chicago', state: 'IL', deliveryDate: new Date(Date.now() + 86400000) },
      status: 'POSTED',
      ownershipResolved: true,
      isDemoData: false,
      createdBy: userA._id,
    });
  });

  after(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

  it('generates valid Rate Confirmation and BOL PDFs and isolates cross-tenant access', async () => {
    const rateCon = await api('GET', `/api/loads/${loadA._id}/rate-confirmation.pdf`, {
      token: tokenA,
      companyId: companyA._id,
    });
    assert.equal(rateCon.status, 200);
    assert.match(rateCon.headers.get('content-type'), /application\/pdf/);
    assert.equal(rateCon.buf.subarray(0, 8).toString('utf8'), '%PDF-1.4');

    const bol = await api('GET', `/api/loads/${loadA._id}/bol.pdf`, {
      token: tokenA,
      companyId: companyA._id,
    });
    assert.equal(bol.status, 200);
    assert.match(bol.headers.get('content-type'), /application\/pdf/);
    assert.equal(bol.buf.subarray(0, 8).toString('utf8'), '%PDF-1.4');

    // Cross-tenant access must fail (404/403)
    const cross = await api('GET', `/api/loads/${loadA._id}/rate-confirmation.pdf`, {
      token: tokenB,
      companyId: companyB._id,
    });
    assert.ok([403, 404].includes(cross.status));
  });

  it('streams tenant-isolated SSE real-time events only to the matching company', async () => {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/realtime/events`, {
      headers: {
        Authorization: `Bearer ${tokenA}`,
        'X-Company-Id': String(companyA._id),
      },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);

    const reader = res.body.getReader();
    const firstChunk = await reader.read();
    const initialText = Buffer.from(firstChunk.value).toString('utf8');
    assert.match(initialText, /event: connected/);

    // Publishing to companyB should deliver 0 to companyA
    const deliveredB = realtimeEventService.publishToCompany(companyB._id, 'load.updated', { loadId: 'x' });
    assert.equal(deliveredB, 0);

    // Publishing to companyA should deliver 1 and be readable on stream
    const deliveredA = realtimeEventService.publishToCompany(companyA._id, 'load.updated', { loadId: String(loadA._id) });
    assert.equal(deliveredA, 1);

    const secondChunk = await reader.read();
    const eventText = Buffer.from(secondChunk.value).toString('utf8');
    assert.match(eventText, /event: load\.updated/);

    controller.abort();
  });

  it('serves Customer Self-Service Portal endpoints with strict tenant isolation', async () => {
    const ov = await api('GET', '/api/customer-portal/overview', { token: tokenA, companyId: companyA._id });
    assert.equal(ov.status, 200);
    assert.equal(ov.data.kpis.totalShipments, 1);
    assert.equal(ov.data.kpis.openInvoices, 1);
    assert.equal(ov.data.kpis.totalBalanceDue, 3500);

    const track = await api('GET', `/api/customer-portal/shipments/${loadA._id}/tracking`, {
      token: tokenA,
      companyId: companyA._id,
    });
    assert.equal(track.status, 200);
    assert.equal(track.data.shipment.loadNumber, loadA.loadNumber);

    // Company B cannot view Company A shipment tracking
    const crossTrack = await api('GET', `/api/customer-portal/shipments/${loadA._id}/tracking`, {
      token: tokenB,
      companyId: companyB._id,
    });
    assert.equal(crossTrack.status, 404);

    // Submit quote request
    const quoteRes = await api('POST', '/api/customer-portal/quote-requests', {
      token: tokenA,
      companyId: companyA._id,
      body: {
        customerId: customerA._id,
        originCity: 'Atlanta',
        originState: 'GA',
        destinationCity: 'Miami',
        destinationState: 'FL',
        targetRate: 2400,
      },
    });
    assert.equal(quoteRes.status, 201);
    assert.ok(quoteRes.data.quote?.quoteNumber);
  });

  it('evaluates customer credit limit and load margin alerts', async () => {
    // Open balance is $3,500, limit is $5,000 -> +$1,000 allowed, +$2,000 rejected
    const okCredit = await api('GET', `/api/customer-portal/credit-check/${customerA._id}?amount=1000`, {
      token: tokenA,
      companyId: companyA._id,
    });
    assert.equal(okCredit.status, 200);
    assert.equal(okCredit.data.allowed, true);

    const overCredit = await api('GET', `/api/customer-portal/credit-check/${customerA._id}?amount=2000`, {
      token: tokenA,
      companyId: companyA._id,
    });
    assert.equal(overCredit.status, 200);
    assert.equal(overCredit.data.allowed, false);
    assert.match(overCredit.data.reason, /exceeds credit limit/i);

    const lowMargin = await api('POST', '/api/loads/margin-check', {
      token: tokenA,
      companyId: companyA._id,
      body: { customerRate: 2000, carrierRate: 1920, minMarginPercent: 8 },
    });
    assert.equal(lowMargin.status, 200);
    assert.equal(lowMargin.data.isLowMargin, true);
    assert.equal(lowMargin.data.marginPercent, 4);
  });
});
