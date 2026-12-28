const { isPlaceholderSecret } = require('../services/cryptoUtils');

// Keep explicit allowlists intact. Otherwise trust only the configured HTTPS app.
function getAllowedOrigins(env = process.env) {
  const origins = (env.CORS_ORIGIN || '').split(',').map(value => value.trim()).filter(Boolean);
  if (origins.length) return origins;
  try {
    const url = new URL(env.APP_BASE_URL);
    if (url.protocol === 'https:' && !url.username && !url.password) return [url.origin];
  } catch {
    // Production validation reports missing or malformed configuration.
  }
  return [];
}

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

  if (!getAllowedOrigins().length) {
    errors.push('Set CORS_ORIGIN or a valid HTTPS APP_BASE_URL in production.');
  }

  if (!process.env.APP_BASE_URL || !process.env.APP_BASE_URL.trim().startsWith('https://')) {
    errors.push('APP_BASE_URL must be an https:// URL in production.');
  }

  const emailProvider = String(process.env.EMAIL_PROVIDER || '').toLowerCase();
  if (!emailProvider || emailProvider === 'console') {
    errors.push('EMAIL_PROVIDER must be configured (not console) in production.');
  } else if (emailProvider === 'resend' && !process.env.RESEND_API_KEY) {
    errors.push('RESEND_API_KEY is required when EMAIL_PROVIDER=resend.');
  } else if (emailProvider === 'smtp' && !process.env.SMTP_HOST) {
    errors.push('SMTP_HOST is required when EMAIL_PROVIDER=smtp.');
  }

  if ((process.env.STORAGE_PROVIDER || 'google_drive') !== 'google_drive') {
    errors.push('Use STORAGE_PROVIDER=google_drive for production documents.');
  }

  if (errors.length > 0) {
    const err = new Error(`FATAL: Invalid production environment configuration:\n - ${errors.join('\n - ')}`);
    err.code = 'ENV_VALIDATION_FAILED';
    throw err;
  }

  return { valid: true, errors: [] };
}

module.exports = { validateEnv, getAllowedOrigins };
