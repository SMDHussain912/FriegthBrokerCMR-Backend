const crypto = require('crypto');
const IntegrationConfig = require('../models/IntegrationConfig');
const { recordAuditEvent } = require('./auditService');
const { validateOutboundUrl, safeFetch, OutboundUrlError } = require('./urlSafety');
const {
  encryptCredentials,
  decryptCredentials,
  buildCredentialMask,
  getIdempotentResult,
  setIdempotentResult,
  executeWithResilience,
} = require('./integrationResilience');

class ExternalAdapterError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

const ADAPTER_CATALOG = {
  fmcsa: { label: 'FMCSA Carrier Authority', category: 'Carrier Compliance', envKeys: ['FMCSA_API_KEY', 'FMCSA_USERNAME'] },
  insurance: { label: 'Insurance Verification', category: 'Insurance', envKeys: ['INSURANCE_API_KEY', 'INSURANCE_PROVIDER_API_KEY'] },
  gps_eld: { label: 'GPS / ELD Tracking', category: 'Tracking', envKeys: ['GPS_ELD_API_KEY', 'GPS_ELD_PROVIDER_API_KEY'] },
  maps: { label: 'Maps & Routing', category: 'Mapping', envKeys: ['MAPS_API_KEY', 'GOOGLE_MAPS_API_KEY'] },
  eta: { label: 'ETA Prediction Provider', category: 'Tracking', envKeys: ['ETA_API_KEY', 'ETA_PROVIDER_API_KEY'] },
  ocr: { label: 'Document OCR', category: 'Documents', envKeys: ['OCR_API_KEY', 'OCR_PROVIDER_API_KEY'] },
  accounting: { label: 'QuickBooks / Accounting', category: 'Accounting', envKeys: ['ACCOUNTING_API_KEY', 'QUICKBOOKS_API_KEY', 'XERO_API_KEY'] },
  load_board: { label: 'Load Board (DAT / Truckstop)', category: 'Load Boards', envKeys: ['LOAD_BOARD_API_KEY', 'DAT_API_KEY', 'TRUCKSTOP_API_KEY'] },
  webhook: { label: 'Outbound Webhooks', category: 'Communication', envKeys: ['WEBHOOK_ENDPOINT', 'WEBHOOK_SECRET'] },
  esign: { label: 'Document E-Signature', category: 'Document Signing', envKeys: ['ESIGN_API_KEY', 'DOCUSIGN_API_KEY'] },
  sso: { label: 'SSO / OIDC / SAML Identity', category: 'SSO/Identity', envKeys: ['SSO_CLIENT_ID', 'OIDC_ISSUER'] },
};

const EXTERNAL_ADAPTER_TYPES = new Set(Object.keys(ADAPTER_CATALOG));
const EXTERNAL_ADAPTER_STATUSES = new Set(['pending', 'sent', 'failed', 'skipped']);

function hasEnvCredentials(adapterType) {
  const meta = ADAPTER_CATALOG[adapterType];
  if (!meta) return false;
  return meta.envKeys.some((k) => Boolean(process.env[k]));
}

function getAdapter(adapterType) {
  if (!EXTERNAL_ADAPTER_TYPES.has(adapterType)) {
    throw new ExternalAdapterError(400, 'INVALID_ADAPTER', `Unsupported adapter: ${adapterType}. Supported: ${Array.from(EXTERNAL_ADAPTER_TYPES).join(', ')}.`);
  }
  return {
    name: adapterType,
    ...ADAPTER_CATALOG[adapterType],
    isConfigured: () => hasEnvCredentials(adapterType),
  };
}

function assertCompany(req, { allowDemo = false } = {}) {
  if (!req.companyId && !(allowDemo && req.isDemoMode)) {
    throw new ExternalAdapterError(403, 'COMPANY_CONTEXT_REQUIRED', 'Active company context is required.');
  }
}

async function getCompanyConfig(companyId, adapterType) {
  if (!companyId) return null;
  return IntegrationConfig.findOne({ company: companyId, adapterType });
}

function evaluateCircuitBreaker(cfg) {
  if (!cfg || !cfg.circuitBreaker) return 'CLOSED';
  const cb = cfg.circuitBreaker;
  if (cb.state === 'OPEN') {
    const openedAt = cb.openedAt ? new Date(cb.openedAt).getTime() : 0;
    const cooldown = cb.cooldownMs || 30000;
    if (Date.now() - openedAt >= cooldown) {
      cb.state = 'HALF_OPEN';
      return 'HALF_OPEN';
    }
    return 'OPEN';
  }
  return cb.state || 'CLOSED';
}

async function recordSuccess(cfg, latencyMs, sourceTimestamp) {
  if (!cfg) return;
  cfg.circuitBreaker.state = 'CLOSED';
  cfg.circuitBreaker.failureCount = 0;
  cfg.health = {
    status: 'healthy',
    lastCheckAt: new Date(),
    lastSuccessAt: new Date(),
    lastSourceTimestamp: sourceTimestamp ? new Date(sourceTimestamp) : new Date(),
    lastLatencyMs: latencyMs,
    lastError: '',
  };
  await cfg.save();
}

async function recordFailure(cfg, err) {
  if (!cfg) return;
  const threshold = cfg.circuitBreaker?.failureThreshold || 3;
  cfg.circuitBreaker.failureCount = (cfg.circuitBreaker.failureCount || 0) + 1;
  cfg.circuitBreaker.lastFailureAt = new Date();
  if (cfg.circuitBreaker.failureCount >= threshold) {
    cfg.circuitBreaker.state = 'OPEN';
    cfg.circuitBreaker.openedAt = new Date();
  }
  cfg.health = {
    ...(cfg.health?.toObject?.() || cfg.health || {}),
    status: cfg.circuitBreaker.state === 'OPEN' ? 'unhealthy' : 'degraded',
    lastCheckAt: new Date(),
    lastError: err?.message || 'Upstream provider failure',
  };
  await cfg.save();
}

async function invokeRealHttpProvider(cfg, adapterType, payload, creds) {
  const baseUrl = String(cfg.baseUrl || '').replace(/\/$/, '');
  const timeoutMs = cfg.timeoutMs || 8000;
  const method = String(payload?.method || 'POST').toUpperCase();
  // Never retry non-idempotent POSTs automatically
  const maxRetries = method === 'GET' ? (cfg.maxRetries ?? 2) : 0;

  const { value, latencyMs, attempts } = await executeWithResilience(
    async ({ signal }) => {
      const headers = {
        'Content-Type': 'application/json',
        'X-Adapter-Type': adapterType,
      };
      if (creds.apiKey) headers.Authorization = `Bearer ${creds.apiKey}`;
      if (creds.webKey) headers['X-Web-Key'] = creds.webKey;

      const rawPath = payload?.path ? String(payload.path).replace(/^\//, '') : '';
      const url = rawPath ? `${baseUrl}/${rawPath}` : baseUrl;

      const baseParsed = new URL(baseUrl);
      const targetParsed = new URL(url);
      if (targetParsed.origin !== baseParsed.origin) {
        throw new ExternalAdapterError(400, 'INVALID_PATH', 'Adapter path cannot change target origin.');
      }

      const res = await safeFetch(url, {
        method,
        headers,
        body: method === 'GET' ? undefined : JSON.stringify(payload || {}),
        signal,
      });

      if (!res.ok) {
        throw new ExternalAdapterError(
          res.status >= 500 ? 503 : res.status,
          'PROVIDER_HTTP_ERROR',
          `Provider returned HTTP ${res.status}`
        );
      }

      let data = {};
      try { data = res.json(); } catch { data = {}; }
      const sourceTimestamp = data?.sourceTimestamp || res.headers.get('date') || new Date().toISOString();
      return { data, sourceTimestamp };
    },
    { timeoutMs, maxRetries }
  );

  return {
    adapter: adapterType,
    provider: cfg.providerName || adapterType,
    status: 'success',
    simulated: false,
    attempts,
    latencyMs,
    sourceTimestamp: value.sourceTimestamp,
    fetchedAt: new Date().toISOString(),
    result: value.data,
  };
}

async function configureAdapter(req, adapterType, body = {}) {
  assertCompany(req);
  getAdapter(adapterType);

  let cfg = await IntegrationConfig.findOne({ company: req.companyId, adapterType });
  if (!cfg) {
    cfg = new IntegrationConfig({ company: req.companyId, adapterType });
  }

  if (body.providerName !== undefined) cfg.providerName = String(body.providerName).trim() || 'default';
  if (body.enabled !== undefined) cfg.enabled = Boolean(body.enabled);
  if (body.baseUrl !== undefined) {
    const trimmedUrl = String(body.baseUrl).trim();
    if (trimmedUrl) {
      try {
        await validateOutboundUrl(trimmedUrl);
      } catch (err) {
        if (err instanceof OutboundUrlError) {
          throw new ExternalAdapterError(err.status, err.code, err.message);
        }
        throw err;
      }
    }
    cfg.baseUrl = trimmedUrl;
  }
  if (body.timeoutMs !== undefined) cfg.timeoutMs = Math.max(500, Math.min(60000, Number(body.timeoutMs) || 8000));
  if (body.maxRetries !== undefined) cfg.maxRetries = Math.max(0, Math.min(5, Number(body.maxRetries) || 2));
  if (body.failureThreshold !== undefined) cfg.circuitBreaker.failureThreshold = Math.max(1, Math.min(20, Number(body.failureThreshold) || 3));
  if (body.cooldownMs !== undefined) cfg.circuitBreaker.cooldownMs = Math.max(1000, Math.min(600000, Number(body.cooldownMs) || 30000));

  if (body.credentials && typeof body.credentials === 'object' && Object.keys(body.credentials).length > 0) {
    cfg.encryptedCredentials = encryptCredentials(body.credentials);
    cfg.credentialMask = buildCredentialMask(body.credentials);
  }
  if (body.resetCircuit === true) {
    cfg.circuitBreaker.state = 'CLOSED';
    cfg.circuitBreaker.failureCount = 0;
  }

  if (cfg.enabled && (cfg.baseUrl || cfg.encryptedCredentials || hasEnvCredentials(adapterType))) {
    if (cfg.health.status === 'unconfigured') cfg.health.status = 'healthy';
  }
  cfg.updatedBy = req.user?.id;
  await cfg.save();

  await recordAuditEvent({
    companyId: req.companyId,
    actorId: req.user?.id,
    actorRole: req.membership?.role,
    action: 'INTEGRATION_CONFIGURED',
    entityType: 'IntegrationConfig',
    entityId: cfg._id,
    summary: `Configured ${adapterType} integration (${cfg.providerName})`,
    metadata: { enabled: cfg.enabled, hasBaseUrl: Boolean(cfg.baseUrl), hasCredentials: Boolean(cfg.encryptedCredentials) },
  });

  return formatConfig(cfg, adapterType);
}

function formatConfig(cfg, adapterType) {
  const meta = ADAPTER_CATALOG[adapterType];
  const envConfigured = hasEnvCredentials(adapterType);
  return {
    adapter: adapterType,
    label: meta.label,
    category: meta.category,
    providerName: cfg?.providerName || 'default',
    enabled: Boolean(cfg?.enabled),
    configured: Boolean(cfg?.enabled && (cfg?.baseUrl || cfg?.encryptedCredentials)) || envConfigured,
    hasBaseUrl: Boolean(cfg?.baseUrl),
    baseUrl: cfg?.baseUrl || '',
    credentialMask: cfg?.credentialMask || (envConfigured ? 'ENV: configured' : ''),
    timeoutMs: cfg?.timeoutMs ?? 8000,
    maxRetries: cfg?.maxRetries ?? 2,
    circuitBreaker: {
      state: evaluateCircuitBreaker(cfg),
      failureCount: cfg?.circuitBreaker?.failureCount ?? 0,
      failureThreshold: cfg?.circuitBreaker?.failureThreshold ?? 3,
      cooldownMs: cfg?.circuitBreaker?.cooldownMs ?? 30000,
    },
    health: {
      status: cfg?.health?.status || (envConfigured ? 'healthy' : 'unconfigured'),
      lastCheckAt: cfg?.health?.lastCheckAt || null,
      lastSuccessAt: cfg?.health?.lastSuccessAt || null,
      lastSourceTimestamp: cfg?.health?.lastSourceTimestamp || null,
      lastLatencyMs: cfg?.health?.lastLatencyMs ?? null,
      lastError: cfg?.health?.lastError || '',
    },
  };
}

async function executeAdapter(req, adapterType, body = {}) {
  assertCompany(req);
  getAdapter(adapterType);

  const idempotencyKey = req.headers?.['idempotency-key'] || body.idempotencyKey;
  const payloadHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(body.payload || {}))
    .digest('hex')
    .slice(0, 16);
  const cacheKey = idempotencyKey ? `${req.companyId}:${adapterType}:${idempotencyKey}:${payloadHash}` : null;
  const cached = getIdempotentResult(cacheKey);
  if (cached) {
    return { ...cached, idempotentReplay: true };
  }

  const cfg = await getCompanyConfig(req.companyId, adapterType);
  const envConfigured = hasEnvCredentials(adapterType);

  if ((!cfg || !cfg.enabled) && !envConfigured) {
    throw new ExternalAdapterError(503, 'NOT_CONFIGURED', `Adapter ${adapterType} is not configured or enabled for this company.`);
  }

  if (cfg) {
    const circuitState = evaluateCircuitBreaker(cfg);
    if (circuitState === 'OPEN') {
      throw new ExternalAdapterError(503, 'CIRCUIT_OPEN', `Circuit breaker is OPEN for ${adapterType}. Provider outage protection active.`, {
        circuitState: 'OPEN',
        fallbackAvailable: true,
      });
    }
  }

  let responseData;
  try {
    if (!cfg || !cfg.baseUrl) {
      throw new ExternalAdapterError(
        503,
        'NOT_CONFIGURED',
        `Adapter ${adapterType} does not have a provider endpoint URL configured.`
      );
    }
    const creds = decryptCredentials(cfg.encryptedCredentials);
    responseData = await invokeRealHttpProvider(cfg, adapterType, body.payload || {}, creds);
    await recordSuccess(cfg, responseData.latencyMs, responseData.sourceTimestamp);
  } catch (err) {
    await recordFailure(cfg, err);
    throw err;
  }

  const finalResponse = {
    success: true,
    adapter: adapterType,
    provider: responseData.provider,
    status: responseData.status,
    sourceTimestamp: responseData.sourceTimestamp,
    data: responseData,
    simulated: responseData.simulated,
  };

  setIdempotentResult(cacheKey, finalResponse);

  await recordAuditEvent({
    companyId: req.companyId,
    actorId: req.user?.id,
    actorRole: req.membership?.role || req.user?.role,
    action: 'EXTERNAL_ADAPTER_EXECUTED',
    entityType: 'ExternalAdapter',
    summary: `External adapter executed: ${adapterType}`,
    metadata: { adapter: adapterType, provider: responseData.provider, status: responseData.status },
  });

  return finalResponse;
}

async function testAdapterHealth(req, adapterType) {
  assertCompany(req);
  getAdapter(adapterType);
  const cfg = await getCompanyConfig(req.companyId, adapterType);
  if (!cfg || (!cfg.baseUrl && !cfg.encryptedCredentials && !hasEnvCredentials(adapterType))) {
    throw new ExternalAdapterError(503, 'NOT_CONFIGURED', `Adapter ${adapterType} is not configured.`);
  }
  if (cfg.baseUrl) {
    const creds = decryptCredentials(cfg.encryptedCredentials);
    try {
      const result = await invokeRealHttpProvider(cfg, adapterType, { method: 'GET' }, creds);
      await recordSuccess(cfg, result.latencyMs, result.sourceTimestamp);
      return { success: true, adapter: adapterType, status: 'healthy', latencyMs: result.latencyMs, sourceTimestamp: result.sourceTimestamp };
    } catch (err) {
      await recordFailure(cfg, err);
      return { success: false, adapter: adapterType, status: cfg.health.status, error: err.message, circuitState: cfg.circuitBreaker.state };
    }
  }
  await recordSuccess(cfg, 1, new Date().toISOString());
  return { success: true, adapter: adapterType, status: 'healthy', latencyMs: 1, sourceTimestamp: new Date().toISOString() };
}

async function listAdapters(req) {
  assertCompany(req, { allowDemo: true });
  const configs = req.companyId
    ? await IntegrationConfig.find({ company: req.companyId }).lean()
    : [];
  const byType = new Map(configs.map((c) => [c.adapterType, c]));

  const adapters = Array.from(EXTERNAL_ADAPTER_TYPES).map((type) =>
    formatConfig(byType.get(type), type)
  );

  return {
    success: true,
    adapters,
    count: adapters.length,
  };
}

module.exports = {
  ExternalAdapterError,
  ADAPTER_CATALOG,
  executeAdapter,
  configureAdapter,
  testAdapterHealth,
  listAdapters,
  getAdapter,
  DELIVERY_CHANNELS: EXTERNAL_ADAPTER_TYPES,
  DELIVERY_STATUSES: EXTERNAL_ADAPTER_STATUSES,
};
