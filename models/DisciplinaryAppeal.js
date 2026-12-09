const mongoose = require('mongoose');

const disciplinaryAppealSchema = new mongoose.Schema({
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  studentName: {
    type: String,
    default: '',
    trim: true
  },
  studentRollNumber: {
    type: String,
    default: '',
    trim: true
  },
  studentEmail: {
    type: String,
    default: '',
    trim: true
  },
  batchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch',
    default: null,
    index: true
  },
  batchName: {
    type: String,
    default: '',
    trim: true
  },
  blockType: {
    type: String,
    enum: ['warning_limit', 'unapproved_absence', 'manual'],
    required: true
  },
  absentDateStr: {
    type: String,
    default: '',
    trim: true
  },
  blockReasonSnapshot: {
    type: String,
    default: '',
    trim: true
  },
  activeWarningCountAtSubmit: {
    type: Number,
    default: 0
  },
  letterUrl: {
    type: String,
    required: [true, 'Please upload your explanation/apology letter PDF']
  },
  studentExplanation: {
    type: String,
    required: [true, 'Please provide a brief explanation along with your letter'],
    trim: true
  },
  status: {
    type: String,
    enum: ['pending', 'approved', 'rejected'],
    default: 'pending',
    index: true
  },
  reviewedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  reviewedByName: {
    type: String,
    default: '',
    trim: true
  },
  reviewedByRole: {
    type: String,
    default: '',
    trim: true
  },
  reviewedAt: {
    type: Date,
    default: null
  },
  mentorRemarks: {
    type: String,
    default: '',
    trim: true
  }
}, {
  timestamps: true
});

disciplinaryAppealSchema.index({ studentId: 1, createdAt: -1 });
disciplinaryAppealSchema.index({ batchId: 1, status: 1, createdAt: -1 });

module.exports = mongoose.model('DisciplinaryAppeal', disciplinaryAppealSchema);
