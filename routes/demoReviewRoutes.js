const express = require('express');
const router = express.Router();
const {
  createDemoReview,
  getMentorDemoReviews,
  closeDemoReview,
  deleteDemoReview,
  getActiveDemoReviewsForStudent,
  submitAnonymousDemoReview,
  getMyReceivedDemoReviews,
  toggleDemoReviewLike,
  reportDemoReview
} = require('../controllers/demoReviewController');
const { protect, mentorOrAdmin } = require('../middleware/authMiddleware');

// Student endpoints (strictly anonymous)
router.get('/active', protect, getActiveDemoReviewsForStudent);
router.get('/my-received', protect, getMyReceivedDemoReviews);
router.post('/:id/submit', protect, submitAnonymousDemoReview);
router.post('/:id/reviews/:reviewId/toggle-like', protect, toggleDemoReviewLike);
router.post('/:id/reviews/:reviewId/report', protect, reportDemoReview);

// Mentor / Admin endpoints (aggregate + strictly anonymous)
router.post('/', protect, mentorOrAdmin, createDemoReview);
router.get('/mentor', protect, mentorOrAdmin, getMentorDemoReviews);
router.put('/:id/close', protect, mentorOrAdmin, closeDemoReview);
router.delete('/:id', protect, mentorOrAdmin, deleteDemoReview);

module.exports = router;
