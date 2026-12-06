const mongoose = require('mongoose');

const dailyWorkloadSchema = new mongoose.Schema({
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
  clusterKey: {
    type: String,
    default: 'batch'
  },
  dateStr: {
    type: String, // format YYYY-MM-DD
    required: true
  },
  onsiteAllocated: {
    type: Boolean,
    default: true
  },
  onsiteMinHours: {
    type: Number,
    default: 4
  },
  onsiteMaxHours: {
    type: Number,
    default: 10
  },
  wfhAllocated: {
    type: Boolean,
    default: true
  },
  wfhMinHours: {
    type: Number,
    default: 4
  },
  wfhMaxHours: {
    type: Number,
    default: 10
  },
  autoWfhEnabled: {
    type: Boolean,
    default: true
  },
  autoWfhTime: {
    type: String, // HH:mm format, e.g. "19:00"
    default: '19:00'
  },
  autoWfhGranted: {
    type: Boolean,
    default: false
  },
  autoOnsiteCheckoutEnabled: {
    type: Boolean,
    default: true
  },
  autoOnsiteCheckoutTime: {
    type: String, // HH:mm format, e.g. "17:00"
    default: '17:00'
  },
  autoOnsiteCheckoutDone: {
    type: Boolean,
    default: false
  },
  notes: {
    type: String,
    default: ''
  },
  restrictedToGranted: {
    type: Boolean,
    default: false
  },
  activatedStudentIds: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  }],
  updatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  }
}, {
  timestamps: true
});

// One daily workload record per batch (+ optional cluster) per day
dailyWorkloadSchema.index({ batchId: 1, clusterKey: 1, dateStr: 1 }, { unique: true });
dailyWorkloadSchema.index({ batchId: 1, dateStr: 1 });

let _indexSyncDone = false;
dailyWorkloadSchema.statics.ensureClusterIndexes = async function () {
  if (_indexSyncDone) return;
  try {
    await this.updateMany(
      { $or: [{ clusterKey: { $exists: false } }, { clusterKey: null }, { clusterKey: '' }] },
      { $set: { clusterKey: 'batch', clusterId: null } }
    );
    const indexes = await this.collection.indexes();
    const legacy = indexes.find(
      idx => idx.name === 'batchId_1_dateStr_1' || (idx.unique && idx.key?.batchId === 1 && idx.key?.dateStr === 1 && !idx.key?.clusterKey)
    );
    if (legacy) {
      await this.collection.dropIndex(legacy.name);
    }
    await this.createIndexes();
    _indexSyncDone = true;
  } catch (err) {
    console.warn('DailyWorkload index sync warning:', err.message);
  }
};

module.exports = mongoose.model('DailyWorkload', dailyWorkloadSchema);
