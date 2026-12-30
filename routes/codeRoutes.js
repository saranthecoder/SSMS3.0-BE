const router = require('express').Router();
const { protect } = require('../middleware/authMiddleware');
const { runCodingWorkspace, streamCodingWorkspace, executeIdeTerminal } = require('../controllers/codeController');
const { createIdeLaunchToken, getIdeSession, submitFromLocalIde, unlockHiddenCase } = require('../controllers/localIdeController');
const { getIdeLiveBoard, updateIdeLiveBoard } = require('../controllers/ideLiveBoardController');

router.post('/run', protect, runCodingWorkspace);
router.post('/run-stream', protect, streamCodingWorkspace);
router.post('/terminal', protect, executeIdeTerminal);

// Live Dynamic Text Column for SaRu IDE Web (Mentor -> Students real-time sync)
router.get('/live-board', protect, getIdeLiveBoard);
router.put('/live-board', protect, require('../middleware/authMiddleware').mentorOrAdmin, updateIdeLiveBoard);

// SRMS Code Studio (Electron Desktop App) deep-link + encrypted local JDK runner
router.post('/ide-launch-token', protect, createIdeLaunchToken);
router.get('/ide-session', getIdeSession);
router.post('/local-submit', submitFromLocalIde);
router.post('/unlock-hidden-case', unlockHiddenCase);

module.exports = router;
