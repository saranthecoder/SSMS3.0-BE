const mongoose = require('mongoose');

const mobileDepositLogsSchema = new mongoose.Schema({
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  mentorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  actorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  actorRole: {
    type: String,
    default: ''
  },
  deviceId: {
    type: String,
    default: ''
  },
  commandId: {
    type: String,
    default: ''
  },
  action: {
    type: String,
    required: true
  },
  timestamp: {
    type: Date,
    default: Date.now,
    index: true
  },
  result: {
    type: String,
    required: true
  },
  details: {
    type: String,
    default: ''
  }
});

mobileDepositLogsSchema.index({ studentId: 1, timestamp: -1 });
mobileDepositLogsSchema.index({ mentorId: 1, timestamp: -1 });

module.exports = mongoose.model('MobileDepositLogs', mobileDepositLogsSchema);
