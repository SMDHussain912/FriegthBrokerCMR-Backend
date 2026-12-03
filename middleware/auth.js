const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const User = require('../models/User');
const Session = require('../models/Session');
const { isPlaceholderSecret } = require('../services/cryptoUtils');

/**
 * JWT authentication middleware.
 * - Reads Bearer token from Authorization header.
 * - Verifies HS256 signature with JWT_SECRET (never trusts client roles).
 * - Loads the user from the trusted User collection & verifies active status.
 * - Verifies session revocation (when `sid` claim present) and passwordChangedAt.
 * - Attaches req.user = { id, email, name, role, emailVerified, sessionId, mfaVerified }.
 */

let ephemeralTestSecret = null;

const isProduction = () => String(process.env.NODE_ENV || '').toLowerCase() === 'production';

const getJwtSecret = () => {
  const secret = process.env.JWT_SECRET;
  if (isProduction()) {
    if (!secret || !secret.trim()) {
      throw new Error('FATAL: JWT_SECRET must be set in production');
    }
    if (isPlaceholderSecret(secret)) {
      throw new Error('FATAL: placeholder JWT_SECRET must not be used in production');
    }
    if (secret.trim().length < 32) {
      throw new Error('FATAL: JWT_SECRET must be at least 32 characters in production');
    }
    return secret.trim();
  }
  if (secret && secret.trim()) {
    return secret.trim();
  }
  if (!ephemeralTestSecret) {
    ephemeralTestSecret = crypto.randomBytes(48).toString('hex');
  }
  return ephemeralTestSecret;
};

const signToken = (user) => jwt.sign(
  { sub: String(user._id), email: user.email, role: user.role },
  getJwtSecret(),
  { algorithm: 'HS256', expiresIn: '12h' }
);

const authenticateRequest = async (req, res, next, optional) => {
  const header = req.headers.authorization || '';
  if (!header && optional) {
    return next();
  }
  const parts = header.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) {
    return res.status(401).json({
      success: false,
      error: 'Authentication required: missing Bearer token',
      code: 'AUTH_REQUIRED'
    });
  }

  let payload;
  let secret;
  try {
    secret = getJwtSecret();
  } catch (secretError) {
    return next(secretError);
  }
  try {
    payload = jwt.verify(parts[1], secret, { algorithms: ['HS256'] });
  } catch (error) {
    return res.status(401).json({
      success: false,
      error: 'Invalid or expired token',
      code: 'INVALID_TOKEN'
    });
  }

  try {
    const user = await User.findById(payload.sub);
    if (!user) {
      return res.status(401).json({
        success: false,
        error: 'Authenticated user no longer exists',
        code: 'USER_NOT_FOUND'
      });
    }

    if (user.status && user.status !== 'active') {
      return res.status(403).json({
        success: false,
        error: 'User account is not active',
        code: 'ACCOUNT_INACTIVE'
      });
    }

    // Check password change invalidation (JWT iat has 1s granularity)
    if (user.passwordChangedAt && typeof payload.iat === 'number') {
      const changedAtSec = Math.floor(user.passwordChangedAt.getTime() / 1000);
      if (changedAtSec > payload.iat) {
        return res.status(401).json({
          success: false,
          error: 'Session invalidated due to password change',
          code: 'TOKEN_REVOKED'
        });
      }
    }

    // Enforce server-side session state if sid is attached to the token
    if (payload.sid) {
      const session = await Session.findById(payload.sid);
      if (!session || session.revokedAt || session.expiresAt <= new Date()) {
        return res.status(401).json({
          success: false,
          error: 'Session has been revoked or expired',
          code: 'SESSION_REVOKED'
        });
      }
    }

    req.user = {
      id: String(user._id),
      email: user.email,
      name: user.name,
      role: user.role,
      emailVerified: Boolean(user.emailVerified),
      sessionId: payload.sid || null,
      mfaVerified: Boolean(payload.mfa)
    };
    return next();
  } catch (error) {
    return next(error);
  }
};

const requireAuth = async (req, res, next) => authenticateRequest(req, res, next, false);

const optionalAuth = (req, res, next) => authenticateRequest(req, res, next, true);

const requireRole = (...allowedRoles) => (req, res, next) => {
  const role = req.user && req.user.role;
  if (!role || allowedRoles.indexOf(role) === -1) {
    return res.status(403).json({
      success: false,
      error: 'Forbidden: requires role ' + allowedRoles.join(' or '),
      code: 'FORBIDDEN_ROLE'
    });
  }
  return next();
};

module.exports = { requireAuth, optionalAuth, requireRole, signToken, getJwtSecret };
