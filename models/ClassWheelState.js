const mongoose = require('mongoose');

const winnerEntrySchema = new mongoose.Schema(
  {
    studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    name: { type: String, required: true },
    rollNumber: { type: String, default: '' },
    clusterName: { type: String, default: '' },
    selectedAt: { type: Date, default: Date.now }
  },
  { _id: false }
);

const wheelStudentSchema = new mongoose.Schema(
  {
    studentId: { type: String, required: true },
    name: { type: String, required: true },
    rollNumber: { type: String, default: '' },
    clusterName: { type: String, default: '' }
  },
  { _id: false }
);

const classWheelStateSchema = new mongoose.Schema(
  {
    scopeKey: { type: String, required: true, unique: true, index: true },
    batchId: { type: mongoose.Schema.Types.ObjectId, ref: 'Batch', required: true, index: true },
    clusterId: { type: String, default: 'all' },
    batchName: { type: String, default: '' },
    // Persisted IDs of students already selected in previous Viva spins (removed until Reset)
    selectedStudentIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
    recentWinners: [winnerEntrySchema],
    // Live session snapshot so late joiners / refreshes restore the exact wheel & spin
    isOpen: { type: Boolean, default: false, index: true },
    sessionId: { type: String, default: '' },
    hostId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    hostName: { type: String, default: '' },
    currentStudents: [wheelStudentSchema],
    lastSpin: {
      spinId: { type: String, default: '' },
      winnerIndex: { type: Number, default: -1 },
      winner: { type: wheelStudentSchema, default: null },
      targetRotation: { type: Number, default: 0 },
      spinStartedAt: { type: Number, default: 0 },
      durationMs: { type: Number, default: 5500 }
    }
  },
  { timestamps: true }
);

module.exports = mongoose.model('ClassWheelState', classWheelStateSchema);
