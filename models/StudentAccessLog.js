const mongoose = require('mongoose');

const studentAccessLogSchema = new mongoose.Schema({
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  studentName: {
    type: String,
    required: true,
    trim: true
  },
  studentRollNumber: {
    type: String,
    default: '',
    trim: true
  },
  studentEmail: {
    type: String,
    default: '',
    trim: true
  },
  batchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch',
    default: null,
    index: true
  },
  batchName: {
    type: String,
    default: '',
    trim: true
  },
  action: {
    type: String,
    enum: ['block', 'suspend', 'restore', 'warning', 'temp_access', 'temp_access_revoke'],
    required: true,
    index: true
  },
  tempAccessDateStr: {
    type: String,
    default: ''
  },
  reason: {
    type: String,
    default: '',
    trim: true
  },
  coinsDeducted: {
    type: Number,
    default: 0
  },
  attachmentUrl: {
    type: String,
    default: ''
  },
  durationHours: {
    type: Number,
    default: null
  },
  suspendedUntil: {
    type: Date,
    default: null
  },
  performedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  performedByName: {
    type: String,
    required: true,
    trim: true
  },
  performedByRole: {
    type: String,
    enum: ['admin', 'mentor', 'system'],
    required: true
  },
  createdAt: {
    type: Date,
    default: Date.now,
    index: true
  }
}, {
  timestamps: true
});

module.exports = mongoose.model('StudentAccessLog', studentAccessLogSchema);
