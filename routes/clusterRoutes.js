const express = require('express');
const router = express.Router();
const { protect, mentorOrAdmin } = require('../middleware/authMiddleware');
const {
  getClustersByBatch,
  createCluster,
  updateCluster,
  addOrShiftStudentsToCluster,
  removeStudentFromCluster,
  resetBatchStudentClusters,
  getStudentClusterHistory,
  deleteCluster,
  getAvailableClustersForStudent,
  createClusterRequest,
  cancelClusterRequest,
  getClusterRequestsForMentor,
  approveClusterRequest,
  rejectClusterRequest,
  bulkReviewClusterRequests,
  getClusterManagementOverview,
  updateStudentClusterPreferences,
  getClusterApplicationHistory,
  switchTestStudentCluster
} = require('../controllers/clusterController');

router.use(protect);

// Centralized Cluster Management overview route
router.get('/management/overview', mentorOrAdmin, getClusterManagementOverview);

// Instant cluster/preferences switcher for isolated "SaRu AI - student" test account
router.post('/test-student/switch', switchTestStudentCluster);

// Student & Mentor cluster join/shift request routes (placed before /:clusterId param routes)
router.get('/student/available', getAvailableClustersForStudent);
router.get('/requests', mentorOrAdmin, getClusterRequestsForMentor);
router.get('/requests/:requestId/history', mentorOrAdmin, getClusterApplicationHistory);
router.post('/requests', createClusterRequest);
router.post('/requests/bulk-review', mentorOrAdmin, bulkReviewClusterRequests);
router.put('/requests/:requestId/approve', mentorOrAdmin, approveClusterRequest);
router.put('/requests/:requestId/reject', mentorOrAdmin, rejectClusterRequest);
router.delete('/requests/:requestId', cancelClusterRequest);

router.get('/history/:studentId', getStudentClusterHistory);
router.post('/reset', mentorOrAdmin, resetBatchStudentClusters);
router.get('/', mentorOrAdmin, getClustersByBatch);
router.post('/', mentorOrAdmin, createCluster);
router.put('/:clusterId', mentorOrAdmin, updateCluster);
router.post('/:clusterId/students', mentorOrAdmin, addOrShiftStudentsToCluster);
router.put('/:clusterId/students/:studentId/preferences', mentorOrAdmin, updateStudentClusterPreferences);
router.delete('/:clusterId/students/:studentId', mentorOrAdmin, removeStudentFromCluster);
router.delete('/:clusterId', mentorOrAdmin, deleteCluster);

module.exports = router;
