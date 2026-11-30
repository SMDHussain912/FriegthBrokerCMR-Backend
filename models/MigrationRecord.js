const mongoose = require('mongoose');

const migrationRecordSchema = new mongoose.Schema({
  migrationId: { type: String, required: true, unique: true, index: true },
  name: { type: String, required: true, trim: true },
  checksum: { type: String, required: true },
  status: { type: String, enum: ['applied', 'rolled_back'], default: 'applied', index: true },
  appliedAt: { type: Date, default: Date.now },
  rolledBackAt: { type: Date },
  details: { type: mongoose.Schema.Types.Mixed, default: {} }
}, { timestamps: true });

module.exports = mongoose.model('MigrationRecord', migrationRecordSchema);
