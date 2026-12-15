const mongoose = require('mongoose');

const studentRunResultSchema = new mongoose.Schema({
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  studentName: {
    type: String,
    default: ''
  },
  rollNumber: {
    type: String,
    default: ''
  },
  approvedWorkloadPercent: {
    type: Number,
    default: 100
  },
  expectedTaskCount: {
    type: Number,
    default: 0
  },
  allocatedCount: {
    type: Number,
    default: 0
  },
  alreadyActiveCount: {
    type: Number,
    default: 0
  },
  removedFutureCount: {
    type: Number,
    default: 0
  },
  allocationSource: {
    type: String,
    enum: ['saru_ai', 'manual_mentor'],
    default: 'saru_ai'
  },
  status: {
    type: String,
    enum: ['allocated', 'partial', 'failed'],
    required: true
  },
  taskIds: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Task'
  }],
  notified: {
    type: Boolean,
    default: false
  },
  errorMessage: {
    type: String,
    default: ''
  },
  retriedAt: {
    type: Date,
    default: null
  }
}, { _id: false });

const allocationErrorLogSchema = new mongoose.Schema({
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  studentName: {
    type: String,
    default: ''
  },
  step: {
    type: String,
    default: 'allocate'
  },
  message: {
    type: String,
    required: true
  },
  timestamp: {
    type: Date,
    default: Date.now
  }
}, { _id: false });

const workloadAllocationRunSchema = new mongoose.Schema({
  publicationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'WeeklyWorkloadPublication',
    required: true,
    index: true
  },
  publicationVersion: {
    type: Number,
    default: 1
  },
  planId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ClusterBWorkloadPlan',
    default: null
  },
  batchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch',
    required: true,
    index: true
  },
  batchName: {
    type: String,
    default: ''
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
    required: true
  },
  runType: {
    type: String,
    enum: ['initial_allocation', 'retry_failed', 'diff_update', 'manual_override'],
    default: 'initial_allocation'
  },
  parentRunId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'WorkloadAllocationRun',
    default: null
  },
  approvalConfirmed: {
    type: Boolean,
    default: true
  },
  approvedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  approvedByName: {
    type: String,
    default: ''
  },
  approvalNote: {
    type: String,
    default: '',
    maxlength: 300
  },
  overallStatus: {
    type: String,
    enum: ['in_progress', 'completed', 'partial_failure', 'failed'],
    default: 'in_progress',
    index: true
  },
  totalTargetedStudents: {
    type: Number,
    default: 0
  },
  succeededStudents: {
    type: Number,
    default: 0
  },
  failedStudents: {
    type: Number,
    default: 0
  },
  totalTasksAllocated: {
    type: Number,
    default: 0
  },
  notificationsSent: {
    type: Number,
    default: 0
  },
  diffSummary: {
    addedTasks: { type: Number, default: 0 },
    removedFutureTasks: { type: Number, default: 0 },
    preservedExistingTasks: { type: Number, default: 0 },
    alreadyAllocatedUnchanged: { type: Number, default: 0 }
  },
  studentResults: {
    type: [studentRunResultSchema],
    default: []
  },
  errors: {
    type: [allocationErrorLogSchema],
    default: []
  },
  startedAt: {
    type: Date,
    default: Date.now
  },
  completedAt: {
    type: Date,
    default: null
  }
}, {
  timestamps: true,
  suppressReservedKeysWarning: true
});

workloadAllocationRunSchema.index({ publicationId: 1, createdAt: -1 });
workloadAllocationRunSchema.index({ batchId: 1, weekKey: 1, createdAt: -1 });

module.exports = mongoose.model('WorkloadAllocationRun', workloadAllocationRunSchema);
