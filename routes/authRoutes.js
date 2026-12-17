const express = require('express');
const router = express.Router();
const {
  loginUser,
  registerUser,
  logoutUser,
  getUserProfile,
  updateUserProfile,
  updateSidebarPreferences,
  getAllStudents,
  adminUpdateStudentPassword,
  adminUpdateStudentProfile,
  updateStudentAccessStatus,
  getStudentAccessLogs,
  launchTestStudentPanel
} = require('../controllers/authController');
const { protect, admin, mentorOrAdmin } = require('../middleware/authMiddleware');

router.post('/register', registerUser);
router.post('/login', loginUser);
router.post('/logout', logoutUser);
router.post('/test-student-panel', protect, mentorOrAdmin, launchTestStudentPanel);
router.get('/profile', protect, getUserProfile);
router.put('/profile', protect, updateUserProfile);
router.put('/sidebar-preferences', protect, updateSidebarPreferences);
router.get('/student-access-logs', protect, getStudentAccessLogs);
router.get('/students', protect, mentorOrAdmin, getAllStudents);
router.put('/students/:id/password', protect, mentorOrAdmin, adminUpdateStudentPassword);
router.put('/students/:id/access-status', protect, mentorOrAdmin, updateStudentAccessStatus);
router.put('/students/:id', protect, mentorOrAdmin, adminUpdateStudentProfile);

module.exports = router;
