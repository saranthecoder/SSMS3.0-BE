const mongoose = require('mongoose');

const WORKLOAD_CATEGORY_ENUM = [
  'regular_classroom',
  'daily_wfh',
  'sunday_workload',
  'festival_holiday'
];

const allocationHistoryEntrySchema = new mongoose.Schema({
  action: {
    type: String,
    enum: ['allocated', 'retried', 'manual_added', 'manual_removed', 'diff_updated', 'error'],
    required: true
  },
  source: {
    type: String,
    enum: ['saru_ai', 'manual_mentor'],
    default: 'saru_ai'
  },
  publicationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'WeeklyWorkloadPublication',
    default: null
  },
  publicationVersion: {
    type: Number,
    default: 1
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
  reason: {
    type: String,
    default: ''
  },
  at: {
    type: Date,
    default: Date.now
  }
}, { _id: false });

const studentTaskAllocationSchema = new mongoose.Schema({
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
  taskId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Task',
    required: true,
    index: true
  },
  publicationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'WeeklyWorkloadPublication',
    required: true,
    index: true
  },
  publicationVersion: {
    type: Number,
    required: true,
    default: 1
  },
  planId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ClusterBWorkloadPlan',
    default: null
  },
  allocationRunId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'WorkloadAllocationRun',
    default: null
  },
  weekStartDate: {
    type: String,
    required: true
  },
  weekEndDate: {
    type: String,
    required: true
  },
  weekKey: {
    type: String,
    required: true,
    index: true
  },
  clusterId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Cluster',
    default: null
  },
  clusterNameSnapshot: {
    type: String,
    default: 'Cluster B'
  },
  approvedWorkloadPercent: {
    type: Number,
    enum: [25, 50, 75, 100],
    required: true,
    default: 100
  },
  approvedExclusions: {
    excludeSundayWorkload: { type: Boolean, default: false },
    excludeFestivalWorkload: { type: Boolean, default: false },
    excludeDailyWfhWorkload: { type: Boolean, default: false }
  },
  workloadCategory: {
    type: String,
    enum: WORKLOAD_CATEGORY_ENUM,
    required: true
  },
  taskCategorySnapshot: {
    type: String,
    default: 'General'
  },
  taskTitleSnapshot: {
    type: String,
    default: ''
  },
  allocationSource: {
    type: String,
    enum: ['saru_ai', 'manual_mentor'],
    required: true,
    default: 'saru_ai'
  },
  status: {
    type: String,
    enum: ['active', 'removed', 'failed'],
    default: 'active',
    index: true
  },
  dueDate: {
    type: Date,
    default: null
  },
  scheduledAt: {
    type: Date,
    default: null
  },
  isManualOverride: {
    type: Boolean,
    default: false
  },
  overrideReason: {
    type: String,
    default: '',
    maxlength: 300
  },
  allocatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  allocatedByName: {
    type: String,
    default: ''
  },
  allocatedAt: {
    type: Date,
    default: Date.now
  },
  notifiedAt: {
    type: Date,
    default: null
  },
  lastError: {
    type: String,
    default: ''
  },
  history: {
    type: [allocationHistoryEntrySchema],
    default: []
  }
}, {
  timestamps: true
});

// Strict DB-level duplicate prevention: a student can have at most one allocation record per original taskId
studentTaskAllocationSchema.index({ studentId: 1, taskId: 1 }, { unique: true });
studentTaskAllocationSchema.index({ batchId: 1, weekKey: 1, status: 1 });
studentTaskAllocationSchema.index({ studentId: 1, batchId: 1, status: 1 });
studentTaskAllocationSchema.index({ publicationId: 1, status: 1 });

module.exports = mongoose.model('StudentTaskAllocation', studentTaskAllocationSchema);
