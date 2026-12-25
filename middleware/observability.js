const crypto = require('crypto');

const metrics = {
  totalRequests: 0,
  totalErrors: 0,
  statusBuckets: { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 },
  recentLatenciesMs: [],
  startedAt: new Date().toISOString(),
};

function observabilityMiddleware(req, res, next) {
  const incomingId = req.headers['x-request-id'];
  const requestId = typeof incomingId === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(incomingId)
    ? incomingId
    : crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
    metrics.totalRequests += 1;
    if (res.statusCode >= 500) {
      metrics.totalErrors += 1;
      metrics.statusBuckets['5xx'] += 1;
    } else if (res.statusCode >= 400) {
      metrics.statusBuckets['4xx'] += 1;
    } else if (res.statusCode >= 300) {
      metrics.statusBuckets['3xx'] += 1;
    } else {
      metrics.statusBuckets['2xx'] += 1;
    }
    metrics.recentLatenciesMs.push(Number(durationMs.toFixed(2)));
    if (metrics.recentLatenciesMs.length > 500) {
      metrics.recentLatenciesMs.shift();
    }
  });

  next();
}

function getObservabilityMetrics() {
  const sorted = [...metrics.recentLatenciesMs].sort((a, b) => a - b);
  const p95 = sorted.length > 0 ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
  const avg = sorted.length > 0 ? Number((sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(2)) : 0;
  return {
    startedAt: metrics.startedAt,
    totalRequests: metrics.totalRequests,
    totalErrors: metrics.totalErrors,
    errorRatePct: metrics.totalRequests > 0 ? Number(((metrics.totalErrors / metrics.totalRequests) * 100).toFixed(2)) : 0,
    statusBuckets: metrics.statusBuckets,
    latencyMs: { avg, p95, sampleSize: sorted.length },
    memoryMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
    uptimeSeconds: Math.floor(process.uptime()),
  };
}

module.exports = { observabilityMiddleware, getObservabilityMetrics };
