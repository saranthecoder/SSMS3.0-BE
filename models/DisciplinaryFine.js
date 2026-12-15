const mongoose = require('mongoose');

const disciplinaryFineSchema = new mongoose.Schema({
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
  issuedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  issuedByName: {
    type: String,
    required: true,
    trim: true
  },
  issuedByRole: {
    type: String,
    enum: ['mentor', 'admin'],
    required: true
  },
  category: {
    type: String,
    default: 'Monetary Fine',
    trim: true
  },
  reason: {
    type: String,
    required: [true, 'Please provide a reason for issuing this monetary fine'],
    trim: true
  },
  fineMode: {
    type: String,
    enum: ['fixed', 'percent'],
    default: 'fixed'
  },
  fineValue: {
    type: Number,
    required: true,
    min: 1
  },
  coinsBefore: {
    type: Number,
    default: 0
  },
  coinsDeducted: {
    type: Number,
    default: 0
  },
  coinsAfter: {
    type: Number,
    default: 0
  }
}, {
  timestamps: true
});

disciplinaryFineSchema.index({ studentId: 1, createdAt: -1 });
disciplinaryFineSchema.index({ batchId: 1, createdAt: -1 });

module.exports = mongoose.model('DisciplinaryFine', disciplinaryFineSchema);
