const mongoose = require('mongoose');

const loadSchema = new mongoose.Schema({
  company: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Company',
    index: true
  },
  ownershipResolved: {
    type: Boolean,
    default: false
  },
  ownershipResolvedAt: {
    type: Date
  },
  ownershipResolution: {
    type: String,
    enum: ['DEMO', 'MIGRATED', 'UNRESOLVED', 'MANUAL', 'CREATED'],
    default: 'UNRESOLVED'
  },
  loadNumber: {
    type: String,
    required: [true, 'Load number is required'],
    trim: true
  },
  shipperName: {
    type: String,
    required: [true, 'Shipper name is required'],
    trim: true
  },
  origin: {
    city: { type: String, required: [true, 'Origin city is required'], trim: true },
    state: { type: String, required: [true, 'Origin state is required'], trim: true },
    pickupDate: { type: Date }
  },
  destination: {
    city: { type: String, required: [true, 'Destination city is required'], trim: true },
    state: { type: String, required: [true, 'Destination state is required'], trim: true },
    deliveryDate: { type: Date }
  },
  commodity: {
    type: String,
    required: [true, 'Commodity description is required'],
    trim: true
  },
  equipmentType: {
    type: String,
    enum: ['DRY_VAN', 'REEFER', 'FLATBED'],
    required: [true, 'Equipment type is required']
  },
  targetTemperature: {
    type: Number,
    validate: {
      validator: function(val) {
        if (this.equipmentType === 'REEFER') {
          return val !== undefined && val !== null;
        }
        return true;
      },
      message: 'Target temperature is required for refrigerated (REEFER) freight'
    }
  },
  customerRate: {
    type: Number,
    min: [0, 'Customer rate cannot be negative']
  },
  carrierCost: {
    type: Number,
    min: [0, 'Carrier cost cannot be negative']
  },
  accessorials: {
    type: Number,
    min: [0, 'Accessorials cannot be negative'],
    default: 0
  },
  currency: {
    type: String,
    trim: true,
    uppercase: true,
    default: 'USD'
  },
  notes: {
    type: String,
    trim: true
  },
  declaredCargoValue: {
    type: Number,
    required: [true, 'Declared cargo value is required'],
    min: [0, 'Declared cargo value cannot be negative']
  },
  loadRequirements: {
    minAuthorityAgeDays: { type: Number, default: 90, min: 0 },
    minAutoLiability: { type: Number, default: 1000000, min: 0 },
    requireReeferEndorsement: { type: Boolean, default: false },
    disallowConditionalSafety: { type: Boolean, default: true },
    maxUnsafeDrivingPercentile: { type: Number, default: 75, min: 0, max: 100 }
  },
  status: {
    type: String,
    enum: ['POSTED', 'TENDERED', 'ASSIGNED', 'DISPATCHED', 'PICKED_UP', 'IN_TRANSIT', 'DELIVERED', 'POD_RECEIVED', 'INVOICED', 'PAID', 'RECONCILED', 'CANCELLED', 'EXCEPTION'],
    default: 'POSTED',
    index: true
  },
  customer: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Customer',
    index: true
  },
  quoteId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Quote'
  },
  rateAgreementId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'RateAgreement'
  },
  weightLbs: { type: Number, min: 0 },
  specialRequirements: [{ type: String, trim: true }],
  otherCosts: { type: Number, min: 0, default: 0 },
  margin: { type: Number },
  marginPercent: { type: Number },
  pickupConfirmedAt: { type: Date },
  pickupConfirmedBy: { type: String, trim: true },
  deliveryConfirmedAt: { type: Date },
  deliveryConfirmedBy: { type: String, trim: true },
  cancellationReason: { type: String, trim: true },
  cancelledAt: { type: Date },
  cancelledBy: { type: String, trim: true },
  invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice' },
  payableId: { type: mongoose.Schema.Types.ObjectId, ref: 'Payable' },
  idempotencyKey: { type: String, trim: true, index: true },
  assignedCarrier: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Carrier'
  },
  assignedAt: {
    type: Date
  },
  assignedBy: {
    type: String,
    trim: true
  },
  auditSnapshotId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'CarrierAssignment'
  },
  isDemoData: {
    type: Boolean,
    default: false
  },
  // Proof of delivery captured at the moment of delivery confirmation.
  // Server-authoritative: only the driver/dispatch role may set this, and
  // the actor identity is stamped from the JWT, never from the request body.
  deliveryProof: {
    confirmedAt: {
      type: Date
    },
    confirmedBy: {
      type: String,
      trim: true
    },
    confirmedByRole: {
      type: String,
      trim: true
    },
    signedBy: {
      type: String,
      trim: true
    },
    notes: {
      type: String,
      trim: true
    },
    documentUri: {
      type: String,
      trim: true
    },
    conditionAtDelivery: {
      type: String,
      trim: true
    }
  },
  tracking: {
    provider: { type: String, trim: true },
    trackingId: { type: String, trim: true },
    currentLocation: {
      city: { type: String, trim: true },
      state: { type: String, trim: true },
      lat: { type: Number },
      lng: { type: Number },
    },
    eta: { type: Date },
    lastPingAt: { type: Date },
    driverPhone: { type: String, trim: true },
    dispatchNotes: { type: String, trim: true },
  },
  chargeBreakdown: [{
    chargeType: { type: String, enum: ['DETENTION', 'LAYOVER', 'FUEL_SURCHARGE', 'ACCESSORIAL', 'LUMPER', 'OTHER'], required: true },
    description: { type: String, trim: true },
    amount: { type: Number, required: true, min: 0 },
    billableToCustomer: { type: Boolean, default: true },
    payableToCarrier: { type: Boolean, default: true },
    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    recordedAt: { type: Date, default: Date.now },
  }],
}, { timestamps: true });

// Demo loads: globally unique load numbers within demo dataset.
loadSchema.index(
  { loadNumber: 1 },
  { unique: true, name: 'loadNumber_demo_unique', partialFilterExpression: { isDemoData: true } }
);
// Company loads: unique per company when ownership is resolved.
loadSchema.index(
  { company: 1, loadNumber: 1 },
  { unique: true, name: 'company_loadNumber_unique', partialFilterExpression: { company: { $exists: true, $type: 'objectId' }, isDemoData: false } }
);
loadSchema.index({ company: 1, status: 1, createdAt: -1 });
loadSchema.index({ isDemoData: 1, status: 1, createdAt: -1 });
loadSchema.index({ ownershipResolved: 1, isDemoData: 1, company: 1 });

module.exports = mongoose.model('Load', loadSchema);
