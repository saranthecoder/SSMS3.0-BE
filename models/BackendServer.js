const mongoose = require('mongoose');

const backendServerSchema = new mongoose.Schema({
  name: {
    type: String,
    required: [true, 'Please add a server name'],
    trim: true
  },
  url: {
    type: String,
    required: [true, 'Please add a server URL'],
    trim: true,
    unique: true
  },
  isActive: {
    type: Boolean,
    default: true
  },
  status: {
    type: String,
    enum: ['online', 'offline', 'unknown'],
    default: 'unknown'
  },
  responseTime: {
    type: Number,
    default: 0
  },
  cpuUsage: {
    type: Number,
    default: null
  },
  memoryUsage: {
    type: Number,
    default: null
  },
  avgProcessingLatencyMs: {
    type: Number,
    default: 0
  },
  totalRequests: {
    type: Number,
    default: 0
  },
  probeCount: {
    type: Number,
    default: 0
  },
  requestRate: {
    type: Number,
    default: 0
  },
  requestCount: {
    type: Number,
    default: 0
  },
  reqPerMin: {
    type: Number,
    default: 0
  },
  uptimeSeconds: {
    type: Number,
    default: 0
  },
  activeConnections: {
    type: Number,
    default: 0
  },
  isPrimary: {
    type: Boolean,
    default: false
  },
  consecutiveFailures: {
    type: Number,
    default: 0
  },
  consecutiveSuccesses: {
    type: Number,
    default: 0
  },
  lastHealthCheck: {
    type: Date,
    default: null
  },
  failureReason: {
    type: String,
    default: ''
  },
  // Per-server Render free-tier tracking (each server can live in its own Render account/workspace)
  renderAccountLabel: {
    type: String,
    trim: true,
    default: ''
  },
  renderWorkspaceServiceCount: {
    type: Number,
    default: 1,
    min: 1
  },
  renderMonthlyLimitHours: {
    type: Number,
    default: 750,
    min: 0
  },
  renderConsumedHours: {
    type: Number,
    default: 0,
    min: 0
  },
  renderUsageMonth: {
    type: String,
    default: null
  },
  renderUsageSyncedAt: {
    type: Date,
    default: null
  },
  probeAccumulatedHours: {
    type: Number,
    default: 0,
    min: 0
  },
  probeUsageMonth: {
    type: String,
    default: null
  },
  lastProbeAccruedAt: {
    type: Date,
    default: null
  }
}, {
  timestamps: true
});

module.exports = mongoose.model('BackendServer', backendServerSchema);
