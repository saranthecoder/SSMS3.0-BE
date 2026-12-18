const mongoose = require('mongoose');

const recordAuditSchema = new mongoose.Schema({
  action: {
    type: String,
    required: true
  },
  fromStatus: {
    type: String,
    default: ''
  },
  toStatus: {
    type: String,
    default: ''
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
  note: {
    type: String,
    default: ''
  },
  ipAddress: {
    type: String,
    default: ''
  },
  timestamp: {
    type: Date,
    default: Date.now
  }
}, { _id: false });

const depositCycleSchema = new mongoose.Schema({
  cycleNumber: {
    type: Number,
    required: true
  },
  scannedAt: {
    type: Date,
    default: null
  },
  confirmedAt: {
    type: Date,
    default: null
  },
  confirmedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  deviceTag: {
    type: String,
    trim: true,
    default: ''
  },
  releasedAt: {
    type: Date,
    default: null
  },
  releasedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  releaseReason: {
    type: String,
    trim: true,
    default: ''
  },
  checkInGranted: {
    type: Boolean,
    default: false
  },
  heldCheckIn: {
    type: Boolean,
    default: false
  }
}, { _id: false });

const mobileCollectionRecordSchema = new mongoose.Schema({
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  batchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch',
    required: true
  },
  sessionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'MobileCollectionSession',
    default: null
  },
  dateStr: {
    type: String, // YYYY-MM-DD (IST)
    required: true
  },
  clusterId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Cluster',
    default: null
  },
  clusterNameSnapshot: {
    type: String,
    default: ''
  },
  status: {
    type: String,
    enum: [
      'awaiting_deposit',
      'deposited',
      'released_for_break',
      'not_brought_pending',
      'not_brought_approved',
      'not_brought_rejected'
    ],
    required: true,
    default: 'awaiting_deposit'
  },
  depositCount: {
    type: Number,
    default: 0
  },
  initialCheckInGranted: {
    type: Boolean,
    default: false
  },
  initialConfirmedAt: {
    type: Date,
    default: null
  },
  depositCycles: [depositCycleSchema],
  scannedAt: {
    type: Date,
    default: null
  },
  scannedNonce: {
    type: String,
    default: ''
  },
  scanCount: {
    type: Number,
    default: 0
  },
  confirmedAt: {
    type: Date,
    default: null
  },
  confirmedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  deviceTag: {
    type: String,
    trim: true,
    default: ''
  },
  notBroughtReason: {
    type: String,
    trim: true,
    default: ''
  },
  notBroughtRequestedAt: {
    type: Date,
    default: null
  },
  adminReviewedAt: {
    type: Date,
    default: null
  },
  adminReviewedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  adminReviewNote: {
    type: String,
    trim: true,
    default: ''
  },
  returnedAt: {
    type: Date,
    default: null
  },
  returnedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  checkInOnHold: {
    type: Boolean,
    default: false
  },
  checkInHoldAt: {
    type: Date,
    default: null
  },
  checkInHoldBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  checkInHoldWasActive: {
    type: Boolean,
    default: false
  },
  checkInHoldReason: {
    type: String,
    trim: true,
    default: ''
  },
  auditLogs: [recordAuditSchema]
}, {
  timestamps: true
});

mobileCollectionRecordSchema.index({ studentId: 1, batchId: 1, dateStr: 1 }, { unique: true });
mobileCollectionRecordSchema.index({ batchId: 1, dateStr: 1, status: 1 });
mobileCollectionRecordSchema.index({ dateStr: 1, status: 1 });

module.exports = mongoose.model('MobileCollectionRecord', mobileCollectionRecordSchema);
