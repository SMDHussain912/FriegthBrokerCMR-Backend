const mongoose = require('mongoose');

const integrationConfigSchema = new mongoose.Schema(
  {
    company: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Company',
      required: true,
      index: true,
    },
    adapterType: {
      type: String,
      required: true,
      enum: ['fmcsa', 'insurance', 'gps_eld', 'maps', 'eta', 'ocr', 'accounting', 'load_board', 'webhook', 'esign', 'sso'],
    },
    providerName: {
      type: String,
      trim: true,
      default: 'default',
    },
    enabled: {
      type: Boolean,
      default: false,
    },
    baseUrl: {
      type: String,
      trim: true,
      default: '',
    },
    encryptedCredentials: {
      type: String,
      default: '',
    },
    credentialMask: {
      type: String,
      default: '',
    },
    timeoutMs: {
      type: Number,
      default: 8000,
      min: 500,
      max: 60000,
    },
    maxRetries: {
      type: Number,
      default: 2,
      min: 0,
      max: 5,
    },
    circuitBreaker: {
      state: { type: String, enum: ['CLOSED', 'OPEN', 'HALF_OPEN'], default: 'CLOSED' },
      failureCount: { type: Number, default: 0 },
      failureThreshold: { type: Number, default: 3, min: 1, max: 20 },
      cooldownMs: { type: Number, default: 30000, min: 1000, max: 600000 },
      openedAt: Date,
      lastFailureAt: Date,
    },
    health: {
      status: { type: String, enum: ['healthy', 'degraded', 'unhealthy', 'unconfigured'], default: 'unconfigured' },
      lastCheckAt: Date,
      lastSuccessAt: Date,
      lastSourceTimestamp: Date,
      lastLatencyMs: Number,
      lastError: String,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
  },
  { timestamps: true }
);

integrationConfigSchema.index({ company: 1, adapterType: 1 }, { unique: true });

module.exports = mongoose.model('IntegrationConfig', integrationConfigSchema);
