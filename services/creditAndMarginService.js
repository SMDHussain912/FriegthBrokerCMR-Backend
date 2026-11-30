const mongoose = require('mongoose');
const Customer = require('../models/Customer');
const Invoice = require('../models/Invoice');

/**
 * Evaluates a customer's credit standing and open AR balance against creditLimit.
 */
async function evaluateCustomerCredit(companyId, customerId, additionalAmountDollars = 0) {
  if (!mongoose.Types.ObjectId.isValid(customerId)) {
    const err = new Error('Invalid customer ID.');
    err.status = 400;
    throw err;
  }

  const customer = await Customer.findOne({ _id: customerId, company: companyId }).lean();
  if (!customer) {
    const err = new Error('Customer not found in active company.');
    err.status = 404;
    throw err;
  }

  const openInvoices = await Invoice.find({
    company: companyId,
    customer: customer._id,
    status: { $nin: ['paid', 'void'] },
  })
    .select('amount paidAmount')
    .lean();

  const openBalanceCents = openInvoices.reduce(
    (sum, inv) => sum + Math.max(0, Number(inv.amount || 0) - Number(inv.paidAmount || 0)),
    0
  );
  const openBalance = openBalanceCents / 100;
  const additional = Math.max(0, Number(additionalAmountDollars) || 0);
  const projectedBalance = openBalance + additional;
  const creditLimit = typeof customer.creditLimit === 'number' ? customer.creditLimit : null;
  const creditStatus = customer.creditStatus || 'APPROVED';

  if (creditStatus === 'HOLD') {
    return {
      allowed: false,
      creditStatus,
      creditLimit,
      openBalance,
      projectedBalance,
      reason: 'Customer account is on CREDIT HOLD.',
    };
  }

  if (creditLimit !== null && projectedBalance > creditLimit) {
    return {
      allowed: false,
      creditStatus,
      creditLimit,
      openBalance,
      projectedBalance,
      reason: `Projected AR balance ($${projectedBalance.toFixed(2)}) exceeds credit limit ($${creditLimit.toFixed(2)}).`,
    };
  }

  return {
    allowed: true,
    creditStatus,
    creditLimit,
    openBalance,
    projectedBalance,
    reason: null,
  };
}

/**
 * Evaluates gross margin and flags low-margin loads.
 */
function evaluateLoadMargin({ customerRate, carrierRate, minMarginPercent = 8 }) {
  const cust = Number(customerRate || 0);
  const carr = Number(carrierRate || 0);
  const threshold = Number(minMarginPercent || 8);

  if (!Number.isFinite(cust) || cust <= 0) {
    return {
      customerRate: cust,
      carrierRate: carr,
      marginDollars: 0,
      marginPercent: 0,
      thresholdPercent: threshold,
      isLowMargin: true,
      warning: 'Customer rate must be greater than $0 to achieve positive margin.',
    };
  }

  const marginDollars = Number((cust - carr).toFixed(2));
  const marginPercent = Number(((marginDollars / cust) * 100).toFixed(2));
  const isLowMargin = marginPercent < threshold;

  return {
    customerRate: cust,
    carrierRate: carr,
    marginDollars,
    marginPercent,
    thresholdPercent: threshold,
    isLowMargin,
    warning: isLowMargin
      ? `Low margin alert: ${marginPercent}% is below the ${threshold}% minimum target.`
      : null,
  };
}

module.exports = {
  evaluateCustomerCredit,
  evaluateLoadMargin,
};
