const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');
const app = require('../app');
const User = require('../models/User');
const Company = require('../models/Company');
const Membership = require('../models/Membership');
const Carrier = require('../models/Carrier');
const { signToken } = require('../middleware/auth');
const { applyPendingMigrations, rollbackLastMigration, getMigrationStatus } = require('../services/migrationService');
const { createBackup, verifyBackup, restoreBackup, pruneOldBackups } = require('../services/backupService');
const { evaluateRetentionPolicy } = require('../services/retentionService');
const qualification = require('../services/carrierQualification');
const { dropTestDatabase } = require('./helpers/testDb');

const TEST_DB_URI = process.env.TEST_MONGODB_URI ||
  'mongodb://127.0.0.1:27017/freight_crm_phase56_test_' + process.pid;

let server;
let baseUrl;
let tmpBackupRoot;
let complianceUser, complianceToken;
let companyA, companyB;
let carrierA;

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
  tmpBackupRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fbcmr-backup-test-'));
  if (mongoose.connection.readyState !== 0) await mongoose.connection.close();
  await mongoose.connect(TEST_DB_URI, { autoIndex: false });
  await Promise.all([User.createIndexes(), Company.createIndexes(), Membership.createIndexes(), Carrier.createIndexes()]);

  const passHash = await User.hashPassword('CompPass123!');
  complianceUser = await User.create({ name: 'Compliance Lead', email: 'p56-comp@test.local', passwordHash: passHash, role: 'compliance_officer' });
  complianceToken = signToken(complianceUser);

  companyA = await Company.create({ name: 'P56 Logistics', slug: 'p56-a-' + Date.now(), type: 'brokerage', status: 'active', owner: complianceUser._id });
  companyB = await Company.create({ name: 'P56 Competitor', slug: 'p56-b-' + Date.now(), type: 'brokerage', status: 'active', owner: complianceUser._id });
  await Membership.create({ user: complianceUser._id, company: companyA._id, role: 'compliance_officer', isActive: true });

  carrierA = await Carrier.create({
    company: companyA._id,
    dotNumber: '5600011',
    mcNumber: 'MC5600011',
    legalName: 'Alpha Hauling LLC',
    authorityStatus: 'ACTIVE',
    authorityGrantDate: new Date('2020-01-01'),
    safetyRating: 'SATISFACTORY',
    insurancePolicies: [{
      policyType: 'CARGO',
      policyNumber: 'POL-56001',
      insuranceProvider: 'PROGRESSIVE',
      coverageLimit: 250000,
      effectiveDate: new Date('2025-01-01'),
      expirationDate: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
      verificationStatus: 'VERIFIED',
      verifiedAt: new Date(),
    }],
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
  try { fs.rmSync(tmpBackupRoot, { recursive: true, force: true }); } catch {}
});

describe('Phase 5 & 6 Integrity, Backups, Retention & Carrier Qualification', () => {
  it('applies versioned migrations, checks idempotency, and supports rollback', async () => {
    const dryRun = await applyPendingMigrations({ mongooseConn: mongoose.connection, dryRun: true });
    assert.equal(dryRun.dryRun, true);
    assert.ok(dryRun.applied.length >= 3);

    const applyRes = await applyPendingMigrations({ mongooseConn: mongoose.connection, dryRun: false });
    assert.ok(applyRes.applied.length >= 3);

    const status = await getMigrationStatus();
    assert.ok(status.every((m) => m.status === 'applied'));

    const secondRun = await applyPendingMigrations({ mongooseConn: mongoose.connection, dryRun: false });
    assert.equal(secondRun.applied.length, 0);

    const rb = await rollbackLastMigration({ mongooseConn: mongoose.connection, steps: 1 });
    assert.equal(rb.rolledBack.length, 1);

    const reApply = await applyPendingMigrations({ mongooseConn: mongoose.connection, dryRun: false });
    assert.equal(reApply.applied.length, 1);
  });

  it('creates verifiable backups, rejects tampering, restores records cleanly, and prunes old backups', async () => {
    const { backupPath, manifest } = await createBackup({ backupDir: tmpBackupRoot, label: 'phase5-verify' });
    assert.ok(manifest.totalDocuments > 0);
    assert.equal(verifyBackup({ backupPath }).valid, true);

    // Delete carriers, restore from backup, confirm recovery
    await Carrier.deleteMany({ _id: carrierA._id });
    assert.equal(await Carrier.countDocuments({ _id: carrierA._id }), 0);

    const restoreRes = await restoreBackup({ backupPath, dropExisting: false, verifyChecksum: true });
    assert.equal(restoreRes.success, true);
    const recovered = await Carrier.findById(carrierA._id);
    assert.ok(recovered);
    assert.equal(recovered.legalName, 'Alpha Hauling LLC');

    // Create a second backup and test tamper detection + pruning
    const second = await createBackup({ backupDir: tmpBackupRoot, label: 'phase5-second' });
    fs.appendFileSync(path.join(second.backupPath, 'companies.ejson'), '\n/* tampered */');
    assert.equal(verifyBackup({ backupPath: second.backupPath }).valid, false);
    await assert.rejects(() => restoreBackup({ backupPath: second.backupPath, verifyChecksum: true }));

    const pruned = pruneOldBackups({ backupDir: tmpBackupRoot, retentionCount: 1 });
    assert.equal(pruned.kept.length, 1);
  });

  it('evaluates and executes company retention policies cleanly', async () => {
    const dry = await evaluateRetentionPolicy({ companyId: companyA._id, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.policy.auditLogDays, 365);

    const exec = await evaluateRetentionPolicy({ companyId: companyA._id, dryRun: false });
    assert.equal(exec.dryRun, false);
  });

  it('prevents simulated providers from auto-approving carriers, tracks versioned approvals, and emits expiry alerts', async () => {
    // Without configured FMCSA/Insurance keys, qualify must require manual review (never silent PASS)
    const qualifyRes = await api('POST', `/api/carriers/${carrierA._id}/qualify`, {
      token: complianceToken,
      companyId: companyA._id,
      body: { useRealProviders: false },
    });
    assert.equal(qualifyRes.status, 200);
    assert.equal(qualifyRes.data.evaluation.isEligible, false);
    assert.notEqual(qualifyRes.data.evaluation.overallStatus, 'PASS');

    // Compliance officer approves carrier -> versioned qualification record created
    const approveRes = await api('POST', `/api/carriers/${carrierA._id}/approve`, {
      token: complianceToken,
      companyId: companyA._id,
      body: { reason: 'Manually verified COI and authority', reviewerNotes: 'Reviewed ACORD 25' },
    });
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.data.carrier.overallStatus, 'PASS');

    const suspendRes = await api('POST', `/api/carriers/${carrierA._id}/suspend`, {
      token: complianceToken,
      companyId: companyA._id,
      body: { reason: 'Temporary safety hold' },
    });
    assert.equal(suspendRes.status, 200);
    assert.equal(suspendRes.data.carrier.overallStatus, 'FAIL');

    const histRes = await api('GET', `/api/carriers/${carrierA._id}/qualification-history`, {
      token: complianceToken,
      companyId: companyA._id,
    });
    assert.equal(histRes.status, 200);
    assert.ok(histRes.data.history.length >= 3);

    // Cross-company access to carrier qualification denied
    const crossQualify = await api('POST', `/api/carriers/${carrierA._id}/approve`, {
      token: complianceToken,
      companyId: companyB._id,
      body: { reason: 'Cross tenant attack' },
    });
    assert.equal(crossQualify.status, 403);

    // Expiring insurance policy (in 10 days) generates alert without crashing on CarrierDocument
    const alerts = await qualification.checkExpiringDocuments(companyA._id);
    assert.ok(alerts.some((a) => a.type === 'INSURANCE_EXPIRING' && String(a.carrierId) === String(carrierA._id)));
  });
});
