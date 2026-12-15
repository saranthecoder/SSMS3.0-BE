const express = require('express');
const router = express.Router();
const { protect, mentorOrAdmin } = require('../middleware/authMiddleware');
const {
  getWeeklyWorkloadPreview,
  getWeeklyWorkloadPublications,
  getWeeklyWorkloadPublicationById,
  publishWeeklyWorkload,
  getClusterBWorkloadPreview,
  calculateClusterBWorkloadPlan,
  markClusterBWorkloadReviewed,
  getAllocationPreview,
  approveAndAllocateClusterBWorkload,
  retryFailedClusterBAllocations,
  manualOverrideStudentAllocation,
  getAllocationHistory,
  getWorkloadDashboard,
  getStudentWorkloadDetails,
  getMyWeeklyWorkload,
  previewDailyClusterBSplit,
  assignDailyClusterBSplit,
  clearClusterBAssignedLoads
} = require('../controllers/workloadPublicationController');

// Student endpoint for Cluster B My Weekly Workload & My Workload Preferences
router.get('/my-weekly-workload', protect, getMyWeeklyWorkload);

router.use(protect, mentorOrAdmin);

router.get('/dashboard', getWorkloadDashboard);
router.post('/daily-split-preview', previewDailyClusterBSplit);
router.post('/daily-split-assign', assignDailyClusterBSplit);
router.post('/clear-cluster-b-loads', clearClusterBAssignedLoads);
router.get('/student/:studentId', getStudentWorkloadDetails);
router.get('/preview', getWeeklyWorkloadPreview);
router.post('/publish', publishWeeklyWorkload);
router.get('/:id/cluster-b-preview', getClusterBWorkloadPreview);
router.post('/:id/cluster-b-calculate', calculateClusterBWorkloadPlan);
router.patch('/:id/cluster-b-review', markClusterBWorkloadReviewed);
router.get('/:id/allocation-preview', getAllocationPreview);
router.post('/:id/allocate', approveAndAllocateClusterBWorkload);
router.post('/:id/retry-failed-allocations', retryFailedClusterBAllocations);
router.post('/:id/manual-override', manualOverrideStudentAllocation);
router.get('/:id/allocation-history', getAllocationHistory);
router.get('/', getWeeklyWorkloadPublications);
router.get('/:id', getWeeklyWorkloadPublicationById);

module.exports = router;
