const mongoose = require('mongoose');
const Carrier = require('../models/Carrier');
const CarrierDocument = require('../models/CarrierDocument');
const Load = require('../models/Load');
const Tender = require('../models/Tender');
const Payable = require('../models/Payable');
const { getQualificationHistory } = require('./carrierQualification');
const { uploadFile } = require('./storageService');
const { viewTender, acceptTender, rejectTender, counterTender } = require('./tenderService');
const { updateLoadStatus, recordPOD } = require('./freightWorkflow');
const { recordAuditEvent } = require('./auditService');

class CarrierPortalError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function resolveOwnCarrier(companyId, userId) {
  if (!companyId || !userId) {
    throw new CarrierPortalError(403, 'PORTAL_CONTEXT_REQUIRED', 'Active company context and user are required.');
  }
  const carrier = await Carrier.findOne({
    company: companyId,
    portalUsers: userId,
    isArchived: false,
    isDemoData: false,
  });
  if (!carrier) {
    throw new CarrierPortalError(404, 'CARRIER_PROFILE_NOT_FOUND', 'No carrier profile linked to your portal account in this company.');
  }
  return carrier;
}

async function registerCarrierProfile({ companyId, userId, payload = {} }) {
  if (!payload.legalName || !payload.dotNumber || !payload.mcNumber) {
    throw new CarrierPortalError(400, 'REQUIRED_FIELDS', 'legalName, dotNumber, and mcNumber are required.');
  }

  const existingOwn = await Carrier.findOne({ company: companyId, portalUsers: userId, isArchived: false, isDemoData: false });
  if (existingOwn) {
    throw new CarrierPortalError(409, 'PORTAL_CARRIER_EXISTS', 'A carrier profile is already linked to your account in this company.');
  }

  const carrier = await Carrier.create({
    company: companyId,
    legalName: String(payload.legalName).trim(),
    dbaName: payload.dbaName ? String(payload.dbaName).trim() : undefined,
    dotNumber: String(payload.dotNumber).trim(),
    mcNumber: String(payload.mcNumber).trim(),
    contact: payload.contact || {},
    contacts: Array.isArray(payload.contacts) ? payload.contacts : [],
    equipment: Array.isArray(payload.equipment) ? payload.equipment : [],
    taxInfo: payload.taxInfo
      ? {
          w9Status: 'SUBMITTED',
          legalEntityType: payload.taxInfo.legalEntityType,
          einLast4: payload.taxInfo.einLast4 ? String(payload.taxInfo.einLast4).slice(-4) : undefined,
          taxClassification: payload.taxInfo.taxClassification,
          submittedAt: new Date(),
        }
      : undefined,
    authorityStatus: 'PENDING',
    authorityGrantDate: payload.authorityGrantDate ? new Date(payload.authorityGrantDate) : new Date(),
    safetyRating: 'NONE',
    overallStatus: 'UNKNOWN',
    portalUsers: [userId],
    createdBy: userId,
    updatedBy: userId,
    isDemoData: false,
  });

  await recordAuditEvent({
    companyId,
    actorId: userId,
    action: 'CARRIER_PORTAL_REGISTERED',
    entityType: 'Carrier',
    entityId: carrier._id,
    summary: `Carrier self-registered via portal: ${carrier.legalName}`,
    severity: 'info',
  });

  return carrier;
}

async function getPortalProfile({ companyId, userId }) {
  const carrier = await resolveOwnCarrier(companyId, userId);
  const [qualificationHistory, documents] = await Promise.all([
    getQualificationHistory(carrier._id, companyId),
    CarrierDocument.find({ company: companyId, carrier: carrier._id, isArchived: false }).sort({ createdAt: -1 }),
  ]);

  const now = new Date();
  const in30Days = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  const expiryAlerts = [];

  for (const policy of carrier.insurancePolicies || []) {
    if (policy.expirationDate && new Date(policy.expirationDate) <= in30Days) {
      expiryAlerts.push({
        source: 'INSURANCE',
        type: policy.policyType,
        identifier: policy.policyNumber,
        expirationDate: policy.expirationDate,
        severity: new Date(policy.expirationDate) <= now ? 'high' : 'medium',
      });
    }
  }
  for (const doc of documents) {
    if (doc.expirationDate && new Date(doc.expirationDate) <= in30Days) {
      expiryAlerts.push({
        source: 'DOCUMENT',
        type: doc.documentType,
        identifier: doc.originalFilename,
        expirationDate: doc.expirationDate,
        severity: new Date(doc.expirationDate) <= now ? 'high' : 'medium',
      });
    }
  }

  return { carrier, qualificationHistory, documents, expiryAlerts };
}

async function updatePortalProfile({ companyId, userId, payload = {} }) {
  const carrier = await resolveOwnCarrier(companyId, userId);

  // Strict security guardrail: carriers CANNOT self-approve, set overallStatus, authorityStatus, or verified policies.
  const forbiddenKeys = ['overallStatus', 'authorityStatus', 'safetyRating', 'fmcsaMetrics', 'company', 'portalUsers', 'isDemoData', '_id'];
  for (const key of forbiddenKeys) {
    if (Object.prototype.hasOwnProperty.call(payload, key)) {
      throw new CarrierPortalError(403, 'FORBIDDEN_SELF_VERIFICATION', `Carriers cannot self-modify protected compliance field: ${key}`);
    }
  }

  if (payload.legalName) carrier.legalName = String(payload.legalName).trim();
  if (payload.dbaName !== undefined) carrier.dbaName = String(payload.dbaName || '').trim();
  if (payload.contact) carrier.contact = { ...(carrier.contact?.toObject?.() || carrier.contact || {}), ...payload.contact };
  if (Array.isArray(payload.contacts)) carrier.contacts = payload.contacts;
  if (Array.isArray(payload.equipment)) carrier.equipment = payload.equipment;
  if (Array.isArray(payload.drivers)) carrier.drivers = payload.drivers;
  if (payload.taxInfo) {
    carrier.taxInfo = {
      ...(carrier.taxInfo?.toObject?.() || carrier.taxInfo || {}),
      legalEntityType: payload.taxInfo.legalEntityType ?? carrier.taxInfo?.legalEntityType,
      einLast4: payload.taxInfo.einLast4 ? String(payload.taxInfo.einLast4).slice(-4) : carrier.taxInfo?.einLast4,
      taxClassification: payload.taxInfo.taxClassification ?? carrier.taxInfo?.taxClassification,
      w9Status: 'SUBMITTED',
      submittedAt: new Date(),
    };
  }
  if (Array.isArray(payload.insurancePolicies)) {
    carrier.insurancePolicies = payload.insurancePolicies.map((p) => ({
      ...p,
      verificationStatus: 'UNVERIFIED',
      verifiedBy: undefined,
      verifiedAt: undefined,
    }));
  }

  carrier.updatedBy = userId;
  await carrier.save();

  await recordAuditEvent({
    companyId,
    actorId: userId,
    action: 'CARRIER_PORTAL_PROFILE_UPDATED',
    entityType: 'Carrier',
    entityId: carrier._id,
    summary: `Carrier updated self-service profile: ${carrier.legalName}`,
    severity: 'info',
  });

  return carrier;
}

async function submitPortalDocument({ companyId, userId, file, body = {}, replaceDocumentId = null }) {
  const carrier = await resolveOwnCarrier(companyId, userId);
  if (!file) throw new CarrierPortalError(400, 'NO_FILE', 'Document file is required.');

  const docType = body.documentType || 'OTHER';
  if (replaceDocumentId) {
    const oldDoc = await CarrierDocument.findOne({ _id: replaceDocumentId, company: companyId, carrier: carrier._id });
    if (!oldDoc) throw new CarrierPortalError(404, 'DOCUMENT_NOT_FOUND', 'Original document not found for carrier.');
    oldDoc.isArchived = true;
    oldDoc.archivedAt = new Date();
    oldDoc.archivedBy = userId;
    await oldDoc.save();
  }

  const uploaded = await uploadFile(file.buffer, file.originalname, file.mimetype);
  const latestVersion = await CarrierDocument.findOne({ company: companyId, carrier: carrier._id }).sort({ version: -1 });
  const nextVersion = latestVersion ? Number(latestVersion.version || 0) + 1 : 1;

  const doc = await CarrierDocument.create({
    company: companyId,
    carrier: carrier._id,
    documentType: docType,
    originalFilename: uploaded.originalFilename || file.originalname,
    mimeType: uploaded.mimeType || file.mimetype,
    fileSize: uploaded.fileSize || file.buffer.length,
    storageKey: uploaded.storageKey,
    verificationStatus: 'PENDING',
    version: nextVersion,
    expirationDate: body.expirationDate ? new Date(body.expirationDate) : undefined,
    uploadedBy: userId,
    uploadedAt: new Date(),
    isDemoData: false,
  });

  if (docType === 'W9') {
    carrier.taxInfo = {
      ...(carrier.taxInfo?.toObject?.() || carrier.taxInfo || {}),
      w9Status: 'SUBMITTED',
      w9DocumentId: doc._id,
      submittedAt: new Date(),
    };
    await carrier.save();
  }

  await recordAuditEvent({
    companyId,
    actorId: userId,
    action: replaceDocumentId ? 'CARRIER_PORTAL_DOC_REPLACED' : 'CARRIER_PORTAL_DOC_UPLOADED',
    entityType: 'CarrierDocument',
    entityId: doc._id,
    summary: `Carrier portal ${replaceDocumentId ? 'replaced' : 'uploaded'} ${docType} document`,
    severity: 'info',
  });

  return doc;
}

async function submitComplianceResponse({ companyId, userId, body = {} }) {
  const carrier = await resolveOwnCarrier(companyId, userId);
  if (!body.questionKey || !body.response) {
    throw new CarrierPortalError(400, 'REQUIRED_FIELDS', 'questionKey and response are required.');
  }

  carrier.complianceResponses.push({
    questionKey: String(body.questionKey).trim(),
    question: body.question ? String(body.question).trim() : undefined,
    response: String(body.response).trim(),
    evidenceDocumentId: body.evidenceDocumentId || undefined,
    respondedBy: userId,
    respondedAt: new Date(),
    status: 'SUBMITTED',
  });
  carrier.updatedBy = userId;
  await carrier.save();

  await recordAuditEvent({
    companyId,
    actorId: userId,
    action: 'CARRIER_COMPLIANCE_RESPONSE',
    entityType: 'Carrier',
    entityId: carrier._id,
    summary: `Carrier submitted compliance response for ${body.questionKey}`,
    severity: 'info',
  });

  return carrier.complianceResponses;
}

async function listOwnTenders({ companyId, userId }) {
  const carrier = await resolveOwnCarrier(companyId, userId);
  return Tender.find({ company: companyId, carrier: carrier._id })
    .populate('load', 'loadNumber status origin destination commodity equipmentType')
    .sort({ sentAt: -1 });
}

async function respondOwnTender({ companyId, userId, tenderId, action, body = {} }) {
  const carrier = await resolveOwnCarrier(companyId, userId);
  const tender = await Tender.findOne({ _id: tenderId, company: companyId, carrier: carrier._id });
  if (!tender) {
    throw new CarrierPortalError(404, 'TENDER_NOT_FOUND', 'Tender not found for your carrier profile.');
  }

  if (action === 'view') return viewTender({ tenderId, companyId, userId });
  if (action === 'accept') return acceptTender({ tenderId, companyId, userId, notes: body.notes || '' });
  if (action === 'reject') return rejectTender({ tenderId, companyId, userId, reason: body.reason || '' });
  if (action === 'counter') {
    if (!body.rate) throw new CarrierPortalError(400, 'RATE_REQUIRED', 'Counter rate is required.');
    return counterTender({ tenderId, companyId, userId, rate: Number(body.rate), reason: body.reason || '' });
  }
  throw new CarrierPortalError(400, 'INVALID_ACTION', 'Unsupported carrier tender action.');
}

async function listOwnLoads({ companyId, userId }) {
  const carrier = await resolveOwnCarrier(companyId, userId);
  return Load.find({ company: companyId, assignedCarrier: carrier._id, isDemoData: false }).sort({ createdAt: -1 });
}

async function updateOwnLoadStatus({ companyId, userId, loadId, body = {} }) {
  const carrier = await resolveOwnCarrier(companyId, userId);
  const load = await Load.findOne({ _id: loadId, company: companyId, assignedCarrier: carrier._id, isDemoData: false });
  if (!load) {
    throw new CarrierPortalError(404, 'LOAD_NOT_FOUND', 'Load not assigned to your carrier profile.');
  }
  return updateLoadStatus({
    loadId,
    newStatus: body.status,
    userId,
    notes: body.notes || 'Updated via carrier portal',
    documentUri: body.documentUri,
    conditionAtDelivery: body.conditionAtDelivery,
    companyId,
    isDemoData: false,
  });
}

async function submitOwnPod({ companyId, userId, loadId, body = {} }) {
  const carrier = await resolveOwnCarrier(companyId, userId);
  const load = await Load.findOne({ _id: loadId, company: companyId, assignedCarrier: carrier._id, isDemoData: false });
  if (!load) {
    throw new CarrierPortalError(404, 'LOAD_NOT_FOUND', 'Load not assigned to your carrier profile.');
  }
  return recordPOD({
    loadId,
    userId,
    signedBy: body.signedBy,
    documentUri: body.documentUri,
    conditionAtDelivery: body.conditionAtDelivery || 'GOOD',
    notes: body.notes || 'Submitted via carrier portal',
    companyId,
    isDemoData: false,
  });
}

async function listOwnPayables({ companyId, userId }) {
  const carrier = await resolveOwnCarrier(companyId, userId);
  return Payable.find({ company: companyId, carrier: carrier._id, isDemoData: false }).sort({ createdAt: -1 });
}

module.exports = {
  CarrierPortalError,
  registerCarrierProfile,
  getPortalProfile,
  updatePortalProfile,
  submitPortalDocument,
  submitComplianceResponse,
  listOwnTenders,
  respondOwnTender,
  listOwnLoads,
  updateOwnLoadStatus,
  submitOwnPod,
  listOwnPayables,
};
