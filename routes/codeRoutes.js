const router = require('express').Router();
const { protect } = require('../middleware/authMiddleware');
const { runCodingWorkspace, executeIdeTerminal } = require('../controllers/codeController');

router.post('/run', protect, runCodingWorkspace);
router.post('/terminal', protect, executeIdeTerminal);

module.exports = router;
