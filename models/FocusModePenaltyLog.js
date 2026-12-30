const mongoose = require('mongoose');

const focusModePenaltyLogSchema = new mongoose.Schema({
  batchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch',
    required: true,
    index: true
  },
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  studentName: {
    type: String,
    default: '',
    trim: true
  },
  studentRollNumber: {
    type: String,
    default: '',
    trim: true
  },
  dateStr: {
    type: String,
    required: true,
    index: true
  },
  violationType: {
    type: String,
    enum: ['exit', 'app_switch', 'tab_switch', 'window_blur', 'interval_10s', 'initial_grace_expired'],
    default: 'exit'
  },
  dailyExitCount: {
    type: Number,
    default: 0
  },
  penaltyPercent: {
    type: Number,
    default: 10
  },
  coinsBefore: {
    type: Number,
    default: 0
  },
  coinsDeducted: {
    type: Number,
    default: 0
  },
  coinsAfter: {
    type: Number,
    default: 0
  },
  warningCardTriggered: {
    type: Boolean,
    default: false
  },
  warningCardId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'WarningCard',
    default: null
  },
  issuedByName: {
    type: String,
    default: 'SaRu AI'
  },
  reason: {
    type: String,
    default: ''
  },
  refunded: {
    type: Boolean,
    default: false
  },
  refundedAt: {
    type: Date,
    default: null
  },
  refundedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  refundedByName: {
    type: String,
    default: ''
  },
  confidenceLevel: {
    type: String,
    enum: ['high', 'low', 'unknown'],
    default: 'unknown'
  },
  evidence: {
    isHidden: { type: Boolean, default: null },
    isFullscreen: { type: Boolean, default: null },
    hasFocus: { type: Boolean, default: null },
    routePath: { type: String, default: '' },
    triggerSource: { type: String, default: '' },
    durationOutsideMs: { type: Number, default: 0 },
    strikeInIncident: { type: Number, default: 0 },
    userAgentShort: { type: String, default: '' }
  }
}, {
  timestamps: true
});

focusModePenaltyLogSchema.index({ batchId: 1, dateStr: 1, createdAt: -1 });
focusModePenaltyLogSchema.index({ studentId: 1, dateStr: 1, violationType: 1 });
focusModePenaltyLogSchema.index({ batchId: 1, studentId: 1, dateStr: 1, refunded: 1 });

module.exports = mongoose.model('FocusModePenaltyLog', focusModePenaltyLogSchema);
