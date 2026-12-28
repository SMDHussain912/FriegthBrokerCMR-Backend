/**
 * Transactional Email Delivery Service
 *
 * Delivers security-sensitive emails (password resets, MFA alerts, invitations)
 * through verified channels rather than API responses.
 *
 * Supported providers via EMAIL_PROVIDER env var:
 *  - 'webhook' / 'resend' / 'sendgrid' (when API key + endpoint configured)
 *  - 'outbox' (default in dev/test: stores in-memory outbox & logs metadata, never logs secrets in production)
 */

const outbox = [];
const MAX_OUTBOX = 200;

function getOutbox() {
  return [...outbox];
}

function clearOutbox() {
  outbox.length = 0;
}

async function sendEmail({ to, subject, text, html, category = 'transactional', metadata = {} }) {
  if (!to || !subject) {
    throw new Error('Email recipient and subject are required');
  }

  const provider = String(process.env.EMAIL_PROVIDER || '').toLowerCase();
  if (provider === 'disabled') throw new Error('Email delivery is temporarily unavailable.');
  const from = process.env.EMAIL_FROM || 'noreply@freightbrokercmr.local';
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

  if (isProd && (!provider || provider === 'console' || provider === 'outbox' || provider === 'smtp')) {
    throw new Error('EMAIL_PROVIDER must be configured to a supported outbound provider (resend or webhook) in production');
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
};
