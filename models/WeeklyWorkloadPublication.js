const mongoose = require('mongoose');

const WORKLOAD_CATEGORY_ENUM = [
  'regular_classroom',
  'daily_wfh',
  'sunday_workload',
  'festival_holiday'
];

const publishedTaskSnapshotSchema = new mongoose.Schema({
  taskId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Task',
    required: true
  },
  title: {
    type: String,
    required: true,
    trim: true
  },
  taskCategory: {
    type: String,
    default: 'General'
  },
  workloadCategory: {
    type: String,
    enum: WORKLOAD_CATEGORY_ENUM,
    required: true
  },
  maxMarks: {
    type: Number,
    default: 10
  },
  dueDate: {
    type: Date,
    default: null
  },
  scheduledAt: {
    type: Date,
    default: null
  },
  clusterId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Cluster',
    default: null
  },
  clusterNameSnapshot: {
    type: String,
    default: ''
  },
  isOptional: {
    type: Boolean,
    default: false
  }
}, { _id: false });

const categoryBucketSchema = new mongoose.Schema({
  taskCount: { type: Number, default: 0 },
  taskIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Task' }]
}, { _id: false });

const weeklyWorkloadPublicationSchema = new mongoose.Schema({
  batchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch',
    required: true,
    index: true
  },
  batchName: {
    type: String,
    default: '',
    trim: true
  },
  weekStartDate: {
    type: String, // YYYY-MM-DD (IST)
    required: true
  },
  weekEndDate: {
    type: String, // YYYY-MM-DD (IST)
    required: true
  },
  weekKey: {
    type: String, // `${weekStartDate}_to_${weekEndDate}`
    required: true
  },
  weekLabel: {
    type: String,
    default: '',
    trim: true
  },
  mentorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  mentorName: {
    type: String,
    default: '',
    trim: true
  },
  publishedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  publishedByName: {
    type: String,
    default: '',
    trim: true
  },
  publishedByRole: {
    type: String,
    default: 'mentor'
  },
  tasks: {
    type: [publishedTaskSnapshotSchema],
    default: []
  },
  categorySummary: {
    regular_classroom: { type: categoryBucketSchema, default: () => ({ taskCount: 0, taskIds: [] }) },
    daily_wfh: { type: categoryBucketSchema, default: () => ({ taskCount: 0, taskIds: [] }) },
    sunday_workload: { type: categoryBucketSchema, default: () => ({ taskCount: 0, taskIds: [] }) },
    festival_holiday: { type: categoryBucketSchema, default: () => ({ taskCount: 0, taskIds: [] }) }
  },
  totalTaskCount: {
    type: Number,
    required: true,
    default: 0
  },
  version: {
    type: Number,
    required: true,
    min: 1,
    default: 1
  },
  status: {
    type: String,
    enum: ['published', 'superseded'],
    default: 'published'
  },
  isLatestVersion: {
    type: Boolean,
    default: true
  },
  publishedAt: {
    type: Date,
    required: true,
    default: Date.now
  },
  changeSummary: {
    type: String,
    default: '',
    trim: true,
    maxlength: 300
  },
  previousVersionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'WeeklyWorkloadPublication',
    default: null
  },
  clusterBGeneration: {
    triggered: { type: Boolean, default: false },
    status: {
      type: String,
      enum: ['not_started', 'pending_saru_ai', 'generated', 'failed'],
      default: 'not_started'
    },
    triggeredAt: { type: Date, default: null },
    note: { type: String, default: '' }
  },
  allocationStatus: {
    status: {
      type: String,
      enum: ['not_allocated', 'allocated', 'partial_failure', 'failed'],
      default: 'not_allocated'
    },
    lastRunId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'WorkloadAllocationRun',
      default: null
    },
    allocatedAt: { type: Date, default: null },
    allocatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    allocatedByName: { type: String, default: '' },
    succeededStudents: { type: Number, default: 0 },
    failedStudents: { type: Number, default: 0 },
    totalTasksAllocated: { type: Number, default: 0 },
    note: { type: String, default: '' }
  }
}, {
  timestamps: true
});

weeklyWorkloadPublicationSchema.index({ batchId: 1, weekKey: 1, version: 1 }, { unique: true });
weeklyWorkloadPublicationSchema.index({ batchId: 1, weekKey: 1, isLatestVersion: 1 });
weeklyWorkloadPublicationSchema.index({ batchId: 1, publishedAt: -1 });
weeklyWorkloadPublicationSchema.index({ mentorId: 1, publishedAt: -1 });

weeklyWorkloadPublicationSchema.statics.WORKLOAD_CATEGORY_ENUM = WORKLOAD_CATEGORY_ENUM;

module.exports = mongoose.model('WeeklyWorkloadPublication', weeklyWorkloadPublicationSchema);
