const express = require('express');
const router = express.Router();
const {
  createBatch,
  getBatches,
  getBatchById,
  updateBatch,
  closeBatch,
  deleteBatch,
  getBatchReport,
  downloadStudentTemplate,
  fetchGoogleSheetData,
  bulkUploadStudents,
  toggleBatchFocusMode,
  getBatchFocusModeLogs,
  recordFocusModePenalty,
  updateFocusModeHeartbeat,
  updateStudentFocusModeOverrides,
  refundStudentFocusModePenalty
} = require('../controllers/batchController');
const { protect, admin, mentorOrAdmin } = require('../middleware/authMiddleware');

router.route('/')
  .get(protect, getBatches)
  .post(protect, mentorOrAdmin, createBatch);

router.route('/template/excel')
  .get(protect, mentorOrAdmin, downloadStudentTemplate);

router.route('/fetch-google-sheet')
  .post(protect, mentorOrAdmin, fetchGoogleSheetData);

router.route('/:id/close')
  .put(protect, admin, closeBatch);

router.route('/:id')
  .get(protect, getBatchById)
  .put(protect, admin, updateBatch)
  .delete(protect, admin, deleteBatch);

router.route('/:id/report')
  .get(protect, mentorOrAdmin, getBatchReport);

router.route('/:id/bulk-upload-students')
  .post(protect, mentorOrAdmin, bulkUploadStudents);

router.route('/:id/focus-mode')
  .put(protect, mentorOrAdmin, toggleBatchFocusMode);

router.route('/:id/focus-mode/logs')
  .get(protect, mentorOrAdmin, getBatchFocusModeLogs);

router.route('/:id/focus-mode/penalty')
  .post(protect, recordFocusModePenalty);

router.route('/:id/focus-mode/heartbeat')
  .post(protect, updateFocusModeHeartbeat);

router.route('/:id/focus-mode/students')
  .put(protect, mentorOrAdmin, updateStudentFocusModeOverrides);

router.route('/:id/focus-mode/refund')
  .post(protect, mentorOrAdmin, refundStudentFocusModePenalty);

module.exports = router;
