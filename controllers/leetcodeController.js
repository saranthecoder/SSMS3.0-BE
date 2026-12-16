const mongoose = require('mongoose');
const Leetcode = require('../models/Leetcode');
const LeetcodeSubmission = require('../models/LeetcodeSubmission');
const User = require('../models/User');
const Cluster = require('../models/Cluster');
const Enrollment = require('../models/Enrollment');
const ClusterMembership = require('../models/ClusterMembership');
const { filterTasksForStudentClusters, normalizeIdStr, resolveClusterTier } = require('../utils/clusterHelper');
const {
  computeLeetcodeDeadlines,
  evaluateLeetcodeSubmissionWindow,
  shouldPreserveCodingStreakAcrossGap
} = require('../utils/leetcodeDeadlines');

const resolveClusterAssignment = async (batchId, rawClusterId) => {
  if (!rawClusterId || rawClusterId === 'all' || rawClusterId === 'batch') {
    return { clusterId: null, clusterNameSnapshot: '' };
  }
  if (!mongoose.Types.ObjectId.isValid(rawClusterId)) {
    const err = new Error('Invalid clusterId.');
    err.statusCode = 400;
    throw err;
  }
  const cl = await Cluster.findOne({ _id: rawClusterId, batchId, isDeleted: false }).select('_id name').lean();
  if (!cl) {
    const err = new Error('Selected cluster was not found in this batch.');
    err.statusCode = 404;
    throw err;
  }
  return { clusterId: cl._id, clusterNameSnapshot: cl.name };
};

const invalidateLeetcodeActiveCache = () => {
  activeProblemsCache.clear();
};

const normalizeUrl = (url) => {
  if (!url) return '';
  let cleaned = url.trim().toLowerCase();
  cleaned = cleaned.replace(/^(https?:\/\/)?(www\.)?/, '');
  if (cleaned.endsWith('/')) {
    cleaned = cleaned.slice(0, -1);
  }
  return cleaned;
};

// @desc    Allocate a leetcode problem to a batch or specific cluster
// @route   POST /api/leetcode
// @access  Private/Admin
const allocateProblem = async (req, res) => {
  try {
    const {
      title,
      problemLink,
      batchId,
      scheduledAt,
      rewardDeadline: rawRewardDeadline,
      clusterId: rawClusterId,
      optionalForClusterB: rawOptionalForClusterB
    } = req.body;
    const { clusterId: resolvedClusterId, clusterNameSnapshot } = await resolveClusterAssignment(batchId, rawClusterId);
    const allowOptionalB = !resolvedClusterId || resolveClusterTier(clusterNameSnapshot) === 'B';
    const optionalForClusterB = allowOptionalB ? Boolean(rawOptionalForClusterB) : false;

    // Check duplicates within the same target scope (entire batch or this specific cluster)
    const dupQuery = resolvedClusterId
      ? { batchId, $or: [{ clusterId: resolvedClusterId }, { clusterId: null }] }
      : { batchId, clusterId: null };
    const existingProblems = await Leetcode.find(dupQuery);

    if (problemLink) {
      const normalizedNewLink = normalizeUrl(problemLink);
      const hasDuplicateLink = existingProblems.some(p => normalizeUrl(p.problemLink) === normalizedNewLink);
      if (hasDuplicateLink) {
        return res.status(400).json({
          message: resolvedClusterId
            ? `This LeetCode problem link is already assigned to ${clusterNameSnapshot || 'this cluster'} or the entire batch.`
            : 'This LeetCode problem link has already been assigned to the entire batch.'
        });
      }
    }
    if (title) {
      const hasDuplicateTitle = existingProblems.some(p => p.title.trim().toLowerCase() === title.trim().toLowerCase());
      if (hasDuplicateTitle) {
        return res.status(400).json({
          message: resolvedClusterId
            ? `A LeetCode problem with this title is already assigned to ${clusterNameSnapshot || 'this cluster'} or the entire batch.`
            : 'A LeetCode problem with this title has already been assigned to the entire batch.'
        });
      }
    }

    // Dual deadlines: optional Coins & XP cutoff <= 24h streak/submission close
    const {
      scheduledAt: resolvedScheduledAt,
      deadline,
      rewardDeadline
    } = computeLeetcodeDeadlines({
      scheduledAt,
      rewardDeadline: rawRewardDeadline,
      requireFutureSchedule: true
    });

    const problem = await Leetcode.create({
      title,
      problemLink,
      batchId,
      clusterId: resolvedClusterId,
      clusterNameSnapshot,
      deadline,
      rewardDeadline,
      scheduledAt: resolvedScheduledAt,
      optionalForClusterB
    });

    await problem.populate('clusterId', 'name color isDeleted');
    invalidateLeetcodeActiveCache();

    res.status(201).json(problem);
  } catch (error) {
    res.status(error.statusCode || 400).json({ message: error.message });
  }
};

const { getApprovedBatchIds } = require('../utils/studentBatchCache');
const { createManagedCache } = require('../utils/responseCache');

const ACTIVE_PROBLEMS_TTL_MS = 30000; // 30 seconds
const activeProblemsCache = createManagedCache('leetcodeActiveCache', {
  maxEntries: 80,
  defaultTtlMs: ACTIVE_PROBLEMS_TTL_MS,
  maxBytes: 4 * 1024 * 1024
});

// @desc    Get active problems for student's batches
// @route   GET /api/leetcode/active
// @access  Private (Student)
const getActiveProblems = async (req, res) => {
  try {
    const batchIds = await getApprovedBatchIds(req.user._id);
    const batchKey = batchIds.map(b => (b._id || b).toString()).sort().join('_') || 'none';

    let activeProblems;
    const now = Date.now();
    const cached = activeProblemsCache.get(batchKey);
    if (cached && (now - cached.timestamp) < ACTIVE_PROBLEMS_TTL_MS) {
      activeProblems = cached.data;
    } else {
      activeProblems = await Leetcode.find({
        batchId: { $in: batchIds },
        deadline: { $gt: new Date() }
      })
        .populate('clusterId', 'name color isDeleted')
        .sort({ createdAt: -1 })
        .lean();
      activeProblemsCache.set(batchKey, { data: activeProblems, timestamp: now });
    }

    // Fetch student's submissions, approved cluster enrollments & shift memberships in parallel
    const problemIds = activeProblems.map(p => p._id);
    const [submissions, enrollments, memberships] = await Promise.all([
      LeetcodeSubmission.find({
        studentId: req.user._id,
        problemId: { $in: problemIds }
      }).lean(),
      Enrollment.find({ studentId: req.user._id, status: 'approved' })
        .populate('clusterId', 'name workloadType')
        .select('batchId clusterId clusterNameSnapshot')
        .lean(),
      ClusterMembership.find({ studentId: req.user._id }).select('batchId clusterId joinedAt leftAt shiftReason').lean()
    ]);

    const tierByBatch = new Map(
      enrollments.map(e => [normalizeIdStr(e.batchId), resolveClusterTier(e.clusterId || e.clusterNameSnapshot || '')])
    );

    const submittedProblemIds = submissions.map(s => s.problemId.toString());
    const visibleActiveProblems = filterTasksForStudentClusters({
      tasks: activeProblems,
      enrollments,
      memberships,
      submittedTaskIds: submittedProblemIds
    });

    // Map to include status and lock/obfuscation metadata
    const nowDate = new Date();
    const result = visibleActiveProblems.map(p => {
      const isLocked = p.scheduledAt && new Date(p.scheduledAt) > nowDate;
      const effectiveRewardDeadline = p.rewardDeadline || p.deadline;
      const studentTier = tierByBatch.get(normalizeIdStr(p.batchId)) || 'other';
      return {
        ...p,
        rewardDeadline: effectiveRewardDeadline,
        isRewardOpen: !isLocked && nowDate <= new Date(effectiveRewardDeadline),
        isSubmitted: submittedProblemIds.includes(p._id.toString()),
        isOptionalForStudent: Boolean(p.optionalForClusterB && studentTier === 'B'),
        isLocked,
        problemLink: isLocked ? '#' : p.problemLink
      };
    });

    res.json(result);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Submit a leetcode solution
// @route   POST /api/leetcode/:id/submit
// @access  Private (Student)
const submitSolution = async (req, res) => {
  try {
    const problemId = req.params.id;
    const { solutionLink } = req.body;

    const problem = await Leetcode.findById(problemId);
    if (!problem) {
      return res.status(404).json({ message: 'Problem not found' });
    }

    const now = new Date();
    const windowStatus = evaluateLeetcodeSubmissionWindow({ problem, now });
    if (!windowStatus.canSubmit) {
      return res.status(400).json({ message: windowStatus.reason });
    }

    // Check if already submitted
    const existingSubmission = await LeetcodeSubmission.findOne({
      problemId,
      studentId: req.user._id
    });

    if (existingSubmission) {
      existingSubmission.solutionLink = solutionLink;
      await existingSubmission.save();
      return res.json({
        ...existingSubmission.toObject(),
        rewardEarned: Boolean(existingSubmission.rewardEligible),
        coinsEarned: existingSubmission.coinsAwarded || 0,
        xpEarned: existingSubmission.xpAwarded || 0,
        rewardDeadline: windowStatus.rewardDeadline,
        isUpdate: true
      });
    }

    // Create new submission
    const submission = await LeetcodeSubmission.create({
      problemId,
      studentId: req.user._id,
      solutionLink,
      rewardEligible: windowStatus.rewardEligible,
      coinsAwarded: 0,
      xpAwarded: 0
    });

    // Increment user streak with every problem solved
    const user = await User.findById(req.user._id);

    user.leetcodeStreak = (user.leetcodeStreak || 0) + 1;

    // Compute exact total submissions from DB to prevent out-of-sync errors
    const totalSubmissions = await LeetcodeSubmission.countDocuments({ studentId: req.user._id });
    user.totalLeetcodeSubmissions = totalSubmissions;
    user.totalProblemsSolved = totalSubmissions;

    // Coding streak tracking (always updated within 24h submission window)
    const { isSameDay, isYesterday, awardCoinsWithCap, awardXPWithCap, checkAndAwardBadges, checkAndAwardStreakMilestones } = require('../utils/gamification');
    const GamificationEvent = require('../models/GamificationEvent');

    const prevSolvedDate = user.lastSolvedDate || user.lastLeetcodeSubmissionDate;
    if (!isSameDay(prevSolvedDate, now)) {
      let preserveOptionalGap = false;
      if (prevSolvedDate && !isYesterday(prevSolvedDate)) {
        const stuEnrollments = await Enrollment.find({ studentId: req.user._id, status: 'approved' })
          .populate('clusterId', 'name workloadType')
          .select('batchId clusterId clusterNameSnapshot')
          .lean();
        const batchIds = stuEnrollments.map(e => e.batchId).filter(Boolean);
        const tierByBatchMap = new Map(
          stuEnrollments.map(e => [normalizeIdStr(e.batchId), resolveClusterTier(e.clusterId || e.clusterNameSnapshot || '')])
        );
        const [gapProblems, stuSubIds] = await Promise.all([
          batchIds.length > 0
            ? Leetcode.find({
                batchId: { $in: batchIds },
                deadline: { $gt: new Date(prevSolvedDate), $lt: now }
              }).populate('clusterId', 'name workloadType').select('_id batchId clusterId clusterNameSnapshot deadline optionalForClusterB').lean()
            : Promise.resolve([]),
          LeetcodeSubmission.distinct('problemId', { studentId: req.user._id })
        ]);
        preserveOptionalGap = shouldPreserveCodingStreakAcrossGap({
          prevSolvedDate,
          now,
          expiredProblems: gapProblems,
          submittedProblemIds: stuSubIds,
          tierByBatchMap
        });
      }

      if (prevSolvedDate && (isYesterday(prevSolvedDate) || preserveOptionalGap)) {
        user.codingStreak = (user.codingStreak || 0) + 1;
      } else {
        user.codingStreak = 1;
      }
      if (user.codingStreak > (user.maxCodingStreak || 0)) {
        user.maxCodingStreak = user.codingStreak;
      }
    }
    user.lastSolvedDate = now;
    user.lastLeetcodeSubmissionDate = now;

    // Coins (+40) & XP (+100) only awarded before the Coins & XP deadline
    let coinsGiven = 0;
    let xpResult = { actual: 0 };
    if (windowStatus.rewardEligible) {
      coinsGiven = awardCoinsWithCap(user, 40, 'LeetCode solution');
      xpResult = awardXPWithCap(user, 100, 'LeetCode solution');
    }

    // Check coding streak milestones & badges
    checkAndAwardStreakMilestones(user);
    checkAndAwardBadges(user);

    submission.coinsAwarded = coinsGiven;
    submission.xpAwarded = xpResult.actual;

    await Promise.all([user.save(), submission.save()]);

    // Audit log when Coins or XP were earned
    if (coinsGiven > 0 || xpResult.actual > 0) {
      await GamificationEvent.create({
        userId: user._id,
        eventType: 'coding_reward',
        coinsChange: coinsGiven,
        xpChange: xpResult.actual,
        reason: 'Solved LeetCode problem before reward deadline',
        metadata: { problemId, codingStreak: user.codingStreak }
      });
    }

    try {
      const { invalidateStudentAnalyticsCache, invalidateLeaderboardCache } = require('./analyticsController');
      invalidateStudentAnalyticsCache(req.user._id);
      invalidateLeaderboardCache(problem.batchId);
    } catch {}

    res.status(201).json({
      submission,
      rewardEarned: windowStatus.rewardEligible,
      coinsEarned: coinsGiven,
      xpEarned: xpResult.actual,
      rewardDeadline: windowStatus.rewardDeadline,
      user: {
        leetcodeStreak: user.leetcodeStreak,
        codingStreak: user.codingStreak,
        totalLeetcodeSubmissions: user.totalLeetcodeSubmissions,
        coins: user.coins,
        xp: user.xp,
        level: user.level
      }
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get all past problems for a batch (optionally filtered by clusterId)
// @route   GET /api/leetcode/batch/:batchId
// @access  Private
const getBatchProblems = async (req, res) => {
  try {
    let query = { batchId: req.params.batchId };
    if (req.query.clusterId && req.query.clusterId !== 'all') {
      if (req.query.clusterId === 'batch' || req.query.clusterId === 'unassigned') {
        query.clusterId = null;
      } else {
        query.clusterId = req.query.clusterId;
      }
    }

    let problems = await Leetcode.find(query)
      .populate('clusterId', 'name color isDeleted')
      .sort({ createdAt: -1 })
      .lean();
    
    if (req.user.role !== 'admin' && req.user.role !== 'mentor') {
      const [enrollments, memberships, subs] = await Promise.all([
        Enrollment.find({ studentId: req.user._id, batchId: req.params.batchId, status: 'approved' }).select('batchId clusterId').lean(),
        ClusterMembership.find({ studentId: req.user._id, batchId: req.params.batchId }).select('batchId clusterId joinedAt leftAt shiftReason').lean(),
        LeetcodeSubmission.find({ studentId: req.user._id, problemId: { $in: problems.map(p => p._id) } }).select('problemId').lean()
      ]);
      problems = filterTasksForStudentClusters({
        tasks: problems,
        enrollments,
        memberships,
        submittedTaskIds: subs.map(s => s.problemId)
      });
      const processed = problems.map(p => {
        const isLocked = p.scheduledAt && new Date(p.scheduledAt) > new Date();
        return {
          ...p,
          isLocked,
          problemLink: isLocked ? '#' : p.problemLink
        };
      });
      return res.json(processed);
    }
    
    res.json(problems);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get complete leetcode history for student (cluster-scoped with submitted history preserved)
// @route   GET /api/leetcode/history
// @access  Private (Student)
const getStudentLeetcodeHistory = async (req, res) => {
  try {
    const [enrollments, memberships] = await Promise.all([
      Enrollment.find({ studentId: req.user._id, status: 'approved' })
        .populate('clusterId', 'name workloadType')
        .select('batchId clusterId clusterNameSnapshot')
        .lean(),
      ClusterMembership.find({ studentId: req.user._id }).select('batchId clusterId joinedAt leftAt shiftReason').lean()
    ]);
    const batchIds = enrollments.map(e => e.batchId);
    const activeClusterByBatch = new Map(
      enrollments.map(e => [normalizeIdStr(e.batchId), normalizeIdStr(e.clusterId)])
    );
    const activeTierByBatch = new Map(
      enrollments.map(e => [normalizeIdStr(e.batchId), resolveClusterTier(e.clusterId || e.clusterNameSnapshot || '')])
    );

    // Find all problems for the student's batches (including scheduled ones)
    const rawProblems = await Leetcode.find({
      batchId: { $in: batchIds }
    })
      .populate('clusterId', 'name color isDeleted')
      .sort({ createdAt: -1 })
      .lean();

    // Find all submissions by this student
    const rawProblemIds = rawProblems.map(p => p._id);
    const submissions = await LeetcodeSubmission.find({
      studentId: req.user._id,
      problemId: { $in: rawProblemIds }
    }).lean();

    const submissionsMap = {};
    submissions.forEach(s => {
      submissionsMap[s.problemId.toString()] = s;
    });

    const problems = filterTasksForStudentClusters({
      tasks: rawProblems,
      enrollments,
      memberships,
      submittedTaskIds: submissions.map(s => s.problemId)
    });

    const now = new Date();
    const result = problems.map(p => {
      const isLocked = p.scheduledAt && new Date(p.scheduledAt) > now;
      const effectiveRewardDeadline = p.rewardDeadline || p.deadline;
      const sub = submissionsMap[p._id.toString()] || null;
      const pBatchStr = normalizeIdStr(p.batchId);
      const pClusterStr = normalizeIdStr(p.clusterId);
      const curClusterStr = activeClusterByBatch.get(pBatchStr) || '';
      const savedFromPreviousCluster = Boolean(
        pClusterStr &&
        pClusterStr !== curClusterStr &&
        sub
      );

      return {
        ...p,
        rewardDeadline: effectiveRewardDeadline,
        isRewardOpen: !isLocked && now <= new Date(effectiveRewardDeadline),
        isSubmitted: Boolean(sub),
        isOptionalForStudent: Boolean(p.optionalForClusterB && (activeTierByBatch.get(pBatchStr) || 'other') === 'B'),
        solutionLink: sub ? sub.solutionLink : null,
        coinsAwarded: sub ? (sub.coinsAwarded || 0) : 0,
        xpAwarded: sub ? (sub.xpAwarded || 0) : 0,
        rewardEligible: sub ? Boolean(sub.rewardEligible) : false,
        savedFromPreviousCluster,
        isLocked,
        problemLink: isLocked ? '#' : p.problemLink
      };
    });

    res.json(result);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update a LeetCode problem
// @route   PUT /api/leetcode/:id
// @access  Private/Admin
const updateProblem = async (req, res) => {
  try {
    const {
      title,
      problemLink,
      scheduledAt,
      rewardDeadline: rawRewardDeadline,
      clusterId: rawClusterId,
      optionalForClusterB: rawOptionalForClusterB
    } = req.body;
    
    const problem = await Leetcode.findById(req.params.id);
    if (!problem) {
      return res.status(404).json({ message: 'Problem not found' });
    }

    let nextClusterId = problem.clusterId;
    let nextClusterSnapshot = problem.clusterNameSnapshot || '';
    if (rawClusterId !== undefined) {
      const resolved = await resolveClusterAssignment(problem.batchId, rawClusterId);
      nextClusterId = resolved.clusterId;
      nextClusterSnapshot = resolved.clusterNameSnapshot;
    }

    // Check for duplicates if title, problemLink, or clusterId are modified
    if (problemLink !== undefined || title !== undefined || rawClusterId !== undefined) {
      const checkTitle = title !== undefined ? title : problem.title;
      const checkLink = problemLink !== undefined ? problemLink : problem.problemLink;
      const dupQuery = nextClusterId
        ? { batchId: problem.batchId, _id: { $ne: problem._id }, $or: [{ clusterId: nextClusterId }, { clusterId: null }] }
        : { batchId: problem.batchId, _id: { $ne: problem._id }, clusterId: null };
      const existingProblems = await Leetcode.find(dupQuery);
      
      if (checkLink) {
        const normalizedNewLink = normalizeUrl(checkLink);
        const hasDuplicateLink = existingProblems.some(p => normalizeUrl(p.problemLink) === normalizedNewLink);
        if (hasDuplicateLink) {
          return res.status(400).json({ message: 'This LeetCode problem link has already been assigned in that scope.' });
        }
      }
      
      if (checkTitle) {
        const hasDuplicateTitle = existingProblems.some(p => p.title.trim().toLowerCase() === checkTitle.trim().toLowerCase());
        if (hasDuplicateTitle) {
          return res.status(400).json({ message: 'A LeetCode problem with this title has already been assigned in that scope.' });
        }
      }
    }

    if (title !== undefined) problem.title = title;
    if (problemLink !== undefined) problem.problemLink = problemLink;
    if (rawClusterId !== undefined) {
      problem.clusterId = nextClusterId;
      problem.clusterNameSnapshot = nextClusterSnapshot;
    }
    if (rawOptionalForClusterB !== undefined || rawClusterId !== undefined) {
      const targetClusterId = rawClusterId !== undefined ? nextClusterId : problem.clusterId;
      const targetSnapshot = rawClusterId !== undefined ? nextClusterSnapshot : (problem.clusterNameSnapshot || '');
      const allowOptionalB = !targetClusterId || resolveClusterTier(targetSnapshot) === 'B';
      const nextOpt = rawOptionalForClusterB !== undefined ? Boolean(rawOptionalForClusterB) : Boolean(problem.optionalForClusterB);
      problem.optionalForClusterB = allowOptionalB ? nextOpt : false;
    }
    
    if (scheduledAt !== undefined || rawRewardDeadline !== undefined) {
      const prevSchedMs = problem.scheduledAt ? new Date(problem.scheduledAt).getTime() : null;
      const nextSchedMs = scheduledAt !== undefined
        ? (scheduledAt ? new Date(scheduledAt).getTime() : null)
        : prevSchedMs;
      const scheduleChangedToValue = Boolean(scheduledAt && nextSchedMs !== prevSchedMs);
      const baseNow = scheduledAt !== undefined
        ? new Date()
        : (problem.createdAt || new Date(new Date(problem.deadline).getTime() - 24 * 60 * 60 * 1000));
      const {
        scheduledAt: resolvedScheduledAt,
        deadline,
        rewardDeadline
      } = computeLeetcodeDeadlines({
        scheduledAt: scheduledAt !== undefined ? scheduledAt : problem.scheduledAt,
        rewardDeadline: rawRewardDeadline !== undefined
          ? rawRewardDeadline
          : (scheduledAt !== undefined ? null : problem.rewardDeadline),
        now: baseNow,
        requireFutureSchedule: scheduleChangedToValue
      });
      problem.scheduledAt = resolvedScheduledAt;
      problem.deadline = deadline;
      problem.rewardDeadline = rewardDeadline;
    }

    await problem.save();
    await problem.populate('clusterId', 'name color isDeleted');
    invalidateLeetcodeActiveCache();
    res.json(problem);
  } catch (error) {
    res.status(error.statusCode || 400).json({ message: error.message });
  }
};

// @desc    Delete a LeetCode problem
// @route   DELETE /api/leetcode/:id
// @access  Private/Admin
const deleteProblem = async (req, res) => {
  try {
    const problem = await Leetcode.findById(req.params.id);
    if (!problem) {
      return res.status(404).json({ message: 'Problem not found' });
    }
    await problem.deleteOne();
    invalidateLeetcodeActiveCache();
    res.json({ message: 'Problem removed' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

module.exports = {
  allocateProblem,
  getActiveProblems,
  submitSolution,
  getBatchProblems,
  getStudentLeetcodeHistory,
  updateProblem,
  deleteProblem
};
