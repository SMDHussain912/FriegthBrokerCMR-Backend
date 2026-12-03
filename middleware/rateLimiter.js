/**
 * Rate limiter middleware backed by express-rate-limit (+ rate-limit-redis when REDIS_URL is set).
 */

const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = rateLimit;

let sharedRedisClient = null;
let RedisStoreCtor = null;

function initRedisStoreIfConfigured(prefix = 'rl:') {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) return undefined;

  try {
    if (!RedisStoreCtor) {
      ({ RedisStore: RedisStoreCtor } = require('rate-limit-redis'));
    }
    if (!sharedRedisClient) {
      const { createClient } = require('redis');
      sharedRedisClient = createClient({ url: redisUrl });
      sharedRedisClient.on('error', () => {});
      sharedRedisClient.connect().catch(() => {});
    }
    return new RedisStoreCtor({
      prefix,
      sendCommand: (...args) => sharedRedisClient.sendCommand(args),
    });
  } catch {
    return undefined;
  }
}

function timingSafeMatch(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Resolves the trusted client IP.
 * - Trusts X-Client-IP only when X-BFF-Proxy-Secret matches BFF_PROXY_SECRET.
 * - Otherwise uses req.ip (resolved by Express `trust proxy`).
 */
function getTrustedClientIp(req) {
  const bffSecret = process.env.BFF_PROXY_SECRET;
  const providedSecret = req.headers['x-bff-proxy-secret'];
  const forwardedClientIp = req.headers['x-client-ip'];

  if (bffSecret && providedSecret && forwardedClientIp && timingSafeMatch(String(providedSecret), bffSecret)) {
    const candidate = String(forwardedClientIp).split(',')[0].trim();
    if (candidate) return candidate;
  }

  const rawIp = req.ip || req.socket?.remoteAddress || '127.0.0.1';
  return ipKeyGenerator(rawIp);
}

/**
 * Normalizes request path by collapsing Mongo ObjectIds / UUIDs / numeric IDs.
 */
function normalizePath(req) {
  const raw = `${req.baseUrl || ''}${req.path || '/'}`;
  return raw
    .replace(/\/[a-f\d]{24}(?=\/|$)/gi, '/:id')
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/:uuid')
    .replace(/\/\d+(?=\/|$)/g, '/:num');
}

const rateLimiter = ({ windowMs = 60 * 1000, max = 120, prefix = 'rl:', keyGenerator, skip } = {}) => {
  const store = initRedisStoreIfConfigured(prefix);
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    ...(store ? { store } : {}),
    keyGenerator: keyGenerator || ((req) => `${getTrustedClientIp(req)}:${normalizePath(req)}`),
    skip,
    handler: (req, res) => {
      res.status(429).json({
        success: false,
        error: 'Too many requests, please try again later.',
        code: 'RATE_LIMIT_EXCEEDED',
      });
    },
  });
};

const perAccountLoginLimiter = rateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  prefix: 'rl:acct-login:',
  keyGenerator: (req) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : 'unknown';
    return `login:${email}:${getTrustedClientIp(req)}`;
  },
});

const mfaVerifyLimiter = rateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 5,
  prefix: 'rl:mfa:',
  keyGenerator: (req) => {
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : 'unknown';
    return `mfa:${sessionId}:${getTrustedClientIp(req)}`;
  },
});

module.exports = {
  rateLimiter,
  perAccountLoginLimiter,
  mfaVerifyLimiter,
  getTrustedClientIp,
  normalizePath,
};
