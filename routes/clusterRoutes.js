const express = require('express');
const router = express.Router();
const { protect, mentorOrAdmin } = require('../middleware/authMiddleware');
const {
  getClustersByBatch,
  createCluster,
  updateCluster,
  addOrShiftStudentsToCluster,
  removeStudentFromCluster,
  getStudentClusterHistory,
  deleteCluster,
  getAvailableClustersForStudent,
  createClusterRequest,
  cancelClusterRequest,
  getClusterRequestsForMentor,
  approveClusterRequest,
  rejectClusterRequest
} = require('../controllers/clusterController');

router.use(protect);

// Student & Mentor cluster join/shift request routes (placed before /:clusterId param routes)
router.get('/student/available', getAvailableClustersForStudent);
router.get('/requests', mentorOrAdmin, getClusterRequestsForMentor);
router.post('/requests', createClusterRequest);
router.put('/requests/:requestId/approve', mentorOrAdmin, approveClusterRequest);
router.put('/requests/:requestId/reject', mentorOrAdmin, rejectClusterRequest);
router.delete('/requests/:requestId', cancelClusterRequest);

router.get('/history/:studentId', getStudentClusterHistory);
router.get('/', mentorOrAdmin, getClustersByBatch);
router.post('/', mentorOrAdmin, createCluster);
router.put('/:clusterId', mentorOrAdmin, updateCluster);
router.post('/:clusterId/students', mentorOrAdmin, addOrShiftStudentsToCluster);
router.delete('/:clusterId/students/:studentId', mentorOrAdmin, removeStudentFromCluster);
router.delete('/:clusterId', mentorOrAdmin, deleteCluster);

module.exports = router;
