/**
 * Google Cloud Storage (GCS) Provider
 *
 * Lazy-initializes @google-cloud/storage using dedicated service-account
 * credentials. All objects remain private and are accessed via short-lived
 * V4 signed URLs or authenticated backend downloads.
 */

let cachedClient = null;
let cachedKey = null;
let customFactory = null;

function getGcsConfig() {
  const rawKey = process.env.GCS_PRIVATE_KEY || '';
  return {
    projectId: process.env.GCS_PROJECT_ID || '',
    bucketName: process.env.GCS_BUCKET || '',
    clientEmail: process.env.GCS_CLIENT_EMAIL || '',
    privateKey: rawKey.includes('\\n') ? rawKey.replace(/\\n/g, '\n') : rawKey,
  };
}

function resetGcsClient() {
  cachedClient = null;
  cachedKey = null;
}

function _setGcsClientFactory(factory) {
  customFactory = typeof factory === 'function' ? factory : null;
  resetGcsClient();
}

function getGcsBucket() {
  const cfg = getGcsConfig();
  if (!cfg.projectId || !cfg.bucketName || !cfg.clientEmail || !cfg.privateKey) {
    throw new Error(
      'GCS credentials missing: GCS_PROJECT_ID, GCS_BUCKET, GCS_CLIENT_EMAIL, and GCS_PRIVATE_KEY are required.'
    );
  }

  const key = `${cfg.projectId}:${cfg.bucketName}:${cfg.clientEmail}`;
  if (cachedClient && cachedKey === key) {
    return cachedClient.bucket(cfg.bucketName);
  }

  if (customFactory) {
    cachedClient = customFactory(cfg);
    cachedKey = key;
    return cachedClient.bucket(cfg.bucketName);
  }

  const { Storage } = require('@google-cloud/storage');
  cachedClient = new Storage({
    projectId: cfg.projectId,
    credentials: {
      client_email: cfg.clientEmail,
      private_key: cfg.privateKey,
    },
  });
  cachedKey = key;
  return cachedClient.bucket(cfg.bucketName);
}

async function uploadToGcs(storageKey, buffer, mimeType, metadata = {}) {
  const bucket = getGcsBucket();
  const file = bucket.file(storageKey);

  // Stringify metadata values as required by GCS custom metadata
  const gcsMetadata = {};
  for (const [k, v] of Object.entries(metadata || {})) {
    if (v !== undefined && v !== null) {
      gcsMetadata[k] = String(v);
    }
  }

  await file.save(buffer, {
    resumable: false,
    contentType: mimeType,
    metadata: {
      contentType: mimeType,
      cacheControl: 'private, no-store',
      metadata: gcsMetadata,
    },
  });
}

async function getFileFromGcs(storageKey) {
  const bucket = getGcsBucket();
  const file = bucket.file(storageKey);

  const [exists] = await file.exists();
  if (!exists) {
    const err = new Error('Document not found in storage.');
    err.code = 404;
    throw err;
  }

  const [meta] = await file.getMetadata();
  const [buffer] = await file.download();

  return {
    buffer,
    fileSize: Number(meta.size || buffer.length),
    mimeType: meta.contentType,
    metadata: meta.metadata || {},
    fullPath: storageKey,
  };
}

async function deleteFileFromGcs(storageKey) {
  const bucket = getGcsBucket();
  const file = bucket.file(storageKey);
  try {
    await file.delete({ ignoreNotFound: false });
    return true;
  } catch (err) {
    if (err?.code === 404) return false;
    throw err;
  }
}

async function generateGcsSignedUrl(storageKey, expirySeconds = 300, options = {}) {
  const bucket = getGcsBucket();
  const file = bucket.file(storageKey);
  const { filename, inline = false, contentType } = options;
  const safeName = String(filename || 'document').replace(/["\r\n]/g, '_');

  const [signedUrl] = await file.getSignedUrl({
    version: 'v4',
    action: 'read',
    expires: Date.now() + expirySeconds * 1000,
    responseDisposition: inline
      ? `inline; filename="${safeName}"`
      : `attachment; filename="${safeName}"`,
    ...(contentType ? { responseType: contentType } : {}),
  });

  return {
    downloadUrl: signedUrl,
    expiresIn: expirySeconds,
    provider: 'gcs',
  };
}

async function getGcsFileMetadata(storageKey) {
  const bucket = getGcsBucket();
  const file = bucket.file(storageKey);
  try {
    const [meta] = await file.getMetadata();
    return {
      storageKey,
      fileSize: Number(meta.size || 0),
      mimeType: meta.contentType,
      lastModified: meta.updated ? new Date(meta.updated) : undefined,
      metadata: meta.metadata || {},
      etag: meta.etag,
      provider: 'gcs',
    };
  } catch (err) {
    if (err?.code === 404) {
      const notFound = new Error('Document not found in storage.');
      notFound.code = 404;
      throw notFound;
    }
    throw err;
  }
}

async function listGcsFiles(prefix = '', options = {}) {
  const bucket = getGcsBucket();
  const { maxKeys = 1000, delimiter, pageToken } = options;

  const query = {
    prefix: prefix || undefined,
    maxResults: maxKeys,
    autoPaginate: false,
    ...(delimiter ? { delimiter } : {}),
    ...(pageToken ? { pageToken } : {}),
  };

  const [files, nextQuery, apiResponse] = await bucket.getFiles(query);
  const mappedFiles = (files || []).map((f) => ({
    key: f.name,
    size: Number(f.metadata?.size || 0),
    lastModified: f.metadata?.updated ? new Date(f.metadata.updated) : undefined,
    etag: f.metadata?.etag,
  }));

  const nextToken = nextQuery?.pageToken || apiResponse?.nextPageToken || null;
  return {
    files: mappedFiles,
    prefixes: apiResponse?.prefixes || [],
    isTruncated: Boolean(nextToken),
    nextContinuationToken: nextToken,
    provider: 'gcs',
  };
}

async function checkGcsHealth() {
  const bucket = getGcsBucket();
  const [exists] = await bucket.exists();
  return Boolean(exists);
}

async function cleanupExpiredGcs(retentionDays = 2555) {
  const bucket = getGcsBucket();
  const cutoffDate = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  let deletedCount = 0;
  let pageToken;

  do {
    const [files, nextQuery] = await bucket.getFiles({
      maxResults: 1000,
      autoPaginate: false,
      ...(pageToken ? { pageToken } : {}),
    });
    for (const file of files || []) {
      const updated = file.metadata?.updated ? new Date(file.metadata.updated) : null;
      if (updated && updated < cutoffDate) {
        try {
          await file.delete({ ignoreNotFound: true });
          deletedCount++;
        } catch {
          // Continue cleanup for remaining expired objects
        }
      }
    }
    pageToken = nextQuery?.pageToken || null;
  } while (pageToken);

  return { deletedCount, provider: 'gcs' };
}

module.exports = {
  getGcsConfig,
  getGcsBucket,
  resetGcsClient,
  _setGcsClientFactory,
  uploadToGcs,
  getFileFromGcs,
  deleteFileFromGcs,
  generateGcsSignedUrl,
  getGcsFileMetadata,
  listGcsFiles,
  checkGcsHealth,
  cleanupExpiredGcs,
};
