const mongoose = require('mongoose');

const classTimerSchema = new mongoose.Schema({
  title: {
    type: String,
    default: 'Class Timer',
    trim: true,
    maxlength: 100
  },
  scope: {
    type: String,
    enum: ['batch', 'all'],
    default: 'batch',
    index: true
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
  durationSeconds: {
    type: Number,
    required: true,
    min: 1,
    max: 86400
  },
  startedAt: {
    type: Date,
    default: Date.now
  },
  endsAt: {
    type: Date,
    required: true,
    index: true
  },
  remainingMsWhenPaused: {
    type: Number,
    default: 0
  },
  status: {
    type: String,
    enum: ['running', 'paused', 'stopped', 'completed'],
    default: 'running',
    index: true
  },
  voiceEnabled: {
    type: Boolean,
    default: true
  },
  soundEnabled: {
    type: Boolean,
    default: true
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  createdByName: {
    type: String,
    default: 'Admin',
    trim: true
  }
}, {
  timestamps: true
});

classTimerSchema.index({ status: 1, scope: 1, batchId: 1, createdAt: -1 });

module.exports = mongoose.model('ClassTimer', classTimerSchema);
