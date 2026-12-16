const mongoose = require('mongoose');

const mobileDepositCommandSchema = new mongoose.Schema({
  commandId: {
    type: String,
    required: true,
    unique: true,
    index: true
  },
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  deviceId: {
    type: String,
    required: true,
    trim: true
  },
  commandType: {
    type: String,
    enum: ['LOCK', 'RELEASE'],
    required: true
  },
  commandStatus: {
    type: String,
    enum: ['PENDING', 'DISPATCHED', 'OFFLINE_PENDING', 'ACKNOWLEDGED', 'FAILED', 'EXPIRED'],
    default: 'PENDING',
    required: true,
    index: true
  },
  requestedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  nonce: {
    type: String,
    required: true
  },
  signature: {
    type: String,
    required: true
  },
  fcmMessageId: {
    type: String,
    default: ''
  },
  dispatchError: {
    type: String,
    default: ''
  },
  retryCount: {
    type: Number,
    default: 0
  },
  lastDispatchAttemptAt: {
    type: Date,
    default: null
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  expiresAt: {
    type: Date,
    required: true
  },
  acknowledgedAt: {
    type: Date,
    default: null
  },
  acknowledgementResult: {
    type: String,
    default: ''
  }
});

mobileDepositCommandSchema.index({ studentId: 1, commandStatus: 1, createdAt: -1 });
mobileDepositCommandSchema.index({ deviceId: 1, commandType: 1, commandStatus: 1 });

module.exports = mongoose.model('MobileDepositCommand', mobileDepositCommandSchema);
