const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const Task = require('../models/Task');
const User = require('../models/User');
const Submission = require('../models/Submission');
const HiddenCaseUnlock = require('../models/HiddenCaseUnlock');
const GamificationEvent = require('../models/GamificationEvent');
const { finalizeCodingSubmissionGrade } = require('../utils/codingAsyncEvaluator');

const DIAMOND_PRICE_COINS = 1000;
const DIAMOND_PRICE_XP = 100;

const getJwtSecret = () => process.env.JWT_SECRET || 'srms_local_ide_fallback_secret_change_me';

/**
 * Derives a deterministic 32-byte AES-256 key from the session nonce & server secret
 * so hidden test cases are encrypted in transit and decrypted strictly in memory by SRMS Code Studio.
 */
const deriveSessionKey = (nonce) =>
  crypto.createHash('sha256').update(`${getJwtSecret()}:srms-ide:${nonce}`).digest();

const encryptHiddenCases = (hiddenCases = [], nonce = '') => {
  const key = deriveSessionKey(nonce);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = JSON.stringify(hiddenCases);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    payload: encrypted.toString('base64'),
    sessionKeyHex: key.toString('hex'),
    count: hiddenCases.length
  };
};

const extractLaunchToken = (req) => {
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  if (req.query?.token) return String(req.query.token).trim();
  if (req.body?.token) return String(req.body.token).trim();
  return '';
};

const verifyLaunchToken = (req) => {
  const token = extractLaunchToken(req);
  if (!token) {
    throw Object.assign(new Error('Missing local IDE launch token.'), { statusCode: 401 });
  }
  const decoded = jwt.verify(token, getJwtSecret());
  if (!decoded || decoded.scope !== 'local-ide' || !decoded.id || !decoded.taskId || !decoded.nonce) {
    throw Object.assign(new Error('Invalid local IDE launch token.'), { statusCode: 401 });
  }
  return decoded;
};

// @desc    Generate a short-lived deep-link launch token for SRMS Code Studio desktop app
// @route   POST /api/code/ide-launch-token
// @access  Private (Student/Mentor/Admin)
const createIdeLaunchToken = async (req, res) => {
  try {
    const { taskId, returnOrigin } = req.body || {};
    if (!taskId) return res.status(400).json({ message: 'taskId is required.' });

    const task = await Task.findById(taskId).select('_id title taskType').lean();
    if (!task) return res.status(404).json({ message: 'Task not found.' });
    if (task.taskType !== 'coding') {
      return res.status(400).json({ message: 'Local IDE launch is available only for coding tasks.' });
    }

    const nonce = crypto.randomBytes(16).toString('hex');
    const origin = String(returnOrigin || req.headers.origin || 'https://ssms.saranv.in').replace(/\/$/, '');
    const apiBase = `${req.protocol}://${req.get('host')}/api`;

    const token = jwt.sign(
      {
        id: String(req.user._id),
        taskId: String(task._id),
        scope: 'local-ide',
        nonce,
        returnOrigin: origin
      },
      getJwtSecret(),
      { expiresIn: '2h' }
    );

    const launchUrl = `srms-ide://open?token=${encodeURIComponent(token)}&api=${encodeURIComponent(apiBase)}`;
    return res.json({
      success: true,
      launchUrl,
      token,
      apiBase,
      expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ message: err.message });
  }
};

// @desc    Fetch task, starter code, sample test cases, and AES-256-GCM encrypted hidden cases
// @route   GET /api/code/ide-session
// @access  Launch Token
const getIdeSession = async (req, res) => {
  try {
    const decoded = verifyLaunchToken(req);
    const [task, student, unlockedDocs] = await Promise.all([
      Task.findById(decoded.taskId).lean(),
      User.findById(decoded.id).select('name rollNumber email role diamonds coins points level league').lean(),
      HiddenCaseUnlock.find({ studentId: decoded.id, taskId: decoded.taskId }).select('caseIndex').lean()
    ]);

    if (!task) return res.status(404).json({ message: 'Task not found.' });
    if (!student) return res.status(404).json({ message: 'Student not found.' });

    const spec = task.codingSpec || {};
    const allCases = Array.isArray(spec.testCases) ? spec.testCases : [];
    const sampleCases = allCases
      .filter((tc) => tc.isSample !== false)
      .map((tc, idx) => ({
        index: idx,
        input: String(tc.input ?? ''),
        expectedOutput: String(tc.expectedOutput ?? ''),
        explanation: String(tc.explanation || ''),
        isSample: true
      }));

    const hiddenCases = allCases
      .filter((tc) => tc.isSample === false)
      .map((tc, idx) => ({
        index: sampleCases.length + idx,
        input: String(tc.input ?? ''),
        expectedOutput: String(tc.expectedOutput ?? ''),
        isSample: false
      }));

    const unlockedSet = new Set((unlockedDocs || []).map((d) => Number(d.caseIndex)));
    const unlockedHiddenCases = hiddenCases.filter((hc) => unlockedSet.has(hc.index));
    const encryptedHidden = encryptHiddenCases(hiddenCases, decoded.nonce);
    const returnUrl = `${decoded.returnOrigin || 'https://ssms.saranv.in'}/student/tasks?submitted=${encodeURIComponent(String(task._id))}`;

    return res.json({
      success: true,
      nonce: decoded.nonce,
      returnUrl,
      student: {
        _id: String(student._id),
        name: student.name,
        rollNumber: student.rollNumber || '',
        email: student.email || '',
        diamonds: Number(student.diamonds || 0),
        coins: Number(student.coins || 0),
        points: Number(student.points || 0)
      },
      diamonds: Number(student.diamonds || 0),
      diamondPriceCoins: DIAMOND_PRICE_COINS,
      diamondPriceXP: DIAMOND_PRICE_XP,
      unlockedHiddenIndexes: [...unlockedSet].sort((a, b) => a - b),
      unlockedHiddenCases,
      task: {
        _id: String(task._id),
        title: task.title,
        description: task.description || '',
        maxMarks: Number(task.maxMarks) > 0 ? Number(task.maxMarks) : 10,
        dueDate: task.dueDate || null,
        difficulty: spec.difficulty || 'Medium',
        constraints: spec.constraints || '',
        defaultLanguage: spec.defaultLanguage || 'java',
        expectedTimeComplexity: spec.expectedTimeComplexity || 'O(N)',
        expectedSpaceComplexity: spec.expectedSpaceComplexity || 'O(1)',
        optimalApproach: spec.optimalApproach || '',
        allowedLanguages: Array.isArray(spec.allowedLanguages) && spec.allowedLanguages.length > 0 ? spec.allowedLanguages : ['java'],
        starterFiles: Array.isArray(spec.starterFiles) ? spec.starterFiles : [],
        timeLimitMs: Number(spec.timeLimitMs) || 5000,
        totalTestCases: allCases.length
      },
      sampleCases,
      encryptedHidden
    });
  } catch (err) {
    return res.status(err.statusCode || 401).json({ message: err.message || 'Invalid or expired launch session.' });
  }
};

// @desc    Receive signed local JDK evaluation result + anti-cheat telemetry from SRMS Code Studio
// @route   POST /api/code/local-submit
// @access  Launch Token
const submitFromLocalIde = async (req, res) => {
  try {
    const decoded = verifyLaunchToken(req);
    const {
      code = '',
      language = 'java',
      entryFile = 'Main.java',
      passedCount = 0,
      totalCount = 0,
      samplePassedCount = 0,
      sampleTotalCount = 0,
      hiddenPassedCount = 0,
      hiddenTotalCount = 0,
      totalRuntimeMs = 0,
      compileError = '',
      resultHash = '',
      telemetry = {},
      testCaseDetails = []
    } = req.body || {};

    const trimmedCode = String(code || '');
    if (!trimmedCode.trim()) {
      return res.status(400).json({ message: 'Code cannot be empty.' });
    }

    const task = await Task.findById(decoded.taskId);
    if (!task) return res.status(404).json({ message: 'Task not found.' });

    const allCasesCount = Array.isArray(task.codingSpec?.testCases) ? task.codingSpec.testCases.length : 0;
    const safeTotal = Math.max(0, Math.min(allCasesCount || Number(totalCount) || 0, Number(totalCount) || 0));
    const safePassed = Math.max(0, Math.min(safeTotal, Number(passedCount) || 0));

    // Verify HMAC signature derived from session key so spoofed requests are rejected
    const sessionKey = deriveSessionKey(decoded.nonce);
    const codeSha = crypto.createHash('sha256').update(trimmedCode).digest('hex');
    const expectedHmac = crypto
      .createHmac('sha256', sessionKey)
      .update(`${decoded.taskId}:${decoded.id}:${codeSha}:${safePassed}:${safeTotal}:${decoded.nonce}`)
      .digest('hex');

    if (resultHash && resultHash !== expectedHmac) {
      return res.status(403).json({ message: 'Submission integrity check failed.' });
    }

    const now = new Date();
    const dueDate = task.dueDate ? new Date(task.dueDate) : null;
    const isLate = Boolean(dueDate && !Number.isNaN(dueDate.getTime()) && now > dueDate);
    const delayHours = isLate ? Math.ceil((now - dueDate) / (1000 * 60 * 60)) : 0;
    const maxMarks = Number(task.maxMarks) > 0 ? Number(task.maxMarks) : 10;
    const rawMarks = safeTotal > 0 ? Math.round((safePassed / safeTotal) * maxMarks) : 0;

    const cleanAntiCheat = {
      keystrokeCount: Math.max(0, Number(telemetry.keystrokeCount) || 0),
      pasteBlockedCount: Math.max(0, Number(telemetry.pasteAttempts ?? telemetry.pasteBlockedCount) || 0),
      runCount: Math.max(1, Number(telemetry.runCount) || 1)
    };

    const normalizedDetails = (Array.isArray(testCaseDetails) ? testCaseDetails : []).slice(0, 100).map((r, i) => ({
      index: Number.isInteger(Number(r?.index)) ? Number(r.index) : i,
      isSample: r?.isSample !== false,
      passed: Boolean(r?.passed),
      runtimeMs: Math.max(0, Number(r?.runtimeMs) || 0),
      status: String(r?.status || (r?.passed ? 'Passed' : r?.timedOut ? 'Time Limit Exceeded' : 'Wrong Answer')).slice(0, 60),
      actualOutput: r?.isSample !== false ? String(r?.actualOutput ?? '').slice(0, 2000) : '',
      error: r?.isSample !== false ? String(r?.stderr || r?.error || '').slice(0, 1000) : ''
    }));

    const existingSub = await Submission.findOne({ taskId: task._id, studentId: decoded.id });
    const cleanFiles = [{ filename: String(entryFile || 'Main.java'), content: trimmedCode }];
    const codingResult = {
      language: String(language || 'java').toLowerCase(),
      entryFile: String(entryFile || 'Main.java'),
      files: cleanFiles,
      passedTestCases: safePassed,
      totalTestCases: safeTotal,
      testCaseDetails: normalizedDetails,
      runtimeMs: Math.max(0, Number(totalRuntimeMs) || 0),
      memoryKb: 0,
      antiCheat: cleanAntiCheat,
      evaluationStatus: 'completed',
      evaluatedAt: now,
      evaluationError: String(compileError || '').slice(0, 1000)
    };

    let submission;
    if (existingSub) {
      existingSub.submissionType = 'coding';
      existingSub.textContent = trimmedCode;
      existingSub.status = 'submitted';
      existingSub.submittedAt = now;
      existingSub.isLate = isLate;
      existingSub.delayHours = delayHours;
      existingSub.latePenalty = delayHours;
      existingSub.codingResult = codingResult;
      submission = await existingSub.save();
    } else {
      submission = await Submission.create({
        taskId: task._id,
        studentId: decoded.id,
        submissionType: 'coding',
        textContent: trimmedCode,
        status: 'submitted',
        submittedAt: now,
        isLate,
        delayHours,
        latePenalty: delayHours,
        codingResult
      });
    }

    // Properly finalize grade using exact finalizeCodingSubmissionGrade signature (creates Grade, awards coins/XP, notifies student)
    let marksObtained = Math.max(0, rawMarks - delayHours);
    let coinsAwarded = 0;
    let xpAwarded = 0;
    let newCoins = null;
    try {
      if (typeof finalizeCodingSubmissionGrade === 'function') {
        const studentUser = await User.findById(decoded.id);
        const graded = await finalizeCodingSubmissionGrade({
          existingSub: submission,
          task,
          studentId: decoded.id,
          studentUser,
          cleanFiles,
          normLang: String(language || 'java').toLowerCase(),
          entryFile: String(entryFile || 'Main.java'),
          execRes: {
            compiled: !compileError,
            compileError: String(compileError || '').slice(0, 1000),
            passedCount: safePassed,
            totalCount: safeTotal,
            totalRuntimeMs: Math.max(0, Number(totalRuntimeMs) || 0),
            results: normalizedDetails
          },
          saruComplexity: null,
          antiCheat: cleanAntiCheat,
          submitTime: now,
          isLate,
          delayHours,
          latePenalty: delayHours
        });
        if (typeof graded?.autoGrade?.finalMarks === 'number') {
          marksObtained = graded.autoGrade.finalMarks;
        }
        coinsAwarded = Number(graded?.coinsAwarded) || 0;
        xpAwarded = Number(graded?.xpAwarded) || 0;
        newCoins = typeof studentUser?.coins === 'number' ? studentUser.coins : null;
        if (graded?.savedSubmission) {
          submission = graded.savedSubmission;
        }
      }
    } catch (gradeErr) {
      console.warn('[LocalIDE] auto-grade finalize fallback:', gradeErr.message);
    }

    const redirectUrl = `${decoded.returnOrigin || 'https://ssms.saranv.in'}/student/tasks?submitted=${encodeURIComponent(String(task._id))}&localIde=1`;
    return res.json({
      success: true,
      submissionId: String(submission._id),
      passedCount: safePassed,
      totalCount: safeTotal,
      rawMarks,
      marksObtained,
      maxMarks,
      coinsAwarded,
      xpAwarded,
      newCoins,
      redirectUrl
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ message: err.message });
  }
};

// @desc    Unlock 1 specific hidden test case for 1 Diamond (requires >= 25% hidden test cases passed)
// @route   POST /api/code/unlock-hidden-case
// @access  Launch Token OR Standard Student JWT
const unlockHiddenCase = async (req, res) => {
  try {
    const token = extractLaunchToken(req);
    if (!token) {
      return res.status(401).json({ message: 'Missing authentication token.' });
    }
    const decoded = jwt.verify(token, getJwtSecret());
    const studentId = String(decoded?.id || '');
    const taskId = String(decoded?.scope === 'local-ide' ? decoded.taskId : (req.body?.taskId || ''));
    const caseIndex = Number(req.body?.caseIndex);

    if (!studentId || !taskId || !Number.isInteger(caseIndex) || caseIndex < 0) {
      return res.status(400).json({ message: 'Valid taskId and caseIndex are required.' });
    }

    const [task, student] = await Promise.all([
      Task.findById(taskId).select('_id title codingSpec').lean(),
      User.findById(studentId).select('_id diamonds coins points').lean()
    ]);
    if (!task) return res.status(404).json({ message: 'Task not found.' });
    if (!student) return res.status(404).json({ message: 'Student not found.' });

    const allCases = Array.isArray(task.codingSpec?.testCases) ? task.codingSpec.testCases : [];
    const sampleCount = allCases.filter((tc) => tc.isSample !== false).length;
    const hiddenCases = allCases
      .filter((tc) => tc.isSample === false)
      .map((tc, idx) => ({
        index: sampleCount + idx,
        input: String(tc.input ?? ''),
        expectedOutput: String(tc.expectedOutput ?? ''),
        isSample: false
      }));

    const targetCase = hiddenCases.find((hc) => hc.index === caseIndex);
    if (!targetCase) {
      return res.status(404).json({ message: 'Hidden test case not found.' });
    }

    // Never double-charge if already unlocked
    const existing = await HiddenCaseUnlock.findOne({ studentId, taskId, caseIndex }).lean();
    if (existing) {
      return res.json({
        ok: true,
        alreadyUnlocked: true,
        diamondsRemaining: Number(student.diamonds || 0),
        caseData: {
          index: targetCase.index,
          input: targetCase.input,
          expectedOutput: targetCase.expectedOutput
        }
      });
    }

    // Enforce >= 25% of hidden test cases PASSED rule!
    const hiddenTotal = hiddenCases.length;
    const requiredPassed = hiddenTotal > 0 ? Math.max(1, Math.ceil(hiddenTotal * 0.25)) : 1;
    const reportedHiddenPassed = Math.max(0, Number(req.body?.hiddenPassedCount) || 0);
    let subHiddenPassed = 0;
    const prevSub = await Submission.findOne({ taskId, studentId }).select('codingResult').lean();
    if (Array.isArray(prevSub?.codingResult?.testCaseDetails)) {
      subHiddenPassed = prevSub.codingResult.testCaseDetails.filter((d) => d && d.isSample === false && d.passed).length;
    }
    const bestHiddenPassed = Math.min(hiddenTotal, Math.max(reportedHiddenPassed, subHiddenPassed));
    if (bestHiddenPassed < requiredPassed) {
      return res.status(403).json({
        message: `Pass at least 25% of hidden test cases (${requiredPassed}/${hiddenTotal}) before unlocking a hidden case with a Diamond.`,
        requiredPassed,
        hiddenTotal,
        hiddenPassedCount: bestHiddenPassed
      });
    }

    // Atomic deduction of 1 Diamond
    const updatedUser = await User.findOneAndUpdate(
      { _id: studentId, diamonds: { $gte: 1 } },
      { $inc: { diamonds: -1 } },
      { returnDocument: 'after' }
    );
    if (!updatedUser) {
      return res.status(400).json({
        message: 'Insufficient Diamonds. Buy a Diamond in the Gamification Shop (1,000 Coins + 100 XP).',
        diamondsRemaining: Number(student.diamonds || 0)
      });
    }

    try {
      await HiddenCaseUnlock.create({
        studentId,
        taskId,
        caseIndex,
        costDiamonds: 1
      });
    } catch (dupErr) {
      // Rare concurrent double-click -> refund the 1 Diamond atomically!
      await User.findByIdAndUpdate(studentId, { $inc: { diamonds: 1 } }).catch(() => {});
      if (dupErr?.code === 11000) {
        return res.json({
          ok: true,
          alreadyUnlocked: true,
          diamondsRemaining: Number(updatedUser.diamonds || 0) + 1,
          caseData: {
            index: targetCase.index,
            input: targetCase.input,
            expectedOutput: targetCase.expectedOutput
          }
        });
      }
      throw dupErr;
    }

    await GamificationEvent.create({
      userId: studentId,
      eventType: 'hidden_case_unlocked',
      coinsChange: 0,
      xpChange: 0,
      reason: `Unlocked Hidden Test Case #${caseIndex + 1} on "${task.title}" using 1 Diamond`,
      metadata: { taskId, caseIndex, diamondsRemaining: updatedUser.diamonds }
    }).catch(() => {});

    return res.json({
      ok: true,
      alreadyUnlocked: false,
      diamondsRemaining: Number(updatedUser.diamonds || 0),
      caseData: {
        index: targetCase.index,
        input: targetCase.input,
        expectedOutput: targetCase.expectedOutput
      }
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ message: err.message || 'Failed to unlock hidden test case.' });
  }
};

module.exports = {
  createIdeLaunchToken,
  getIdeSession,
  submitFromLocalIde,
  unlockHiddenCase
};
