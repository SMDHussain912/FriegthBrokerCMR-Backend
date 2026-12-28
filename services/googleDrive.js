// Server-side OAuth. No file sharing permissions are created by this adapter.
const { randomUUID } = require('node:crypto');
const api = 'https://www.googleapis.com/drive/v3/files/';
const validId = /^[A-Za-z0-9_-]+$/;
function configured() {
  const env = process.env;
  return ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'].every(k => !!env[k]?.trim())
    && validId.test(env.GOOGLE_DRIVE_FOLDER_ID || '');
}

async function connection() {
  if (!configured()) throw new Error('Drive configuration incomplete');
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', signal: AbortSignal.timeout(8000), redirect: 'error',
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: process.env.GOOGLE_REFRESH_TOKEN,
    }),
  });
  if (!response.ok) throw new Error('Drive authorization failed');
  const { access_token } = await response.json();
  if (!access_token) throw new Error('Drive authorization failed');
  return async (url, options = {}) => {
    const result = await fetch(url, {
      ...options, redirect: 'error', signal: AbortSignal.timeout(18000),
      headers: { ...options.headers, Authorization: 'Bearer ' + access_token },
    });
    if (!result.ok) throw Object.assign(new Error('Drive operation failed'), { status: result.status });
    return result;
  };
}

async function upload(buffer, name, mimeType) {
  const send = await connection();
  const boundary = randomUUID();
  const metadata = { name, parents: [process.env.GOOGLE_DRIVE_FOLDER_ID] };
  const cr = '\r\n';
  const body = Buffer.concat([
    Buffer.from(['--' + boundary, 'Content-Type: application/json; charset=UTF-8', '',
      JSON.stringify(metadata), '--' + boundary, 'Content-Type: ' + mimeType, '', ''].join(cr)),
    buffer, Buffer.from(cr + '--' + boundary + '--' + cr),
  ]);
  const res = await send('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id', {
    method: 'POST', body, headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
  });
  const { id } = await res.json();
  if (!id || !validId.test(id)) throw new Error('Invalid file ID');
  return 'drive:' + id;
}

async function download(key, limit) {
  const id = /^drive:([A-Za-z0-9_-]+)$/.exec(key)?.[1];
  if (!id) throw Object.assign(new Error('Unknown file reference'), { status: 404 });
  const send = await connection();
  const url = api + id + '?supportsAllDrives=true';
  const meta = await (await send(url + '&fields=parents,trashed,size')).json();
  if (meta.trashed || !meta.parents?.includes(process.env.GOOGLE_DRIVE_FOLDER_ID))
    throw Object.assign(new Error('File outside configured folder'), { status: 404 });
  if (Number(meta.size) > limit) throw new Error('File exceeds size limit');
  const response = await send(url + '&alt=media');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error('File exceeds size limit');
    chunks.push(chunk);
  }
  return { buffer: Buffer.concat(chunks), fileSize: size };
}

module.exports = { configured, upload, download };
