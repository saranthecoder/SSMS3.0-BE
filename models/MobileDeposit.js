const mongoose = require('mongoose');

const mobileDepositSchema = new mongoose.Schema({
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    unique: true,
    index: true
  },
  deviceId: {
    type: String,
    required: true,
    trim: true
  },
  deviceModel: {
    type: String,
    trim: true,
    default: ''
  },
  androidVersion: {
    type: String,
    trim: true,
    default: ''
  },
  appVersion: {
    type: String,
    trim: true,
    default: ''
  },
  fcmToken: {
    type: String,
    trim: true,
    default: ''
  },
  deviceEnrollmentStatus: {
    type: String,
    enum: ['NOT_ENROLLED', 'ELIGIBLE_PENDING', 'DEVICE_OWNER_ENROLLED', 'HYBRID_OVERLAY_ENROLLED', 'PERSONAL_UNSUPPORTED'],
    default: 'NOT_ENROLLED',
    required: true
  },
  lockMode: {
    type: String,
    enum: ['NONE', 'DEVICE_OWNER', 'HYBRID_OVERLAY', 'MENTOR_EXCEPTION'],
    default: 'NONE'
  },
  depositStatus: {
    type: String,
    enum: ['NOT_DEPOSITED', 'DEPOSITED', 'PENDING_RELEASE', 'RELEASED', 'PENDING_LOCK', 'EMERGENCY_UNLOCKED'],
    default: 'NOT_DEPOSITED',
    required: true,
    index: true
  },
  isKioskLocked: {
    type: Boolean,
    default: false
  },
  emergencyUnlockUntil: {
    type: Date,
    default: null,
    index: true
  },
  emergencyPinEpoch: {
    type: Number,
    default: 0
  },
  emergencyUnlockCount: {
    type: Number,
    default: 0
  },
  tamperCount: {
    type: Number,
    default: 0
  },
  lastTamperAt: {
    type: Date,
    default: null
  },
  lastTamperReason: {
    type: String,
    trim: true,
    default: ''
  },
  autoUnlockAt: {
    type: Date,
    default: null
  },
  depositTime: {
    type: Date,
    default: null
  },
  releaseTime: {
    type: Date,
    default: null
  },
  lastSync: {
    type: Date,
    default: null
  },
  pendingSince: {
    type: Date,
    default: null
  },
  exceptionApprovedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  exceptionApprovedAt: {
    type: Date,
    default: null
  },
  exceptionReason: {
    type: String,
    trim: true,
    default: ''
  },
  mentorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
    index: true
  },
  batchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch',
    default: null,
    index: true
  },
  department: {
    type: String,
    trim: true,
    default: ''
  },
  batchNameSnapshot: {
    type: String,
    trim: true,
    default: ''
  }
}, {
  timestamps: true
});

mobileDepositSchema.index({ deviceId: 1 });
mobileDepositSchema.index({ mentorId: 1, depositStatus: 1 });

module.exports = mongoose.model('MobileDeposit', mobileDepositSchema);
