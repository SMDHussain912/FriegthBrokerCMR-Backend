const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { requireCompanyContext } = require('../middleware/companyContext');
const realtimeEventService = require('../services/realtimeEventService');

/**
 * GET /api/realtime/events
 * Opens a tenant-isolated SSE stream for the authenticated user's active company.
 */
router.get('/events', requireAuth, requireCompanyContext, (req, res) => {
  realtimeEventService.subscribe(req.companyId, res, req);
});

module.exports = router;
