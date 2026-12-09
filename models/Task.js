const mongoose = require('mongoose');

const taskSchema = new mongoose.Schema({
  title: {
    type: String,
    required: [true, 'Please add a task title'],
    trim: true,
    maxlength: [100, 'Title can not be more than 100 characters']
  },
  description: {
    type: String, // Kept for backwards compatibility or big text instructions
    required: false
  },
  taskType: {
    type: String,
    enum: ['text', 'file', 'link'],
    default: 'text'
  },
  category: {
    type: String,
    enum: ['CW', 'HW', 'General', 'Project'],
    default: 'General'
  },
  fileUrl: {
    type: String
  },
  linkUrl: {
    type: String
  },
  dueDate: {
    type: Date,
    required: [function() { return this.status !== 'draft'; }, 'Please add a due date'],
    default: null
  },
  maxMarks: {
    type: Number,
    required: [function() { return this.status !== 'draft'; }, 'Please add maximum marks'],
    default: 10
  },
  status: {
    type: String,
    enum: ['published', 'draft'],
    default: 'published',
    index: true
  },
  batchId: {
    type: mongoose.Schema.ObjectId,
    ref: 'Batch',
    required: true
  },
  clusterId: {
    type: mongoose.Schema.ObjectId,
    ref: 'Cluster',
    default: null
  },
  clusterNameSnapshot: {
    type: String,
    default: ''
  },
  createdBy: {
    type: mongoose.Schema.ObjectId,
    ref: 'User',
    required: true
  },
  scheduledAt: {
    type: Date
  },
  requiredLinks: [{
    label: { type: String, required: true },
    isMandatory: { type: Boolean, default: true }
  }]
}, {
  timestamps: true
});

taskSchema.index({ batchId: 1, createdAt: -1 });
taskSchema.index({ batchId: 1, status: 1, createdAt: -1 });
taskSchema.index({ batchId: 1, clusterId: 1, createdAt: -1 });
taskSchema.index({ batchId: 1, scheduledAt: 1 });
taskSchema.index({ createdAt: -1 });

module.exports = mongoose.model('Task', taskSchema);
