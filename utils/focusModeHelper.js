const User = require('../models/User');
const Batch = require('../models/Batch');
const Enrollment = require('../models/Enrollment');
const Attendance = require('../models/Attendance');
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
const FOCUS_ACTIVE_HEARTBEAT_TTL_MS = 3 * 60 * 1000;
const FOCUS_EXIT_VIOLATION_TYPES = ['exit', 'app_switch', 'tab_switch', 'window_blur'];
const ALL_FOCUS_VIOLATION_TYPES = [...FOCUS_EXIT_VIOLATION_TYPES, 'interval_10s', 'initial_grace_expired'];

/**
 * Formats a clear, user-visible Focus Mode violation description.
 */
const formatFocusViolationReason = (violationType = 'exit', dailyExitCount = 1) => {
  if (violationType === 'interval_10s') {
    return 'SaRu AI Focus Mode Penalty (10%): Remained outside Focus Mode > 10s';
  }
  if (violationType === 'app_switch' || violationType === 'window_blur') {
    return `SaRu AI Focus Mode Penalty (10%): Switched app / pressed Windows key / left window (Violation #${dailyExitCount} today)`;
  }
  if (violationType === 'tab_switch') {
    return `SaRu AI Focus Mode Penalty (10%): Switched browser tab or shifted desktop (Violation #${dailyExitCount} today)`;
  }
  if (violationType === 'initial_grace_expired') {
    return 'SaRu AI Focus Mode Penalty (10%): Failed to stay in Focus Mode full-screen';
  }
  return `SaRu AI Focus Mode Penalty (10%): Exited Focus Mode full-screen (Violation #${dailyExitCount} today)`;
};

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
 * Resolves whether Focus Mode effectively applies to an enrolled student based on:
 * - active check-in requirement
 * - batch-wide focusModeEnabled flag
 * - mentor individual override ('included' | 'released' | '')
 */
const resolveEffectiveFocusForStudent = ({
  batchFocusEnabled = false,
  enrollmentFocusOverride = '',
  isCheckedIn = false
} = {}) => {
  if (!isCheckedIn) {
    return { active: false, reason: 'not_checked_in', override: String(enrollmentFocusOverride || '') };
  }
  const override = String(enrollmentFocusOverride || '');
  if (batchFocusEnabled) {
    if (override === 'released') {
      return { active: false, reason: 'individually_released', override };
    }
    return { active: true, reason: 'batch_focus', override };
  }
  if (override === 'included') {
    return { active: true, reason: 'individually_included', override };
  }
  return { active: false, reason: 'focus_mode_inactive', override };
};

/**
 * Verifies whether a student currently has an active Attendance check-in session today.
 * Focus Mode must NEVER lock or penalize students who have not checked in to class.
 */
const hasActiveStudentCheckIn = async ({
  studentId,
  dateStr = getISTDateStr(),
  AttendanceModel = Attendance
} = {}) => {
  if (!studentId || !AttendanceModel || typeof AttendanceModel.findOne !== 'function') {
    return false;
  }
  const activeSession = await AttendanceModel.findOne({
    studentId,
    dateStr,
    isActive: true
  })
    .select('_id accessType')
    .lean();
  return Boolean(activeSession);
};

/**
 * Applies immediate/recurring 10% SaRu AI Focus Mode coin penalty and automatically raises
 * a 50% SaRu AI Warning Card every 5th daily full-screen exit.
 */
const classifyFocusConfidence = ({ violationType = 'exit', isHidden = null, isFullscreen = null } = {}) => {
  if (isHidden === true || isFullscreen === false || violationType === 'tab_switch' || violationType === 'exit') {
    return 'high';
  }
  if (isHidden === false && isFullscreen === true) {
    return 'low';
  }
  return 'unknown';
};

const sanitizeFocusEvidence = (raw = {}) => {
  if (!raw || typeof raw !== 'object') {
    return {
      isHidden: null,
      isFullscreen: null,
      hasFocus: null,
      routePath: '',
      triggerSource: '',
      durationOutsideMs: 0,
      strikeInIncident: 0,
      userAgentShort: ''
    };
  }
  const toBoolOrNull = (v) => (typeof v === 'boolean' ? v : null);
  const cleanStr = (v, maxLen) => (v ? String(v).trim().slice(0, maxLen) : '');
  const toPosInt = (v, maxVal) => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.min(maxVal, n);
  };
  return {
    isHidden: toBoolOrNull(raw.isHidden),
    isFullscreen: toBoolOrNull(raw.isFullscreen),
    hasFocus: toBoolOrNull(raw.hasFocus),
    routePath: cleanStr(raw.routePath, 120),
    triggerSource: cleanStr(raw.triggerSource, 32),
    durationOutsideMs: toPosInt(raw.durationOutsideMs, 3600000),
    strikeInIncident: toPosInt(raw.strikeInIncident, 10),
    userAgentShort: cleanStr(raw.userAgentShort, 64)
  };
};

const processFocusModeViolation = async ({
  studentId,
  batchId,
  violationType = 'exit',
  evidence = null,
  now = new Date(),
  deps = {}
}) => {
  const UserModel = deps.User || User;
  const BatchModel = deps.Batch || Batch;
  const EnrollmentModel = deps.Enrollment || Enrollment;
  const AttendanceModel = deps.Attendance || Attendance;
  const LogModel = deps.FocusModePenaltyLog || FocusModePenaltyLog;
  const depositFn = deps.depositCoinsToMentorAccount || depositCoinsToMentorAccount;
  const warningFn = deps.applyWarningCardToStudent || applyWarningCardToStudent;
  const invalidateUserFn = deps.invalidateUserCache || invalidateUserCache;
  const socketEmitter = deps.socketHandlers || require('../sockets/socketHandlers');

  const safeType = ALL_FOCUS_VIOLATION_TYPES.includes(violationType)
    ? violationType
    : 'exit';
  const isActiveViolation = FOCUS_EXIT_VIOLATION_TYPES.includes(safeType);

  const [student, batch, enrollment] = await Promise.all([
    UserModel.findById(studentId),
    BatchModel.findById(batchId).select('_id batchName mentorId focusModeEnabled focusModeUpdatedBy').lean(),
    EnrollmentModel.findOne({ studentId, batchId, status: 'approved' }).select('_id focusModeOverride').lean()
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

  const effectiveRule = resolveEffectiveFocusForStudent({
    batchFocusEnabled: Boolean(batch.focusModeEnabled),
    enrollmentFocusOverride: enrollment.focusModeOverride || '',
    isCheckedIn: true
  });
  if (!effectiveRule.active) {
    return {
      applied: false,
      reason: effectiveRule.reason,
      remainingCoins: Math.max(0, Number(student.coins) || 0),
      focusModeEnabled: false,
      individuallyReleased: effectiveRule.reason === 'individually_released'
    };
  }

  const dateStr = getISTDateStr(now);
  const checkedIn = await hasActiveStudentCheckIn({
    studentId: student._id,
    dateStr,
    AttendanceModel
  });
  if (!checkedIn) {
    return {
      applied: false,
      reason: 'student_not_checked_in',
      remainingCoins: Math.max(0, Number(student.coins) || 0),
      focusModeEnabled: true,
      checkedIn: false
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

  const priorExitsToday = await LogModel.countDocuments({
    studentId: student._id,
    dateStr,
    violationType: { $in: FOCUS_EXIT_VIOLATION_TYPES }
  });
  const dailyExitCount = isActiveViolation ? priorExitsToday + 1 : priorExitsToday;

  const penalty = calculateFocusModeCoinPenalty(student.coins);
  const reasonLabel = formatFocusViolationReason(safeType, dailyExitCount);

  student.coins = penalty.coinsAfter;
  student.lastFocusPenaltyAt = now;
  student.lastFocusPenaltyType = safeType;
  student.focusState = 'violated';
  student.focusBatchId = batch._id;
  student.focusStateUpdatedAt = now;
  student.focusLastViolationType = safeType;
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
    isActiveViolation &&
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
      reason: `Automatic SaRu AI Warning Card: Exited/left Focus Mode ${dailyExitCount} times on ${dateStr}`,
      penaltyPercentOverride: FOCUS_MODE_WARNING_PENALTY_PERCENT
    });
  }

  const totalDeductedCoins =
    penalty.coinsDeducted + (warningCardResult?.penalty?.coinsDeducted || 0);
  const finalRemainingCoins = warningCardResult
    ? warningCardResult.penalty.coinsAfter
    : penalty.coinsAfter;

  const cleanEvidence = sanitizeFocusEvidence(evidence);
  const confidenceLevel = classifyFocusConfidence({
    violationType: safeType,
    isHidden: cleanEvidence.isHidden,
    isFullscreen: cleanEvidence.isFullscreen
  });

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
    reason: reasonLabel,
    confidenceLevel,
    evidence: cleanEvidence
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
    reason: reasonLabel,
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
    confidenceLevel,
    evidence: cleanEvidence,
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
    reason: reasonLabel,
    confidenceLevel,
    evidence: cleanEvidence,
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

/**
 * Builds the per-student Focus Mode Monitor roster and summary counters for a batch.
 */
const buildBatchFocusMonitorRoster = ({
  batchId,
  enrollments = [],
  logs = [],
  activeCheckInStudentIds = null,
  focusModeEnabled = false,
  now = new Date()
} = {}) => {
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const batchIdStr = batchId ? String(batchId) : '';
  const checkedInSet = activeCheckInStudentIds instanceof Set
    ? activeCheckInStudentIds
    : (Array.isArray(activeCheckInStudentIds) ? new Set(activeCheckInStudentIds.map(String)) : null);
  const statsByStudent = new Map();

  for (const log of logs || []) {
    const sIdStr = log?.studentId ? String(log.studentId) : '';
    if (!sIdStr) continue;
    const prev = statsByStudent.get(sIdStr) || {
      todayViolations: 0,
      todayIntervals: 0,
      todayCoinsDeducted: 0,
      todayRefundedCoins: 0,
      unrefundedTodayCoins: 0,
      todayWarningCards: 0,
      lastLog: null
    };
    const logCoins = Math.max(0, Number(log.coinsDeducted) || 0);
    if (FOCUS_EXIT_VIOLATION_TYPES.includes(log.violationType)) {
      prev.todayViolations += 1;
    } else if (log.violationType === 'interval_10s') {
      prev.todayIntervals += 1;
    }
    prev.todayCoinsDeducted += logCoins;
    if (log.refunded) {
      prev.todayRefundedCoins += logCoins;
    } else if (logCoins > 0) {
      prev.unrefundedTodayCoins += logCoins;
    }
    if (log.warningCardTriggered) prev.todayWarningCards += 1;
    if (!prev.lastLog || new Date(log.createdAt) > new Date(prev.lastLog.createdAt)) {
      prev.lastLog = log;
    }
    statsByStudent.set(sIdStr, prev);
  }

  const students = [];
  const counts = {
    totalEnrolled: 0,
    checkedInCount: 0,
    targetedFocusCount: 0,
    releasedCount: 0,
    inFocusCount: 0,
    violatedCount: 0,
    awaitingCount: 0,
    offlineCount: 0,
    notCheckedInCount: 0
  };

  const statusOrder = { violated: 0, awaiting_entry: 1, in_focus: 2, offline: 3, released: 4, not_checked_in: 5 };

  for (const enr of enrollments || []) {
    const u = enr?.studentId && typeof enr.studentId === 'object' ? enr.studentId : null;
    if (!u || u.role !== 'student') continue;
    const sIdStr = String(u._id);
    const stat = statsByStudent.get(sIdStr) || {
      todayViolations: 0,
      todayIntervals: 0,
      todayCoinsDeducted: 0,
      todayRefundedCoins: 0,
      unrefundedTodayCoins: 0,
      todayWarningCards: 0,
      lastLog: null
    };

    const isCheckedIn = checkedInSet ? checkedInSet.has(sIdStr) : true;
    const focusOverride = String(enr.focusModeOverride || '');
    const effective = resolveEffectiveFocusForStudent({
      batchFocusEnabled: Boolean(focusModeEnabled),
      enrollmentFocusOverride: focusOverride,
      isCheckedIn
    });
    const focusMatch = !u.focusBatchId || String(u.focusBatchId) === batchIdStr;
    const updatedMs = u.focusStateUpdatedAt ? new Date(u.focusStateUpdatedAt).getTime() : 0;
    const isFresh = Boolean(updatedMs && nowMs - updatedMs <= FOCUS_ACTIVE_HEARTBEAT_TTL_MS);

    let liveStatus = !isCheckedIn
      ? 'not_checked_in'
      : effective.reason === 'individually_released'
        ? 'released'
        : 'offline';

    if (effective.active && isCheckedIn && focusMatch) {
      if (u.focusState === 'violated' && updatedMs && nowMs - updatedMs <= 15 * 60 * 1000) {
        liveStatus = 'violated';
      } else if (u.focusState === 'in_focus' && isFresh) {
        liveStatus = 'in_focus';
      } else if (u.focusState === 'awaiting_entry' && isFresh) {
        liveStatus = 'awaiting_entry';
      }
    }

    counts.totalEnrolled += 1;
    if (isCheckedIn) counts.checkedInCount += 1;
    else counts.notCheckedInCount += 1;
    if (effective.active) counts.targetedFocusCount += 1;
    if (effective.reason === 'individually_released') counts.releasedCount += 1;

    if (liveStatus === 'in_focus') counts.inFocusCount += 1;
    else if (liveStatus === 'violated') counts.violatedCount += 1;
    else if (liveStatus === 'awaiting_entry') counts.awaitingCount += 1;
    else if (liveStatus === 'offline') counts.offlineCount += 1;

    students.push({
      studentId: u._id,
      name: u.name || 'Student',
      rollNumber: u.rollNumber || '',
      email: u.email || '',
      clusterName: enr.clusterNameSnapshot || '',
      coins: Math.max(0, Number(u.coins) || 0),
      activeWarningCount: Number(u.activeWarningCount) || 0,
      isBlocked: Boolean(u.isBlocked),
      isTestStudent: Boolean(u.isTestStudent),
      isCheckedIn,
      focusModeOverride: focusOverride,
      effectiveFocusActive: effective.active,
      effectiveFocusReason: effective.reason,
      liveStatus,
      focusStateUpdatedAt: u.focusStateUpdatedAt || null,
      focusLastViolationType: u.focusLastViolationType || stat.lastLog?.violationType || '',
      todayViolations: stat.todayViolations,
      todayIntervals: stat.todayIntervals,
      todayCoinsDeducted: stat.todayCoinsDeducted,
      todayRefundedCoins: stat.todayRefundedCoins,
      unrefundedTodayCoins: stat.unrefundedTodayCoins,
      todayWarningCards: stat.todayWarningCards,
      lastLogAt: stat.lastLog?.createdAt || null,
      lastLogReason: stat.lastLog?.reason || ''
    });
  }

  students.sort((a, b) => {
    const orderDiff = (statusOrder[a.liveStatus] ?? 9) - (statusOrder[b.liveStatus] ?? 9);
    if (orderDiff !== 0) return orderDiff;
    if (b.todayCoinsDeducted !== a.todayCoinsDeducted) return b.todayCoinsDeducted - a.todayCoinsDeducted;
    return String(a.name).localeCompare(String(b.name));
  });

  return { students, counts };
};

/**
 * Refunds all un-refunded Focus Mode penalty coins deducted from a student on a specific dateStr (IST).
 * Uses atomic per-log `refunded: true` claims before crediting coins to prevent double refunds.
 */
const refundStudentFocusPenaltiesForDate = async ({
  studentId,
  batchId,
  dateStr = null,
  refundedById = null,
  refundedByName = 'Mentor/Admin',
  now = new Date(),
  deps = {}
}) => {
  const UserModel = deps.User || User;
  const BatchModel = deps.Batch || Batch;
  const LogModel = deps.FocusModePenaltyLog || FocusModePenaltyLog;
  const invalidateUserFn = deps.invalidateUserCache || invalidateUserCache;
  const recordBankTxFn =
    deps.recordBankTransaction ||
    (() => {
      try {
        return require('./bankHelper').recordBankTransaction;
      } catch {
        return null;
      }
    })();
  const socketEmitter = deps.socketHandlers || require('../sockets/socketHandlers');

  const safeDateStr = String(dateStr || getISTDateStr(now)).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(safeDateStr)) {
    const err = new Error('Invalid date format. Expected YYYY-MM-DD.');
    err.statusCode = 400;
    throw err;
  }

  const [student, batch] = await Promise.all([
    UserModel.findById(studentId),
    BatchModel.findById(batchId).select('_id batchName mentorId').lean()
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

  const unrefundedLogs = await LogModel.find({
    batchId: batch._id,
    studentId: student._id,
    dateStr: safeDateStr,
    refunded: { $ne: true },
    coinsDeducted: { $gt: 0 }
  })
    .select('_id coinsDeducted')
    .lean();

  if (!Array.isArray(unrefundedLogs) || unrefundedLogs.length === 0) {
    return {
      refunded: false,
      reason: 'nothing_to_refund',
      batchId: batch._id,
      studentId: student._id,
      studentName: student.name,
      dateStr: safeDateStr,
      refundedCoins: 0,
      refundedCount: 0,
      remainingCoins: Math.max(0, Number(student.coins) || 0)
    };
  }

  const logIds = unrefundedLogs.map((l) => l._id).filter(Boolean);
  const totalRefundCoins = unrefundedLogs.reduce(
    (sum, l) => sum + Math.max(0, Number(l.coinsDeducted) || 0),
    0
  );

  if (totalRefundCoins <= 0 || logIds.length === 0) {
    return {
      refunded: false,
      reason: 'nothing_to_refund',
      batchId: batch._id,
      studentId: student._id,
      studentName: student.name,
      dateStr: safeDateStr,
      refundedCoins: 0,
      refundedCount: 0,
      remainingCoins: Math.max(0, Number(student.coins) || 0)
    };
  }

  const updateRes = await LogModel.updateMany(
    { _id: { $in: logIds }, refunded: { $ne: true } },
    {
      $set: {
        refunded: true,
        refundedAt: now,
        refundedBy: refundedById || null,
        refundedByName: refundedByName || 'Mentor/Admin'
      }
    }
  );

  if (updateRes && typeof updateRes.modifiedCount === 'number' && updateRes.modifiedCount === 0) {
    return {
      refunded: false,
      reason: 'already_refunded',
      batchId: batch._id,
      studentId: student._id,
      studentName: student.name,
      dateStr: safeDateStr,
      refundedCoins: 0,
      refundedCount: 0,
      remainingCoins: Math.max(0, Number(student.coins) || 0)
    };
  }

  const coinsBefore = Math.max(0, Math.floor(Number(student.coins) || 0));
  const coinsAfter = coinsBefore + totalRefundCoins;
  const reasonLabel = `Focus Mode Penalty Refund (${safeDateStr}) — Resent +${totalRefundCoins} Coins by ${refundedByName || 'Mentor/Admin'}`;

  student.coins = coinsAfter;
  if (!Array.isArray(student.rewardHistory)) {
    student.rewardHistory = [];
  }
  student.rewardHistory.push({
    type: 'focus_refund',
    amount: totalRefundCoins,
    reason: reasonLabel,
    date: now
  });
  if (student.rewardHistory.length > 100) {
    student.rewardHistory = student.rewardHistory.slice(-100);
  }
  await student.save();

  if (typeof recordBankTxFn === 'function') {
    try {
      await recordBankTxFn({
        userId: student._id,
        accountType: 'student',
        direction: 'credit',
        category: 'admin_adjustment',
        amount: totalRefundCoins,
        balanceAfter: coinsAfter,
        counterpartyUserId: refundedById || batch.mentorId || null,
        counterpartyName: refundedByName || 'Mentor/Admin',
        batchId: batch._id,
        referenceId: `focus-refund-${student._id}-${safeDateStr}-${logIds.length}`,
        description: reasonLabel
      });
    } catch (bankErr) {
      console.warn('[FocusMode] Bank refund ledger warning:', bankErr.message);
    }
  }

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

  const payload = {
    batchId: batch._id,
    batchName: batch.batchName || '',
    studentId: student._id,
    studentName: student.name || '',
    dateStr: safeDateStr,
    refundedCoins: totalRefundCoins,
    refundedCount: unrefundedLogs.length,
    coinsBefore,
    remainingCoins: coinsAfter,
    refundedByName: refundedByName || 'Mentor/Admin',
    timestamp: now
  };

  try {
    if (typeof socketEmitter?.emitToUser === 'function') {
      socketEmitter.emitToUser(student._id.toString(), 'focus-mode-refund-applied', payload);
    }
    if (typeof socketEmitter?.emitToBatch === 'function') {
      socketEmitter.emitToBatch(batch._id.toString(), 'focus-mode-log-added', {
        ...payload,
        type: 'refund'
      });
    }
  } catch {}

  return {
    refunded: true,
    ...payload
  };
};

module.exports = {
  FOCUS_MODE_COIN_PERCENT,
  FOCUS_MODE_WARNING_THRESHOLD,
  FOCUS_MODE_WARNING_PENALTY_PERCENT,
  FOCUS_EXIT_VIOLATION_TYPES,
  ALL_FOCUS_VIOLATION_TYPES,
  formatFocusViolationReason,
  calculateFocusModeCoinPenalty,
  shouldCooldownSkipFocusPenalty,
  hasActiveStudentCheckIn,
  resolveEffectiveFocusForStudent,
  classifyFocusConfidence,
  sanitizeFocusEvidence,
  processFocusModeViolation,
  buildBatchFocusMonitorRoster,
  refundStudentFocusPenaltiesForDate
};
