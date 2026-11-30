const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { requireCompanyContext } = require('../middleware/companyContext');
const { enforceCompanyStatus } = require('../middleware/companyStatus');
const { requirePermissions } = require('../services/rbac');
const payable = require('../services/payableService');
const { PayableError } = require('../services/payableService');

function handle(err, res, next) {
  if (err instanceof PayableError) return res.status(err.status).json({ success: false, error: err.message, code: err.code });
  return next(err);
}

router.get('/', requireAuth, requireCompanyContext, requirePermissions('VIEW_PAYABLE'), async (req, res, next) => {
  try { res.json(await payable.listPayables(req, req.query)); } catch (e) { handle(e, res, next); }
});

router.post('/', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('CREATE_PAYABLE'), async (req, res, next) => {
  try { res.status(201).json(await payable.createPayable(req, req.body || {})); } catch (e) { handle(e, res, next); }
});

router.get('/:id', requireAuth, requireCompanyContext, requirePermissions('VIEW_PAYABLE'), async (req, res, next) => {
  try { res.json(await payable.getPayable(req, req.params.id)); } catch (e) { handle(e, res, next); }
});

router.patch('/:id', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('EDIT_PAYABLE'), async (req, res, next) => {
  try { res.json(await payable.updatePayable(req, req.params.id, req.body || {})); } catch (e) { handle(e, res, next); }
});

router.patch('/:id/void', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('EDIT_PAYABLE'), async (req, res, next) => {
  try { res.json(await payable.voidPayable(req, req.params.id)); } catch (e) { handle(e, res, next); }
});

router.post('/:id/payment', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('EDIT_PAYABLE'), async (req, res, next) => {
  try { res.json(await payable.recordCarrierPayment(req, req.params.id, req.body || {})); } catch (e) { handle(e, res, next); }
});

module.exports = router;
