const express = require('express');
const router = express.Router();
const {
  getActiveWheelForStudent,
  getWheelState,
  openWheel,
  spinClassWheel,
  resetClassWheel,
  closeClassWheel
} = require('../controllers/classWheelController');
const { protect, mentorOrAdmin } = require('../middleware/authMiddleware');

router.get('/active', protect, getActiveWheelForStudent);
router.get('/state/:batchId', protect, mentorOrAdmin, getWheelState);
router.post('/open', protect, mentorOrAdmin, openWheel);
router.post('/spin', protect, mentorOrAdmin, spinClassWheel);
router.post('/reset', protect, mentorOrAdmin, resetClassWheel);
router.post('/close', protect, mentorOrAdmin, closeClassWheel);

module.exports = router;
