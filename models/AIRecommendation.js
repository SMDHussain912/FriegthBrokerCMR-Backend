const mongoose = require('mongoose');

const aiRecommendationSchema = new mongoose.Schema(
  {
    company: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Company',
      required: true,
      index: true,
    },
    featureType: {
      type: String,
      required: true,
      enum: [
        'carrier_match',
        'carrier_risk',
        'rate_margin',
        'eta_risk',
        'anomaly_fraud',
        'customer_profitability',
        'exception_summary',
        'nl_assistant',
        'automated_report',
      ],
    },
    modelVersion: {
      type: String,
      required: true,
      default: 'freight-heuristic-v1.0',
    },
    entityType: String,
    entityId: mongoose.Schema.Types.ObjectId,
    advisoryOnly: {
      type: Boolean,
      default: true,
      immutable: true,
    },
    requiresHumanApproval: {
      type: Boolean,
      default: true,
    },
    score: Number,
    confidence: Number,
    summary: String,
    recommendation: mongoose.Schema.Types.Mixed,
    supportingFactors: [
      {
        factor: String,
        weight: Number,
        impact: { type: String, enum: ['positive', 'neutral', 'negative'] },
        detail: String,
      },
    ],
    reviewStatus: {
      type: String,
      enum: ['pending', 'accepted', 'overridden'],
      default: 'pending',
    },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: Date,
    overrideReason: String,
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

aiRecommendationSchema.index({ company: 1, featureType: 1, createdAt: -1 });

module.exports = mongoose.model('AIRecommendation', aiRecommendationSchema);
