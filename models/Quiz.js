const mongoose = require('mongoose');

const quizQuestionSchema = new mongoose.Schema({
  questionText: {
    type: String,
    required: true,
    trim: true
  },
  options: {
    type: [String],
    required: true,
    validate: {
      validator: (arr) => Array.isArray(arr) && arr.length >= 2 && arr.length <= 6,
      message: 'Each question must have between 2 and 6 options.'
    }
  },
  correctOptionIndex: {
    type: Number,
    required: true,
    min: 0
  },
  marks: {
    type: Number,
    default: 1,
    min: 0.25
  },
  explanation: {
    type: String,
    default: '',
    trim: true
  }
}, { _id: true });

const quizSchema = new mongoose.Schema({
  title: {
    type: String,
    required: true,
    trim: true
  },
  description: {
    type: String,
    default: '',
    trim: true
  },
  instructions: {
    type: String,
    default: 'Read every question carefully. Do not exit fullscreen, switch tabs, or press Esc during the exam.',
    trim: true
  },
  batchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch',
    required: true
  },
  clusterId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Cluster',
    default: null
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  sourceSheetUrl: {
    type: String,
    default: '',
    trim: true
  },
  defaultMarksPerQuestion: {
    type: Number,
    default: 1,
    min: 0.25
  },
  negativeMarking: {
    type: Number,
    default: 0,
    min: 0
  },
  startTime: {
    type: Date,
    required: true
  },
  endTime: {
    type: Date,
    default: null
  },
  durationMinutes: {
    type: Number,
    required: true,
    min: 1,
    max: 360
  },
  maxAttempts: {
    type: Number,
    default: null,
    min: 0,
    max: 100
  },
  rewardCoins: {
    type: Number,
    default: 100,
    min: 0
  },
  rewardXP: {
    type: Number,
    default: 10,
    min: 0
  },
  requireFullscreen: {
    type: Boolean,
    default: true
  },
  maxViolationsAllowed: {
    type: Number,
    default: 3,
    min: 1,
    max: 10
  },
  autoSubmitOnMaxViolations: {
    type: Boolean,
    default: true
  },
  shuffleQuestions: {
    type: Boolean,
    default: false
  },
  shuffleOptions: {
    type: Boolean,
    default: false
  },
  resultVisibility: {
    type: String,
    enum: ['after_submit', 'after_end_time', 'manual'],
    default: 'after_submit'
  },
  status: {
    type: String,
    enum: ['draft', 'published', 'closed'],
    default: 'draft'
  },
  questions: {
    type: [quizQuestionSchema],
    default: []
  }
}, { timestamps: true });

quizSchema.index({ batchId: 1, status: 1, startTime: -1 });

module.exports = mongoose.model('Quiz', quizSchema);
