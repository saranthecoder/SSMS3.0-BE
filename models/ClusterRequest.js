const mongoose = require('mongoose');

const clusterRequestSchema = new mongoose.Schema({
  batchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch',
    required: true,
    index: true
  },
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  enrollmentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Enrollment',
    default: null
  },
  requestType: {
    type: String,
    enum: ['join', 'shift'],
    required: true
  },
  fromClusterId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Cluster',
    default: null
  },
  fromClusterNameSnapshot: {
    type: String,
    trim: true,
    default: ''
  },
  targetClusterId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Cluster',
    required: true
  },
  targetClusterNameSnapshot: {
    type: String,
    trim: true,
    default: ''
  },
  reason: {
    type: String,
    trim: true,
    maxlength: 300,
    default: ''
  },
  status: {
    type: String,
    enum: ['pending', 'approved', 'rejected', 'cancelled'],
    default: 'pending',
    index: true
  },
  requestMonthKey: {
    type: String,
    trim: true,
    required: true,
    index: true
  },
  reviewedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  reviewedAt: {
    type: Date,
    default: null
  },
  reviewNote: {
    type: String,
    trim: true,
    maxlength: 300,
    default: ''
  }
}, { timestamps: true });

clusterRequestSchema.index({ batchId: 1, status: 1, createdAt: -1 });
clusterRequestSchema.index({ studentId: 1, batchId: 1, status: 1, createdAt: -1 });
clusterRequestSchema.index({ studentId: 1, batchId: 1, requestType: 1, status: 1, requestMonthKey: 1 });

module.exports = mongoose.model('ClusterRequest', clusterRequestSchema);
