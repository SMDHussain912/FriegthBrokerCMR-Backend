const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { requireCompanyContext } = require('../middleware/companyContext');
const { enforceCompanyStatus } = require('../middleware/companyStatus');
const { requirePermissions } = require('../services/rbac');
const workflow = require('../services/freightWorkflow');

router.post('/loads', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('CREATE_LOAD'), async (req, res, next) => {
  try {
    const idempotencyKey = req.headers['x-idempotency-key'] || req.body?.idempotencyKey;
    const load = await workflow.createLoad({
      companyId: req.companyId,
      userId: req.user.id,
      loadData: req.body || {},
      isDemoData: Boolean(req.isDemoMode),
      idempotencyKey,
    });
    return res.status(201).json({ success: true, load });
  } catch (error) {
    return next(error);
  }
});

router.get('/load-board', requireAuth, requireCompanyContext, requirePermissions('VIEW_LOADS'), async (req, res, next) => {
  try {
    const loads = await workflow.getLoadBoard({ companyId: req.companyId, ...req.query });
    return res.json({ success: true, loads });
  } catch (error) {
    return next(error);
  }
});

router.get('/search', requireAuth, requireCompanyContext, requirePermissions('VIEW_LOADS'), async (req, res, next) => {
  try {
    const result = await workflow.searchLoads({ companyId: req.companyId, ...req.query });
    return res.json({ success: true, ...result });
  } catch (error) {
    return next(error);
  }
});

router.get('/loads/:loadId/eligible-carriers', requireAuth, requireCompanyContext, requirePermissions('VIEW_LOADS'), async (req, res, next) => {
  try {
    const carriers = await workflow.findEligibleCarriers({
      loadId: req.params.loadId,
      companyId: req.companyId,
      limit: Number(req.query.limit || 20),
    });
    return res.json({ success: true, carriers });
  } catch (error) {
    return next(error);
  }
});

router.post('/loads/:loadId/tender', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('MANAGE_LOAD_TENDERS'), async (req, res, next) => {
  try {
    const idempotencyKey = req.headers['x-idempotency-key'] || req.body?.idempotencyKey;
    const result = await workflow.sendTenderToCarrier({
      loadId: req.params.loadId,
      carrierId: req.body?.carrierId,
      offeredRate: req.body?.offeredRate,
      offeredRatePerMile: req.body?.offeredRatePerMile,
      idempotencyKey,
      companyId: req.companyId,
      userId: req.user.id,
      isDemoData: Boolean(req.isDemoMode),
    });
    return res.status(201).json({ success: true, ...result });
  } catch (error) {
    return next(error);
  }
});

router.patch('/loads/:loadId/status', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('UPDATE_LOAD_STATUS'), async (req, res, next) => {
  try {
    const load = await workflow.updateLoadStatus({
      loadId: req.params.loadId,
      newStatus: req.body?.status || req.body?.newStatus,
      userId: req.user.id,
      notes: req.body?.notes,
      documentUri: req.body?.documentUri,
      conditionAtDelivery: req.body?.conditionAtDelivery,
      companyId: req.companyId,
      isDemoData: Boolean(req.isDemoMode),
    });
    return res.json({ success: true, load });
  } catch (error) {
    return next(error);
  }
});

router.post('/loads/:loadId/pod', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('UPDATE_LOAD_STATUS'), async (req, res, next) => {
  try {
    const result = await workflow.recordPOD({
      loadId: req.params.loadId,
      userId: req.user.id,
      signedBy: req.body?.signedBy,
      documentUri: req.body?.documentUri,
      conditionAtDelivery: req.body?.conditionAtDelivery,
      notes: req.body?.notes,
      companyId: req.companyId,
      isDemoData: Boolean(req.isDemoMode),
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    return next(error);
  }
});

router.post('/loads/:loadId/reconcile', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('EDIT_INVOICE'), async (req, res, next) => {
  try {
    const load = await workflow.reconcileLoad({
      loadId: req.params.loadId,
      companyId: req.companyId,
      userId: req.user.id,
      notes: req.body?.notes,
    });
    return res.json({ success: true, load });
  } catch (error) {
    return next(error);
  }
});

router.post('/loads/:loadId/cancel', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('EDIT_LOAD'), async (req, res, next) => {
  try {
    const load = await workflow.cancelLoad({
      loadId: req.params.loadId,
      userId: req.user.id,
      reason: req.body?.reason || 'Cancelled by broker',
      companyId: req.companyId,
      isDemoData: Boolean(req.isDemoMode),
    });
    return res.json({ success: true, load });
  } catch (error) {
    return next(error);
  }
});

router.get('/loads/:loadId/profitability', requireAuth, requireCompanyContext, requirePermissions('VIEW_LOAD_FINANCIALS'), async (req, res, next) => {
  try {
    const profitability = await workflow.getLoadProfitability(req.params.loadId, req.companyId);
    return res.json({ success: true, profitability });
  } catch (error) {
    return next(error);
  }
});

router.get('/loads/:loadId/timeline', requireAuth, requireCompanyContext, requirePermissions('VIEW_LOADS'), async (req, res, next) => {
  try {
    const timeline = await workflow.getLoadTimeline(req.params.loadId, req.companyId);
    return res.json({ success: true, timeline });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
