const mongoose = require('mongoose');

let cachedReplicaSetSupport = null;

async function isReplicaSetSupported() {
  if (cachedReplicaSetSupport !== null) return cachedReplicaSetSupport;
  try {
    if (mongoose.connection.readyState !== 1) return false;
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    cachedReplicaSetSupport = Boolean(hello && hello.setName);
    return cachedReplicaSetSupport;
  } catch {
    return false;
  }
}

/**
 * Reset cached topology detection (useful when tests reconnect).
 */
function resetTopologyCache() {
  cachedReplicaSetSupport = null;
}

/**
 * Execute a function within a MongoDB transaction when supported (replica set / mongos),
 * or safely execute sequentially without a transaction on standalone MongoDB instances.
 */
async function withTransaction(callback, options = {}) {
  const { maxCommitTimeMS = 30000, readPreference = 'primary' } = options;
  const useTransactions = await isReplicaSetSupported();

  if (!useTransactions) {
    return callback(null);
  }

  const session = await mongoose.startSession();
  session.startTransaction({ readPreference, maxCommitTimeMS });

  try {
    const result = await callback(session);
    await session.commitTransaction();
    return result;
  } catch (error) {
    try { await session.abortTransaction(); } catch {}
    throw error;
  } finally {
    await session.endSession();
  }
}

/**
 * Execute multiple operations in a single transaction
 */
async function withTransactionBatch(operations) {
  return withTransaction(async (session) => {
    const results = [];
    for (const op of operations) {
      results.push(await op(session));
    }
    return results;
  });
}

/**
 * Wrapper for mongoose model operations with optional session
 */
function withSession(Model, session) {
  const sessionOpt = session ? { session } : {};
  return {
    create: (docs, options = {}) => Model.create(docs, { ...options, ...sessionOpt }),
    findById: (id, options = {}) => Model.findById(id, options).session(session || null),
    findByIdAndUpdate: (id, update, options = {}) => Model.findByIdAndUpdate(id, update, { ...options, ...sessionOpt, new: true }),
    findByIdAndDelete: (id, options = {}) => Model.findByIdAndDelete(id, { ...options, ...sessionOpt }),
    findOne: (filter, options = {}) => Model.findOne(filter, options).session(session || null),
    findOneAndUpdate: (filter, update, options = {}) => Model.findOneAndUpdate(filter, update, { ...options, ...sessionOpt, new: true }),
    find: (filter, options = {}) => Model.find(filter, options).session(session || null),
    updateOne: (filter, update, options = {}) => Model.updateOne(filter, update, { ...options, ...sessionOpt }),
    updateMany: (filter, update, options = {}) => Model.updateMany(filter, update, { ...options, ...sessionOpt }),
    deleteOne: (filter, options = {}) => Model.deleteOne(filter, { ...options, ...sessionOpt }),
    deleteMany: (filter, options = {}) => Model.deleteMany(filter, { ...options, ...sessionOpt }),
    aggregate: (pipeline, options = {}) => Model.aggregate(pipeline, { ...options, ...sessionOpt }),
    countDocuments: (filter, options = {}) => Model.countDocuments(filter, { ...options, ...sessionOpt }),
    save: (doc) => doc.save(session ? { session } : undefined),
  };
}

const FinancialPatterns = {
  async createInvoiceWithTransaction(invoiceData, userId, session) {
    const Invoice = mongoose.model('Invoice');
    const FinancialTransaction = mongoose.model('FinancialTransaction');
    const NumberSequence = mongoose.model('NumberSequence');
    const createOpts = session ? { session } : undefined;

    const companyId = invoiceData.company;
    const invoiceNumber = await NumberSequence.getNextNumber(companyId, 'Invoice', invoiceData.isDemoData);

    const lineItems = invoiceData.lineItems || [];
    let amount = 0;
    for (const item of lineItems) {
      const qty = Number(item.quantity || 0);
      const price = Number(item.unitPrice || 0);
      item.amount = qty * price;
      amount += item.amount;
    }

    const created = await Invoice.create([{ ...invoiceData, invoiceNumber, amount }], createOpts);
    const currentBalance = await FinancialTransaction.getRunningBalance(companyId, invoiceData.currency);
    const newBalance = currentBalance + amount;

    const transaction = await FinancialTransaction.createTransaction({
      company: companyId,
      type: 'invoice_created',
      currency: invoiceData.currency,
      amount,
      runningBalance: newBalance,
      entityType: 'Invoice',
      entityId: created[0]._id,
      description: `Invoice ${invoiceNumber} created`,
      sourceDocumentType: 'Invoice',
      sourceDocumentId: created[0]._id,
      sourceDocumentNumber: invoiceNumber,
      createdBy: userId,
      isDemoData: invoiceData.isDemoData,
    }, session ? { session } : {});

    return { invoice: created[0], transaction };
  },

  async recordInvoicePayment(invoiceId, paymentData, userId, session) {
    const Invoice = mongoose.model('Invoice');
    const FinancialTransaction = mongoose.model('FinancialTransaction');

    const invoice = await Invoice.findById(invoiceId).session(session || null);
    if (!invoice) throw new Error('Invoice not found');

    const paymentAmount = paymentData.amount;
    const companyId = invoice.company;

    invoice.paidAmount = Math.min((invoice.paidAmount || 0) + paymentAmount, invoice.amount);
    if (invoice.paidAmount >= invoice.amount) invoice.status = 'paid';
    else if (invoice.paidAmount > 0) invoice.status = 'partial';
    invoice.updatedBy = userId;
    await invoice.save(session ? { session } : undefined);

    const currentBalance = await FinancialTransaction.getRunningBalance(companyId, invoice.currency);
    const newBalance = currentBalance + paymentAmount;

    const transaction = await FinancialTransaction.createTransaction({
      company: companyId,
      type: invoice.paidAmount >= invoice.amount ? 'invoice_paid' : 'invoice_partial_paid',
      currency: invoice.currency,
      amount: paymentAmount,
      runningBalance: newBalance,
      entityType: 'Invoice',
      entityId: invoice._id,
      paymentMethod: paymentData.paymentMethod,
      paymentReference: paymentData.reference,
      paymentDate: paymentData.date || new Date(),
      description: `Payment received for invoice ${invoice.invoiceNumber}`,
      sourceDocumentType: 'Invoice',
      sourceDocumentId: invoice._id,
      sourceDocumentNumber: invoice.invoiceNumber,
      createdBy: userId,
      isDemoData: invoice.isDemoData,
    }, session ? { session } : {});

    return { invoice, transaction };
  },
};

module.exports = {
  withTransaction,
  withTransactionBatch,
  withSession,
  FinancialPatterns,
  isReplicaSetSupported,
  resetTopologyCache,
};
