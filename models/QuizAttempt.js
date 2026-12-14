const mongoose = require('mongoose');

const quizAnswerSchema = new mongoose.Schema({
  questionId: {
    type: mongoose.Schema.Types.ObjectId,
    required: true
  },
  selectedOptionIndex: {
    type: Number,
    default: null
  },
  markedForReview: {
    type: Boolean,
    default: false
  },
  visited: {
    type: Boolean,
    default: false
  },
  updatedAt: {
    type: Date,
    default: Date.now
  }
}, { _id: false });

const quizViolationSchema = new mongoose.Schema({
  type: {
    type: String,
    enum: [
      'tab_switch',
      'window_blur',
      'fullscreen_exit',
      'esc_key',
      'shortcut_blocked',
      'no_face',
      'multiple_faces',
      'audio_detected',
      'screen_share_stopped',
      'camera_stopped'
    ],
    required: true
  },
  detail: {
    type: String,
    default: '',
    trim: true
  },
  timestamp: {
    type: Date,
    default: Date.now
  }
}, { _id: false });

const optionOrderSchema = new mongoose.Schema({
  questionId: {
    type: mongoose.Schema.Types.ObjectId,
    required: true
  },
  order: {
    type: [Number],
    default: []
  }
}, { _id: false });

const quizAttemptSchema = new mongoose.Schema({
  quizId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Quiz',
    required: true
  },
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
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
  startedAt: {
    type: Date,
    required: true,
    default: Date.now
  },
  expiresAt: {
    type: Date,
    required: true
  },
  submittedAt: {
    type: Date,
    default: null
  },
  status: {
    type: String,
    enum: ['in_progress', 'submitted', 'auto_submitted', 'locked'],
    default: 'in_progress'
  },
  attemptNumber: {
    type: Number,
    default: 1,
    min: 1
  },
  questionOrder: {
    type: [mongoose.Schema.Types.ObjectId],
    default: []
  },
  optionOrders: {
    type: [optionOrderSchema],
    default: []
  },
  answers: {
    type: [quizAnswerSchema],
    default: []
  },
  violationCount: {
    type: Number,
    default: 0
  },
  violations: {
    type: [quizViolationSchema],
    default: []
  },
  obtainedMarks: {
    type: Number,
    default: 0
  },
  totalMarks: {
    type: Number,
    default: 0
  },
  correctCount: {
    type: Number,
    default: 0
  },
  wrongCount: {
    type: Number,
    default: 0
  },
  unansweredCount: {
    type: Number,
    default: 0
  },
  percentage: {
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
  rewardAwarded: {
    type: Boolean,
    default: false
  }
}, { timestamps: true });

quizAttemptSchema.index({ quizId: 1, studentId: 1, attemptNumber: 1 }, { unique: true });
quizAttemptSchema.index({ studentId: 1, status: 1 });

let attemptIndexReady = false;
quizAttemptSchema.statics.ensureAttemptIndexes = async function () {
  if (attemptIndexReady) return;
  try {
    const indexes = await this.collection.indexes();
    const legacyIdx = indexes.find(idx => idx.name === 'quizId_1_studentId_1');
    if (legacyIdx) {
      await this.collection.dropIndex('quizId_1_studentId_1');
    }
    await this.createIndexes();
    attemptIndexReady = true;
  } catch (err) {
    if (err?.code === 26 || err?.codeName === 'NamespaceNotFound') {
      attemptIndexReady = true;
    } else {
      console.warn('QuizAttempt index migration warning:', err.message);
    }
  }
};

module.exports = mongoose.model('QuizAttempt', quizAttemptSchema);
