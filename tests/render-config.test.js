const { test } = require('node:test');
const assert = require('node:assert/strict');
const { getAllowedOrigins } = require('../config/env');

test('CORS falls back only to a valid HTTPS app origin', () => {
  const env = { CORS_ORIGIN: ' ', APP_BASE_URL: 'https://app.example.org:8443/path' };
  assert.deepEqual(getAllowedOrigins(env), ['https://app.example.org:8443']);
  assert.deepEqual(getAllowedOrigins({ ...env, CORS_ORIGIN: 'https://other.example.org' }), ['https://other.example.org']);
  for (const APP_BASE_URL of ['', 'http://example.org', 'https://', 'https://user@example.org']) {
    assert.deepEqual(getAllowedOrigins({ APP_BASE_URL }), []);
  }
});

test('Drive uploads use a private folder, downloads check membership and enforce size', async t => {
  const drive = require('../services/googleDrive');
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  Object.assign(process.env, {
    GOOGLE_CLIENT_ID: 'test', GOOGLE_CLIENT_SECRET: 'test', GOOGLE_REFRESH_TOKEN: 'test',
    GOOGLE_DRIVE_FOLDER_ID: 'folder'
  });
  let parent = 'folder';
  let reads = 0;
  t.mock.method(global, 'fetch', async (url, opts) => {
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'test' });
    assert.equal(opts.headers.Authorization, 'Bearer test');
    if (url.includes('/upload/')) {
      assert.match(opts.body.toString(), /"parents":\["folder"\]/);
      return Response.json({ id: 'doc1' });
    }
    if (url.endsWith('alt=media')) {
      reads++;
      return new Response('sample');
    }
    return Response.json({ parents: [parent], size: 6 });
  });
  const key = await drive.upload(Buffer.from('sample'), 'test.txt', 'text/plain');
  assert.equal(key, 'drive:doc1');
  assert.equal((await drive.download(key, 10)).buffer.toString(), 'sample');
  await assert.rejects(drive.download(key, 5), /size limit/);
  parent = 'other';
  await assert.rejects(drive.download(key, 10), { status: 404 });
  await assert.rejects(drive.download('documents/old', 10), { status: 404 });
  assert.equal(reads, 1);
});

test('unconfigured Drive and disabled mail cannot silently accept requests', async t => {
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  process.env.STORAGE_PROVIDER = 'google_drive';
  process.env.EMAIL_PROVIDER = 'disabled';
  delete process.env.GOOGLE_REFRESH_TOKEN;
  const storage = require('../services/storageService');
  assert.equal((await storage.checkStorageHealth()).configured, false);
  await assert.rejects(storage.uploadFile(Buffer.from('text'), 'test.txt', 'text/plain'), {status:503});
  const server = require('../app').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await require('node:events').once(server, 'listening');
  for (const path of ['register', 'password/reset/request', 'email/verify/request']) {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/auth/' + path, {method:'POST'});
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, 'EMAIL_DISABLED');
  }
});
