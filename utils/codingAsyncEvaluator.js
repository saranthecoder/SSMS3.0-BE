const crypto = require('crypto');
const mongoose = require('mongoose');
const Submission = require('../models/Submission');
const Grade = require('../models/Grade');
const Task = require('../models/Task');
const User = require('../models/User');
const GamificationEvent = require('../models/GamificationEvent');
const StudentTaskAllocation = require('../models/StudentTaskAllocation');
const socketHandlers = require('../sockets/socketHandlers');
const { awardCoinsWithCap, awardXPWithCap, checkAndAwardBadges } = require('./gamification');
const { computeCodingAutoGrade } = require('./codingAutoGrade');
const { analyzeStudentCodeComplexity } = require('./saruCodeAnalyzer');
const { computeTaskRewardTargets } = require('./saruAutoReviewer');
const { formatClusterBTaskTitle } = require('./saruWorkloadEngine');
const {
  runAgainstTestCases,
  normalizeLanguage,
  isCompilerInfraError,
  createExecutionQueue
} = require('./codeExecutionService');

const MAX_ASYNC_RETRIES = Number(process.env.MAX_ASYNC_CODING_RETRIES) || 6;
const STALE_COMPILE_LOCK_MS = 2 * 60 * 1000;

const asyncCodingEvalQueue = createExecutionQueue({
  concurrency: Number(process.env.ASYNC_CODING_EVAL_CONCURRENCY) || 1,
  maxQueued: Number(process.env.ASYNC_CODING_EVAL_MAX_QUEUED) || 50
});

const normalizeSaruComplexityPayload = (saruComplexity = {}) => ({
  timeComplexity: String(saruComplexity.timeComplexity || ''),
  spaceComplexity: String(saruComplexity.spaceComplexity || ''),
  timeExplanation: String(saruComplexity.timeExplanation || ''),
  spaceExplanation: String(saruComplexity.spaceExplanation || ''),
  meetsExpectedTC: Boolean(saruComplexity.meetsExpectedTC),
  meetsExpectedSC: Boolean(saruComplexity.meetsExpectedSC),
  recommendation: String(saruComplexity.recommendation || '')
});

const normalizeAntiCheatPayload = (antiCheat = {}) => ({
  keystrokeCount: Math.max(0, Number(antiCheat?.keystrokeCount) || 0),
  pasteBlockedCount: Math.max(0, Number(antiCheat?.pasteBlockedCount) || 0),
  runCount: Math.max(0, Number(antiCheat?.runCount) || 0)
});

const buildQueuedCodingResult = ({
  normLang,
  primaryFile,
  cleanFiles,
  totalCases,
  saruComplexity,
  antiCheat,
  now = new Date()
}) => ({
  language: normLang,
  entryFile: primaryFile.filename,
  files: cleanFiles,
  passedTestCases: 0,
  totalTestCases: totalCases,
  testCaseDetails: [],
  runtimeMs: 0,
  memoryKb: 0,
  saruComplexity: normalizeSaruComplexityPayload(saruComplexity),
  antiCheat: normalizeAntiCheatPayload(antiCheat),
  evaluationStatus: 'queued',
  queuedAt: now,
  evaluationStartedAt: null,
  evaluatedAt: null,
  retryCount: 0,
  evaluationError: '',
  claimToken: ''
});

/**
 * Shared finalization path for evaluated coding submissions (both verified synchronous runs
 * and asynchronous background worker evaluations). Guarantees no duplicate Coin/XP/Grade writes.
 */
const finalizeCodingSubmissionGrade = async ({
  existingSub = null,
  task,
  studentId,
  studentUser = null,
  cleanFiles,
  normLang,
  entryFile = '',
  effectiveTaskTitle = '',
  execRes,
  saruComplexity,
  antiCheat = {},
  submitTime = new Date(),
  isLate = false,
  delayHours = 0,
  latePenalty = 0,
  invalidateCachesFn = null
}) => {
  const resolvedStudentUser = studentUser || (studentId ? await User.findById(studentId) : null);
  const taskMarks = Number(task.maxMarks) > 0 ? Number(task.maxMarks) : 10;
  const primaryFile = cleanFiles.find((f) => f.filename === entryFile) || cleanFiles[0];
  let resolvedComplexity = saruComplexity;
  if (!resolvedComplexity || !resolvedComplexity.timeComplexity || !resolvedComplexity.spaceComplexity) {
    try {
      const analyzed = analyzeStudentCodeComplexity({
        files: cleanFiles,
        language: normLang,
        expectedTimeComplexity: task.codingSpec?.expectedTimeComplexity || 'O(N)',
        expectedSpaceComplexity: task.codingSpec?.expectedSpaceComplexity || 'O(1)',
        optimalApproach: task.codingSpec?.optimalApproach || ''
      });
      if (analyzed && typeof analyzed === 'object') resolvedComplexity = analyzed;
    } catch {}
  }
  const autoGrade = computeCodingAutoGrade({
    passedCount: execRes.passedCount,
    totalCount: execRes.totalCount,
    maxMarks: taskMarks,
    latePenalty,
    language: normLang,
    saruComplexity: resolvedComplexity
  });

  const resolvedTitle = effectiveTaskTitle || task.title || 'Coding Challenge';

  let codingFestivalDates = [];
  if (task?.batchId) {
    const BatchModel = require('../models/Batch');
    const bDoc = await BatchModel.findById(task.batchId).select('festivalDates').lean();
    codingFestivalDates = Array.isArray(bDoc?.festivalDates) ? bDoc.festivalDates : [];
  }
  const {
    targetCoins,
    targetXP,
    isSundaySpecial,
    isFestivalSpecial,
    festivalName,
    specialTheme,
    coinMultiplier
  } = computeTaskRewardTargets({
    task,
    rawMarks: autoGrade.rawMarks,
    finalMarks: autoGrade.finalMarks,
    rewardDate: submitTime,
    festivalDates: codingFestivalDates
  });
  const priorCoins = existingSub?.coinsAwarded || 0;
  const priorXP = existingSub?.xpAwarded || 0;
  const deltaCoins = Math.max(0, targetCoins - priorCoins);
  const deltaXP = Math.max(0, targetXP - priorXP);

  let actualCoinsGiven = 0;
  let actualXpGiven = 0;
  const specialNote = isFestivalSpecial
    ? ` • Festival ${coinMultiplier}x (${festivalName || 'Festival'})`
    : isSundaySpecial
      ? ' • Sunday 2x Double Coins'
      : '';
  const rewardReason = `SaRu AI Coding Auto-Grade (${autoGrade.passedCount}/${autoGrade.totalCount} cases${specialNote}): "${resolvedTitle}"`;
  if (resolvedStudentUser && (deltaCoins > 0 || deltaXP > 0)) {
    if (deltaCoins > 0) actualCoinsGiven = awardCoinsWithCap(resolvedStudentUser, deltaCoins, rewardReason, true);
    if (deltaXP > 0) actualXpGiven = (awardXPWithCap(resolvedStudentUser, deltaXP, rewardReason, true))?.actual || 0;
    checkAndAwardBadges(resolvedStudentUser);
  }

  const now = new Date();
  const codingResultPayload = {
    language: normLang,
    entryFile: primaryFile.filename,
    files: cleanFiles,
    passedTestCases: execRes.passedCount,
    totalTestCases: execRes.totalCount,
    testCaseDetails: (execRes.results || []).map((r) => ({
      index: r.index,
      isSample: r.isSample,
      passed: r.passed,
      runtimeMs: r.runtimeMs || 0,
      status: r.status || 'Accepted',
      actualOutput: r.actualOutput || '',
      error: r.stderr || ''
    })),
    runtimeMs: execRes.totalRuntimeMs || 0,
    memoryKb: execRes.peakMemoryKb || 0,
    saruComplexity: normalizeSaruComplexityPayload(resolvedComplexity),
    antiCheat: normalizeAntiCheatPayload(antiCheat),
    evaluationStatus: 'completed',
    queuedAt: existingSub?.codingResult?.queuedAt || null,
    evaluationStartedAt: existingSub?.codingResult?.evaluationStartedAt || null,
    evaluatedAt: now,
    retryCount: Number(existingSub?.codingResult?.retryCount) || 0,
    evaluationError: '',
    claimToken: ''
  };

  const targetSubmissionId = existingSub?._id || new mongoose.Types.ObjectId();
  const saveSubmissionPromise = existingSub
    ? (() => {
        existingSub.submissionType = 'coding';
        existingSub.textContent = primaryFile.content;
        existingSub.codingResult = codingResultPayload;
        existingSub.status = 'graded';
        existingSub.submittedAt = submitTime;
        existingSub.isLate = isLate;
        existingSub.delayHours = delayHours;
        existingSub.latePenalty = latePenalty;
        existingSub.coinsAwarded = priorCoins + actualCoinsGiven;
        existingSub.xpAwarded = priorXP + actualXpGiven;
        return existingSub.save();
      })()
    : Submission.create({
        _id: targetSubmissionId,
        taskId: task._id,
        studentId,
        submissionType: 'coding',
        textContent: primaryFile.content,
        codingResult: codingResultPayload,
        status: 'graded',
        submittedAt: submitTime,
        isLate,
        delayHours,
        latePenalty,
        coinsAwarded: actualCoinsGiven,
        xpAwarded: actualXpGiven
      });

  const parallelWrites = [
    saveSubmissionPromise,
    Grade.findOneAndUpdate(
      { submissionId: targetSubmissionId },
      {
        submissionId: targetSubmissionId,
        marksObtained: autoGrade.finalMarks,
        rawMarks: autoGrade.rawMarks,
        latePenalty,
        delayHours,
        feedback: autoGrade.feedback,
        reviewedBy: task.createdBy || studentId,
        evaluationSource: 'saru_ai',
        evaluatedByName: 'SaRu AI',
        reviewedAt: now
      },
      { upsert: true, returnDocument: 'after' }
    )
  ];

  if (resolvedStudentUser && (deltaCoins > 0 || deltaXP > 0)) {
    parallelWrites.push(resolvedStudentUser.save());
    parallelWrites.push(
      GamificationEvent.create({
        userId: resolvedStudentUser._id,
        eventType: 'coins_earned',
        coinsChange: actualCoinsGiven,
        xpChange: actualXpGiven,
        reason: rewardReason,
        metadata: { taskId: task._id, finalMarks: autoGrade.finalMarks, maxMarks: taskMarks }
      })
    );
  }

  const [savedSubmission, gradeDoc] = await Promise.all(parallelWrites);

  try {
    if (typeof invalidateCachesFn === 'function') {
      invalidateCachesFn(studentId);
    } else {
      const { invalidateStudentAnalyticsCache, invalidateLeaderboardCache } = require('../controllers/analyticsController');
      invalidateStudentAnalyticsCache(studentId);
      invalidateLeaderboardCache();
    }
  } catch {}

  try {
    socketHandlers.emitToUser(String(studentId), 'task-graded', {
      submissionId: savedSubmission._id,
      taskId: task._id,
      title: resolvedTitle,
      taskTitle: resolvedTitle,
      marksObtained: autoGrade.finalMarks,
      maxMarks: taskMarks,
      passedCount: execRes.passedCount,
      totalCount: execRes.totalCount,
      coinsAwarded: actualCoinsGiven,
      xpAwarded: actualXpGiven,
      newCoins: resolvedStudentUser?.coins,
      isSundaySpecial,
      isFestivalSpecial,
      festivalName,
      specialTheme,
      coinMultiplier,
      gradedBy: 'SaRu AI'
    });
  } catch {}

  return {
    savedSubmission,
    gradeDoc,
    autoGrade,
    coinsAwarded: actualCoinsGiven,
    xpAwarded: actualXpGiven,
    isSundaySpecial,
    isFestivalSpecial,
    festivalName,
    specialTheme,
    coinMultiplier
  };
};

/**
 * Atomically claims one queued/stale coding submission, executes test cases in SaRu IDE,
 * posts SaRu AI grade + Coins/XP, and emits a real-time notification.
 */
const processQueuedCodingSubmission = async (submissionId, { deps = {} } = {}) => {
  const SubModel = deps.Submission || Submission;
  const TaskModel = deps.Task || Task;
  const UserModel = deps.User || User;
  const AllocModel = deps.StudentTaskAllocation || StudentTaskAllocation;
  const runnerFn = deps.runAgainstTestCases || runAgainstTestCases;
  const finalizeFn = deps.finalizeCodingSubmissionGrade || finalizeCodingSubmissionGrade;

  const claimToken = crypto.randomBytes(8).toString('hex');
  const staleBefore = new Date(Date.now() - STALE_COMPILE_LOCK_MS);
  const now = new Date();

  const claimed = await SubModel.findOneAndUpdate(
    {
      _id: submissionId,
      submissionType: 'coding',
      status: 'submitted',
      $or: [
        { 'codingResult.evaluationStatus': 'queued' },
        { 'codingResult.evaluationStatus': 'failed', 'codingResult.retryCount': { $lt: MAX_ASYNC_RETRIES } },
        { 'codingResult.evaluationStatus': 'compiling', 'codingResult.evaluationStartedAt': { $lt: staleBefore } }
      ]
    },
    {
      $set: {
        'codingResult.evaluationStatus': 'compiling',
        'codingResult.evaluationStartedAt': now,
        'codingResult.claimToken': claimToken
      }
    },
    { returnDocument: 'after' }
  );

  if (!claimed) {
    return { processed: false, reason: 'already_claimed_or_graded' };
  }

  try {
    const [task, studentUser, allocRecord] = await Promise.all([
      TaskModel.findById(claimed.taskId).lean(),
      UserModel.findById(claimed.studentId),
      AllocModel.findOne({ taskId: claimed.taskId, studentId: claimed.studentId, status: 'active' }).lean()
    ]);

    if (!task) {
      await SubModel.updateOne(
        { _id: claimed._id, 'codingResult.claimToken': claimToken },
        { $set: { 'codingResult.evaluationStatus': 'failed', 'codingResult.evaluationError': 'Task not found', 'codingResult.claimToken': '' } }
      );
      return { processed: false, reason: 'task_missing' };
    }

    const codingSpec = task.codingSpec || {};
    const cr = claimed.codingResult || {};
    const cleanFiles = Array.isArray(cr.files) && cr.files.length > 0
      ? cr.files.map((f) => ({ filename: f.filename, content: f.content || '' }))
      : [{ filename: cr.entryFile || 'Main.java', content: claimed.textContent || '' }];
    const normLang = normalizeLanguage(cr.language || 'java');
    const allCases = Array.isArray(codingSpec.testCases) && codingSpec.testCases.length > 0
      ? codingSpec.testCases
      : [{ input: '', expectedOutput: '', isSample: true }];
    const effectiveTimeoutMs = codingSpec.timeLimitMs || 5000;

    const [rawExecRes, saruComplexity] = await Promise.all([
      runnerFn({
        files: cleanFiles,
        language: normLang,
        entryFile: cr.entryFile || cleanFiles[0].filename,
        testCases: allCases,
        timeLimitMs: effectiveTimeoutMs
      }),
      Promise.resolve(
        analyzeStudentCodeComplexity({
          files: cleanFiles,
          language: normLang,
          expectedTimeComplexity: codingSpec.expectedTimeComplexity || 'O(N)',
          expectedSpaceComplexity: codingSpec.expectedSpaceComplexity || 'O(1)',
          optimalApproach: codingSpec.optimalApproach || ''
        })
      )
    ]);

    // Convert genuine student compilation failures into a clean 0/N graded result so submission finishes
    const execRes = rawExecRes.compiled
      ? rawExecRes
      : {
          compiled: true,
          passedCount: 0,
          totalCount: allCases.length,
          totalRuntimeMs: Number(rawExecRes.totalRuntimeMs) || 0,
          peakMemoryKb: 0,
          results: allCases.map((tc, idx) => ({
            index: idx + 1,
            isSample: tc?.isSample !== false,
            passed: false,
            runtimeMs: 0,
            status: 'Compilation Error',
            input: String(tc?.input ?? ''),
            expectedOutput: String(tc?.expectedOutput ?? ''),
            actualOutput: '',
            stderr: idx === 0 ? String(rawExecRes.compileError || 'Compilation failed') : ''
          }))
        };

    const effectiveTaskTitle = allocRecord
      ? (allocRecord.taskTitleSnapshot || formatClusterBTaskTitle(task.title, allocRecord.approvedWorkloadPercent))
      : task.title;

    await finalizeFn({
      existingSub: claimed,
      task,
      studentId: claimed.studentId,
      studentUser,
      cleanFiles,
      normLang,
      entryFile: cr.entryFile || cleanFiles[0].filename,
      effectiveTaskTitle,
      execRes,
      saruComplexity,
      antiCheat: cr.antiCheat || {},
      submitTime: claimed.submittedAt || claimed.createdAt || now,
      isLate: Boolean(claimed.isLate),
      delayHours: Number(claimed.delayHours) || 0,
      latePenalty: Number(claimed.latePenalty) || 0
    });

    return { processed: true, passedCount: execRes.passedCount, totalCount: execRes.totalCount };
  } catch (err) {
    const infraErr = Boolean(err?.overloaded || isCompilerInfraError(err?.message));
    const currentRetries = Number(claimed?.codingResult?.retryCount) || 0;
    const shouldRequeue = infraErr && currentRetries < MAX_ASYNC_RETRIES;

    await SubModel.updateOne(
      { _id: claimed._id, 'codingResult.claimToken': claimToken },
      {
        $set: {
          'codingResult.evaluationStatus': shouldRequeue ? 'queued' : 'failed',
          'codingResult.evaluationError': String(err?.message || 'Evaluation error').slice(0, 300),
          'codingResult.claimToken': ''
        },
        $inc: { 'codingResult.retryCount': 1 }
      }
    );
    return { processed: false, requeued: shouldRequeue, error: err?.message };
  }
};

const enqueueCodingEvaluation = (submissionId) => {
  if (!submissionId) return Promise.resolve({ processed: false });
  return asyncCodingEvalQueue
    .enqueue(() => processQueuedCodingSubmission(submissionId))
    .catch((err) => {
      console.warn('Async SaRu IDE queue warning:', err?.message);
      return { processed: false, error: err?.message };
    });
};

const sweepQueuedCodingSubmissions = async ({ limit = 12 } = {}) => {
  const staleBefore = new Date(Date.now() - STALE_COMPILE_LOCK_MS);
  const candidates = await Submission.find({
    submissionType: 'coding',
    status: 'submitted',
    $or: [
      { 'codingResult.evaluationStatus': 'queued' },
      { 'codingResult.evaluationStatus': 'failed', 'codingResult.retryCount': { $lt: MAX_ASYNC_RETRIES } },
      { 'codingResult.evaluationStatus': 'compiling', 'codingResult.evaluationStartedAt': { $lt: staleBefore } }
    ]
  })
    .select('_id')
    .sort({ 'codingResult.queuedAt': 1, createdAt: 1 })
    .limit(limit)
    .lean();

  let gradedCount = 0;
  for (const row of candidates) {
    const res = await processQueuedCodingSubmission(row._id);
    if (res?.processed) gradedCount += 1;
  }
  return { scanned: candidates.length, gradedCount };
};

module.exports = {
  buildQueuedCodingResult,
  finalizeCodingSubmissionGrade,
  processQueuedCodingSubmission,
  enqueueCodingEvaluation,
  sweepQueuedCodingSubmissions
};
