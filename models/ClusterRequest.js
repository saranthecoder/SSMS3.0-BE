const mongoose = require('mongoose');

const clusterRequestSchema = new mongoose.Schema({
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
  enrollmentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Enrollment',
    default: null
  },
  requestType: {
    type: String,
    enum: ['join', 'shift', 'preference_update'],
    required: true
  },
  requestedPreferences: {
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
    }
  },
  fromClusterId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Cluster',
    default: null
  },
  fromClusterNameSnapshot: {
    type: String,
    trim: true,
    default: ''
  },
  targetClusterId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Cluster',
    required: true
  },
  targetClusterNameSnapshot: {
    type: String,
    trim: true,
    default: ''
  },
  reason: {
    type: String,
    trim: true,
    maxlength: 300,
    default: ''
  },
  status: {
    type: String,
    enum: ['pending', 'approved', 'rejected', 'cancelled'],
    default: 'pending',
    index: true
  },
  requestMonthKey: {
    type: String,
    trim: true,
    required: true,
    index: true
  },
  reviewedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  reviewedAt: {
    type: Date,
    default: null
  },
  reviewNote: {
    type: String,
    trim: true,
    maxlength: 300,
    default: ''
  },
  approvedPreferences: {
    workloadPercent: { type: Number, enum: [25, 50, 75, 100], default: 100 },
    excludeSundayWorkload: { type: Boolean, default: false },
    excludeFestivalWorkload: { type: Boolean, default: false },
    excludeDailyWfhWorkload: { type: Boolean, default: false }
  },
  modifiedBeforeApproval: {
    type: Boolean,
    default: false
  },
  effectiveFromDateStr: {
    type: String,
    trim: true,
    default: ''
  },
  effectiveCycleMode: {
    type: String,
    enum: ['next_day', 'next_week', 'custom_date'],
    default: 'next_day'
  },
  auditLogs: [{
    action: {
      type: String,
      enum: ['submitted', 'modified_and_approved', 'approved', 'rejected', 'cancelled'],
      required: true
    },
    performedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    performedByName: { type: String, default: '' },
    performedByRole: { type: String, default: '' },
    note: { type: String, default: '' },
    previousPreferences: { type: mongoose.Schema.Types.Mixed, default: null },
    requestedPreferences: { type: mongoose.Schema.Types.Mixed, default: null },
    approvedPreferences: { type: mongoose.Schema.Types.Mixed, default: null },
    modifiedBeforeApproval: { type: Boolean, default: false },
    effectiveFromDateStr: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now }
  }]
}, { timestamps: true });

clusterRequestSchema.index({ batchId: 1, status: 1, createdAt: -1 });
clusterRequestSchema.index({ studentId: 1, batchId: 1, status: 1, createdAt: -1 });
clusterRequestSchema.index({ studentId: 1, batchId: 1, requestType: 1, status: 1, requestMonthKey: 1 });
clusterRequestSchema.index(
  { studentId: 1, batchId: 1 },
  { unique: true, partialFilterExpression: { status: 'pending' } }
);

module.exports = mongoose.model('ClusterRequest', clusterRequestSchema);
