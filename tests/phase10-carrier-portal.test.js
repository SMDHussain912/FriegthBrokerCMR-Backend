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
const { signToken } = require('../middleware/auth');
const { dropTestDatabase } = require('./helpers/testDb');

const TEST_DB_URI = process.env.TEST_MONGODB_URI ||
  'mongodb://127.0.0.1:27017/freight_crm_phase10_test_' + process.pid;

let server, baseUrl;
let companyA, brokerUser, brokerToken, carrierUser1, carrierToken1, carrierUser2, carrierToken2;

const api = async (method, urlPath, { token, companyId, body } = {}) => {
  const headers = { 'Content-Type': 'application/json' };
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
  await Promise.all([User.createIndexes(), Company.createIndexes(), Membership.createIndexes(), Carrier.createIndexes()]);

  const passHash = await User.hashPassword('PortalPass123!');
  brokerUser = await User.create({ name: 'Broker Owner', email: 'p10-broker@test.local', passwordHash: passHash, role: 'broker' });
  carrierUser1 = await User.create({ name: 'Carrier One', email: 'p10-c1@test.local', passwordHash: passHash, role: 'viewer' });
  carrierUser2 = await User.create({ name: 'Carrier Two', email: 'p10-c2@test.local', passwordHash: passHash, role: 'viewer' });

  brokerToken = signToken(brokerUser);
  carrierToken1 = signToken(carrierUser1);
  carrierToken2 = signToken(carrierUser2);

  companyA = await Company.create({ name: 'P10 Brokerage', slug: 'p10-a-' + Date.now(), type: 'brokerage', status: 'active', owner: brokerUser._id });
  await Membership.create({ user: brokerUser._id, company: companyA._id, role: 'broker_owner', isActive: true });
  await Membership.create({ user: carrierUser1._id, company: companyA._id, role: 'carrier_owner', isActive: true });
  await Membership.create({ user: carrierUser2._id, company: companyA._id, role: 'carrier_owner', isActive: true });

  await Carrier.create({
    company: companyA._id,
    dotNumber: '1000022',
    mcNumber: 'MC1000022',
    legalName: 'Competitor Carrier Two',
    authorityStatus: 'ACTIVE',
    authorityGrantDate: new Date('2020-01-01'),
    safetyRating: 'SATISFACTORY',
    overallStatus: 'PASS',
    portalUsers: [carrierUser2._id],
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

describe('Phase 10 Carrier Self-Service Portal', () => {
  it('supports carrier onboarding, blocks self-approval escalation, uploads docs, and isolates tenders/loads/payables per carrier', async () => {
    const regRes = await api('POST', '/api/carrier-portal/register', {
      token: carrierToken1,
      companyId: companyA._id,
      body: {
        legalName: 'Portal Carrier One LLC',
        dotNumber: '1000011',
        mcNumber: 'MC1000011',
        taxInfo: { einLast4: '9876', taxClassification: 'LLC' },
      },
    });
    assert.equal(regRes.status, 201);
    const carrier1Id = regRes.data.carrier._id;

    // Carrier cannot self-approve overallStatus
    const escalRes = await api('PATCH', '/api/carrier-portal/profile', {
      token: carrierToken1,
      companyId: companyA._id,
      body: { overallStatus: 'PASS' },
    });
    assert.equal(escalRes.status, 403);

    // Compliance response
    const compRes = await api('POST', '/api/carrier-portal/compliance-responses', {
      token: carrierToken1,
      companyId: companyA._id,
      body: { questionKey: 'SAFETY_POLICY', response: 'Attached FMCSA safety plan' },
    });
    assert.equal(compRes.status, 201);

    // Upload + Replace document (with valid PDF magic bytes)
    const fd = new FormData();
    fd.append('file', new Blob(['%PDF-1.4\nW9 PDF bytes'], { type: 'application/pdf' }), 'w9.pdf');
    fd.append('documentType', 'W9');
    const docUp = await fetch(`${baseUrl}/api/carrier-portal/documents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${carrierToken1}`, 'X-Company-Id': String(companyA._id) },
      body: fd,
    });
    assert.equal(docUp.status, 201);
    const docUpData = await docUp.json();
    const docId = docUpData.document._id;

    const fd2 = new FormData();
    fd2.append('file', new Blob(['%PDF-1.4\nUpdated W9 bytes'], { type: 'application/pdf' }), 'w9-v2.pdf');
    fd2.append('documentType', 'W9');
    const docRep = await fetch(`${baseUrl}/api/carrier-portal/documents/${docId}/replace`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${carrierToken1}`, 'X-Company-Id': String(companyA._id) },
      body: fd2,
    });
    assert.equal(docRep.status, 201);

    const lastYear = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
    const nextYear = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
    await Carrier.updateOne(
      { _id: carrier1Id },
      {
        $set: {
          authorityStatus: 'ACTIVE',
          authorityGrantDate: new Date('2020-01-01'),
          safetyRating: 'SATISFACTORY',
          overallStatus: 'PASS',
          equipment: [{ type: 'trailer', unitNumber: 'U1', status: 'active' }],
          insurancePolicies: [
            { policyType: 'AUTO_LIABILITY', insuranceProvider: 'P', policyNumber: 'A1', coverageLimit: 1000000, effectiveDate: lastYear, expirationDate: nextYear, verificationStatus: 'VERIFIED', verifiedAt: new Date() },
            { policyType: 'CARGO', insuranceProvider: 'P', policyNumber: 'C1', coverageLimit: 250000, effectiveDate: lastYear, expirationDate: nextYear, verificationStatus: 'VERIFIED', verifiedAt: new Date() },
          ],
        },
      }
    );

    const loadRes = await api('POST', '/api/workflow/loads', {
      token: brokerToken,
      companyId: companyA._id,
      body: {
        shipperName: 'Portal Shipper',
        origin: { city: 'Chicago', state: 'IL' },
        destination: { city: 'Atlanta', state: 'GA' },
        commodity: 'Electronics',
        equipmentType: 'DRY_VAN',
        declaredCargoValue: 80000,
        customerRate: 2800,
      },
    });
    assert.equal(loadRes.status, 201);
    const loadId = loadRes.data.load._id;

    const tenderRes = await api('POST', `/api/workflow/loads/${loadId}/tender`, {
      token: brokerToken,
      companyId: companyA._id,
      body: { carrierId: carrier1Id, offeredRate: 2100 },
    });
    assert.equal(tenderRes.status, 201);
    const tenderId = tenderRes.data.tender._id;

    // Carrier 2 MUST NOT see or accept Carrier 1's tender
    const c2Tenders = await api('GET', '/api/carrier-portal/tenders', { token: carrierToken2, companyId: companyA._id });
    assert.equal(c2Tenders.status, 200);
    assert.equal(c2Tenders.data.tenders.length, 0);

    const c2AcceptAttempt = await api('POST', `/api/carrier-portal/tenders/${tenderId}/accept`, { token: carrierToken2, companyId: companyA._id });
    assert.equal(c2AcceptAttempt.status, 404);

    // Carrier 1 accepts -> status updates -> POD -> payable visible only to Carrier 1
    const acceptRes = await api('POST', `/api/carrier-portal/tenders/${tenderId}/accept`, { token: carrierToken1, companyId: companyA._id });
    assert.equal(acceptRes.status, 200);

    const statusRes = await api('PATCH', `/api/carrier-portal/loads/${loadId}/status`, {
      token: carrierToken1,
      companyId: companyA._id,
      body: { status: 'PICKED_UP' },
    });
    assert.equal(statusRes.status, 200);

    const podRes = await api('POST', `/api/carrier-portal/loads/${loadId}/pod`, {
      token: carrierToken1,
      companyId: companyA._id,
      body: { signedBy: 'Portal Receiver' },
    });
    assert.equal(podRes.status, 200);

    const payRes = await api('GET', '/api/carrier-portal/payables', { token: carrierToken1, companyId: companyA._id });
    assert.equal(payRes.status, 200);
    assert.equal(payRes.data.payables.length, 1);

    const c2PayRes = await api('GET', '/api/carrier-portal/payables', { token: carrierToken2, companyId: companyA._id });
    assert.equal(c2PayRes.data.payables.length, 0);
  });
});
