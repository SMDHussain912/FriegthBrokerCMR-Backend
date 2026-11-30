const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { requireCompanyContext } = require('../middleware/companyContext');
const { enforceCompanyStatus } = require('../middleware/companyStatus');
const { requirePermissions } = require('../services/rbac');
const expense = require('../services/expenseService');
const { ExpenseError } = require('../services/expenseService');

function handle(err, res, next) {
  if (err instanceof ExpenseError) return res.status(err.status).json({ success: false, error: err.message, code: err.code });
  return next(err);
}

router.get('/', requireAuth, requireCompanyContext, requirePermissions('VIEW_EXPENSE'), async (req, res, next) => {
  try { res.json(await expense.listExpenses(req, req.query)); } catch (e) { handle(e, res, next); }
});

router.post('/', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('CREATE_EXPENSE'), async (req, res, next) => {
  try { res.status(201).json(await expense.createExpense(req, req.body || {})); } catch (e) { handle(e, res, next); }
});

router.get('/:id', requireAuth, requireCompanyContext, requirePermissions('VIEW_EXPENSE'), async (req, res, next) => {
  try { res.json(await expense.getExpense(req, req.params.id)); } catch (e) { handle(e, res, next); }
});

router.patch('/:id', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('EDIT_EXPENSE'), async (req, res, next) => {
  try { res.json(await expense.updateExpense(req, req.params.id, req.body || {})); } catch (e) { handle(e, res, next); }
});

router.patch('/:id/void', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('EDIT_EXPENSE'), async (req, res, next) => {
  try { res.json(await expense.voidExpense(req, req.params.id)); } catch (e) { handle(e, res, next); }
});

router.post('/:id/payment', requireAuth, requireCompanyContext, enforceCompanyStatus(), requirePermissions('EDIT_EXPENSE'), async (req, res, next) => {
  try { res.json(await expense.recordExpensePayment(req, req.params.id, req.body || {})); } catch (e) { handle(e, res, next); }
});

module.exports = router;
