/**
 * Tenant-isolated Real-Time Event Bus using Server-Sent Events (SSE).
 * Each subscriber is strictly bound to its verified req.companyId.
 */

const subscribers = new Map(); // Map<string, Set<express.Response>>

function subscribe(companyId, res, req) {
  const key = String(companyId);
  if (!subscribers.has(key)) {
    subscribers.set(key, new Set());
  }
  const set = subscribers.get(key);
  set.add(res);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  const initialPayload = JSON.stringify({
    type: 'connected',
    companyId: key,
    timestamp: new Date().toISOString(),
  });
  res.write(`event: connected\ndata: ${initialPayload}\n\n`);

  const heartbeat = setInterval(() => {
    try {
      res.write(`: keepalive ${Date.now()}\n\n`);
    } catch {
      cleanup();
    }
  }, 25000);
  if (typeof heartbeat.unref === 'function') {
    heartbeat.unref();
  }

  function cleanup() {
    clearInterval(heartbeat);
    const current = subscribers.get(key);
    if (current) {
      current.delete(res);
      if (current.size === 0) {
        subscribers.delete(key);
      }
    }
  }

  if (req && typeof req.on === 'function') {
    req.on('close', cleanup);
    req.on('aborted', cleanup);
  }

  return cleanup;
}

function publishToCompany(companyId, eventType, payload = {}) {
  if (!companyId) return 0;
  const key = String(companyId);
  const set = subscribers.get(key);
  if (!set || set.size === 0) return 0;

  const data = JSON.stringify({
    type: eventType,
    companyId: key,
    timestamp: new Date().toISOString(),
    ...payload,
  });
  const frame = `event: ${eventType}\ndata: ${data}\n\n`;

  let delivered = 0;
  for (const res of set) {
    try {
      res.write(frame);
      delivered++;
    } catch {
      set.delete(res);
    }
  }
  return delivered;
}

function getSubscriberCount(companyId) {
  if (!companyId) return 0;
  const set = subscribers.get(String(companyId));
  return set ? set.size : 0;
}

module.exports = {
  subscribe,
  publishToCompany,
  getSubscriberCount,
};
