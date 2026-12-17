const express = require('express');
const router = express.Router();
const {
  createTask,
  getTasks,
  getTaskById,
  updateTask,
  cloneTask,
  deleteTask,
  bulkDeleteTasks,
  getBatchTrackerData,
  toggleTaskSubmission,
  parseGoogleSheet,
  parseCodingGoogleSheetEndpoint,
  bulkCreateTasks,
  getTaskSequenceInfo,
  getClusterBScheduledLoads,
  getTodayWorkloadBonus,
  claimWorkloadBonus
} = require('../controllers/taskController');
const { protect, admin, mentorOrAdmin } = require('../middleware/authMiddleware');

router.get('/workload-bonus/today', protect, getTodayWorkloadBonus);
router.post('/workload-bonus/claim', protect, claimWorkloadBonus);
router.get('/sequence-info', protect, mentorOrAdmin, getTaskSequenceInfo);
router.get('/cluster-b-loads', protect, mentorOrAdmin, getClusterBScheduledLoads);
router.post('/bulk-delete', protect, mentorOrAdmin, bulkDeleteTasks);
router.post('/parse-gsheet', protect, mentorOrAdmin, parseGoogleSheet);
router.post('/parse-coding-gsheet', protect, mentorOrAdmin, parseCodingGoogleSheetEndpoint);
router.post('/bulk', protect, mentorOrAdmin, bulkCreateTasks);

router.route('/tracker/toggle')
  .post(protect, mentorOrAdmin, toggleTaskSubmission);

router.route('/tracker/:batchId')
  .get(protect, getBatchTrackerData);

router.route('/')
  .get(protect, getTasks)
  .post(protect, mentorOrAdmin, createTask);

router.post('/:id/clone', protect, mentorOrAdmin, cloneTask);

router.route('/:id')
  .get(protect, getTaskById)
  .put(protect, mentorOrAdmin, updateTask)
  .delete(protect, mentorOrAdmin, deleteTask);

module.exports = router;
