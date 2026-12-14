const mongoose = require('mongoose');

const submissionSchema = new mongoose.Schema({
  taskId: {
    type: mongoose.Schema.ObjectId,
    ref: 'Task',
    required: true
  },
  studentId: {
    type: mongoose.Schema.ObjectId,
    ref: 'User',
    required: true
  },
  submissionType: {
    type: String,
    enum: ['text', 'file', 'link'],
    required: [true, 'Please provide a submission type']
  },
  textContent: {
    type: String
  },
  fileUrl: {
    type: String
  },
  linkUrl: {
    type: String
  },
  githubLink: {
    type: String
  },
  liveLink: {
    type: String
  },
  remarks: {
    type: String,
    maxlength: [500, 'Remarks cannot exceed 500 characters']
  },
  status: {
    type: String,
    enum: ['submitted', 'graded', 'resubmit'],
    default: 'submitted'
  },
  submittedAt: {
    type: Date,
    default: Date.now
  },
  isLate: {
    type: Boolean,
    default: false
  },
  delayHours: {
    type: Number,
    default: 0
  },
  latePenalty: {
    type: Number,
    default: 0
  },
  coinsAwarded: {
    type: Number,
    default: 0
  },
  xpAwarded: {
    type: Number,
    default: 0
  },
  submittedLinks: [{
    label: { type: String, required: true },
    url: { type: String, required: false }
  }]
}, {
  timestamps: true
});

// A student should only have one submission per task
submissionSchema.index({ taskId: 1, studentId: 1 }, { unique: true });
submissionSchema.index({ studentId: 1, status: 1 });
submissionSchema.index({ taskId: 1, status: 1 });
submissionSchema.index({ taskId: 1, status: 1, createdAt: -1 });
submissionSchema.index({ status: 1, createdAt: -1 });
submissionSchema.index({ submittedAt: -1 });
submissionSchema.index({ createdAt: -1 });

module.exports = mongoose.model('Submission', submissionSchema);
