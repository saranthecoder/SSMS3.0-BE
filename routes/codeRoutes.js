const router = require('express').Router();
const { protect } = require('../middleware/authMiddleware');
const { runCodingWorkspace, streamCodingWorkspace, executeIdeTerminal } = require('../controllers/codeController');

router.post('/run', protect, runCodingWorkspace);
router.post('/run-stream', protect, streamCodingWorkspace);
router.post('/terminal', protect, executeIdeTerminal);

module.exports = router;
