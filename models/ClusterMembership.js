const mongoose = require('mongoose');

const clusterMembershipSchema = new mongoose.Schema({
  batchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch',
    required: true
  },
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  enrollmentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Enrollment',
    required: true
  },
  clusterId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Cluster',
    required: true
  },
  clusterNameSnapshot: {
    type: String,
    required: true,
    trim: true
  },
  joinedAt: {
    type: Date,
    required: true,
    default: Date.now
  },
  joinedDateStr: {
    type: String, // IST YYYY-MM-DD
    required: true
  },
  leftAt: {
    type: Date,
    default: null // null indicates active membership
  },
  leftDateStr: {
    type: String, // IST YYYY-MM-DD | null
    default: null
  },
  effectiveFromDateStr: {
    type: String,
    default: ''
  },
  shiftReason: {
    type: String,
    enum: ['assigned', 'shifted', 'removed', 'cluster_deleted', 'reset', 'preference_update'],
    default: 'assigned'
  },
  preferencesSnapshot: {
    workloadPercent: {
      type: Number,
      enum: [25, 50, 75, 100],
      default: 100
    },
    excludeSundayWorkload: {
      type: Boolean,
      default: false
    },
    excludeFestivalWorkload: {
      type: Boolean,
      default: false
    },
    excludeDailyWfhWorkload: {
      type: Boolean,
      default: false
    }
  },
  changedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  }
}, {
  timestamps: true
});

clusterMembershipSchema.index({ batchId: 1, studentId: 1, joinedAt: 1 });
clusterMembershipSchema.index({ studentId: 1, leftAt: 1 });
clusterMembershipSchema.index({ clusterId: 1, leftAt: 1 });

module.exports = mongoose.model('ClusterMembership', clusterMembershipSchema);
