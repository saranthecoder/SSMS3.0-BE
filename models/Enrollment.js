const mongoose = require('mongoose');

const enrollmentSchema = new mongoose.Schema({
  studentId: {
    type: mongoose.Schema.ObjectId,
    ref: 'User',
    required: true
  },
  batchId: {
    type: mongoose.Schema.ObjectId,
    ref: 'Batch',
    required: true
  },
  status: {
    type: String,
    enum: ['pending', 'approved', 'rejected'],
    default: 'pending'
  },
  clusterId: {
    type: mongoose.Schema.ObjectId,
    ref: 'Cluster',
    default: null
  },
  clusterNameSnapshot: {
    type: String,
    default: ''
  },
  clusterAssignedAt: {
    type: Date,
    default: null
  },
  clusterPreferences: {
    workloadPercent: {
      type: Number,
      enum: [25, 50, 75, 100],
      default: 100
    },
    excludeSundayWorkload: {
      type: Boolean,
      default: false
    },
    excludeFestivalWorkload: {
      type: Boolean,
      default: false
    },
    excludeDailyWfhWorkload: {
      type: Boolean,
      default: false
    },
    approvedAt: {
      type: Date,
      default: null
    },
    effectiveFromDateStr: {
      type: String,
      default: ''
    },
    approvedBy: {
      type: mongoose.Schema.ObjectId,
      ref: 'User',
      default: null
    }
  },
  focusModeOverride: {
    type: String,
    enum: ['', 'included', 'released'],
    default: ''
  },
  focusModeOverrideAt: {
    type: Date,
    default: null
  },
  focusModeOverrideBy: {
    type: mongoose.Schema.ObjectId,
    ref: 'User',
    default: null
  }
}, {
  timestamps: true
});

// Prevent duplicate enrollments
enrollmentSchema.index({ studentId: 1, batchId: 1 }, { unique: true });
enrollmentSchema.index({ batchId: 1, status: 1 });
enrollmentSchema.index({ batchId: 1, clusterId: 1, status: 1 });
enrollmentSchema.index({ studentId: 1, status: 1 });

module.exports = mongoose.model('Enrollment', enrollmentSchema);
