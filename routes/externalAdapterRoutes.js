const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { requireCompanyContext } = require('../middleware/companyContext');
const { requirePermissions } = require('../services/rbac');
const externalAdapter = require('../services/externalAdapterService');
const { ExternalAdapterError } = require('../services/externalAdapterService');

function handle(err, res, next) {
  if (err instanceof ExternalAdapterError) {
    return res.status(err.status).json({
      success: false,
      error: err.message,
      code: err.code,
      circuitState: err.circuitState,
      fallbackAvailable: err.fallbackAvailable,
    });
  }
  return next(err);
}

router.get('/', requireAuth, requireCompanyContext, async (req, res, next) => {
  try {
    res.json(await externalAdapter.listAdapters(req));
  } catch (e) {
    handle(e, res, next);
  }
});

router.get('/health', requireAuth, requireCompanyContext, async (req, res, next) => {
  try {
    const data = await externalAdapter.listAdapters(req);
    res.json({
      success: true,
      summary: data.adapters.map((a) => ({
        adapter: a.adapter,
        label: a.label,
        enabled: a.enabled,
        configured: a.configured,
        circuitBreaker: a.circuitBreaker,
        health: a.health,
      })),
    });
  } catch (e) {
    handle(e, res, next);
  }
});

router.put('/:adapterType/config', requireAuth, requireCompanyContext, requirePermissions('EDIT_ADAPTER'), async (req, res, next) => {
  try {
    const config = await externalAdapter.configureAdapter(req, req.params.adapterType, req.body || {});
    res.json({ success: true, config });
  } catch (e) {
    handle(e, res, next);
  }
});

router.post('/:adapterType/test', requireAuth, requireCompanyContext, requirePermissions('RUN_ADAPTER'), async (req, res, next) => {
  try {
    const result = await externalAdapter.testAdapterHealth(req, req.params.adapterType);
    res.json(result);
  } catch (e) {
    handle(e, res, next);
  }
});

router.post('/:adapterType/execute', requireAuth, requireCompanyContext, requirePermissions('RUN_ADAPTER'), async (req, res, next) => {
  try {
    res.json(await externalAdapter.executeAdapter(req, req.params.adapterType, req.body || {}));
  } catch (e) {
    handle(e, res, next);
  }
});

module.exports = router;
