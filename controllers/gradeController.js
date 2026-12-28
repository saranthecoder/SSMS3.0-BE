const Grade = require('../models/Grade');
const Submission = require('../models/Submission');
const socketHandlers = require('../sockets/socketHandlers');
const { invalidateStudentAnalyticsCache, invalidateLeaderboardCache } = require('./analyticsController');
const {
  evaluateTaskSubmissionWithSaruAI,
  computeTaskRewardTargets,
  sortGradesLatestFirst,
  filterGradesWithExistingTasks
} = require('../utils/saruAutoReviewer');

// @desc    Add grade to a submission
// @route   POST /api/grades
// @access  Private/Admin
const addGrade = async (req, res) => {
  try {
    const { submissionId, marksObtained, feedback } = req.body;

    const [submission, gradeExists] = await Promise.all([
      Submission.findById(submissionId).populate('taskId'),
      Grade.findOne({ submissionId }).select('_id').lean()
    ]);

    if (!submission) {
      return res.status(404).json({ message: 'Submission not found' });
    }
    if (gradeExists) {
      return res.status(400).json({ message: 'Submission already graded. Use update instead.' });
    }

    const rawMarks = Number(marksObtained);
    let latePenalty = submission.latePenalty || 0;
    let delayHours = submission.delayHours || 0;

    // Check if submission was late and calculate delay if not already stored
    if (!latePenalty && submission.taskId?.dueDate && submission.submittedAt) {
      const dueMs = new Date(submission.taskId.dueDate).getTime();
      const submitMs = new Date(submission.submittedAt).getTime();
      if (submitMs > dueMs) {
        delayHours = Math.ceil((submitMs - dueMs) / (1000 * 60 * 60));
        latePenalty = delayHours * 1;
      }
    }

    // SaRu AI grading penalty: deduct 1 mark per hour delay
    const finalMarks = latePenalty > 0 ? Math.max(0, rawMarks - latePenalty) : rawMarks;

    let finalFeedback = feedback || '';
    if (latePenalty > 0 && !finalFeedback.includes('Late Penalty')) {
      finalFeedback += `\n[SaRu AI Grading Late Penalty: -${latePenalty} mark(s) for ${delayHours} hr(s) delay. Original: ${rawMarks}, Final: ${finalMarks}]`;
    }

    const User = require('../models/User');
    const [grade, studentUser] = await Promise.all([
      Grade.create({
        submissionId,
        marksObtained: finalMarks,
        rawMarks,
        latePenalty,
        delayHours,
        feedback: finalFeedback,
        reviewedBy: req.user._id,
        evaluationSource: 'manual',
        evaluatedByName: req.user?.name || 'Mentor'
      }),
      submission.studentId ? User.findById(submission.studentId) : Promise.resolve(null)
    ]);

    submission.status = 'graded';
    const savePromises = [];

    // Gamification rewards for student (respecting 10x marks coins rule, Sunday 2x bonus, and avoiding duplicate awards)
    let gradedCoinsAwarded = 0;
    let gradedIsSundaySpecial = false;
    let gradedIsFestivalSpecial = false;
    let gradedFestivalName = null;
    let gradedSpecialTheme = null;
    let gradedCoinMultiplier = 1;
    let gradedNewCoins;
    if (studentUser) {
      let taskFestivalDates = [];
      if (submission.taskId?.batchId) {
        const BatchModel = require('../models/Batch');
        const bDoc = await BatchModel.findById(submission.taskId.batchId).select('festivalDates').lean();
        taskFestivalDates = Array.isArray(bDoc?.festivalDates) ? bDoc.festivalDates : [];
      }
      const {
        percentage,
        targetCoins,
        targetXP,
        isSundaySpecial,
        isFestivalSpecial,
        festivalName,
        specialTheme,
        coinMultiplier
      } = computeTaskRewardTargets({
        task: submission.taskId || {},
        rawMarks: Number(marksObtained),
        finalMarks,
        rewardDate: submission.submittedAt || submission.createdAt || new Date(),
        festivalDates: taskFestivalDates
      });
      gradedIsSundaySpecial = isSundaySpecial;
      gradedIsFestivalSpecial = isFestivalSpecial;
      gradedFestivalName = festivalName;
      gradedSpecialTheme = specialTheme;
      gradedCoinMultiplier = coinMultiplier;
      const alreadyAwarded = submission.coinsAwarded || 0;
      const alreadyAwardedXP = submission.xpAwarded || 0;
      const coinsReward = Math.max(0, targetCoins - alreadyAwarded);
      const pointsReward = Math.max(0, targetXP - alreadyAwardedXP);
      
      const { awardCoinsWithCap, awardXPWithCap, checkAndAwardBadges } = require('../utils/gamification');
      const coinReason = isFestivalSpecial
        ? `Grade: ${percentage.toFixed(0)}% (Festival ${coinMultiplier}x • ${festivalName || 'Festival'})`
        : isSundaySpecial
          ? `Grade: ${percentage.toFixed(0)}% (Sunday 2x Double Coins)`
          : `Grade: ${percentage.toFixed(0)}%`;
      const actualCoins = coinsReward > 0
        ? awardCoinsWithCap(studentUser, coinsReward, coinReason, true)
        : 0;
      const actualXP = pointsReward > 0
        ? awardXPWithCap(studentUser, pointsReward, `Grade: ${percentage.toFixed(0)}%`, true)
        : { actual: 0 };
      checkAndAwardBadges(studentUser);
      gradedCoinsAwarded = actualCoins;
      gradedNewCoins = studentUser.coins;
      
      if (actualCoins > 0) {
        submission.coinsAwarded = alreadyAwarded + actualCoins;
      }
      if ((actualXP.actual || 0) > 0) {
        submission.xpAwarded = alreadyAwardedXP + (actualXP.actual || 0);
      }

      savePromises.push(studentUser.save());

      if (actualCoins > 0 || (actualXP.actual || 0) > 0) {
        const GamificationEvent = require('../models/GamificationEvent');
        savePromises.push(GamificationEvent.create({
          userId: studentUser._id,
          eventType: 'coins_earned',
          coinsChange: actualCoins,
          xpChange: actualXP.actual || 0,
          reason: `Grade: ${percentage.toFixed(0)}% for "${submission.taskId?.title || 'Task'}"${isFestivalSpecial ? ` (Festival ${coinMultiplier}x Coins)` : isSundaySpecial ? ' (Sunday 2x Coins)' : ''}`
        }));
      }
    }

    savePromises.push(submission.save());
    await Promise.all(savePromises);

    // Invalidate student analytics & leaderboard caches immediately
    if (submission.studentId) {
      invalidateStudentAnalyticsCache(submission.studentId);
      invalidateLeaderboardCache(submission.taskId?.batchId);
      // Real-time socket notification to the student
      try {
        socketHandlers.emitToUser(submission.studentId.toString(), 'task-graded', {
          gradeId: grade._id,
          submissionId: submission._id,
          title: submission.taskId?.title || 'Task',
          marksObtained: grade.marksObtained,
          maxMarks: submission.taskId?.maxMarks || 100,
          coinsAwarded: gradedCoinsAwarded,
          ...(gradedNewCoins !== undefined ? { newCoins: gradedNewCoins } : {}),
          isSundaySpecial: gradedIsSundaySpecial,
          isFestivalSpecial: gradedIsFestivalSpecial,
          festivalName: gradedFestivalName,
          specialTheme: gradedSpecialTheme,
          coinMultiplier: gradedCoinMultiplier,
          reviewedAt: grade.reviewedAt || new Date()
        });
      } catch (sockErr) {
        console.warn('Real-time task-graded socket warning:', sockErr.message);
      }
    }

    res.status(201).json(grade);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    Update a grade
// @route   PUT /api/grades/:id
// @access  Private/Admin
const updateGrade = async (req, res) => {
  try {
    const grade = await Grade.findById(req.params.id);

    if (grade) {
      if (req.body.marksObtained !== undefined) {
        const rawMarks = Number(req.body.marksObtained);
        const latePenalty = grade.latePenalty || 0;
        grade.rawMarks = rawMarks;
        grade.marksObtained = latePenalty > 0 ? Math.max(0, rawMarks - latePenalty) : rawMarks;
      }
      grade.feedback = req.body.feedback !== undefined ? req.body.feedback : grade.feedback;
      grade.reviewedBy = req.user._id;
      grade.evaluationSource = 'manual';
      grade.evaluatedByName = req.user?.name || 'Mentor';
      grade.reviewedAt = Date.now();

      const updatedGrade = await grade.save();

      // Ensure the associated submission status is also updated to 'graded'
      const Submission = require('../models/Submission');
      const sub = await Submission.findByIdAndUpdate(grade.submissionId, { status: 'graded' }).populate('taskId');
      if (sub?.studentId) {
        invalidateStudentAnalyticsCache(sub.studentId);
        invalidateLeaderboardCache(sub.taskId?.batchId);
        try {
          socketHandlers.emitToUser(sub.studentId.toString(), 'task-graded', {
            gradeId: updatedGrade._id,
            submissionId: sub._id,
            title: sub.taskId?.title || 'Task',
            marksObtained: updatedGrade.marksObtained,
            reviewedAt: updatedGrade.reviewedAt
          });
        } catch (sockErr) {
          console.warn('Real-time task-graded socket warning:', sockErr.message);
        }
      }

      res.json(updatedGrade);
    } else {
      res.status(404).json({ message: 'Grade not found' });
    }
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    Get student's grades
// @route   GET /api/grades/student/:studentId
// @access  Private
const getStudentGrades = async (req, res) => {
  try {
    const studentId = req.params.studentId;

    // Students can only access their own grades
    if (req.user.role === 'student' && req.user._id.toString() !== studentId) {
      return res.status(403).json({ message: 'Not authorized to view these grades' });
    }

    // Find all submissions for the student (auto-evaluate any pending ones immediately)
    const pendingStudentSubs = await Submission.find({ studentId, status: 'submitted' }).select('_id').lean();
    if (pendingStudentSubs.length > 0) {
      await evaluatePendingSubmissionsWithSaruAI({ submissionIds: pendingStudentSubs.map(s => s._id) });
    }
    const submissions = await Submission.find({ studentId }).select('_id').lean();
    const submissionIds = submissions.map(sub => sub._id);

    // Find all grades corresponding to these submissions, ordered newest submission/grade first
    const grades = await Grade.find({ submissionId: { $in: submissionIds } })
      .populate({
        path: 'submissionId',
        select: 'taskId submittedAt updatedAt createdAt',
        populate: {
          path: 'taskId',
          select: 'title maxMarks'
        }
      })
      .populate('reviewedBy', 'name')
      .sort({ reviewedAt: -1, updatedAt: -1, createdAt: -1, _id: -1 })
      .lean();

    res.json(sortGradesLatestFirst(filterGradesWithExistingTasks(grades)));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get grade by submission ID
// @route   GET /api/grades/submission/:submissionId
// @access  Private
const getGradeBySubmission = async (req, res) => {
  try {
    const grade = await Grade.findOne({ submissionId: req.params.submissionId });
    if (grade) {
      res.json(grade);
    } else {
      res.status(404).json({ message: 'Grade not found' });
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

let activePendingSweepPromise = null;

/**
 * Evaluate pending ('submitted') submissions using SaRu AI auto-review, upsert Grades, award delta Coins/XP, and emit notifications.
 */
const runPendingSaruAutoEvaluation = async ({
  submissionIds = null,
  submissionId = null,
  reviewerUserId = null,
  batchLimit = 60
} = {}) => {
  // Include BOTH non-coding submissions AND coding submissions that already have evaluated test case results (e.g., from SaRu IDE)
  const query = { status: 'submitted' };
  if (Array.isArray(submissionIds) && submissionIds.length > 0) {
    query._id = { $in: submissionIds.slice(0, 60) };
  } else if (submissionId) {
    query._id = submissionId;
  }

  let cursor = Submission.find(query)
    .populate('taskId', '-codingSpec.testCases -testCases')
    .sort({ createdAt: 1 })
    .lean();
  if (!query._id && batchLimit > 0) {
    cursor = cursor.limit(batchLimit);
  }
  const allPendingSubmissions = await cursor;

  // Separate coding submissions with existing test counts (can grade instantly!) vs un-evaluated coding submissions
  const codingWithResults = [];
  const pendingSubmissions = [];
  for (const sub of allPendingSubmissions) {
    if (sub.submissionType === 'coding') {
      const cr = sub.codingResult || {};
      const totalTc = Number(cr.totalTestCases ?? cr.totalCount ?? 0);
      const passedTc = Number(cr.passedTestCases ?? cr.passedCount ?? 0);
      if (totalTc > 0 || cr.evaluationStatus === 'completed') {
        codingWithResults.push({ sub, passedTc, totalTc });
      }
      // If a coding submission has 0 test counts yet, leave it for the compiler worker
      continue;
    }
    pendingSubmissions.push(sub);
  }

  let codingEvaluatedCount = 0;
  if (codingWithResults.length > 0) {
    const { finalizeCodingSubmissionGrade } = require('../utils/codingAsyncEvaluator');
    for (const { sub, passedTc, totalTc } of codingWithResults) {
      const task = sub.taskId;
      if (!task) continue;
      const cr = sub.codingResult || {};
      const cleanFiles = Array.isArray(cr.files) && cr.files.length > 0
        ? cr.files
        : [{ filename: cr.entryFile || 'Main.java', content: String(sub.content || ''), language: cr.language || 'java' }];
      const submissionDate = new Date(sub.submittedAt || sub.createdAt);
      const dueDate = new Date(task.dueDate);
      if (!isNaN(dueDate.getTime()) && dueDate.getHours() === 0 && dueDate.getMinutes() === 0 && dueDate.getSeconds() === 0) {
        dueDate.setHours(23, 59, 59, 999);
      }
      const effectivePenalty = sub.latePenalty > 0
        ? sub.latePenalty
        : (!isNaN(dueDate.getTime()) && submissionDate > dueDate ? Math.ceil((submissionDate - dueDate) / (1000 * 60 * 60)) : 0);

      try {
        const studentUserDoc = await User.findById(sub.studentId);
        await finalizeCodingSubmissionGrade({
          existingSub: await Submission.findById(sub._id),
          task,
          studentId: sub.studentId,
          studentUser: studentUserDoc,
          cleanFiles,
          normLang: String(cr.language || 'java').toLowerCase(),
          entryFile: cr.entryFile || cleanFiles[0]?.filename || 'Main.java',
          execRes: {
            compiled: cr.compiled !== false,
            compileError: cr.compileError || '',
            passedCount: Math.max(0, passedTc),
            totalCount: Math.max(0, totalTc),
            totalRuntimeMs: Number(cr.totalRuntimeMs ?? cr.runtimeMs ?? 0),
            results: Array.isArray(cr.testCaseDetails) ? cr.testCaseDetails : []
          },
          saruComplexity: cr.saruComplexity || {},
          antiCheat: cr.antiCheat || {},
          submitTime: submissionDate,
          isLate: Boolean(sub.isLate || effectivePenalty > 0),
          delayHours: Number(sub.delayHours || effectivePenalty || 0),
          latePenalty: effectivePenalty
        });
        codingEvaluatedCount += 1;
      } catch (codingErr) {
        console.warn(`[SaRu AI Grading] coding finalize failed for ${sub._id}:`, codingErr.message);
      }
    }
  }

  if (pendingSubmissions.length === 0) {
    return {
      message: codingEvaluatedCount > 0
        ? `Successfully graded ${codingEvaluatedCount} coding submission(s) with SaRu AI Grading`
        : 'No pending submissions to evaluate',
      count: codingEvaluatedCount,
      sectorSize: allPendingSubmissions.length
    };
  }

  // Batch-check existing grades to avoid N+1 queries
  const subIds = pendingSubmissions.map(s => s._id);
  const existingGrades = await Grade.find({ submissionId: { $in: subIds } }).select('submissionId').lean();
  const gradedIdSet = new Set(existingGrades.map(g => g.submissionId.toString()));

  // Batch-load all involved student users once
  const User = require('../models/User');
  const GamificationEvent = require('../models/GamificationEvent');
  const { awardCoinsWithCap, awardXPWithCap, checkAndAwardBadges } = require('../utils/gamification');

  const studentIds = [...new Set(pendingSubmissions.map(s => s.studentId?.toString()).filter(Boolean))];
  const studentDocs = await User.find({ _id: { $in: studentIds } });
  const studentMap = new Map(studentDocs.map(u => [u._id.toString(), u]));
  const touchedStudents = new Set();

  const gradesToCreate = [];
  const submissionOps = [];
  const gamificationEvents = [];
  const notificationsToEmit = [];
  let evaluatedCount = 0;

  // 2. Compute grades & rewards for this sector
  for (const submission of pendingSubmissions) {
    const task = submission.taskId;
    if (!task) continue;
    if (gradedIdSet.has(submission._id.toString())) {
      // Ensure submission status catches up if grade already exists
      submissionOps.push({
        updateOne: {
          filter: { _id: submission._id, status: 'submitted' },
          update: { $set: { status: 'graded' } }
        }
      });
      continue;
    }

    const submissionDate = new Date(submission.submittedAt || submission.createdAt);
    const dueDate = new Date(task.dueDate);
    if (!isNaN(dueDate.getTime()) && dueDate.getHours() === 0 && dueDate.getMinutes() === 0 && dueDate.getSeconds() === 0) {
      dueDate.setHours(23, 59, 59, 999);
    }

    const effectivePenalty = submission.latePenalty > 0
      ? submission.latePenalty
      : (!isNaN(dueDate.getTime()) && submissionDate > dueDate ? Math.ceil((submissionDate - dueDate) / (1000 * 60 * 60)) : 0);

    const saruEval = evaluateTaskSubmissionWithSaruAI({
      task,
      submission,
      latePenalty: effectivePenalty,
      delayHours: submission.delayHours || effectivePenalty
    });
    const rawMarks = saruEval.rawMarks;
    const marksObtained = saruEval.finalMarks;
    const feedback = saruEval.feedback;

    gradesToCreate.push({
      submissionId: submission._id,
      marksObtained,
      rawMarks,
      latePenalty: effectivePenalty,
      delayHours: saruEval.delayHours,
      feedback,
      reviewedBy: reviewerUserId || task.createdBy || submission.studentId,
      evaluationSource: 'saru_ai',
      evaluatedByName: 'SaRu AI',
      reviewedAt: new Date()
    });

    let newCoinsAwarded = submission.coinsAwarded || 0;
    let newXpAwarded = submission.xpAwarded || 0;
    let deltaCoins = 0;
    let deltaXp = 0;
    let batchSundaySpecial = false;
    let batchCoinMultiplier = 1;
    let batchNewCoins;

    // 3. Award Gamification Rewards in memory (saved once per student)
    try {
      const studentUser = submission.studentId ? studentMap.get(submission.studentId.toString()) : null;
      if (studentUser) {
        const { percentage, targetCoins, targetXP, isSundaySpecial, coinMultiplier } = computeTaskRewardTargets({
          task,
          rawMarks,
          finalMarks: marksObtained,
          rewardDate: submission.submittedAt || submission.createdAt || new Date()
        });
        batchSundaySpecial = isSundaySpecial;
        batchCoinMultiplier = coinMultiplier;
        const alreadyAwarded = submission.coinsAwarded || 0;
        const alreadyAwardedXP = submission.xpAwarded || 0;
        const coinsReward = Math.max(0, targetCoins - alreadyAwarded);
        const pointsReward = Math.max(0, targetXP - alreadyAwardedXP);

        const actualCoins = coinsReward > 0
          ? awardCoinsWithCap(
              studentUser,
              coinsReward,
              `SaRu AI Grading: ${percentage.toFixed(0)}%${isSundaySpecial ? ' (Sunday 2x Double Coins)' : ''}`,
              true
            )
          : 0;
        const actualXP = pointsReward > 0
          ? awardXPWithCap(studentUser, pointsReward, `SaRu AI Grading: ${percentage.toFixed(0)}%`, true)
          : { actual: 0 };
        checkAndAwardBadges(studentUser);
        touchedStudents.add(studentUser._id.toString());
        batchNewCoins = studentUser.coins;

        if (actualCoins > 0) {
          deltaCoins = actualCoins;
          newCoinsAwarded = alreadyAwarded + actualCoins;
        }
        if ((actualXP.actual || 0) > 0) {
          deltaXp = actualXP.actual || 0;
          newXpAwarded = alreadyAwardedXP + deltaXp;
        }

        if (deltaCoins > 0 || deltaXp > 0) {
          gamificationEvents.push({
            userId: studentUser._id,
            eventType: 'coins_earned',
            coinsChange: deltaCoins,
            xpChange: deltaXp,
            reason: `SaRu AI Grading: ${percentage.toFixed(0)}% for "${task.title || 'Task'}"${isSundaySpecial ? ' (Sunday 2x Coins)' : ''}`
          });
        }
      }
    } catch (rewErr) {
      console.error('Error awarding SaRu AI grading coins:', rewErr);
    }

    if (submission.studentId) {
      notificationsToEmit.push({
        studentId: submission.studentId.toString(),
        submissionId: submission._id.toString(),
        taskId: task._id?.toString?.() || task.toString(),
        batchId: task.batchId,
        title: task.title || 'Task',
        marksObtained,
        maxMarks: task.maxMarks || 100,
        coinsAwarded: deltaCoins,
        xpAwarded: deltaXp,
        ...(batchNewCoins !== undefined ? { newCoins: batchNewCoins } : {}),
        isSundaySpecial: batchSundaySpecial,
        coinMultiplier: batchCoinMultiplier
      });
    }

    submissionOps.push({
      updateOne: {
        filter: { _id: submission._id },
        update: { $set: { status: 'graded', coinsAwarded: newCoinsAwarded, xpAwarded: newXpAwarded } }
      }
    });

    evaluatedCount++;
  }

  // 4. Persist sector in bulk (tolerate concurrent duplicate inserts gracefully)
  let insertedGrades = [];
  if (gradesToCreate.length > 0) {
    try {
      insertedGrades = await Grade.insertMany(gradesToCreate, { ordered: false });
    } catch (insertErr) {
      if (insertErr?.insertedDocs) {
        insertedGrades = insertErr.insertedDocs;
      } else if (insertErr?.code !== 11000) {
        throw insertErr;
      }
    }
  }
  if (submissionOps.length > 0) {
    await Submission.bulkWrite(submissionOps);
  }
  if (touchedStudents.size > 0) {
    await Promise.all(
      [...touchedStudents].map(id => studentMap.get(id)?.save().catch(err => console.error('Error saving student rewards:', err)))
    );
  }
  if (gamificationEvents.length > 0) {
    await GamificationEvent.insertMany(gamificationEvents, { ordered: false }).catch(() => {});
  }

  // 5. Invalidate analytics/leaderboards & send real-time student notifications (parity with manual grading)
  if (notificationsToEmit.length > 0) {
    const gradeIdBySubId = new Map(
      (insertedGrades || []).map(g => [g.submissionId?.toString(), g._id])
    );
    const uniqueBatches = new Set();
    notificationsToEmit.forEach((n) => {
      invalidateStudentAnalyticsCache(n.studentId);
      if (n.batchId) uniqueBatches.add(n.batchId.toString());
      try {
        socketHandlers.emitToUser(n.studentId, 'task-graded', {
          gradeId: gradeIdBySubId.get(n.submissionId) || null,
          submissionId: n.submissionId,
          taskId: n.taskId,
          title: n.title,
          marksObtained: n.marksObtained,
          maxMarks: n.maxMarks,
          coinsAwarded: n.coinsAwarded,
          xpAwarded: n.xpAwarded,
          ...(n.newCoins !== undefined ? { newCoins: n.newCoins } : {}),
          isSundaySpecial: Boolean(n.isSundaySpecial),
          coinMultiplier: n.coinMultiplier || 1,
          gradedBy: 'SaRu AI',
          reviewedAt: new Date()
        });
      } catch (sockErr) {
        console.warn('Real-time SaRu AI grading notification warning:', sockErr.message);
      }
    });
    uniqueBatches.forEach(bId => invalidateLeaderboardCache(bId));
  }

  const totalGraded = evaluatedCount + codingEvaluatedCount;
  return {
    message: `Successfully graded ${totalGraded} submissions with SaRu AI Grading`,
    count: totalGraded,
    sectorSize: allPendingSubmissions.length
  };
};

const evaluatePendingSubmissionsWithSaruAI = (options = {}) => {
  const hasSpecificTarget = Boolean(options?.submissionId || (Array.isArray(options?.submissionIds) && options.submissionIds.length > 0));
  if (hasSpecificTarget) {
    return runPendingSaruAutoEvaluation(options);
  }
  if (activePendingSweepPromise) {
    return activePendingSweepPromise;
  }
  activePendingSweepPromise = runPendingSaruAutoEvaluation(options).finally(() => {
    activePendingSweepPromise = null;
  });
  return activePendingSweepPromise;
};

// @desc    SaRu AI Grading: evaluate pending submissions (supports single submissionId or sector batch submissionIds)
// @route   POST /api/grades/auto-evaluate
// @access  Private/Admin
const autoEvaluateSubmissions = async (req, res) => {
  try {
    const result = await evaluatePendingSubmissionsWithSaruAI({
      submissionIds: req.body?.submissionIds,
      submissionId: req.body?.submissionId,
      reviewerUserId: req.user?._id
    });
    res.status(200).json(result);
  } catch (error) {
    console.error('Error in autoEvaluateSubmissions (SaRu AI Grading):', error);
    res.status(500).json({ message: error.message });
  }
};

module.exports = {
  addGrade,
  updateGrade,
  getStudentGrades,
  getGradeBySubmission,
  autoEvaluateSubmissions,
  evaluatePendingSubmissionsWithSaruAI
};
