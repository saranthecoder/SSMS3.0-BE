const mongoose = require('mongoose');
const User = require('../models/User');
const Batch = require('../models/Batch');
const Enrollment = require('../models/Enrollment');
const Attendance = require('../models/Attendance');
const Leave = require('../models/Leave');
const DailyWorkload = require('../models/DailyWorkload');
const Cluster = require('../models/Cluster');
const WarningCard = require('../models/WarningCard');
const DisciplinaryFine = require('../models/DisciplinaryFine');
const WarningPoolDistribution = require('../models/WarningPoolDistribution');
const DisciplinaryAppeal = require('../models/DisciplinaryAppeal');
const DisciplinaryPolicy = require('../models/DisciplinaryPolicy');
const StudentAccessLog = require('../models/StudentAccessLog');
const GamificationEvent = require('../models/GamificationEvent');
const { invalidateUserCache } = require('../middleware/authMiddleware');
const { awardCoinsWithCap, checkAndAwardBadges } = require('../utils/gamification');
const { getLeaderboardData, invalidateLeaderboardCache } = require('./analyticsController');
const { isBatchMentorOrAdmin, normalizeIdStr } = require('../utils/clusterHelper');
const { getPreviousDayISTDateStr } = require('../utils/checkinEligibility');
const { coalesceCached, invalidateCachePrefix } = require('../utils/responseCache');
const {
  buildDefaultPolicyTemplate,
  calculateWarningCoinPenalty,
  calculateTop3PoolDistribution,
  shouldBlockForWarnings,
  evaluatePreviousDayUnapprovedAbsences
} = require('../utils/disciplinaryPolicy');

/**
 * One-time idempotent upgrade for legacy DisciplinaryPolicy documents created when
 * the default warning block threshold was 3 instead of 5.
 */
const upgradeLegacyPolicyIfNeeded = async (policyDoc) => {
  if (!policyDoc || (policyDoc.policyVersion || 1) >= 2) {
    return policyDoc;
  }

  const updateSet = { policyVersion: 2 };
  const nextSections = Array.isArray(policyDoc.sections) ? [...policyDoc.sections] : [];
  if (policyDoc.maxWarningsBeforeBlock === 3) {
    updateSet.maxWarningsBeforeBlock = 5;
  }
  if (
    nextSections[0] &&
    /3rd Card|3 active warning/i.test(`${nextSections[0].badge || ''} ${nextSections[0].summary || ''} ${(nextSections[0].clauses || []).join(' ')}`)
  ) {
    const defaultSec1 = buildDefaultPolicyTemplate().sections[0];
    nextSections[0] = {
      ...nextSections[0],
      badge: defaultSec1.badge,
      summary: defaultSec1.summary,
      clauses: defaultSec1.clauses
    };
    updateSet.sections = nextSections;
  }

  const updated = await DisciplinaryPolicy.findByIdAndUpdate(
    policyDoc._id,
    { $set: updateSet },
    { new: true }
  ).lean();
  return updated || { ...policyDoc, ...updateSet };
};

/**
 * Load batch-specific policy if defined, otherwise fall back to the 'global' policy
 * (seeding the global policy document cleanly on first access).
 */
const resolveDisciplinaryPolicy = async (batchId = null) => {
  const cacheKey = `disc_policy:${batchId && batchId !== 'all' ? String(batchId) : 'global'}`;
  return coalesceCached(cacheKey, 20000, async () => {
    if (batchId && batchId !== 'all') {
      const batchPolicy = await DisciplinaryPolicy.findOne({ scopeKey: `batch_${batchId}` }).lean();
      if (batchPolicy) return upgradeLegacyPolicyIfNeeded(batchPolicy);
    }

    let globalPolicy = await DisciplinaryPolicy.findOne({ scopeKey: 'global' }).lean();
    if (!globalPolicy) {
      const created = await DisciplinaryPolicy.create(buildDefaultPolicyTemplate());
      globalPolicy = created.toObject();
    }
    return upgradeLegacyPolicyIfNeeded(globalPolicy);
  });
};

/**
 * Resolve student's primary approved enrollment + batch metadata.
 */
const resolveStudentBatchInfo = async (studentId, preferredBatchId = null) => {
  const query = {
    studentId,
    status: { $regex: /^approved$/i }
  };
  if (preferredBatchId && preferredBatchId !== 'all') {
    query.batchId = preferredBatchId;
  }

  let enrollment = await Enrollment.findOne(query)
    .populate('batchId', 'batchName mentorId mentors')
    .sort({ createdAt: -1 })
    .lean();

  if (!enrollment && preferredBatchId) {
    enrollment = await Enrollment.findOne({
      studentId,
      status: { $regex: /^approved$/i }
    })
      .populate('batchId', 'batchName mentorId mentors')
      .sort({ createdAt: -1 })
      .lean();
  }

  const batchDoc = enrollment?.batchId && typeof enrollment.batchId === 'object' ? enrollment.batchId : null;
  return {
    batchDoc,
    batchId: batchDoc?._id || null,
    batchName: batchDoc?.batchName || ''
  };
};

// @desc    Get active Rules & Regulations policy document
// @route   GET /api/disciplinary/rules
// @access  Private
const getDisciplinaryRules = async (req, res) => {
  try {
    let targetBatchId = req.query.batchId && req.query.batchId !== 'all' ? req.query.batchId : null;
    if (!targetBatchId && req.user?.role === 'student') {
      const info = await resolveStudentBatchInfo(req.user._id);
      targetBatchId = info.batchId ? info.batchId.toString() : null;
    }

    const policy = await resolveDisciplinaryPolicy(targetBatchId);
    let hasBatchOverride = false;
    if (targetBatchId) {
      hasBatchOverride = policy.scopeKey === `batch_${targetBatchId}`;
    }

    res.json({
      policy,
      hasBatchOverride,
      evaluatedBatchId: targetBatchId
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update Rules & Regulations policy (editable by mentor or admin)
// @route   PUT /api/disciplinary/rules
// @access  Private (Mentor / Admin)
const updateDisciplinaryRules = async (req, res) => {
  try {
    const {
      title,
      subtitle,
      maxWarningsBeforeBlock,
      coinPenaltyPercent,
      autoBlockOnUnapprovedAbsence,
      requireLetterApprovalToUnblock,
      sections,
      customNotice,
      applyToBatchOnly,
      batchId
    } = req.body;

    let scopeKey = 'global';
    let targetBatchId = null;

    if (applyToBatchOnly && batchId && batchId !== 'all') {
      const batch = await Batch.findById(batchId).select('mentorId mentors').lean();
      if (!batch) {
        return res.status(404).json({ message: 'Target batch not found.' });
      }
      if (!isBatchMentorOrAdmin(req.user, batch)) {
        return res.status(403).json({ message: 'Not authorized to edit rules for this batch.' });
      }
      scopeKey = `batch_${batch._id}`;
      targetBatchId = batch._id;
    }

    const defaults = buildDefaultPolicyTemplate();
    const clampedMaxWarnings = Math.min(10, Math.max(1, parseInt(maxWarningsBeforeBlock, 10) || defaults.maxWarningsBeforeBlock));
    const parsedCoinPct = coinPenaltyPercent !== undefined && coinPenaltyPercent !== ''
      ? Number(coinPenaltyPercent)
      : defaults.coinPenaltyPercent;
    const clampedCoinPenalty = Math.min(100, Math.max(0, Number.isFinite(parsedCoinPct) ? parsedCoinPct : defaults.coinPenaltyPercent));

    const sanitizedSections = Array.isArray(sections)
      ? sections
          .filter(s => s && String(s.title || '').trim())
          .map(s => ({
            title: String(s.title).trim(),
            badge: String(s.badge || 'Policy').trim(),
            severity: ['warning', 'danger', 'info', 'success'].includes(s.severity) ? s.severity : 'info',
            summary: String(s.summary || '').trim(),
            clauses: Array.isArray(s.clauses)
              ? s.clauses.map(c => String(c || '').trim()).filter(Boolean)
              : []
          }))
      : defaults.sections;

    const updated = await DisciplinaryPolicy.findOneAndUpdate(
      { scopeKey },
      {
        scopeKey,
        batchId: targetBatchId,
        title: String(title || defaults.title).trim(),
        subtitle: String(subtitle ?? defaults.subtitle).trim(),
        maxWarningsBeforeBlock: clampedMaxWarnings,
        coinPenaltyPercent: clampedCoinPenalty,
        autoBlockOnUnapprovedAbsence: autoBlockOnUnapprovedAbsence !== undefined ? Boolean(autoBlockOnUnapprovedAbsence) : true,
        requireLetterApprovalToUnblock: requireLetterApprovalToUnblock !== undefined ? Boolean(requireLetterApprovalToUnblock) : true,
        sections: sanitizedSections,
        customNotice: String(customNotice ?? defaults.customNotice).trim(),
        updatedBy: req.user._id,
        updatedByName: req.user.name || 'Mentor',
        updatedByRole: req.user.role
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();

    invalidateCachePrefix('disc_policy:');

    try {
      const socketHandlers = require('../sockets/socketHandlers');
      if (targetBatchId) {
        socketHandlers.emitToBatch(targetBatchId.toString(), 'disciplinary-rules-updated', { policy: updated });
      } else {
        socketHandlers.emitToAll('disciplinary-rules-updated', { policy: updated });
      }
    } catch {}

    res.json({
      success: true,
      message: targetBatchId
        ? 'Batch-specific Rules & Regulations updated and published to students.'
        : 'Rules & Regulations updated and reflected across the student panel.',
      policy: updated
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Reset Rules & Regulations back to defaults
// @route   POST /api/disciplinary/rules/reset
// @access  Private (Mentor / Admin)
const resetDisciplinaryRules = async (req, res) => {
  try {
    const { batchId, batchOnly } = req.body || {};
    if (batchOnly && batchId && batchId !== 'all') {
      const batch = await Batch.findById(batchId).select('mentorId mentors').lean();
      if (!batch || !isBatchMentorOrAdmin(req.user, batch)) {
        return res.status(403).json({ message: 'Not authorized to reset rules for this batch.' });
      }
      await DisciplinaryPolicy.deleteOne({ scopeKey: `batch_${batch._id}` });
      const fallback = await resolveDisciplinaryPolicy(null);
      return res.json({
        success: true,
        message: 'Batch override cleared. Reverted to institutional default rules.',
        policy: fallback
      });
    }

    const defaults = buildDefaultPolicyTemplate();
    const updated = await DisciplinaryPolicy.findOneAndUpdate(
      { scopeKey: 'global' },
      {
        ...defaults,
        updatedBy: req.user._id,
        updatedByName: req.user.name || 'Mentor',
        updatedByRole: req.user.role
      },
      { upsert: true, new: true }
    ).lean();

    try {
      require('../sockets/socketHandlers').emitToAll('disciplinary-rules-updated', { policy: updated });
    } catch {}

    res.json({
      success: true,
      message: 'Rules & Regulations reset to institutional defaults.',
      policy: updated
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get current student's disciplinary standing, warning cards, appeals & active rules
// @route   GET /api/disciplinary/my-status
// @access  Private (Student)
const getMyDisciplinaryStatus = async (req, res) => {
  try {
    const [student, batchInfo, warningCards, fines, appeals] = await Promise.all([
      User.findById(req.user._id)
        .select('name email rollNumber role coins points isBlocked blockType blockReason blockedForDateStr blockedAt activeWarningCount totalWarningCount isSuspended suspendedUntil suspensionReason')
        .lean(),
      resolveStudentBatchInfo(req.user._id),
      WarningCard.find({ studentId: req.user._id }).sort({ createdAt: -1 }).lean(),
      DisciplinaryFine.find({ studentId: req.user._id }).sort({ createdAt: -1 }).lean(),
      DisciplinaryAppeal.find({ studentId: req.user._id }).sort({ createdAt: -1 }).lean()
    ]);

    if (!student) {
      return res.status(404).json({ message: 'Student account not found.' });
    }

    const policy = await resolveDisciplinaryPolicy(batchInfo.batchId ? batchInfo.batchId.toString() : null);

    res.json({
      student,
      batch: batchInfo.batchDoc ? { _id: batchInfo.batchId, batchName: batchInfo.batchName } : null,
      warningCards,
      fines,
      appeals,
      policy
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Blocked student uploads & submits explanation/apology letter to mentor
// @route   POST /api/disciplinary/submit-letter
// @access  Private (Student)
const submitDisciplinaryLetter = async (req, res) => {
  try {
    const { letterUrl, studentExplanation } = req.body;
    const student = await User.findById(req.user._id);

    if (!student || student.role !== 'student') {
      return res.status(404).json({ message: 'Student account not found.' });
    }
    if (!student.isBlocked) {
      return res.status(400).json({ message: 'Your panel is currently active and does not require an unlock letter.' });
    }
    if (!letterUrl || !String(letterUrl).trim()) {
      return res.status(400).json({ message: 'Please upload a PDF apology / explanation letter.' });
    }
    if (!studentExplanation || !String(studentExplanation).trim()) {
      return res.status(400).json({ message: 'Please write an explanation along with your letter.' });
    }

    const existingPending = await DisciplinaryAppeal.findOne({
      studentId: student._id,
      status: 'pending'
    }).lean();
    if (existingPending) {
      return res.status(400).json({
        message: 'You already have a letter awaiting mentor review. Please wait for your mentor\'s decision.'
      });
    }

    const batchInfo = await resolveStudentBatchInfo(student._id);
    const appeal = await DisciplinaryAppeal.create({
      studentId: student._id,
      studentName: student.name,
      studentRollNumber: student.rollNumber || '',
      studentEmail: student.email || '',
      batchId: batchInfo.batchId,
      batchName: batchInfo.batchName,
      blockType: student.blockType || 'manual',
      absentDateStr: student.blockedForDateStr || '',
      blockReasonSnapshot: student.blockReason || 'Disciplinary panel block',
      activeWarningCountAtSubmit: student.activeWarningCount || 0,
      letterUrl: String(letterUrl).trim(),
      studentExplanation: String(studentExplanation).trim(),
      status: 'pending'
    });

    // Notify mentor(s) in real time
    try {
      const socketHandlers = require('../sockets/socketHandlers');
      const mentorIds = new Set();
      if (batchInfo.batchDoc?.mentorId) mentorIds.add(batchInfo.batchDoc.mentorId.toString());
      if (Array.isArray(batchInfo.batchDoc?.mentors)) {
        batchInfo.batchDoc.mentors.forEach(m => mentorIds.add(m.toString()));
      }
      for (const mId of mentorIds) {
        socketHandlers.emitToUser(mId, 'disciplinary-appeal-submitted', {
          appealId: appeal._id,
          studentName: student.name,
          studentRollNumber: student.rollNumber || '',
          blockType: appeal.blockType,
          batchName: appeal.batchName,
          timestamp: new Date()
        });
      }
    } catch {}

    res.status(201).json({
      success: true,
      message: 'Letter submitted successfully! Your panel will reopen once your mentor reviews and approves it.',
      appeal
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Core shared helper that applies a Warning Card (+ coin penalty, mentor deposit,
 * audit logs, auto-checkout on threshold block, and socket events).
 */
const applyWarningCardToStudent = async ({
  student,
  batchInfo,
  actorId,
  actorName = 'Mentor',
  actorRole = 'mentor',
  preferredMentorUser = null,
  category = 'General Conduct',
  reason,
  penaltyPercentOverride = null
}) => {
  const resolvedBatchInfo = batchInfo || await resolveStudentBatchInfo(student._id, null);
  const policy = await resolveDisciplinaryPolicy(resolvedBatchInfo.batchId ? resolvedBatchInfo.batchId.toString() : null);
  const effectivePenaltyPct =
    penaltyPercentOverride !== null && penaltyPercentOverride !== undefined
      ? Number(penaltyPercentOverride)
      : policy.coinPenaltyPercent;
  const penalty = calculateWarningCoinPenalty(student.coins, effectivePenaltyPct);
  const nextActiveWarnings = (student.activeWarningCount || 0) + 1;
  const nextTotalWarnings = (student.totalWarningCount || 0) + 1;
  const triggeredBlock = shouldBlockForWarnings(nextActiveWarnings, policy.maxWarningsBeforeBlock);

  student.coins = penalty.coinsAfter;
  student.activeWarningCount = nextActiveWarnings;
  student.totalWarningCount = nextTotalWarnings;
  student.rewardHistory.push({
    type: 'warning_penalty',
    amount: -penalty.coinsDeducted,
    reason: `Warning Card #${nextActiveWarnings} (${penalty.penaltyPercent}% penalty): ${String(reason).trim()}`,
    date: new Date()
  });
  if (student.rewardHistory.length > 100) {
    student.rewardHistory = student.rewardHistory.slice(-100);
  }

  if (triggeredBlock) {
    student.isBlocked = true;
    student.blockType = 'warning_limit';
    student.blockReason = `Reached ${policy.maxWarningsBeforeBlock} warning cards (${nextActiveWarnings} active warnings): ${String(reason).trim()}`;
    student.blockedAt = new Date();
    student.blockedBy = actorId;
    student.isSuspended = false;
    student.suspendedUntil = null;
    student.suspensionReason = '';
    student.suspendedAt = null;
    student.suspendedBy = null;
  }

  await student.save();

  if (penalty.coinsDeducted > 0) {
    try {
      const { depositCoinsToMentorAccount } = require('../utils/bankHelper');
      await depositCoinsToMentorAccount({
        studentUser: student,
        mentorId: resolvedBatchInfo.batchDoc?.mentorId || actorId || null,
        preferredMentorUser,
        batchId: resolvedBatchInfo.batchId || null,
        amount: penalty.coinsDeducted,
        studentCategory: 'warning_penalty',
        mentorCategory: 'warning_penalty',
        studentDescription: `Warning Card #${nextActiveWarnings} (${penalty.penaltyPercent}% penalty by ${actorName}): ${String(reason).trim()}`,
        mentorDescription: `Warning Card #${nextActiveWarnings} (${actorName}) penalty collected from ${student.name}${student.rollNumber ? ` (${student.rollNumber})` : ''}`,
        recordStudentDebit: true
      });
    } catch (depErr) {
      console.warn('[Disciplinary] Mentor deposit warning:', depErr.message);
    }
  }

  const normalizedRole = actorRole === 'admin' ? 'admin' : 'mentor';
  const warningCard = await WarningCard.create({
    studentId: student._id,
    studentName: student.name,
    studentRollNumber: student.rollNumber || '',
    batchId: resolvedBatchInfo.batchId,
    batchName: resolvedBatchInfo.batchName,
    issuedBy: actorId,
    issuedByName: actorName,
    issuedByRole: normalizedRole,
    cardNumber: nextActiveWarnings,
    category: String(category || 'General Conduct').trim(),
    reason: String(reason).trim(),
    coinsBefore: penalty.coinsBefore,
    coinsDeducted: penalty.coinsDeducted,
    coinsAfter: penalty.coinsAfter,
    penaltyPercent: penalty.penaltyPercent,
    triggeredBlock,
    status: 'active'
  });

  try {
    await StudentAccessLog.create({
      studentId: student._id,
      studentName: student.name,
      studentRollNumber: student.rollNumber || '',
      studentEmail: student.email || '',
      batchId: resolvedBatchInfo.batchId,
      batchName: resolvedBatchInfo.batchName,
      action: 'warning',
      reason: `Warning #${nextActiveWarnings} [${warningCard.category}] (${actorName}): ${warningCard.reason}`,
      coinsDeducted: penalty.coinsDeducted,
      performedBy: actorId,
      performedByName: actorName,
      performedByRole: normalizedRole
    });

    if (triggeredBlock) {
      await StudentAccessLog.create({
        studentId: student._id,
        studentName: student.name,
        studentRollNumber: student.rollNumber || '',
        studentEmail: student.email || '',
        batchId: resolvedBatchInfo.batchId,
        batchName: resolvedBatchInfo.batchName,
        action: 'block',
        reason: student.blockReason,
        performedBy: actorId,
        performedByName: actorName,
        performedByRole: normalizedRole
      });
    }
  } catch (logErr) {
    console.warn('StudentAccessLog write error on warning:', logErr.message);
  }

  invalidateUserCache(student._id);

  if (triggeredBlock) {
    try {
      const { autoCheckOutStudent } = require('./attendanceController');
      await autoCheckOutStudent(student._id, student.blockReason);
    } catch {}
  }

  try {
    const socketHandlers = require('../sockets/socketHandlers');
    if (triggeredBlock) {
      socketHandlers.emitToUser(student._id.toString(), 'account-access-restricted', {
        action: 'block',
        blockType: 'warning_limit',
        reason: student.blockReason,
        by: normalizedRole,
        byName: actorName,
        coinsAfter: penalty.coinsAfter,
        coinsDeducted: penalty.coinsDeducted,
        activeWarningCount: nextActiveWarnings,
        timestamp: new Date()
      });
      socketHandlers.emitToUser(student._id.toString(), 'force-checkout', {
        reason: student.blockReason
      });
    } else {
      socketHandlers.emitToUser(student._id.toString(), 'warning-card-issued', {
        warningId: warningCard._id,
        cardNumber: nextActiveWarnings,
        maxWarningsBeforeBlock: policy.maxWarningsBeforeBlock,
        category: warningCard.category,
        reason: warningCard.reason,
        coinsDeducted: penalty.coinsDeducted,
        coinsAfter: penalty.coinsAfter,
        issuedByName: warningCard.issuedByName,
        timestamp: new Date()
      });
    }
  } catch {}

  return {
    warningCard,
    penalty,
    policy,
    nextActiveWarnings,
    triggeredBlock
  };
};

// @desc    Issue a disciplinary Warning Card (deducts 50% coins, blocks if active warnings > threshold)
// @route   POST /api/disciplinary/warnings
// @access  Private (Mentor / Admin)
const issueWarningCard = async (req, res) => {
  try {
    const { studentId, batchId, category, reason } = req.body;

    if (!studentId || !reason || !String(reason).trim()) {
      return res.status(400).json({ message: 'Student ID and warning reason are required.' });
    }

    const student = await User.findById(studentId);
    if (!student || student.role !== 'student') {
      return res.status(404).json({ message: 'Student not found.' });
    }

    const batchInfo = await resolveStudentBatchInfo(student._id, batchId);
    if (req.user.role === 'mentor') {
      if (!batchInfo.batchDoc || !isBatchMentorOrAdmin(req.user, batchInfo.batchDoc)) {
        return res.status(403).json({ message: 'Not authorized to issue warning cards for students outside your assigned batches.' });
      }
    }

    const {
      warningCard,
      penalty,
      policy,
      nextActiveWarnings,
      triggeredBlock
    } = await applyWarningCardToStudent({
      student,
      batchInfo,
      actorId: req.user._id,
      actorName: req.user.name || 'Mentor',
      actorRole: req.user.role === 'admin' ? 'admin' : 'mentor',
      preferredMentorUser: req.user,
      category,
      reason
    });

    res.status(201).json({
      success: true,
      message: triggeredBlock
        ? `Warning #${nextActiveWarnings} issued to ${student.name}. ${penalty.coinsDeducted} coins removed and panel BLOCKED (reached ${policy.maxWarningsBeforeBlock} warnings).`
        : `Warning #${nextActiveWarnings} issued to ${student.name}. ${penalty.coinsDeducted} coins removed (${penalty.coinsAfter} remaining).`,
      warningCard,
      student: {
        _id: student._id,
        name: student.name,
        coins: student.coins,
        activeWarningCount: student.activeWarningCount,
        totalWarningCount: student.totalWarningCount,
        isBlocked: student.isBlocked,
        blockType: student.blockType,
        blockReason: student.blockReason
      }
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Mentor/Admin issues a Money-Only Fine WITHOUT issuing a Warning Card or blocking panel
// @route   POST /api/disciplinary/monetary-fine
// @access  Private (Mentor / Admin)
const issueMonetaryFine = async (req, res) => {
  try {
    const {
      studentId,
      batchId: requestedBatchId,
      category = 'Monetary Fine',
      reason,
      fineMode = 'fixed',
      fineValue
    } = req.body;

    if (!studentId || !reason || !String(reason).trim()) {
      return res.status(400).json({ message: 'Student ID and reason are required.' });
    }

    const numericVal = Number(fineValue);
    if (!Number.isFinite(numericVal) || numericVal <= 0) {
      return res.status(400).json({ message: 'Please enter a valid positive fine amount / percentage.' });
    }

    const student = await User.findById(studentId);
    if (!student || student.role !== 'student') {
      return res.status(404).json({ message: 'Student not found.' });
    }

    const batchInfo = await resolveStudentBatchInfo(student._id, requestedBatchId);
    if (req.user.role === 'mentor') {
      if (batchInfo.batchDoc && !isBatchMentorOrAdmin(batchInfo.batchDoc, req.user._id, req.user.role)) {
        return res.status(403).json({ message: 'Not authorized to penalize students outside your assigned batch.' });
      }
    }

    const coinsBefore = Math.max(0, Math.floor(Number(student.coins) || 0));
    const safeMode = fineMode === 'percent' ? 'percent' : 'fixed';
    let coinsDeducted = 0;
    if (safeMode === 'percent') {
      const pct = Math.min(100, Math.max(1, numericVal));
      coinsDeducted = Math.floor((coinsBefore * pct) / 100);
    } else {
      coinsDeducted = Math.min(coinsBefore, Math.floor(numericVal));
    }
    const coinsAfter = Math.max(0, coinsBefore - coinsDeducted);

    student.coins = coinsAfter;
    if (!Array.isArray(student.rewardHistory)) student.rewardHistory = [];
    student.rewardHistory.unshift({
      type: 'penalty',
      amount: -coinsDeducted,
      reason: `Monetary Fine (No Warning Card): ${String(reason).trim()}`,
      date: new Date()
    });
    if (student.rewardHistory.length > 50) student.rewardHistory = student.rewardHistory.slice(0, 50);
    await student.save();
    invalidateUserCache(student._id);

    const fineDoc = await DisciplinaryFine.create({
      studentId: student._id,
      studentName: student.name,
      studentRollNumber: student.rollNumber || '',
      batchId: batchInfo.batchId || null,
      batchName: batchInfo.batchName || '',
      issuedBy: req.user._id,
      issuedByName: req.user.name || (req.user.role === 'admin' ? 'Admin' : 'Mentor'),
      issuedByRole: req.user.role === 'admin' ? 'admin' : 'mentor',
      category: String(category || 'Monetary Fine').trim(),
      reason: String(reason).trim(),
      fineMode: safeMode,
      fineValue: numericVal,
      coinsBefore,
      coinsDeducted,
      coinsAfter
    });

    await GamificationEvent.create({
      userId: student._id,
      eventType: 'penalty',
      coinsChange: -coinsDeducted,
      reason: `Disciplinary Monetary Fine (No Warning Card): ${String(reason).trim()}`,
      metadata: {
        fineId: fineDoc._id,
        category: fineDoc.category,
        fineMode: safeMode,
        fineValue: numericVal,
        coinsBefore,
        coinsAfter
      }
    });

    if (coinsDeducted > 0) {
      try {
        const { depositCoinsToMentorAccount } = require('../utils/bankHelper');
        await depositCoinsToMentorAccount({
          studentUser: student,
          mentorId: batchInfo.batchDoc?.mentorId || req.user?._id || null,
          preferredMentorUser: req.user,
          batchId: batchInfo.batchId || null,
          amount: coinsDeducted,
          studentCategory: 'warning_penalty',
          mentorCategory: 'warning_penalty',
          studentDescription: `Monetary Fine (No Warning Card): ${String(reason).trim()}`,
          mentorDescription: `Monetary Fine (No Warning Card) collected from ${student.name}${student.rollNumber ? ` (${student.rollNumber})` : ''}: ${String(reason).trim()}`,
          referenceId: String(fineDoc._id),
          recordStudentDebit: true
        });
      } catch (depErr) {
        console.warn('[Disciplinary] Fine treasury deposit warning:', depErr.message);
      }
    }

    try {
      const socketHandlers = require('../sockets/socketHandlers');
      socketHandlers.emitToUser(student._id.toString(), 'coins-received', {
        amount: -coinsDeducted,
        newCoins: coinsAfter,
        reason: `Monetary Fine: ${String(reason).trim()} (-${coinsDeducted.toLocaleString()} Coins, no warning card issued)`,
        timestamp: new Date()
      });
    } catch {}

    res.status(201).json({
      success: true,
      message: `Monetary fine applied to ${student.name}: -${coinsDeducted.toLocaleString()} Coins (${coinsAfter.toLocaleString()} remaining, no warning card issued).`,
      fine: fineDoc,
      student: {
        _id: student._id,
        name: student.name,
        coins: student.coins
      }
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get Mentor/Admin disciplinary overview (appeals, warnings, blocked students)
// @route   GET /api/disciplinary/overview
// @access  Private (Mentor / Admin)
const getDisciplinaryOverview = async (req, res) => {
  try {
    const { batchId } = req.query;
    let allowedBatchIds = null;

    if (req.user.role === 'mentor') {
      const mentorBatches = await Batch.find({
        $or: [{ mentorId: req.user._id }, { mentors: req.user._id }]
      }).select('_id').lean();
      allowedBatchIds = mentorBatches.map(b => b._id.toString());

      if (batchId && batchId !== 'all') {
        if (!allowedBatchIds.includes(batchId.toString())) {
          return res.status(403).json({ message: 'Not authorized to view this batch.' });
        }
        allowedBatchIds = [batchId.toString()];
      }
    } else if (batchId && batchId !== 'all') {
      allowedBatchIds = [batchId.toString()];
    }

    const batchFilterQuery = allowedBatchIds ? { batchId: { $in: allowedBatchIds } } : {};

    // Also resolve enrolled student IDs for scoped blocked student roster
    const enrollQuery = { status: { $regex: /^approved$/i } };
    if (allowedBatchIds) enrollQuery.batchId = { $in: allowedBatchIds };
    const enrollments = await Enrollment.find(enrollQuery)
      .populate('batchId', 'batchName')
      .select('studentId batchId')
      .lean();
    const scopedStudentIds = [...new Set(enrollments.map(e => normalizeIdStr(e.studentId)).filter(Boolean))];
    const studentBatchMap = new Map();
    enrollments.forEach(e => {
      const sId = normalizeIdStr(e.studentId);
      if (sId && e.batchId && !studentBatchMap.has(sId)) {
        studentBatchMap.set(sId, e.batchId.batchName || '');
      }
    });

    const studentFilter = allowedBatchIds
      ? { _id: { $in: scopedStudentIds }, role: 'student' }
      : { role: 'student' };

    const [appeals, warnings, fines, blockedRaw] = await Promise.all([
      DisciplinaryAppeal.find(batchFilterQuery).sort({ status: 1, createdAt: -1 }).limit(250).lean(),
      WarningCard.find(batchFilterQuery).sort({ createdAt: -1 }).limit(300).lean(),
      DisciplinaryFine.find(batchFilterQuery).sort({ createdAt: -1 }).limit(250).lean(),
      User.find({ ...studentFilter, isBlocked: true })
        .select('name email rollNumber coins isBlocked blockType blockReason blockedForDateStr blockedAt activeWarningCount totalWarningCount tempAccessDateStr tempAccessWithoutCheckIn tempAccessReason')
        .sort({ blockedAt: -1 })
        .lean()
    ]);

    const blockedStudents = blockedRaw.map(s => ({
      ...s,
      batchName: studentBatchMap.get(s._id.toString()) || ''
    }));

    // Order appeals with pending first, then most recent
    const sortedAppeals = [...appeals].sort((a, b) => {
      if (a.status === 'pending' && b.status !== 'pending') return -1;
      if (b.status === 'pending' && a.status !== 'pending') return 1;
      return new Date(b.createdAt) - new Date(a.createdAt);
    });

    const totalFineCoins = fines.reduce((sum, f) => sum + (f.coinsDeducted || 0), 0);
    const totalWarningCoins = warnings.reduce((sum, w) => sum + (w.coinsDeducted || 0), 0);

    const stats = {
      pendingAppeals: sortedAppeals.filter(a => a.status === 'pending').length,
      blockedCount: blockedStudents.length,
      warningBlockCount: blockedStudents.filter(s => s.blockType === 'warning_limit').length,
      absenceBlockCount: blockedStudents.filter(s => s.blockType === 'unapproved_absence').length,
      activeWarningsCount: warnings.filter(w => w.status === 'active').length,
      totalWarningsIssued: warnings.length,
      totalFinesIssued: fines.length,
      totalFineCoins,
      totalCoinsPenalized: totalWarningCoins + totalFineCoins,
      availablePoolCoins: warnings
        .filter(w => !w.poolDistributed && (w.coinsDeducted || 0) > 0)
        .reduce((sum, w) => sum + (w.coinsDeducted || 0), 0),
      totalPoolDistributed: warnings
        .filter(w => w.poolDistributed && (w.coinsDeducted || 0) > 0)
        .reduce((sum, w) => sum + (w.coinsDeducted || 0), 0)
    };

    res.json({
      appeals: sortedAppeals,
      warnings,
      fines,
      blockedStudents,
      stats
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Mentor/Admin approves or rejects a blocked student's uploaded letter
// @route   PUT /api/disciplinary/appeals/:id/review
// @access  Private (Mentor / Admin)
const reviewDisciplinaryAppeal = async (req, res) => {
  try {
    const { status, mentorRemarks } = req.body;
    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ message: 'Status must be either approved or rejected.' });
    }

    const appeal = await DisciplinaryAppeal.findById(req.params.id);
    if (!appeal) {
      return res.status(404).json({ message: 'Disciplinary letter submission not found.' });
    }

    if (req.user.role === 'mentor' && appeal.batchId) {
      const batch = await Batch.findById(appeal.batchId).select('mentorId mentors').lean();
      if (batch && !isBatchMentorOrAdmin(req.user, batch)) {
        return res.status(403).json({ message: 'Not authorized to review appeals outside your assigned batches.' });
      }
    }

    const student = await User.findById(appeal.studentId);
    if (!student) {
      return res.status(404).json({ message: 'Student not found.' });
    }

    const callerName = req.user.name || (req.user.role === 'admin' ? 'Admin' : 'Mentor');
    appeal.status = status;
    appeal.reviewedBy = req.user._id;
    appeal.reviewedByName = callerName;
    appeal.reviewedByRole = req.user.role;
    appeal.reviewedAt = new Date();
    appeal.mentorRemarks = String(mentorRemarks || '').trim();
    await appeal.save();

    if (status === 'approved') {
      student.isBlocked = false;
      student.blockType = '';
      student.blockReason = '';
      student.blockedForDateStr = '';
      student.blockedAt = null;
      student.blockedBy = null;
      // Preserve active Warning Cards when resolving a pure manual panel hold or absence block
      if (appeal.blockType === 'warning_limit') {
        student.activeWarningCount = 0;
      }
      student.tempAccessDateStr = '';
      student.tempAccessWithoutCheckIn = false;
      student.tempAccessReason = '';
      student.tempAccessGrantedBy = null;
      student.tempAccessGrantedAt = null;
      await student.save();

      if (appeal.blockType === 'warning_limit') {
        await WarningCard.updateMany(
          { studentId: student._id, status: 'active' },
          { status: 'resolved', resolvedAt: new Date(), resolvedByLetterId: appeal._id }
        );
      }

      try {
        await StudentAccessLog.create({
          studentId: student._id,
          studentName: student.name,
          studentRollNumber: student.rollNumber || '',
          studentEmail: student.email || '',
          batchId: appeal.batchId || null,
          batchName: appeal.batchName || '',
          action: 'restore',
          reason: `Disciplinary letter approved by ${callerName}${appeal.mentorRemarks ? `: ${appeal.mentorRemarks}` : ''}`,
          attachmentUrl: appeal.letterUrl,
          performedBy: req.user._id,
          performedByName: callerName,
          performedByRole: req.user.role === 'admin' ? 'admin' : 'mentor'
        });
      } catch (logErr) {
        console.warn('StudentAccessLog restore write error:', logErr.message);
      }

      invalidateUserCache(student._id);

      try {
        require('../sockets/socketHandlers').emitToUser(student._id.toString(), 'account-access-restored', {
          studentId: student._id,
          message: `Your explanation letter was approved by ${callerName}. Your student panel is now open!`,
          by: callerName,
          timestamp: new Date()
        });
      } catch {}

      return res.json({
        success: true,
        message: `${student.name}'s letter has been approved and their panel access is now open.`,
        appeal
      });
    }

    // Rejected -> student remains blocked and must upload/submit a revised letter
    try {
      require('../sockets/socketHandlers').emitToUser(student._id.toString(), 'disciplinary-appeal-reviewed', {
        appealId: appeal._id,
        status: 'rejected',
        mentorRemarks: appeal.mentorRemarks,
        reviewedByName: callerName,
        timestamp: new Date()
      });
    } catch {}

    res.json({
      success: true,
      message: `${student.name}'s letter was rejected. Their panel remains blocked until a new letter is approved.`,
      appeal
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Core daily check & auto-block runner for previous-day unapproved absences.
 * Safe to call repeatedly (idempotent per student + dateStr).
 */
const runPreviousDayAbsenceBlockJob = async ({
  batchIds = null,
  triggeredBy = null,
  dateStr = null,
  studentIds = null,
  dryRun = false
} = {}) => {
  const targetDateStr = dateStr || getPreviousDayISTDateStr();
  const batchQuery = { status: 'Active' };
  if (Array.isArray(batchIds) && batchIds.length > 0) {
    batchQuery._id = { $in: batchIds };
  }

  const [batches, attendances, approvedLeaves, workloads] = await Promise.all([
    Batch.find(batchQuery).select('batchName status startDate endDate festivalDates').lean(),
    Attendance.find({ dateStr: targetDateStr }).select('studentId batchId dateStr status isActive isLeave manualOverride onsiteDurationSeconds wfhDurationSeconds').lean(),
    Leave.find({ status: 'approved' }).select('studentId leaveType date startDate endDate status').lean(),
    DailyWorkload.find({ dateStr: targetDateStr }).select('batchId clusterKey clusterId dateStr onsiteAllocated onsiteMinHours onsiteMaxHours wfhAllocated wfhMinHours wfhMaxHours').lean()
  ]);

  if (batches.length === 0) {
    return { targetDateStr, candidates: [], blockedCount: 0, newlyBlocked: [] };
  }

  const activeBatchIds = batches.map(b => b._id);
  const enrollments = await Enrollment.find({
    batchId: { $in: activeBatchIds },
    status: { $regex: /^approved$/i }
  })
    .populate('clusterId', 'name workloadType isDeleted')
    .select('studentId batchId status createdAt clusterId clusterNameSnapshot clusterPreferences')
    .lean();

  const normalizedEnrollments = enrollments.map(enr => {
    const cDoc = enr.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted ? enr.clusterId : null;
    return {
      ...enr,
      clusterId: cDoc ? cDoc._id : (enr.clusterId && typeof enr.clusterId !== 'object' ? enr.clusterId : null),
      clusterNameSnapshot: cDoc?.name || enr.clusterNameSnapshot || '',
      clusterWorkloadType: cDoc?.workloadType || ''
    };
  });

  const flagged = evaluatePreviousDayUnapprovedAbsences({
    dateStr: targetDateStr,
    batches,
    enrollments: normalizedEnrollments,
    attendances,
    approvedLeaves,
    workloads
  });

  if (flagged.length === 0) {
    return { targetDateStr, candidates: [], blockedCount: 0, newlyBlocked: [] };
  }

  const flaggedIds = flagged.map(f => f.studentId);
  const studentDocs = await User.find({ _id: { $in: flaggedIds }, role: 'student' });
  const studentDocMap = new Map(studentDocs.map(s => [s._id.toString(), s]));

  const attByStudentBatch = new Map();
  const attByStudent = new Map();
  for (const att of attendances) {
    if (!att?.studentId) continue;
    const sId = att.studentId.toString();
    const bId = normalizeIdStr(att.batchId);
    if (bId) {
      attByStudentBatch.set(`${sId}::${bId}`, att);
    }
    if (!attByStudent.has(sId)) {
      attByStudent.set(sId, att);
    }
  }
  const clusterByStudentBatch = new Map();
  for (const enr of enrollments) {
    if (!enr?.studentId) continue;
    const cDoc = enr.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted ? enr.clusterId : null;
    const cName = cDoc ? cDoc.name : (enr.clusterNameSnapshot || '');
    clusterByStudentBatch.set(`${enr.studentId.toString()}::${normalizeIdStr(enr.batchId)}`, cName);
  }

  const candidates = flagged
    .map(entry => {
      const student = studentDocMap.get(entry.studentId);
      if (!student) return null;
      const att = attByStudentBatch.get(`${entry.studentId}::${entry.batchId}`) || attByStudent.get(entry.studentId);
      const onsiteSeconds = att?.onsiteDurationSeconds || 0;
      const wfhSeconds = att?.wfhDurationSeconds || 0;
      const loggedSeconds = onsiteSeconds + wfhSeconds;
      return {
        studentId: student._id.toString(),
        studentName: student.name,
        rollNumber: student.rollNumber || '',
        email: student.email || '',
        batchId: entry.batchId,
        batchName: entry.batchName,
        clusterName: clusterByStudentBatch.get(`${entry.studentId}::${entry.batchId}`) || '',
        dateStr: targetDateStr,
        isBlocked: Boolean(student.isBlocked),
        blockType: student.blockType || '',
        blockedForDateStr: student.blockedForDateStr || '',
        attendanceStatus: att?.status || 'Absent (No Check-In)',
        onsiteSeconds,
        wfhSeconds,
        loggedSeconds
      };
    })
    .filter(Boolean)
    .sort((a, b) => (a.studentName || '').localeCompare(b.studentName || ''));

  if (dryRun) {
    return { targetDateStr, candidates, blockedCount: 0, newlyBlocked: [] };
  }

  // Filter strictly to mentor-selected studentIds when provided
  const selectedIdSet = Array.isArray(studentIds) ? new Set(studentIds.map(id => String(id))) : null;
  const entriesToBlock = selectedIdSet
    ? flagged.filter(entry => selectedIdSet.has(String(entry.studentId)))
    : flagged;

  // Respect policy toggles per batch (and global default)
  const policyCache = new Map();
  const loadBatchPolicy = async (bId) => {
    const key = bId || 'global';
    if (!policyCache.has(key)) {
      policyCache.set(key, await resolveDisciplinaryPolicy(bId));
    }
    return policyCache.get(key);
  };

  const newlyBlocked = [];
  const socketHandlers = (() => {
    try { return require('../sockets/socketHandlers'); } catch { return null; }
  })();
  const { autoCheckOutStudent } = (() => {
    try { return require('./attendanceController'); } catch { return {}; }
  })();

  for (const entry of entriesToBlock) {
    const policy = await loadBatchPolicy(entry.batchId);
    if (policy && policy.autoBlockOnUnapprovedAbsence === false) {
      continue;
    }

    const student = studentDocMap.get(entry.studentId);
    if (!student) continue;

    // Avoid duplicate block for the exact same absent date
    if (student.isBlocked && student.blockedForDateStr === targetDateStr) {
      continue;
    }

    const reasonText = `Absent on ${targetDateStr} without an approved leave application`;
    student.isBlocked = true;
    student.blockType = 'unapproved_absence';
    student.blockedForDateStr = targetDateStr;
    student.blockReason = reasonText;
    student.blockedAt = new Date();
    student.blockedBy = triggeredBy?._id || null;
    await student.save();

    invalidateUserCache(student._id);

    try {
      await StudentAccessLog.create({
        studentId: student._id,
        studentName: student.name,
        studentRollNumber: student.rollNumber || '',
        studentEmail: student.email || '',
        batchId: entry.batchId || null,
        batchName: entry.batchName || '',
        action: 'block',
        reason: reasonText,
        performedBy: triggeredBy?._id || student._id,
        performedByName: triggeredBy?.name || 'Disciplinary Audit',
        performedByRole: triggeredBy ? (triggeredBy.role === 'admin' ? 'admin' : 'mentor') : 'system'
      });
    } catch (logErr) {
      console.warn('StudentAccessLog absence block error:', logErr.message);
    }

    if (autoCheckOutStudent) {
      try { await autoCheckOutStudent(student._id, reasonText); } catch {}
    }

    if (socketHandlers) {
      try {
        socketHandlers.emitToUser(student._id.toString(), 'account-access-restricted', {
          action: 'block',
          blockType: 'unapproved_absence',
          absentDateStr: targetDateStr,
          reason: reasonText,
          by: triggeredBy?.role || 'system',
          byName: triggeredBy?.name || 'Disciplinary Audit',
          timestamp: new Date()
        });
      } catch {}
    }

    newlyBlocked.push({
      studentId: student._id.toString(),
      studentName: student.name,
      rollNumber: student.rollNumber || '',
      batchName: entry.batchName,
      dateStr: targetDateStr
    });
  }

  return {
    targetDateStr,
    candidates,
    blockedCount: newlyBlocked.length,
    newlyBlocked
  };
};

const resolveAuthorizedAuditBatchIds = async (reqUser, batchId) => {
  if (reqUser.role === 'mentor') {
    const mentorBatches = await Batch.find({
      $or: [{ mentorId: reqUser._id }, { mentors: reqUser._id }]
    }).select('_id').lean();
    const allowedIds = mentorBatches.map(b => b._id.toString());

    if (batchId && batchId !== 'all') {
      if (!allowedIds.includes(batchId.toString())) {
        return { forbidden: true, batchIds: null };
      }
      return { forbidden: false, batchIds: [batchId] };
    }
    return { forbidden: false, batchIds: allowedIds };
  }
  if (batchId && batchId !== 'all') {
    return { forbidden: false, batchIds: [batchId] };
  }
  return { forbidden: false, batchIds: null };
};

// @desc    Preview unapproved absence audit candidates WITHOUT auto-blocking anyone
// @route   POST /api/disciplinary/audit-absences/preview
// @access  Private (Mentor / Admin)
const previewAbsenceCheck = async (req, res) => {
  try {
    const { batchId, dateStr } = req.body || {};
    const scope = await resolveAuthorizedAuditBatchIds(req.user, batchId);
    if (scope.forbidden) {
      return res.status(403).json({ message: 'Not authorized to audit this batch.' });
    }

    const result = await runPreviousDayAbsenceBlockJob({
      batchIds: scope.batchIds,
      triggeredBy: req.user,
      dateStr: dateStr || null,
      dryRun: true
    });

    res.json({
      success: true,
      targetDateStr: result.targetDateStr,
      candidates: result.candidates || []
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Block mentor-selected unapproved absent students from Audit Absences list
// @route   POST /api/disciplinary/run-absence-check
// @access  Private (Mentor / Admin)
const triggerAbsenceCheck = async (req, res) => {
  try {
    const { batchId, dateStr, studentIds } = req.body || {};
    if (!Array.isArray(studentIds) || studentIds.length === 0) {
      return res.status(400).json({ message: 'Please select at least one student to block.' });
    }

    const scope = await resolveAuthorizedAuditBatchIds(req.user, batchId);
    if (scope.forbidden) {
      return res.status(403).json({ message: 'Not authorized to audit this batch.' });
    }

    const result = await runPreviousDayAbsenceBlockJob({
      batchIds: scope.batchIds,
      triggeredBy: req.user,
      dateStr: dateStr || null,
      studentIds,
      dryRun: false
    });

    res.json({
      success: true,
      message: result.blockedCount > 0
        ? `Blocked ${result.blockedCount} selected student panel(s) for unapproved absence on ${result.targetDateStr}.`
        : `No new students were blocked for ${result.targetDateStr}.`,
      ...result
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Manually block a student's panel (remains blocked until student submits a letter & mentor approves it)
// @route   POST /api/disciplinary/block-student
// @access  Private (Mentor / Admin)
const blockStudentPanel = async (req, res) => {
  try {
    const { studentId, reason } = req.body || {};
    if (!studentId) {
      return res.status(400).json({ message: 'Please select a student to block.' });
    }
    const cleanReason = String(reason || '').trim();
    if (!cleanReason) {
      return res.status(400).json({ message: 'Please enter a reason for blocking the student panel.' });
    }

    const student = await User.findById(studentId);
    if (!student || student.role !== 'student') {
      return res.status(404).json({ message: 'Student account not found.' });
    }
    if (student.isBlocked) {
      return res.status(400).json({ message: `${student.name}'s panel is already blocked.` });
    }

    const batchInfo = await resolveStudentBatchInfo(student._id, req.body?.batchId || null);
    if (req.user.role === 'mentor' && batchInfo.batchDoc && !isBatchMentorOrAdmin(req.user, batchInfo.batchDoc)) {
      return res.status(403).json({ message: 'Not authorized to block students outside your assigned batches.' });
    }

    const callerName = req.user.name || (req.user.role === 'admin' ? 'Administrator' : 'Mentor');
    const now = new Date();
    const BLOCK_PENALTY_PERCENT = 90;
    const penalty = calculateWarningCoinPenalty(student.coins, BLOCK_PENALTY_PERCENT);

    student.coins = penalty.coinsAfter;
    student.isBlocked = true;
    student.blockType = 'manual';
    student.blockReason = cleanReason;
    student.blockedForDateStr = '';
    student.blockedAt = now;
    student.blockedBy = req.user._id;
    student.tempAccessDateStr = '';
    student.tempAccessWithoutCheckIn = false;
    student.tempAccessReason = '';
    student.tempAccessGrantedBy = null;
    student.tempAccessGrantedAt = null;
    if (!Array.isArray(student.rewardHistory)) {
      student.rewardHistory = [];
    }
    student.rewardHistory.push({
      type: 'warning_penalty',
      amount: -penalty.coinsDeducted,
      reason: `Panel Block Penalty (${BLOCK_PENALTY_PERCENT}%): ${cleanReason}`,
      date: now
    });
    if (student.rewardHistory.length > 100) {
      student.rewardHistory = student.rewardHistory.slice(-100);
    }
    await student.save();

    // Deposit deducted 90% coins to Mentor's SR Bank Treasury
    if (penalty.coinsDeducted > 0) {
      try {
        const { depositCoinsToMentorAccount } = require('../utils/bankHelper');
        await depositCoinsToMentorAccount({
          studentUser: student,
          mentorId: batchInfo.batchDoc?.mentorId || req.user._id || null,
          batchId: batchInfo.batchId || null,
          amount: penalty.coinsDeducted,
          studentCategory: 'warning_penalty',
          mentorCategory: 'warning_penalty',
          studentDescription: `Panel Block Penalty (${BLOCK_PENALTY_PERCENT}% by ${callerName}): ${cleanReason}`,
          mentorDescription: `Panel Block Penalty (${BLOCK_PENALTY_PERCENT}%) collected from ${student.name}${student.rollNumber ? ` (${student.rollNumber})` : ''}`,
          recordStudentDebit: true
        });
      } catch (depErr) {
        console.warn('[Disciplinary] Manual block mentor deposit warning:', depErr.message);
      }
    }

    invalidateUserCache(student._id);
    try {
      const { invalidateStudentAnalyticsCache, invalidateLeaderboardCache } = require('./analyticsController');
      invalidateStudentAnalyticsCache(student._id);
      if (batchInfo.batchId) invalidateLeaderboardCache(batchInfo.batchId);
    } catch {}

    // Log audit entry
    try {
      await StudentAccessLog.create({
        studentId: student._id,
        studentName: student.name,
        studentRollNumber: student.rollNumber || '',
        studentEmail: student.email || '',
        batchId: batchInfo.batchId || null,
        batchName: batchInfo.batchName || '',
        action: 'block',
        reason: `${cleanReason} (Blocked manually by ${callerName}, -${BLOCK_PENALTY_PERCENT}%: -${penalty.coinsDeducted} Coins — submit explanation letter to reopen)`,
        coinsDeducted: penalty.coinsDeducted,
        performedBy: req.user._id,
        performedByName: callerName,
        performedByRole: req.user.role === 'admin' ? 'admin' : 'mentor'
      });
    } catch (logErr) {
      console.warn('StudentAccessLog block write error:', logErr.message);
    }

    // Immediately notify student so their panel locks and asks for an unlock letter
    try {
      const socketHandlers = require('../sockets/socketHandlers');
      socketHandlers.emitToUser(student._id.toString(), 'account-access-blocked', {
        studentId: student._id,
        blockType: 'manual',
        reason: cleanReason,
        penaltyPercent: BLOCK_PENALTY_PERCENT,
        coinsBefore: penalty.coinsBefore,
        coinsDeducted: penalty.coinsDeducted,
        coinsAfter: penalty.coinsAfter,
        by: callerName,
        message: `Your panel was blocked by ${callerName}: ${cleanReason}. ${BLOCK_PENALTY_PERCENT}% coins (-${penalty.coinsDeducted}) deducted. Please submit an explanation letter to request access again.`,
        timestamp: now
      });
      if (batchInfo.batchId) {
        socketHandlers.emitToBatch(batchInfo.batchId.toString(), 'disciplinary-updated', {
          studentId: student._id,
          action: 'block',
          blockType: 'manual',
          coinsDeducted: penalty.coinsDeducted
        });
      }
    } catch {}

    return res.json({
      success: true,
      message: `${student.name}'s panel is now blocked (-${BLOCK_PENALTY_PERCENT}%: -${penalty.coinsDeducted.toLocaleString()} Coins) until they submit an explanation letter and you approve it.`,
      penalty,
      student: {
        _id: student._id,
        name: student.name,
        rollNumber: student.rollNumber,
        isBlocked: true,
        blockType: 'manual',
        blockReason: cleanReason,
        blockedAt: now,
        coins: penalty.coinsAfter
      }
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

// @desc    Bulk unblock/reopen student panels (e.g., clear auto-applied unapproved-absence holds or selected students)
// @route   POST /api/disciplinary/unblock-students
// @access  Private (Mentor / Admin)
const unblockStudentsBulk = async (req, res) => {
  try {
    const { batchId, studentIds, blockType, reason } = req.body || {};
    const scope = await resolveAuthorizedAuditBatchIds(req.user, batchId);
    if (scope.forbidden) {
      return res.status(403).json({ message: 'Not authorized to unblock students in this batch.' });
    }

    const query = { role: 'student', isBlocked: true };
    if (Array.isArray(studentIds) && studentIds.length > 0) {
      query._id = { $in: studentIds };
    } else if (blockType) {
      query.blockType = blockType;
    }

    if (scope.batchIds) {
      const enrollments = await Enrollment.find({
        batchId: { $in: scope.batchIds },
        status: { $regex: /^approved$/i }
      }).select('studentId').lean();
      const allowedStudentIds = enrollments.map(e => e.studentId);
      query._id = query._id?.$in
        ? { $in: query._id.$in.filter(id => allowedStudentIds.some(a => a.toString() === id.toString())) }
        : { $in: allowedStudentIds };
    }

    const studentsToUnblock = await User.find(query);
    if (studentsToUnblock.length === 0) {
      return res.json({ success: true, unblockedCount: 0, message: 'No matching blocked students found.' });
    }

    const callerName = req.user.name || (req.user.role === 'admin' ? 'Administrator' : 'Mentor');
    const effReason = String(reason || `Bulk panel unblock by ${callerName}`).trim();
    const sIds = studentsToUnblock.map(s => s._id);

    const enrolls = await Enrollment.find({ studentId: { $in: sIds }, status: { $regex: /^approved$/i } })
      .populate('batchId', 'batchName')
      .select('studentId batchId')
      .lean();
    const batchMetaByStudent = new Map();
    for (const e of enrolls) {
      const sid = normalizeIdStr(e.studentId);
      if (sid && !batchMetaByStudent.has(sid)) {
        batchMetaByStudent.set(sid, {
          batchId: e.batchId?._id || e.batchId || null,
          batchName: e.batchId?.batchName || ''
        });
      }
    }

    const logs = [];
    for (const student of studentsToUnblock) {
      const clearWarnings = student.blockType !== 'unapproved_absence';
      student.isBlocked = false;
      student.blockType = '';
      student.blockReason = '';
      student.blockedForDateStr = '';
      student.blockedAt = null;
      student.blockedBy = null;
      student.tempAccessDateStr = '';
      student.tempAccessWithoutCheckIn = false;
      student.tempAccessReason = '';
      student.tempAccessGrantedBy = null;
      student.tempAccessGrantedAt = null;
      if (clearWarnings) {
        student.activeWarningCount = 0;
      }
      await student.save();
      invalidateUserCache(student._id);

      const bMeta = batchMetaByStudent.get(student._id.toString()) || {};
      logs.push({
        studentId: student._id,
        studentName: student.name,
        studentRollNumber: student.rollNumber || '',
        studentEmail: student.email || '',
        batchId: bMeta.batchId || null,
        batchName: bMeta.batchName || '',
        action: 'restore',
        reason: effReason,
        performedBy: req.user._id,
        performedByName: callerName,
        performedByRole: req.user.role === 'admin' ? 'admin' : 'mentor'
      });
    }

    if (logs.length > 0) {
      try { await StudentAccessLog.insertMany(logs); } catch {}
    }

    try {
      const { emitToUser } = require('../sockets/socketHandlers');
      studentsToUnblock.forEach(s => {
        emitToUser(s._id.toString(), 'account-access-restored', {
          studentId: s._id,
          message: 'Your panel access has been reopened by your mentor/admin.',
          by: callerName,
          timestamp: new Date()
        });
      });
    } catch {}

    res.json({
      success: true,
      unblockedCount: studentsToUnblock.length,
      message: `Reopened ${studentsToUnblock.length} blocked student panel(s).`
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const resolveAuthorizedPoolBatch = async (user, requestedBatchId = null) => {
  const query = user.role === 'mentor'
    ? { $or: [{ mentorId: user._id }, { mentors: user._id }] }
    : {};
  const availableBatches = await Batch.find(query)
    .select('_id batchName mentorId mentors status')
    .sort({ createdAt: -1 })
    .lean();

  if (!availableBatches.length) {
    return { errorStatus: 404, errorMessage: 'No assigned batch found for warning pool distribution.' };
  }

  let targetBatch = availableBatches[0];
  if (requestedBatchId && requestedBatchId !== 'all') {
    const match = availableBatches.find(b => b._id.toString() === String(requestedBatchId));
    if (!match) {
      return { errorStatus: 403, errorMessage: 'Not authorized to manage warning pool for this batch.' };
    }
    targetBatch = match;
  }

  return {
    batchDoc: targetBatch,
    availableBatches: availableBatches.map(b => ({ _id: b._id, batchName: b.batchName, status: b.status }))
  };
};

// @desc    Preview undistributed Warning Card coins pool & Top 3 Leaderboard recipients (50/30/20)
// @route   GET /api/disciplinary/warning-pool/preview
// @access  Private (Mentor / Admin)
const previewWarningPoolDistribution = async (req, res) => {
  try {
    const resolved = await resolveAuthorizedPoolBatch(req.user, req.query.batchId);
    if (resolved.errorStatus) {
      return res.status(resolved.errorStatus).json({ message: resolved.errorMessage });
    }

    const { batchDoc, availableBatches } = resolved;
    const batchId = batchDoc._id;

    if (req.query.refresh === '1') {
      invalidateLeaderboardCache(batchId.toString());
    }

    const [undistributedCards, leaderboard, history] = await Promise.all([
      WarningCard.find({
        batchId,
        coinsDeducted: { $gt: 0 },
        poolDistributed: { $ne: true }
      }).select('_id coinsDeducted studentName createdAt').lean(),
      getLeaderboardData(batchId),
      WarningPoolDistribution.find({ batchId }).sort({ createdAt: -1 }).limit(20).lean()
    ]);

    const availablePoolCoins = undistributedCards.reduce((sum, w) => sum + (Number(w.coinsDeducted) || 0), 0);
    const top3Raw = (leaderboard || []).slice(0, 3);
    const top3Ids = top3Raw.map(s => s.studentId).filter(Boolean);
    const top3Users = top3Ids.length > 0
      ? await User.find({ _id: { $in: top3Ids } }).select('rollNumber coins').lean()
      : [];
    const userMap = new Map(top3Users.map(u => [u._id.toString(), u]));

    const enrichedTop3 = top3Raw.map((entry) => ({
      ...entry,
      rollNumber: userMap.get(entry.studentId)?.rollNumber || '',
      currentCoins: userMap.get(entry.studentId)?.coins ?? entry.coins ?? 0
    }));

    const previewSplit = calculateTop3PoolDistribution(availablePoolCoins, enrichedTop3);
    // When pool is 0, still surface the top 3 leaderboard entries so mentor sees who ranks Top 3
    const recipients = previewSplit.allocations.length > 0
      ? previewSplit.allocations
      : enrichedTop3.map((entry, idx) => ({
          rank: idx + 1,
          sharePercent: [50, 30, 20][idx],
          studentId: entry.studentId,
          studentName: entry.name,
          studentRollNumber: entry.rollNumber,
          clusterName: entry.clusterName || '',
          overallScore: Number(entry.overallScore) || 0,
          coinsAwarded: 0
        }));

    res.json({
      batch: { _id: batchDoc._id, batchName: batchDoc.batchName },
      availableBatches,
      availablePoolCoins,
      undistributedCardsCount: undistributedCards.length,
      recipients,
      history
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Distribute accumulated Warning Card coins pool to Batch Leaderboard Top 3 (50%, 30%, 20%)
// @route   POST /api/disciplinary/warning-pool/distribute
// @access  Private (Mentor / Admin)
const distributeWarningPool = async (req, res) => {
  try {
    const { batchId: requestedBatchId, note = '' } = req.body || {};
    const resolved = await resolveAuthorizedPoolBatch(req.user, requestedBatchId);
    if (resolved.errorStatus) {
      return res.status(resolved.errorStatus).json({ message: resolved.errorMessage });
    }

    const { batchDoc } = resolved;
    const batchId = batchDoc._id;

    // Force fresh leaderboard computation so Top 3 ranks are authoritative
    invalidateLeaderboardCache(batchId.toString());
    const [candidateCards, leaderboard] = await Promise.all([
      WarningCard.find({
        batchId,
        coinsDeducted: { $gt: 0 },
        poolDistributed: { $ne: true }
      }).select('_id coinsDeducted').lean(),
      getLeaderboardData(batchId)
    ]);

    if (!candidateCards.length) {
      return res.status(400).json({ message: 'No undistributed warning card coins available in this batch.' });
    }

    const top3Raw = (leaderboard || []).slice(0, 3);
    if (top3Raw.length === 0) {
      return res.status(400).json({ message: 'No ranked students found on the batch leaderboard.' });
    }

    // Atomically claim candidate cards to prevent concurrent double distribution
    const distributionId = new mongoose.Types.ObjectId();
    const now = new Date();
    const candidateIds = candidateCards.map(c => c._id);
    const claimResult = await WarningCard.updateMany(
      { _id: { $in: candidateIds }, poolDistributed: { $ne: true } },
      {
        $set: {
          poolDistributed: true,
          distributedAt: now,
          distributionBatchId: batchId,
          distributionId
        }
      }
    );

    if (!claimResult.modifiedCount) {
      return res.status(409).json({ message: 'Warning coin pool was already distributed.' });
    }

    const claimedCards = await WarningCard.find({ distributionId }).select('_id coinsDeducted').lean();
    const claimedPoolCoins = claimedCards.reduce((sum, c) => sum + (Number(c.coinsDeducted) || 0), 0);

    const top3Ids = top3Raw.map(s => s.studentId).filter(Boolean);
    const studentDocs = await User.find({ _id: { $in: top3Ids } });
    const studentDocMap = new Map(studentDocs.map(u => [u._id.toString(), u]));

    const enrichedTop3 = top3Raw.map((entry) => ({
      ...entry,
      rollNumber: studentDocMap.get(entry.studentId)?.rollNumber || ''
    }));

    const splitResult = calculateTop3PoolDistribution(claimedPoolCoins, enrichedTop3);
    const callerName = req.user.name || 'Mentor';
    const callerRole = req.user.role === 'admin' ? 'admin' : 'mentor';
    const recipientsSaved = [];

    for (const alloc of splitResult.allocations) {
      const studentUser = studentDocMap.get(alloc.studentId);
      if (!studentUser || alloc.coinsAwarded <= 0) continue;

      const reason = `Leaderboard Rank #${alloc.rank} (${alloc.sharePercent}% of ${batchDoc.batchName} Warning Card Pool)`;
      const actualAwarded = awardCoinsWithCap(studentUser, alloc.coinsAwarded, reason, true);
      checkAndAwardBadges(studentUser);
      await studentUser.save();
      invalidateUserCache(studentUser._id.toString());

      await GamificationEvent.create({
        userId: studentUser._id,
        eventType: 'coins_earned',
        coinsChange: actualAwarded,
        reason,
        metadata: {
          distributionId,
          batchId,
          batchName: batchDoc.batchName,
          rank: alloc.rank,
          sharePercent: alloc.sharePercent,
          totalPoolCoins: claimedPoolCoins,
          distributedBy: callerName
        }
      });

      try {
        const { recordBankTransaction } = require('../utils/bankHelper');
        await recordBankTransaction({
          userId: studentUser._id,
          accountType: 'student',
          direction: 'credit',
          category: 'pool_distribution',
          amount: actualAwarded,
          balanceAfter: studentUser.coins || 0,
          counterpartyUserId: req.user._id,
          counterpartyName: `${callerName} (Disciplinary Reward Pool)`,
          batchId,
          referenceId: String(distributionId),
          description: reason
        });
      } catch {}

      recipientsSaved.push({
        ...alloc,
        coinsAwarded: actualAwarded,
        coinsAfter: studentUser.coins || 0
      });

      try {
        const { emitToUser } = require('../sockets/socketHandlers');
        emitToUser(studentUser._id.toString(), 'coins-received', {
          sender: { name: callerName },
          amount: actualAwarded,
          newCoins: studentUser.coins,
          reason: `Leaderboard Rank #${alloc.rank} (${alloc.sharePercent}% share) from Warning Pool!`,
          timestamp: now
        });
      } catch {}
    }

    const totalDistributedCoins = recipientsSaved.reduce((sum, r) => sum + (r.coinsAwarded || 0), 0);
    const distribution = await WarningPoolDistribution.create({
      _id: distributionId,
      batchId,
      batchName: batchDoc.batchName || '',
      totalPoolCoins: claimedPoolCoins,
      totalDistributedCoins,
      warningCardCount: claimedCards.length,
      warningCardIds: claimedCards.map(c => c._id),
      recipients: recipientsSaved,
      distributedBy: req.user._id,
      distributedByName: callerName,
      distributedByRole: callerRole,
      note: String(note || '').trim()
    });

    if (totalDistributedCoins > 0) {
      try {
        const { recordBankTransaction } = require('../utils/bankHelper');
        const treasuryOwnerId = batchDoc.mentorId || req.user._id;
        const ownerDoc = await User.findById(treasuryOwnerId).select('_id role coins').lean();
        if (ownerDoc) {
          const nextCoins = Math.max(0, (Number(ownerDoc.coins) || 0) - totalDistributedCoins);
          await User.findByIdAndUpdate(ownerDoc._id, {
            $set: { coins: nextCoins },
            $push: {
              rewardHistory: {
                $each: [{
                  type: 'pool_distribution',
                  amount: -totalDistributedCoins,
                  reason: `Distributed ${totalDistributedCoins.toLocaleString()} warning pool coins to Top 3 (${batchDoc.batchName})`,
                  date: now
                }],
                $position: 0,
                $slice: 100
              }
            }
          });
          await recordBankTransaction({
            userId: ownerDoc._id,
            accountType: ownerDoc.role === 'admin' ? 'admin' : 'mentor',
            direction: 'debit',
            category: 'pool_distribution',
            amount: totalDistributedCoins,
            balanceAfter: nextCoins,
            batchId,
            referenceId: String(distributionId),
            counterpartyName: recipientsSaved.map(r => `${r.studentName} (#${r.rank})`).join(', '),
            description: `Sent Disciplinary Pool Reward (${totalDistributedCoins.toLocaleString()} Coins) to Top 3: ${recipientsSaved.map(r => `${r.studentName} +${r.coinsAwarded}`).join(', ')}`
          });
        }
      } catch (bankErr) {
        console.warn('[Disciplinary] Pool distribution bank debit warning:', bankErr.message);
      }
    }

    res.status(201).json({
      success: true,
      distribution,
      message: `Distributed ${totalDistributedCoins.toLocaleString()} coins from ${claimedCards.length} warning card(s) to Top 3 leaderboard ranks (50% / 30% / 20%).`
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

module.exports = {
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
  runPreviousDayAbsenceBlockJob,
  previewWarningPoolDistribution,
  distributeWarningPool,
  applyWarningCardToStudent
};
