const express = require('express');
const morgan = require('morgan');
const cookieParser = require('cookie-parser');
const healthRoutes = require('./routes/healthRoutes');
const carrierRoutes = require('./routes/carrierRoutes');
const documentRoutes = require('./routes/documentRoutes');
const companyRoutes = require('./routes/companyRoutes');
const loadRoutes = require('./routes/loadRoutes');
const vettingRoutes = require('./routes/vettingRoutes');
const authRoutes = require('./routes/authRoutes');
const crmRoutes = require('./routes/crmRoutes');
const tmsRoutes = require('./routes/tmsRoutes');
const invoiceRoutes = require('./routes/invoiceRoutes');
const payableRoutes = require('./routes/payableRoutes');
const expenseRoutes = require('./routes/expenseRoutes');
const creditNoteRoutes = require('./routes/creditNoteRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const notificationDeliveryRoutes = require('./routes/notificationDeliveryRoutes');
const notificationPreferenceRoutes = require('./routes/notificationPreferenceRoutes');
const financeExportRoutes = require('./routes/financeExportRoutes');
const documentExpiryRoutes = require('./routes/documentExpiryRoutes');
const jobRoutes = require('./routes/jobRoutes');
const externalAdapterRoutes = require('./routes/externalAdapterRoutes');
const tenderRoutes = require('./routes/tenderRoutes');
const loadTemplateRoutes = require('./routes/loadTemplateRoutes');
const freightWorkflowRoutes = require('./routes/freightWorkflowRoutes');
const carrierPortalRoutes = require('./routes/carrierPortalRoutes');
const customerPortalRoutes = require('./routes/customerPortalRoutes');
const financeReportRoutes = require('./routes/financeReportRoutes');
const enterpriseAdminRoutes = require('./routes/enterpriseAdminRoutes');
const aiRoutes = require('./routes/aiRoutes');
const realtimeRoutes = require('./routes/realtimeRoutes');
const notFound = require('./middleware/notFound');
const errorHandler = require('./middleware/errorHandler');
const { securityHeaders } = require('./middleware/securityHeaders');
const { rateLimiter, perAccountLoginLimiter, mfaVerifyLimiter } = require('./middleware/rateLimiter');
const { observabilityMiddleware } = require('./middleware/observability');
const { csrfTokenMiddleware, csrfProtectionMiddleware } = require('./middleware/csrf');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Global security headers & request tracing
app.use(securityHeaders);
app.use(observabilityMiddleware);

// Cookie parser for CSRF token cookies
app.use(cookieParser());

// CSRF token generation middleware (sets cookie on all responses)
app.use(csrfTokenMiddleware);

// Global rate limiter: 120 requests per minute per IP + route (skipping /api/health probes).
app.use(rateLimiter({
  windowMs: 60 * 1000,
  max: 120,
  skip: (req) => String(req.path || '').startsWith('/api/health'),
}));

// Parse bounded request bodies before credential limiters so account-aware keys
// can use req.body.email instead of treating every login as "unknown".
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false, limit: '100kb', parameterLimit: 100 }));

// Stricter rate limit on credential/mutation auth endpoints (not /api/auth/me).
const authStrictLimiter = rateLimiter({ windowMs: 60 * 1000, max: 20, prefix: 'rl:auth:' });
app.use('/api/auth/login', authStrictLimiter, perAccountLoginLimiter);
app.use('/api/auth/register', authStrictLimiter);
app.use('/api/auth/password/reset/request', authStrictLimiter);
app.use('/api/auth/password/reset/confirm', authStrictLimiter);
app.use('/api/auth/email/verify', authStrictLimiter);
app.use('/api/auth/mfa/verify', authStrictLimiter, mfaVerifyLimiter);

// HTTP request logging (development: colored console output)
app.use(morgan('dev'));

// CORS headers for cross-origin frontend communication (Vercel ↔ Render)
const allowedOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.indexOf(origin) !== -1) {
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Access-Control-Allow-Credentials', 'true');
  }
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, X-Company-Id, X-CSRF-Token, X-Demo-Mode, X-Idempotency-Key');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

// Mount Routes
app.use('/api/health', healthRoutes);

// CSRF protection for cookie-authenticated mutating requests
app.use('/api', csrfProtectionMiddleware);

app.use('/api/auth', authRoutes);
app.use('/api/companies', companyRoutes);
app.use('/api/carriers', carrierRoutes);
app.use('/api/carriers', documentRoutes);
app.use('/api/loads', loadRoutes);
app.use('/api/vetting', vettingRoutes);
app.use('/api/crm', crmRoutes);
app.use('/api/tms', tmsRoutes);
app.use('/api/invoices', invoiceRoutes);
app.use('/api/payables', payableRoutes);
app.use('/api/expenses', expenseRoutes);
app.use('/api/credit-notes', creditNoteRoutes);
app.use('/api/notifications/delivery', notificationDeliveryRoutes);
app.use('/api/notifications/preferences', notificationPreferenceRoutes);
app.use('/api/notifications', notificationPreferenceRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/financial/export', financeExportRoutes);
app.use('/api/document-expiry', documentExpiryRoutes);
app.use('/api/jobs', jobRoutes);
app.use('/api/adapters', externalAdapterRoutes);
app.use('/api/tenders', tenderRoutes);
app.use('/api/load-templates', loadTemplateRoutes);
app.use('/api/workflow', freightWorkflowRoutes);
app.use('/api/carrier-portal', carrierPortalRoutes);
app.use('/api/customer-portal', customerPortalRoutes);
app.use('/api/finance', financeReportRoutes);
app.use('/api/admin', enterpriseAdminRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/realtime', realtimeRoutes);

// Catch 404 & forward to error handler
app.use(notFound);

// Centralized JSON error handler
app.use(errorHandler);

/**
 * Database-backed startup initialisation:
 *  1. ensure the unique "one approval per load" index really exists
 *     (repairing legacy duplicate approvals first), and
 *  2. reconcile loads left ASSIGNED without an active audit snapshot
 *     (crash between the load claim and the snapshot write).
 *
 * Called from server.js on boot and from the test harness setup.
 */
const initializeDatabaseState = async (options = {}) => {
  const { ensureAssignmentIndexes } = require('./services/assignmentIndexInitializer');
  const { reconcileOrphanedAssignments } = require('./services/assignmentRecovery');
  const { reconcileCarrierTenancy } = require('./services/carrierMigration');

  const indexResult = await ensureAssignmentIndexes(options);
  const recoveryResult = await reconcileOrphanedAssignments(options);
  const carrierMigrationResult = await reconcileCarrierTenancy(options);
  const User = require('./models/User');
  const emailBackfillResult = await User.updateMany(
    { emailVerified: { $exists: false } },
    { $set: { emailVerified: true, emailVerifiedAt: new Date() } }
  );
  return { indexResult, recoveryResult, carrierMigrationResult, emailBackfillResult };
};

module.exports = app;
module.exports.initializeDatabaseState = initializeDatabaseState;
