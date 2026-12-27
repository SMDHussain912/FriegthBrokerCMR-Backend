const mongoose = require('mongoose');
const Tender = require('../models/Tender');
const Load = require('../models/Load');
const Carrier = require('../models/Carrier');
const NumberSequence = require('../models/NumberSequence');
const { recordAuditEvent } = require('./auditService');
const { withTransaction } = require('./transactionHelper');

const TENDER_EXPIRY_HOURS = 24;

function scopeFilter(id, companyId, isDemoData = false) {
  return isDemoData
    ? { _id: id, isDemoData: true }
    : { _id: id, company: companyId, isDemoData: false };
}

async function sendTender(params) {
  return withTransaction(async (session) => {
    const {
      loadId, carrierId, offeredRate, offeredRatePerMile,
      expiresInHours = TENDER_EXPIRY_HOURS, idempotencyKey,
      sentBy, companyId, isDemoData = false
    } = params;

    if (idempotencyKey) {
      const idempExisting = await Tender.findOne({ company: companyId, idempotencyKey }).session(session || null);
      if (idempExisting) return idempExisting;
    }

    const load = await Load.findOne(scopeFilter(loadId, companyId, isDemoData)).session(session || null);
    if (!load) throw new Error('Load not found in active company');
    if (!['POSTED', 'TENDERED'].includes(load.status)) {
      throw new Error(`Load is not available for tender (status: ${load.status})`);
    }
    if (load.assignedCarrier) {
      throw new Error('Load already has an assigned carrier');
    }

    const carrier = await Carrier.findOne(scopeFilter(carrierId, companyId, isDemoData)).session(session || null);
    if (!carrier) throw new Error('Carrier not found in active company');

    const existing = await Tender.findOne({
      company: companyId,
      load: loadId,
      carrier: carrierId,
      status: { $in: ['SENT', 'VIEWED', 'COUNTERED', 'ACCEPTED'] }
    }).session(session || null);
    if (existing) throw new Error('Active tender already exists for this carrier');

    const tenderNumber = await NumberSequence.getNextNumber(companyId, 'Tender', isDemoData);
    const expiresAt = new Date(Date.now() + expiresInHours * 60 * 60 * 1000);
    const createOpts = session ? { session } : undefined;
    const [tender] = await Tender.create([{
      company: companyId,
      load: loadId,
      loadNumber: load.loadNumber,
      carrier: carrierId,
      carrierName: carrier.legalName,
      tenderNumber,
      offeredRate,
      notes: params.notes,
      currency: params.currency,
      offeredRatePerMile,
      expiresAt,
      sentBy,
      createdBy: sentBy,
      isDemoData,
      idempotencyKey,
    }], createOpts);

    await recordAuditEvent({
      action: 'TENDER_SENT',
      entityType: 'Tender',
      entityId: tender._id,
      companyId,
      actor: { id: sentBy },
      summary: `Tender ${tenderNumber} sent to ${carrier.legalName} for load ${load.loadNumber}`,
      severity: 'info',
      metadata: { offeredRate, expiresAt },
    }, createOpts || {});

    return tender;
  });
}

async function getTender(params) {
  const { tenderId, companyId } = params;
  const tender = await Tender.findOne({ _id: tenderId, company: companyId })
    .populate('load', 'loadNumber status')
    .populate('carrier', 'legalName dotNumber mcNumber overallStatus');
  if (!tender) throw new Error('Tender not found');
  return tender;
}

async function listTenders(params) {
  const { companyId, status, carrierId, loadId, limit = 50, skip = 0, sort = '-sentAt' } = params;
  const filter = { company: companyId };
  if (status) filter.status = status;
  if (carrierId) filter.carrier = carrierId;
  if (loadId) filter.load = loadId;
  const [tenders, total] = await Promise.all([
    Tender.find(filter)
      .populate('load', 'loadNumber status origin destination')
      .populate('carrier', 'legalName dotNumber mcNumber overallStatus')
      .sort(sort)
      .skip(skip)
      .limit(limit),
    Tender.countDocuments(filter),
  ]);
  return { tenders, total, limit, skip };
}

async function viewTender(params) {
  return withTransaction(async (session) => {
    const { tenderId, companyId, userId } = params;
    const tender = await Tender.findOne({ _id: tenderId, company: companyId }).session(session || null);
    if (!tender) throw new Error('Tender not found');
    tender.markViewed(userId);
    await tender.save(session ? { session } : undefined);
    await recordAuditEvent({
      action: 'TENDER_VIEWED',
      entityType: 'Tender',
      entityId: tender._id,
      companyId,
      actor: { id: userId },
      summary: `Tender ${tender.tenderNumber} viewed by carrier`,
      severity: 'info',
    }, session ? { session } : {});
    return tender;
  });
}

async function acceptTender(params) {
  return withTransaction(async (session) => {
    const { tenderId, companyId, userId, notes = '' } = params;
    const tender = await Tender.findOne({ _id: tenderId, company: companyId }).session(session || null);
    if (!tender) throw new Error('Tender not found');

    if (!['SENT','VIEWED'].includes(tender.status) || tender.expiresAt <= new Date()) {
      const err = new Error('Tender is closed or expired.');
      err.status = 409;
      err.code = 'TENDER_NOT_OPEN';
      throw err;
    }
    const load = await Load.findOne({ _id: tender.load, company: companyId }).session(session || null);
    if (!load) throw new Error('Load not found in active company');
    if (load.assignedCarrier && String(load.assignedCarrier) !== String(tender.carrier)) {
      throw new Error('Assignment conflict: load is already assigned to another carrier');
    }

    const carrier = await Carrier.findOne({ _id: tender.carrier, company: companyId }).session(session || null);
    if (!carrier) throw new Error('Carrier not found in active company');

    const { assignCarrierToLoad } = require('./assignmentService');
    const assignmentResult = await assignCarrierToLoad({
      load,
      carrier,
      actor: { assignedBy: String(userId), actorRole: params.actorRole || 'carrier' },
      loadModel: Load,
      assignmentModel: mongoose.model('CarrierAssignment'),
    });

    if (assignmentResult.decision?.assignmentDecision === 'REJECTED') {
      const err = new Error(assignmentResult.decision.blockReason || 'Carrier did not pass vetting for this load');
      err.status = 422;
      err.code = 'CARRIER_NOT_ELIGIBLE';
      throw err;
    }

    tender.accept(userId, notes);
    await tender.save(session ? { session } : undefined);

    const margin = Number(load.customerRate || 0) - Number(tender.offeredRate || 0) - Number(load.accessorials || 0) - Number(load.otherCosts || 0);
    const marginPercent = load.customerRate > 0 ? Number(((margin / load.customerRate) * 100).toFixed(2)) : 0;
    await Load.updateOne(
      { _id: load._id, company: companyId },
      { $set: { carrierCost: tender.offeredRate, margin, marginPercent } },
      session ? { session } : undefined
    );

    // Withdraw competing active tenders for the same load
    await Tender.updateMany(
      { company: companyId, load: load._id, _id: { $ne: tender._id }, status: { $in: ['SENT', 'VIEWED', 'COUNTERED'] } },
      { $set: { status: 'WITHDRAWN', respondedAt: new Date(), respondedBy: userId } },
      session ? { session } : undefined
    );

    await recordAuditEvent({
      action: 'TENDER_ACCEPTED',
      entityType: 'Tender',
      entityId: tender._id,
      companyId,
      actor: { id: userId },
      summary: `Tender ${tender.tenderNumber} accepted by carrier`,
      severity: 'info',
      metadata: { notes },
    }, session ? { session } : {});

    return { tender, assignment: assignmentResult };
  });
}

async function rejectTender(params) {
  return withTransaction(async (session) => {
    const { tenderId, companyId, userId, reason = '' } = params;
    const tender = await Tender.findOne({ _id: tenderId, company: companyId }).session(session || null);
    if (!tender) throw new Error('Tender not found');
    tender.reject(userId, reason);
    await tender.save(session ? { session } : undefined);
    await recordAuditEvent({
      action: 'TENDER_REJECTED',
      entityType: 'Tender',
      entityId: tender._id,
      companyId,
      actor: { id: userId },
      summary: `Tender ${tender.tenderNumber} rejected by carrier`,
      severity: 'info',
      metadata: { reason },
    }, session ? { session } : {});
    return tender;
  });
}

async function counterTender(params) {
  return withTransaction(async (session) => {
    const { tenderId, companyId, userId, rate, reason = '' } = params;
    const tender = await Tender.findOne({ _id: tenderId, company: companyId }).session(session || null);
    if (!tender) throw new Error('Tender not found');
    tender.counter(userId, rate, reason);
    await tender.save(session ? { session } : undefined);
    await recordAuditEvent({
      action: 'TENDER_COUNTERED',
      entityType: 'Tender',
      entityId: tender._id,
      companyId,
      actor: { id: userId },
      summary: `Tender ${tender.tenderNumber} countered by carrier`,
      severity: 'info',
      metadata: { counterRate: rate, reason },
    }, session ? { session } : {});
    return tender;
  });
}

async function withdrawTender(params) {
  return withTransaction(async (session) => {
    const { tenderId, companyId, userId } = params;
    const tender = await Tender.findOne({ _id: tenderId, company: companyId }).session(session || null);
    if (!tender) throw new Error('Tender not found');
    tender.withdraw(userId);
    await tender.save(session ? { session } : undefined);
    await recordAuditEvent({
      action: 'TENDER_WITHDRAWN',
      entityType: 'Tender',
      entityId: tender._id,
      companyId,
      actor: { id: userId },
      summary: `Tender ${tender.tenderNumber} withdrawn by broker`,
      severity: 'info',
    }, session ? { session } : {});
    return tender;
  });
}

async function acceptCounter(params) {
  return withTransaction(async (session) => {
    const { tenderId, companyId, userId } = params;
    const tender = await Tender.findOne({ _id: tenderId, company: companyId }).session(session || null);
    if (!tender) throw new Error('Tender not found');
    if (tender.status !== 'COUNTERED') throw new Error('Tender is not in countered state');

    const load = await Load.findOne({ _id: tender.load, company: companyId }).session(session || null);
    if (!load) throw new Error('Load not found in active company');
    const carrier = await Carrier.findOne({ _id: tender.carrier, company: companyId }).session(session || null);
    if (!carrier) throw new Error('Carrier not found in active company');

    const { assignCarrierToLoad } = require('./assignmentService');
    const assignmentResult = await assignCarrierToLoad({
      load,
      carrier,
      actor: { assignedBy: String(userId), actorRole: 'broker' },
      loadModel: Load,
      assignmentModel: mongoose.model('CarrierAssignment'),
    });

    if (assignmentResult.decision?.assignmentDecision === 'REJECTED') {
      const err = new Error(assignmentResult.decision.blockReason || 'Carrier did not pass vetting for this load');
      err.status = 422;
      err.code = 'CARRIER_NOT_ELIGIBLE';
      throw err;
    }

    tender.status = 'ACCEPTED';
    tender.offeredRate = tender.counterRate;
    tender.offeredRatePerMile = tender.counterRatePerMile;
    tender.respondedAt = new Date();
    tender.respondedBy = userId;
    tender.acceptanceNotes = 'Counter-offer accepted by broker';
    await tender.save(session ? { session } : undefined);

    const margin = Number(load.customerRate || 0) - Number(tender.counterRate || 0) - Number(load.accessorials || 0) - Number(load.otherCosts || 0);
    const marginPercent = load.customerRate > 0 ? Number(((margin / load.customerRate) * 100).toFixed(2)) : 0;
    await Load.updateOne(
      { _id: load._id, company: companyId },
      { $set: { carrierCost: tender.counterRate, margin, marginPercent } },
      session ? { session } : undefined
    );

    await Tender.updateMany(
      { company: companyId, load: load._id, _id: { $ne: tender._id }, status: { $in: ['SENT', 'VIEWED', 'COUNTERED'] } },
      { $set: { status: 'WITHDRAWN', respondedAt: new Date(), respondedBy: userId } },
      session ? { session } : undefined
    );

    await recordAuditEvent({
      action: 'TENDER_COUNTER_ACCEPTED',
      entityType: 'Tender',
      entityId: tender._id,
      companyId,
      actor: { id: userId },
      summary: `Counter-offer accepted for tender ${tender.tenderNumber}`,
      severity: 'info',
      metadata: { counterRate: tender.counterRate },
    }, session ? { session } : {});

    return { tender, assignment: assignmentResult };
  });
}

async function expireOldTenders(companyId) {
  const now = new Date();
  const filter = { status: { $in: ['SENT', 'VIEWED'] }, expiresAt: { $lt: now } };
  if (companyId) filter.company = companyId;
  const result = await Tender.updateMany(
    filter,
    { $set: { status: 'EXPIRED' } }
  );
  return result.modifiedCount;
}

async function getTenderStats(companyId) {
  const stats = await Tender.aggregate([
    { $match: { company: companyId } },
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ]);
  const byStatus = {};
  for (const s of stats) byStatus[s._id] = s.count;
  const avgResponseTime = await Tender.aggregate([
    { $match: { company: companyId, status: { $in: ['ACCEPTED', 'REJECTED'] }, respondedAt: { $exists: true } } },
    { $project: { responseHours: { $divide: [{ $subtract: ['$respondedAt', '$sentAt'] }, 1000 * 60 * 60] } } },
    { $group: { _id: null, avgHours: { $avg: '$responseHours' } } },
  ]);
  return { byStatus, total: Object.values(byStatus).reduce((a, b) => a + b, 0), avgResponseHours: avgResponseTime[0]?.avgHours || 0 };
}

module.exports = {
  sendTender,
  getTender,
  listTenders,
  viewTender,
  acceptTender,
  rejectTender,
  counterTender,
  withdrawTender,
  acceptCounter,
  expireOldTenders,
  getTenderStats,
};
