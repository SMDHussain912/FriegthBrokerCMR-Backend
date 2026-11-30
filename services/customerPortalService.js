const mongoose = require('mongoose');
const Load = require('../models/Load');
const Stop = require('../models/Stop');
const Invoice = require('../models/Invoice');
const Customer = require('../models/Customer');
const Quote = require('../models/Quote');
const { recordAuditEvent } = require('./auditService');

function buildTenantFilter(req, extra = {}) {
  return {
    company: req.companyId,
    isDemoData: Boolean(req.isDemoMode),
    ...extra,
  };
}

async function getOverview(req, query = {}) {
  const loadFilter = buildTenantFilter(req);
  const invoiceFilter = buildTenantFilter(req);
  if (query.customerId && mongoose.Types.ObjectId.isValid(query.customerId)) {
    invoiceFilter.customer = query.customerId;
  }

  const [loads, invoices, customers, quotes] = await Promise.all([
    Load.find(loadFilter).sort({ createdAt: -1 }).limit(100).lean(),
    Invoice.find(invoiceFilter).sort({ createdAt: -1 }).limit(100).lean(),
    Customer.find(buildTenantFilter(req, { status: 'active' })).select('name creditLimit paymentTerms').limit(50).lean(),
    Quote.find(buildTenantFilter(req)).sort({ createdAt: -1 }).limit(20).lean(),
  ]);

  const activeStatuses = new Set(['POSTED', 'TENDERED', 'ACCEPTED', 'DISPATCHED', 'PICKED_UP', 'IN_TRANSIT', 'AT_DELIVERY']);
  const inTransitStatuses = new Set(['DISPATCHED', 'PICKED_UP', 'IN_TRANSIT', 'AT_DELIVERY']);
  const deliveredStatuses = new Set(['DELIVERED', 'POD_RECEIVED', 'INVOICED', 'PAID']);

  const openInvoices = invoices.filter((inv) => !['paid', 'void'].includes(inv.status));
  const totalBalanceDueCents = openInvoices.reduce(
    (sum, inv) => sum + Math.max(0, Number(inv.amount || 0) - Number(inv.paidAmount || 0)),
    0
  );

  return {
    kpis: {
      totalShipments: loads.length,
      activeShipments: loads.filter((l) => activeStatuses.has(l.status)).length,
      inTransit: loads.filter((l) => inTransitStatuses.has(l.status)).length,
      delivered: loads.filter((l) => deliveredStatuses.has(l.status)).length,
      openInvoices: openInvoices.length,
      totalBalanceDue: totalBalanceDueCents / 100,
      pendingQuotes: quotes.filter((q) => ['draft', 'sent'].includes(q.status)).length,
    },
    recentShipments: loads.slice(0, 10),
    customers,
    recentQuotes: quotes.slice(0, 10),
  };
}

async function listShipments(req, query = {}) {
  const filter = buildTenantFilter(req);
  if (query.status) {
    filter.status = String(query.status).toUpperCase();
  }
  const loads = await Load.find(filter)
    .populate('assignedCarrier', 'legalName dotNumber mcNumber')
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();

  return { shipments: loads, count: loads.length };
}

async function getShipmentTracking(req, loadId) {
  if (!mongoose.Types.ObjectId.isValid(loadId)) {
    const err = new Error('Invalid load ID.');
    err.status = 400;
    throw err;
  }

  const load = await Load.findOne(buildTenantFilter(req, { _id: loadId }))
    .populate('assignedCarrier', 'legalName dotNumber mcNumber')
    .lean();

  if (!load) {
    const err = new Error('Shipment not found in active brokerage.');
    err.status = 404;
    throw err;
  }

  const stops = await Stop.find({ company: req.companyId, load: load._id })
    .sort({ sequence: 1 })
    .lean();

  return {
    shipment: load,
    stops,
    tracking: load.tracking || null,
  };
}

async function listInvoices(req, query = {}) {
  const filter = buildTenantFilter(req);
  if (query.status) {
    filter.status = String(query.status).toLowerCase();
  }
  if (query.customerId && mongoose.Types.ObjectId.isValid(query.customerId)) {
    filter.customer = query.customerId;
  }

  const invoices = await Invoice.find(filter)
    .populate('customer', 'name email paymentTerms')
    .sort({ issueDate: -1, createdAt: -1 })
    .limit(100)
    .lean();

  const normalized = invoices.map((inv) => {
    const amountCents = Number(inv.amount || 0);
    const paidCents = Number(inv.paidAmount || 0);
    return {
      ...inv,
      amountDollars: amountCents / 100,
      paidDollars: paidCents / 100,
      balanceDueDollars: Math.max(0, amountCents - paidCents) / 100,
    };
  });

  return { invoices: normalized, count: normalized.length };
}

async function submitQuoteRequest(req, body = {}) {
  const originCity = String(body.originCity || '').trim();
  const originState = String(body.originState || '').trim();
  const destinationCity = String(body.destinationCity || '').trim();
  const destinationState = String(body.destinationState || '').trim();
  const equipmentType = String(body.equipmentType || 'DRY_VAN').trim();
  const description = String(body.commodity || body.description || 'General Freight').trim();
  const targetRate = body.targetRate !== undefined && body.targetRate !== '' ? Number(body.targetRate) : 0;

  if (!originCity || !destinationCity) {
    const err = new Error('Origin city and destination city are required.');
    err.status = 400;
    throw err;
  }

  const quoteNumber = `QT-${Date.now().toString().slice(-6)}`;
  const quote = await Quote.create({
    company: req.companyId,
    customer: body.customerId && mongoose.Types.ObjectId.isValid(body.customerId) ? body.customerId : undefined,
    quoteNumber,
    status: 'draft',
    lineItems: [
      {
        description,
        equipmentType,
        origin: { city: originCity, state: originState },
        destination: { city: destinationCity, state: destinationState },
        quantity: 1,
        rate: Number.isFinite(targetRate) ? targetRate : 0,
        amount: Number.isFinite(targetRate) ? targetRate : 0,
        notes: body.notes ? String(body.notes).trim() : undefined,
      },
    ],
    subtotal: Number.isFinite(targetRate) ? targetRate : 0,
    total: Number.isFinite(targetRate) ? targetRate : 0,
    notes: body.notes ? String(body.notes).trim() : 'Submitted via Customer Self-Service Portal',
    createdBy: req.user?.id,
    isDemoData: Boolean(req.isDemoMode),
  });

  await recordAuditEvent({
    companyId: req.companyId,
    actorId: req.user?.id,
    actorRole: req.membership?.role || req.user?.role,
    action: 'CUSTOMER_QUOTE_REQUESTED',
    entityType: 'Quote',
    entityId: quote._id,
    summary: `Customer portal quote request ${quoteNumber} (${originCity} -> ${destinationCity})`,
    isDemoData: Boolean(req.isDemoMode),
  });

  return { quote };
}

module.exports = {
  getOverview,
  listShipments,
  getShipmentTracking,
  listInvoices,
  submitQuoteRequest,
};
