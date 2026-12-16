const mongoose = require('mongoose');

const leetcodeSchema = new mongoose.Schema({
  title: {
    type: String,
    required: true
  },
  problemLink: {
    type: String,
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
  clusterNameSnapshot: {
    type: String,
    trim: true,
    default: ''
  },
  deadline: {
    type: Date,
    required: true
  },
  rewardDeadline: {
    type: Date,
    default: null
  },
  processed: {
    type: Boolean,
    default: false
  },
  scheduledAt: {
    type: Date
  },
  optionalForClusterB: {
    type: Boolean,
    default: false
  }
}, {
  timestamps: true
});

leetcodeSchema.index({ batchId: 1 });
leetcodeSchema.index({ batchId: 1, clusterId: 1, createdAt: -1 });

module.exports = mongoose.model('Leetcode', leetcodeSchema);
