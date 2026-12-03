const dns = require('dns').promises;
const net = require('net');

const ALLOWED_METHODS = new Set(['GET', 'POST']);
const DEFAULT_MAX_BYTES = 1024 * 1024; // 1 MB

class OutboundUrlError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function isProduction() {
  return String(process.env.NODE_ENV || '').toLowerCase() === 'production';
}

function isLocalTestOverrideAllowed() {
  return !isProduction() && process.env.ALLOW_INSECURE_LOCAL_ADAPTER_IN_TEST === 'true';
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function isBlockedIpv4(ip) {
  const num = ipv4ToInt(ip);
  if (num === null) return true;
  const inRange = (start, maskBits) => {
    const startNum = ipv4ToInt(start);
    const mask = maskBits === 0 ? 0 : (~((1 << (32 - maskBits)) - 1)) >>> 0;
    return (num & mask) === (startNum & mask);
  };
  return (
    inRange('0.0.0.0', 8) ||       // "this" network
    inRange('10.0.0.0', 8) ||      // RFC1918 private
    inRange('100.64.0.0', 10) ||   // CGNAT
    inRange('127.0.0.0', 8) ||     // loopback
    inRange('169.254.0.0', 16) ||  // link-local & cloud metadata (169.254.169.254)
    inRange('172.16.0.0', 12) ||   // RFC1918 private
    inRange('192.0.0.0', 24) ||    // IETF protocol assignments
    inRange('192.0.2.0', 24) ||    // TEST-NET-1
    inRange('192.168.0.0', 16) ||  // RFC1918 private
    inRange('198.18.0.0', 15) ||   // benchmarking
    inRange('198.51.100.0', 24) || // TEST-NET-2
    inRange('203.0.113.0', 24) ||  // TEST-NET-3
    inRange('224.0.0.0', 4) ||     // multicast
    inRange('240.0.0.0', 4)        // reserved / broadcast
  );
}

function isBlockedIp(ip) {
  if (!ip || typeof ip !== 'string') return true;
  const cleaned = ip.split('%')[0].trim().toLowerCase();
  const ver = net.isIP(cleaned);
  if (ver === 4) {
    return isBlockedIpv4(cleaned);
  }
  if (ver === 6) {
    if (cleaned === '::' || cleaned === '::1') return true;
    if (cleaned.startsWith('::ffff:')) {
      const mapped = cleaned.slice('::ffff:'.length);
      if (net.isIP(mapped) === 4) return isBlockedIpv4(mapped);
    }
    // Unique local (fc00::/7) and link-local (fe80::/10) and multicast (ff00::/8)
    if (cleaned.startsWith('fc') || cleaned.startsWith('fd')) return true;
    if (cleaned.startsWith('fe8') || cleaned.startsWith('fe9') || cleaned.startsWith('fea') || cleaned.startsWith('feb')) return true;
    if (cleaned.startsWith('ff')) return true;
    return false;
  }
  return true;
}

async function validateOutboundUrl(rawUrl, { lookupFn = dns.lookup } = {}) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new OutboundUrlError(400, 'INVALID_URL', 'Outbound URL is required.');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new OutboundUrlError(400, 'INVALID_URL', 'Invalid outbound URL.');
  }

  const allowLocalTest = isLocalTestOverrideAllowed();
  if (parsed.protocol !== 'https:' && !(allowLocalTest && parsed.protocol === 'http:')) {
    throw new OutboundUrlError(400, 'INSECURE_URL', 'Outbound integration URLs must use https.');
  }
  if (parsed.username || parsed.password) {
    throw new OutboundUrlError(400, 'INVALID_URL', 'Outbound URLs must not contain embedded credentials.');
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname) {
    throw new OutboundUrlError(400, 'INVALID_URL', 'Outbound URL hostname is missing.');
  }

  if (!allowLocalTest) {
    if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
      throw new OutboundUrlError(400, 'SSRF_BLOCKED', 'Blocked internal or loopback hostname.');
    }

    if (net.isIP(hostname)) {
      if (isBlockedIp(hostname)) {
        throw new OutboundUrlError(400, 'SSRF_BLOCKED', 'Blocked private, loopback, or metadata IP address.');
      }
    } else {
      let records;
      try {
        records = await lookupFn(hostname, { all: true });
      } catch {
        throw new OutboundUrlError(400, 'DNS_RESOLUTION_FAILED', 'Could not resolve outbound hostname.');
      }
      if (!Array.isArray(records) || records.length === 0) {
        throw new OutboundUrlError(400, 'DNS_RESOLUTION_FAILED', 'Outbound hostname resolved to no addresses.');
      }
      for (const rec of records) {
        if (isBlockedIp(rec.address)) {
          throw new OutboundUrlError(400, 'SSRF_BLOCKED', 'Outbound hostname resolved to a blocked IP address.');
        }
      }
    }
  }

  return parsed;
}

async function readResponseWithLimit(res, maxBytes = DEFAULT_MAX_BYTES) {
  const contentLength = Number(res.headers.get('content-length') || 0);
  if (contentLength > maxBytes) {
    throw new OutboundUrlError(502, 'RESPONSE_TOO_LARGE', 'Upstream response exceeded maximum allowed size.');
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new OutboundUrlError(502, 'RESPONSE_TOO_LARGE', 'Upstream response exceeded maximum allowed size.');
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* ignore */ }
      throw new OutboundUrlError(502, 'RESPONSE_TOO_LARGE', 'Upstream response exceeded maximum allowed size.');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function safeFetch(rawUrl, options = {}, { maxBytes = DEFAULT_MAX_BYTES, lookupFn } = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    throw new OutboundUrlError(400, 'METHOD_NOT_ALLOWED', `Outbound HTTP method ${method} is not allowed. Only GET and POST are permitted.`);
  }

  await validateOutboundUrl(rawUrl, { lookupFn });

  const res = await fetch(rawUrl, {
    ...options,
    method,
    redirect: 'manual',
  });

  if (res.status >= 300 && res.status < 400) {
    throw new OutboundUrlError(502, 'REDIRECT_BLOCKED', 'Upstream HTTP redirects are blocked for security.');
  }

  const bodyText = await readResponseWithLimit(res, maxBytes);
  return {
    ok: res.ok,
    status: res.status,
    headers: res.headers,
    bodyText,
    json() {
      return bodyText ? JSON.parse(bodyText) : {};
    },
  };
}

module.exports = {
  OutboundUrlError,
  isBlockedIp,
  validateOutboundUrl,
  safeFetch,
  ALLOWED_METHODS,
  DEFAULT_MAX_BYTES,
};
