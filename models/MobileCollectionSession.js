const mongoose = require('mongoose');

const sessionAuditSchema = new mongoose.Schema({
  action: {
    type: String,
    required: true
  },
  actorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  actorName: {
    type: String,
    default: ''
  },
  actorRole: {
    type: String,
    default: ''
  },
  details: {
    type: String,
    default: ''
  },
  timestamp: {
    type: Date,
    default: Date.now
  }
}, { _id: false });

const mobileCollectionSessionSchema = new mongoose.Schema({
  batchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch',
    required: true
  },
  dateStr: {
    type: String, // YYYY-MM-DD (IST)
    required: true
  },
  sessionCode: {
    type: String,
    required: true
  },
  currentTokenNonce: {
    type: String,
    required: true
  },
  previousTokenNonce: {
    type: String,
    default: ''
  },
  qrRotatedAt: {
    type: Date,
    default: Date.now
  },
  rotationIntervalSeconds: {
    type: Number,
    default: 120,
    min: 15,
    max: 1800
  },
  isActive: {
    type: Boolean,
    default: true
  },
  isEnforced: {
    type: Boolean,
    default: true
  },
  autoEnableCheckInOnConfirm: {
    type: Boolean,
    default: true
  },
  note: {
    type: String,
    trim: true,
    default: ''
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  lastRotatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  closedAt: {
    type: Date,
    default: null
  },
  closedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  auditLogs: [sessionAuditSchema]
}, {
  timestamps: true
});

mobileCollectionSessionSchema.index({ batchId: 1, dateStr: 1 }, { unique: true });
mobileCollectionSessionSchema.index({ dateStr: 1, isActive: 1 });

module.exports = mongoose.model('MobileCollectionSession', mobileCollectionSessionSchema);
