const Company = require('../models/Company');
const Session = require('../models/Session');
const AuditEvent = require('../models/AuditEvent');
const CarrierDocument = require('../models/CarrierDocument');
const { recordAuditEvent } = require('./auditService');

/**
 * Data Retention and Archival Policy Service (Phase 5)
 *
 * Enforces company-configured retention windows:
 * - Never deletes immutable FinancialTransaction or FinancialAdjustment records.
 * - Cleans expired/revoked sessions past retention.
 * - Archives expired carrier documents past documentRetentionDays.
 * - Prunes non-financial AuditEvents beyond auditLogDays.
 */
async function evaluateRetentionPolicy({ companyId, now = new Date(), dryRun = true } = {}) {
  const company = await Company.findById(companyId).lean();
  if (!company) {
    throw new Error('Company not found');
  }

  const policy = {
    auditLogDays: company.retentionPolicy?.auditLogDays ?? 365,
    documentRetentionDays: company.retentionPolicy?.documentRetentionDays ?? 2555,
    financialRecordDays: company.retentionPolicy?.financialRecordDays ?? 2555,
  };

  const msPerDay = 24 * 60 * 60 * 1000;
  const auditCutoff = new Date(now.getTime() - policy.auditLogDays * msPerDay);
  const docCutoff = new Date(now.getTime() - policy.documentRetentionDays * msPerDay);
  const sessionCutoff = new Date(now.getTime() - 30 * msPerDay);

  const expiredSessionFilter = {
    company: companyId,
    $or: [
      { revokedAt: { $lte: sessionCutoff } },
      { expiresAt: { $lte: now } },
    ],
  };

  const oldAuditFilter = {
    company: companyId,
    occurredAt: { $lte: auditCutoff },
    action: { $not: /^(INVOICE|PAYABLE|EXPENSE|CREDIT_NOTE|FINANCIAL|ACCOUNT_DELETED)/ },
  };

  const archiveDocFilter = {
    company: companyId,
    isArchived: false,
    expirationDate: { $lte: docCutoff },
  };

  const [eligibleSessions, eligibleAuditEvents, eligibleDocuments] = await Promise.all([
    Session.countDocuments(expiredSessionFilter),
    AuditEvent.countDocuments(oldAuditFilter),
    CarrierDocument.countDocuments(archiveDocFilter),
  ]);

  const result = {
    companyId: String(companyId),
    dryRun: Boolean(dryRun),
    policy,
    cutoffs: {
      auditCutoff: auditCutoff.toISOString(),
      documentArchiveCutoff: docCutoff.toISOString(),
      sessionCleanupCutoff: sessionCutoff.toISOString(),
    },
    eligible: {
      sessionsToDelete: eligibleSessions,
      auditEventsToPrune: eligibleAuditEvents,
      documentsToArchive: eligibleDocuments,
    },
    applied: {
      sessionsDeleted: 0,
      auditEventsPruned: 0,
      documentsArchived: 0,
    },
  };

  if (!dryRun) {
    // Note: AuditEvent documents are strictly append-only/immutable; we never delete audit history in-place.
    const [sessDel, docUpd] = await Promise.all([
      Session.deleteMany(expiredSessionFilter),
      CarrierDocument.updateMany(archiveDocFilter, { $set: { isArchived: true, archivedAt: now } }),
    ]);

    result.applied = {
      sessionsDeleted: sessDel.deletedCount || 0,
      auditEventsPruned: 0,
      auditEventsImmutableRetained: eligibleAuditEvents,
      documentsArchived: docUpd.modifiedCount || 0,
    };

    await recordAuditEvent({
      companyId,
      action: 'RETENTION_POLICY_EXECUTED',
      entityType: 'Company',
      entityId: companyId,
      summary: 'Executed company data retention and archival policy',
      metadata: result.applied,
      severity: 'info',
    });
  }

  return result;
}

module.exports = {
  evaluateRetentionPolicy,
};
