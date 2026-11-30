const mongoose = require('mongoose');

const companySchema = new mongoose.Schema({
  name: {
    type: String,
    required: [true, 'Company name is required'],
    trim: true,
    index: true
  },
  slug: {
    type: String,
    required: [true, 'Company slug is required'],
    trim: true,
    lowercase: true
  },
  type: {
    type: String,
    enum: ['brokerage', 'carrier', 'platform'],
    required: true
  },
  status: {
    type: String,
    enum: ['pending', 'verified', 'active', 'suspended'],
    default: 'pending'
  },
  owner: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  contact: {
    phone: String,
    email: {
      type: String,
      lowercase: true,
      trim: true
    },
    address: {
      street: String,
      city: String,
      state: String,
      zip: String
    }
  },
  securitySettings: {
    requireMfa: { type: Boolean, default: false },
    sessionTimeoutMinutes: { type: Number, default: 480, min: 15, max: 43200 },
    maxConcurrentSessions: { type: Number, default: 10, min: 1, max: 100 },
    requireTrustedDevice: { type: Boolean, default: false }
  },
  branding: {
    logoUrl: { type: String, trim: true },
    primaryColor: { type: String, trim: true, default: '#2563EB' },
    supportEmail: { type: String, trim: true, lowercase: true },
    customDomain: { type: String, trim: true, lowercase: true }
  },
  retentionPolicy: {
    auditLogDays: { type: Number, default: 365, min: 30, max: 3650 },
    documentRetentionDays: { type: Number, default: 2555, min: 90, max: 3650 },
    financialRecordDays: { type: Number, default: 2555, min: 365, max: 3650 }
  },
  featureFlags: {
    type: Map,
    of: Boolean,
    default: {}
  },
  usageLimits: {
    maxUsers: { type: Number, default: 100, min: 1 },
    maxMonthlyLoads: { type: Number, default: 5000, min: 1 },
    maxStorageMb: { type: Number, default: 10240, min: 100 }
  },
  notificationPolicies: {
    digestFrequency: { type: String, enum: ['realtime', 'hourly', 'daily', 'off'], default: 'realtime' },
    escalateLateLoadsMinutes: { type: Number, default: 30, min: 5, max: 1440 },
    notifyOnComplianceExpiryDays: { type: Number, default: 14, min: 1, max: 90 },
    channels: {
      email: { type: Boolean, default: true },
      sms: { type: Boolean, default: false },
      push: { type: Boolean, default: true },
      inApp: { type: Boolean, default: true }
    }
  },
  approvalRules: {
    highValueLoadThreshold: { type: Number, default: 25000, min: 0 },
    requireDualApprovalAbove: { type: Number, default: 50000, min: 0 },
    requireComplianceSignoffForNewCarrier: { type: Boolean, default: true },
    autoApproveLowRiskCarriers: { type: Boolean, default: false }
  },
  onboarding: {
    completedAt: Date,
    completedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    offboardedAt: Date,
    offboardedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    offboardReason: String
  },
  metadata: {
    type: Map,
    of: String
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  updatedAt: {
    type: Date,
    default: Date.now
  }
});

companySchema.index({ slug: 1 }, { unique: true });
companySchema.index({ status: 1 });

module.exports = mongoose.model('Company', companySchema);
