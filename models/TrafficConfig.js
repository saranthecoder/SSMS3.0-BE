const mongoose = require('mongoose');

const trafficConfigSchema = new mongoose.Schema({
  policy: {
    type: String,
    enum: ['round-robin', 'failover', 'latency', 'cpu-adaptive', 'manual'],
    default: 'round-robin'
  },
  autoSplitUpgraded: {
    type: Boolean,
    default: false
  },
  cpuThreshold: {
    type: Number,
    default: 80
  },
  manualSelectedServerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'BackendServer',
    default: null
  },
  pingIntervalMinutes: {
    type: Number,
    default: 5
  },
  pingIntervalSeconds: {
    type: Number,
    default: 300
  },
  requestsPerPing: {
    type: Number,
    default: 1
  },
  maintenanceMode: {
    enabled: { type: Boolean, default: false },
    endsAt: { type: Date, default: null },
    message: { type: String, default: '' },
    startedAt: { type: Date, default: null },
    startedByName: { type: String, default: '' }
  }
}, {
  timestamps: true
});

module.exports = mongoose.model('TrafficConfig', trafficConfigSchema);
