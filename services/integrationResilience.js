const crypto = require('crypto');

const idempotencyStore = new Map();
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

function getEncryptionKey() {
  const secret = process.env.INTEGRATION_ENCRYPTION_KEY || process.env.JWT_SECRET || 'dev-integration-key-change-in-prod';
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function encryptCredentials(obj) {
  if (!obj || typeof obj !== 'object' || Object.keys(obj).length === 0) return '';
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = JSON.stringify(obj);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptCredentials(payload) {
  if (!payload || typeof payload !== 'string') return {};
  const parts = payload.split(':');
  if (parts.length !== 3) return {};
  try {
    const key = getEncryptionKey();
    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const data = Buffer.from(parts[2], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    return JSON.parse(decrypted);
  } catch {
    return {};
  }
}

function maskSecret(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s.length <= 4) return '••••';
  return `${s.slice(0, 2)}••••${s.slice(-4)}`;
}

function buildCredentialMask(creds = {}) {
  const firstKey = Object.keys(creds).find((k) => creds[k]);
  if (!firstKey) return '';
  return `${firstKey}: ${maskSecret(creds[firstKey])}`;
}

function getIdempotentResult(cacheKey) {
  if (!cacheKey) return null;
  const entry = idempotencyStore.get(cacheKey);
  if (!entry) return null;
  if (Date.now() - entry.storedAt > IDEMPOTENCY_TTL_MS) {
    idempotencyStore.delete(cacheKey);
    return null;
  }
  return entry.result;
}

function setIdempotentResult(cacheKey, result) {
  if (!cacheKey) return;
  idempotencyStore.set(cacheKey, { result, storedAt: Date.now() });
  if (idempotencyStore.size > 1000) {
    const oldestKey = idempotencyStore.keys().next().value;
    if (oldestKey) idempotencyStore.delete(oldestKey);
  }
}

async function executeWithResilience(fn, { timeoutMs = 8000, maxRetries = 2 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const started = Date.now();
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const value = await fn({ signal: controller.signal, attempt });
        clearTimeout(timer);
        return { value, latencyMs: Date.now() - started, attempts: attempt + 1 };
      } catch (err) {
        clearTimeout(timer);
        throw err;
      }
    } catch (err) {
      lastError = err;
      const retryable = err?.name === 'AbortError' || err?.status >= 500 || !err?.status;
      if (!retryable || attempt >= maxRetries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, Math.min(1000, 50 * Math.pow(2, attempt))));
    }
  }
  throw lastError;
}

module.exports = {
  encryptCredentials,
  decryptCredentials,
  maskSecret,
  buildCredentialMask,
  getIdempotentResult,
  setIdempotentResult,
  executeWithResilience,
};
