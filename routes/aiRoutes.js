const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { requireCompanyContext } = require('../middleware/companyContext');
const { requirePermissions } = require('../services/rbac');
const aiService = require('../services/aiFreightService');
const { AIError } = require('../services/aiFreightService');

router.use(requireAuth, requireCompanyContext);

function handle(err, res, next) {
  if (err instanceof AIError) {
    return res.status(err.status).json({ success: false, error: err.message, code: err.code });
  }
  return next(err);
}

router.get('/models/metrics', requirePermissions('VIEW_LOADS'), async (req, res, next) => {
  try {
    const data = await aiService.getModelMetrics(req.companyId);
    res.json({ success: true, ...data });
  } catch (e) { handle(e, res, next); }
});

router.post('/carrier-match/:loadId', requirePermissions('VIEW_LOADS'), async (req, res, next) => {
  try {
    const advisory = await aiService.recommendCarriersForLoad(req.companyId, req.params.loadId, req.user.id);
    res.json({ success: true, advisory });
  } catch (e) { handle(e, res, next); }
});

router.post('/carrier-risk/:carrierId', requirePermissions('VIEW_CARRIER'), async (req, res, next) => {
  try {
    const advisory = await aiService.scoreCarrierRisk(req.companyId, req.params.carrierId, req.user.id);
    res.json({ success: true, advisory });
  } catch (e) { handle(e, res, next); }
});

router.post('/rate-recommendation', requirePermissions('VIEW_LOADS'), async (req, res, next) => {
  try {
    const advisory = await aiService.recommendRateAndMargin(req.companyId, req.body || {}, req.user.id);
    res.json({ success: true, advisory });
  } catch (e) { handle(e, res, next); }
});

router.post('/eta-risk/:loadId', requirePermissions('VIEW_LOADS'), async (req, res, next) => {
  try {
    const advisory = await aiService.predictLoadEtaRisk(req.companyId, req.params.loadId, req.user.id);
    res.json({ success: true, advisory });
  } catch (e) { handle(e, res, next); }
});

router.post('/anomalies', requirePermissions('VIEW_CARRIER_COMPLIANCE'), async (req, res, next) => {
  try {
    const advisory = await aiService.detectAnomaliesAndDuplicates(req.companyId, req.user.id);
    res.json({ success: true, advisory });
  } catch (e) { handle(e, res, next); }
});

router.post('/customer-profitability', requirePermissions('VIEW_FINANCIAL_REPORTS'), async (req, res, next) => {
  try {
    const advisory = await aiService.analyzeCustomerProfitability(req.companyId, req.user.id);
    res.json({ success: true, advisory });
  } catch (e) { handle(e, res, next); }
});

router.post('/assistant', requirePermissions('VIEW_LOADS'), async (req, res, next) => {
  try {
    const advisory = await aiService.answerOperationalQuery(req.companyId, req.body?.question, req.user.id);
    res.json({ success: true, advisory });
  } catch (e) { handle(e, res, next); }
});

router.post('/recommendations/:id/review', requirePermissions('EDIT_LOAD'), async (req, res, next) => {
  try {
    const rec = await aiService.reviewRecommendation(req.companyId, req.params.id, req.body || {}, {
      id: req.user.id,
      role: req.membership?.role,
    });
    res.json({ success: true, recommendation: rec });
  } catch (e) { handle(e, res, next); }
});

module.exports = router;
