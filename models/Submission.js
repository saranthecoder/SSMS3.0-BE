const mongoose = require('mongoose');

const submissionSchema = new mongoose.Schema({
  taskId: {
    type: mongoose.Schema.ObjectId,
    ref: 'Task',
    required: true
  },
  studentId: {
    type: mongoose.Schema.ObjectId,
    ref: 'User',
    required: true
  },
  submissionType: {
    type: String,
    enum: ['text', 'file', 'link', 'coding'],
    required: [true, 'Please provide a submission type']
  },
  codingResult: {
    language: { type: String, default: 'python' },
    entryFile: { type: String, default: 'main.py' },
    files: [{
      filename: { type: String, required: true },
      content: { type: String, default: '' }
    }],
    passedTestCases: { type: Number, default: 0 },
    totalTestCases: { type: Number, default: 0 },
    testCaseDetails: [{
      index: { type: Number, required: true },
      isSample: { type: Boolean, default: true },
      passed: { type: Boolean, default: false },
      runtimeMs: { type: Number, default: 0 },
      status: { type: String, default: 'Passed' },
      actualOutput: { type: String, default: '' },
      error: { type: String, default: '' }
    }],
    runtimeMs: { type: Number, default: 0 },
    memoryKb: { type: Number, default: 0 },
    saruComplexity: {
      timeComplexity: { type: String, default: '' },
      spaceComplexity: { type: String, default: '' },
      timeExplanation: { type: String, default: '' },
      spaceExplanation: { type: String, default: '' },
      meetsExpectedTC: { type: Boolean, default: false },
      meetsExpectedSC: { type: Boolean, default: false },
      recommendation: { type: String, default: '' }
    },
    antiCheat: {
      keystrokeCount: { type: Number, default: 0 },
      pasteBlockedCount: { type: Number, default: 0 },
      runCount: { type: Number, default: 0 }
    },
    evaluationStatus: {
      type: String,
      enum: ['none', 'queued', 'compiling', 'completed', 'failed'],
      default: 'none'
    },
    queuedAt: { type: Date, default: null },
    evaluationStartedAt: { type: Date, default: null },
    evaluatedAt: { type: Date, default: null },
    retryCount: { type: Number, default: 0 },
    evaluationError: { type: String, default: '' },
    claimToken: { type: String, default: '' }
  },
  textContent: {
    type: String
  },
  fileUrl: {
    type: String
  },
  linkUrl: {
    type: String
  },
  githubLink: {
    type: String
  },
  liveLink: {
    type: String
  },
  remarks: {
    type: String,
    maxlength: [500, 'Remarks cannot exceed 500 characters']
  },
  status: {
    type: String,
    enum: ['submitted', 'graded', 'resubmit'],
    default: 'submitted'
  },
  submittedAt: {
    type: Date,
    default: Date.now
  },
  isLate: {
    type: Boolean,
    default: false
  },
  delayHours: {
    type: Number,
    default: 0
  },
  latePenalty: {
    type: Number,
    default: 0
  },
  coinsAwarded: {
    type: Number,
    default: 0
  },
  xpAwarded: {
    type: Number,
    default: 0
  },
  submittedLinks: [{
    label: { type: String, required: true },
    url: { type: String, required: false }
  }]
}, {
  timestamps: true
});

// A student should only have one submission per task
submissionSchema.index({ taskId: 1, studentId: 1 }, { unique: true });
submissionSchema.index({ studentId: 1, status: 1 });
submissionSchema.index({ taskId: 1, status: 1 });
submissionSchema.index({ taskId: 1, status: 1, createdAt: -1 });
submissionSchema.index({ status: 1, createdAt: -1 });
submissionSchema.index({ submissionType: 1, status: 1, 'codingResult.evaluationStatus': 1, updatedAt: 1 });
submissionSchema.index({ submittedAt: -1 });
submissionSchema.index({ createdAt: -1 });

module.exports = mongoose.model('Submission', submissionSchema);
