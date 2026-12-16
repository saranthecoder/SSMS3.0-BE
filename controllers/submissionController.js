const mongoose = require('mongoose');
const Submission = require('../models/Submission');
const Grade = require('../models/Grade');
const Task = require('../models/Task');
const User = require('../models/User');
const GamificationEvent = require('../models/GamificationEvent');
const { coalesceCached } = require('../utils/responseCache');
const { awardCoinsWithCap, awardXPWithCap, checkAndAwardBadges } = require('../utils/gamification');
const socketHandlers = require('../sockets/socketHandlers');
const { invalidateStudentAnalyticsCache, invalidateLeaderboardCache } = require('./analyticsController');
const { evaluatePendingSubmissionsWithSaruAI } = require('./gradeController');
const { validateTaskSubmissionPayload } = require('../utils/submissionValidation');
const { formatClusterBTaskTitle } = require('../utils/saruWorkloadEngine');
const { evaluateTaskSubmissionWithSaruAI, computeTaskRewardTargets } = require('../utils/saruAutoReviewer');

// @desc    Submit a task
// @route   POST /api/submissions
// @access  Private (Student)
const submitTask = async (req, res) => {
  try {
    const { taskId, githubLink, liveLink, remarks, submissionType, textContent, fileUrl, linkUrl, submittedLinks } = req.body;

    const task = await Task.findById(taskId);
    if (!task || task.status === 'draft') {
      return res.status(404).json({ message: 'Task not submitted: Task could not be found or is still a draft.' });
    }

    let studentAllocRecord = null;
    if (req.user?.role === 'student') {
      const Enrollment = require('../models/Enrollment');
      const ClusterMembership = require('../models/ClusterMembership');
      const { filterTasksForStudentClusters, normalizeIdStr } = require('../utils/clusterHelper');
      const { loadStudentAllocationVisibilityContext } = require('../utils/allocationQueryHelper');

      const [studentEnrollments, memberships, allocCtx] = await Promise.all([
        Enrollment.find({ studentId: req.user._id, batchId: task.batchId, status: 'approved' })
          .populate('clusterId', 'name color workloadType isDeleted')
          .select('batchId clusterId clusterNameSnapshot clusterAssignedAt')
          .lean(),
        ClusterMembership.find({ studentId: req.user._id, batchId: task.batchId }).lean(),
        loadStudentAllocationVisibilityContext({ studentId: req.user._id, batchIds: [task.batchId] })
      ]);

      if (studentEnrollments.length === 0) {
        return res.status(403).json({ message: 'Not authorized to submit tasks for this batch.' });
      }
      const allowed = filterTasksForStudentClusters({
        tasks: [task],
        enrollments: studentEnrollments,
        memberships,
        submittedTaskIds: [],
        studentTaskAllocations: allocCtx.studentTaskAllocations,
        managedTaskIdsByBatch: allocCtx.managedTaskIdsByBatch
      });
      // Also allow legitimate resubmission of an already-existing submission
      const hasExisting = await Submission.exists({ taskId, studentId: req.user._id });
      if (allowed.length === 0 && !hasExisting) {
        return res.status(403).json({ message: 'Task is not allocated to your active cluster workload.' });
      }
      studentAllocRecord = allocCtx.allocationByTaskIdMap.get(normalizeIdStr(task._id)) || null;
      const effectiveScheduledAt = studentAllocRecord?.scheduledAt || task.scheduledAt;
      if (effectiveScheduledAt && new Date(effectiveScheduledAt).getTime() > Date.now() && !hasExisting) {
        return res.status(403).json({ message: 'Task is locked until your scheduled release time.' });
      }
    }

    const validation = validateTaskSubmissionPayload({
      submissionType,
      textContent,
      linkUrl,
      githubLink,
      liveLink,
      fileUrl,
      task,
      submittedLinks
    });
    if (!validation.valid) {
      return res.status(400).json({
        message: validation.message,
        lineCount: validation.lineCount,
        maxLines: validation.maxLines
      });
    }

    const submissionExists = await Submission.findOne({
      taskId,
      studentId: req.user._id
    });

    const submitTime = new Date();
    let isLate = false;
    let delayHours = 0;
    let latePenalty = 0;

    const effectiveDueDate = studentAllocRecord?.dueDate || task.dueDate;
    if (effectiveDueDate) {
      const dueMs = new Date(effectiveDueDate).getTime();
      const currentMs = submitTime.getTime();
      if (currentMs > dueMs) {
        isLate = true;
        const diffMs = currentMs - dueMs;
        delayHours = Math.ceil(diffMs / (1000 * 60 * 60));
        latePenalty = delayHours * 1; // 1 mark per hour delay
      }
    }

    const effectiveTaskTitle = studentAllocRecord
      ? (studentAllocRecord.taskTitleSnapshot || formatClusterBTaskTitle(task.title, studentAllocRecord.approvedWorkloadPercent))
      : task.title;
    const taskMarks = (task.maxMarks !== undefined && Number(task.maxMarks) > 0) ? Number(task.maxMarks) : 10;

    // SaRu AI automatic review & grading immediately upon submission
    const saruReview = evaluateTaskSubmissionWithSaruAI({
      task,
      submission: {
        submissionType,
        textContent,
        linkUrl,
        githubLink,
        liveLink,
        fileUrl,
        remarks,
        submittedLinks: submittedLinks || []
      },
      effectiveTaskTitle,
      latePenalty,
      delayHours
    });
    const effectiveMarks = saruReview.finalMarks;
    const { targetCoins, targetXP } = computeTaskRewardTargets({
      task,
      rawMarks: saruReview.rawMarks,
      finalMarks: saruReview.finalMarks
    });

    const awardDeltaRewardsForUser = async ({ priorCoins = 0, priorXP = 0 }) => {
      const deltaCoins = Math.max(0, targetCoins - priorCoins);
      const deltaXP = Math.max(0, targetXP - priorXP);
      if (deltaCoins <= 0 && deltaXP <= 0) {
        return { deltaCoins: 0, deltaXP: 0 };
      }

      const coinReason = latePenalty > 0
        ? `SaRu AI Grade & Submission: "${effectiveTaskTitle}" (${effectiveMarks}/${taskMarks} marks after -${latePenalty} late penalty)`
        : `SaRu AI Grade & Submission: "${effectiveTaskTitle}" (${effectiveMarks}/${taskMarks} marks)`;

      let givenCoins = 0;
      let givenXP = 0;
      const studentUser = await User.findById(req.user._id);
      if (!studentUser) return { deltaCoins: 0, deltaXP: 0 };

      if (deltaCoins > 0) {
        givenCoins = awardCoinsWithCap(studentUser, deltaCoins, coinReason, true);
      }
      if (deltaXP > 0) {
        const xpRes = awardXPWithCap(studentUser, deltaXP, coinReason, true);
        givenXP = xpRes.actual || 0;
      }
      checkAndAwardBadges(studentUser);
      await studentUser.save();

      await GamificationEvent.create({
        userId: studentUser._id,
        eventType: 'coins_earned',
        coinsChange: givenCoins,
        xpChange: givenXP,
        reason: coinReason,
        metadata: {
          taskId: task._id,
          taskTitle: effectiveTaskTitle,
          maxMarks: taskMarks,
          rawMarks: saruReview.rawMarks,
          effectiveMarks,
          latePenalty,
          coinsAwarded: givenCoins,
          xpAwarded: givenXP
        }
      });

      try {
        socketHandlers.emitToUser(studentUser._id.toString(), 'coins-received', {
          sender: { name: 'SaRu AI Review' },
          amount: givenCoins,
          xpAmount: givenXP,
          newCoins: studentUser.coins,
          reason: latePenalty > 0
            ? `SaRu AI graded "${effectiveTaskTitle}" (${effectiveMarks}/${taskMarks}): +${givenCoins} coins & +${givenXP} XP.`
            : `SaRu AI graded "${effectiveTaskTitle}" (${effectiveMarks}/${taskMarks}): +${givenCoins} coins & +${givenXP} XP!`
        });
      } catch (sockErr) {
        console.warn('Real-time coins-received socket warning:', sockErr.message);
      }

      return { deltaCoins: givenCoins, deltaXP: givenXP };
    };

    const emitSaruGradedNotification = (gradeDoc, subId, coinsGiven, xpGiven) => {
      try {
        socketHandlers.emitToUser(String(req.user._id), 'task-graded', {
          gradeId: gradeDoc?._id || null,
          submissionId: subId,
          taskId: task._id,
          title: effectiveTaskTitle,
          marksObtained: gradeDoc.marksObtained,
          maxMarks: taskMarks,
          coinsAwarded: coinsGiven,
          xpAwarded: xpGiven,
          gradedBy: 'SaRu AI',
          reviewedAt: gradeDoc.reviewedAt || submitTime
        });
      } catch (sockErr) {
        console.warn('Real-time SaRu AI task-graded notification warning:', sockErr.message);
      }
    };

    if (submissionExists) {
      if (submissionExists.status === 'resubmit') {
        const priorCoins = submissionExists.coinsAwarded || 0;
        const priorXP = submissionExists.xpAwarded || 0;
        const { deltaCoins, deltaXP } = await awardDeltaRewardsForUser({ priorCoins, priorXP });

        submissionExists.submissionType = submissionType;
        submissionExists.textContent = textContent;
        if (fileUrl) submissionExists.fileUrl = fileUrl;
        submissionExists.linkUrl = linkUrl;
        submissionExists.githubLink = githubLink;
        submissionExists.liveLink = liveLink;
        submissionExists.remarks = remarks;
        submissionExists.submittedLinks = submittedLinks || [];
        submissionExists.status = 'graded';
        submissionExists.submittedAt = submitTime;
        submissionExists.isLate = isLate;
        submissionExists.delayHours = delayHours;
        submissionExists.latePenalty = latePenalty;
        submissionExists.coinsAwarded = priorCoins + deltaCoins;
        submissionExists.xpAwarded = priorXP + deltaXP;

        await submissionExists.save();

        const gradeDoc = await Grade.findOneAndUpdate(
          { submissionId: submissionExists._id },
          {
            submissionId: submissionExists._id,
            marksObtained: saruReview.finalMarks,
            rawMarks: saruReview.rawMarks,
            latePenalty,
            delayHours,
            feedback: saruReview.feedback,
            reviewedBy: task.createdBy || req.user._id,
            evaluationSource: 'saru_ai',
            evaluatedByName: 'SaRu AI',
            reviewedAt: submitTime
          },
          { upsert: true, returnDocument: 'after' }
        );

        invalidateStudentAnalyticsCache(req.user._id);
        invalidateLeaderboardCache(task.batchId);
        emitSaruGradedNotification(gradeDoc, submissionExists._id, deltaCoins, deltaXP);

        return res.status(200).json({
          ...submissionExists.toObject(),
          grade: gradeDoc,
          saruReview,
          coinsAwarded: deltaCoins,
          xpAwarded: deltaXP,
          totalCoinsAwarded: submissionExists.coinsAwarded,
          totalXpAwarded: submissionExists.xpAwarded,
          effectiveMarks,
          rawMarks: saruReview.rawMarks,
          latePenalty,
          taskMarks
        });
      } else {
        return res.status(400).json({ message: 'Task not submitted: You have already submitted this task and resubmission has not been requested.' });
      }
    }

    const { deltaCoins: actualCoinsAwarded, deltaXP: actualXpAwarded } = await awardDeltaRewardsForUser({ priorCoins: 0, priorXP: 0 });

    const submission = await Submission.create({
      taskId,
      studentId: req.user._id,
      submissionType,
      textContent,
      fileUrl,
      linkUrl,
      githubLink,
      liveLink,
      remarks,
      status: 'graded',
      submittedAt: submitTime,
      isLate,
      delayHours,
      latePenalty,
      submittedLinks: submittedLinks || [],
      coinsAwarded: actualCoinsAwarded,
      xpAwarded: actualXpAwarded
    });

    const gradeDoc = await Grade.findOneAndUpdate(
      { submissionId: submission._id },
      {
        submissionId: submission._id,
        marksObtained: saruReview.finalMarks,
        rawMarks: saruReview.rawMarks,
        latePenalty,
        delayHours,
        feedback: saruReview.feedback,
        reviewedBy: task.createdBy || req.user._id,
        evaluationSource: 'saru_ai',
        evaluatedByName: 'SaRu AI',
        reviewedAt: submitTime
      },
      { upsert: true, returnDocument: 'after' }
    );

    invalidateStudentAnalyticsCache(req.user._id);
    invalidateLeaderboardCache(task.batchId);
    emitSaruGradedNotification(gradeDoc, submission._id, actualCoinsAwarded, actualXpAwarded);

    res.status(201).json({
      ...submission.toObject(),
      grade: gradeDoc,
      saruReview,
      coinsAwarded: actualCoinsAwarded,
      xpAwarded: actualXpAwarded,
      effectiveMarks,
      rawMarks: saruReview.rawMarks,
      latePenalty,
      taskMarks
    });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    Get submissions (supports batchId, status, search, taskId, studentId; uses lean projections to stay fast at scale)
// @route   GET /api/submissions
// @access  Private
const getSubmissions = async (req, res) => {
  try {
    const { taskId, studentId, batchId, status, search, limit } = req.query;
    const baseQuery = {};

    if (taskId) baseQuery.taskId = taskId;
    if (studentId) baseQuery.studentId = studentId;

    const Task = require('../models/Task');
    const User = require('../models/User');
    const Batch = require('../models/Batch');
    const Enrollment = require('../models/Enrollment');

    // Light projection used by table/list UI; full fields load lazily via GET /api/submissions/:id
    const listFields = 'taskId studentId status submissionType submittedAt createdAt updatedAt isLate delayHours latePenalty coinsAwarded xpAwarded';

    // Students always only see their own submissions (small per-student dataset)
    if (req.user.role === 'student') {
      baseQuery.studentId = req.user._id;
      const ownSubs = await Submission.find(baseQuery)
        .sort({ createdAt: -1 })
        .select('-textContent -codingResult.files -codingResult.testCaseDetails')
        .populate('taskId', 'title maxMarks dueDate')
        .populate('studentId', 'name email equippedAvatar')
        .lean();
      return res.json(ownSubs.filter((s) => Boolean(s.taskId)));
    }

    let scopedTaskIds = null;

    if (req.user.role === 'mentor') {
      const mentorBatches = await Batch.find({
        $or: [{ mentorId: req.user._id }, { mentors: req.user._id }]
      }).select('_id').lean();
      const mentorBatchSet = new Set(mentorBatches.map(b => b._id.toString()));

      let taskFilterBatch;
      if (batchId && batchId !== 'all') {
        if (!mentorBatchSet.has(String(batchId))) {
          return res.json([]);
        }
        taskFilterBatch = batchId;
      } else {
        taskFilterBatch = { $in: mentorBatches.map(b => b._id) };
      }

      if (!baseQuery.taskId) {
        const tasksInBatch = await Task.find({ batchId: taskFilterBatch, status: { $ne: 'draft' } })
          .select('_id')
          .lean();
        scopedTaskIds = tasksInBatch.map(t => t._id);
        if (scopedTaskIds.length === 0) return res.json([]);
        baseQuery.taskId = { $in: scopedTaskIds };
      }
    } else if (batchId && batchId !== 'all') {
      const [tasksInBatch, batchEnrollments] = await Promise.all([
        Task.find({ batchId, status: { $ne: 'draft' } }).select('_id').lean(),
        Enrollment.find({ batchId, status: { $regex: /^approved$/i } }).select('studentId').lean()
      ]);

      scopedTaskIds = tasksInBatch.map(t => t._id);
      const studentIds = batchEnrollments.map(e => e.studentId);

      if (!baseQuery.taskId) {
        if (scopedTaskIds.length === 0) return res.json([]);
        baseQuery.taskId = { $in: scopedTaskIds };
      }
      if (!baseQuery.studentId) {
        if (studentIds.length === 0) return res.json([]);
        baseQuery.studentId = { $in: studentIds };
      }
    }

    // Optional server-side search so searching works across all historical submissions without loading 10k+ docs
    const searchTrimmed = String(search || '').trim();
    if (searchTrimmed) {
      const safeRegex = new RegExp(searchTrimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const taskSearchScope = baseQuery.taskId ? { _id: baseQuery.taskId } : { status: { $ne: 'draft' } };
      const [matchedTasks, matchedStudents] = await Promise.all([
        Task.find({ ...taskSearchScope, title: safeRegex }).select('_id').lean(),
        User.find({ role: 'student', $or: [{ name: safeRegex }, { email: safeRegex }] }).select('_id').lean()
      ]);

      const mTaskIds = matchedTasks.map(t => t._id);
      const mStudentIds = matchedStudents.map(u => u._id);
      if (mTaskIds.length === 0 && mStudentIds.length === 0) {
        return res.json([]);
      }
      baseQuery.$or = [
        ...(mTaskIds.length > 0 ? [{ taskId: { $in: mTaskIds } }] : []),
        ...(mStudentIds.length > 0 ? [{ studentId: { $in: mStudentIds } }] : [])
      ];
    }

    // Ensure any ungraded 'submitted' rows (e.g. from older deployed nodes) are automatically SaRu AI-graded before returning
    try {
      const hasPending = await Submission.exists({ status: 'submitted' });
      if (hasPending) {
        await evaluatePendingSubmissionsWithSaruAI({ reviewerUserId: req.user?._id, batchLimit: 100 });
      }
    } catch (autoErr) {
      console.warn('Pending submission auto-grade warning:', autoErr.message);
    }

    const fetchWithPopulate = (q, sortSpec, maxRows = 0) => {
      let cursor = Submission.find(q)
        .sort(sortSpec)
        .select(listFields)
        .populate('taskId', 'title maxMarks dueDate')
        .populate('studentId', 'name email');
      if (maxRows > 0) cursor = cursor.limit(maxRows);
      return cursor.lean();
    };

    const validStatuses = new Set(['submitted', 'graded', 'resubmit']);
    const parsedLimit = Math.min(2000, Math.max(0, parseInt(limit, 10) || 0));

    if (status && validStatuses.has(status)) {
      const statusQuery = { ...baseQuery, status };
      const effectiveLimit = status === 'graded' ? (parsedLimit || (searchTrimmed ? 500 : 300)) : parsedLimit;
      const sortOrder = status === 'submitted' ? { createdAt: 1 } : { createdAt: -1 };
      const rows = await fetchWithPopulate(statusQuery, sortOrder, effectiveLimit);
      return res.json(rows);
    }

    // For unfiltered queries (or status=all), ALWAYS fetch ALL pending/resubmit plus recent graded
    // so SaRu AI Grading sees every pending item without choking on 10k+ historical graded docs
    if (!taskId && !studentId) {
      const gradedCap = parsedLimit || (searchTrimmed ? 400 : 300);
      const [activeRows, recentGradedRows] = await Promise.all([
        fetchWithPopulate({ ...baseQuery, status: { $in: ['submitted', 'resubmit'] } }, { createdAt: 1 }),
        fetchWithPopulate({ ...baseQuery, status: 'graded' }, { createdAt: -1 }, gradedCap)
      ]);
      return res.json([...activeRows, ...recentGradedRows]);
    }

    const rows = await fetchWithPopulate(baseQuery, { createdAt: -1 }, parsedLimit);
    return res.json(rows);
  } catch (error) {
    console.error('Error in getSubmissions:', error);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get submission by ID
// @route   GET /api/submissions/:id
// @access  Private
const getSubmissionById = async (req, res) => {
  try {
    const submission = await Submission.findById(req.params.id)
      .populate('taskId', 'title maxMarks dueDate category')
      .populate('studentId', 'name email')
      .lean();

    if (submission) {
      // Check if student is trying to view someone else's submission
      const ownerId = String(submission.studentId?._id || submission.studentId || '');
      if (req.user.role === 'student' && ownerId !== String(req.user._id)) {
        return res.status(403).json({ message: 'Not authorized to view this submission' });
      }
      const grade = await Grade.findOne({ submissionId: submission._id })
        .populate('reviewedBy', 'name')
        .lean();
      const plainSub = typeof submission.toObject === 'function' ? submission.toObject() : submission;
      res.json({
        ...plainSub,
        grade: grade || null
      });
    } else {
      res.status(404).json({ message: 'Submission not found' });
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Request resubmission (change status to resubmit)
// @route   PUT /api/submissions/:id/resubmit
// @access  Private/Admin
const requestResubmit = async (req, res) => {
  try {
    const submission = await Submission.findById(req.params.id);

    if (submission) {
      submission.status = 'resubmit';
      await submission.save();

      // Delete existing grade if any when requesting resubmission
      const Grade = require('../models/Grade');
      await Grade.deleteOne({ submissionId: submission._id });

      res.json(submission);
    } else {
      res.status(404).json({ message: 'Submission not found' });
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Submit multi-file Coding IDE solution, evaluate all test cases + SaRu AI TC/SC & Auto-Grade
// @route   POST /api/submissions/coding
// @access  Private (Student)
const submitCodingTask = async (req, res) => {
  try {
    const {
      taskId,
      files,
      language = 'java',
      entryFile = '',
      antiCheat = {},
      execProofToken = ''
    } = req.body || {};

    const {
      runAgainstTestCases,
      normalizeLanguage,
      sanitizeWorkspaceFiles,
      computeExecutionDigest,
      verifyExecutionProofToken
    } = require('../utils/codeExecutionService');
    const { analyzeStudentCodeComplexity } = require('../utils/saruCodeAnalyzer');
    const { computeCodingAutoGrade } = require('../utils/codingAutoGrade');

    let cleanFiles;
    try {
      cleanFiles = sanitizeWorkspaceFiles(files);
    } catch (fileErr) {
      return res.status(400).json({ message: fileErr.message });
    }

    const [task, existingSub, studentUser] = await Promise.all([
      taskId ? coalesceCached(`task_spec:${taskId}`, 30000, () => Task.findById(taskId).lean()) : Promise.resolve(null),
      taskId && req.user?._id ? Submission.findOne({ taskId, studentId: req.user._id }) : Promise.resolve(null),
      req.user?._id ? User.findById(req.user._id) : Promise.resolve(null)
    ]);

    if (!task || task.status === 'draft' || task.taskType !== 'coding') {
      return res.status(404).json({ message: 'Coding task not found or unavailable for submission.' });
    }

    let studentAllocRecord = null;
    if (req.user?.role === 'student') {
      const Enrollment = require('../models/Enrollment');
      const ClusterMembership = require('../models/ClusterMembership');
      const { filterTasksForStudentClusters, normalizeIdStr } = require('../utils/clusterHelper');
      const { loadStudentAllocationVisibilityContext } = require('../utils/allocationQueryHelper');

      const [studentEnrollments, memberships, allocCtx] = await Promise.all([
        Enrollment.find({ studentId: req.user._id, batchId: task.batchId, status: 'approved' })
          .populate('clusterId', 'name color workloadType isDeleted')
          .select('batchId clusterId clusterNameSnapshot clusterAssignedAt')
          .lean(),
        ClusterMembership.find({ studentId: req.user._id, batchId: task.batchId }).lean(),
        loadStudentAllocationVisibilityContext({ studentId: req.user._id, batchIds: [task.batchId] })
      ]);

      if (studentEnrollments.length === 0) {
        return res.status(403).json({ message: 'Not authorized to submit tasks for this batch.' });
      }
      const allowed = filterTasksForStudentClusters({
        tasks: [task],
        enrollments: studentEnrollments,
        memberships,
        submittedTaskIds: [],
        studentTaskAllocations: allocCtx.studentTaskAllocations,
        managedTaskIdsByBatch: allocCtx.managedTaskIdsByBatch
      });
      const hasExisting = Boolean(existingSub);
      if (allowed.length === 0 && !hasExisting) {
        return res.status(403).json({ message: 'Task is not allocated to your active cluster workload.' });
      }
      studentAllocRecord = allocCtx.allocationByTaskIdMap.get(normalizeIdStr(task._id)) || null;
      const effectiveScheduledAt = studentAllocRecord?.scheduledAt || task.scheduledAt;
      if (effectiveScheduledAt && new Date(effectiveScheduledAt).getTime() > Date.now() && !hasExisting) {
        return res.status(403).json({ message: 'Task is locked until your scheduled release time.' });
      }
    }

    if (existingSub && existingSub.status !== 'resubmit') {
      return res.status(400).json({ message: 'You have already submitted and received an auto-grade for this coding challenge.' });
    }

    const codingSpec = task.codingSpec || {};
    const normLang = normalizeLanguage(language);
    const allCases = Array.isArray(codingSpec.testCases) && codingSpec.testCases.length > 0
      ? codingSpec.testCases
      : [{ input: '', expectedOutput: '', isSample: true }];
    const effectiveTimeoutMs = codingSpec.timeLimitMs || 5000;

    req.setTimeout?.(90000);
    res.setTimeout?.(90000);

    // Fast path: reuse verified encrypted execution proof from the student's recent Run All Tests if code & test cases match 1:1
    let verifiedProofRes = null;
    if (execProofToken) {
      const expectedDigest = computeExecutionDigest({
        language: normLang,
        entryFile,
        files: cleanFiles,
        testCases: allCases,
        timeLimitMs: effectiveTimeoutMs
      });
      const rawProof = verifyExecutionProofToken(execProofToken, {
        userId: req.user?._id,
        taskId: task._id,
        execDigest: expectedDigest
      });
      if (rawProof && Array.isArray(rawProof.results) && rawProof.results.length === allCases.length) {
        verifiedProofRes = {
          ...rawProof,
          results: rawProof.results.map((r, i) => ({
            ...r,
            input: String(allCases[i]?.input ?? ''),
            expectedOutput: String(allCases[i]?.expectedOutput ?? ''),
            isSample: allCases[i]?.isSample !== false
          }))
        };
      }
    }

    // Authoritatively compile & evaluate (or reuse verified proof / warm cache) + compute SaRu AI complexity
    const [execRes, saruComplexity] = await Promise.all([
      verifiedProofRes
        ? Promise.resolve(verifiedProofRes)
        : runAgainstTestCases({
            files: cleanFiles,
            language: normLang,
            entryFile,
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

    if (!execRes.compiled) {
      return res.status(400).json({
        message: 'Compilation failed — fix compiler errors before submitting.',
        compileError: execRes.compileError,
        saruComplexity
      });
    }

    const submitTime = new Date();
    let isLate = false;
    let delayHours = 0;
    // Coding IDE auto-grading awards marks strictly by test cases passed; track late timestamps for audit only.
    const latePenalty = 0;
    const effectiveDueDate = studentAllocRecord?.dueDate || task.dueDate;
    if (effectiveDueDate && submitTime.getTime() > new Date(effectiveDueDate).getTime()) {
      isLate = true;
      delayHours = Math.ceil((submitTime.getTime() - new Date(effectiveDueDate).getTime()) / (1000 * 60 * 60));
    }

    const taskMarks = Number(task.maxMarks) > 0 ? Number(task.maxMarks) : 10;
    const autoGrade = computeCodingAutoGrade({
      passedCount: execRes.passedCount,
      totalCount: execRes.totalCount,
      maxMarks: taskMarks,
      latePenalty,
      language: normLang,
      saruComplexity
    });

    const primaryFile = cleanFiles.find((f) => f.filename === entryFile) || cleanFiles[0];
    const effectiveTaskTitle = studentAllocRecord
      ? (studentAllocRecord.taskTitleSnapshot || formatClusterBTaskTitle(task.title, studentAllocRecord.approvedWorkloadPercent))
      : task.title;

    const targetCoins = Math.round(autoGrade.finalMarks * 10);
    const targetXP = Math.round(autoGrade.finalMarks * 15);
    const priorCoins = existingSub?.coinsAwarded || 0;
    const priorXP = existingSub?.xpAwarded || 0;
    const deltaCoins = Math.max(0, targetCoins - priorCoins);
    const deltaXP = Math.max(0, targetXP - priorXP);

    let actualCoinsGiven = 0;
    let actualXpGiven = 0;
    const rewardReason = `SaRu AI Coding Auto-Grade (${autoGrade.passedCount}/${autoGrade.totalCount} cases): "${effectiveTaskTitle}"`;
    if (studentUser && (deltaCoins > 0 || deltaXP > 0)) {
      if (deltaCoins > 0) actualCoinsGiven = awardCoinsWithCap(studentUser, deltaCoins, rewardReason, true);
      if (deltaXP > 0) actualXpGiven = (awardXPWithCap(studentUser, deltaXP, rewardReason, true))?.actual || 0;
      checkAndAwardBadges(studentUser);
    }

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
      saruComplexity: {
        timeComplexity: saruComplexity.timeComplexity,
        spaceComplexity: saruComplexity.spaceComplexity,
        timeExplanation: saruComplexity.timeExplanation,
        spaceExplanation: saruComplexity.spaceExplanation,
        meetsExpectedTC: saruComplexity.meetsExpectedTC,
        meetsExpectedSC: saruComplexity.meetsExpectedSC,
        recommendation: saruComplexity.recommendation
      },
      antiCheat: {
        keystrokeCount: Math.max(0, Number(antiCheat.keystrokeCount) || 0),
        pasteBlockedCount: Math.max(0, Number(antiCheat.pasteBlockedCount) || 0),
        runCount: Math.max(0, Number(antiCheat.runCount) || 0)
      }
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
          taskId,
          studentId: req.user._id,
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
          reviewedBy: task.createdBy || req.user._id,
          evaluationSource: 'saru_ai',
          evaluatedByName: 'SaRu AI',
          reviewedAt: new Date()
        },
        { upsert: true, returnDocument: 'after' }
      )
    ];

    if (studentUser && (deltaCoins > 0 || deltaXP > 0)) {
      parallelWrites.push(studentUser.save());
      parallelWrites.push(
        GamificationEvent.create({
          userId: studentUser._id,
          eventType: 'coins_earned',
          coinsChange: actualCoinsGiven,
          xpChange: actualXpGiven,
          reason: rewardReason,
          metadata: { taskId: task._id, finalMarks: autoGrade.finalMarks, maxMarks: taskMarks }
        })
      );
    }

    const [savedSubmission, gradeDoc] = await Promise.all(parallelWrites);

    const { invalidateLeaderboardCache } = require('./analyticsController');
    invalidateStudentAnalyticsCache(req.user._id);
    invalidateLeaderboardCache();

    try {
      socketHandlers.emitToUser(String(req.user._id), 'task-graded', {
        taskId: task._id,
        taskTitle: effectiveTaskTitle,
        marksObtained: autoGrade.finalMarks,
        maxMarks: taskMarks,
        coinsAwarded: actualCoinsGiven,
        xpAwarded: actualXpGiven,
        gradedBy: 'SaRu AI'
      });
    } catch {}

    res.status(existingSub ? 200 : 201).json({
      success: true,
      submission: savedSubmission,
      grade: gradeDoc,
      autoGrade,
      execRes: {
        compiled: true,
        passedCount: execRes.passedCount,
        totalCount: execRes.totalCount,
        totalRuntimeMs: execRes.totalRuntimeMs,
        results: (execRes.results || []).map((r) => ({
          index: r.index,
          isSample: r.isSample,
          passed: r.passed,
          status: r.status,
          runtimeMs: r.runtimeMs,
          input: r.input,
          expectedOutput: r.expectedOutput,
          actualOutput: r.actualOutput,
          stderr: r.stderr || ''
        }))
      },
      saruComplexity,
      coinsAwarded: actualCoinsGiven,
      xpAwarded: actualXpGiven
    });
  } catch (error) {
    if (error?.overloaded) {
      return res.status(503).json({
        message: error.message,
        overloaded: true,
        retryable: true,
        isNetworkOrCompilerInfra: true,
        retryAfterSeconds: 4
      });
    }
    const { isCompilerInfraError, buildCompilerInfraResponsePayload } = require('../utils/codeExecutionService');
    if (isCompilerInfraError(error?.message)) {
      return res.status(503).json(buildCompilerInfraResponsePayload(error));
    }
    res.status(500).json({ message: error.message || 'Coding submission failed.' });
  }
};

module.exports = {
  submitTask,
  submitCodingTask,
  getSubmissions,
  getSubmissionById,
  requestResubmit
};
