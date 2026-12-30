const express = require('express');
const router = express.Router();
const {
  getDisciplinaryRules,
  updateDisciplinaryRules,
  resetDisciplinaryRules,
  getMyDisciplinaryStatus,
  submitDisciplinaryLetter,
  issueWarningCard,
  issueMonetaryFine,
  getDisciplinaryOverview,
  reviewDisciplinaryAppeal,
  previewAbsenceCheck,
  triggerAbsenceCheck,
  blockStudentPanel,
  unblockStudentsBulk,
  previewWarningPoolDistribution,
  distributeWarningPool
} = require('../controllers/disciplinaryController');
const { protect, mentorOrAdmin } = require('../middleware/authMiddleware');

router.get('/rules', protect, getDisciplinaryRules);
router.put('/rules', protect, mentorOrAdmin, updateDisciplinaryRules);
router.post('/rules/reset', protect, mentorOrAdmin, resetDisciplinaryRules);

router.get('/my-status', protect, getMyDisciplinaryStatus);
router.post('/submit-letter', protect, submitDisciplinaryLetter);

router.post('/warnings', protect, mentorOrAdmin, issueWarningCard);
router.post('/monetary-fine', protect, mentorOrAdmin, issueMonetaryFine);
router.get('/overview', protect, mentorOrAdmin, getDisciplinaryOverview);
router.get('/warning-pool/preview', protect, mentorOrAdmin, previewWarningPoolDistribution);
router.post('/warning-pool/distribute', protect, mentorOrAdmin, distributeWarningPool);
router.put('/appeals/:id/review', protect, mentorOrAdmin, reviewDisciplinaryAppeal);
router.post('/audit-absences/preview', protect, mentorOrAdmin, previewAbsenceCheck);
router.post('/run-absence-check', protect, mentorOrAdmin, triggerAbsenceCheck);
router.post('/block-student', protect, mentorOrAdmin, blockStudentPanel);
router.post('/unblock-students', protect, mentorOrAdmin, unblockStudentsBulk);

module.exports = router;
