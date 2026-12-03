const { isPlaceholderSecret } = require('../services/cryptoUtils');

/**
 * Validates required environment variables at startup.
 * Fails fast in production when critical secrets or provider settings are missing.
 */
function validateEnv() {
  const env = String(process.env.NODE_ENV || 'development').toLowerCase();
  const isProd = env === 'production';
  const errors = [];

  if (!isProd) {
    return { valid: true, errors: [] };
  }

  if (!process.env.MONGODB_URI || !process.env.MONGODB_URI.trim()) {
    errors.push('MONGODB_URI is required in production.');
  }

  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret || jwtSecret.trim().length < 32 || isPlaceholderSecret(jwtSecret)) {
    errors.push('JWT_SECRET must be a non-placeholder secret of at least 32 characters in production.');
  }

  const encKey = process.env.INTEGRATION_ENCRYPTION_KEY;
  if (!encKey || encKey.trim().length < 32 || isPlaceholderSecret(encKey)) {
    errors.push('INTEGRATION_ENCRYPTION_KEY must be a non-placeholder secret of at least 32 characters in production.');
  }

  if (!process.env.CORS_ORIGIN || !process.env.CORS_ORIGIN.trim()) {
    errors.push('CORS_ORIGIN is required in production.');
  }

  if (!process.env.APP_BASE_URL || !process.env.APP_BASE_URL.trim().startsWith('https://')) {
    errors.push('APP_BASE_URL must be an https:// URL in production.');
  }

  const emailProvider = String(process.env.EMAIL_PROVIDER || '').toLowerCase();
  if (!emailProvider || ['console', 'outbox', 'local'].includes(emailProvider)) {
    errors.push('EMAIL_PROVIDER must be configured (gmail, resend, or webhook; not console/outbox/local) in production.');
  } else if (emailProvider === 'gmail') {
    if (!process.env.GMAIL_CLIENT_ID || !process.env.GMAIL_CLIENT_SECRET || !process.env.GMAIL_REFRESH_TOKEN || !process.env.GMAIL_USER) {
      errors.push('GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, and GMAIL_USER are required when EMAIL_PROVIDER=gmail.');
    }
  } else if (emailProvider === 'resend') {
    if (!process.env.RESEND_API_KEY) {
      errors.push('RESEND_API_KEY is required when EMAIL_PROVIDER=resend.');
    }
  } else if (emailProvider === 'webhook') {
    if (!process.env.EMAIL_WEBHOOK_URL) {
      errors.push('EMAIL_WEBHOOK_URL is required when EMAIL_PROVIDER=webhook.');
    }
  } else {
    errors.push(`Unsupported EMAIL_PROVIDER "${emailProvider}" in production.`);
  }

  const storageProvider = String(process.env.STORAGE_PROVIDER || '').toLowerCase();
  if (storageProvider !== 'gcs') {
    errors.push('STORAGE_PROVIDER=gcs is required in production (local/outbox/console storage is not permitted).');
  } else if (!process.env.GCS_PROJECT_ID || !process.env.GCS_BUCKET || !process.env.GCS_CLIENT_EMAIL || !process.env.GCS_PRIVATE_KEY) {
    errors.push('GCS_PROJECT_ID, GCS_BUCKET, GCS_CLIENT_EMAIL, and GCS_PRIVATE_KEY are required when STORAGE_PROVIDER=gcs.');
  }

  if (errors.length > 0) {
    const err = new Error(`FATAL: Invalid production environment configuration:\n - ${errors.join('\n - ')}`);
    err.code = 'ENV_VALIDATION_FAILED';
    throw err;
  }

  return { valid: true, errors: [] };
}

module.exports = { validateEnv };
