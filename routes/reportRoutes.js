const express = require('express');
const router = express.Router();
const {
  getMyReports,
  getReportById,
  generateReports,
  getBatchReportStudents,
  getBatchReports,
  getStudentReportHistory,
  updateReportFeedback,
  releaseReports,
  revokeReport,
  deleteReport,
  deleteReportsBulk,
  getReportJobStatus,
  getReportConfig,
  updateReportConfig,
  getAdminReportsOverview,
  getClusterWorkloadAnalytics
} = require('../controllers/reportController');
const { protect, admin, mentorOrAdmin } = require('../middleware/authMiddleware');

router.get('/my', protect, getMyReports);
router.get('/config', protect, admin, getReportConfig);
router.put('/config', protect, admin, updateReportConfig);
router.get('/admin/overview', protect, admin, getAdminReportsOverview);
router.get('/cluster-analytics', protect, mentorOrAdmin, getClusterWorkloadAnalytics);
router.post('/generate', protect, mentorOrAdmin, generateReports);
router.post('/release', protect, mentorOrAdmin, releaseReports);
router.post('/bulk-delete', protect, mentorOrAdmin, deleteReportsBulk);
router.get('/jobs/:jobId', protect, mentorOrAdmin, getReportJobStatus);
router.get('/batch/:batchId/students', protect, mentorOrAdmin, getBatchReportStudents);
router.get('/batch/:batchId/student/:studentId/history', protect, mentorOrAdmin, getStudentReportHistory);
router.get('/batch/:batchId', protect, mentorOrAdmin, getBatchReports);
router.put('/:id/feedback', protect, mentorOrAdmin, updateReportFeedback);
router.post('/:id/revoke', protect, admin, revokeReport);
router.delete('/:id', protect, mentorOrAdmin, deleteReport);
router.get('/:id', protect, getReportById);

module.exports = router;
