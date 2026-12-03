const crypto = require('crypto');

let ephemeralIntegrationKey = null;
let ephemeralMfaKey = null;

function isProduction() {
  return String(process.env.NODE_ENV || '').toLowerCase() === 'production';
}

function isPlaceholderSecret(val) {
  const s = String(val || '').trim().toLowerCase();
  if (!s) return true;
  return (
    s.includes('change_me') ||
    s.includes('change-in-prod') ||
    s.includes('replace_with') ||
    s.includes('example') ||
    s.includes('your_') ||
    s.includes('development_jwt_secret') ||
    s === 'secret'
  );
}

function deriveAesKey(rawSecret) {
  return crypto.createHash('sha256').update(String(rawSecret)).digest();
}

function getIntegrationEncryptionKey() {
  const raw = process.env.INTEGRATION_ENCRYPTION_KEY;
  if (isProduction()) {
    if (!raw || raw.trim().length < 32 || isPlaceholderSecret(raw)) {
      throw new Error('FATAL: INTEGRATION_ENCRYPTION_KEY must be a non-placeholder secret of at least 32 characters in production');
    }
    return deriveAesKey(raw);
  }
  if (raw && raw.trim()) {
    return deriveAesKey(raw);
  }
  if (!ephemeralIntegrationKey) {
    ephemeralIntegrationKey = crypto.randomBytes(32);
  }
  return ephemeralIntegrationKey;
}

function getMfaEncryptionKey() {
  const raw = process.env.MFA_ENCRYPTION_KEY || process.env.INTEGRATION_ENCRYPTION_KEY;
  if (isProduction()) {
    if (!raw || raw.trim().length < 32 || isPlaceholderSecret(raw)) {
      throw new Error('FATAL: MFA_ENCRYPTION_KEY or INTEGRATION_ENCRYPTION_KEY must be set in production');
    }
    return deriveAesKey(raw);
  }
  if (raw && raw.trim()) {
    return deriveAesKey(raw);
  }
  if (!ephemeralMfaKey) {
    ephemeralMfaKey = crypto.randomBytes(32);
  }
  return ephemeralMfaKey;
}

function encryptSecretText(plaintext, key) {
  if (!plaintext) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptSecretText(stored, key) {
  if (!stored || typeof stored !== 'string') return '';
  if (!stored.startsWith('enc:v1:')) {
    // Legacy unencrypted value support during migration
    return stored;
  }
  const parts = stored.slice('enc:v1:'.length).split(':');
  if (parts.length !== 3) return '';
  try {
    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const data = Buffer.from(parts[2], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

module.exports = {
  isPlaceholderSecret,
  getIntegrationEncryptionKey,
  getMfaEncryptionKey,
  encryptSecretText,
  decryptSecretText,
};
