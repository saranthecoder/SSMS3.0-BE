const mongoose = require('mongoose');

const poolRecipientSchema = new mongoose.Schema({
  rank: {
    type: Number,
    required: true,
    enum: [1, 2, 3]
  },
  sharePercent: {
    type: Number,
    required: true
  },
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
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
  clusterName: {
    type: String,
    default: '',
    trim: true
  },
  overallScore: {
    type: Number,
    default: 0
  },
  coinsAwarded: {
    type: Number,
    required: true,
    min: 0
  },
  coinsAfter: {
    type: Number,
    default: 0
  }
}, { _id: false });

const warningPoolDistributionSchema = new mongoose.Schema({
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
  totalPoolCoins: {
    type: Number,
    required: true,
    min: 0
  },
  totalDistributedCoins: {
    type: Number,
    required: true,
    min: 0
  },
  warningCardCount: {
    type: Number,
    default: 0
  },
  warningCardIds: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'WarningCard'
  }],
  recipients: {
    type: [poolRecipientSchema],
    default: []
  },
  distributedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  distributedByName: {
    type: String,
    required: true,
    trim: true
  },
  distributedByRole: {
    type: String,
    enum: ['mentor', 'admin'],
    required: true
  },
  note: {
    type: String,
    default: '',
    trim: true
  }
}, { timestamps: true });

warningPoolDistributionSchema.index({ batchId: 1, createdAt: -1 });

module.exports = mongoose.model('WarningPoolDistribution', warningPoolDistributionSchema);
