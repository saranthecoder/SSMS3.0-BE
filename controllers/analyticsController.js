const User = require('../models/User');
const Batch = require('../models/Batch');
const Task = require('../models/Task');
const Submission = require('../models/Submission');
const Grade = require('../models/Grade');
const Enrollment = require('../models/Enrollment');
const Message = require('../models/Message');
const Leave = require('../models/Leave');
const Attendance = require('../models/Attendance');
const StudentAccessLog = require('../models/StudentAccessLog');
const ClusterMembership = require('../models/ClusterMembership');
const ClusterRequest = require('../models/ClusterRequest');
const {
  filterTasksForStudentClusters,
  resolveClusterIdForDate,
  buildClusterKey,
  normalizeIdStr,
  isBatchMentorOrAdmin
} = require('../utils/clusterHelper');
const { loadStudentAllocationVisibilityContext } = require('../utils/allocationQueryHelper');
const { isWorkloadCategoryExcludedForStudent } = require('../utils/studentWorkloadHelper');

const appendWorkloadAndClusterNotifications = async ({
  notifications = [],
  studentId,
  unlockedTasksList = [],
  completedTaskIdsSet = new Set(),
  enrollments = [],
  allocations = []
}) => {
  try {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000);
    const resolvedRequests = await ClusterRequest.find({
      studentId,
      status: { $in: ['approved', 'rejected'] },
      reviewedAt: { $gte: sevenDaysAgo }
    })
      .populate('targetClusterId', 'name workloadType')
      .sort({ reviewedAt: -1 })
      .limit(5)
      .lean();

    for (const cr of resolvedRequests) {
      const isChange = cr.requestType === 'preference_update' || cr.requestType === 'shift';
      const pct = cr.approvedPreferences?.workloadPercent || cr.requestedPreferences?.workloadPercent || 100;
      const clusterName = cr.targetClusterNameSnapshot || cr.targetClusterId?.name || 'Cluster';
      if (cr.status === 'approved') {
        notifications.push({
          id: 'cr_app_' + cr._id,
          type: 'grade',
          title: isChange ? 'Preference Change Approved' : 'Workload Preferences Approved',
          message: isChange
            ? `${clusterName} update (${pct}% workload) approved${cr.effectiveFromDateStr ? `, effective ${cr.effectiveFromDateStr}` : ''}.`
            : `${clusterName} preferences (${pct}% workload) approved.`,
          time: cr.reviewedAt || cr.updatedAt
        });
      } else {
        notifications.push({
          id: 'cr_rej_' + cr._id,
          type: 'warning',
          title: 'Workload Preferences Rejected',
          message: cr.reviewNote
            ? `Your ${clusterName} request was rejected: ${cr.reviewNote}`
            : `Your ${clusterName} preference request was rejected.`,
          time: cr.reviewedAt || cr.updatedAt
        });
      }
    }

    // Weekly workload allocation summary notifications (grouped by publicationId + weekKey)
    const allocGroups = new Map();
    for (const alloc of allocations || []) {
      if (!alloc || alloc.status === 'removed') continue;
      const key = `${alloc.publicationId || alloc.weekKey}`;
      if (!allocGroups.has(key)) {
        allocGroups.set(key, {
          key,
          weekRange: alloc.weekStartDate && alloc.weekEndDate ? `${alloc.weekStartDate} → ${alloc.weekEndDate}` : alloc.weekKey,
          count: 0,
          at: alloc.allocatedAt || alloc.createdAt || new Date()
        });
      }
      allocGroups.get(key).count += 1;
    }
    for (const grp of allocGroups.values()) {
      if (new Date() - new Date(grp.at) < 7 * 24 * 3600 * 1000) {
        notifications.push({
          id: 'wa_' + grp.key,
          type: 'task',
          title: 'Weekly Workload Allocated',
          message: `${grp.count} personalized Cluster B task${grp.count === 1 ? '' : 's'} allocated for ${grp.weekRange}.`,
          time: grp.at
        });
      }
    }

    // Deadline reminders for pending tasks due within next 24h (strictly skipping excluded categories)
    const prefByBatch = new Map();
    for (const enr of enrollments || []) {
      const bIdStr = normalizeIdStr(enr.batchId);
      if (bIdStr) prefByBatch.set(bIdStr, enr.clusterPreferences || {});
    }
    const nowMs = Date.now();
    const next24hMs = nowMs + 24 * 3600 * 1000;
    for (const t of unlockedTasksList || []) {
      const tid = normalizeIdStr(t._id);
      if (!tid || completedTaskIdsSet.has(tid) || !t.dueDate) continue;
      const prefs = prefByBatch.get(normalizeIdStr(t.batchId)) || {};
      if (isWorkloadCategoryExcludedForStudent(t.workloadCategory, prefs)) continue;
      const dueMs = new Date(t.dueDate).getTime();
      if (dueMs > nowMs && dueMs <= next24hMs) {
        const hrsLeft = Math.max(1, Math.ceil((dueMs - nowMs) / 3600000));
        notifications.push({
          id: 'dl_' + tid,
          type: 'warning',
          title: 'Deadline Reminder',
          message: `"${t.title || 'Task'}" is due in ${hrsLeft} hour${hrsLeft === 1 ? '' : 's'}.`,
          time: new Date(nowMs - 1000),
          taskId: t._id,
          taskTitle: t.title
        });
      }
    }
  } catch {}
};
const {
  resolveBatchLeaderboardMode,
  computeLeaderboardEntries,
  aggregateVisibleMockData,
  aggregateVisibleMockScores,
  computeClusterLeaderboardEntries
} = require('../utils/leaderboardHelper');

const getISTDateStr = (date = new Date()) => {
  const istTime = new Date(date.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const year = istTime.getFullYear();
  const month = String(istTime.getMonth() + 1).padStart(2, '0');
  const day = String(istTime.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

// In-memory cache for leaderboard computations to avoid heavy database queries on every page/dashboard load.
// Schema: { [batchId]: { leaderboard: [...], timestamp: number } }
const leaderboardCache = {};
const CACHE_TTL_MS = 180000; // 3 minutes Cache TTL
const leaderboardInFlight = new Map();

const getLeaderboardData = async (batchId) => {
  const now = Date.now();
  if (leaderboardCache[batchId] && (now - leaderboardCache[batchId].timestamp) < CACHE_TTL_MS) {
    return leaderboardCache[batchId].leaderboard;
  }

  const batchKey = batchId ? batchId.toString() : 'global';
  if (leaderboardInFlight.has(batchKey)) {
    return leaderboardInFlight.get(batchKey);
  }

  const computePromise = (async () => {
    try {
      const MockDrive = require('../models/MockDrive');
      const MockDriveScore = require('../models/MockDriveScore');

      const [enrollments, mockDrives] = await Promise.all([
        Enrollment.find({ batchId, status: 'approved' })
          .populate('studentId', 'name profileImage leetcodeStreak equippedAvatar badges currentTitle profileBorder currentTheme currentNamecolor equippedPet equippedEffect coins level')
          .populate('clusterId', 'name color isDeleted')
          .lean(),
        MockDrive.find({ batchId, hideFromLeaderboard: { $ne: true } })
          .select('_id title maxMarks testType date createdAt hideFromLeaderboard')
          .sort({ date: 1, createdAt: 1 })
          .lean()
      ]);

      // Main Leaderboard: unified across all clusters, ranked strictly by visible Mock Drive marks
      const leaderboardMode = 'mock_drive_only';
      const mockDriveIds = mockDrives.map(md => md._id);

      const mockDriveScores = mockDriveIds.length > 0
        ? await MockDriveScore.find({ mockDriveId: { $in: mockDriveIds } })
            .select('studentId mockDriveId totalMarks percentage attended')
            .lean()
        : [];

      const {
        totals: studentMockScores,
        byDriveByStudent: studentDriveScores,
        visibleDrives,
        totalMaxMockMarks
      } = aggregateVisibleMockData({ mockDrives, mockDriveScores });

      const leaderboard = computeLeaderboardEntries({
        enrollments,
        studentTaskScores: {},
        studentMockScores,
        studentDriveScores,
        mockDrives: visibleDrives,
        totalMaxMockMarks,
        leaderboardMode
      });

      leaderboardCache[batchId] = {
        leaderboard,
        mockDrives: visibleDrives,
        totalMaxMockMarks,
        timestamp: Date.now()
      };

      return leaderboard;
    } finally {
      leaderboardInFlight.delete(batchKey);
    }
  })();

  leaderboardInFlight.set(batchKey, computePromise);
  return computePromise;
};

const { getApprovedBatchIds } = require('../utils/studentBatchCache');
const { computeStudentAttendanceStats } = require('../utils/studentAttendanceStats');

// In-memory cache for student analytics & cluster leaderboard to avoid heavy queries.
const studentAnalyticsCache = {};
const clusterLeaderboardCache = {};
const clusterLeaderboardInFlight = new Map();
const STUDENT_ANALYTICS_CACHE_TTL_MS = 30000; // 30s Cache TTL for fast responsiveness

const invalidateLeaderboardCache = (batchId = null) => {
  if (batchId) {
    const bKey = batchId.toString();
    delete leaderboardCache[bKey];
    Object.keys(clusterLeaderboardCache).forEach(k => {
      if (k.startsWith(`${bKey}_`)) delete clusterLeaderboardCache[k];
    });
  } else {
    Object.keys(leaderboardCache).forEach(k => delete leaderboardCache[k]);
    Object.keys(clusterLeaderboardCache).forEach(k => delete clusterLeaderboardCache[k]);
  }
};

const formatLeaveRangeLabel = (leave) => {
  if (!leave) return '';
  if (leave.leaveType === 'multiple_days' && leave.startDate && leave.endDate) {
    return `${leave.startDate} to ${leave.endDate}`;
  }
  if (leave.leaveType === 'hours' && leave.startDate) {
    const timeRange = (leave.startTime && leave.endTime) ? ` (${leave.startTime} - ${leave.endTime})` : '';
    return `${leave.startDate}${timeRange}`;
  }
  return leave.startDate || leave.date || '';
};

const invalidateStudentAnalyticsCache = (studentId = null) => {
  if (studentId) {
    const sId = studentId.toString();
    delete studentAnalyticsCache[`${sId}_mini`];
    delete studentAnalyticsCache[`${sId}_full`];
  } else {
    Object.keys(studentAnalyticsCache).forEach(k => delete studentAnalyticsCache[k]);
  }
};

// @desc    Get student performance analytics
// @route   GET /api/analytics/student/:studentId
// @access  Private
const getStudentAnalytics = async (req, res) => {
  try {
    const studentId = req.params.studentId;

    if (req.user.role === 'student' && req.user._id.toString() !== studentId) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    const isMini = req.query.mini === 'true';
    const bypassCache = req.query.refresh === '1' || req.query.refresh === 'true';
    const cacheKey = `${studentId}_${isMini ? 'mini' : 'full'}`;
    const now = Date.now();
    if (!bypassCache && studentAnalyticsCache[cacheKey] && (now - studentAnalyticsCache[cacheKey].timestamp) < STUDENT_ANALYTICS_CACHE_TTL_MS) {
      return res.json(studentAnalyticsCache[cacheKey].data);
    }

    if (isMini) {
      const miniEnrollments = await Enrollment.find({ studentId, status: 'approved' })
        .populate('clusterId', 'name color workloadType isDeleted')
        .select('batchId clusterId clusterNameSnapshot clusterAssignedAt clusterPreferences')
        .lean();
      const rawBatchIds = miniEnrollments.map(e => e.batchId).filter(Boolean);
      const existingBatches = await Batch.find({ _id: { $in: rawBatchIds } }).select('_id').lean();
      const batchIds = existingBatches.map(b => b._id);

      const [
        rawUnlockedTasksList,
        submissions,
        recentMessagesCount,
        rawNewTasks,
        leaveUpdates,
        memberships,
        allocationCtx
      ] = await Promise.all([
        Task.find({
          batchId: { $in: batchIds },
          status: { $ne: 'draft' },
          $or: [
            { scheduledAt: { $exists: false } },
            { scheduledAt: null },
            { scheduledAt: { $lte: new Date() } }
          ]
        }).select('_id title batchId clusterId workloadCategory dueDate scheduledAt createdAt').lean(),
        Submission.find({ studentId }).select('_id taskId status createdAt updatedAt').lean(),
        Message.countDocuments({
          createdAt: { $gte: new Date(Date.now() - 7 * 24 * 3600 * 1000) },
          readBy: { $ne: studentId },
          senderId: { $ne: studentId },
          $or: [
            { recipientId: studentId },
            { batchId: { $in: batchIds }, recipientId: null }
          ]
        }),
        Task.find({
          batchId: { $in: batchIds },
          status: { $ne: 'draft' },
          $or: [
            { scheduledAt: { $exists: false } },
            { scheduledAt: null },
            { scheduledAt: { $lte: new Date() } }
          ]
        }).sort({ createdAt: -1 }).limit(15).select('_id title batchId clusterId dueDate scheduledAt createdAt').lean(),
        Leave.find({ studentId, status: { $ne: 'pending' } }).sort({ updatedAt: -1 }).limit(3).select('date startDate endDate leaveType startTime endTime reason status updatedAt').lean(),
        ClusterMembership.find({ studentId }).select('batchId clusterId joinedAt leftAt shiftReason').lean(),
        loadStudentAllocationVisibilityContext({ studentId, batchIds })
      ]);

      const submittedTaskIds = submissions.map(s => s.taskId);
      const unlockedTasksList = filterTasksForStudentClusters({
        tasks: rawUnlockedTasksList,
        enrollments: miniEnrollments,
        memberships,
        submittedTaskIds,
        studentTaskAllocations: allocationCtx.studentTaskAllocations,
        managedTaskIdsByBatch: allocationCtx.managedTaskIdsByBatch
      });
      const newTasks = filterTasksForStudentClusters({
        tasks: rawNewTasks,
        enrollments: miniEnrollments,
        memberships,
        submittedTaskIds,
        studentTaskAllocations: allocationCtx.studentTaskAllocations,
        managedTaskIdsByBatch: allocationCtx.managedTaskIdsByBatch
      }).slice(0, 5);

      const unlockedTaskIdsSet = new Set(unlockedTasksList.map(t => t._id.toString()));
      const completedTaskIdsSet = new Set(
        submissions
          .filter(s => s.taskId && s.status !== 'resubmit' && unlockedTaskIdsSet.has(s.taskId.toString()))
          .map(s => s.taskId.toString())
      );
      const miniTotalTasks = unlockedTasksList.length;
      const miniCompletedTasks = completedTaskIdsSet.size;

      // Fetch 5 latest grades
      const latestGrades = await Grade.find({ submissionId: { $in: submissions.map(s => s._id) } })
        .sort({ reviewedAt: -1, createdAt: -1 })
        .limit(5)
        .lean();

      // Look up taskId/title for latestGrades submissions
      const gradeSubIds = latestGrades.map(g => g.submissionId);
      const gradeSubmissions = await Submission.find({ _id: { $in: gradeSubIds } })
        .populate('taskId', 'title maxMarks')
        .lean();
      const gradeSubMap = {};
      gradeSubmissions.forEach(s => {
        gradeSubMap[s._id.toString()] = s;
      });

      let notifications = [];
      newTasks.forEach(t => {
        notifications.push({
          id: 'nt_' + t._id,
          type: 'task',
          title: 'New Task Assigned',
          message: t.title,
          time: t.createdAt,
          taskId: t._id,
          taskTitle: t.title
        });
      });

      latestGrades.forEach(g => {
        const sub = gradeSubMap[g.submissionId.toString()];
        notifications.push({
          id: 'ng_' + g._id,
          type: 'grade',
          title: `Task Graded: ${g.marksObtained}/${sub?.taskId?.maxMarks || 100}`,
          message: g.feedback || 'Review completed',
          time: g.reviewedAt || g.createdAt,
          submissionId: g.submissionId,
          taskId: sub?.taskId?._id || sub?.taskId,
          taskTitle: sub?.taskId?.title || ''
        });
      });

      const resubmitSubmissions = submissions.filter(s => s.status === 'resubmit').slice(0, 5);
      const resubmitSubIds = resubmitSubmissions.map(s => s._id);
      const resubmitSubmissionsPopulated = await Submission.find({ _id: { $in: resubmitSubIds } })
        .populate('taskId', 'title')
        .lean();
      const resubmitMap = {};
      resubmitSubmissionsPopulated.forEach(s => {
        resubmitMap[s._id.toString()] = s;
      });

      resubmitSubmissions.forEach(s => {
        const fullSub = resubmitMap[s._id.toString()];
        notifications.push({
          id: 'rs_' + s._id,
          type: 'warning',
          title: 'Re-submission Requested',
          message: `Admin requested re-submission for: ${fullSub?.taskId?.title || 'Task'}`,
          time: s.updatedAt || s.createdAt,
          submissionId: s._id,
          taskId: fullSub?.taskId?._id || fullSub?.taskId,
          taskTitle: fullSub?.taskId?.title || ''
        });
      });

      leaveUpdates.forEach(l => {
        if (new Date() - new Date(l.updatedAt) < 7 * 24 * 60 * 60 * 1000) {
          const dateLabel = formatLeaveRangeLabel(l);
          notifications.push({
            id: 'nl_' + l._id,
            type: l.status === 'approved' ? 'grade' : 'warning',
            title: `Leave Request ${l.status.charAt(0).toUpperCase() + l.status.slice(1)}`,
            message: dateLabel ? `Your leave for ${dateLabel} was ${l.status}.` : `Your leave request was ${l.status}.`,
            time: l.updatedAt
          });
        }
      });

      await appendWorkloadAndClusterNotifications({
        notifications,
        studentId,
        unlockedTasksList,
        completedTaskIdsSet,
        enrollments: miniEnrollments,
        allocations: allocationCtx.studentTaskAllocations
      });

      // 2.5 Fetch recent gamification reward events for student notifications
      try {
        const GamificationEvent = require('../models/GamificationEvent');
        const recentEvents = await GamificationEvent.find({
          userId: studentId,
          eventType: { $in: ['coins_earned', 'badge_unlocked', 'level_up'] }
        })
        .sort({ createdAt: -1 })
        .limit(5)
        .lean();

        recentEvents.forEach(ev => {
          notifications.push({
            id: 'ge_' + ev._id,
            type: ev.eventType === 'level_up' ? 'grade' : 'task',
            title: ev.eventType === 'level_up' 
              ? 'Level Up! 🎉' 
              : ev.eventType === 'badge_unlocked' 
                ? 'New Achievement! 🏆' 
                : `Received +${ev.coinsChange} Coins 🪙`,
            message: ev.reason,
            time: ev.createdAt
          });
        });
      } catch (gemErr) {
        console.error('Error adding gamification events to student notifications:', gemErr);
      }

      notifications = Array.from(new Map(notifications.map(n => [n.id, n])).values());
      notifications.sort((a, b) => new Date(b.time) - new Date(a.time));
      notifications = notifications.slice(0, 10);

      const miniPayload = {
        pendingTasks: Math.max(0, miniTotalTasks - miniCompletedTasks),
        recentChats: recentMessagesCount,
        notifications
      };

      studentAnalyticsCache[cacheKey] = {
        data: miniPayload,
        timestamp: now
      };

      return res.json(miniPayload);
    }

    // Get all enrollments for student and filter out orphaned batch references
    const rawEnrollments = await Enrollment.find({ studentId, status: 'approved' })
      .populate('batchId')
      .populate('clusterId', 'name color workloadType isDeleted')
      .lean();
    const enrollments = rawEnrollments.filter(e => e.batchId && e.batchId._id);
    const primaryEnrollment = enrollments.find(e => e.batchId.status === 'Active') || enrollments[0] || null;
    const primaryBatch = primaryEnrollment ? primaryEnrollment.batchId : null;
    const batchIds = enrollments.map(e => e.batchId._id);

    // Run first batch of queries in parallel
    const [
      rawUnlockedTasksList,
      submissions,
      recentMessagesList,
      allStudentEnrollments,
      pendingLeavesCount,
      latestLeave,
      leaveUpdates,
      memberships,
      allocationCtx
    ] = await Promise.all([
      Task.find({
        batchId: { $in: batchIds },
        status: { $ne: 'draft' },
        $or: [
          { scheduledAt: { $exists: false } },
          { scheduledAt: null },
          { scheduledAt: { $lte: new Date() } }
        ]
      }).select('_id title batchId clusterId workloadCategory dueDate scheduledAt createdAt').sort({ createdAt: -1 }).lean(),
      Submission.find({ studentId }).select('_id taskId status createdAt updatedAt').populate('taskId', 'title maxMarks').lean(),
      Message.find({
        createdAt: { $gte: new Date(Date.now() - 7 * 24 * 3600 * 1000) },
        readBy: { $ne: studentId },
        senderId: { $ne: studentId },
        $or: [
          { recipientId: studentId },
          { batchId: { $in: batchIds }, recipientId: null }
        ]
      }).sort({ createdAt: -1 }).limit(3).populate('senderId', 'name').select('senderId text createdAt').lean(),
      Enrollment.find({ studentId }).select('batchId').lean(),
      Leave.countDocuments({ studentId, status: 'pending' }),
      Leave.findOne({ studentId }).sort({ createdAt: -1 }).select('date startDate endDate leaveType startTime endTime reason status createdAt').lean(),
      Leave.find({ studentId, status: { $ne: 'pending' } }).sort({ updatedAt: -1 }).limit(3).select('date startDate endDate leaveType startTime endTime reason status updatedAt').lean(),
      ClusterMembership.find({ studentId }).select('batchId clusterId joinedAt joinedDateStr leftAt leftDateStr shiftReason').lean(),
      loadStudentAllocationVisibilityContext({ studentId, batchIds })
    ]);

    const rawNewTasks = rawUnlockedTasksList.slice(0, 15);

    const submittedTaskIds = submissions.map(s => s.taskId?._id || s.taskId);
    const unlockedTasksList = filterTasksForStudentClusters({
      tasks: rawUnlockedTasksList,
      enrollments,
      memberships,
      submittedTaskIds,
      studentTaskAllocations: allocationCtx.studentTaskAllocations,
      managedTaskIdsByBatch: allocationCtx.managedTaskIdsByBatch
    });
    const newTasks = filterTasksForStudentClusters({
      tasks: rawNewTasks,
      enrollments,
      memberships,
      submittedTaskIds,
      studentTaskAllocations: allocationCtx.studentTaskAllocations,
      managedTaskIdsByBatch: allocationCtx.managedTaskIdsByBatch
    }).slice(0, 5);

    const unlockedTaskIdsSet = new Set(unlockedTasksList.map(t => t._id.toString()));
    const totalTasks = unlockedTasksList.length;
    const completedTaskIdsSet = new Set(
      submissions
        .filter(s => s.taskId && s.status !== 'resubmit' && unlockedTaskIdsSet.has(s.taskId._id.toString()))
        .map(s => s.taskId._id.toString())
    );
    const completedTasks = completedTaskIdsSet.size;
    const pendingTasks = Math.max(0, totalTasks - completedTasks);
    const taskCompletionRate = totalTasks === 0 ? 0 : Math.round((completedTasks / totalTasks) * 100);
    const recentChats = recentMessagesList.length;

    const myBatchesCount = enrollments.length;
    const activeBatchesList = enrollments.map(e => {
      const cDoc = e.clusterId && typeof e.clusterId === 'object' && !e.clusterId.isDeleted ? e.clusterId : null;
      return {
        _id: e.batchId._id,
        batchName: e.batchId.batchName,
        status: e.batchId.status,
        clusterId: cDoc ? cDoc._id : (normalizeIdStr(e.clusterId) || null),
        clusterName: cDoc ? cDoc.name : (e.clusterNameSnapshot || ''),
        clusterColor: cDoc ? cDoc.color : 'indigo'
      };
    });
    const allStudentBatchIds = allStudentEnrollments.map(e => e.batchId).filter(Boolean);
    const availableBatchesCount = await Batch.countDocuments({
      status: { $in: ['Active', 'Upcoming'] },
      _id: { $nin: allStudentBatchIds }
    });

    // Get grades for these submissionIds (without heavy nested populate!)
    const submissionIds = submissions.map(s => s._id);
    const grades = await Grade.find({ submissionId: { $in: submissionIds } })
      .select('submissionId marksObtained feedback reviewedAt createdAt')
      .lean();

    // Map submissionId to submission object for O(1) lookups
    const submissionMap = {};
    submissions.forEach(s => {
      submissionMap[s._id.toString()] = s;
    });

    let totalMarksObtained = 0;
    let totalMaxMarks = 0;

    grades.forEach(grade => {
      const sub = submissionMap[grade.submissionId.toString()];
      if (sub && sub.taskId) {
        const maxMarks = (sub.taskId.maxMarks && Number(sub.taskId.maxMarks) > 0) ? Number(sub.taskId.maxMarks) : 100;
        totalMarksObtained += (grade.marksObtained || 0);
        totalMaxMarks += maxMarks;
      }
    });

    const averageScore = totalMaxMarks === 0 ? 0 : Math.round((totalMarksObtained / totalMaxMarks) * 100);

    let performanceTrend = 'Needs Improvement';
    if (averageScore >= 80) performanceTrend = 'Improving';
    else if (averageScore >= 60) performanceTrend = 'Stable';

    // Chart Data (Student Performance Trend) - Up to 7 most recent grades normalized to percentage (0-100)
    const sortedGrades = [...grades]
      .filter(g => {
        const sub = submissionMap[g.submissionId.toString()];
        return Boolean(sub && sub.taskId);
      })
      .sort((a, b) => new Date(a.reviewedAt || a.createdAt) - new Date(b.reviewedAt || b.createdAt));
    const recentGrades = sortedGrades.slice(-7);
    
    const chartData = recentGrades.map(g => {
      const sub = submissionMap[g.submissionId.toString()];
      const taskTitle = sub?.taskId?.title || 'Task';
      const maxMarks = (sub?.taskId?.maxMarks && Number(sub.taskId.maxMarks) > 0) ? Number(sub.taskId.maxMarks) : 100;
      const pctScore = Math.min(100, Math.max(0, Math.round(((g.marksObtained || 0) / maxMarks) * 100)));
      return {
        name: taskTitle.length > 15 ? taskTitle.substring(0, 15) + '...' : taskTitle,
        score: pctScore,
        marksObtained: g.marksObtained || 0,
        max: maxMarks
      };
    });

    // Notifications (Recent Activity)
    const latestGrades = [...grades].sort((a, b) => new Date(b.reviewedAt || b.createdAt) - new Date(a.reviewedAt || a.createdAt)).slice(0, 5);
    const resubmitSubmissions = submissions.filter(s => s.status === 'resubmit');

    let notifications = [];
    newTasks.forEach(t => {
      notifications.push({
        id: 'nt_' + t._id,
        type: 'task',
        title: 'New Task Assigned',
        message: t.title,
        time: t.createdAt,
        taskId: t._id,
        taskTitle: t.title
      });
    });
    latestGrades.forEach(g => {
      const sub = submissionMap[g.submissionId.toString()];
      const isSaruAi = String(g.feedback || '').includes('SaRu AI');
      notifications.push({
        id: 'ng_' + g._id,
        type: 'grade',
        title: `${isSaruAi ? 'SaRu AI Grading' : 'Task Graded'}: ${g.marksObtained}/${sub?.taskId?.maxMarks || 100}`,
        message: g.feedback || 'Review completed',
        time: g.reviewedAt || g.createdAt,
        submissionId: g.submissionId,
        taskId: sub?.taskId?._id || sub?.taskId,
        taskTitle: sub?.taskId?.title || ''
      });
    });
    resubmitSubmissions.forEach(s => {
      notifications.push({
        id: 'rs_' + s._id,
        type: 'warning',
        title: 'Re-submission Requested',
        message: `Admin requested re-submission for: ${s.taskId?.title || 'Task'}`,
        time: s.updatedAt || s.createdAt,
        submissionId: s._id,
        taskId: s.taskId?._id || s.taskId,
        taskTitle: s.taskId?.title || ''
      });
    });

    leaveUpdates.forEach(l => {
      if (new Date() - new Date(l.updatedAt) < 7 * 24 * 60 * 60 * 1000) {
        const dateLabel = formatLeaveRangeLabel(l);
        notifications.push({
          id: 'nl_' + l._id,
          type: l.status === 'approved' ? 'grade' : 'warning',
          title: `Leave Request ${l.status.charAt(0).toUpperCase() + l.status.slice(1)}`,
          message: dateLabel ? `Your leave for ${dateLabel} was ${l.status}.` : `Your leave request was ${l.status}.`,
          time: l.updatedAt
        });
      }
    });

    await appendWorkloadAndClusterNotifications({
      notifications,
      studentId,
      unlockedTasksList,
      completedTaskIdsSet,
      enrollments,
      allocations: allocationCtx.studentTaskAllocations
    });

    // Fetch student's leaderboard rank in their primary active batch using cached leaderboard data
    let rank = 'N/A';
    if (primaryBatch) {
      const leaderboard = await getLeaderboardData(primaryBatch._id);
      const studentObj = leaderboard.find(s => s.studentId === studentId.toString());
      if (studentObj) {
        rank = studentObj.rank;
      }
    }

    notifications = Array.from(new Map(notifications.map(n => [n.id, n])).values());
    notifications.sort((a, b) => new Date(b.time) - new Date(a.time));
    notifications = notifications.slice(0, 10);

    // Compute student attendance stats aligned with AttendanceTracker.jsx:
    // covers all batch-tracked dates >= batchStartDate and <= todayIST, including missed days as Absent,
    // evaluated against DailyWorkload dual-mode (On-Site / WFH) thresholds.
    const todayDateStr = getISTDateStr();
    const batchStartDate = primaryBatch?.startDate || null;
    const batchStartStr = batchStartDate ? getISTDateStr(new Date(batchStartDate)) : null;

    const studentAttQuery = { studentId, dateStr: { $lte: todayDateStr } };
    if (batchStartStr) {
      studentAttQuery.dateStr.$gte = batchStartStr;
    }

    let batchStudentIds = [studentId];
    if (primaryBatch) {
      const batchEnrollments = await Enrollment.find({ batchId: primaryBatch._id, status: 'approved' })
        .select('studentId')
        .lean();
      if (batchEnrollments.length > 0) {
        batchStudentIds = batchEnrollments.map(e => e.studentId);
      }
    }

    const batchAttMatch = {
      studentId: { $in: batchStudentIds },
      dateStr: { $lte: todayDateStr }
    };
    if (batchStartStr) {
      batchAttMatch.dateStr.$gte = batchStartStr;
    }

    const DailyWorkload = require('../models/DailyWorkload');
    const dwQuery = primaryBatch ? { batchId: primaryBatch._id, dateStr: batchAttMatch.dateStr } : null;

    const [attendanceLogs, batchDateAgg, dailyWorkloads] = await Promise.all([
      Attendance.find(studentAttQuery)
        .select('dateStr sessionDurationSeconds onsiteDurationSeconds wfhDurationSeconds onsiteMinHours onsiteMaxHours wfhMinHours wfhMaxHours onsiteAllocated wfhAllocated accessType checkInTime lastCheckInTime checkOutTime isActive isLeave leaveHours status manualOverride workHours minRequiredHours maxValidHours')
        .sort({ dateStr: -1, createdAt: -1 })
        .lean(),
      Attendance.aggregate([
        { $match: batchAttMatch },
        {
          $group: {
            _id: '$dateStr',
            onsiteAllocated: { $max: '$onsiteAllocated' },
            wfhAllocated: { $max: '$wfhAllocated' },
            maxOnsiteSecs: { $max: '$onsiteDurationSeconds' },
            maxWfhSecs: { $max: '$wfhDurationSeconds' },
            onsiteMinHours: { $max: '$onsiteMinHours' },
            wfhMinHours: { $max: '$wfhMinHours' },
            onsiteMaxHours: { $max: '$onsiteMaxHours' },
            wfhMaxHours: { $max: '$wfhMaxHours' }
          }
        }
      ]),
      dwQuery ? DailyWorkload.find(dwQuery).sort({ updatedAt: -1 }).lean() : Promise.resolve([])
    ]);

    const dateMetaMap = new Map();
    for (const row of batchDateAgg) {
      if (!row._id) continue;
      dateMetaMap.set(row._id, {
        onsiteAllocated: Boolean(row.onsiteAllocated || (row.maxOnsiteSecs || 0) > 0),
        wfhAllocated: Boolean(row.wfhAllocated || (row.maxWfhSecs || 0) > 0),
        onsiteMinHours: row.onsiteMinHours || 2,
        wfhMinHours: row.wfhMinHours || 3,
        onsiteMaxHours: row.onsiteMaxHours || 10,
        wfhMaxHours: row.wfhMaxHours || 10
      });
    }

    // Group DailyWorkload docs by clusterKey:dateStr so shifted students use historical cluster on each date
    const wlByKeyDate = new Map();
    const wlDatesSet = new Set();
    for (const wl of dailyWorkloads) {
      if (!wl.dateStr) continue;
      wlDatesSet.add(wl.dateStr);
      const cKey = wl.clusterKey || buildClusterKey(wl.clusterId);
      const mapKey = `${cKey}:${wl.dateStr}`;
      if (!wlByKeyDate.has(mapKey)) wlByKeyDate.set(mapKey, wl);
    }

    const primaryClusterDoc = primaryEnrollment?.clusterId && typeof primaryEnrollment.clusterId === 'object' && !primaryEnrollment.clusterId.isDeleted
      ? primaryEnrollment.clusterId
      : null;
    const primaryFallbackClusterId = primaryClusterDoc ? primaryClusterDoc._id : (normalizeIdStr(primaryEnrollment?.clusterId) || null);
    const primaryBatchMemberships = primaryBatch
      ? memberships.filter(m => normalizeIdStr(m.batchId) === normalizeIdStr(primaryBatch._id))
      : [];

    const studentAttDatesSet = new Set(attendanceLogs.map(l => l.dateStr).filter(Boolean));
    for (const dStr of wlDatesSet) {
      const dateClusterId = resolveClusterIdForDate({
        memberships: primaryBatchMemberships,
        fallbackClusterId: primaryFallbackClusterId,
        dateStr: dStr
      });
      const wl = wlByKeyDate.get(`${buildClusterKey(dateClusterId)}:${dStr}`)
        || wlByKeyDate.get(`batch:${dStr}`);
      if (!wl) {
        if (!studentAttDatesSet.has(dStr)) {
          dateMetaMap.delete(dStr);
        }
        continue;
      }
      const existing = dateMetaMap.get(dStr) || {};
      dateMetaMap.set(dStr, {
        _fromWorkload: true,
        onsiteAllocated: Boolean(wl.onsiteAllocated || existing.onsiteAllocated),
        wfhAllocated: Boolean(wl.wfhAllocated || existing.wfhAllocated),
        onsiteMinHours: wl.onsiteMinHours || existing.onsiteMinHours || 2,
        wfhMinHours: wl.wfhMinHours || existing.wfhMinHours || 3,
        onsiteMaxHours: wl.onsiteMaxHours || existing.onsiteMaxHours || 10,
        wfhMaxHours: wl.wfhMaxHours || existing.wfhMaxHours || 10
      });
    }

    const studentLogsByDate = new Map();
    for (const log of attendanceLogs) {
      if (!log.dateStr || studentLogsByDate.has(log.dateStr)) continue;
      studentLogsByDate.set(log.dateStr, log);
      if (!dateMetaMap.has(log.dateStr)) {
        dateMetaMap.set(log.dateStr, {
          onsiteAllocated: Boolean(log.onsiteAllocated || (log.onsiteDurationSeconds || 0) > 0),
          wfhAllocated: Boolean(log.wfhAllocated || (log.wfhDurationSeconds || 0) > 0),
          onsiteMinHours: log.onsiteMinHours || 2,
          wfhMinHours: log.wfhMinHours || 3,
          onsiteMaxHours: log.onsiteMaxHours || 10,
          wfhMaxHours: log.wfhMaxHours || 10
        });
      }
    }

    const batchDates = Array.from(dateMetaMap.keys()).sort();
    const attendanceStats = computeStudentAttendanceStats({
      batchDates,
      studentLogsByDate,
      dateMetaMap,
      todayStr: todayDateStr
    });

    const activeCluster = primaryClusterDoc
      ? { _id: primaryClusterDoc._id, name: primaryClusterDoc.name, color: primaryClusterDoc.color || 'indigo' }
      : (primaryEnrollment?.clusterNameSnapshot
          ? { _id: primaryFallbackClusterId, name: primaryEnrollment.clusterNameSnapshot, color: 'indigo' }
          : null);

    const payload = {
      totalTasks,
      completedTasks,
      pendingTasks,
      taskCompletionRate,
      averageScore,
      performanceTrend,
      totalGradesReceived: sortedGrades.length,
      chartData,
      notifications,
      recentChats,
      recentMessagesList,
      myBatchesCount,
      availableBatchesCount,
      activeBatchesList,
      activeCluster,
      pendingLeavesCount,
      latestLeave,
      rank,
      attendanceStats
    };

    studentAnalyticsCache[cacheKey] = {
      data: payload,
      timestamp: now
    };

    res.json(payload);

  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// In-memory cache for admin dashboard stats
const adminStatsCache = {};
const ADMIN_STATS_CACHE_TTL_MS = 30000; // 30 seconds Cache TTL

const invalidateAdminDashboardCache = () => {
  Object.keys(adminStatsCache).forEach(k => delete adminStatsCache[k]);
};

const getAdminDashboardStats = async (req, res) => {
  try {
    const { timeframe = 'daily', batchId, refresh } = req.query;

    const cacheKey = `${timeframe}_${batchId || 'all'}_${req.user.role}_${req.user._id}`;
    const now = Date.now();
    if (refresh === 'true') {
      delete adminStatsCache[cacheKey];
    }

    if (adminStatsCache[cacheKey] && (now - adminStatsCache[cacheKey].timestamp) < ADMIN_STATS_CACHE_TTL_MS) {
      return res.status(200).json(adminStatsCache[cacheKey].data);
    }

    let startDate;
    if (timeframe === 'daily') {
      startDate = new Date();
      startDate.setDate(startDate.getDate() - 6);
      startDate.setHours(0, 0, 0, 0);
    } else if (timeframe === 'weekly') {
      startDate = new Date();
      startDate.setDate(startDate.getDate() - 27);
      startDate.setHours(0, 0, 0, 0);
    } else if (timeframe === 'monthly') {
      startDate = new Date();
      startDate.setMonth(startDate.getMonth() - 11);
      startDate.setDate(1);
      startDate.setHours(0, 0, 0, 0);
    } else if (timeframe === 'yearly') {
      startDate = new Date();
      startDate.setFullYear(startDate.getFullYear() - 4);
      startDate.setMonth(0, 1);
      startDate.setHours(0, 0, 0, 0);
    }

    let targetBatchIds = null;

    if (req.user.role === 'mentor') {
      const mentorBatches = await Batch.find({ mentorId: req.user._id }).select('_id').lean();
      const mentorBatchIds = mentorBatches.map(b => b._id);
      if (batchId && batchId !== 'all') {
        targetBatchIds = [batchId];
      } else {
        targetBatchIds = mentorBatchIds;
      }
    } else if (batchId && batchId !== 'all') {
      targetBatchIds = [batchId];
    }

    let taskFilter = { status: { $ne: 'draft' } };
    let studentFilter = { role: 'student' };
    let batchFilter = {};

    if (targetBatchIds) {
      batchFilter._id = { $in: targetBatchIds };
      taskFilter.batchId = { $in: targetBatchIds };
      
      const enrollments = await Enrollment.find({ 
        batchId: { $in: targetBatchIds }, 
        status: { $regex: /^approved$/i } 
      }).select('studentId').lean();
      const batchStudentIds = enrollments.map(e => e.studentId);
      studentFilter._id = { $in: batchStudentIds };
    }

    const tasksInScope = await Task.find(taskFilter).select('_id').lean();
    const taskIdsInScope = tasksInScope.map(t => t._id);

    let submissionFilter = {};
    if (targetBatchIds) {
      submissionFilter.taskId = { $in: taskIdsInScope };
    }

    const scopedSubmissions = await Submission.find(submissionFilter).select('_id').lean();
    const submissionIdsInScope = scopedSubmissions.map(s => s._id);

    let gradeFilter = {};
    if (targetBatchIds) {
      gradeFilter.submissionId = { $in: submissionIdsInScope };
    }

    let recentSubmissionFilter = {
      $or: [
        { submittedAt: { $gte: startDate } },
        { createdAt: { $gte: startDate } }
      ]
    };
    if (targetBatchIds) {
      recentSubmissionFilter.taskId = { $in: taskIdsInScope };
    }

    let leaveFilter = { status: 'pending' };
    let attendanceFilter = {
      dateStr: getISTDateStr(),
      isActive: true
    };
    if (targetBatchIds) {
      const enrollments = await Enrollment.find({ 
        batchId: { $in: targetBatchIds }, 
        status: { $regex: /^approved$/i } 
      }).select('studentId').lean();
      const studentIds = enrollments.map(e => e.studentId);
      leaveFilter.studentId = { $in: studentIds };
      attendanceFilter.studentId = { $in: studentIds };
    }

    const ClusterRequest = require('../models/ClusterRequest');
    const clusterReqScope = {
      status: 'pending',
      ...(targetBatchIds ? { batchId: { $in: targetBatchIds } } : {})
    };

    const [
      totalStudents,
      totalBatches,
      totalTasks,
      totalSubmissions,
      totalGrades,
      recentSubmissions,
      latestTasks,
      latestSubs,
      pendingLeaves,
      pendingEnrollmentsCount,
      pendingEnrollments,
      todayAttendance,
      pendingClusterRequestsCount,
      pendingClusterRequests
    ] = await Promise.all([
      User.countDocuments(studentFilter),
      Batch.countDocuments(batchFilter),
      Task.countDocuments(taskFilter),
      Submission.countDocuments(submissionFilter),
      Grade.countDocuments(gradeFilter),
      Submission.find(recentSubmissionFilter).select('submittedAt createdAt').lean(),
      Task.find(taskFilter).sort({ createdAt: -1 }).limit(5).populate('batchId', 'batchName').select('title batchId createdAt').lean(),
      Submission.find(submissionFilter).sort({ submittedAt: -1 }).limit(5).populate('studentId', 'name').populate('taskId', 'title').select('studentId taskId submittedAt createdAt').lean(),
      Leave.find(leaveFilter).sort({ createdAt: -1 }).limit(3).populate('studentId', 'name').select('studentId date reason createdAt').lean(),
      Enrollment.countDocuments({ status: 'pending', ...(targetBatchIds ? { batchId: { $in: targetBatchIds } } : {}) }),
      Enrollment.find({ status: 'pending', ...(targetBatchIds ? { batchId: { $in: targetBatchIds } } : {}) }).sort({ createdAt: -1 }).limit(3).populate('studentId', 'name').populate('batchId', 'batchName').select('studentId batchId status createdAt').lean(),
      Attendance.find(attendanceFilter)
      .populate('studentId', 'name rollNumber profileImage')
      .sort({ lastCheckInTime: -1 })
      .limit(3)
      .lean(),
      ClusterRequest.countDocuments(clusterReqScope),
      ClusterRequest.find(clusterReqScope)
        .sort({ createdAt: -1 })
        .limit(3)
        .populate('studentId', 'name')
        .populate('batchId', 'batchName')
        .select('studentId batchId requestType fromClusterNameSnapshot targetClusterNameSnapshot createdAt')
        .lean()
    ]);

    const pendingReviews = Math.max(0, totalSubmissions - totalGrades);

    const chartData = [];
    if (timeframe === 'daily') {
      for (let i = 0; i < 7; i++) {
        const d = new Date(startDate);
        d.setDate(d.getDate() + i);
        const dateString = d.toLocaleDateString('en-US', { weekday: 'short' });
        
        const count = recentSubmissions.filter(s => {
          const sDate = new Date(s.submittedAt || s.createdAt);
          return sDate.getDate() === d.getDate() && sDate.getMonth() === d.getMonth();
        }).length;
        
        chartData.push({ name: dateString, submissions: count });
      }
    } else if (timeframe === 'weekly') {
      for (let i = 0; i < 4; i++) {
        const dStart = new Date(startDate);
        dStart.setDate(dStart.getDate() + (i * 7));
        const dEnd = new Date(dStart);
        dEnd.setDate(dEnd.getDate() + 6);
        
        const count = recentSubmissions.filter(s => {
          const sDate = new Date(s.submittedAt || s.createdAt);
          return sDate >= dStart && sDate <= dEnd;
        }).length;
        
        chartData.push({ name: `Week ${i + 1}`, submissions: count });
      }
    } else if (timeframe === 'monthly') {
      for (let i = 0; i < 12; i++) {
        const d = new Date(startDate);
        d.setMonth(d.getMonth() + i);
        const monthString = d.toLocaleDateString('en-US', { month: 'short' });
        
        const count = recentSubmissions.filter(s => {
          const sDate = new Date(s.submittedAt || s.createdAt);
          return sDate.getMonth() === d.getMonth() && sDate.getFullYear() === d.getFullYear();
        }).length;
        
        chartData.push({ name: monthString, submissions: count });
      }
    } else if (timeframe === 'yearly') {
      for (let i = 0; i < 5; i++) {
        const year = startDate.getFullYear() + i;
        
        const count = recentSubmissions.filter(s => {
          const sDate = new Date(s.submittedAt || s.createdAt);
          return sDate.getFullYear() === year;
        }).length;
        
        chartData.push({ name: String(year), submissions: count });
      }
    }

    let notifications = [];
    latestTasks.forEach(t => {
      notifications.push({
        id: 't_' + t._id,
        type: 'task',
        title: `New Task Created`,
        message: `"${t.title}" assigned to ${t.batchId?.batchName || 'a batch'}`,
        time: t.createdAt,
        taskId: t._id,
        taskTitle: t.title,
        batchId: t.batchId?._id || t.batchId
      });
    });
    latestSubs.forEach(s => {
      notifications.push({
        id: 's_' + s._id,
        type: 'submission',
        title: `New Submission`,
        message: `${s.studentId?.name || 'A student'} submitted "${s.taskId?.title || 'a task'}"`,
        time: s.submittedAt || s.createdAt,
        submissionId: s._id,
        taskId: s.taskId?._id || s.taskId,
        taskTitle: s.taskId?.title || '',
        studentName: s.studentId?.name || '',
        batchId: s.taskId?.batchId || s.studentId?.batchId
      });
    });
    
    pendingLeaves.forEach(l => {
      notifications.push({
        id: 'pl_' + l._id,
        type: 'leave',
        title: 'Leave Request Pending',
        message: `${l.studentId?.name || 'A student'} requested leave for ${new Date(l.date).toLocaleDateString()}`,
        time: l.createdAt,
        leaveId: l._id,
        studentName: l.studentId?.name
      });
    });

    pendingEnrollments.forEach(e => {
      notifications.push({
        id: 'jr_' + e._id,
        type: 'enrollment',
        title: 'New Batch Join Request',
        message: `${e.studentId?.name || 'A student'} requested to join ${e.batchId?.batchName || 'a batch'}`,
        time: e.createdAt,
        enrollmentId: e._id,
        batchId: e.batchId?._id || e.batchId,
        studentName: e.studentId?.name
      });
    });

    (pendingClusterRequests || []).forEach(cr => {
      notifications.push({
        id: 'cr_' + cr._id,
        type: 'cluster_request',
        title: cr.requestType === 'shift' ? 'Cluster Shift Request' : 'Cluster Join Request',
        message: cr.requestType === 'shift'
          ? `${cr.studentId?.name || 'A student'} requested shift (${cr.fromClusterNameSnapshot || 'Current'} → ${cr.targetClusterNameSnapshot})`
          : `${cr.studentId?.name || 'A student'} requested to join ${cr.targetClusterNameSnapshot}`,
        time: cr.createdAt,
        clusterRequestId: cr._id,
        batchId: cr.batchId?._id || cr.batchId,
        studentName: cr.studentId?.name
      });
    });

    notifications = Array.from(new Map(notifications.map(n => [n.id, n])).values());
    notifications.sort((a, b) => new Date(b.time) - new Date(a.time));
    notifications = notifications.slice(0, 10);

    // Unread recent messages count for admin/mentor badge:
    // Only count messages specifically directed to or visible to this user
    let recentChats = 0;
    try {
      const Message = require('../models/Message');
      const Batch = require('../models/Batch');
      const ChatGroup = require('../models/ChatGroup');

      const userId = req.user._id;
      const isAdmin = req.user.role === 'admin';

      let batchIds = [];
      let groupIds = [];

      if (isAdmin) {
        const allBatches = await Batch.find({ status: { $in: ['Active', 'Upcoming'] } }).select('_id').lean();
        batchIds = allBatches.map(b => b._id);
        const allGroups = await ChatGroup.find({ isArchived: { $ne: true } }).select('_id').lean();
        groupIds = allGroups.map(g => g._id);
      } else {
        const mentorBatches = await Batch.find({
          $or: [{ mentorId: userId }, { assignedMentors: userId }, { creatorId: userId }]
        }).select('_id').lean();
        batchIds = mentorBatches.map(b => b._id);

        const memberGroups = await ChatGroup.find({
          $or: [
            { 'members.user': userId },
            { isBatchCommon: true, batchId: { $in: batchIds } }
          ],
          isArchived: { $ne: true }
        }).select('_id').lean();
        groupIds = memberGroups.map(g => g._id);
      }

      const userChatOrConditions = [{ recipientId: userId }];
      if (groupIds.length > 0) userChatOrConditions.push({ groupId: { $in: groupIds } });
      if (batchIds.length > 0) userChatOrConditions.push({ batchId: { $in: batchIds }, recipientId: null });

      recentChats = await Message.countDocuments({
        createdAt: { $gte: new Date(Date.now() - 7 * 24 * 3600 * 1000) },
        readBy: { $ne: userId },
        senderId: { $ne: userId },
        $or: userChatOrConditions
      });
    } catch (msgErr) {
      console.warn('Error counting recent chats for dashboard:', msgErr.message);
    }

    let pendingDisciplinaryAppealsCount = 0;
    try {
      const DisciplinaryAppeal = require('../models/DisciplinaryAppeal');
      if (req.user.role === 'mentor' && scopedBatchIds && scopedBatchIds.length > 0) {
        pendingDisciplinaryAppealsCount = await DisciplinaryAppeal.countDocuments({
          status: 'pending',
          batchId: { $in: scopedBatchIds }
        });
      } else {
        pendingDisciplinaryAppealsCount = await DisciplinaryAppeal.countDocuments({ status: 'pending' });
      }
    } catch {}

    const payload = {
      totalStudents,
      totalBatches,
      totalTasks,
      pendingReviews,
      completedReviews: totalGrades,
      chartData,
      notifications,
      pendingLeavesCount: pendingLeaves.length,
      pendingDisciplinaryAppealsCount,
      joinRequestsCount: pendingEnrollmentsCount,
      pendingClusterRequestsCount: pendingClusterRequestsCount || 0,
      todayAttendance,
      recentChats
    };

    adminStatsCache[cacheKey] = {
      data: payload,
      timestamp: now
    };

    res.json(payload);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getBatchAnalytics = async (req, res) => {
  try {
    const batchId = req.params.batchId;

    const [enrollmentsCount, tasks] = await Promise.all([
      Enrollment.countDocuments({ batchId, status: 'approved' }),
      Task.find({ batchId, status: { $ne: 'draft' } }).select('_id').lean()
    ]);

    const taskIds = tasks.map(t => t._id);

    const submissions = await Submission.find({ taskId: { $in: taskIds } }).select('_id').lean();
    const submissionIds = submissions.map(s => s._id);

    const gradesCount = await Grade.countDocuments({ submissionId: { $in: submissionIds } });

    res.json({
      totalStudentsEnrolled: enrollmentsCount,
      totalTasksAssigned: taskIds.length,
      totalSubmissionsReceived: submissionIds.length,
      totalSubmissionsGraded: gradesCount
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getLeaderboard = async (req, res) => {
  try {
    const batchId = req.params.batchId || req.query.batchId;
    if (req.query.refresh === 'true' && batchId) {
      delete leaderboardCache[batchId];
    }
    const leaderboard = await getLeaderboardData(batchId);
    if (req.query.includeDrives === 'true') {
      return res.json({
        entries: leaderboard,
        mockDrives: leaderboardCache[batchId]?.mockDrives || [],
        totalMaxMockMarks: leaderboardCache[batchId]?.totalMaxMockMarks || 0
      });
    }
    res.json(leaderboard);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get Cluster-specific Leaderboard (Tasks + LeetCode + XP for cluster members only)
// @route   GET /api/analytics/cluster-leaderboard/:batchId
// @access  Private
const getClusterLeaderboard = async (req, res) => {
  try {
    const batchId = req.params.batchId || req.query.batchId;
    if (!batchId) {
      return res.status(400).json({ message: 'Batch ID is required.' });
    }

    const Cluster = require('../models/Cluster');
    const Leetcode = require('../models/Leetcode');
    const LeetcodeSubmission = require('../models/LeetcodeSubmission');

    const [clusters, enrollments] = await Promise.all([
      Cluster.find({ batchId, isDeleted: false }).select('_id name color').sort({ createdAt: 1 }).lean(),
      Enrollment.find({ batchId, status: 'approved' })
        .populate('studentId', 'name profileImage leetcodeStreak totalLeetcodeSubmissions points equippedAvatar badges currentTitle profileBorder currentTheme currentNamecolor equippedPet equippedEffect coins level')
        .populate('clusterId', 'name color isDeleted')
        .lean()
    ]);

    const normalizedClusters = clusters.map(c => ({
      _id: String(c._id),
      name: c.name,
      color: c.color || 'indigo'
    }));

    let targetClusterId = null;
    let isUnassignedStudent = false;

    if (req.user?.role === 'student') {
      const myEnr = enrollments.find(e => normalizeIdStr(e.studentId) === String(req.user._id));
      const myClusterDoc = myEnr?.clusterId && typeof myEnr.clusterId === 'object' && !myEnr.clusterId.isDeleted
        ? myEnr.clusterId
        : null;
      const myCid = myClusterDoc ? String(myClusterDoc._id) : normalizeIdStr(myEnr?.clusterId);
      if (!myCid) {
        isUnassignedStudent = true;
      } else {
        targetClusterId = myCid;
      }
    } else {
      const requestedCid = normalizeIdStr(req.query.clusterId);
      const validRequested = requestedCid && normalizedClusters.some(c => c._id === requestedCid);
      targetClusterId = validRequested
        ? requestedCid
        : (normalizedClusters[0]?._id || null);
    }

    const targetClusterMeta = targetClusterId
      ? (normalizedClusters.find(c => c._id === targetClusterId) || null)
      : null;

    if (!targetClusterId) {
      return res.json({
        batchId,
        clusterId: null,
        clusterName: '',
        clusterColor: 'indigo',
        isUnassignedStudent,
        clusters: req.user?.role === 'student' ? [] : normalizedClusters,
        entries: []
      });
    }

    const cacheKey = `${batchId}_${targetClusterId}`;
    const forceRefresh = req.query.refresh === 'true';
    const now = Date.now();

    if (!forceRefresh && clusterLeaderboardCache[cacheKey] && (now - clusterLeaderboardCache[cacheKey].timestamp) < CACHE_TTL_MS) {
      const cached = clusterLeaderboardCache[cacheKey];
      return res.json({
        batchId,
        clusterId: targetClusterId,
        clusterName: targetClusterMeta?.name || cached.clusterName || '',
        clusterColor: targetClusterMeta?.color || cached.clusterColor || 'indigo',
        isUnassignedStudent: false,
        clusters: req.user?.role === 'student' ? (targetClusterMeta ? [targetClusterMeta] : []) : normalizedClusters,
        entries: cached.entries
      });
    }

    let entries;
    if (!forceRefresh && clusterLeaderboardInFlight.has(cacheKey)) {
      entries = await clusterLeaderboardInFlight.get(cacheKey);
    } else {
      const computePromise = (async () => {
        try {
          const clusterMemberIds = enrollments
            .filter(e => {
              const cDoc = e.clusterId && typeof e.clusterId === 'object' && !e.clusterId.isDeleted ? e.clusterId : null;
              const cid = cDoc ? String(cDoc._id) : normalizeIdStr(e.clusterId);
              return cid === targetClusterId;
            })
            .map(e => e.studentId?._id)
            .filter(Boolean);

          const [tasks, leetcodeProblems] = await Promise.all([
            Task.find({
              batchId,
              status: { $ne: 'draft' },
              $and: [
                { $or: [{ clusterId: null }, { clusterId: { $exists: false } }, { clusterId: targetClusterId }] },
                { $or: [{ scheduledAt: { $exists: false } }, { scheduledAt: null }, { scheduledAt: { $lte: new Date() } }] }
              ]
            }).select('_id').lean(),
            Leetcode.find({
              batchId,
              $or: [{ clusterId: null }, { clusterId: { $exists: false } }, { clusterId: targetClusterId }]
            }).select('_id').lean()
          ]);

          const taskIds = tasks.map(t => t._id);
          const problemIds = leetcodeProblems.map(p => p._id);

          const [submissions, lcCountsAgg] = await Promise.all([
            taskIds.length > 0 && clusterMemberIds.length > 0
              ? Submission.find({ taskId: { $in: taskIds }, studentId: { $in: clusterMemberIds } }).select('_id studentId').lean()
              : Promise.resolve([]),
            problemIds.length > 0 && clusterMemberIds.length > 0
              ? LeetcodeSubmission.aggregate([
                  { $match: { problemId: { $in: problemIds }, studentId: { $in: clusterMemberIds } } },
                  { $group: { _id: '$studentId', count: { $sum: 1 } } }
                ])
              : Promise.resolve([])
          ]);

          const submissionIds = submissions.map(s => s._id);
          const grades = submissionIds.length > 0
            ? await Grade.find({ submissionId: { $in: submissionIds } }).select('submissionId marksObtained').lean()
            : [];

          const gradeMap = new Map();
          for (const g of grades) {
            if (g.submissionId) gradeMap.set(String(g.submissionId), Number(g.marksObtained || 0));
          }

          const studentTaskScores = {};
          for (const sub of submissions) {
            if (!sub.studentId) continue;
            const sId = String(sub.studentId);
            studentTaskScores[sId] = (studentTaskScores[sId] || 0) + (gradeMap.get(String(sub._id)) || 0);
          }

          const studentLeetcodeCounts = {};
          for (const row of lcCountsAgg) {
            if (row._id) studentLeetcodeCounts[String(row._id)] = Number(row.count || 0);
          }

          const computed = computeClusterLeaderboardEntries({
            enrollments,
            studentTaskScores,
            studentLeetcodeCounts,
            targetClusterId
          });

          clusterLeaderboardCache[cacheKey] = {
            entries: computed,
            clusterName: targetClusterMeta?.name || computed[0]?.clusterName || '',
            clusterColor: targetClusterMeta?.color || computed[0]?.clusterColor || 'indigo',
            timestamp: Date.now()
          };
          return computed;
        } finally {
          clusterLeaderboardInFlight.delete(cacheKey);
        }
      })();

      clusterLeaderboardInFlight.set(cacheKey, computePromise);
      entries = await computePromise;
    }

    res.json({
      batchId,
      clusterId: targetClusterId,
      clusterName: targetClusterMeta?.name || entries[0]?.clusterName || '',
      clusterColor: targetClusterMeta?.color || entries[0]?.clusterColor || 'indigo',
      isUnassignedStudent: false,
      clusters: req.user?.role === 'student' ? (targetClusterMeta ? [targetClusterMeta] : []) : normalizedClusters,
      entries
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Reset batch leaderboard to rank strictly by Mock Drive marks only
// @route   POST /api/analytics/leaderboard/:batchId/reset
// @access  Private (Mentor/Admin)
const resetBatchLeaderboard = async (req, res) => {
  try {
    const { batchId } = req.params;
    const { mode = 'mock_drive_only' } = req.body || {};
    const safeMode = mode === 'combined' ? 'combined' : 'mock_drive_only';

    const batch = await Batch.findById(batchId);
    if (!batch) {
      return res.status(404).json({ message: 'Batch not found.' });
    }
    if (!isBatchMentorOrAdmin(req.user, batch)) {
      return res.status(403).json({ message: 'Not authorized to reset this batch leaderboard.' });
    }

    batch.leaderboardMode = safeMode;
    batch.leaderboardResetAt = new Date();
    await batch.save();

    delete leaderboardCache[batchId];
    const leaderboard = await getLeaderboardData(batchId);
    res.json({
      success: true,
      batchName: batch.batchName,
      leaderboardMode: safeMode,
      leaderboard
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getActivityLogs = async (req, res) => {
  try {
    const [
      submissions,
      attendance,
      leaves,
      enrollments,
      grades,
      tasks,
      accessLogs
    ] = await Promise.all([
      Submission.find().sort({ createdAt: -1 }).limit(50).populate('studentId', 'name rollNumber').populate('taskId', 'title').lean(),
      Attendance.find().sort({ createdAt: -1 }).limit(50).populate('studentId', 'name rollNumber').lean(),
      Leave.find().sort({ createdAt: -1 }).limit(30).populate('studentId', 'name rollNumber').lean(),
      Enrollment.find().sort({ createdAt: -1 }).limit(30).populate('studentId', 'name rollNumber').populate('batchId', 'batchName').lean(),
      Grade.find().sort({ createdAt: -1 }).limit(50).populate('reviewedBy', 'name').populate({
        path: 'submissionId',
        populate: [
          { path: 'studentId', select: 'name rollNumber' },
          { path: 'taskId', select: 'title' }
        ]
      }).lean(),
      Task.find({ status: { $ne: 'draft' } }).sort({ createdAt: -1 }).limit(30).populate('batchId', 'batchName').lean(),
      StudentAccessLog.find().sort({ createdAt: -1 }).limit(30).lean()
    ]);

    const logs = [];

    submissions.forEach(sub => {
      logs.push({
        id: 'sub_' + sub._id,
        timestamp: sub.submittedAt || sub.createdAt,
        type: 'SUBMISSION',
        studentName: sub.studentId?.name || 'A Student',
        rollNumber: sub.studentId?.rollNumber || '',
        message: `${sub.studentId?.name || 'A Student'} submitted "${sub.taskId?.title || 'a task'}"`,
        icon: 'file'
      });
    });

    attendance.forEach(att => {
      if (att.checkInTime) {
        logs.push({
          id: 'in_' + att._id,
          timestamp: att.checkInTime,
          type: 'CHECK IN',
          studentName: att.studentId?.name || 'A Student',
          rollNumber: att.studentId?.rollNumber || '',
          message: `${att.studentId?.name || 'A Student'} checked in`,
          icon: 'checkin'
        });
      }
      if (att.checkOutTime) {
        logs.push({
          id: 'out_' + att._id,
          timestamp: att.checkOutTime,
          type: 'CHECK OUT',
          studentName: att.studentId?.name || 'A Student',
          rollNumber: att.studentId?.rollNumber || '',
          message: `${att.studentId?.name || 'A Student'} checked out`,
          icon: 'checkout'
        });
      }
    });

    leaves.forEach(leave => {
      logs.push({
        id: 'leave_' + leave._id,
        timestamp: leave.createdAt,
        type: 'LEAVE REQUEST',
        studentName: leave.studentId?.name || 'A Student',
        rollNumber: leave.studentId?.rollNumber || '',
        message: `${leave.studentId?.name || 'A Student'} requested leave for ${new Date(leave.date).toLocaleDateString()}`,
        icon: 'leave'
      });
    });

    enrollments.forEach(enr => {
      logs.push({
        id: 'enroll_' + enr._id,
        timestamp: enr.createdAt,
        type: 'JOIN REQUEST',
        studentName: enr.studentId?.name || 'A Student',
        rollNumber: enr.studentId?.rollNumber || '',
        message: `${enr.studentId?.name || 'A Student'} requested to join "${enr.batchId?.batchName || 'a batch'}"`,
        icon: 'join'
      });
    });

    grades.forEach(grade => {
      logs.push({
        id: 'grade_' + grade._id,
        timestamp: grade.reviewedAt || grade.createdAt,
        type: 'GRADING',
        studentName: grade.submissionId?.studentId?.name || 'A Student',
        rollNumber: grade.submissionId?.studentId?.rollNumber || '',
        message: `${grade.reviewedBy?.name || 'Faculty'} graded "${grade.submissionId?.taskId?.title || 'a task'}" (Score: ${grade.marksObtained})`,
        icon: 'grade'
      });
    });

    tasks.forEach(task => {
      logs.push({
        id: 'task_' + task._id,
        timestamp: task.createdAt,
        type: 'TASK CREATED',
        studentName: 'Admin',
        rollNumber: '',
        message: `Admin assigned new task "${task.title}" to batch "${task.batchId?.batchName || 'a batch'}"`,
        icon: 'task'
      });
    });

    accessLogs.forEach(acc => {
      const isRestore = acc.action === 'restore';
      logs.push({
        id: 'access_' + acc._id,
        timestamp: acc.createdAt,
        type: isRestore ? 'ACCESS RESTORED' : 'ACCESS RESTRICTION',
        studentName: acc.studentName || 'Student',
        rollNumber: acc.studentRollNumber || '',
        message: isRestore
          ? `${acc.performedByName} restored panel access for ${acc.studentName}`
          : `${acc.performedByName} ${acc.action === 'block' ? 'blocked' : `suspended (${acc.durationHours || 24}h)`} ${acc.studentName}${acc.reason ? `: "${acc.reason}"` : ''}`,
        icon: isRestore ? 'access_restore' : 'access_block'
      });
    });

    // Sort by timestamp descending
    logs.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

    res.json(logs.slice(0, 100));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const isStudentRankOne = async (studentId) => {
  try {
    const enrollments = await Enrollment.find({ studentId, status: 'approved' }).lean();
    for (const e of enrollments) {
      const leaderboard = await getLeaderboardData(e.batchId);
      const studentObj = leaderboard.find(s => s.studentId === studentId.toString());
      if (studentObj && studentObj.rank === 1 && studentObj.overallScore > 0) {
        return true;
      }
    }
    return false;
  } catch (error) {
    console.error('Error in isStudentRankOne:', error);
    return false;
  }
};

module.exports = {
  getStudentAnalytics,
  getAdminDashboardStats,
  getBatchAnalytics,
  getLeaderboard,
  getClusterLeaderboard,
  resetBatchLeaderboard,
  getActivityLogs,
  getLeaderboardData,
  isStudentRankOne,
  invalidateStudentAnalyticsCache,
  invalidateLeaderboardCache,
  invalidateAdminDashboardCache
};
