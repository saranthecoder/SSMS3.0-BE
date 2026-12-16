const mongoose = require('mongoose');

const gradeSchema = new mongoose.Schema({
  submissionId: {
    type: mongoose.Schema.ObjectId,
    ref: 'Submission',
    required: true,
    unique: true
  },
  marksObtained: {
    type: Number,
    required: [true, 'Please add marks obtained']
  },
  rawMarks: {
    type: Number
  },
  latePenalty: {
    type: Number,
    default: 0
  },
  delayHours: {
    type: Number,
    default: 0
  },
  feedback: {
    type: String,
    required: [true, 'Please add feedback']
  },
  reviewedBy: {
    type: mongoose.Schema.ObjectId,
    ref: 'User',
    required: true
  },
  evaluationSource: {
    type: String,
    enum: ['manual', 'saru_ai'],
    default: 'manual'
  },
  evaluatedByName: {
    type: String,
    trim: true,
    default: ''
  },
  reviewedAt: {
    type: Date,
    default: Date.now
  }
}, {
  timestamps: true
});

module.exports = mongoose.model('Grade', gradeSchema);
