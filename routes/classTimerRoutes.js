const express = require('express');
const router = express.Router();
const {
  createClassTimer,
  pauseClassTimer,
  resumeClassTimer,
  adjustClassTimer,
  stopClassTimer,
  getManagedTimers,
  getActiveTimersForStudent
} = require('../controllers/classTimerController');
const { protect, mentorOrAdmin } = require('../middleware/authMiddleware');

// Student / All authenticated users
router.get('/active', protect, getActiveTimersForStudent);

// Admin / Mentor timer controls
router.get('/manage', protect, mentorOrAdmin, getManagedTimers);
router.post('/', protect, mentorOrAdmin, createClassTimer);
router.put('/:id/pause', protect, mentorOrAdmin, pauseClassTimer);
router.put('/:id/resume', protect, mentorOrAdmin, resumeClassTimer);
router.put('/:id/adjust', protect, mentorOrAdmin, adjustClassTimer);
router.put('/:id/stop', protect, mentorOrAdmin, stopClassTimer);

module.exports = router;
