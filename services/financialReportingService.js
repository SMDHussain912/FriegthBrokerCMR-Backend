const mongoose = require('mongoose');
const Load = require('../models/Load');
const LoadEvent = require('../models/LoadEvent');
const Invoice = require('../models/Invoice');
const Payable = require('../models/Payable');
const Expense = require('../models/Expense');
const CreditNote = require('../models/CreditNote');
const FinancialTransaction = require('../models/FinancialTransaction');
const financialService = require('./financialService');
const { recordAuditEvent } = require('./auditService');

class FinanceReportError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function addLoadCharge({ companyId, userId, loadId, payload = {} }) {
  const { chargeType, description, amount, billableToCustomer = true, payableToCarrier = true } = payload;
  const numAmount = Number(amount);
  if (!chargeType || !Number.isFinite(numAmount) || numAmount < 0) {
    throw new FinanceReportError(400, 'INVALID_CHARGE', 'Valid chargeType and non-negative amount are required.');
  }

  const load = await Load.findOne({ _id: loadId, company: companyId, isDemoData: false });
  if (!load) throw new FinanceReportError(404, 'LOAD_NOT_FOUND', 'Load not found in active company.');

  load.chargeBreakdown = load.chargeBreakdown || [];
  load.chargeBreakdown.push({
    chargeType,
    description: description || chargeType.replace(/_/g, ' '),
    amount: numAmount,
    billableToCustomer: Boolean(billableToCustomer),
    payableToCarrier: Boolean(payableToCarrier),
    recordedBy: userId,
    recordedAt: new Date(),
  });

  if (billableToCustomer) {
    load.accessorials = Number(load.accessorials || 0) + numAmount;
  }
  if (payableToCarrier) {
    load.otherCosts = Number(load.otherCosts || 0) + numAmount;
  }

  const totalRevenue = Number(load.customerRate || 0) + Number(load.accessorials || 0);
  const totalCost = Number(load.carrierCost || 0) + Number(load.otherCosts || 0);
  load.margin = totalRevenue - totalCost;
  load.marginPercent = totalRevenue > 0 ? Number(((load.margin / totalRevenue) * 100).toFixed(2)) : 0;
  load.updatedBy = userId;
  await load.save();

  await LoadEvent.create({
    company: companyId,
    load: load._id,
    type: 'financial',
    status: load.status,
    summary: `${chargeType} charge added: $${numAmount}`,
    details: { chargeType, amount: numAmount, billableToCustomer, payableToCarrier },
    occurredAt: new Date(),
    actor: userId,
    actorRole: 'finance',
    isDemoData: false,
  });

  await recordAuditEvent({
    companyId,
    actorId: userId,
    action: 'LOAD_CHARGE_ADDED',
    entityType: 'Load',
    entityId: load._id,
    summary: `Added ${chargeType} charge ($${numAmount}) to load ${load.loadNumber}`,
    severity: 'info',
  });

  return load;
}

function bucketAge(dueDate, now = new Date()) {
  if (!dueDate) return 'current';
  const diffDays = Math.floor((now.getTime() - new Date(dueDate).getTime()) / (24 * 60 * 60 * 1000));
  if (diffDays <= 0) return 'current';
  if (diffDays <= 30) return '1_30';
  if (diffDays <= 60) return '31_60';
  if (diffDays <= 90) return '61_90';
  return '90_plus';
}

async function getAgingReport(companyId) {
  const now = new Date();
  const [invoices, payables] = await Promise.all([
    Invoice.find({ company: companyId, isDemoData: false, status: { $nin: ['paid', 'void'] } }).populate('customer', 'name'),
    Payable.find({ company: companyId, isDemoData: false, status: { $nin: ['paid', 'void'] } }).populate('carrier', 'legalName'),
  ]);

  const initBuckets = () => ({ current: 0, '1_30': 0, '31_60': 0, '61_90': 0, '90_plus': 0, total: 0 });
  const arBuckets = initBuckets();
  const apBuckets = initBuckets();

  const arItems = invoices.map((inv) => {
    const due = Math.max(0, Number(inv.amount || 0) - Number(inv.paidAmount || 0));
    const bucket = bucketAge(inv.dueDate, now);
    arBuckets[bucket] += due;
    arBuckets.total += due;
    return { id: inv._id, number: inv.invoiceNumber, party: inv.customer?.name || 'Customer', dueDate: inv.dueDate, balanceDue: due, bucket };
  });

  const apItems = payables.map((pay) => {
    const due = Math.max(0, Number(pay.amount || 0) - Number(pay.paidAmount || 0));
    const bucket = bucketAge(pay.dueDate, now);
    apBuckets[bucket] += due;
    apBuckets.total += due;
    return { id: pay._id, number: pay.payableNumber, party: pay.carrier?.legalName || 'Carrier', dueDate: pay.dueDate, balanceDue: due, bucket };
  });

  return { ar: { buckets: arBuckets, items: arItems }, ap: { buckets: apBuckets, items: apItems } };
}

async function getFinancialSummary(companyId, { from, to } = {}) {
  const dateFilter = {};
  if (from) dateFilter.$gte = new Date(from);
  if (to) dateFilter.$lte = new Date(to);
  const createdFilter = (from || to) ? { createdAt: dateFilter } : {};

  const [invoices, payables, expenses, creditNotes] = await Promise.all([
    Invoice.find({ company: companyId, isDemoData: false, status: { $ne: 'void' }, ...createdFilter }),
    Payable.find({ company: companyId, isDemoData: false, status: { $ne: 'void' }, ...createdFilter }),
    Expense.find({ company: companyId, isDemoData: false, status: { $ne: 'void' }, ...createdFilter }),
    CreditNote.find({ company: companyId, isDemoData: false, status: { $ne: 'void' }, ...createdFilter }),
  ]);

  const invoicedTotal = invoices.reduce((s, i) => s + Number(i.amount || 0), 0);
  const arCollected = invoices.reduce((s, i) => s + Number(i.paidAmount || 0), 0);
  const payableTotal = payables.reduce((s, p) => s + Number(p.amount || 0), 0);
  const apPaid = payables.reduce((s, p) => s + Number(p.paidAmount || 0), 0);
  const expensesTotal = expenses.reduce((s, e) => s + Number(e.amount || 0), 0);
  const creditsApplied = creditNotes.reduce((s, c) => s + Number(c.appliedAmount || 0), 0);

  return {
    invoicedTotal,
    arCollected,
    arOpen: Math.max(0, invoicedTotal - arCollected - creditsApplied),
    payableTotal,
    apPaid,
    apOpen: Math.max(0, payableTotal - apPaid),
    expensesTotal,
    creditsApplied,
    netOperatingProfit: invoicedTotal - creditsApplied - payableTotal - expensesTotal,
  };
}

async function getCustomerAndLaneProfitability(companyId) {
  const loads = await Load.find({
    company: companyId,
    isDemoData: false,
    status: { $ne: 'CANCELLED' },
  }).populate('customer', 'name');

  const byCustomerMap = new Map();
  const byLaneMap = new Map();

  for (const load of loads) {
    const rev = Number(load.customerRate || 0) + Number(load.accessorials || 0);
    const cost = Number(load.carrierCost || 0) + Number(load.otherCosts || 0);
    const margin = rev - cost;

    const custName = load.customer?.name || load.shipperName || 'Unassigned Shipper';
    const cEntry = byCustomerMap.get(custName) || { customer: custName, loadCount: 0, revenue: 0, cost: 0, margin: 0 };
    cEntry.loadCount += 1;
    cEntry.revenue += rev;
    cEntry.cost += cost;
    cEntry.margin += margin;
    cEntry.marginPercent = cEntry.revenue > 0 ? Number(((cEntry.margin / cEntry.revenue) * 100).toFixed(2)) : 0;
    byCustomerMap.set(custName, cEntry);

    const laneKey = `${load.origin?.state || 'NA'} -> ${load.destination?.state || 'NA'}`;
    const lEntry = byLaneMap.get(laneKey) || { lane: laneKey, loadCount: 0, revenue: 0, cost: 0, margin: 0 };
    lEntry.loadCount += 1;
    lEntry.revenue += rev;
    lEntry.cost += cost;
    lEntry.margin += margin;
    lEntry.marginPercent = lEntry.revenue > 0 ? Number(((lEntry.margin / lEntry.revenue) * 100).toFixed(2)) : 0;
    byLaneMap.set(laneKey, lEntry);
  }

  return {
    byCustomer: Array.from(byCustomerMap.values()).sort((a, b) => b.margin - a.margin),
    byLane: Array.from(byLaneMap.values()).sort((a, b) => b.margin - a.margin),
  };
}

async function closePeriod({ companyId, userId, startDate, endDate, currency = 'USD' }) {
  if (!startDate || !endDate) {
    throw new FinanceReportError(400, 'PERIOD_DATES_REQUIRED', 'startDate and endDate are required.');
  }
  const result = await financialService.reconcilePeriod(companyId, new Date(startDate), new Date(endDate), currency);
  await recordAuditEvent({
    companyId,
    actorId: userId,
    action: 'FINANCIAL_PERIOD_CLOSED',
    entityType: 'Company',
    entityId: companyId,
    summary: `Closed financial period ${startDate} to ${endDate} (${currency})`,
    metadata: result,
    severity: 'info',
  });
  return result;
}

async function generateAccountingExport({ companyId, format = 'json' }) {
  const [invoices, payables, expenses] = await Promise.all([
    Invoice.find({ company: companyId, isDemoData: false, status: { $ne: 'void' } }).populate('customer', 'name'),
    Payable.find({ company: companyId, isDemoData: false, status: { $ne: 'void' } }).populate('carrier', 'legalName'),
    Expense.find({ company: companyId, isDemoData: false, status: { $ne: 'void' } }).populate('carrierId', 'legalName'),
  ]);

  const entries = [
    ...invoices.map((i) => ({
      journalType: 'INVOICE',
      docNumber: i.invoiceNumber,
      party: i.customer?.name || 'Customer',
      date: (i.issueDate || i.createdAt || new Date()).toISOString().slice(0, 10),
      account: 'Accounts Receivable',
      offsetAccount: 'Freight Revenue',
      amount: Number(i.amount || 0),
      currency: i.currency || 'USD',
    })),
    ...payables.map((p) => ({
      journalType: 'BILL',
      docNumber: p.payableNumber,
      party: p.carrier?.legalName || 'Carrier',
      date: (p.issueDate || p.createdAt || new Date()).toISOString().slice(0, 10),
      account: 'Accounts Payable',
      offsetAccount: 'Carrier Expense',
      amount: -Number(p.amount || 0),
      currency: p.currency || 'USD',
    })),
    ...expenses.map((e) => ({
      journalType: 'CHECK',
      docNumber: e.expenseNumber,
      party: e.carrierId?.legalName || 'Vendor',
      date: (e.issueDate || e.createdAt || new Date()).toISOString().slice(0, 10),
      account: 'Operating Expenses',
      offsetAccount: 'Cash',
      amount: -Number(e.amount || 0),
      currency: e.currency || 'USD',
    })),
  ];

  if (format === 'qbo_iif') {
    const lines = [
      '!TRNS\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tDOCNUM',
      '!SPL\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tDOCNUM',
      '!ENDTRNS',
    ];
    for (const e of entries) {
      lines.push(`TRNS\t${e.journalType}\t${e.date}\t${e.account}\t${e.party}\t${e.amount}\t${e.docNumber}`);
      lines.push(`SPL\t${e.journalType}\t${e.date}\t${e.offsetAccount}\t${e.party}\t${-e.amount}\t${e.docNumber}`);
      lines.push('ENDTRNS');
    }
    return { contentType: 'text/plain; charset=utf-8', filename: 'quickbooks-export.iif', content: lines.join('\n') };
  }

  return { contentType: 'application/json', entries };
}

module.exports = {
  FinanceReportError,
  addLoadCharge,
  getAgingReport,
  getFinancialSummary,
  getCustomerAndLaneProfitability,
  closePeriod,
  generateAccountingExport,
};
