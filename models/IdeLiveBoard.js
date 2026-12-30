const mongoose = require('mongoose');

const ideLiveBoardSchema = new mongoose.Schema({
  scope: {
    type: String,
    enum: ['batch', 'all'],
    default: 'batch',
    index: true
  },
  batchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch',
    default: null,
    index: true
  },
  batchName: {
    type: String,
    default: '',
    trim: true
  },
  title: {
    type: String,
    default: 'Live Question / Notes',
    trim: true,
    maxlength: 140
  },
  content: {
    type: String,
    default: '',
    maxlength: 10000
  },
  updatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  updatedByName: {
    type: String,
    default: 'Mentor',
    trim: true
  }
}, {
  timestamps: true
});

ideLiveBoardSchema.index({ scope: 1, batchId: 1 }, { unique: true });

module.exports = mongoose.model('IdeLiveBoard', ideLiveBoardSchema);
