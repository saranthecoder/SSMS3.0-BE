const express = require('express');
const router = express.Router();
const {
  generateDailySession,
  getLiveSessionDashboard,
  updateSessionSettings,
  updateBatchMobileEnforcement,
  appSubmitMobile,
  scanDailyQrCode,
  submitNotBroughtRequest,
  cancelNotBroughtRequest,
  confirmPhysicalDeposit,
  reviewNotBroughtRequest,
  markMobilesReturned,
  getCollectionHistory,
  getMyMobileCollectionStatus,
  getQrSessionInfoPublic,
  scanQrByRollNumber
} = require('../controllers/mobileCollectionController');
const { protect, admin, mentorOrAdmin } = require('../middleware/authMiddleware');

// Public Google Lens / Phone Camera QR endpoints (cryptographically bound to live dynamic QR token; never grants check-in)
router.get('/qr-info', getQrSessionInfoPublic);
router.post('/scan-by-roll', scanQrByRollNumber);

// Mentor / Admin operations (batch-scoped inside controller)
router.post('/session/generate', protect, mentorOrAdmin, generateDailySession);
router.get('/session/live', protect, mentorOrAdmin, getLiveSessionDashboard);
router.patch('/session/:id/toggle', protect, mentorOrAdmin, updateSessionSettings);
router.patch('/batch/:batchId/enforce', protect, mentorOrAdmin, updateBatchMobileEnforcement);
router.post('/confirm-deposit', protect, mentorOrAdmin, confirmPhysicalDeposit);
router.post('/mark-returned', protect, mentorOrAdmin, markMobilesReturned);
router.post('/release', protect, mentorOrAdmin, markMobilesReturned);
router.get('/history', protect, mentorOrAdmin, getCollectionHistory);

// Strict Admin-only exception approval ("Mobile Not Brought")
router.put('/not-brought/:id/review', protect, admin, reviewNotBroughtRequest);

// Student endpoints (strictly authenticated; scan never confirms deposit)
router.get('/my-status', protect, getMyMobileCollectionStatus);
router.post('/app-submit', protect, appSubmitMobile);
router.post('/scan', protect, scanDailyQrCode);
router.post('/not-brought', protect, submitNotBroughtRequest);
router.delete('/not-brought/cancel', protect, cancelNotBroughtRequest);

module.exports = router;
