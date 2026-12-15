const mongoose = require('mongoose');

const taskSchema = new mongoose.Schema({
  title: {
    type: String,
    required: [true, 'Please add a task title'],
    trim: true,
    maxlength: [100, 'Title can not be more than 100 characters']
  },
  description: {
    type: String, // Kept for backwards compatibility or big text instructions
    required: false
  },
  taskType: {
    type: String,
    enum: ['text', 'file', 'link', 'coding'],
    default: 'text'
  },
  codingSpec: {
    difficulty: {
      type: String,
      enum: ['Easy', 'Medium', 'Hard'],
      default: 'Medium'
    },
    allowedLanguages: {
      type: [String],
      default: ['python', 'cpp', 'java', 'c', 'javascript']
    },
    defaultLanguage: {
      type: String,
      default: 'python'
    },
    starterFiles: [{
      filename: { type: String, required: true },
      content: { type: String, default: '' },
      language: { type: String, default: 'python' }
    }],
    expectedTimeComplexity: {
      type: String,
      default: 'O(N)'
    },
    expectedSpaceComplexity: {
      type: String,
      default: 'O(1)'
    },
    optimalApproach: {
      type: String,
      default: ''
    },
    constraints: {
      type: String,
      default: ''
    },
    timeLimitMs: {
      type: Number,
      default: 5000
    },
    memoryLimitKb: {
      type: Number,
      default: 262144
    },
    testCases: [{
      input: { type: String, default: '' },
      expectedOutput: { type: String, default: '' },
      isSample: { type: Boolean, default: true },
      explanation: { type: String, default: '' },
      weight: { type: Number, default: 1 }
    }]
  },
  category: {
    type: String,
    enum: ['CW', 'HW', 'General', 'Project'],
    default: 'General'
  },
  workloadCategory: {
    type: String,
    enum: ['regular_classroom', 'daily_wfh', 'sunday_workload', 'festival_holiday'],
    default: 'regular_classroom'
  },
  fileUrl: {
    type: String
  },
  linkUrl: {
    type: String
  },
  dueDate: {
    type: Date,
    required: [function() { return this.status !== 'draft'; }, 'Please add a due date'],
    default: null
  },
  maxMarks: {
    type: Number,
    required: [function() { return this.status !== 'draft'; }, 'Please add maximum marks'],
    default: 10
  },
  status: {
    type: String,
    enum: ['published', 'draft'],
    default: 'published',
    index: true
  },
  batchId: {
    type: mongoose.Schema.ObjectId,
    ref: 'Batch',
    required: true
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
  createdBy: {
    type: mongoose.Schema.ObjectId,
    ref: 'User',
    required: true
  },
  scheduledAt: {
    type: Date
  },
  isOptional: {
    type: Boolean,
    default: false
  },
  requiredLinks: [{
    label: { type: String, required: true },
    isMandatory: { type: Boolean, default: true }
  }]
}, {
  timestamps: true
});

taskSchema.index({ batchId: 1, createdAt: -1 });
taskSchema.index({ batchId: 1, status: 1, createdAt: -1 });
taskSchema.index({ batchId: 1, clusterId: 1, createdAt: -1 });
taskSchema.index({ batchId: 1, scheduledAt: 1 });
taskSchema.index({ createdAt: -1 });

module.exports = mongoose.model('Task', taskSchema);
