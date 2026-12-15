const express = require('express');
const router = express.Router();
const {
  submitTask,
  submitCodingTask,
  getSubmissions,
  getSubmissionById,
  requestResubmit
} = require('../controllers/submissionController');
const { protect, admin, mentorOrAdmin } = require('../middleware/authMiddleware');

router.post('/coding', protect, submitCodingTask);

router.route('/')
  .post(protect, submitTask)
  .get(protect, getSubmissions);

router.route('/:id')
  .get(protect, getSubmissionById);

router.route('/:id/resubmit')
  .put(protect, mentorOrAdmin, requestResubmit);

module.exports = router;
