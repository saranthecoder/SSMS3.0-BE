const mongoose = require('mongoose');

const WORKLOAD_CATEGORY_ENUM = [
  'regular_classroom',
  'daily_wfh',
  'sunday_workload',
  'festival_holiday'
];

const ROUNDING_RULE_ENUM = ['ceil', 'round', 'floor'];

const selectedTaskRefSchema = new mongoose.Schema({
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
  allocatedTitle: {
    type: String,
    default: '',
    trim: true
  },
  description: {
    type: String,
    default: ''
  },
  taskType: {
    type: String,
    enum: ['text', 'file', 'link', 'coding'],
    default: 'text'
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
  workWindowStart: {
    type: Date,
    default: null
  },
  workWindowEnd: {
    type: Date,
    default: null
  },
  effectiveDateStr: {
    type: String,
    default: ''
  },
  allocatedWorkingHours: {
    type: Number,
    default: null
  },
  scheduleSlotLabel: {
    type: String,
    default: ''
  },
  isOptional: {
    type: Boolean,
    default: false
  },
  requiredLinks: [{
    label: { type: String, required: true },
    isMandatory: { type: Boolean, default: true }
  }],
  fileUrl: {
    type: String,
    default: ''
  },
  linkUrl: {
    type: String,
    default: ''
  },
  difficultyTier: {
    type: String,
    enum: ['Foundation', 'Core', 'Advanced'],
    default: 'Core'
  },
  learningObjective: {
    type: String,
    default: 'Core Practice'
  },
  prerequisiteTaskId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Task',
    default: null
  },
  prerequisiteTitle: {
    type: String,
    default: ''
  },
  selectionReason: {
    type: String,
    default: ''
  }
}, { _id: false });

const studentPlanSchema = new mongoose.Schema({
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  studentName: {
    type: String,
    required: true,
    trim: true
  },
  rollNumber: {
    type: String,
    default: '',
    trim: true
  },
  email: {
    type: String,
    default: '',
    trim: true
  },
  clusterId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Cluster',
    default: null
  },
  clusterName: {
    type: String,
    default: 'Cluster B'
  },
  approvedPreferences: {
    workloadPercent: {
      type: Number,
      enum: [25, 50, 75, 100],
      required: true,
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
    effectiveFromDateStr: {
      type: String,
      default: ''
    },
    approvedAt: {
      type: Date,
      default: null
    }
  },
  preferenceSource: {
    type: String,
    default: 'approved_enrollment'
  },
  counts: {
    classroomCount: { type: Number, default: 0, min: 0 },
    wfhCount: { type: Number, default: 0, min: 0 },
    sundayCount: { type: Number, default: 0, min: 0 },
    festivalCount: { type: Number, default: 0, min: 0 },
    totalCount: { type: Number, default: 0, min: 0 }
  },
  quotaBreakdown: {
    regular_classroom: {
      sourceCount: { type: Number, default: 0 },
      rawTarget: { type: Number, default: 0 },
      finalCount: { type: Number, default: 0 },
      excluded: { type: Boolean, default: false }
    },
    daily_wfh: {
      sourceCount: { type: Number, default: 0 },
      rawTarget: { type: Number, default: 0 },
      finalCount: { type: Number, default: 0 },
      excluded: { type: Boolean, default: false }
    },
    sunday_workload: {
      sourceCount: { type: Number, default: 0 },
      rawTarget: { type: Number, default: 0 },
      finalCount: { type: Number, default: 0 },
      excluded: { type: Boolean, default: false }
    },
    festival_holiday: {
      sourceCount: { type: Number, default: 0 },
      rawTarget: { type: Number, default: 0 },
      finalCount: { type: Number, default: 0 },
      excluded: { type: Boolean, default: false }
    }
  },
  selectedTasks: {
    type: [selectedTaskRefSchema],
    default: []
  },
  saruAiInsights: {
    reviewerTag: { type: String, default: 'Calculated by "SaRu AI"' },
    difficultyDistribution: {
      Foundation: { type: Number, default: 0 },
      Core: { type: Number, default: 0 },
      Advanced: { type: Number, default: 0 }
    },
    learningObjectivesCovered: [{ type: String }],
    schedulingSuggestion: { type: String, default: '' },
    prerequisiteIntegrity: { type: String, default: '' }
  }
}, { _id: false });

const clusterBWorkloadPlanSchema = new mongoose.Schema({
  publicationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'WeeklyWorkloadPublication',
    required: true,
    unique: true,
    index: true
  },
  publicationVersion: {
    type: Number,
    required: true,
    default: 1
  },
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
  roundingRule: {
    type: String,
    enum: ROUNDING_RULE_ENUM,
    default: 'ceil'
  },
  roundingRuleLabel: {
    type: String,
    default: 'Round Up (Ceiling)'
  },
  engineVersion: {
    type: String,
    default: 'saru-ai-workload-v1'
  },
  sourceSummary: {
    regular_classroom: { type: Number, default: 0 },
    daily_wfh: { type: Number, default: 0 },
    sunday_workload: { type: Number, default: 0 },
    festival_holiday: { type: Number, default: 0 },
    total: { type: Number, default: 0 }
  },
  studentPlans: {
    type: [studentPlanSchema],
    default: []
  },
  summaryStats: {
    totalClusterBStudents: { type: Number, default: 0 },
    totalTasksAssignedAcrossStudents: { type: Number, default: 0 },
    percentBreakdown: {
      100: { type: Number, default: 0 },
      75: { type: Number, default: 0 },
      50: { type: Number, default: 0 },
      25: { type: Number, default: 0 }
    },
    exclusionCounts: {
      noSunday: { type: Number, default: 0 },
      noFestival: { type: Number, default: 0 },
      noDailyWfh: { type: Number, default: 0 }
    }
  },
  recalculationCount: {
    type: Number,
    default: 1
  },
  reviewStatus: {
    type: String,
    enum: ['pending_review', 'reviewed'],
    default: 'pending_review'
  },
  reviewedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  reviewedByName: {
    type: String,
    default: ''
  },
  reviewedAt: {
    type: Date,
    default: null
  },
  reviewNote: {
    type: String,
    default: '',
    maxlength: 300
  },
  generatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  generatedAt: {
    type: Date,
    default: Date.now
  }
}, {
  timestamps: true
});

clusterBWorkloadPlanSchema.index({ batchId: 1, weekKey: 1, publicationVersion: -1 });
clusterBWorkloadPlanSchema.statics.ROUNDING_RULE_ENUM = ROUNDING_RULE_ENUM;

module.exports = mongoose.model('ClusterBWorkloadPlan', clusterBWorkloadPlanSchema);
