const express = require('express');
const multer = require('multer');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { requireCompanyContext } = require('../middleware/companyContext');
const { enforceCompanyStatus } = require('../middleware/companyStatus');
const { requirePermissions } = require('../services/rbac');
const portal = require('../services/carrierPortalService');
const { CarrierPortalError } = require('../services/carrierPortalService');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});

function handle(err, res, next) {
  if (err instanceof CarrierPortalError || (err && err.name === 'StorageError' && err.status)) {
    return res.status(err.status).json({ success: false, error: err.message, code: err.code });
  }
  return next(err);
}

router.post('/register', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('VIEW_OWN_CARRIER'), async (req, res, next) => {
  try {
    const carrier = await portal.registerCarrierProfile({
      companyId: req.companyId,
      userId: req.user.id,
      payload: req.body || {},
    });
    return res.status(201).json({ success: true, carrier });
  } catch (e) {
    return handle(e, res, next);
  }
});

router.get('/profile', requireAuth, requireCompanyContext, requirePermissions('VIEW_OWN_CARRIER'), async (req, res, next) => {
  try {
    const data = await portal.getPortalProfile({ companyId: req.companyId, userId: req.user.id });
    return res.json({ success: true, ...data });
  } catch (e) {
    return handle(e, res, next);
  }
});

router.patch('/profile', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('VIEW_OWN_CARRIER'), async (req, res, next) => {
  try {
    const carrier = await portal.updatePortalProfile({
      companyId: req.companyId,
      userId: req.user.id,
      payload: req.body || {},
    });
    return res.json({ success: true, carrier });
  } catch (e) {
    return handle(e, res, next);
  }
});

router.post('/documents', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('VIEW_OWN_CARRIER'), upload.single('file'), async (req, res, next) => {
  try {
    const document = await portal.submitPortalDocument({
      companyId: req.companyId,
      userId: req.user.id,
      file: req.file,
      body: req.body || {},
    });
    return res.status(201).json({ success: true, document });
  } catch (e) {
    return handle(e, res, next);
  }
});

router.post('/documents/:documentId/replace', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('VIEW_OWN_CARRIER'), upload.single('file'), async (req, res, next) => {
  try {
    const document = await portal.submitPortalDocument({
      companyId: req.companyId,
      userId: req.user.id,
      file: req.file,
      body: req.body || {},
      replaceDocumentId: req.params.documentId,
    });
    return res.status(201).json({ success: true, document });
  } catch (e) {
    return handle(e, res, next);
  }
});

router.post('/compliance-responses', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('VIEW_OWN_CARRIER'), async (req, res, next) => {
  try {
    const responses = await portal.submitComplianceResponse({
      companyId: req.companyId,
      userId: req.user.id,
      body: req.body || {},
    });
    return res.status(201).json({ success: true, complianceResponses: responses });
  } catch (e) {
    return handle(e, res, next);
  }
});

router.get('/tenders', requireAuth, requireCompanyContext, requirePermissions('VIEW_OWN_CARRIER'), async (req, res, next) => {
  try {
    const tenders = await portal.listOwnTenders({ companyId: req.companyId, userId: req.user.id });
    return res.json({ success: true, tenders });
  } catch (e) {
    return handle(e, res, next);
  }
});

router.post('/tenders/:tenderId/:action', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('VIEW_OWN_CARRIER', 'MANAGE_LOAD_TENDERS'), async (req, res, next) => {
  try {
    const result = await portal.respondOwnTender({
      companyId: req.companyId,
      userId: req.user.id,
      tenderId: req.params.tenderId,
      action: req.params.action,
      body: req.body || {},
    });
    return res.json({ success: true, result });
  } catch (e) {
    return handle(e, res, next);
  }
});

router.get('/loads', requireAuth, requireCompanyContext, requirePermissions('VIEW_OWN_CARRIER'), async (req, res, next) => {
  try {
    const loads = await portal.listOwnLoads({ companyId: req.companyId, userId: req.user.id });
    return res.json({ success: true, loads });
  } catch (e) {
    return handle(e, res, next);
  }
});

router.patch('/loads/:loadId/status', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('VIEW_OWN_CARRIER', 'UPDATE_LOAD_STATUS'), async (req, res, next) => {
  try {
    const load = await portal.updateOwnLoadStatus({
      companyId: req.companyId,
      userId: req.user.id,
      loadId: req.params.loadId,
      body: req.body || {},
    });
    return res.json({ success: true, load });
  } catch (e) {
    return handle(e, res, next);
  }
});

router.post('/loads/:loadId/pod', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('VIEW_OWN_CARRIER', 'UPDATE_LOAD_STATUS'), async (req, res, next) => {
  try {
    const result = await portal.submitOwnPod({
      companyId: req.companyId,
      userId: req.user.id,
      loadId: req.params.loadId,
      body: req.body || {},
    });
    return res.json({ success: true, ...result });
  } catch (e) {
    return handle(e, res, next);
  }
});

router.get('/payables', requireAuth, requireCompanyContext, requirePermissions('VIEW_OWN_CARRIER', 'VIEW_PAYABLE'), async (req, res, next) => {
  try {
    const payables = await portal.listOwnPayables({ companyId: req.companyId, userId: req.user.id });
    return res.json({ success: true, payables });
  } catch (e) {
    return handle(e, res, next);
  }
});

module.exports = router;
