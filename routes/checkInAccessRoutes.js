const express = require('express');
const router = express.Router();
const {
  grantAccess,
  revokeAccess,
  getTodayAccess,
  getMyStatus,
  getDailyWorkload,
  saveDailyWorkload,
  saveBulkDailyWorkloads,
  overrideWorkloadForAllStudents,
  activateDailyWorkload,
  getBatchFestivals,
  upsertBatchFestival,
  deleteBatchFestival
} = require('../controllers/checkInAccessController');
const { protect, mentorOrAdmin } = require('../middleware/authMiddleware');

router.post('/grant', protect, mentorOrAdmin, grantAccess);
router.post('/revoke', protect, mentorOrAdmin, revokeAccess);
router.get('/today', protect, mentorOrAdmin, getTodayAccess);
router.get('/my-status', protect, getMyStatus);
router.get('/workload', protect, mentorOrAdmin, getDailyWorkload);
router.post('/workload', protect, mentorOrAdmin, saveDailyWorkload);
router.post('/workloads/bulk', protect, mentorOrAdmin, saveBulkDailyWorkloads);
router.post('/workloads/override-all', protect, mentorOrAdmin, overrideWorkloadForAllStudents);
router.post('/activate-workload', protect, mentorOrAdmin, activateDailyWorkload);
router.get('/festivals/:batchId', protect, mentorOrAdmin, getBatchFestivals);
router.post('/festivals/:batchId', protect, mentorOrAdmin, upsertBatchFestival);
router.delete('/festivals/:batchId/:dateStr', protect, mentorOrAdmin, deleteBatchFestival);

module.exports = router;
