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
  bulkLockBatchDevices,
  bulkReleaseBatchDevices,
  acknowledgeDeviceCommand,
  getOfflineUnlockPin,
  unlockViaOfflinePin,
  reportTamperEvent,
  scanBarcodeForCheckIn,
  approveExceptionCheckIn,
  cancelPendingLock,
  linkStudentBarcode,
  getBarcodeStudents,
  unlinkStudentBarcode
} = require('../controllers/mobileDepositController');
const { protect, admin, mentorOrAdmin } = require('../middleware/authMiddleware');

// Student mobile app context & heartbeat sync (reuses existing SSMS student account)
router.get('/student-context', protect, getStudentMobileContext);
router.post('/sync', protect, syncStudentDevice);

// Required Phase 1 & Kiosk Lockdown endpoints
router.post('/deposit', protect, depositMobile);
router.get('/status/:studentId', protect, getStudentDepositStatus);
router.get('/all', protect, mentorOrAdmin, getAllDeposits);
router.post('/release/:studentId', protect, mentorOrAdmin, releaseStudentDevice);
router.post('/release-all', protect, admin, releaseAllDevices);
router.post('/release-bulk', protect, mentorOrAdmin, bulkReleaseBatchDevices);
router.post('/lock-bulk', protect, mentorOrAdmin, bulkLockBatchDevices);
router.post('/device-acknowledgement', protect, acknowledgeDeviceCommand);
router.post('/lock/:studentId', protect, mentorOrAdmin, lockStudentDevice);
router.get('/offline-pin/:studentId', protect, mentorOrAdmin, getOfflineUnlockPin);
router.post('/unlock-offline-pin', protect, unlockViaOfflinePin);
router.post('/tamper', protect, reportTamperEvent);
router.post('/barcode-scan', protect, mentorOrAdmin, scanBarcodeForCheckIn);
router.post('/exception-checkin', protect, mentorOrAdmin, approveExceptionCheckIn);
router.post('/cancel-pending/:studentId', protect, mentorOrAdmin, cancelPendingLock);
router.post('/link-barcode', protect, mentorOrAdmin, linkStudentBarcode);
router.get('/barcode-students', protect, mentorOrAdmin, getBarcodeStudents);
router.delete('/link-barcode/:studentId', protect, mentorOrAdmin, unlinkStudentBarcode);

module.exports = router;
