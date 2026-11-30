const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { EJSON } = require('bson');

/**
 * Automated Database Backup & Restore Verification Service (Phase 5)
 *
 * Uses EJSON serialization for lossless BSON round-trip (ObjectId, Date, Decimal128)
 * with SHA-256 manifest verification per collection file.
 */

const DEFAULT_BACKUP_ROOT = process.env.BACKUP_DIR || path.join(__dirname, '..', 'storage', 'backups');

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

async function createBackup({ backupDir = DEFAULT_BACKUP_ROOT, db, label = 'scheduled', collections = null } = {}) {
  const database = db || mongoose.connection.db;
  if (!database) {
    throw new Error('MongoDB connection is not initialized');
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeLabel = String(label || 'backup').replace(/[^a-zA-Z0-9_-]/g, '_');
  const backupName = `${timestamp}_${safeLabel}`;
  const targetDir = path.join(backupDir, backupName);
  fs.mkdirSync(targetDir, { recursive: true });

  const allCollections = (await database.listCollections().toArray())
    .map((c) => c.name)
    .filter((name) => !name.startsWith('system.'));

  const targetCollections = Array.isArray(collections) && collections.length > 0
    ? allCollections.filter((name) => collections.includes(name))
    : allCollections;

  const manifestCollections = [];
  let totalDocuments = 0;

  for (const name of targetCollections) {
    const docs = await database.collection(name).find({}).toArray();
    const serialized = EJSON.stringify(docs, null, 2);
    const filename = `${name}.ejson`;
    const filePath = path.join(targetDir, filename);
    fs.writeFileSync(filePath, serialized, 'utf8');
    const checksum = sha256(serialized);
    manifestCollections.push({
      name,
      filename,
      count: docs.length,
      bytes: Buffer.byteLength(serialized, 'utf8'),
      sha256: checksum,
    });
    totalDocuments += docs.length;
  }

  const manifest = {
    version: '1.0.0',
    createdAt: new Date().toISOString(),
    databaseName: database.databaseName,
    backupName,
    label: safeLabel,
    totalCollections: manifestCollections.length,
    totalDocuments,
    collections: manifestCollections,
  };

  fs.writeFileSync(path.join(targetDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  return { backupPath: targetDir, manifest };
}

function verifyBackup({ backupPath }) {
  const manifestPath = path.join(backupPath, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error('Backup manifest.json not found');
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const failures = [];

  for (const entry of manifest.collections || []) {
    const filePath = path.join(backupPath, entry.filename);
    if (!fs.existsSync(filePath)) {
      failures.push({ collection: entry.name, reason: 'MISSING_FILE' });
      continue;
    }
    const content = fs.readFileSync(filePath, 'utf8');
    const actualHash = sha256(content);
    if (actualHash !== entry.sha256) {
      failures.push({ collection: entry.name, reason: 'CHECKSUM_MISMATCH', expected: entry.sha256, actual: actualHash });
      continue;
    }
    const parsed = EJSON.parse(content);
    if (!Array.isArray(parsed) || parsed.length !== entry.count) {
      failures.push({ collection: entry.name, reason: 'COUNT_MISMATCH', expected: entry.count, actual: parsed?.length });
    }
  }

  return {
    valid: failures.length === 0,
    failures,
    manifest,
  };
}

async function restoreBackup({ backupPath, db, dropExisting = false, verifyChecksum = true } = {}) {
  const database = db || mongoose.connection.db;
  if (!database) {
    throw new Error('MongoDB connection is not initialized');
  }

  const verification = verifyBackup({ backupPath });
  if (verifyChecksum && !verification.valid) {
    const err = new Error(`Backup verification failed: ${JSON.stringify(verification.failures)}`);
    err.failures = verification.failures;
    throw err;
  }

  const { manifest } = verification;
  const restored = [];

  for (const entry of manifest.collections || []) {
    const filePath = path.join(backupPath, entry.filename);
    const docs = EJSON.parse(fs.readFileSync(filePath, 'utf8'));
    const collection = database.collection(entry.name);

    if (dropExisting) {
      await collection.deleteMany({});
    }

    if (docs.length > 0) {
      if (dropExisting) {
        await collection.insertMany(docs, { ordered: true });
      } else {
        for (const doc of docs) {
          await collection.replaceOne({ _id: doc._id }, doc, { upsert: true });
        }
      }
    }

    const restoredCount = await collection.countDocuments({});
    restored.push({ collection: entry.name, backedUpCount: entry.count, restoredCount });
  }

  return {
    success: true,
    backupName: manifest.backupName,
    restoredCollections: restored.length,
    restored,
  };
}

function pruneOldBackups({ backupDir = DEFAULT_BACKUP_ROOT, retentionCount = 7 } = {}) {
  if (!fs.existsSync(backupDir)) return { removed: [] };
  const dirs = fs.readdirSync(backupDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(backupDir, d.name, 'manifest.json')))
    .map((d) => ({
      name: d.name,
      fullPath: path.join(backupDir, d.name),
      mtime: fs.statSync(path.join(backupDir, d.name)).mtimeMs,
    }))
    .sort((a, b) => b.mtime - a.mtime);

  const toRemove = dirs.slice(Math.max(1, retentionCount));
  for (const dir of toRemove) {
    fs.rmSync(dir.fullPath, { recursive: true, force: true });
  }
  return { removed: toRemove.map((d) => d.name), kept: dirs.slice(0, Math.max(1, retentionCount)).map((d) => d.name) };
}

module.exports = {
  createBackup,
  verifyBackup,
  restoreBackup,
  pruneOldBackups,
  DEFAULT_BACKUP_ROOT,
};
