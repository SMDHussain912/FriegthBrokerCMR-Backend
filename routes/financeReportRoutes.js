const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { requireCompanyContext } = require('../middleware/companyContext');
const { enforceCompanyStatus } = require('../middleware/companyStatus');
const { requirePermissions } = require('../services/rbac');
const finReport = require('../services/financialReportingService');
const { FinanceReportError } = require('../services/financialReportingService');

function handle(err, res, next) {
  if (err instanceof FinanceReportError) {
    return res.status(err.status).json({ success: false, error: err.message, code: err.code });
  }
  return next(err);
}

router.post('/loads/:loadId/charges', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('EDIT_INVOICE'), async (req, res, next) => {
  try {
    const load = await finReport.addLoadCharge({
      companyId: req.companyId,
      userId: req.user.id,
      loadId: req.params.loadId,
      payload: req.body || {},
    });
    return res.status(201).json({ success: true, load });
  } catch (e) {
    return handle(e, res, next);
  }
});

router.get('/aging', requireAuth, requireCompanyContext, requirePermissions('VIEW_FINANCIAL_REPORTS'), async (req, res, next) => {
  try {
    const aging = await finReport.getAgingReport(req.companyId);
    return res.json({ success: true, aging });
  } catch (e) {
    return handle(e, res, next);
  }
});

router.get('/summary', requireAuth, requireCompanyContext, requirePermissions('VIEW_FINANCIAL_REPORTS'), async (req, res, next) => {
  try {
    const summary = await finReport.getFinancialSummary(req.companyId, req.query);
    return res.json({ success: true, summary });
  } catch (e) {
    return handle(e, res, next);
  }
});

router.get('/profitability', requireAuth, requireCompanyContext, requirePermissions('VIEW_FINANCIAL_REPORTS'), async (req, res, next) => {
  try {
    const profitability = await finReport.getCustomerAndLaneProfitability(req.companyId);
    return res.json({ success: true, profitability });
  } catch (e) {
    return handle(e, res, next);
  }
});

router.post('/period-close', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('MANAGE_FINANCIAL_EXPORTS'), async (req, res, next) => {
  try {
    const period = await finReport.closePeriod({
      companyId: req.companyId,
      userId: req.user.id,
      ...(req.body || {}),
    });
    return res.json({ success: true, period });
  } catch (e) {
    return handle(e, res, next);
  }
});

router.get('/accounting-export', requireAuth, requireCompanyContext, requirePermissions('EXPORT_FINANCIAL_DATA'), async (req, res, next) => {
  try {
    const format = req.query.format || 'json';
    const result = await finReport.generateAccountingExport({ companyId: req.companyId, format });
    if (format === 'qbo_iif') {
      res.setHeader('Content-Type', result.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
      return res.status(200).send(result.content);
    }
    return res.json({ success: true, entries: result.entries });
  } catch (e) {
    return handle(e, res, next);
  }
});

module.exports = router;
