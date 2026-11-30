const mongoose = require('mongoose');

const membershipSchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  company: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Company',
    required: true
  },
  role: {
    type: String,
    enum: [
      'broker_owner', 'broker_admin', 'broker', 'operations_manager',
      'compliance_officer', 'finance', 'viewer',
      'carrier_owner', 'carrier_admin', 'dispatcher', 'driver',
      'platform_admin', 'platform_support'
    ],
    required: true
  },
  isActive: {
    type: Boolean,
    default: true
  },
  joinedAt: {
    type: Date,
    default: Date.now
  },
  customPermissions: {
    type: [String],
    default: undefined
  }
}, { timestamps: true });

membershipSchema.index({ user: 1, company: 1 }, { unique: true });

module.exports = mongoose.model('Membership', membershipSchema);
