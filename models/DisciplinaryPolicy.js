const mongoose = require('mongoose');

const policySectionSchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true },
  badge: { type: String, default: 'Policy', trim: true },
  severity: {
    type: String,
    enum: ['warning', 'danger', 'info', 'success'],
    default: 'info'
  },
  summary: { type: String, default: '', trim: true },
  clauses: { type: [String], default: [] }
}, { _id: true });

const disciplinaryPolicySchema = new mongoose.Schema({
  scopeKey: {
    type: String,
    required: true,
    unique: true,
    default: 'global'
  },
  batchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch',
    default: null
  },
  title: {
    type: String,
    default: 'Institutional Disciplinary Policies & Code of Conduct',
    trim: true
  },
  subtitle: {
    type: String,
    default: 'Official student conduct, warning card penalties, attendance compliance, and panel restoration act.',
    trim: true
  },
  maxWarningsBeforeBlock: {
    type: Number,
    default: 5,
    min: 1,
    max: 10
  },
  policyVersion: {
    type: Number,
    default: 2
  },
  coinPenaltyPercent: {
    type: Number,
    default: 50,
    min: 0,
    max: 100
  },
  autoBlockOnUnapprovedAbsence: {
    type: Boolean,
    default: true
  },
  requireLetterApprovalToUnblock: {
    type: Boolean,
    default: true
  },
  sections: {
    type: [policySectionSchema],
    default: []
  },
  customNotice: {
    type: String,
    default: 'All disciplinary holds, warning cards, and coin penalties are logged permanently for academic & placement review.',
    trim: true
  },
  updatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  updatedByName: {
    type: String,
    default: 'System',
    trim: true
  },
  updatedByRole: {
    type: String,
    default: 'admin',
    trim: true
  }
}, {
  timestamps: true
});

module.exports = mongoose.model('DisciplinaryPolicy', disciplinaryPolicySchema);
