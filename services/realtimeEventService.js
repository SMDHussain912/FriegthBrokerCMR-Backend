/**
 * Tenant-isolated Real-Time Event Bus using Server-Sent Events (SSE).
 * Each subscriber is strictly bound to its verified req.companyId.
 *
 * NOTE: In-memory subscriber maps only work within a single backend instance.
 * Horizontal scaling across multiple instances requires a shared pub/sub broker (e.g. Redis Pub/Sub).
 */

const jwt = require('jsonwebtoken');
const Membership = require('../models/Membership');
const Session = require('../models/Session');
const { getJwtSecret } = require('../middleware/auth');

const MAX_CONNECTIONS_PER_COMPANY = Number(process.env.SSE_MAX_COMPANY_CONNECTIONS || 50);
const MAX_CONNECTIONS_PER_USER = Number(process.env.SSE_MAX_USER_CONNECTIONS || 5);
const RECHECK_INTERVAL_MS = Number(process.env.SSE_RECHECK_INTERVAL_MS || 60000);

const subscribers = new Map(); // Map<string, Set<entry>>
const userConnectionCounts = new Map(); // Map<string, number>

function extractBearerToken(req) {
  const auth = req?.headers?.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  return null;
}

async function verifySubscriptionStillValid({ userId, companyId, token }) {
  try {
    if (token) {
      const decoded = jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
      if (decoded?.sessionId) {
        const session = await Session.findById(decoded.sessionId).select('revokedAt expiresAt').lean();
        if (!session || session.revokedAt || (session.expiresAt && new Date(session.expiresAt) <= new Date())) {
          return false;
        }
      }
    }
    if (userId && companyId) {
      const membership = await Membership.findOne({
        user: userId,
        company: companyId,
        isActive: true,
      })
        .select('_id')
        .lean();
      if (!membership) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function canSubscribe(companyId, userId) {
  const companyKey = String(companyId);
  const companySet = subscribers.get(companyKey);
  if (companySet && companySet.size >= MAX_CONNECTIONS_PER_COMPANY) {
    return { allowed: false, reason: 'Company SSE connection limit reached.' };
  }
  if (userId) {
    const userKey = String(userId);
    const currentUserCount = userConnectionCounts.get(userKey) || 0;
    if (currentUserCount >= MAX_CONNECTIONS_PER_USER) {
      return { allowed: false, reason: 'User SSE connection limit reached.' };
    }
  }
  return { allowed: true };
}

function subscribe(companyId, res, req) {
  const key = String(companyId);
  const userId = req?.user?.id ? String(req.user.id) : null;
  const token = extractBearerToken(req);

  const check = canSubscribe(key, userId);
  if (!check.allowed) {
    res.status(429).json({
      success: false,
      error: check.reason,
      code: 'TOO_MANY_CONNECTIONS',
    });
    return null;
  }

  if (!subscribers.has(key)) {
    subscribers.set(key, new Set());
  }
  const set = subscribers.get(key);
  const entry = { res, userId, companyId: key, token };
  set.add(entry);

  if (userId) {
    userConnectionCounts.set(userId, (userConnectionCounts.get(userId) || 0) + 1);
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  const initialPayload = JSON.stringify({
    type: 'connected',
    companyId: key,
    timestamp: new Date().toISOString(),
  });
  res.write(`event: connected\ndata: ${initialPayload}\n\n`);

  let cleaned = false;
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeat);
    clearInterval(recheckTimer);
    const current = subscribers.get(key);
    if (current) {
      current.delete(entry);
      if (current.size === 0) {
        subscribers.delete(key);
      }
    }
    if (userId) {
      const nextCount = (userConnectionCounts.get(userId) || 1) - 1;
      if (nextCount <= 0) userConnectionCounts.delete(userId);
      else userConnectionCounts.set(userId, nextCount);
    }
  }

  const heartbeat = setInterval(() => {
    try {
      res.write(`: keepalive ${Date.now()}\n\n`);
    } catch {
      cleanup();
    }
  }, 25000);
  if (typeof heartbeat.unref === 'function') {
    heartbeat.unref();
  }

  const recheckTimer = setInterval(async () => {
    const valid = await verifySubscriptionStillValid(entry);
    if (!valid) {
      try {
        res.write(`event: error\ndata: ${JSON.stringify({ code: 'SESSION_INVALID', message: 'Session or membership is no longer active.' })}\n\n`);
        res.end();
      } catch {
        // Ignore write errors on closed socket
      }
      cleanup();
    }
  }, RECHECK_INTERVAL_MS);
  if (typeof recheckTimer.unref === 'function') {
    recheckTimer.unref();
  }

  if (req && typeof req.on === 'function') {
    req.on('close', cleanup);
    req.on('aborted', cleanup);
  }

  return cleanup;
}

function publishToCompany(companyId, eventType, payload = {}) {
  if (!companyId) return 0;
  const key = String(companyId);
  const set = subscribers.get(key);
  if (!set || set.size === 0) return 0;

  const data = JSON.stringify({
    type: eventType,
    companyId: key,
    timestamp: new Date().toISOString(),
    ...payload,
  });
  const frame = `event: ${eventType}\ndata: ${data}\n\n`;

  let delivered = 0;
  for (const entry of set) {
    try {
      entry.res.write(frame);
      delivered++;
    } catch {
      set.delete(entry);
    }
  }
  return delivered;
}

function getSubscriberCount(companyId) {
  if (!companyId) return 0;
  const set = subscribers.get(String(companyId));
  return set ? set.size : 0;
}

function getUserConnectionCount(userId) {
  if (!userId) return 0;
  return userConnectionCounts.get(String(userId)) || 0;
}

module.exports = {
  subscribe,
  publishToCompany,
  getSubscriberCount,
  getUserConnectionCount,
  verifySubscriptionStillValid,
  MAX_CONNECTIONS_PER_COMPANY,
  MAX_CONNECTIONS_PER_USER,
};
