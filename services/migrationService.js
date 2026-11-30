const crypto = require('crypto');
const MigrationRecord = require('../models/MigrationRecord');
const Company = require('../models/Company');
const { reconcileCarrierTenancy } = require('./carrierMigration');
const { reconcileLoadTenancy } = require('./loadMigration');

/**
 * Versioned, Reversible Database Migration Runner (Phase 5)
 */
const MIGRATIONS = [
  {
    id: '001_normalize_financial_minor_units',
    name: 'Ensure integer minor-unit amounts on financial collections',
    async up(mongooseConn) {
      const db = mongooseConn.db;
      let normalized = 0;
      for (const colName of ['invoices', 'payables', 'expenses', 'creditnotes']) {
        const exists = await db.listCollections({ name: colName }).hasNext();
        if (!exists) continue;
        const docs = await db.collection(colName).find({}).toArray();
        for (const doc of docs) {
          const updates = {};
          if (typeof doc.amount === 'number' && !Number.isInteger(doc.amount)) {
            updates.amount = Math.round(doc.amount);
          }
          if (typeof doc.paidAmount === 'number' && !Number.isInteger(doc.paidAmount)) {
            updates.paidAmount = Math.round(doc.paidAmount);
          }
          if (typeof doc.appliedAmount === 'number' && !Number.isInteger(doc.appliedAmount)) {
            updates.appliedAmount = Math.round(doc.appliedAmount);
          }
          if (Object.keys(updates).length > 0) {
            await db.collection(colName).updateOne({ _id: doc._id }, { $set: updates });
            normalized += 1;
          }
        }
      }
      return { normalized };
    },
    async down() {
      // Non-destructive normalization: rounding repair does not roll back to invalid floats
      return { reverted: 0, note: 'Minor-unit rounding normalization preserved' };
    },
  },
  {
    id: '002_company_security_and_retention_defaults',
    name: 'Backfill company securitySettings, retentionPolicy, and usageLimits defaults',
    async up() {
      const companies = await Company.find({});
      let updated = 0;
      for (const company of companies) {
        let changed = false;
        if (!company.securitySettings) {
          company.securitySettings = { requireMfa: false, sessionTimeoutMinutes: 480, maxConcurrentSessions: 10, requireTrustedDevice: false };
          changed = true;
        }
        if (!company.retentionPolicy) {
          company.retentionPolicy = { auditLogDays: 365, documentRetentionDays: 2555, financialRecordDays: 2555 };
          changed = true;
        }
        if (!company.usageLimits) {
          company.usageLimits = { maxUsers: 100, maxMonthlyLoads: 5000, maxStorageMb: 10240 };
          changed = true;
        }
        if (changed) {
          await company.save();
          updated += 1;
        }
      }
      return { updated };
    },
    async down() {
      return { reverted: 0, note: 'Default subdocuments retained safely' };
    },
  },
  {
    id: '003_tenancy_reconciliation',
    name: 'Reconcile legacy carrier and load tenancy metadata safely',
    async up() {
      const carrierReport = await reconcileCarrierTenancy({});
      const loadReport = await reconcileLoadTenancy({ apply: true, logger: { info: () => {}, log: () => {} } });
      return { carrierReport, loadReport };
    },
    async down() {
      return { reverted: 0, note: 'Tenancy reconciliation tags are additive audit metadata' };
    },
  },
];

function computeMigrationChecksum(migration) {
  return crypto
    .createHash('sha256')
    .update(`${migration.id}:${migration.name}:${migration.up.toString()}:${migration.down.toString()}`)
    .digest('hex');
}

async function getMigrationStatus(migrations = MIGRATIONS) {
  const records = await MigrationRecord.find({}).sort({ migrationId: 1 }).lean();
  const byId = new Map(records.map((r) => [r.migrationId, r]));
  return migrations.map((m) => {
    const rec = byId.get(m.id);
    return {
      id: m.id,
      name: m.name,
      status: rec ? rec.status : 'pending',
      appliedAt: rec?.appliedAt || null,
      rolledBackAt: rec?.rolledBackAt || null,
      checksum: computeMigrationChecksum(m),
    };
  });
}

async function applyPendingMigrations({ mongooseConn, dryRun = false, migrations = MIGRATIONS } = {}) {
  const conn = mongooseConn || require('mongoose').connection;
  const applied = [];
  const skipped = [];

  for (const migration of migrations) {
    const existing = await MigrationRecord.findOne({ migrationId: migration.id });
    if (existing && existing.status === 'applied') {
      skipped.push(migration.id);
      continue;
    }

    if (dryRun) {
      applied.push({ id: migration.id, name: migration.name, dryRun: true });
      continue;
    }

    const details = await migration.up(conn);
    const checksum = computeMigrationChecksum(migration);
    await MigrationRecord.findOneAndUpdate(
      { migrationId: migration.id },
      {
        $set: {
          name: migration.name,
          checksum,
          status: 'applied',
          appliedAt: new Date(),
          rolledBackAt: null,
          details: details || {},
        },
      },
      { upsert: true, new: true }
    );
    applied.push({ id: migration.id, name: migration.name, details });
  }

  return { dryRun, applied, skipped };
}

async function rollbackLastMigration({ mongooseConn, steps = 1, migrations = MIGRATIONS } = {}) {
  const conn = mongooseConn || require('mongoose').connection;
  const appliedRecords = await MigrationRecord.find({ status: 'applied' }).sort({ appliedAt: -1, migrationId: -1 }).limit(steps);
  const byId = new Map(migrations.map((m) => [m.id, m]));
  const rolledBack = [];

  for (const record of appliedRecords) {
    const migration = byId.get(record.migrationId);
    if (!migration || typeof migration.down !== 'function') {
      throw new Error(`Rollback handler missing for migration ${record.migrationId}`);
    }
    const details = await migration.down(conn);
    record.status = 'rolled_back';
    record.rolledBackAt = new Date();
    record.details = { ...(record.details || {}), rollback: details };
    await record.save();
    rolledBack.push({ id: record.migrationId, name: record.name, details });
  }

  return { rolledBack };
}

module.exports = {
  MIGRATIONS,
  getMigrationStatus,
  applyPendingMigrations,
  rollbackLastMigration,
  computeMigrationChecksum,
};
