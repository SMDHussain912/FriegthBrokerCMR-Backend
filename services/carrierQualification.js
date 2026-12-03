const mongoose = require('mongoose');
const Carrier = require('../models/Carrier');
const { recordAuditEvent } = require('./auditService');
const { safeFetch } = require('./urlSafety');

/**
 * Carrier Qualification Service - Complete onboarding and vetting workflow
 * 
 * Handles:
 * - Carrier onboarding with identity verification
 * - Real FMCSA authority verification (adapter pattern)
 * - Real insurance verification (adapter pattern)
 * - Qualification versioning and history
 * - Approval/rejection/suspension workflow
 * - Automatic expiry alerts
 */

// Verification states
const VERIFICATION_STATES = {
  VERIFIED: 'VERIFIED',
  NOT_VERIFIED: 'NOT_VERIFIED',
  STALE: 'STALE',
  PROVIDER_UNAVAILABLE: 'PROVIDER_UNAVAILABLE',
  MANUAL_REVIEW_REQUIRED: 'MANUAL_REVIEW_REQUIRED',
  SIMULATED: 'SIMULATED'
};

// Carrier qualification statuses
const QUALIFICATION_STATUSES = {
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  SUSPENDED: 'SUSPENDED',
  EXPIRED: 'EXPIRED',
  REACTIVATED: 'REACTIVATED'
};

/**
 * FMCSA Provider Adapter Interface
 * Real implementation would call FMCSA APIs
 */
class FMCSAProvider {
  constructor(config = {}) {
    this.apiKey = config.apiKey || process.env.FMCSA_API_KEY;
    this.baseUrl = (config.baseUrl || process.env.FMCSA_BASE_URL || 'https://mobile.fmcsa.dot.gov/qc/services').replace(/\/$/, '');
    this.timeout = config.timeout || 10000;
  }

  isConfigured() {
    return Boolean(this.apiKey && String(this.apiKey).trim());
  }

  async getAuthorityStatus(dotNumber) {
    if (!this.isConfigured()) {
      return {
        source: 'FMCSA SAFER (Simulated - API Key Not Configured)',
        timestamp: new Date(),
        authorityStatus: 'UNKNOWN',
        verificationStatus: VERIFICATION_STATES.PROVIDER_UNAVAILABLE,
        isMock: true,
        isSimulated: true,
        rawData: { dotNumber },
      };
    }
    const res = await safeFetch(`${this.baseUrl}/carriers/${encodeURIComponent(dotNumber)}?webKey=${encodeURIComponent(this.apiKey)}`, {
      method: 'GET',
      signal: AbortSignal.timeout(this.timeout),
    });
    if (!res.ok) {
      throw new Error(`FMCSA authority lookup failed (${res.status})`);
    }
    const data = await res.json();
    const carrierData = data?.content?.carrier || {};
    const statusMap = { A: 'ACTIVE', I: 'INACTIVE', P: 'PENDING', R: 'REVOKED' };
    return {
      source: 'FMCSA SAFER Live API',
      timestamp: new Date(),
      authorityStatus: statusMap[carrierData.allowedToOperate] || carrierData.statusCode || 'UNKNOWN',
      authorityGrantDate: carrierData.mcs150FormDate ? new Date(carrierData.mcs150FormDate) : undefined,
      operatingStatus: carrierData.carrierOperation?.carrierOperationDesc || 'UNKNOWN',
      verificationStatus: VERIFICATION_STATES.VERIFIED,
      isMock: false,
      isSimulated: false,
      rawData: carrierData,
    };
  }

  async getSafetyRating(dotNumber) {
    if (!this.isConfigured()) {
      return {
        source: 'FMCSA SMS (Simulated - API Key Not Configured)',
        timestamp: new Date(),
        safetyRating: 'NONE',
        verificationStatus: VERIFICATION_STATES.PROVIDER_UNAVAILABLE,
        isMock: true,
        isSimulated: true,
      };
    }
    const res = await safeFetch(`${this.baseUrl}/carriers/${encodeURIComponent(dotNumber)}/basics?webKey=${encodeURIComponent(this.apiKey)}`, {
      method: 'GET',
      signal: AbortSignal.timeout(this.timeout),
    });
    if (!res.ok) {
      throw new Error(`FMCSA SMS lookup failed (${res.status})`);
    }
    const data = await res.json();
    return {
      source: 'FMCSA SMS Live API',
      timestamp: new Date(),
      safetyRating: data?.content?.safetyRating || 'NONE',
      verificationStatus: VERIFICATION_STATES.VERIFIED,
      isMock: false,
      isSimulated: false,
      rawData: data?.content || {},
    };
  }

  async getCensusData(dotNumber) {
    if (!this.isConfigured()) {
      return {
        source: 'FMCSA Census (Simulated - API Key Not Configured)',
        timestamp: new Date(),
        verificationStatus: VERIFICATION_STATES.PROVIDER_UNAVAILABLE,
        isMock: true,
        isSimulated: true,
      };
    }
    return this.getAuthorityStatus(dotNumber);
  }

  async healthCheck() {
    return this.isConfigured();
  }
}

class InsuranceProvider {
  constructor(config = {}) {
    this.apiKey = config.apiKey || process.env.INSURANCE_API_KEY;
    this.baseUrl = (config.baseUrl || process.env.INSURANCE_API_URL || '').replace(/\/$/, '');
    this.timeout = config.timeout || 10000;
  }

  isConfigured() {
    return Boolean(this.apiKey && this.baseUrl);
  }

  async verifyPolicy(policy) {
    const { policyNumber, insuranceProvider, policyType, coverageLimit, effectiveDate, expirationDate } = policy;
    const now = new Date();
    const isUnexpired = expirationDate ? new Date(expirationDate) > now : false;

    if (!this.isConfigured()) {
      // Never auto-verify with simulated/random responses
      return {
        source: `Insurance Verification Unconfigured (${insuranceProvider || 'Unknown'})`,
        timestamp: now,
        verificationStatus: VERIFICATION_STATES.SIMULATED,
        verifiedBy: 'system',
        verifiedAt: null,
        verificationNotes: 'External insurance verification provider not configured; requires manual compliance verification.',
        policyDetails: {
          policyNumber,
          policyType,
          coverageLimit,
          effectiveDate,
          expirationDate,
          isActive: false,
          daysUntilExpiry: expirationDate ? Math.ceil((new Date(expirationDate) - now) / (1000 * 60 * 60 * 24)) : null,
        },
        isMock: true,
        isSimulated: true,
      };
    }

    const res = await safeFetch(`${this.baseUrl}/verify-policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ policyNumber, insuranceProvider, policyType }),
      signal: AbortSignal.timeout(this.timeout),
    });
    if (!res.ok) {
      throw new Error(`Insurance verification provider failed (${res.status})`);
    }
    const data = await res.json();
    const confirmed = Boolean(data.verified && data.active && isUnexpired);

    return {
      source: `Insurance Provider API: ${insuranceProvider}`,
      timestamp: now,
      verificationStatus: confirmed ? VERIFICATION_STATES.VERIFIED : VERIFICATION_STATES.NOT_VERIFIED,
      verifiedBy: 'system',
      verifiedAt: now,
      verificationNotes: data.notes || (confirmed ? 'Policy confirmed active with provider' : 'Policy invalid or expired'),
      policyDetails: {
        policyNumber,
        policyType,
        coverageLimit,
        effectiveDate,
        expirationDate,
        isActive: confirmed,
        daysUntilExpiry: expirationDate ? Math.ceil((new Date(expirationDate) - now) / (1000 * 60 * 60 * 24)) : null,
      },
      isMock: false,
      isSimulated: false,
    };
  }

  async verifyPolicies(policies) {
    return Promise.all((policies || []).map((p) => this.verifyPolicy(p)));
  }

  async healthCheck() {
    return this.isConfigured();
  }
}

class DocumentVerificationProvider {
  constructor(config = {}) {
    this.ocrProvider = config.ocrProvider || process.env.OCR_PROVIDER_URL;
    this.apiKey = config.apiKey || process.env.OCR_API_KEY;
  }

  async verifyDocument(document) {
    if (!this.ocrProvider || !this.apiKey) {
      return {
        source: 'Document Verification (Manual Review Required)',
        timestamp: new Date(),
        extractedData: {},
        verificationStatus: VERIFICATION_STATES.MANUAL_REVIEW_REQUIRED,
        confidence: 0,
        isMock: true,
        isSimulated: true,
      };
    }
    const res = await safeFetch(this.ocrProvider, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ documentId: document._id, documentType: document.documentType, storageKey: document.storageKey }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      throw new Error(`OCR provider failed (${res.status})`);
    }
    const data = await res.json();
    return {
      source: 'Document AI / OCR',
      timestamp: new Date(),
      extractedData: data.extractedData || {},
      verificationStatus: data.verified ? VERIFICATION_STATES.VERIFIED : VERIFICATION_STATES.MANUAL_REVIEW_REQUIRED,
      confidence: Number(data.confidence || 0),
      isMock: false,
      isSimulated: false,
    };
  }
}

/**
 * Carrier Qualification Versioning
 */
const qualificationHistorySchema = new mongoose.Schema({
  carrier: { type: mongoose.Schema.Types.ObjectId, ref: 'Carrier', required: true, index: true },
  company: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', index: true },
  version: { type: Number, required: true },
  status: { type: String, enum: Object.values(QUALIFICATION_STATUSES), required: true },
  overallStatus: { type: String, enum: ['PASS', 'FAIL', 'NEEDS_REVIEW', 'UNKNOWN'] },
  isEligible: Boolean,
  checks: mongoose.Schema.Types.Mixed,
  evaluatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  evaluatedAt: { type: Date, default: Date.now },
  reason: String,
  reviewerNotes: String,
  reviewerRole: String,
  previousVersion: { type: mongoose.Schema.Types.ObjectId, ref: 'CarrierQualificationHistory' },
  isDemoData: { type: Boolean, default: false, index: true }
}, { timestamps: true });

qualificationHistorySchema.index({ carrier: 1, version: -1 });
qualificationHistorySchema.index({ carrier: 1, evaluatedAt: -1 });

const CarrierQualificationHistory = mongoose.model('CarrierQualificationHistory', qualificationHistorySchema);

/**
 * Create or update carrier qualification history
 */
async function createQualificationHistory(params) {
  const { carrierId, companyId, status, overallStatus, isEligible, checks, evaluatedBy, reason, reviewerNotes, reviewerRole, isDemoData = false } = params;
  
  const latest = await CarrierQualificationHistory.findOne({ carrier: carrierId }).sort({ version: -1 }).limit(1);
  const version = latest ? latest.version + 1 : 1;
  
  const history = await CarrierQualificationHistory.create({
    carrier: carrierId, company: companyId, version, status, overallStatus, isEligible, checks,
    evaluatedBy, reason, reviewerNotes, reviewerRole, previousVersion: latest?._id, isDemoData
  });
  return history;
}

/**
 * Get qualification history for a carrier
 */
async function getQualificationHistory(carrierId, companyId) {
  const filter = companyId ? { carrier: carrierId, company: companyId } : { carrier: carrierId };
  return CarrierQualificationHistory.find(filter).sort({ version: -1 }).populate('evaluatedBy', 'name email role');
}

async function resolveScopedCarrier(carrierId, companyId, session) {
  const filter = companyId ? { _id: carrierId, company: companyId } : { _id: carrierId };
  const carrier = await Carrier.findOne(filter).session(session || null);
  if (!carrier) {
    const err = new Error('Carrier not found in active company');
    err.status = 404;
    err.code = 'CARRIER_NOT_FOUND';
    throw err;
  }
  return carrier;
}

/**
 * Approve carrier qualification
 */
async function approveCarrier(params) {
  const { carrierId, companyId, approvedBy, reviewerNotes, reviewerRole, reason } = params;
  const { withTransaction } = require('./transactionHelper');
  return withTransaction(async (session) => {
    const carrier = await resolveScopedCarrier(carrierId, companyId, session);
    const saveOpts = session ? { session } : undefined;
    const createOpts = session ? { session } : undefined;
    carrier.overallStatus = 'PASS';
    carrier.updatedBy = approvedBy;
    await carrier.save(saveOpts);

    const lastHist = await CarrierQualificationHistory.findOne({ carrier: carrier._id }).sort({ version: -1 }).session(session || null);
    const nextVersion = (lastHist?.version || 0) + 1;
    const history = await CarrierQualificationHistory.create([{
      carrier: carrierId,
      company: carrier.company,
      version: nextVersion,
      status: QUALIFICATION_STATUSES.APPROVED,
      overallStatus: 'PASS',
      isEligible: true,
      checks: carrier.lastEvaluation?.checks || [],
      evaluatedBy: approvedBy,
      reason: reason || 'Carrier approved after compliance review',
      reviewerNotes,
      reviewerRole,
      isDemoData: carrier.isDemoData
    }], createOpts);

    await recordAuditEvent({ action: 'CARRIER_APPROVED', entityType: 'Carrier', entityId: carrierId, companyId: carrier.company, actor: { id: approvedBy }, summary: `Carrier ${carrier.legalName} approved`, severity: 'info', metadata: { reviewerNotes, reviewerRole, reason } }, createOpts || {});
    return { carrier, history: history[0] };
  });
}

/**
 * Reject carrier qualification
 */
async function rejectCarrier(params) {
  const { carrierId, companyId, rejectedBy, reviewerNotes, reviewerRole, reason } = params;
  const { withTransaction } = require('./transactionHelper');
  return withTransaction(async (session) => {
    const carrier = await resolveScopedCarrier(carrierId, companyId, session);
    const saveOpts = session ? { session } : undefined;
    const createOpts = session ? { session } : undefined;
    carrier.overallStatus = 'FAIL';
    carrier.updatedBy = rejectedBy;
    await carrier.save(saveOpts);

    const lastHist = await CarrierQualificationHistory.findOne({ carrier: carrier._id }).sort({ version: -1 }).session(session || null);
    const nextVersion = (lastHist?.version || 0) + 1;
    const history = await CarrierQualificationHistory.create([{
      carrier: carrierId,
      company: carrier.company,
      version: nextVersion,
      status: QUALIFICATION_STATUSES.REJECTED,
      overallStatus: 'FAIL',
      isEligible: false,
      checks: carrier.lastEvaluation?.checks || [],
      evaluatedBy: rejectedBy,
      reason: reason || 'Carrier rejected after compliance review',
      reviewerNotes,
      reviewerRole,
      isDemoData: carrier.isDemoData
    }], createOpts);

    await recordAuditEvent({ action: 'CARRIER_REJECTED', entityType: 'Carrier', entityId: carrierId, companyId: carrier.company, actor: { id: rejectedBy }, summary: `Carrier ${carrier.legalName} rejected`, severity: 'warning', metadata: { reviewerNotes, reviewerRole, reason } }, createOpts || {});
    return { carrier, history: history[0] };
  });
}

/**
 * Suspend carrier qualification
 */
async function suspendCarrier(params) {
  const { carrierId, companyId, suspendedBy, reviewerNotes, reviewerRole, reason } = params;
  const { withTransaction } = require('./transactionHelper');
  return withTransaction(async (session) => {
    const carrier = await resolveScopedCarrier(carrierId, companyId, session);
    const saveOpts = session ? { session } : undefined;
    const createOpts = session ? { session } : undefined;
    carrier.overallStatus = 'FAIL';
    carrier.updatedBy = suspendedBy;
    await carrier.save(saveOpts);

    const lastHist = await CarrierQualificationHistory.findOne({ carrier: carrier._id }).sort({ version: -1 }).session(session || null);
    const nextVersion = (lastHist?.version || 0) + 1;
    const history = await CarrierQualificationHistory.create([{
      carrier: carrierId,
      company: carrier.company,
      version: nextVersion,
      status: QUALIFICATION_STATUSES.SUSPENDED,
      overallStatus: carrier.overallStatus,
      isEligible: false,
      checks: carrier.lastEvaluation?.checks || [],
      evaluatedBy: suspendedBy,
      reason: reason || 'Carrier qualification suspended',
      reviewerNotes,
      reviewerRole,
      isDemoData: carrier.isDemoData
    }], createOpts);

    await recordAuditEvent({ action: 'CARRIER_SUSPENDED', entityType: 'Carrier', entityId: carrierId, companyId: carrier.company, actor: { id: suspendedBy }, summary: `Carrier ${carrier.legalName} suspended`, severity: 'warning', metadata: { reviewerNotes, reviewerRole, reason } }, createOpts || {});
    return { carrier, history: history[0] };
  });
}

function buildBaselineLoad(config) {
  return {
    loadNumber: 'BASELINE-EVALUATION',
    commodity: 'General Freight',
    equipmentType: 'DRY_VAN',
    declaredCargoValue: Number(config?.minimumCargoLimit || 100000),
    loadRequirements: {
      minAuthorityAgeDays: Number(config?.minimumAuthorityDays || 90),
      minAutoLiability: Number(config?.minimumLiabilityLimit || 1000000),
      requireReeferEndorsement: false,
      disallowConditionalSafety: true
    }
  };
}

/**
 * Reactivate carrier qualification
 */
async function reactivateCarrier(params) {
  const { carrierId, companyId, reactivatedBy, reviewerNotes, reviewerRole, reason } = params;
  const { withTransaction } = require('./transactionHelper');
  return withTransaction(async (session) => {
    const carrier = await resolveScopedCarrier(carrierId, companyId, session);
    const saveOpts = session ? { session } : undefined;
    const createOpts = session ? { session } : undefined;

    const { evaluateCarrierForLoad } = require('./vettingEngine');
    const VettingConfiguration = mongoose.model('VettingConfiguration');
    const config = await VettingConfiguration.findOne({ company: carrier.company });
    const evaluation = evaluateCarrierForLoad(carrier, buildBaselineLoad(config));

    carrier.overallStatus = evaluation.overallStatus;
    carrier.updatedBy = reactivatedBy;
    await carrier.save(saveOpts);

    const lastHist = await CarrierQualificationHistory.findOne({ carrier: carrier._id }).sort({ version: -1 }).session(session || null);
    const nextVersion = (lastHist?.version || 0) + 1;
    const history = await CarrierQualificationHistory.create([{
      carrier: carrierId,
      company: carrier.company,
      version: nextVersion,
      status: QUALIFICATION_STATUSES.REACTIVATED,
      overallStatus: evaluation.overallStatus,
      isEligible: evaluation.isEligible,
      checks: evaluation.checks,
      evaluatedBy: reactivatedBy,
      reason: reason || 'Carrier reactivated after re-evaluation',
      reviewerNotes,
      reviewerRole,
      isDemoData: carrier.isDemoData
    }], createOpts);

    await recordAuditEvent({ action: 'CARRIER_REACTIVATED', entityType: 'Carrier', entityId: carrierId, companyId: carrier.company, actor: { id: reactivatedBy }, summary: `Carrier ${carrier.legalName} reactivated`, severity: 'info', metadata: { reviewerNotes, reviewerRole, reason, newStatus: evaluation.overallStatus } }, createOpts || {});
    return { carrier, history: history[0], evaluation };
  });
}

/**
 * Run full carrier vetting with real providers
 */
async function runFullVetting(params) {
  const { carrierId, companyId, userId, useRealProviders = false } = params;
  const carrier = await resolveScopedCarrier(carrierId, companyId, null);
  
  const fmcsa = new FMCSAProvider({ apiKey: process.env.FMCSA_API_KEY });
  const insurance = new InsuranceProvider({ apiKey: process.env.INSURANCE_API_KEY });
  const docVerify = new DocumentVerificationProvider();
  
  const results = { carrierId, carrierName: carrier.legalName, startedAt: new Date(), fmcsa: { authority: null, safety: null, census: null }, insurance: [], documents: [], errors: [] };
  
  try {
    if (carrier.dotNumber) {
      try {
        results.fmcsa.authority = await fmcsa.getAuthorityStatus(carrier.dotNumber);
        results.fmcsa.safety = await fmcsa.getSafetyRating(carrier.dotNumber);
        results.fmcsa.census = await fmcsa.getCensusData(carrier.dotNumber);
      } catch (error) { results.errors.push({ step: 'fmcsa', error: error.message }); }
    }
    
    if (carrier.insurancePolicies?.length > 0) {
      try { results.insurance = await insurance.verifyPolicies(carrier.insurancePolicies.map(p => p.toObject())); } catch (error) { results.errors.push({ step: 'insurance', error: error.message }); }
    }
    
    const { evaluateCarrierForLoad } = require('./vettingEngine');
    const VettingConfiguration = mongoose.model('VettingConfiguration');
    const config = await VettingConfiguration.findOne({ company: companyId });
    const evaluation = evaluateCarrierForLoad(carrier, buildBaselineLoad(config));

    // Security rule: simulated or unavailable provider checks cannot silently auto-approve production carriers
    const usedSimulatedEvidence = Boolean(
      results.fmcsa.authority?.isSimulated ||
      results.insurance.some((i) => i.isSimulated || i.verificationStatus === VERIFICATION_STATES.PROVIDER_UNAVAILABLE)
    );
    if (!carrier.isDemoData && usedSimulatedEvidence && evaluation.overallStatus === 'PASS') {
      evaluation.overallStatus = 'NEEDS_REVIEW';
      evaluation.isEligible = false;
    }

    const historyStatus = evaluation.overallStatus === 'PASS'
      ? QUALIFICATION_STATUSES.APPROVED
      : evaluation.overallStatus === 'FAIL'
        ? QUALIFICATION_STATUSES.REJECTED
        : QUALIFICATION_STATUSES.PENDING;

    const history = await createQualificationHistory({
      carrierId,
      companyId: carrier.company || companyId,
      status: historyStatus,
      overallStatus: evaluation.overallStatus,
      isEligible: evaluation.isEligible,
      checks: evaluation.checks,
      evaluatedBy: userId,
      reason: `Full vetting completed ${results.errors.length > 0 ? 'with provider errors' : usedSimulatedEvidence ? 'with simulated/unverified providers (manual review required)' : 'successfully'}`,
      reviewerNotes: `FMCSA: ${results.fmcsa.authority?.authorityStatus || 'N/A'}, Insurance: ${results.insurance.length} policies checked`,
      reviewerRole: 'compliance_officer',
      isDemoData: carrier.isDemoData,
    });
    
    carrier.lastEvaluation = { evaluatedAt: new Date(), evaluatedBy: userId, overallStatus: evaluation.overallStatus, isEligible: evaluation.isEligible, checks: evaluation.checks, providerResults: { fmcsa: results.fmcsa, insurance: results.insurance } };
    carrier.overallStatus = evaluation.overallStatus; carrier.updatedBy = userId; await carrier.save();
    
    await recordAuditEvent({ action: 'CARRIER_FULL_VETTING_COMPLETED', entityType: 'Carrier', entityId: carrierId, companyId, actor: { id: userId }, summary: `Full vetting completed for ${carrier.legalName}: ${evaluation.overallStatus}`, severity: evaluation.isEligible ? 'info' : 'warning', metadata: { evaluation, providerErrors: results.errors.length } });
    
    return { evaluation, history, providerResults: results };
  } catch (error) { await recordAuditEvent({ action: 'CARRIER_VETTING_FAILED', entityType: 'Carrier', entityId: carrierId, companyId, actor: { id: userId }, summary: `Full vetting failed for ${carrier.legalName}: ${error.message}`, severity: 'error' }); throw error; }
}

/**
 * Check for expiring documents and create alerts
 */
async function checkExpiringDocuments(companyId) {
  const CarrierModel = mongoose.model('Carrier');
  const CarrierDocument = mongoose.model('CarrierDocument');
  const thirtyDaysFromNow = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const sevenDaysFromNow = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  
  const carriers = await CarrierModel.find({ company: companyId, isArchived: false, isDemoData: false, 'insurancePolicies.expirationDate': { $lte: thirtyDaysFromNow } });
  const alerts = [];
  
  for (const carrier of carriers) {
    for (const policy of carrier.insurancePolicies || []) {
      const expDate = new Date(policy.expirationDate);
      if (!Number.isNaN(expDate.getTime()) && expDate <= thirtyDaysFromNow) {
        alerts.push({ type: 'INSURANCE_EXPIRING', carrierId: carrier._id, carrierName: carrier.legalName, dotNumber: carrier.dotNumber, policyType: policy.policyType, policyNumber: policy.policyNumber, expirationDate: policy.expirationDate, daysUntilExpiry: Math.ceil((expDate - new Date()) / (1000 * 60 * 60 * 24)), urgency: expDate <= sevenDaysFromNow ? 'HIGH' : 'MEDIUM' });
      }
    }
  }
  
  const docs = await CarrierDocument.find({ company: companyId, expirationDate: { $lte: thirtyDaysFromNow }, isArchived: false }).populate('carrier', 'legalName dotNumber');
  for (const doc of docs) {
    const expDate = new Date(doc.expirationDate);
    alerts.push({ type: 'DOCUMENT_EXPIRING', carrierId: doc.carrier?._id, carrierName: doc.carrier?.legalName, documentId: doc._id, documentName: doc.originalFilename, documentType: doc.documentType, expirationDate: doc.expirationDate, daysUntilExpiry: Math.ceil((expDate - new Date()) / (1000 * 60 * 60 * 24)), urgency: expDate <= sevenDaysFromNow ? 'HIGH' : 'MEDIUM' });
  }
  return alerts;
}

module.exports = { VERIFICATION_STATES, QUALIFICATION_STATUSES, FMCSAProvider, InsuranceProvider, DocumentVerificationProvider, CarrierQualificationHistory, createQualificationHistory, getQualificationHistory, approveCarrier, rejectCarrier, suspendCarrier, reactivateCarrier, runFullVetting, checkExpiringDocuments };
