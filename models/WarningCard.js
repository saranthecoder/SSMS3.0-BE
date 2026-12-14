const mongoose = require('mongoose');

const warningCardSchema = new mongoose.Schema({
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
  cardNumber: {
    type: Number,
    required: true,
    min: 1
  },
  category: {
    type: String,
    default: 'General Conduct',
    trim: true
  },
  reason: {
    type: String,
    required: [true, 'Please provide a reason for issuing this warning card'],
    trim: true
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
  },
  penaltyPercent: {
    type: Number,
    default: 50
  },
  triggeredBlock: {
    type: Boolean,
    default: false
  },
  status: {
    type: String,
    enum: ['active', 'resolved'],
    default: 'active',
    index: true
  },
  resolvedAt: {
    type: Date,
    default: null
  },
  resolvedByLetterId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'DisciplinaryAppeal',
    default: null
  },
  poolDistributed: {
    type: Boolean,
    default: false,
    index: true
  },
  distributedAt: {
    type: Date,
    default: null
  },
  distributionBatchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch',
    default: null
  },
  distributionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'WarningPoolDistribution',
    default: null
  }
}, {
  timestamps: true
});

warningCardSchema.index({ studentId: 1, status: 1, createdAt: -1 });

module.exports = mongoose.model('WarningCard', warningCardSchema);
