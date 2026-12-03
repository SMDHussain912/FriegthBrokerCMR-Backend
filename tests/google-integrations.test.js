const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);

const app = require('../app');
const emailService = require('../services/emailService');
const storageService = require('../services/storageService');
const gcsStorage = require('../services/gcsStorage');
const { validateEnv } = require('../config/env');
const User = require('../models/User');
const Company = require('../models/Company');
const Membership = require('../models/Membership');
const Carrier = require('../models/Carrier');
const CarrierDocument = require('../models/CarrierDocument');
const { signToken } = require('../middleware/auth');

const TEST_DB_URI = process.env.TEST_MONGODB_URI ||
  `mongodb://127.0.0.1:27017/freight_crm_google_test_${process.pid}`;

const PDF_MAGIC = Buffer.from('%PDF-1.4\n%test pdf content\n', 'utf8');

describe('Google Services Integration (Gmail API & Google Cloud Storage)', () => {
  let savedEnv;
  let server;
  let baseUrl;
  let userA;
  let userB;
  let companyA;
  let companyB;
  let tokenA;
  let tokenB;
  let carrierA;
  let docA;

  before(async () => {
    await mongoose.connect(TEST_DB_URI);
    await mongoose.connection.dropDatabase();
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });

    userA = await User.create({
      name: 'GCS Owner A',
      email: `gcs_a_${process.pid}@test.local`,
      passwordHash: await User.hashPassword('StrongPass!1234'),
      role: 'broker_owner',
      emailVerified: true,
      status: 'active',
    });
    userB = await User.create({
      name: 'GCS Owner B',
      email: `gcs_b_${process.pid}@test.local`,
      passwordHash: await User.hashPassword('StrongPass!1234'),
      role: 'broker_owner',
      emailVerified: true,
      status: 'active',
    });

    companyA = await Company.create({
      name: 'GCS Brokerage A',
      slug: `gcs-a-${process.pid}`,
      type: 'brokerage',
      status: 'active',
      owner: userA._id,
    });
    companyB = await Company.create({
      name: 'GCS Brokerage B',
      slug: `gcs-b-${process.pid}`,
      type: 'brokerage',
      status: 'active',
      owner: userB._id,
    });

    await Membership.create({ user: userA._id, company: companyA._id, role: 'broker_owner', isActive: true });
    await Membership.create({ user: userB._id, company: companyB._id, role: 'broker_owner', isActive: true });

    tokenA = signToken(userA);
    tokenB = signToken(userB);

    carrierA = await Carrier.create({
      company: companyA._id,
      legalName: 'GCS Carrier A',
      dotNumber: `991${process.pid}`.slice(0, 8),
      mcNumber: `MC991${process.pid}`.slice(0, 8),
      authorityGrantDate: new Date(),
    });

    docA = await CarrierDocument.create({
      company: companyA._id,
      carrier: carrierA._id,
      uploadedBy: userA._id,
      documentType: 'W9',
      originalFilename: 'coi.pdf',
      storageKey: `documents/${Date.now()}/coi.pdf`,
      mimeType: 'application/pdf',
      fileSize: PDF_MAGIC.length,
    });
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(() => {
    savedEnv = { ...process.env };
    emailService._setGmailClientFactory(null);
    emailService.clearOutbox();
    gcsStorage._setGcsClientFactory(null);
  });

  afterEach(() => {
    process.env = savedEnv;
    emailService._setGmailClientFactory(null);
    gcsStorage._setGcsClientFactory(null);
  });

  // ===== GMAIL API TESTS =====

  it('Gmail: throws when OAuth credentials are missing', async () => {
    process.env.EMAIL_PROVIDER = 'gmail';
    delete process.env.GMAIL_CLIENT_ID;
    delete process.env.GMAIL_CLIENT_SECRET;
    delete process.env.GMAIL_REFRESH_TOKEN;
    delete process.env.GMAIL_USER;

    await assert.rejects(
      () => emailService.sendEmail({ to: 'user@example.com', subject: 'Test', text: 'Hello' }),
      /Gmail OAuth credentials missing/
    );
  });

  it('Gmail: initializes OAuth client lazily and sends UTF-8 MIME message via mocked Gmail API', async () => {
    process.env.EMAIL_PROVIDER = 'gmail';
    process.env.EMAIL_FROM = 'noreply@freight.example';
    process.env.GMAIL_CLIENT_ID = 'mock-client-id';
    process.env.GMAIL_CLIENT_SECRET = 'mock-client-secret';
    process.env.GMAIL_REFRESH_TOKEN = 'mock-refresh-token-secret';
    process.env.GMAIL_USER = 'noreply@freight.example';

    let factoryCalls = 0;
    const sentPayloads = [];
    emailService._setGmailClientFactory((cfg) => {
      factoryCalls++;
      assert.equal(cfg.clientId, 'mock-client-id');
      return {
        users: {
          messages: {
            send: async (params) => {
              sentPayloads.push(params);
              return { data: { id: 'gmail-msg-101' } };
            },
          },
        },
      };
    });

    const res = await emailService.sendEmail({
      to: 'driver@example.com',
      subject: 'Load #42 — Dispatch Confirmed ✓',
      text: 'Plain text body',
      html: '<p>HTML body ✓</p>',
    });

    assert.equal(res.delivered, true);
    assert.equal(res.provider, 'gmail');
    assert.equal(res.id, 'gmail-msg-101');
    assert.equal(factoryCalls, 1);
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].userId, 'me');

    const decodedRaw = Buffer.from(
      sentPayloads[0].requestBody.raw.replace(/-/g, '+').replace(/_/g, '/'),
      'base64'
    ).toString('utf8');
    assert.ok(decodedRaw.includes('From: noreply@freight.example'));
    assert.ok(decodedRaw.includes('To: driver@example.com'));
    assert.ok(decodedRaw.includes('=?UTF-8?B?'));
    assert.ok(decodedRaw.includes('multipart/alternative'));
  });

  it('Gmail: handles Gmail API delivery errors without leaking refresh tokens', async () => {
    process.env.EMAIL_PROVIDER = 'gmail';
    process.env.GMAIL_CLIENT_ID = 'mock-client-id';
    process.env.GMAIL_CLIENT_SECRET = 'mock-client-secret';
    process.env.GMAIL_REFRESH_TOKEN = 'super-secret-refresh-token';
    process.env.GMAIL_USER = 'noreply@freight.example';

    emailService._setGmailClientFactory(() => ({
      users: {
        messages: {
          send: async () => {
            const err = new Error('invalid_grant');
            err.code = 401;
            throw err;
          },
        },
      },
    }));

    await assert.rejects(
      () => emailService.sendEmail({ to: 'a@b.com', subject: 'Test', text: 'Body' }),
      (err) => {
        assert.match(err.message, /Gmail delivery failed \(401\)/);
        assert.ok(!err.message.includes('super-secret-refresh-token'));
        return true;
      }
    );
  });

  it('Gmail: delivers password reset and verification emails via Gmail provider', async () => {
    process.env.EMAIL_PROVIDER = 'gmail';
    process.env.GMAIL_CLIENT_ID = 'cid';
    process.env.GMAIL_CLIENT_SECRET = 'csec';
    process.env.GMAIL_REFRESH_TOKEN = 'rtok';
    process.env.GMAIL_USER = 'noreply@freight.example';

    let count = 0;
    emailService._setGmailClientFactory(() => ({
      users: {
        messages: {
          send: async () => ({ data: { id: `msg-${++count}` } }),
        },
      },
    }));

    const resetRes = await emailService.sendPasswordResetEmail({
      to: 'u@example.com',
      name: 'Alice',
      resetToken: 'reset-tok-1',
    });
    assert.equal(resetRes.provider, 'gmail');

    const verifyRes = await emailService.sendVerificationEmail({
      to: 'u@example.com',
      name: 'Alice',
      verificationToken: 'verify-tok-1',
    });
    assert.equal(verifyRes.provider, 'gmail');
    assert.equal(count, 2);
  });

  it('Email: preserves development outbox compatibility when EMAIL_PROVIDER is unset', async () => {
    delete process.env.EMAIL_PROVIDER;
    process.env.NODE_ENV = 'test';

    const res = await emailService.sendEmail({
      to: 'dev@example.com',
      subject: 'Outbox Test',
      text: 'Hello',
    });
    assert.equal(res.provider, 'outbox');
    assert.equal(emailService.getOutbox().length, 1);
  });

  // ===== GOOGLE CLOUD STORAGE TESTS =====

  it('GCS: throws when GCS credentials are missing', async () => {
    process.env.STORAGE_PROVIDER = 'gcs';
    delete process.env.GCS_PROJECT_ID;
    delete process.env.GCS_BUCKET;
    delete process.env.GCS_CLIENT_EMAIL;
    delete process.env.GCS_PRIVATE_KEY;

    await assert.rejects(
      () => storageService.uploadFile(PDF_MAGIC, 'test.pdf', 'application/pdf', { companyId: 'c1' }),
      /GCS credentials missing/
    );
  });

  it('GCS: upload, download, metadata, signed URL, list, delete, and healthCheck via mocked GCS', async () => {
    process.env.STORAGE_PROVIDER = 'gcs';
    process.env.GCS_PROJECT_ID = 'freight-proj';
    process.env.GCS_BUCKET = 'freight-private-bucket';
    process.env.GCS_CLIENT_EMAIL = 'svc@freight-proj.iam.gserviceaccount.com';
    process.env.GCS_PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\\nMOCK\\n-----END PRIVATE KEY-----';

    const store = new Map();
    gcsStorage._setGcsClientFactory((cfg) => {
      assert.ok(cfg.privateKey.includes('\nMOCK\n'));
      return {
        bucket: (name) => {
          assert.equal(name, 'freight-private-bucket');
          return {
            exists: async () => [true],
            getFiles: async ({ prefix = '' } = {}) => {
              const items = [];
              for (const [k, v] of store.entries()) {
                if (!prefix || k.startsWith(prefix)) {
                  items.push({
                    name: k,
                    metadata: { size: String(v.buffer.length), updated: new Date().toISOString(), etag: 'e1' },
                  });
                }
              }
              return [items, null, { prefixes: [] }];
            },
            file: (key) => ({
              name: key,
              save: async (buf, opts) => {
                store.set(key, { buffer: buf, opts });
              },
              exists: async () => [store.has(key)],
              getMetadata: async () => {
                const entry = store.get(key);
                if (!entry) {
                  const err = new Error('Not found');
                  err.code = 404;
                  throw err;
                }
                return [{
                  size: String(entry.buffer.length),
                  contentType: entry.opts.contentType,
                  updated: new Date().toISOString(),
                  metadata: entry.opts.metadata.metadata,
                  etag: 'etag-1',
                }];
              },
              download: async () => [store.get(key).buffer],
              delete: async () => {
                if (!store.has(key)) {
                  const err = new Error('Not found');
                  err.code = 404;
                  throw err;
                }
                store.delete(key);
              },
              getSignedUrl: async (opts) => {
                assert.equal(opts.version, 'v4');
                assert.equal(opts.action, 'read');
                return [`https://storage.googleapis.com/freight-private-bucket/${key}?X-Goog-Signature=mock`];
              },
            }),
          };
        },
      };
    });

    const uploaded = await storageService.uploadFile(PDF_MAGIC, 'my doc?.pdf', 'application/pdf', {
      companyId: String(companyA._id),
      uploadedBy: String(userA._id),
    });
    assert.equal(uploaded.provider, 'gcs');
    assert.ok(uploaded.storageKey.startsWith('documents/'));
    assert.equal(uploaded.originalFilename, 'my_doc_.pdf');

    const downloaded = await storageService.getFile(uploaded.storageKey);
    assert.equal(downloaded.buffer.toString('utf8'), PDF_MAGIC.toString('utf8'));
    assert.equal(downloaded.metadata.companyId, String(companyA._id));

    const meta = await storageService.getFileMetadata(uploaded.storageKey);
    assert.equal(meta.provider, 'gcs');
    assert.equal(meta.fileSize, PDF_MAGIC.length);

    const signed = await storageService.generateDownloadUrl(uploaded.storageKey, 120, { filename: 'coi.pdf' });
    assert.equal(signed.provider, 'gcs');
    assert.ok(signed.downloadUrl.includes('X-Goog-Signature=mock'));

    const listed = await storageService.listFiles('documents/');
    assert.equal(listed.provider, 'gcs');
    assert.equal(listed.files.length, 1);

    const health = await storageService.healthCheck();
    assert.equal(health.provider, 'gcs');
    assert.equal(health.gcs, true);
    assert.equal(health.healthy, true);

    const deleted = await storageService.deleteFile(uploaded.storageKey);
    assert.equal(deleted, true);

    const deletedAgain = await storageService.deleteFile(uploaded.storageKey);
    assert.equal(deletedAgain, false);
  });

  it('GCS: rejects invalid MIME type, invalid magic bytes, and >10MB files', async () => {
    process.env.STORAGE_PROVIDER = 'gcs';

    await assert.rejects(
      () => storageService.uploadFile(PDF_MAGIC, 'bad.exe', 'application/x-msdownload'),
      (err) => err.code === 'INVALID_MIME_TYPE'
    );

    await assert.rejects(
      () => storageService.uploadFile(Buffer.from('NOT_A_PDF_HEADER'), 'fake.pdf', 'application/pdf'),
      (err) => err.code === 'INVALID_FILE_CONTENT'
    );

    const oversized = Buffer.alloc(10 * 1024 * 1024 + 1, 0x25);
    await assert.rejects(
      () => storageService.uploadFile(oversized, 'huge.pdf', 'application/pdf'),
      (err) => err.code === 'FILE_TOO_LARGE'
    );
  });

  it('GCS: cross-company document access protection returns 404', async () => {
    const res = await fetch(`${baseUrl}/api/carriers/${carrierA._id}/documents/${docA._id}/download`, {
      headers: {
        Authorization: `Bearer ${tokenB}`,
        'X-Company-Id': String(companyB._id),
      },
    });
    assert.equal(res.status, 404);
  });

  it('Env validation: requires Gmail and GCS in production and rejects local/outbox/console', () => {
    process.env.NODE_ENV = 'production';
    process.env.MONGODB_URI = 'mongodb+srv://u:p@cluster.mongodb.net/db';
    process.env.JWT_SECRET = 'a_real_random_jwt_secret_value_over_32_characters_long';
    process.env.INTEGRATION_ENCRYPTION_KEY = 'a_real_random_enc_key_value_over_32_characters_long';
    process.env.CORS_ORIGIN = 'https://app.example.com';
    process.env.APP_BASE_URL = 'https://app.example.com';
    process.env.EMAIL_PROVIDER = 'gmail';
    process.env.GMAIL_CLIENT_ID = 'cid';
    process.env.GMAIL_CLIENT_SECRET = 'csec';
    process.env.GMAIL_REFRESH_TOKEN = 'rtok';
    process.env.GMAIL_USER = 'freight@gmail.com';
    process.env.STORAGE_PROVIDER = 'gcs';
    process.env.GCS_PROJECT_ID = 'proj';
    process.env.GCS_BUCKET = 'bucket';
    process.env.GCS_CLIENT_EMAIL = 'svc@proj.iam.gserviceaccount.com';
    process.env.GCS_PRIVATE_KEY = 'key';

    assert.equal(validateEnv().valid, true);

    process.env.STORAGE_PROVIDER = 'local';
    assert.throws(() => validateEnv(), /STORAGE_PROVIDER=gcs is required/);

    process.env.STORAGE_PROVIDER = 'gcs';
    process.env.EMAIL_PROVIDER = 'console';
    assert.throws(() => validateEnv(), /EMAIL_PROVIDER must be configured/);
  });

  it('Health endpoint: /api/health/ready reports GCS storage provider health', async () => {
    process.env.STORAGE_PROVIDER = 'gcs';
    process.env.GCS_PROJECT_ID = 'freight-proj';
    process.env.GCS_BUCKET = 'freight-private-bucket';
    process.env.GCS_CLIENT_EMAIL = 'svc@freight-proj.iam.gserviceaccount.com';
    process.env.GCS_PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\nMOCK\n-----END PRIVATE KEY-----';

    gcsStorage._setGcsClientFactory(() => ({
      bucket: () => ({ exists: async () => [true] }),
    }));

    const res = await fetch(`${baseUrl}/api/health/ready`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ready, true);
    assert.equal(body.checks.storage.provider, 'gcs');
    assert.equal(body.checks.storage.gcs, true);
  });
});
