const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');

const writeFile = promisify(fs.writeFile);
const readFile = promisify(fs.readFile);
const stat = promisify(fs.stat);
const mkdir = promisify(fs.mkdir);
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB
const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/tiff',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain'
]);

const isTestEnv = String(process.env.NODE_ENV || '').toLowerCase() === 'test' || process.argv.some((a) => a.includes('test'));
const STORAGE_DIR = process.env.STORAGE_PATH || (isTestEnv ? path.join(os.tmpdir(), 'freight-crm-test-storage') : path.join(__dirname, '..', 'storage'));

const drive = require('./googleDrive');
const STORAGE_PROVIDER = process.env.STORAGE_PROVIDER || (process.env.NODE_ENV === 'production' ? 'google_drive' : 'local');

async function driveOperation(operation) {
  try {
    return await operation();
  } catch (error) {
    if (error.status === 404) throw new StorageError('FILE_NOT_FOUND', 'Document unavailable.', 404);
    throw new StorageError('DRIVE_UNAVAILABLE', 'Google Drive storage is unavailable. Contact your administrator.', 503);
  }
}

class StorageError extends Error {
  constructor(code, message, status = 500) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    this.status = status;
  }
}

function ensureStorageDir() {
  if (STORAGE_PROVIDER !== 'local' || process.env.NODE_ENV === 'production') {
    throw new StorageError('STORAGE_DISABLED', 'Local storage is unavailable.', 503);
  }
  return mkdir(STORAGE_DIR, { recursive: true });
}

function safeFilename(originalFilename) {
  const name = path.basename(originalFilename);
  return name.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function generateStorageKey(originalFilename, mimeType) {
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
    throw new StorageError('FILE_TOO_LARGE', `File size exceeds ${MAX_FILE_SIZE / (1024 * 1024)} MB limit.`, 400);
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
    'text/plain': []
  };
  const expectedMagic = magicBytes[mimeType];
  if (!expectedMagic || expectedMagic.length === 0) return;
  const matches = expectedMagic.some(magic => hex.startsWith(magic));
  if (!matches) {
    throw new StorageError('INVALID_FILE_CONTENT', `File content does not match declared MIME type ${mimeType}.`, 400);
  }
}

async function uploadFile(buffer, originalFilename, mimeType) {
  await validateFile(buffer, originalFilename, mimeType);
  const safeName = safeFilename(originalFilename);
  let storageKey;
  if (STORAGE_PROVIDER === 'google_drive') {
    storageKey = await driveOperation(() => drive.upload(buffer, safeName, mimeType));
  } else {
    await ensureStorageDir();
    storageKey = generateStorageKey(originalFilename, mimeType);
    await uploadToLocal(storageKey, buffer);
  }
  return {
    storageKey,
    originalFilename: safeName,
    mimeType,
    fileSize: buffer.length,
    uploadedAt: new Date(),
    provider: STORAGE_PROVIDER
  };
}


async function uploadToLocal(storageKey, buffer) {
  const fullPath = path.join(STORAGE_DIR, storageKey);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, buffer);
}

function resolveStoragePath(storageKey) {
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
  if (STORAGE_PROVIDER === 'google_drive') {
    return driveOperation(() => drive.download(storageKey, MAX_FILE_SIZE));
  }
  await ensureStorageDir();
  const fullPath = resolveStoragePath(storageKey);
  try {
    await stat(fullPath);
  } catch (err) {
    if (err.code === 'ENOENT') throw new StorageError('FILE_NOT_FOUND', 'Document not found in storage.', 404);
    throw new StorageError('STORAGE_ERROR', 'Unable to access storage.', 500);
  }
  const buffer = await readFile(fullPath);
  const stats = await stat(fullPath);
  return { buffer, fileSize: stats.size, fullPath };
}


async function checkStorageHealth() {
  const configured = STORAGE_PROVIDER === 'google_drive' ? drive.configured() : STORAGE_PROVIDER === 'local' && process.env.NODE_ENV !== 'production';
  return { provider: STORAGE_PROVIDER, configured, healthy: configured };
}

module.exports = { StorageError, MAX_FILE_SIZE, ALLOWED_MIME_TYPES, STORAGE_PROVIDER,
  uploadFile, getFile, checkStorageHealth, validateMagicBytes };
