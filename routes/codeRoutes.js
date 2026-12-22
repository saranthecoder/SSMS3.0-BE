const router = require('express').Router();
const { protect } = require('../middleware/authMiddleware');
const { runCodingWorkspace, streamCodingWorkspace, executeIdeTerminal } = require('../controllers/codeController');
const { createIdeLaunchToken, getIdeSession, submitFromLocalIde } = require('../controllers/localIdeController');

router.post('/run', protect, runCodingWorkspace);
router.post('/run-stream', protect, streamCodingWorkspace);
router.post('/terminal', protect, executeIdeTerminal);

// SRMS Code Studio (Electron Desktop App) deep-link + encrypted local JDK runner
router.post('/ide-launch-token', protect, createIdeLaunchToken);
router.get('/ide-session', getIdeSession);
router.post('/local-submit', submitFromLocalIde);

module.exports = router;
