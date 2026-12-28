const mongoose = require('mongoose');

const hiddenCaseUnlockSchema = new mongoose.Schema({
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  taskId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Task',
    required: true,
    index: true
  },
  caseIndex: {
    type: Number,
    required: true
  },
  costDiamonds: {
    type: Number,
    default: 1
  },
  unlockedAt: {
    type: Date,
    default: Date.now
  }
}, {
  timestamps: true
});

hiddenCaseUnlockSchema.index({ studentId: 1, taskId: 1, caseIndex: 1 }, { unique: true });

module.exports = mongoose.model('HiddenCaseUnlock', hiddenCaseUnlockSchema);
