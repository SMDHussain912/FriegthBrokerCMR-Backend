const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { requireCompanyContext } = require('../middleware/companyContext');
const { requirePermissions } = require('../services/rbac');
const customerPortalService = require('../services/customerPortalService');
const { evaluateCustomerCredit } = require('../services/creditAndMarginService');

router.use(requireAuth, requireCompanyContext);

router.get('/overview', requirePermissions('VIEW_LOADS'), async (req, res, next) => {
  try {
    const data = await customerPortalService.getOverview(req, req.query);
    return res.json(data);
  } catch (err) {
    return next(err);
  }
});

router.get('/shipments', requirePermissions('VIEW_LOADS'), async (req, res, next) => {
  try {
    const data = await customerPortalService.listShipments(req, req.query);
    return res.json(data);
  } catch (err) {
    return next(err);
  }
});

router.get('/shipments/:id/tracking', requirePermissions('VIEW_LOADS'), async (req, res, next) => {
  try {
    const data = await customerPortalService.getShipmentTracking(req, req.params.id);
    return res.json(data);
  } catch (err) {
    return next(err);
  }
});

router.get('/invoices', requirePermissions('VIEW_INVOICE'), async (req, res, next) => {
  try {
    const data = await customerPortalService.listInvoices(req, req.query);
    return res.json(data);
  } catch (err) {
    return next(err);
  }
});

router.post('/quote-requests', requirePermissions('VIEW_LOADS'), async (req, res, next) => {
  try {
    const data = await customerPortalService.submitQuoteRequest(req, req.body || {});
    return res.status(201).json(data);
  } catch (err) {
    return next(err);
  }
});

router.get('/credit-check/:customerId', requirePermissions('VIEW_CUSTOMER'), async (req, res, next) => {
  try {
    const amount = Number(req.query.amount || 0);
    const result = await evaluateCustomerCredit(req.companyId, req.params.customerId, amount);
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
