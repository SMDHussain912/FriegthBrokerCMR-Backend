/**
 * Security headers middleware.
 * Applies a restrictive default set of HTTP response headers to reduce the
 * attack surface: clickjacking, MIME sniffing, referrer leakage, transport downgrade,
 * and caching of authenticated API responses.
 */
const securityHeaders = (req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self';"
  );

  if (String(process.env.NODE_ENV || '').toLowerCase() === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  }

  if (req.headers.authorization || !String(req.path || '').startsWith('/api/health')) {
    res.setHeader('Cache-Control', 'no-store');
  }

  next();
};

module.exports = { securityHeaders };
