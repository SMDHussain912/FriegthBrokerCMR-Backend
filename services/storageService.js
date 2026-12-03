const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const gcsStorage = require('./gcsStorage');

const writeFile = promisify(fs.writeFile);
const readFile = promisify(fs.readFile);
const unlink = promisify(fs.unlink);
const stat = promisify(fs.stat);
const mkdir = promisify(fs.mkdir);
const readdir = promisify(fs.readdir);

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB
const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/tiff',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
]);

const isTestEnv =
  String(process.env.NODE_ENV || '').toLowerCase() === 'test' ||
  process.argv.some((a) => a.includes('test'));
const STORAGE_DIR =
  process.env.STORAGE_PATH ||
  (isTestEnv ? path.join(os.tmpdir(), 'freight-crm-test-storage') : path.join(__dirname, '..', 'storage'));

function getStorageProvider() {
  return String(process.env.STORAGE_PROVIDER || 'local').toLowerCase();
}

function isGcsStorage() {
  return getStorageProvider() === 'gcs';
}

function assertProductionStorageSafe() {
  const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
  if (isProd && !isGcsStorage() && process.env.ALLOW_EPHEMERAL_STORAGE !== 'true') {
    throw new StorageError(
      'STORAGE_NOT_CONFIGURED',
      'STORAGE_PROVIDER=gcs is required in production.',
      503
    );
  }
}

class StorageError extends Error {
  constructor(code, message, status = 500) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function ensureStorageDir() {
  if (isGcsStorage()) return Promise.resolve();
  assertProductionStorageSafe();
  return mkdir(STORAGE_DIR, { recursive: true });
}

function safeFilename(originalFilename) {
  const name = path.basename(String(originalFilename || ''));
  return name.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function generateStorageKey(originalFilename) {
  const timestamp = Date.now();
  const random = crypto.randomBytes(16).toString('hex');
  const ext = path.extname(safeFilename(originalFilename)) || '';
  return `documents/${timestamp}/${random}${ext}`;
}

async function validateFile(fileBuffer, originalFilename, mimeType) {
  if (!fileBuffer || fileBuffer.length === 0) {
    throw new StorageError('EMPTY_FILE', 'File is empty.', 400);
  }
  if (fileBuffer.length > MAX_FILE_SIZE) {
    throw new StorageError(
      'FILE_TOO_LARGE',
      `File size exceeds ${MAX_FILE_SIZE / (1024 * 1024)} MB limit.`,
      400
    );
  }
  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    throw new StorageError('INVALID_MIME_TYPE', `MIME type ${mimeType} is not allowed.`, 400);
  }
  const safeName = safeFilename(originalFilename);
  if (!safeName || safeName === '.' || safeName === '..') {
    throw new StorageError('INVALID_FILENAME', 'Invalid filename.', 400);
  }
  await validateMagicBytes(fileBuffer, mimeType);
}

async function validateMagicBytes(buffer, mimeType) {
  if (buffer.length < 4) return;
  const header = buffer.subarray(0, 8);
  const hex = header.toString('hex').toUpperCase();
  const magicBytes = {
    'application/pdf': ['25504446'],
    'image/png': ['89504E470D0A1A0A'],
    'image/jpeg': ['FFD8FF'],
    'image/jpg': ['FFD8FF'],
    'image/tiff': ['49492A00', '4D4D002A'],
    'application/msword': ['D0CF11E0A1B11AE1'],
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['504B0304', '504B0506', '504B0708'],
    'text/plain': [],
  };
  const expectedMagic = magicBytes[mimeType];
  if (!expectedMagic || expectedMagic.length === 0) return;
  const matches = expectedMagic.some((magic) => hex.startsWith(magic));
  if (!matches) {
    throw new StorageError(
      'INVALID_FILE_CONTENT',
      `File content does not match declared MIME type ${mimeType}.`,
      400
    );
  }
}

async function uploadFile(buffer, originalFilename, mimeType, metadata = {}) {
  await validateFile(buffer, originalFilename, mimeType);
  assertProductionStorageSafe();
  await ensureStorageDir();

  const storageKey = generateStorageKey(originalFilename);
  const safeName = safeFilename(originalFilename);
  const provider = getStorageProvider();

  const uploadMetadata = {
    originalFilename: safeName,
    mimeType,
    fileSize: buffer.length,
    uploadedAt: new Date().toISOString(),
    uploadedBy: metadata.uploadedBy || 'unknown',
    companyId: metadata.companyId || 'unknown',
    ...metadata,
  };

  if (isGcsStorage()) {
    try {
      await gcsStorage.uploadToGcs(storageKey, buffer, mimeType, uploadMetadata);
    } catch (err) {
      throw new StorageError('STORAGE_ERROR', `Unable to upload to GCS storage: ${err.message}`, 500);
    }
  } else {
    await uploadToLocal(storageKey, buffer);
  }

  return {
    storageKey,
    originalFilename: safeName,
    mimeType,
    fileSize: buffer.length,
    uploadedAt: new Date(),
    provider,
  };
}

async function uploadToLocal(storageKey, buffer) {
  const fullPath = path.join(STORAGE_DIR, storageKey);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, buffer);
}

function resolveStoragePath(storageKey) {
  if (isGcsStorage()) return storageKey;
  if (typeof storageKey !== 'string' || !storageKey.trim()) {
    throw new StorageError('INVALID_STORAGE_KEY', 'Invalid storage key.', 400);
  }
  const normalizedKey = path.normalize(storageKey).replace(/^[\/]+/, '');
  if (normalizedKey.startsWith('..') || normalizedKey.includes('..' + path.sep)) {
    throw new StorageError('INVALID_STORAGE_KEY', 'Invalid storage key.', 400);
  }
  const base = path.resolve(STORAGE_DIR);
  const fullPath = path.resolve(base, normalizedKey);
  if (fullPath !== base && !fullPath.startsWith(base + path.sep)) {
    throw new StorageError('INVALID_STORAGE_KEY', 'Invalid storage key.', 400);
  }
  return fullPath;
}

async function getFile(storageKey) {
  assertProductionStorageSafe();
  if (isGcsStorage()) {
    try {
      return await gcsStorage.getFileFromGcs(storageKey);
    } catch (err) {
      if (err.code === 404) {
        throw new StorageError('FILE_NOT_FOUND', 'Document not found in storage.', 404);
      }
      throw new StorageError('STORAGE_ERROR', 'Unable to access GCS storage.', 500);
    }
  }

  await ensureStorageDir();
  const fullPath = resolveStoragePath(storageKey);
  try {
    await stat(fullPath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new StorageError('FILE_NOT_FOUND', 'Document not found in storage.', 404);
    }
    throw new StorageError('STORAGE_ERROR', 'Unable to access storage.', 500);
  }
  const buffer = await readFile(fullPath);
  const stats = await stat(fullPath);
  return { buffer, fileSize: stats.size, fullPath };
}

async function deleteFile(storageKey) {
  assertProductionStorageSafe();
  if (isGcsStorage()) {
    try {
      return await gcsStorage.deleteFileFromGcs(storageKey);
    } catch (err) {
      throw new StorageError('STORAGE_ERROR', 'Unable to delete from GCS storage.', 500);
    }
  }

  await ensureStorageDir();
  const fullPath = resolveStoragePath(storageKey);
  try {
    await unlink(fullPath);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw new StorageError('STORAGE_ERROR', 'Unable to delete from storage.', 500);
  }
}

async function generateDownloadUrl(storageKey, expirySeconds = 300, options = {}) {
  assertProductionStorageSafe();
  const { filename, inline = false, contentType } = options;
  if (isGcsStorage()) {
    try {
      return await gcsStorage.generateGcsSignedUrl(storageKey, expirySeconds, {
        filename,
        inline,
        contentType,
      });
    } catch (err) {
      throw new StorageError('STORAGE_ERROR', `Unable to generate signed download URL: ${err.message}`, 500);
    }
  }
  const token = crypto.randomBytes(32).toString('hex');
  return {
    downloadUrl: `/api/storage/download/${encodeURIComponent(storageKey)}?token=${token}`,
    expiresIn: expirySeconds,
    token,
    provider: 'local',
  };
}

async function getFileMetadata(storageKey) {
  assertProductionStorageSafe();
  if (isGcsStorage()) {
    try {
      return await gcsStorage.getGcsFileMetadata(storageKey);
    } catch (err) {
      if (err.code === 404) {
        throw new StorageError('FILE_NOT_FOUND', 'Document not found in storage.', 404);
      }
      throw new StorageError('STORAGE_ERROR', 'Unable to access GCS storage.', 500);
    }
  }

  await ensureStorageDir();
  const fullPath = resolveStoragePath(storageKey);
  try {
    const stats = await stat(fullPath);
    return { storageKey, fileSize: stats.size, lastModified: stats.mtime, provider: 'local' };
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new StorageError('FILE_NOT_FOUND', 'Document not found in storage.', 404);
    }
    throw new StorageError('STORAGE_ERROR', 'Unable to access storage.', 500);
  }
}

async function listFiles(prefix = '', options = {}) {
  assertProductionStorageSafe();
  const { maxKeys = 1000, delimiter, pageToken } = options;
  if (isGcsStorage()) {
    try {
      return await gcsStorage.listGcsFiles(prefix, { maxKeys, delimiter, pageToken });
    } catch (err) {
      throw new StorageError('STORAGE_ERROR', `Unable to list GCS files: ${err.message}`, 500);
    }
  }

  await ensureStorageDir();
  const basePath = path.join(STORAGE_DIR, prefix);
  try {
    const files = await readdir(basePath, { withFileTypes: true });
    return {
      files: files
        .filter((f) => f.isFile())
        .map((f) => {
          const fullPath = path.join(basePath, f.name);
          const stats = fs.statSync(fullPath);
          return { key: path.join(prefix, f.name), size: stats.size, lastModified: stats.mtime, isFile: true };
        }),
      prefixes: files.filter((f) => f.isDirectory()).map((f) => path.join(prefix, f.name) + '/'),
      isTruncated: false,
      provider: 'local',
    };
  } catch (err) {
    if (err.code === 'ENOENT') return { files: [], prefixes: [], isTruncated: false, provider: 'local' };
    throw new StorageError('STORAGE_ERROR', 'Unable to list files.', 500);
  }
}

async function healthCheck() {
  const provider = getStorageProvider();
  const checks = {
    healthy: false,
    local: false,
    gcs: false,
    provider,
    timestamp: new Date().toISOString(),
  };

  if (provider === 'gcs') {
    try {
      const ok = await gcsStorage.checkGcsHealth();
      checks.gcs = ok;
      checks.healthy = ok;
    } catch (err) {
      checks.gcs = false;
      checks.healthy = false;
      checks.gcsError = err.message;
    }
    return checks;
  }

  try {
    await ensureStorageDir();
    const testKey = `.health-check-${Date.now()}`;
    const testPath = path.join(STORAGE_DIR, testKey);
    await writeFile(testPath, 'health-check');
    await unlink(testPath);
    checks.local = true;
    checks.healthy = true;
  } catch (err) {
    checks.local = false;
    checks.healthy = false;
    checks.localError = err.message;
  }
  return checks;
}

async function cleanupExpiredDocuments(retentionDays = 2555) {
  assertProductionStorageSafe();
  if (isGcsStorage()) {
    return await gcsStorage.cleanupExpiredGcs(retentionDays);
  }
  return await cleanupExpiredLocal(retentionDays);
}

async function cleanupExpiredLocal(retentionDays) {
  const cutoffDate = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  let deletedCount = 0;
  async function scanDirectory(dir) {
    try {
      const files = await readdir(dir, { withFileTypes: true });
      for (const file of files) {
        const fullPath = path.join(dir, file.name);
        if (file.isDirectory()) {
          await scanDirectory(fullPath);
          const remaining = await readdir(dir);
          if (remaining.length === 0) await fs.promises.rmdir(dir);
        } else {
          const stats = await stat(fullPath);
          if (stats.mtime < cutoffDate) {
            await unlink(fullPath);
            deletedCount++;
          }
        }
      }
    } catch {}
  }
  await scanDirectory(STORAGE_DIR);
  return { deletedCount, provider: 'local' };
}

function getStorageInfo() {
  const provider = getStorageProvider();
  const gcsCfg = gcsStorage.getGcsConfig();
  return {
    provider,
    storagePath: STORAGE_DIR,
    maxFileSize: MAX_FILE_SIZE,
    allowedMimeTypes: Array.from(ALLOWED_MIME_TYPES),
    productionReady: provider === 'gcs',
    gcsConfigured:
      provider === 'gcs' &&
      Boolean(gcsCfg.projectId && gcsCfg.bucketName && gcsCfg.clientEmail && gcsCfg.privateKey),
    gcsBucket: gcsCfg.bucketName || null,
    note:
      provider === 'local'
        ? 'Local filesystem storage. Configure STORAGE_PROVIDER=gcs for production.'
        : `Using ${provider.toUpperCase()} storage.`,
  };
}

module.exports = {
  StorageError,
  MAX_FILE_SIZE,
  ALLOWED_MIME_TYPES,
  get STORAGE_PROVIDER() {
    return getStorageProvider();
  },
  uploadFile,
  getFile,
  getFileMetadata,
  deleteFile,
  generateDownloadUrl,
  listFiles,
  healthCheck,
  checkStorageHealth: healthCheck,
  cleanupExpiredDocuments,
  getStorageInfo,
  ensureStorageDir,
  isGcsStorage: () => isGcsStorage(),
  safeFilename,
  validateFile,
  validateMagicBytes,
};
