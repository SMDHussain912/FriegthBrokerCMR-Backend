const Company = require('../models/Company');
const CustomRole = require('../models/CustomRole');
const Membership = require('../models/Membership');
const Session = require('../models/Session');
const AuditEvent = require('../models/AuditEvent');
const Load = require('../models/Load');
const CarrierDocument = require('../models/CarrierDocument');
const VettingConfiguration = require('../models/VettingConfiguration');
const { PERMISSIONS } = require('./rbac');
const { recordAuditEvent } = require('./auditService');
const { evaluateRetentionPolicy } = require('./retentionService');

class AdminError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function slugify(input) {
  return String(input || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

async function getEnterpriseConfig(companyId) {
  const company = await Company.findById(companyId).lean();
  if (!company) throw new AdminError(404, 'COMPANY_NOT_FOUND', 'Company not found');
  return {
    id: String(company._id),
    name: company.name,
    slug: company.slug,
    type: company.type,
    status: company.status,
    contact: company.contact || {},
    securitySettings: company.securitySettings || {},
    branding: company.branding || {},
    retentionPolicy: company.retentionPolicy || {},
    featureFlags: company.featureFlags || {},
    usageLimits: company.usageLimits || {},
    notificationPolicies: company.notificationPolicies || {},
    approvalRules: company.approvalRules || {},
    onboarding: company.onboarding || {},
  };
}

async function updateEnterpriseSection(companyId, section, payload = {}, actor = {}) {
  const company = await Company.findById(companyId);
  if (!company) throw new AdminError(404, 'COMPANY_NOT_FOUND', 'Company not found');

  const allowedSections = new Set([
    'branding',
    'retentionPolicy',
    'featureFlags',
    'usageLimits',
    'notificationPolicies',
    'approvalRules',
    'securitySettings',
  ]);
  if (!allowedSections.has(section)) {
    throw new AdminError(400, 'INVALID_SECTION', `Unsupported configuration section: ${section}`);
  }

  if (section === 'featureFlags') {
    const flags = new Map(company.featureFlags || []);
    for (const [k, v] of Object.entries(payload)) {
      if (typeof v === 'boolean') flags.set(k, v);
    }
    company.featureFlags = flags;
  } else if (section === 'branding') {
    const cur = company.branding?.toObject?.() || { ...(company.branding || {}) };
    if (payload.logoUrl !== undefined) cur.logoUrl = String(payload.logoUrl).trim();
    if (payload.primaryColor !== undefined) cur.primaryColor = String(payload.primaryColor).trim();
    if (payload.supportEmail !== undefined) cur.supportEmail = String(payload.supportEmail).trim().toLowerCase();
    if (payload.customDomain !== undefined) cur.customDomain = String(payload.customDomain).trim().toLowerCase();
    company.branding = cur;
  } else if (section === 'retentionPolicy') {
    const cur = company.retentionPolicy?.toObject?.() || { ...(company.retentionPolicy || {}) };
    if (payload.auditLogDays !== undefined) cur.auditLogDays = Math.max(30, Math.min(3650, Number(payload.auditLogDays) || 365));
    if (payload.documentRetentionDays !== undefined) cur.documentRetentionDays = Math.max(90, Math.min(3650, Number(payload.documentRetentionDays) || 2555));
    if (payload.financialRecordDays !== undefined) cur.financialRecordDays = Math.max(365, Math.min(3650, Number(payload.financialRecordDays) || 2555));
    company.retentionPolicy = cur;
  } else if (section === 'usageLimits') {
    const cur = company.usageLimits?.toObject?.() || { ...(company.usageLimits || {}) };
    if (payload.maxUsers !== undefined) cur.maxUsers = Math.max(1, Number(payload.maxUsers) || 100);
    if (payload.maxMonthlyLoads !== undefined) cur.maxMonthlyLoads = Math.max(1, Number(payload.maxMonthlyLoads) || 5000);
    if (payload.maxStorageMb !== undefined) cur.maxStorageMb = Math.max(100, Number(payload.maxStorageMb) || 10240);
    company.usageLimits = cur;
  } else if (section === 'notificationPolicies') {
    const cur = company.notificationPolicies?.toObject?.() || { ...(company.notificationPolicies || {}) };
    if (['realtime', 'hourly', 'daily', 'off'].includes(payload.digestFrequency)) cur.digestFrequency = payload.digestFrequency;
    if (payload.escalateLateLoadsMinutes !== undefined) cur.escalateLateLoadsMinutes = Math.max(5, Math.min(1440, Number(payload.escalateLateLoadsMinutes) || 30));
    if (payload.notifyOnComplianceExpiryDays !== undefined) cur.notifyOnComplianceExpiryDays = Math.max(1, Math.min(90, Number(payload.notifyOnComplianceExpiryDays) || 14));
    if (payload.channels && typeof payload.channels === 'object') {
      cur.channels = {
        email: payload.channels.email !== undefined ? Boolean(payload.channels.email) : Boolean(cur.channels?.email ?? true),
        sms: payload.channels.sms !== undefined ? Boolean(payload.channels.sms) : Boolean(cur.channels?.sms ?? false),
        push: payload.channels.push !== undefined ? Boolean(payload.channels.push) : Boolean(cur.channels?.push ?? true),
        inApp: payload.channels.inApp !== undefined ? Boolean(payload.channels.inApp) : Boolean(cur.channels?.inApp ?? true),
      };
    }
    company.notificationPolicies = cur;
  } else if (section === 'approvalRules') {
    const cur = company.approvalRules?.toObject?.() || { ...(company.approvalRules || {}) };
    if (payload.highValueLoadThreshold !== undefined) cur.highValueLoadThreshold = Math.max(0, Number(payload.highValueLoadThreshold) || 0);
    if (payload.requireDualApprovalAbove !== undefined) cur.requireDualApprovalAbove = Math.max(0, Number(payload.requireDualApprovalAbove) || 0);
    if (payload.requireComplianceSignoffForNewCarrier !== undefined) cur.requireComplianceSignoffForNewCarrier = Boolean(payload.requireComplianceSignoffForNewCarrier);
    if (payload.autoApproveLowRiskCarriers !== undefined) cur.autoApproveLowRiskCarriers = Boolean(payload.autoApproveLowRiskCarriers);
    company.approvalRules = cur;
  } else if (section === 'securitySettings') {
    const cur = company.securitySettings?.toObject?.() || { ...(company.securitySettings || {}) };
    if (payload.requireMfa !== undefined) cur.requireMfa = Boolean(payload.requireMfa);
    if (payload.requireTrustedDevice !== undefined) cur.requireTrustedDevice = Boolean(payload.requireTrustedDevice);
    if (payload.sessionTimeoutMinutes !== undefined) cur.sessionTimeoutMinutes = Math.max(15, Math.min(43200, Number(payload.sessionTimeoutMinutes) || 480));
    if (payload.maxConcurrentSessions !== undefined) cur.maxConcurrentSessions = Math.max(1, Math.min(100, Number(payload.maxConcurrentSessions) || 10));
    company.securitySettings = cur;
  }

  company.updatedAt = new Date();
  await company.save();

  await recordAuditEvent({
    companyId: company._id,
    actorId: actor.id,
    actorRole: actor.role,
    action: `ENTERPRISE_${section.toUpperCase()}_UPDATED`,
    entityType: 'Company',
    entityId: company._id,
    summary: `Updated enterprise ${section}`,
    metadata: payload,
    severity: 'info',
  });

  return getEnterpriseConfig(companyId);
}

async function listCustomRoles(companyId) {
  const roles = await CustomRole.find({ company: companyId }).sort({ name: 1 }).lean();
  return {
    roles: roles.map((r) => ({ ...r, id: String(r._id) })),
    availablePermissions: Object.entries(PERMISSIONS).map(([key, val]) => ({
      key,
      description: val.description,
      category: val.category,
    })),
  };
}

async function createCustomRole(companyId, { name, description, permissions = [] }, actor = {}) {
  if (!name || !String(name).trim()) {
    throw new AdminError(400, 'VALIDATION_ERROR', 'Role name is required');
  }
  const slug = slugify(name);
  const validPerms = Array.from(new Set(permissions.filter((p) => Boolean(PERMISSIONS[p]))));
  if (validPerms.length === 0) {
    throw new AdminError(400, 'VALIDATION_ERROR', 'At least one valid permission is required');
  }
  const existing = await CustomRole.findOne({ company: companyId, slug });
  if (existing) {
    throw new AdminError(409, 'ROLE_EXISTS', `A custom role named "${name}" already exists`);
  }
  const role = await CustomRole.create({
    company: companyId,
    name: String(name).trim(),
    slug,
    description: String(description || '').trim(),
    permissions: validPerms,
    createdBy: actor.id,
  });

  await recordAuditEvent({
    companyId,
    actorId: actor.id,
    actorRole: actor.role,
    action: 'CUSTOM_ROLE_CREATED',
    entityType: 'CustomRole',
    entityId: role._id,
    summary: `Created custom role ${role.name}`,
    metadata: { permissions: validPerms },
    severity: 'info',
  });

  return { ...role.toObject(), id: String(role._id) };
}

async function updateCustomRole(companyId, roleId, { name, description, permissions, isActive }, actor = {}) {
  const role = await CustomRole.findOne({ _id: roleId, company: companyId });
  if (!role) throw new AdminError(404, 'ROLE_NOT_FOUND', 'Custom role not found');
  if (name !== undefined && String(name).trim()) {
    role.name = String(name).trim();
    role.slug = slugify(name);
  }
  if (description !== undefined) role.description = String(description).trim();
  if (Array.isArray(permissions)) {
    const validPerms = Array.from(new Set(permissions.filter((p) => Boolean(PERMISSIONS[p]))));
    if (validPerms.length === 0) throw new AdminError(400, 'VALIDATION_ERROR', 'At least one valid permission is required');
    role.permissions = validPerms;
  }
  if (isActive !== undefined) role.isActive = Boolean(isActive);
  await role.save();

  await recordAuditEvent({
    companyId,
    actorId: actor.id,
    actorRole: actor.role,
    action: 'CUSTOM_ROLE_UPDATED',
    entityType: 'CustomRole',
    entityId: role._id,
    summary: `Updated custom role ${role.name}`,
    metadata: { permissions: role.permissions, isActive: role.isActive },
    severity: 'info',
  });

  return { ...role.toObject(), id: String(role._id) };
}

async function deleteCustomRole(companyId, roleId, actor = {}) {
  const role = await CustomRole.findOneAndDelete({ _id: roleId, company: companyId });
  if (!role) throw new AdminError(404, 'ROLE_NOT_FOUND', 'Custom role not found');

  await recordAuditEvent({
    companyId,
    actorId: actor.id,
    actorRole: actor.role,
    action: 'CUSTOM_ROLE_DELETED',
    entityType: 'CustomRole',
    entityId: role._id,
    summary: `Deleted custom role ${role.name}`,
    severity: 'warning',
  });

  return { deleted: true, id: String(role._id) };
}

async function listCompanySessions(companyId) {
  const sessions = await Session.find({
    company: companyId,
    revokedAt: null,
    expiresAt: { $gt: new Date() },
  })
    .populate('user', 'name email role')
    .sort({ lastActiveAt: -1 })
    .limit(200)
    .lean();

  return sessions.map((s) => ({
    id: String(s._id),
    user: s.user ? { id: String(s.user._id), name: s.user.name, email: s.user.email, role: s.user.role } : null,
    ipAddress: s.ipAddress || null,
    userAgent: s.userAgent || null,
    trustedDevice: Boolean(s.trustedDevice),
    mfaVerified: Boolean(s.mfaVerified),
    lastActiveAt: s.lastActiveAt || s.createdAt,
    expiresAt: s.expiresAt,
  }));
}

async function revokeCompanySession(companyId, sessionId, actor = {}) {
  const session = await Session.findOne({ _id: sessionId, company: companyId });
  if (!session) throw new AdminError(404, 'SESSION_NOT_FOUND', 'Session not found');
  if (!session.revokedAt) {
    session.revokedAt = new Date();
    session.revokedReason = 'admin_revoke';
    await session.save();
  }

  await recordAuditEvent({
    companyId,
    actorId: actor.id,
    actorRole: actor.role,
    action: 'ADMIN_SESSION_REVOKED',
    entityType: 'Session',
    entityId: session._id,
    summary: `Admin revoked session ${sessionId}`,
    severity: 'warning',
  });

  return { revoked: true, id: String(session._id) };
}

async function searchAuditLogs(companyId, { q, action, entityType, severity, startDate, endDate, limit = 50, page = 1 } = {}) {
  const filter = { company: companyId };
  if (action) filter.action = action;
  if (entityType) filter.entityType = entityType;
  if (severity) filter.severity = severity;
  if (startDate || endDate) {
    filter.occurredAt = {};
    if (startDate) filter.occurredAt.$gte = new Date(startDate);
    if (endDate) filter.occurredAt.$lte = new Date(endDate);
  }
  if (q && String(q).trim()) {
    const regex = new RegExp(String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ action: regex }, { summary: regex }, { entityType: regex }];
  }

  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 50));
  const safePage = Math.max(1, Number(page) || 1);
  const skip = (safePage - 1) * safeLimit;

  const [events, total] = await Promise.all([
    AuditEvent.find(filter)
      .populate('actor', 'name email')
      .sort({ occurredAt: -1, createdAt: -1 })
      .skip(skip)
      .limit(safeLimit)
      .lean(),
    AuditEvent.countDocuments(filter),
  ]);

  return {
    total,
    page: safePage,
    limit: safeLimit,
    events: events.map((e) => ({
      id: String(e._id),
      action: e.action,
      entityType: e.entityType,
      entityId: e.entityId ? String(e.entityId) : null,
      summary: e.summary || '',
      severity: e.severity || 'info',
      actor: e.actor ? { id: String(e.actor._id), name: e.actor.name, email: e.actor.email } : null,
      actorRole: e.actorRole || null,
      occurredAt: e.occurredAt || e.createdAt,
    })),
  };
}

function formatAuditLogsCsv(events) {
  const escape = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const header = ['ID', 'Occurred At', 'Action', 'Entity Type', 'Entity ID', 'Severity', 'Actor Email', 'Actor Role', 'Summary'];
  const rows = events.map((e) => [
    escape(e.id),
    escape(e.occurredAt ? new Date(e.occurredAt).toISOString() : ''),
    escape(e.action),
    escape(e.entityType),
    escape(e.entityId || ''),
    escape(e.severity),
    escape(e.actor?.email || ''),
    escape(e.actorRole || ''),
    escape(e.summary || ''),
  ].join(','));
  return [header.join(','), ...rows].join('\n');
}

async function getUsageSummary(companyId) {
  const company = await Company.findById(companyId).lean();
  if (!company) throw new AdminError(404, 'COMPANY_NOT_FOUND', 'Company not found');

  const startOfMonth = new Date();
  startOfMonth.setUTCDate(1);
  startOfMonth.setUTCHours(0, 0, 0, 0);

  const [activeUsers, monthlyLoads, docAgg] = await Promise.all([
    Membership.countDocuments({ company: companyId, isActive: true }),
    Load.countDocuments({ company: companyId, createdAt: { $gte: startOfMonth } }),
    CarrierDocument.aggregate([
      { $match: { company: company._id } },
      { $group: { _id: null, totalBytes: { $sum: { $ifNull: ['$fileSize', 0] } } } },
    ]),
  ]);

  const storageMb = Number(((docAgg[0]?.totalBytes || 0) / (1024 * 1024)).toFixed(2));
  const limits = company.usageLimits || { maxUsers: 100, maxMonthlyLoads: 5000, maxStorageMb: 10240 };

  return {
    usage: {
      activeUsers,
      monthlyLoads,
      storageMb,
    },
    limits,
    utilizationPct: {
      users: limits.maxUsers ? Math.round((activeUsers / limits.maxUsers) * 100) : 0,
      monthlyLoads: limits.maxMonthlyLoads ? Math.round((monthlyLoads / limits.maxMonthlyLoads) * 100) : 0,
      storage: limits.maxStorageMb ? Math.round((storageMb / limits.maxStorageMb) * 100) : 0,
    },
  };
}

async function onboardTenant(companyId, payload = {}, actor = {}) {
  const company = await Company.findById(companyId);
  if (!company) throw new AdminError(404, 'COMPANY_NOT_FOUND', 'Company not found');

  await VettingConfiguration.findOneAndUpdate(
    { company: companyId },
    { $setOnInsert: { company: companyId } },
    { upsert: true, new: true }
  );

  if (payload.branding) {
    company.branding = { ...(company.branding?.toObject?.() || {}), ...payload.branding };
  }
  company.status = 'active';
  company.onboarding = {
    ...(company.onboarding?.toObject?.() || {}),
    completedAt: new Date(),
    completedBy: actor.id,
  };
  company.updatedAt = new Date();
  await company.save();

  await recordAuditEvent({
    companyId: company._id,
    actorId: actor.id,
    actorRole: actor.role,
    action: 'TENANT_ONBOARDED',
    entityType: 'Company',
    entityId: company._id,
    summary: `Completed enterprise onboarding for ${company.name}`,
    severity: 'info',
  });

  return getEnterpriseConfig(companyId);
}

async function offboardTenant(companyId, reason = 'Customer offboarding requested', actor = {}) {
  const company = await Company.findById(companyId);
  if (!company) throw new AdminError(404, 'COMPANY_NOT_FOUND', 'Company not found');

  const revokeRes = await Session.updateMany(
    { company: companyId, revokedAt: null },
    { $set: { revokedAt: new Date(), revokedReason: 'account_suspended' } }
  );

  company.status = 'suspended';
  company.onboarding = {
    ...(company.onboarding?.toObject?.() || {}),
    offboardedAt: new Date(),
    offboardedBy: actor.id,
    offboardReason: String(reason).trim(),
  };
  company.updatedAt = new Date();
  await company.save();

  await recordAuditEvent({
    companyId: company._id,
    actorId: actor.id,
    actorRole: actor.role,
    action: 'TENANT_OFFBOARDED',
    entityType: 'Company',
    entityId: company._id,
    summary: `Offboarded tenant ${company.name}: ${reason}`,
    metadata: { sessionsRevoked: revokeRes.modifiedCount || 0 },
    severity: 'warning',
  });

  return {
    companyId: String(company._id),
    status: company.status,
    sessionsRevoked: revokeRes.modifiedCount || 0,
    offboardedAt: company.onboarding.offboardedAt,
  };
}

module.exports = {
  AdminError,
  getEnterpriseConfig,
  updateEnterpriseSection,
  listCustomRoles,
  createCustomRole,
  updateCustomRole,
  deleteCustomRole,
  listCompanySessions,
  revokeCompanySession,
  searchAuditLogs,
  formatAuditLogsCsv,
  getUsageSummary,
  onboardTenant,
  offboardTenant,
  evaluateRetentionPolicy,
};
