const Submission = require('../models/Submission');
const Grade = require('../models/Grade');
const Task = require('../models/Task');
const User = require('../models/User');
const GamificationEvent = require('../models/GamificationEvent');
const { awardCoinsWithCap, awardXPWithCap, checkAndAwardBadges } = require('../utils/gamification');
const socketHandlers = require('../sockets/socketHandlers');
const { invalidateStudentAnalyticsCache } = require('./analyticsController');
const { validateTaskSubmissionPayload } = require('../utils/submissionValidation');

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

    if (task.dueDate) {
      const dueMs = new Date(task.dueDate).getTime();
      const currentMs = submitTime.getTime();
      if (currentMs > dueMs) {
        isLate = true;
        const diffMs = currentMs - dueMs;
        delayHours = Math.ceil(diffMs / (1000 * 60 * 60));
        latePenalty = delayHours * 1; // 1 mark per hour delay
      }
    }

    // Calculate 10x coins & 15x XP per effective mark after deducting late penalty (1 mark per hour delay)
    const taskMarks = (task.maxMarks !== undefined && Number(task.maxMarks) > 0) ? Number(task.maxMarks) : 10;
    const effectiveMarks = Math.max(0, taskMarks - latePenalty);
    const coinsToAward = Math.round(effectiveMarks * 10);
    const xpToAward = Math.round(effectiveMarks * 15);
    const coinReason = latePenalty > 0
      ? `Task Submission: "${task.title}" (${effectiveMarks}/${taskMarks} marks after -${latePenalty} late penalty)`
      : `Task Submission: "${task.title}" (${taskMarks} marks)`;

    if (submissionExists) {
      if (submissionExists.status === 'resubmit') {
        let coinsGivenOnResubmit = 0;
        let xpGivenOnResubmit = 0;
        // If not previously awarded rewards for this task, award now
        if (!submissionExists.coinsAwarded && !submissionExists.xpAwarded && (coinsToAward > 0 || xpToAward > 0)) {
          const studentUser = await User.findById(req.user._id);
          if (studentUser) {
            if (coinsToAward > 0) {
              coinsGivenOnResubmit = awardCoinsWithCap(studentUser, coinsToAward, coinReason, true);
            }
            if (xpToAward > 0) {
              const xpRes = awardXPWithCap(studentUser, xpToAward, coinReason, true);
              xpGivenOnResubmit = xpRes.actual || 0;
            }
            checkAndAwardBadges(studentUser);
            await studentUser.save();

            await GamificationEvent.create({
              userId: studentUser._id,
              eventType: 'coins_earned',
              coinsChange: coinsGivenOnResubmit,
              xpChange: xpGivenOnResubmit,
              reason: coinReason,
              metadata: { taskId: task._id, taskTitle: task.title, maxMarks: taskMarks, effectiveMarks, latePenalty, coinsAwarded: coinsGivenOnResubmit, xpAwarded: xpGivenOnResubmit }
            });

            try {
              socketHandlers.emitToUser(studentUser._id.toString(), 'coins-received', {
                sender: { name: 'SSMS Tasks' },
                amount: coinsGivenOnResubmit,
                xpAmount: xpGivenOnResubmit,
                newCoins: studentUser.coins,
                reason: latePenalty > 0
                  ? `Earned +${coinsGivenOnResubmit} coins & +${xpGivenOnResubmit} XP for submitting "${task.title}" late (-${latePenalty} mark penalty).`
                  : `Earned +${coinsGivenOnResubmit} coins & +${xpGivenOnResubmit} XP for submitting "${task.title}"!`
              });
            } catch (sockErr) {
              console.warn('Real-time coins-received socket warning:', sockErr.message);
            }
          }
          submissionExists.coinsAwarded = coinsGivenOnResubmit;
          submissionExists.xpAwarded = xpGivenOnResubmit;
        }

        // Update existing submission
        submissionExists.submissionType = submissionType;
        submissionExists.textContent = textContent;
        if (fileUrl) submissionExists.fileUrl = fileUrl;
        submissionExists.linkUrl = linkUrl;
        submissionExists.githubLink = githubLink;
        submissionExists.liveLink = liveLink;
        submissionExists.remarks = remarks;
        submissionExists.submittedLinks = submittedLinks || [];
        submissionExists.status = 'submitted'; // Reset status back to submitted
        submissionExists.submittedAt = submitTime;
        submissionExists.isLate = isLate;
        submissionExists.delayHours = delayHours;
        submissionExists.latePenalty = latePenalty;
        
        await submissionExists.save();
        invalidateStudentAnalyticsCache(req.user._id);
        return res.status(200).json({
          ...submissionExists.toObject(),
          coinsAwarded: coinsGivenOnResubmit || submissionExists.coinsAwarded || 0,
          xpAwarded: xpGivenOnResubmit || submissionExists.xpAwarded || 0,
          effectiveMarks,
          latePenalty,
          taskMarks
        });
      } else {
        return res.status(400).json({ message: 'Task not submitted: You have already submitted this task and resubmission has not been requested.' });
      }
    }

    // Award 10x coins & 15x XP per effective mark into student's gamification balance
    let actualCoinsAwarded = 0;
    let actualXpAwarded = 0;
    if (coinsToAward > 0 || xpToAward > 0) {
      const studentUser = await User.findById(req.user._id);
      if (studentUser) {
        if (coinsToAward > 0) {
          actualCoinsAwarded = awardCoinsWithCap(studentUser, coinsToAward, coinReason, true);
        }
        if (xpToAward > 0) {
          const xpRes = awardXPWithCap(studentUser, xpToAward, coinReason, true);
          actualXpAwarded = xpRes.actual || 0;
        }
        checkAndAwardBadges(studentUser);
        await studentUser.save();

        await GamificationEvent.create({
          userId: studentUser._id,
          eventType: 'coins_earned',
          coinsChange: actualCoinsAwarded,
          xpChange: actualXpAwarded,
          reason: coinReason,
          metadata: {
            taskId: task._id,
            taskTitle: task.title,
            maxMarks: taskMarks,
            effectiveMarks,
            latePenalty,
            coinsAwarded: actualCoinsAwarded,
            xpAwarded: actualXpAwarded
          }
        });

        // Real-time socket notification to the student
        try {
          socketHandlers.emitToUser(studentUser._id.toString(), 'coins-received', {
            sender: { name: 'SSMS Tasks' },
            amount: actualCoinsAwarded,
            xpAmount: actualXpAwarded,
            newCoins: studentUser.coins,
            reason: latePenalty > 0
              ? `Earned +${actualCoinsAwarded} coins & +${actualXpAwarded} XP for submitting "${task.title}" late (-${latePenalty} mark penalty).`
              : `Earned +${actualCoinsAwarded} coins & +${actualXpAwarded} XP for submitting "${task.title}"!`
          });
        } catch (sockErr) {
          console.warn('Real-time coins-received socket warning:', sockErr.message);
        }
      }
    }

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
      submittedAt: submitTime,
      isLate,
      delayHours,
      latePenalty,
      submittedLinks: submittedLinks || [],
      coinsAwarded: actualCoinsAwarded,
      xpAwarded: actualXpAwarded
    });

    invalidateStudentAnalyticsCache(req.user._id);

    res.status(201).json({
      ...submission.toObject(),
      coinsAwarded: actualCoinsAwarded,
      xpAwarded: actualXpAwarded,
      effectiveMarks,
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
        .select('-textContent')
        .populate('taskId', 'title maxMarks dueDate')
        .populate('studentId', 'name email profileImage')
        .lean();
      return res.json(ownSubs);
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
      .populate('studentId', 'name email');

    if (submission) {
      // Check if student is trying to view someone else's submission
      if (req.user.role === 'student' && submission.studentId._id.toString() !== req.user._id.toString()) {
        return res.status(403).json({ message: 'Not authorized to view this submission' });
      }
      const grade = await Grade.findOne({ submissionId: submission._id })
        .populate('reviewedBy', 'name')
        .lean();
      res.json({
        ...submission.toObject(),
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

module.exports = {
  submitTask,
  getSubmissions,
  getSubmissionById,
  requestResubmit
};
