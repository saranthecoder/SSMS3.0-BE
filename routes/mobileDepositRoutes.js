const express = require('express');
const router = express.Router();
const {
  getStudentMobileContext,
  syncStudentDevice,
  depositMobile,
  getStudentDepositStatus,
  getAllDeposits,
  releaseStudentDevice,
  releaseAllDevices,
  lockStudentDevice,
  acknowledgeDeviceCommand
} = require('../controllers/mobileDepositController');
const { protect, admin, mentorOrAdmin } = require('../middleware/authMiddleware');

// Student mobile app context & heartbeat sync (reuses existing SSMS student account)
router.get('/student-context', protect, getStudentMobileContext);
router.post('/sync', protect, syncStudentDevice);

// Required Phase 1 endpoints
router.post('/deposit', protect, depositMobile);
router.get('/status/:studentId', protect, getStudentDepositStatus);
router.get('/all', protect, mentorOrAdmin, getAllDeposits);
router.post('/release/:studentId', protect, mentorOrAdmin, releaseStudentDevice);
router.post('/release-all', protect, admin, releaseAllDevices);
router.post('/device-acknowledgement', protect, acknowledgeDeviceCommand);
router.post('/lock/:studentId', protect, mentorOrAdmin, lockStudentDevice);

module.exports = router;
