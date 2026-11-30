const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { requireCompanyContext } = require('../middleware/companyContext');
const { enforceCompanyStatus } = require('../middleware/companyStatus');
const { requirePermissions } = require('../services/rbac');
const creditNote = require('../services/creditNoteService');
const { CreditNoteError } = require('../services/creditNoteService');

function handle(err, res, next) {
  if (err instanceof CreditNoteError) return res.status(err.status).json({ success: false, error: err.message, code: err.code });
  return next(err);
}

router.get('/', requireAuth, requireCompanyContext, requirePermissions('VIEW_CREDIT_NOTE'), async (req, res, next) => {
  try { res.json(await creditNote.listCreditNotes(req, req.query)); } catch (e) { handle(e, res, next); }
});

router.post('/', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('CREATE_CREDIT_NOTE'), async (req, res, next) => {
  try { res.status(201).json(await creditNote.createCreditNote(req, req.body || {})); } catch (e) { handle(e, res, next); }
});

router.get('/:id', requireAuth, requireCompanyContext, requirePermissions('VIEW_CREDIT_NOTE'), async (req, res, next) => {
  try { res.json(await creditNote.getCreditNote(req, req.params.id)); } catch (e) { handle(e, res, next); }
});

router.patch('/:id', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('EDIT_CREDIT_NOTE'), async (req, res, next) => {
  try { res.json(await creditNote.updateCreditNote(req, req.params.id, req.body || {})); } catch (e) { handle(e, res, next); }
});

router.patch('/:id/void', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('EDIT_CREDIT_NOTE'), async (req, res, next) => {
  try { res.json(await creditNote.voidCreditNote(req, req.params.id)); } catch (e) { handle(e, res, next); }
});

router.post('/:id/apply', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('EDIT_CREDIT_NOTE'), async (req, res, next) => {
  try { res.json(await creditNote.applyCreditNote(req, req.params.id, req.body || {})); } catch (e) { handle(e, res, next); }
});

module.exports = router;
