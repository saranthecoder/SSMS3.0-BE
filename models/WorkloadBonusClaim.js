const mongoose = require('mongoose');

const workloadBonusClaimSchema = new mongoose.Schema({
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  dateStr: {
    type: String, // YYYY-MM-DD (IST)
    required: true,
    index: true
  },
  track: {
    type: String,
    enum: ['onsite', 'wfh'],
    required: true
  },
  milestone: {
    type: Number,
    enum: [25, 50, 75, 100],
    required: true
  },
  coinsAwarded: {
    type: Number,
    required: true
  },
  completedAtClaim: {
    type: Number,
    default: 0
  },
  totalAtClaim: {
    type: Number,
    default: 0
  },
  autoClaimed: {
    type: Boolean,
    default: false
  },
  claimedAt: {
    type: Date,
    default: Date.now
  }
}, {
  timestamps: true
});

workloadBonusClaimSchema.index(
  { studentId: 1, dateStr: 1, track: 1, milestone: 1 },
  { unique: true }
);

module.exports = mongoose.model('WorkloadBonusClaim', workloadBonusClaimSchema);
