const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { requireCompanyContext } = require('../middleware/companyContext');
const { enforceCompanyStatus } = require('../middleware/companyStatus');
const { requirePermissions } = require('../services/rbac');
const invoice = require('../services/invoiceService');
const { InvoiceError } = require('../services/invoiceService');

function handle(err, res, next) {
  if (err instanceof InvoiceError) return res.status(err.status).json({ success: false, error: err.message, code: err.code });
  return next(err);
}

router.get('/', requireAuth, requireCompanyContext, requirePermissions('VIEW_INVOICE'), async (req, res, next) => {
  try { res.json(await invoice.listInvoices(req, req.query)); } catch (e) { handle(e, res, next); }
});

router.post('/', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('CREATE_INVOICE'), async (req, res, next) => {
  try { res.status(201).json(await invoice.createInvoice(req, req.body || {})); } catch (e) { handle(e, res, next); }
});

router.get('/:id', requireAuth, requireCompanyContext, requirePermissions('VIEW_INVOICE'), async (req, res, next) => {
  try { res.json(await invoice.getInvoice(req, req.params.id)); } catch (e) { handle(e, res, next); }
});

router.patch('/:id', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('EDIT_INVOICE'), async (req, res, next) => {
  try { res.json(await invoice.updateInvoice(req, req.params.id, req.body || {})); } catch (e) { handle(e, res, next); }
});

router.patch('/:id/void', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('EDIT_INVOICE'), async (req, res, next) => {
  try { res.json(await invoice.voidInvoice(req, req.params.id)); } catch (e) { handle(e, res, next); }
});

router.post('/:id/payment', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('EDIT_INVOICE'), async (req, res, next) => {
  try { res.json(await invoice.recordPayment(req, req.params.id, req.body || {})); } catch (e) { handle(e, res, next); }
});

module.exports = router;
