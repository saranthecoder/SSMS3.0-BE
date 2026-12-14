const express = require('express');
const router = express.Router();
const {
  importQuizFromGoogleSheet,
  listQuizzes,
  getQuizById,
  createQuiz,
  updateQuiz,
  deleteQuiz,
  getQuizResults,
  unlockQuizAttempt,
  getMyQuizzes,
  startQuizAttempt,
  saveQuizAnswer,
  recordQuizViolation,
  submitQuizAttempt,
  getMyQuizResult
} = require('../controllers/quizController');
const { protect, mentorOrAdmin } = require('../middleware/authMiddleware');

// Student endpoints (placed before /:id parameter routes)
router.get('/my', protect, getMyQuizzes);

// Admin & Mentor Google Sheet import
router.post('/import-gsheet', protect, mentorOrAdmin, importQuizFromGoogleSheet);

// Admin & Mentor Quiz CRUD
router.route('/')
  .get(protect, mentorOrAdmin, listQuizzes)
  .post(protect, mentorOrAdmin, createQuiz);

// Student Exam Execution & Results
router.post('/:id/start', protect, startQuizAttempt);
router.put('/:id/answer', protect, saveQuizAnswer);
router.post('/:id/violation', protect, recordQuizViolation);
router.post('/:id/submit', protect, submitQuizAttempt);
router.get('/:id/result', protect, getMyQuizResult);

// Admin & Mentor Results & Proctoring Unlock
router.get('/:id/results', protect, mentorOrAdmin, getQuizResults);
router.post('/:id/attempts/:attemptId/unlock', protect, mentorOrAdmin, unlockQuizAttempt);

router.route('/:id')
  .get(protect, mentorOrAdmin, getQuizById)
  .put(protect, mentorOrAdmin, updateQuiz)
  .delete(protect, mentorOrAdmin, deleteQuiz);

module.exports = router;
