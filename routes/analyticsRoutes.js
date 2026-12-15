const express = require('express');
const router = express.Router();
const {
  getStudentAnalytics,
  getAdminDashboardStats,
  getBatchAnalytics,
  getLeaderboard,
  getClusterLeaderboard,
  resetBatchLeaderboard,
  getActivityLogs
} = require('../controllers/analyticsController');
const { protect, admin, mentorOrAdmin } = require('../middleware/authMiddleware');

router.get('/student/:studentId', protect, getStudentAnalytics);
router.get('/dashboard', protect, mentorOrAdmin, getAdminDashboardStats);
router.get('/batch/:batchId', protect, mentorOrAdmin, getBatchAnalytics);
router.get('/leaderboard', protect, getLeaderboard);
router.get('/leaderboard/:batchId', protect, getLeaderboard);
router.get('/cluster-leaderboard', protect, getClusterLeaderboard);
router.get('/cluster-leaderboard/:batchId', protect, getClusterLeaderboard);
router.post('/leaderboard/:batchId/reset', protect, mentorOrAdmin, resetBatchLeaderboard);
router.get('/activity-logs', protect, mentorOrAdmin, getActivityLogs);

module.exports = router;
