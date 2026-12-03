/**
 * Transactional Email Delivery Service
 *
 * Delivers security-sensitive emails (password resets, email verification,
 * MFA alerts, invitations, system notifications) through verified channels.
 *
 * Supported providers via EMAIL_PROVIDER env var:
 *  - 'gmail' (Gmail API v1 via OAuth 2.0 refresh token)
 *  - 'resend' / 'webhook'
 *  - 'outbox' (default in dev/test only: stores in-memory outbox)
 */

const outbox = [];
const MAX_OUTBOX = 200;

let cachedGmailClient = null;
let cachedGmailKey = null;
let customGmailFactory = null;

function getOutbox() {
  return [...outbox];
}

function clearOutbox() {
  outbox.length = 0;
}

function resetGmailClient() {
  cachedGmailClient = null;
  cachedGmailKey = null;
}

function _setGmailClientFactory(factory) {
  customGmailFactory = typeof factory === 'function' ? factory : null;
  resetGmailClient();
}

function sanitizeHeaderValue(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

function encodeUtf8Subject(subject) {
  const clean = sanitizeHeaderValue(subject);
  if (/^[\x20-\x7E]*$/.test(clean)) {
    return clean;
  }
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function encodeBase64Body(content) {
  const b64 = Buffer.from(String(content || ''), 'utf8').toString('base64');
  return b64.replace(/(.{76})/g, '$1\r\n').trimEnd();
}

function buildMimeMessage({ from, to, subject, text, html }) {
  const safeFrom = sanitizeHeaderValue(from);
  const safeTo = sanitizeHeaderValue(to);
  const encodedSubject = encodeUtf8Subject(subject);

  const headers = [
    `From: ${safeFrom}`,
    `To: ${safeTo}`,
    `Subject: ${encodedSubject}`,
    'MIME-Version: 1.0',
  ];

  if (text && html) {
    const boundary = `=_Part_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    return [
      ...headers,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      encodeBase64Body(text),
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      encodeBase64Body(html),
      '',
      `--${boundary}--`,
    ].join('\r\n');
  }

  if (html) {
    headers.push('Content-Type: text/html; charset="UTF-8"');
    headers.push('Content-Transfer-Encoding: base64');
    return [...headers, '', encodeBase64Body(html)].join('\r\n');
  }

  headers.push('Content-Type: text/plain; charset="UTF-8"');
  headers.push('Content-Transfer-Encoding: base64');
  return [...headers, '', encodeBase64Body(text || '')].join('\r\n');
}

function encodeBase64Url(str) {
  return Buffer.from(str, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function getGmailConfig() {
  return {
    clientId: process.env.GMAIL_CLIENT_ID || '',
    clientSecret: process.env.GMAIL_CLIENT_SECRET || '',
    redirectUri: process.env.GMAIL_REDIRECT_URI || 'https://developers.google.com/oauthplayground',
    refreshToken: process.env.GMAIL_REFRESH_TOKEN || '',
    user: process.env.GMAIL_USER || process.env.EMAIL_FROM || '',
  };
}

function getGmailClient() {
  const cfg = getGmailConfig();
  if (!cfg.clientId || !cfg.clientSecret || !cfg.refreshToken || !cfg.user) {
    throw new Error(
      'Gmail OAuth credentials missing: GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, and GMAIL_USER are required.'
    );
  }

  const configKey = `${cfg.clientId}:${cfg.user}`;
  if (cachedGmailClient && cachedGmailKey === configKey) {
    return cachedGmailClient;
  }

  if (customGmailFactory) {
    cachedGmailClient = customGmailFactory(cfg);
    cachedGmailKey = configKey;
    return cachedGmailClient;
  }

  const { google } = require('googleapis');
  const oauth2Client = new google.auth.OAuth2(cfg.clientId, cfg.clientSecret, cfg.redirectUri);
  oauth2Client.setCredentials({ refresh_token: cfg.refreshToken });

  cachedGmailClient = google.gmail({ version: 'v1', auth: oauth2Client });
  cachedGmailKey = configKey;
  return cachedGmailClient;
}

async function sendViaGmail({ from, to, subject, text, html }) {
  const gmail = getGmailClient();
  const cfg = getGmailConfig();
  const senderAddress = sanitizeHeaderValue(from || cfg.user);

  const rawMime = buildMimeMessage({
    from: senderAddress,
    to,
    subject,
    text,
    html,
  });

  try {
    const res = await gmail.users.messages.send({
      userId: 'me',
      requestBody: {
        raw: encodeBase64Url(rawMime),
      },
    });
    return {
      delivered: true,
      provider: 'gmail',
      id: res?.data?.id || `gmail_${Date.now()}`,
    };
  } catch (err) {
    const status = err?.code || err?.response?.status || 'UNKNOWN';
    const message = err?.response?.data?.error?.message || err?.message || 'Gmail API delivery failed';
    throw new Error(`Gmail delivery failed (${status}): ${message}`);
  }
}

async function sendEmail({ to, subject, text, html, category = 'transactional', metadata = {} }) {
  if (!to || !subject) {
    throw new Error('Email recipient and subject are required');
  }

  const provider = String(process.env.EMAIL_PROVIDER || '').toLowerCase();
  const from = process.env.EMAIL_FROM || process.env.GMAIL_USER || 'noreply@freightbrokercmr.local';
  const entry = {
    id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
    to: String(to).trim().toLowerCase(),
    from,
    subject,
    text,
    html,
    category,
    metadata,
    provider: provider || 'outbox',
    sentAt: new Date().toISOString(),
  };

  const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';

  if (provider === 'gmail') {
    return sendViaGmail({
      from,
      to: entry.to,
      subject,
      text,
      html,
    });
  }

  if (provider === 'resend') {
    if (!process.env.RESEND_API_KEY) {
      throw new Error('RESEND_API_KEY is required when EMAIL_PROVIDER=resend');
    }
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from, to: [entry.to], subject, text, html }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Email delivery failed (${res.status}): ${errText}`);
    }
    return { delivered: true, provider: 'resend', id: entry.id };
  }

  if (provider === 'webhook') {
    if (!process.env.EMAIL_WEBHOOK_URL) {
      throw new Error('EMAIL_WEBHOOK_URL is required when EMAIL_PROVIDER=webhook');
    }
    const res = await fetch(process.env.EMAIL_WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.EMAIL_WEBHOOK_SECRET ? { 'X-Webhook-Secret': process.env.EMAIL_WEBHOOK_SECRET } : {}),
      },
      body: JSON.stringify(entry),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      throw new Error(`Email webhook failed (${res.status})`);
    }
    return { delivered: true, provider: 'webhook', id: entry.id };
  }

  if (isProd && (!provider || provider === 'console' || provider === 'outbox' || provider === 'local' || provider === 'smtp')) {
    throw new Error('EMAIL_PROVIDER must be configured to a supported outbound provider (gmail, resend, or webhook) in production');
  }

  outbox.push(entry);
  if (outbox.length > MAX_OUTBOX) {
    outbox.shift();
  }

  return { delivered: true, provider: 'outbox', id: entry.id };
}

async function sendPasswordResetEmail({ to, name, resetToken, expiresMinutes = 60 }) {
  const baseUrl = (process.env.APP_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
  const resetUrl = `${baseUrl}/reset-password?token=${encodeURIComponent(resetToken)}`;

  return sendEmail({
    to,
    subject: 'Reset your FreightBrokerCMR password',
    category: 'password_reset',
    text: `Hello ${name || 'User'},\n\nUse this single-use reset link within ${expiresMinutes} minutes:\n${resetUrl}\n\nReset token: ${resetToken}\n\nIf you did not request this, please ignore this email.`,
    html: `<p>Hello ${name || 'User'},</p><p>Use the link below within ${expiresMinutes} minutes to reset your password:</p><p><a href="${resetUrl}">Reset Password</a></p>`,
    metadata: {
      // Only captured in local test outbox; never returned in HTTP responses
      token: process.env.NODE_ENV === 'production' ? undefined : resetToken,
    },
  });
}

async function sendVerificationEmail({ to, name, verificationToken, expiresMinutes = 60 }) {
  const baseUrl = (process.env.APP_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
  const verifyUrl = `${baseUrl}/verify-email?token=${encodeURIComponent(verificationToken)}`;

  return sendEmail({
    to,
    subject: 'Verify your FreightBrokerCMR email',
    category: 'email_verification',
    text: `Hello ${name || 'User'},\n\nVerify your email within ${expiresMinutes} minutes:\n${verifyUrl}\n\nVerification token: ${verificationToken}`,
    html: `<p>Hello ${name || 'User'},</p><p>Verify your email within ${expiresMinutes} minutes:</p><p><a href="${verifyUrl}">Verify Email</a></p>`,
    metadata: {
      token: process.env.NODE_ENV === 'production' ? undefined : verificationToken,
    },
  });
}

module.exports = {
  sendEmail,
  sendPasswordResetEmail,
  sendVerificationEmail,
  getOutbox,
  clearOutbox,
  buildMimeMessage,
  resetGmailClient,
  _setGmailClientFactory,
};
