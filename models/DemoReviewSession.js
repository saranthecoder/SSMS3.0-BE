const mongoose = require('mongoose');

const anonymousReviewSchema = new mongoose.Schema({
  // STRICT ANONYMITY: No reviewerId, reviewerName, email, or rollNumber is EVER stored!
  communication: {
    type: Number,
    min: 1,
    max: 5,
    default: null
  },
  understanding: {
    type: Number,
    min: 1,
    max: 5,
    default: null
  },
  rating: {
    // Overall Rating (1-5)
    type: Number,
    required: true,
    min: 1,
    max: 5
  },
  suggestion: {
    type: String,
    default: '',
    trim: true,
    maxlength: 600
  },
  likedByPresenter: {
    type: Boolean,
    default: false
  },
  likedAt: {
    type: Date,
    default: null
  },
  reportedByPresenter: {
    type: Boolean,
    default: false
  },
  reportedAt: {
    type: Date,
    default: null
  },
  reportReason: {
    type: String,
    default: '',
    trim: true,
    maxlength: 300
  },
  // AES-256-GCM encrypted reviewer ID (select: false — NEVER returned in any student API/PDF/socket)
  // Used strictly server-side so Likes credit reviewers anonymously & Mentor/Admin can inspect reported reviews.
  reviewerToken: {
    type: String,
    default: '',
    select: false
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
}, { _id: true });

const demoReviewSessionSchema = new mongoose.Schema({
  presenterId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  presenterName: {
    type: String,
    required: true,
    trim: true
  },
  presenterRollNumber: {
    type: String,
    default: '',
    trim: true
  },
  batchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch',
    required: true,
    index: true
  },
  batchName: {
    type: String,
    default: '',
    trim: true
  },
  topic: {
    type: String,
    default: 'Student Demo Presentation',
    trim: true,
    maxlength: 140
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  createdByName: {
    type: String,
    default: 'Mentor',
    trim: true
  },
  status: {
    type: String,
    enum: ['open', 'closed'],
    default: 'open',
    index: true
  },
  expiresAt: {
    type: Date,
    default: null,
    index: true
  },
  closedAt: {
    type: Date,
    default: null
  },
  // One-way HMAC-SHA256 hash of (sessionId:reviewerId) solely to prevent duplicate submissions
  // without storing or revealing who submitted which rating/suggestion.
  submittedReviewerHashes: {
    type: [String],
    default: [],
    select: false
  },
  reviews: {
    type: [anonymousReviewSchema],
    default: []
  },
  totalReviews: {
    type: Number,
    default: 0
  },
  avgRating: {
    type: Number,
    default: 0
  },
  avgCommunication: {
    type: Number,
    default: 0
  },
  avgUnderstanding: {
    type: Number,
    default: 0
  }
}, {
  timestamps: true
});

demoReviewSessionSchema.index({ batchId: 1, status: 1, createdAt: -1 });
demoReviewSessionSchema.index({ status: 1, expiresAt: 1 });
demoReviewSessionSchema.index({ presenterId: 1, createdAt: -1 });

module.exports = mongoose.model('DemoReviewSession', demoReviewSessionSchema);
