const mongoose = require('mongoose');

const CLUSTER_COLORS = ['indigo', 'emerald', 'amber', 'sky', 'rose', 'violet'];

const clusterSchema = new mongoose.Schema({
  batchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch',
    required: true,
    index: true
  },
  name: {
    type: String,
    required: [true, 'Cluster name is required'],
    trim: true,
    maxlength: [40, 'Cluster name cannot exceed 40 characters']
  },
  description: {
    type: String,
    trim: true,
    default: ''
  },
  color: {
    type: String,
    enum: CLUSTER_COLORS,
    default: 'indigo'
  },
  workloadType: {
    type: String,
    enum: ['structured', 'flexible'],
    default: 'structured'
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  isDeleted: {
    type: Boolean,
    default: false
  },
  deletedAt: {
    type: Date,
    default: null
  }
}, {
  timestamps: true
});

// Unique cluster name among active (non-deleted) clusters within the same batch
clusterSchema.index(
  { batchId: 1, name: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } }
);
clusterSchema.index({ batchId: 1, isDeleted: 1, createdAt: 1 });

clusterSchema.statics.CLUSTER_COLORS = CLUSTER_COLORS;

module.exports = mongoose.model('Cluster', clusterSchema);
