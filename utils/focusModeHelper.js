const User = require('../models/User');
const Batch = require('../models/Batch');
const Enrollment = require('../models/Enrollment');
const FocusModePenaltyLog = require('../models/FocusModePenaltyLog');
const { getISTDateStr } = require('./checkinEligibility');
const { calculateWarningCoinPenalty } = require('./disciplinaryPolicy');
const { depositCoinsToMentorAccount } = require('./bankHelper');
const { invalidateUserCache } = require('../middleware/authMiddleware');
const { applyWarningCardToStudent } = require('../controllers/disciplinaryController');

const FOCUS_MODE_COIN_PERCENT = 10;
const FOCUS_MODE_WARNING_THRESHOLD = 5;
const FOCUS_MODE_WARNING_PENALTY_PERCENT = 50;
const EXIT_COOLDOWN_MS = 1500;
const INTERVAL_COOLDOWN_MS = 8500;

/**
 * Calculates 10% coin deduction (minimum 1 coin when balance > 0) for Focus Mode violations.
 */
const calculateFocusModeCoinPenalty = (currentCoins = 0) => {
  const safeCoins = Math.max(0, Math.floor(Number(currentCoins) || 0));
  if (safeCoins === 0) {
    return {
      coinsBefore: 0,
      coinsDeducted: 0,
      coinsAfter: 0,
      penaltyPercent: FOCUS_MODE_COIN_PERCENT
    };
  }
  const base = calculateWarningCoinPenalty(safeCoins, FOCUS_MODE_COIN_PERCENT);
  const coinsDeducted = Math.max(1, base.coinsDeducted);
  return {
    coinsBefore: safeCoins,
    coinsDeducted,
    coinsAfter: Math.max(0, safeCoins - coinsDeducted),
    penaltyPercent: FOCUS_MODE_COIN_PERCENT
  };
};

/**
 * Rate-limits rapid duplicate triggers while permitting immediate exit strikes and 10s interval ticks.
 */
const shouldCooldownSkipFocusPenalty = ({ lastPenaltyAt, violationType = 'exit', now = new Date() }) => {
  if (!lastPenaltyAt) return false;
  const elapsedMs = now.getTime() - new Date(lastPenaltyAt).getTime();
  if (Number.isNaN(elapsedMs) || elapsedMs < 0) return false;
  const minWindow = violationType === 'interval_10s' ? INTERVAL_COOLDOWN_MS : EXIT_COOLDOWN_MS;
  return elapsedMs < minWindow;
};

/**
 * Applies immediate/recurring 10% SaRu AI Focus Mode coin penalty and automatically raises
 * a 50% SaRu AI Warning Card every 5th daily full-screen exit.
 */
const processFocusModeViolation = async ({
  studentId,
  batchId,
  violationType = 'exit',
  now = new Date(),
  deps = {}
}) => {
  const UserModel = deps.User || User;
  const BatchModel = deps.Batch || Batch;
  const EnrollmentModel = deps.Enrollment || Enrollment;
  const LogModel = deps.FocusModePenaltyLog || FocusModePenaltyLog;
  const depositFn = deps.depositCoinsToMentorAccount || depositCoinsToMentorAccount;
  const warningFn = deps.applyWarningCardToStudent || applyWarningCardToStudent;
  const invalidateUserFn = deps.invalidateUserCache || invalidateUserCache;
  const socketEmitter = deps.socketHandlers || require('../sockets/socketHandlers');

  const safeType = ['exit', 'interval_10s', 'initial_grace_expired'].includes(violationType)
    ? violationType
    : 'exit';

  const [student, batch, enrollment] = await Promise.all([
    UserModel.findById(studentId),
    BatchModel.findById(batchId).select('_id batchName mentorId focusModeEnabled focusModeUpdatedBy').lean(),
    EnrollmentModel.findOne({ studentId, batchId, status: 'approved' }).select('_id').lean()
  ]);

  if (!student || student.role !== 'student') {
    const err = new Error('Student account not found.');
    err.statusCode = 404;
    throw err;
  }
  if (!batch) {
    const err = new Error('Batch not found.');
    err.statusCode = 404;
    throw err;
  }
  if (!enrollment) {
    const err = new Error('Student is not approved in this batch.');
    err.statusCode = 403;
    throw err;
  }
  if (!batch.focusModeEnabled) {
    return {
      applied: false,
      reason: 'focus_mode_inactive',
      remainingCoins: Math.max(0, Number(student.coins) || 0),
      focusModeEnabled: false
    };
  }

  if (shouldCooldownSkipFocusPenalty({ lastPenaltyAt: student.lastFocusPenaltyAt, violationType: safeType, now })) {
    return {
      applied: false,
      reason: 'cooldown_active',
      remainingCoins: Math.max(0, Number(student.coins) || 0),
      focusModeEnabled: true
    };
  }

  const dateStr = getISTDateStr(now);
  const priorExitsToday = await LogModel.countDocuments({
    studentId: student._id,
    dateStr,
    violationType: 'exit'
  });
  const dailyExitCount = safeType === 'exit' ? priorExitsToday + 1 : priorExitsToday;

  const penalty = calculateFocusModeCoinPenalty(student.coins);
  const reasonLabel =
    safeType === 'interval_10s'
      ? `SaRu AI Focus Mode Penalty (10%): Remained outside full-screen > 10s`
      : safeType === 'initial_grace_expired'
        ? `SaRu AI Focus Mode Penalty (10%): Failed to enter full-screen within grace period`
        : `SaRu AI Focus Mode Penalty (10%): Exited Focus Mode full-screen (Exit #${dailyExitCount} today)`;

  student.coins = penalty.coinsAfter;
  student.lastFocusPenaltyAt = now;
  student.lastFocusPenaltyType = safeType;
  if (!Array.isArray(student.rewardHistory)) {
    student.rewardHistory = [];
  }
  student.rewardHistory.push({
    type: 'warning_penalty',
    amount: -penalty.coinsDeducted,
    reason: reasonLabel,
    date: now
  });
  if (student.rewardHistory.length > 100) {
    student.rewardHistory = student.rewardHistory.slice(-100);
  }
  await student.save();

  if (penalty.coinsDeducted > 0) {
    try {
      await depositFn({
        studentUser: student,
        mentorId: batch.mentorId || batch.focusModeUpdatedBy || null,
        batchId: batch._id,
        amount: penalty.coinsDeducted,
        studentCategory: 'warning_penalty',
        mentorCategory: 'warning_penalty',
        studentDescription: reasonLabel,
        mentorDescription: `SaRu AI Focus Mode penalty (${penalty.penaltyPercent}%) from ${student.name}${student.rollNumber ? ` (${student.rollNumber})` : ''}`,
        recordStudentDebit: true
      });
    } catch (depErr) {
      console.warn('[FocusMode] Bank penalty ledger warning:', depErr.message);
    }
  }

  let warningCardResult = null;
  const shouldIssueWarning =
    safeType === 'exit' &&
    dailyExitCount >= FOCUS_MODE_WARNING_THRESHOLD &&
    dailyExitCount % FOCUS_MODE_WARNING_THRESHOLD === 0;

  if (shouldIssueWarning) {
    const actorId = batch.focusModeUpdatedBy || batch.mentorId || student._id;
    warningCardResult = await warningFn({
      student,
      batchInfo: {
        batchId: batch._id,
        batchName: batch.batchName || '',
        batchDoc: batch
      },
      actorId,
      actorName: 'SaRu AI',
      actorRole: 'admin',
      category: 'Focus Mode Violation',
      reason: `Automatic SaRu AI Warning Card: Exited Focus Mode full-screen ${dailyExitCount} times on ${dateStr}`,
      penaltyPercentOverride: FOCUS_MODE_WARNING_PENALTY_PERCENT
    });
  }

  const totalDeductedCoins =
    penalty.coinsDeducted + (warningCardResult?.penalty?.coinsDeducted || 0);
  const finalRemainingCoins = warningCardResult
    ? warningCardResult.penalty.coinsAfter
    : penalty.coinsAfter;

  const logEntry = await LogModel.create({
    batchId: batch._id,
    studentId: student._id,
    studentName: student.name || '',
    studentRollNumber: student.rollNumber || '',
    dateStr,
    violationType: safeType,
    dailyExitCount,
    penaltyPercent: penalty.penaltyPercent,
    coinsBefore: penalty.coinsBefore,
    coinsDeducted: totalDeductedCoins,
    coinsAfter: finalRemainingCoins,
    warningCardTriggered: Boolean(warningCardResult),
    warningCardId: warningCardResult?.warningCard?._id || null,
    issuedByName: 'SaRu AI',
    reason: reasonLabel
  });

  try {
    invalidateUserFn(student._id);
    if (typeof deps.invalidateAnalyticsFn === 'function') {
      deps.invalidateAnalyticsFn(student._id, batch._id);
    } else {
      const { invalidateStudentAnalyticsCache, invalidateLeaderboardCache } = require('../controllers/analyticsController');
      invalidateStudentAnalyticsCache(student._id);
      invalidateLeaderboardCache(batch._id);
    }
  } catch {}

  const socketPayload = {
    batchId: batch._id,
    studentId: student._id,
    studentName: student.name,
    violationType: safeType,
    dailyExitCount,
    warningThreshold: FOCUS_MODE_WARNING_THRESHOLD,
    deductedCoins: penalty.coinsDeducted,
    warningCoinsDeducted: warningCardResult?.penalty?.coinsDeducted || 0,
    totalDeductedCoins,
    remainingCoins: finalRemainingCoins,
    warningCardIssued: Boolean(warningCardResult),
    warningCardNumber: warningCardResult?.nextActiveWarnings || null,
    triggeredBlock: Boolean(warningCardResult?.triggeredBlock),
    issuedByName: 'SaRu AI',
    dateStr,
    timestamp: now
  };

  try {
    if (typeof socketEmitter?.emitToUser === 'function') {
      socketEmitter.emitToUser(student._id.toString(), 'focus-mode-penalty-applied', socketPayload);
    }
    const staffRecipients = [
      batch.mentorId?.toString(),
      batch.focusModeUpdatedBy?.toString()
    ].filter(Boolean);
    if (staffRecipients.length > 0 && typeof socketEmitter?.emitToUsers === 'function') {
      socketEmitter.emitToUsers(staffRecipients, 'focus-mode-log-added', socketPayload);
    }
    if (typeof socketEmitter?.emitToBatch === 'function') {
      socketEmitter.emitToBatch(batch._id.toString(), 'focus-mode-log-added', socketPayload);
    }
  } catch {}

  return {
    applied: true,
    focusModeEnabled: true,
    violationType: safeType,
    dateStr,
    dailyExitCount,
    warningThreshold: FOCUS_MODE_WARNING_THRESHOLD,
    deductedCoins: penalty.coinsDeducted,
    warningCoinsDeducted: warningCardResult?.penalty?.coinsDeducted || 0,
    totalDeductedCoins,
    remainingCoins: finalRemainingCoins,
    warningCardIssued: Boolean(warningCardResult),
    warningCard: warningCardResult?.warningCard || null,
    triggeredBlock: Boolean(warningCardResult?.triggeredBlock),
    activeWarningCount: warningCardResult ? warningCardResult.nextActiveWarnings : (student.activeWarningCount || 0),
    issuedByName: 'SaRu AI',
    logId: logEntry?._id || null
  };
};

module.exports = {
  FOCUS_MODE_COIN_PERCENT,
  FOCUS_MODE_WARNING_THRESHOLD,
  FOCUS_MODE_WARNING_PENALTY_PERCENT,
  calculateFocusModeCoinPenalty,
  shouldCooldownSkipFocusPenalty,
  processFocusModeViolation
};
