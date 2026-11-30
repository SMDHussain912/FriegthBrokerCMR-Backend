const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { requireCompanyContext } = require('../middleware/companyContext');
const { requirePermissions } = require('../services/rbac');
const adminService = require('../services/enterpriseAdminService');

const router = express.Router();
router.use(requireAuth, requireCompanyContext);

function handleError(err, res, next) {
  if (err && err.status) {
    return res.status(err.status).json({ success: false, error: err.message, code: err.code || 'ADMIN_ERROR' });
  }
  return next(err);
}

router.get('/config', requirePermissions('MANAGE_COMPANY_SETTINGS'), async (req, res, next) => {
  try {
    const config = await adminService.getEnterpriseConfig(req.companyId);
    return res.json({ success: true, config });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.patch('/config/:section', requirePermissions('MANAGE_COMPANY_SETTINGS'), async (req, res, next) => {
  try {
    const config = await adminService.updateEnterpriseSection(
      req.companyId,
      req.params.section,
      req.body || {},
      { id: req.user.id, role: req.membership?.role }
    );
    return res.json({ success: true, config });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.get('/roles', requirePermissions('MANAGE_COMPANY_ROLES'), async (req, res, next) => {
  try {
    const data = await adminService.listCustomRoles(req.companyId);
    return res.json({ success: true, ...data });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.post('/roles', requirePermissions('MANAGE_COMPANY_ROLES'), async (req, res, next) => {
  try {
    const role = await adminService.createCustomRole(req.companyId, req.body || {}, {
      id: req.user.id,
      role: req.membership?.role,
    });
    return res.status(201).json({ success: true, role });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.patch('/roles/:roleId', requirePermissions('MANAGE_COMPANY_ROLES'), async (req, res, next) => {
  try {
    const role = await adminService.updateCustomRole(req.companyId, req.params.roleId, req.body || {}, {
      id: req.user.id,
      role: req.membership?.role,
    });
    return res.json({ success: true, role });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.delete('/roles/:roleId', requirePermissions('MANAGE_COMPANY_ROLES'), async (req, res, next) => {
  try {
    const result = await adminService.deleteCustomRole(req.companyId, req.params.roleId, {
      id: req.user.id,
      role: req.membership?.role,
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.get('/sessions', requirePermissions('MANAGE_COMPANY_SECURITY'), async (req, res, next) => {
  try {
    const sessions = await adminService.listCompanySessions(req.companyId);
    return res.json({ success: true, sessions });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.delete('/sessions/:sessionId', requirePermissions('MANAGE_COMPANY_SECURITY'), async (req, res, next) => {
  try {
    const result = await adminService.revokeCompanySession(req.companyId, req.params.sessionId, {
      id: req.user.id,
      role: req.membership?.role,
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.get('/audit-logs', requirePermissions('VIEW_COMPANY_AUDIT'), async (req, res, next) => {
  try {
    const result = await adminService.searchAuditLogs(req.companyId, req.query);
    if (req.query.format === 'csv') {
      const csv = adminService.formatAuditLogsCsv(result.events);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="audit-logs.csv"');
      return res.send(csv);
    }
    return res.json({ success: true, ...result });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.post('/retention/run', requirePermissions('MANAGE_COMPANY_SETTINGS'), async (req, res, next) => {
  try {
    const dryRun = req.body?.dryRun !== false;
    const result = await adminService.evaluateRetentionPolicy({
      companyId: req.companyId,
      dryRun,
    });
    return res.json({ success: true, result });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.get('/usage', requirePermissions('MANAGE_COMPANY_SETTINGS'), async (req, res, next) => {
  try {
    const summary = await adminService.getUsageSummary(req.companyId);
    return res.json({ success: true, ...summary });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.post('/onboarding', requirePermissions('MANAGE_COMPANY_SETTINGS'), async (req, res, next) => {
  try {
    const config = await adminService.onboardTenant(req.companyId, req.body || {}, {
      id: req.user.id,
      role: req.membership?.role,
    });
    return res.json({ success: true, config });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.post('/offboarding', requirePermissions('MANAGE_COMPANY_SETTINGS'), async (req, res, next) => {
  try {
    const result = await adminService.offboardTenant(req.companyId, req.body?.reason, {
      id: req.user.id,
      role: req.membership?.role,
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return handleError(err, res, next);
  }
});

module.exports = router;
