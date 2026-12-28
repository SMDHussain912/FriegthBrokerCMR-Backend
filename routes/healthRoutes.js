const express = require('express');
const mongoose = require('mongoose');
const { getObservabilityMetrics } = require('../middleware/observability');
const { checkStorageHealth } = require('../services/storageService');

const router = express.Router();

const DB_STATUS_MAP = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting',
};

router.get('/', (req, res) => {
  const dbState = mongoose.connection.readyState;
  const isHealthy = dbState === 1;

  res.status(isHealthy ? 200 : 503).json({
    success: isHealthy,
    status: isHealthy ? 'healthy' : 'degraded',
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    service: 'FreightBrokerCMR Backend API',
    database: {
      status: DB_STATUS_MAP[dbState] || 'unknown',
      name: mongoose.connection.name || 'none',
    },
    version: '1.0.0',
    environment: process.env.NODE_ENV || 'development',
  });
});

router.get('/ready', async (req, res) => {
  const dbReady = mongoose.connection.readyState === 1;
  let storage = { healthy: true, provider: process.env.STORAGE_PROVIDER || 'local' };
  try {
    if (typeof checkStorageHealth === 'function') {
      storage = await checkStorageHealth();
    }
  } catch (err) {
    storage = { healthy: false, error: err.message };
  }
  // Document storage is optional for non-document workflows.
  const ready = dbReady;
  res.status(ready ? 200 : 503).json({
    success: ready,
    ready,
    checks: {
      database: { ready: dbReady, state: DB_STATUS_MAP[mongoose.connection.readyState] || 'unknown' },
      storage,
      email: { enabled: process.env.EMAIL_PROVIDER !== 'disabled' },
    },
    timestamp: new Date().toISOString(),
  });
});

router.get('/metrics', (req, res) => {
  res.json({
    success: true,
    metrics: getObservabilityMetrics(),
    timestamp: new Date().toISOString(),
  });
});

module.exports = router;
