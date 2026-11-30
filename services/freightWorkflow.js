const mongoose = require('mongoose');
const Load = require('../models/Load');
const Carrier = require('../models/Carrier');
const Customer = require('../models/Customer');
const LoadEvent = require('../models/LoadEvent');
const Tender = require('../models/Tender');
const NumberSequence = require('../models/NumberSequence');
const { recordAuditEvent } = require('./auditService');
const { withTransaction } = require('./transactionHelper');
const { sendTender } = require('./tenderService');
const { createInvoice, createPayable } = require('./financialService');

const LOAD_STATUSES = [
  'POSTED',
  'TENDERED',
  'ASSIGNED',
  'DISPATCHED',
  'PICKED_UP',
  'IN_TRANSIT',
  'DELIVERED',
  'POD_RECEIVED',
  'INVOICED',
  'PAID',
  'RECONCILED',
  'CANCELLED',
  'EXCEPTION',
];

const VALID_TRANSITIONS = {
  POSTED: ['TENDERED', 'ASSIGNED', 'CANCELLED', 'EXCEPTION'],
  TENDERED: ['ASSIGNED', 'POSTED', 'CANCELLED', 'EXCEPTION'],
  ASSIGNED: ['DISPATCHED', 'PICKED_UP', 'IN_TRANSIT', 'POSTED', 'CANCELLED', 'EXCEPTION'],
  DISPATCHED: ['PICKED_UP', 'IN_TRANSIT', 'ASSIGNED', 'CANCELLED', 'EXCEPTION'],
  PICKED_UP: ['IN_TRANSIT', 'DELIVERED', 'CANCELLED', 'EXCEPTION'],
  IN_TRANSIT: ['DELIVERED', 'POD_RECEIVED', 'EXCEPTION', 'CANCELLED'],
  DELIVERED: ['POD_RECEIVED', 'INVOICED', 'EXCEPTION'],
  POD_RECEIVED: ['INVOICED', 'EXCEPTION'],
  INVOICED: ['PAID', 'RECONCILED', 'EXCEPTION'],
  PAID: ['RECONCILED', 'EXCEPTION'],
  RECONCILED: [],
  CANCELLED: [],
  EXCEPTION: ['POSTED', 'ASSIGNED', 'DISPATCHED', 'IN_TRANSIT', 'CANCELLED'],
};

async function createLoad(params) {
  return withTransaction(async (session) => {
    const { companyId, userId, loadData = {}, isDemoData = false, idempotencyKey } = params;
    const key = idempotencyKey || loadData.idempotencyKey;

    if (key) {
      const existing = await Load.findOne({ company: companyId, idempotencyKey: key }).session(session || null);
      if (existing) return existing;
    }

    const loadNumber = loadData.loadNumber || await NumberSequence.getNextNumber(companyId, 'Load', isDemoData);
    const customerRate = Number(loadData.customerRate || 0);
    const carrierCost = Number(loadData.carrierCost || 0);
    const accessorials = Number(loadData.accessorials || 0);
    const otherCosts = Number(loadData.otherCosts || 0);
    const margin = customerRate - carrierCost - accessorials - otherCosts;
    const marginPercent = customerRate > 0 ? Number(((margin / customerRate) * 100).toFixed(2)) : 0;

    const createOpts = session ? { session } : undefined;
    const [load] = await Load.create([{
      ...loadData,
      company: companyId,
      loadNumber,
      customerRate,
      carrierCost,
      accessorials,
      otherCosts,
      margin,
      marginPercent,
      status: 'POSTED',
      ownershipResolved: true,
      ownershipResolution: isDemoData ? 'DEMO' : 'CREATED',
      ownershipResolvedAt: new Date(),
      idempotencyKey: key,
      createdBy: userId,
      updatedBy: userId,
      isDemoData,
    }], createOpts);

    await LoadEvent.create([{
      company: companyId,
      load: load._id,
      type: 'created',
      status: 'POSTED',
      summary: `Load ${loadNumber} created`,
      occurredAt: new Date(),
      actor: userId,
      actorRole: 'broker',
      isDemoData,
    }], createOpts);

    await recordAuditEvent({
      action: 'LOAD_CREATED',
      entityType: 'Load',
      entityId: load._id,
      companyId,
      actor: { id: userId },
      summary: `Load ${loadNumber} created`,
      severity: 'info',
      metadata: { customerRate, carrierCost, margin },
    }, createOpts || {});

    return load;
  });
}

async function sendTenderToCarrier(params) {
  const { loadId, carrierId, offeredRate, offeredRatePerMile, idempotencyKey, companyId, userId, isDemoData = false } = params;

  const load = await Load.findOne({ _id: loadId, company: companyId });
  if (!load) throw new Error('Load not found in active company');
  if (!['POSTED', 'TENDERED'].includes(load.status)) {
    throw new Error(`Load not available for tender (status: ${load.status})`);
  }

  const carrier = await Carrier.findOne({ _id: carrierId, company: companyId });
  if (!carrier) throw new Error('Carrier not found in active company');

  const tender = await sendTender({
    loadId,
    carrierId,
    offeredRate,
    offeredRatePerMile,
    idempotencyKey,
    companyId,
    sentBy: userId,
    isDemoData,
  });

  if (load.status === 'POSTED') {
    load.status = 'TENDERED';
    load.updatedBy = userId;
    await load.save();
  }

  await LoadEvent.create({
    company: companyId,
    load: load._id,
    type: 'tendered',
    status: load.status,
    summary: `Tender sent to ${carrier.legalName}`,
    occurredAt: new Date(),
    actor: userId,
    actorRole: 'broker',
    isDemoData,
  });

  await recordAuditEvent({
    action: 'TENDER_SENT_TO_CARRIER',
    entityType: 'Load',
    entityId: load._id,
    companyId,
    actor: { id: userId },
    summary: `Tender sent to ${carrier.legalName}`,
    severity: 'info',
    metadata: { carrierId, offeredRate, tenderId: String(tender._id) },
  });

  return { tender, load };
}

async function resolveLoadCustomerId(load, companyId, userId) {
  if (load.customer) return load.customer;
  const existing = await Customer.findOne({ company: companyId, name: load.shipperName, isDemoData: Boolean(load.isDemoData) });
  if (existing) return existing._id;
  const created = await Customer.create({
    company: companyId,
    name: load.shipperName || `Shipper (${load.loadNumber})`,
    type: 'shipper',
    status: 'active',
    isDemoData: Boolean(load.isDemoData),
    createdBy: userId,
    updatedBy: userId,
  });
  return created._id;
}

async function autoCreateFinancials(load, userId, companyId, isDemoData) {
  let invoiceDoc = null;
  let payableDoc = null;

  if ((load.customerRate || 0) > 0 && !load.invoiceId) {
    const customerId = await resolveLoadCustomerId(load, companyId, userId);
    const invResult = await createInvoice({
      company: companyId,
      customer: customerId,
      lineItems: [{
        description: `Freight: ${load.loadNumber} - ${load.commodity}`,
        quantity: 1,
        unitPrice: load.customerRate,
        loadId: load._id,
        loadNumber: load.loadNumber,
      }],
      currency: load.currency || 'USD',
      dueDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      notes: `Auto-generated for load ${load.loadNumber}`,
      linkedLoads: [load._id],
      createdBy: userId,
      isDemoData,
    });
    invoiceDoc = invResult.invoice;
    load.customer = customerId;
    load.invoiceId = invoiceDoc._id;
  }

  if ((load.carrierCost || 0) > 0 && load.assignedCarrier && !load.payableId) {
    const payResult = await createPayable({
      company: companyId,
      carrier: load.assignedCarrier,
      lineItems: [{
        description: `Carrier Pay: ${load.loadNumber} - ${load.commodity}`,
        quantity: 1,
        unitPrice: load.carrierCost,
        loadId: load._id,
        loadNumber: load.loadNumber,
      }],
      currency: load.currency || 'USD',
      dueDate: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000),
      notes: `Auto-generated for load ${load.loadNumber}`,
      linkedLoads: [load._id],
      createdBy: userId,
      isDemoData,
    });
    payableDoc = payResult.payable;
    load.payableId = payableDoc._id;
  }

  if (invoiceDoc || payableDoc) {
    load.status = 'INVOICED';
    await load.save();
    await LoadEvent.create({
      company: companyId,
      load: load._id,
      type: 'financial',
      status: 'INVOICED',
      summary: 'Invoice and carrier payable auto-created',
      occurredAt: new Date(),
      actor: userId,
      actorRole: 'system',
      isDemoData,
    });
  }

  return { invoice: invoiceDoc, payable: payableDoc };
}

async function updateLoadStatus(params) {
  const { loadId, newStatus, userId, notes, documentUri, conditionAtDelivery, companyId, isDemoData = false } = params;

  if (!LOAD_STATUSES.includes(newStatus)) {
    throw new Error(`Invalid status: ${newStatus}`);
  }

  const load = await Load.findOne({ _id: loadId, company: companyId });
  if (!load) throw new Error('Load not found in active company');

  const oldStatus = load.status;
  if (!VALID_TRANSITIONS[oldStatus]?.includes(newStatus)) {
    throw new Error(`Invalid status transition: ${oldStatus} -> ${newStatus}`);
  }

  load.status = newStatus;
  load.updatedBy = userId;

  if (newStatus === 'PICKED_UP') {
    load.pickupConfirmedAt = new Date();
    load.pickupConfirmedBy = String(userId);
  } else if (newStatus === 'DELIVERED') {
    load.deliveryConfirmedAt = new Date();
    load.deliveryConfirmedBy = String(userId);
  } else if (newStatus === 'POD_RECEIVED') {
    load.deliveryProof = {
      ...(load.deliveryProof?.toObject?.() || load.deliveryProof || {}),
      confirmedAt: new Date(),
      confirmedBy: String(userId),
      confirmedByRole: 'broker',
      documentUri,
      conditionAtDelivery,
    };
  }

  await load.save();

  await LoadEvent.create({
    company: companyId,
    load: load._id,
    type: 'status_change',
    status: newStatus,
    summary: `Status changed: ${oldStatus} -> ${newStatus}${notes ? ': ' + notes : ''}`,
    details: { oldStatus, newStatus, notes },
    occurredAt: new Date(),
    actor: userId,
    actorRole: 'broker',
    isDemoData,
  });

  await recordAuditEvent({
    action: 'LOAD_STATUS_CHANGED',
    entityType: 'Load',
    entityId: load._id,
    companyId,
    actor: { id: userId },
    summary: `Load ${load.loadNumber} status: ${oldStatus} -> ${newStatus}`,
    severity: 'info',
    metadata: { oldStatus, newStatus, notes },
  });

  if (newStatus === 'POD_RECEIVED') {
    await autoCreateFinancials(load, userId, companyId, isDemoData);
  }

  return load;
}

async function recordPOD(params) {
  const { loadId, userId, signedBy, documentUri, conditionAtDelivery, notes, companyId, isDemoData = false } = params;

  const load = await Load.findOne({ _id: loadId, company: companyId });
  if (!load) throw new Error('Load not found in active company');

  if (!['DELIVERED', 'IN_TRANSIT', 'PICKED_UP'].includes(load.status)) {
    throw new Error(`Cannot record POD for load in status: ${load.status}`);
  }

  load.deliveryProof = {
    confirmedAt: new Date(),
    confirmedBy: String(userId),
    confirmedByRole: 'broker',
    signedBy,
    documentUri,
    conditionAtDelivery,
    notes,
  };
  load.status = 'POD_RECEIVED';
  load.updatedBy = userId;
  await load.save();

  await LoadEvent.create({
    company: companyId,
    load: load._id,
    type: 'pod',
    status: 'POD_RECEIVED',
    summary: `Proof of delivery received from ${signedBy}`,
    details: { signedBy, conditionAtDelivery, notes },
    occurredAt: new Date(),
    actor: userId,
    actorRole: 'broker',
    isDemoData,
  });

  await recordAuditEvent({
    action: 'POD_RECEIVED',
    entityType: 'Load',
    entityId: load._id,
    companyId,
    actor: { id: userId },
    summary: `POD received for load ${load.loadNumber}`,
    severity: 'info',
    metadata: { signedBy, conditionAtDelivery },
  });

  const financials = await autoCreateFinancials(load, userId, companyId, isDemoData);
  return { load, ...financials };
}

async function reconcileLoad({ loadId, companyId, userId, notes }) {
  const load = await Load.findOne({ _id: loadId, company: companyId });
  if (!load) throw new Error('Load not found in active company');
  if (!['INVOICED', 'PAID'].includes(load.status)) {
    throw new Error(`Cannot reconcile load in status: ${load.status}`);
  }
  load.status = 'RECONCILED';
  load.updatedBy = userId;
  await load.save();

  await LoadEvent.create({
    company: companyId,
    load: load._id,
    type: 'reconciled',
    status: 'RECONCILED',
    summary: notes || `Load ${load.loadNumber} reconciled`,
    occurredAt: new Date(),
    actor: userId,
    actorRole: 'finance',
    isDemoData: Boolean(load.isDemoData),
  });

  await recordAuditEvent({
    action: 'LOAD_RECONCILED',
    entityType: 'Load',
    entityId: load._id,
    companyId,
    actor: { id: userId },
    summary: `Load ${load.loadNumber} reconciled`,
    severity: 'info',
  });

  return load;
}

async function getLoadProfitability(loadId, companyId) {
  const load = await Load.findOne({ _id: loadId, company: companyId })
    .populate('assignedCarrier', 'legalName dotNumber')
    .populate('customer', 'name');
  if (!load) throw new Error('Load not found');

  const revenue = load.customerRate || 0;
  const carrierCost = load.carrierCost || 0;
  const accessorials = load.accessorials || 0;
  const otherCosts = load.otherCosts || 0;
  const grossMargin = revenue - carrierCost - accessorials - otherCosts;
  const marginPercent = revenue > 0 ? Number(((grossMargin / revenue) * 100).toFixed(2)) : 0;

  return {
    loadNumber: load.loadNumber,
    customer: load.customer?.name,
    carrier: load.assignedCarrier?.legalName,
    revenue,
    carrierCost,
    accessorials,
    otherCosts,
    grossMargin,
    marginPercent,
    status: load.status,
    isProfitable: grossMargin > 0,
  };
}

async function getLoadTimeline(loadId, companyId) {
  const events = await LoadEvent.find({ load: loadId, company: companyId })
    .sort({ occurredAt: 1 })
    .populate('actor', 'name email');

  return events.map((e) => ({
    id: e._id,
    type: e.type,
    status: e.status,
    summary: e.summary,
    details: e.details,
    occurredAt: e.occurredAt,
    actor: e.actor ? { id: e.actor._id, name: e.actor.name, email: e.actor.email } : null,
    actorRole: e.actorRole,
  }));
}

function escapeRegex(value) {
  return String(value).slice(0, 64).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function searchLoads(params) {
  const { companyId, status, carrierId, customerId, dateFrom, dateTo, loadNumber, q, query: searchQuery, minMargin, maxMargin, page = 1, limit = 20, sort = '-createdAt' } = params;
  const filter = { company: companyId, isDemoData: false, ownershipResolved: true };
  if (status) filter.status = status;
  if (carrierId) filter.assignedCarrier = carrierId;
  if (customerId) filter.customer = customerId;
  if (loadNumber) filter.loadNumber = { $regex: escapeRegex(loadNumber), $options: 'i' };
  const textTerm = q || searchQuery;
  if (textTerm) {
    const rx = { $regex: escapeRegex(textTerm), $options: 'i' };
    filter.$or = [
      { loadNumber: rx },
      { shipperName: rx },
      { commodity: rx },
      { 'origin.city': rx },
      { 'destination.city': rx },
    ];
  }
  if (dateFrom || dateTo) {
    filter.createdAt = {};
    if (dateFrom) filter.createdAt.$gte = new Date(dateFrom);
    if (dateTo) filter.createdAt.$lte = new Date(dateTo);
  }
  if (minMargin !== undefined || maxMargin !== undefined) {
    filter.margin = {};
    if (minMargin !== undefined) filter.margin.$gte = Number(minMargin);
    if (maxMargin !== undefined) filter.margin.$lte = Number(maxMargin);
  }

  const skip = (page - 1) * limit;
  const [loads, total] = await Promise.all([
    Load.find(filter)
      .populate('assignedCarrier', 'legalName dotNumber mcNumber overallStatus')
      .populate('customer', 'name')
      .sort(sort)
      .skip(skip)
      .limit(limit),
    Load.countDocuments(filter),
  ]);

  return {
    loads: loads.map((l) => ({
      _id: l._id,
      id: l._id,
      loadNumber: l.loadNumber,
      status: l.status,
      origin: l.origin,
      destination: l.destination,
      commodity: l.commodity,
      equipmentType: l.equipmentType,
      customerRate: l.customerRate,
      carrierCost: l.carrierCost,
      margin: l.margin,
      marginPercent: l.marginPercent,
      carrier: l.assignedCarrier?.legalName,
      createdAt: l.createdAt,
      updatedAt: l.updatedAt,
    })),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
}

async function getLoadBoard(params) {
  const { companyId, equipmentType, originState, destinationState, dateFrom, dateTo } = params;
  const filter = { company: companyId, status: { $in: ['POSTED', 'TENDERED'] }, isDemoData: false, ownershipResolved: true };
  if (equipmentType) filter.equipmentType = equipmentType;
  if (originState) filter['origin.state'] = originState;
  if (destinationState) filter['destination.state'] = destinationState;
  if (dateFrom || dateTo) {
    filter['origin.pickupDate'] = {};
    if (dateFrom) filter['origin.pickupDate'].$gte = new Date(dateFrom);
    if (dateTo) filter['origin.pickupDate'].$lte = new Date(dateTo);
  }

  return Load.find(filter)
    .populate('customer', 'name')
    .sort({ 'origin.pickupDate': 1 })
    .limit(100)
    .lean();
}

async function findEligibleCarriers(params) {
  const { loadId, companyId, limit = 20 } = params;
  const load = await Load.findOne({ _id: loadId, company: companyId }).populate('company');
  if (!load) throw new Error('Load not found in active company');

  const carriers = await Carrier.find({ company: companyId, isArchived: false, isDemoData: false }).limit(100);
  const { evaluateCarrierForLoad } = require('./vettingEngine');
  const results = [];

  for (const carrier of carriers) {
    const evaluation = evaluateCarrierForLoad(carrier, load);
    results.push({
      carrier: {
        id: carrier._id,
        legalName: carrier.legalName,
        dotNumber: carrier.dotNumber,
        mcNumber: carrier.mcNumber,
        overallStatus: carrier.overallStatus,
        equipment: (carrier.equipment || []).filter((e) => e.status === 'active').length,
      },
      evaluation: {
        overallStatus: evaluation.overallStatus,
        isEligible: evaluation.isEligible,
        summary: evaluation.summary,
        passedChecks: evaluation.summary.passedChecks,
        failedChecks: evaluation.summary.failedChecks,
        reviewChecks: evaluation.summary.reviewChecks,
      },
    });
  }

  const statusOrder = { PASS: 0, NEEDS_REVIEW: 1, UNKNOWN: 2, FAIL: 3 };
  results.sort((a, b) => (statusOrder[a.evaluation.overallStatus] ?? 4) - (statusOrder[b.evaluation.overallStatus] ?? 4));
  return results.slice(0, limit);
}

async function cancelLoad(params) {
  const { loadId, userId, reason, companyId, isDemoData = false } = params;
  const load = await Load.findOne({ _id: loadId, company: companyId });
  if (!load) throw new Error('Load not found in active company');

  if (['DELIVERED', 'POD_RECEIVED', 'INVOICED', 'PAID', 'RECONCILED', 'CANCELLED'].includes(load.status)) {
    throw new Error(`Cannot cancel load in status: ${load.status}`);
  }

  const oldStatus = load.status;
  load.status = 'CANCELLED';
  load.cancellationReason = reason;
  load.cancelledAt = new Date();
  load.cancelledBy = String(userId);
  load.updatedBy = userId;
  await load.save();

  await LoadEvent.create({
    company: companyId,
    load: load._id,
    type: 'cancelled',
    status: 'CANCELLED',
    summary: `Load cancelled: ${reason}`,
    occurredAt: new Date(),
    actor: userId,
    actorRole: 'broker',
    isDemoData,
  });

  await recordAuditEvent({
    action: 'LOAD_CANCELLED',
    entityType: 'Load',
    entityId: load._id,
    companyId,
    actor: { id: userId },
    summary: `Load ${load.loadNumber} cancelled`,
    severity: 'warning',
    metadata: { oldStatus, reason },
  });

  await Tender.updateMany(
    { company: companyId, load: loadId, status: { $in: ['SENT', 'VIEWED', 'COUNTERED'] } },
    { $set: { status: 'WITHDRAWN', respondedAt: new Date(), respondedBy: userId } }
  );

  return load;
}

module.exports = {
  createLoad,
  sendTenderToCarrier,
  updateLoadStatus,
  recordPOD,
  reconcileLoad,
  getLoadProfitability,
  getLoadTimeline,
  searchLoads,
  getLoadBoard,
  findEligibleCarriers,
  cancelLoad,
  autoCreateFinancials,
  LOAD_STATUSES,
  VALID_TRANSITIONS,
};
