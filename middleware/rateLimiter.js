/**
 * Rate limiter middleware with pluggable production store adapter.
 *
 * Supports:
 * - Redis-compatible shared store when REDIS_URL is configured (multi-instance safe)
 * - In-memory store with `.unref()` cleanup timer for local/single-instance use
 */

const net = require('net');
const tls = require('tls');

class MemoryRateLimitStore {
  constructor(windowMs = 60 * 1000) {
    this.windowMs = windowMs;
    this.windows = new Map();
    const timer = setInterval(() => this.cleanup(), Math.max(1000, windowMs));
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.timer = timer;
  }

  cleanup() {
    const now = Date.now();
    for (const [key, entry] of this.windows.entries()) {
      if (now >= entry.expiresAt) {
        this.windows.delete(key);
      }
    }
  }

  async increment(key, windowMs = this.windowMs) {
    const now = Date.now();
    let entry = this.windows.get(key);
    if (!entry || now >= entry.expiresAt) {
      entry = { count: 0, expiresAt: now + windowMs };
      this.windows.set(key, entry);
    }
    entry.count += 1;
    return { count: entry.count, expiresAt: entry.expiresAt };
  }

  async reset() {
    this.windows.clear();
  }

  close() {
    clearInterval(this.timer);
  }
}

class RedisRateLimitStore {
  constructor(redisUrl, prefix = 'rl:') {
    this.redisUrl = redisUrl;
    this.prefix = prefix;
    this.fallback = new MemoryRateLimitStore();
  }

  _encodeCommand(args) {
    let out = `*${args.length}\r\n`;
    for (const arg of args) {
      const str = String(arg);
      out += `$${Buffer.byteLength(str)}\r\n${str}\r\n`;
    }
    return out;
  }

  _exec(commands) {
    return new Promise((resolve, reject) => {
      const parsed = new URL(this.redisUrl);
      const isTls = parsed.protocol === 'rediss:';
      const port = parsed.port ? parseInt(parsed.port, 10) : 6379;
      const host = parsed.hostname || '127.0.0.1';
      const password = parsed.password ? decodeURIComponent(parsed.password) : null;

      const socket = isTls
        ? tls.connect({ host, port, rejectUnauthorized: process.env.REDIS_TLS_REJECT_UNAUTHORIZED !== 'false' })
        : net.createConnection({ host, port });

      socket.setTimeout(1500);

      const allCmds = [];
      if (password) allCmds.push(['AUTH', password]);
      allCmds.push(...commands);

      let buffer = '';
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('Redis timeout'));
      }, 1500);
      if (typeof timer.unref === 'function') timer.unref();

      socket.on('connect', () => {
        socket.write(allCmds.map((c) => this._encodeCommand(c)).join(''));
      });

      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split('\r\n').filter(Boolean);
        if (lines.length >= allCmds.length) {
          clearTimeout(timer);
          socket.end();
          resolve(lines.slice(password ? 1 : 0));
        }
      });

      socket.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  async increment(key, windowMs) {
    const fullKey = `${this.prefix}${key}`;
    try {
      const responses = await this._exec([
        ['INCR', fullKey],
        ['PTTL', fullKey],
      ]);
      const count = parseInt(String(responses[0] || ':1').replace(/^:/, ''), 10) || 1;
      let ttl = parseInt(String(responses[1] || ':-1').replace(/^:/, ''), 10);
      if (ttl < 0) {
        await this._exec([['PEXPIRE', fullKey, String(windowMs)]]);
        ttl = windowMs;
      }
      return { count, expiresAt: Date.now() + ttl };
    } catch {
      // Safe fallback to in-memory limiter when Redis is temporarily unreachable
      return this.fallback.increment(key, windowMs);
    }
  }
}

function createRateLimitStore(options = {}) {
  if (options.store) return options.store;
  const redisUrl = options.redisUrl || process.env.REDIS_URL;
  if (redisUrl) {
    return new RedisRateLimitStore(redisUrl, options.prefix || 'fbcmr:rl:');
  }
  return new MemoryRateLimitStore(options.windowMs || 60 * 1000);
}

const rateLimiter = (options = {}) => {
  const windowMs = options.windowMs || 60 * 1000;
  const max = options.max || 100;
  const store = createRateLimitStore({ ...options, windowMs });
  const keyGenerator = options.keyGenerator || ((req) => {
    const ip = req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || 'unknown';
    return `${ip}:${req.baseUrl || ''}${req.path || req.originalUrl}`;
  });

  return async (req, res, next) => {
    try {
      const key = keyGenerator(req);
      const { count, expiresAt } = await store.increment(key, windowMs);
      const now = Date.now();
      const remaining = Math.max(0, max - count);

      res.setHeader('RateLimit-Limit', String(max));
      res.setHeader('RateLimit-Remaining', String(remaining));
      res.setHeader('RateLimit-Reset', String(Math.ceil(expiresAt / 1000)));

      if (count > max) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil((expiresAt - now) / 1000))));
        return res.status(429).json({
          success: false,
          error: 'Too many requests, please try again later.',
          code: 'RATE_LIMITED',
        });
      }
      return next();
    } catch (error) {
      return next(error);
    }
  };
};

module.exports = {
  rateLimiter,
  MemoryRateLimitStore,
  RedisRateLimitStore,
  createRateLimitStore,
};
