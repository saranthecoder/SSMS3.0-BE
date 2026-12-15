const {
  normalizeIdStr,
  resolveClusterTier,
  resolveStudentClusterApplicationStatus
} = require('./clusterHelper');
const { formatClusterBTaskTitle } = require('./saruWorkloadEngine');

const EXCLUDED_CATEGORY_PREF_MAP = Object.freeze({
  daily_wfh: 'excludeDailyWfhWorkload',
  sunday_workload: 'excludeSundayWorkload',
  festival_holiday: 'excludeFestivalWorkload'
});

/**
 * Checks whether a task's workloadCategory is explicitly excluded by the student's approved Cluster B preferences.
 * Regular classroom tasks can NEVER be excluded.
 */
const isWorkloadCategoryExcludedForStudent = (workloadCategory, preferences = {}) => {
  if (!workloadCategory || workloadCategory === 'regular_classroom') return false;
  const prefFlag = EXCLUDED_CATEGORY_PREF_MAP[workloadCategory];
  return prefFlag ? Boolean(preferences?.[prefFlag]) : false;
};

/**
 * Builds the personalized Phase 9 "My Weekly Workload" & "My Workload Preferences" payload
 * exclusively for approved Cluster B students. Returns { isClusterB: false } for Cluster A / other clusters
 * so Cluster A students maintain the existing SSMS experience unchanged.
 */
const buildClusterBStudentWeeklySummary = ({
  enrollment,
  batchDoc = null,
  clusterDoc = null,
  weekStartDate = '',
  weekEndDate = '',
  weekKey = '',
  weekAllocations = [],
  submissions = [],
  grades = [],
  clusterRequests = [],
  now = new Date()
} = {}) => {
  const activeClusterDoc = clusterDoc && !clusterDoc.isDeleted ? clusterDoc : null;
  const tier = activeClusterDoc
    ? resolveClusterTier(activeClusterDoc)
    : resolveClusterTier(enrollment?.clusterNameSnapshot || '');

  if (tier !== 'B') {
    return {
      isClusterB: false,
      clusterTier: tier
    };
  }

  const prefs = enrollment?.clusterPreferences || {};
  const approvedPercent = [25, 50, 75, 100].includes(Number(prefs.workloadPercent))
    ? Number(prefs.workloadPercent)
    : 100;

  const approvedPreferences = {
    workloadPercent: approvedPercent,
    excludeSundayWorkload: Boolean(prefs.excludeSundayWorkload),
    excludeFestivalWorkload: Boolean(prefs.excludeFestivalWorkload),
    excludeDailyWfhWorkload: Boolean(prefs.excludeDailyWfhWorkload),
    effectiveFromDateStr: prefs.effectiveFromDateStr || '',
    approvedAt: prefs.approvedAt || enrollment?.clusterAssignedAt || null
  };

  const appStatus = resolveStudentClusterApplicationStatus({
    currentCluster: activeClusterDoc || { _id: enrollment?.clusterId, name: enrollment?.clusterNameSnapshot || 'Cluster B' },
    requests: clusterRequests
  });

  const subByTaskMap = new Map();
  for (const s of submissions || []) {
    if (!s || !s.taskId) continue;
    const tid = normalizeIdStr(s.taskId);
    if (tid) subByTaskMap.set(tid, s);
  }

  const gradeBySubMap = new Map();
  for (const g of grades || []) {
    if (!g || !g.submissionId) continue;
    gradeBySubMap.set(normalizeIdStr(g.submissionId), g);
  }

  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();

  const categoryCounts = {
    regular_classroom: { allocated: 0, completed: 0, pending: 0, excluded: false },
    daily_wfh: { allocated: 0, completed: 0, pending: 0, excluded: approvedPreferences.excludeDailyWfhWorkload },
    sunday_workload: { allocated: 0, completed: 0, pending: 0, excluded: approvedPreferences.excludeSundayWorkload },
    festival_holiday: { allocated: 0, completed: 0, pending: 0, excluded: approvedPreferences.excludeFestivalWorkload }
  };

  const tasks = [];
  const completedTasks = [];
  const pendingTasks = [];
  const seenTaskIds = new Set();

  for (const alloc of weekAllocations || []) {
    if (!alloc || alloc.status !== 'active' || !alloc.taskId) continue;
    const taskObj = typeof alloc.taskId === 'object' ? alloc.taskId : { _id: alloc.taskId };
    const tidStr = normalizeIdStr(taskObj._id);
    if (!tidStr || seenTaskIds.has(tidStr)) continue;
    seenTaskIds.add(tidStr);

    const wCat = alloc.workloadCategory || taskObj.workloadCategory || 'regular_classroom';
    const sub = subByTaskMap.get(tidStr) || null;
    const isCompleted = Boolean(sub && sub.status !== 'resubmit');

    // Guard: Do NOT display excluded workload categories as missing or overdue!
    const isExcludedCat = isWorkloadCategoryExcludedForStudent(wCat, approvedPreferences);
    if (isExcludedCat && !isCompleted) {
      continue;
    }

    const grade = sub ? (gradeBySubMap.get(normalizeIdStr(sub._id)) || null) : null;
    const dueDate = alloc.dueDate || taskObj.dueDate || null;
    const scheduledAt = alloc.scheduledAt || taskObj.scheduledAt || null;
    const isLocked = Boolean(scheduledAt && new Date(scheduledAt).getTime() > nowMs);
    const dueMs = dueDate ? new Date(dueDate).getTime() : null;
    const isOverdue = Boolean(!isCompleted && !isExcludedCat && dueMs && dueMs < nowMs);

    if (categoryCounts[wCat]) {
      categoryCounts[wCat].allocated += 1;
      if (isCompleted) categoryCounts[wCat].completed += 1;
      else categoryCounts[wCat].pending += 1;
    }

    const row = {
      taskId: taskObj._id,
      _id: taskObj._id,
      title: alloc.taskTitleSnapshot || formatClusterBTaskTitle(taskObj.title || 'Allocated Task', alloc.approvedWorkloadPercent || 100),
      baseTitle: taskObj.title || 'Allocated Task',
      taskCategory: taskObj.category || alloc.taskCategorySnapshot || 'General',
      workloadCategory: wCat,
      maxMarks: Number(taskObj.maxMarks ?? 10) || 10,
      dueDate,
      scheduledAt,
      isLocked,
      isOptional: Boolean(taskObj.isOptional),
      allocationSource: alloc.allocationSource || 'saru_ai',
      isManualOverride: Boolean(alloc.isManualOverride),
      overrideReason: alloc.overrideReason || '',
      sourceWeekKey: alloc.weekKey || weekKey,
      sourceWeekStartDate: alloc.weekStartDate || weekStartDate,
      sourceWeekEndDate: alloc.weekEndDate || weekEndDate,
      isCompleted,
      isOverdue,
      submissionStatus: sub?.status || 'pending',
      submittedAt: sub?.submittedAt || sub?.createdAt || null,
      marksObtained: grade ? Number(grade.marksObtained) : null,
      gradeFeedback: grade?.feedback || ''
    };

    tasks.push(row);
    if (isCompleted) completedTasks.push(row);
    else pendingTasks.push(row);
  }

  const totalAllocated = tasks.length;
  const totalCompleted = completedTasks.length;
  const totalPending = pendingTasks.length;
  const completionPercentage = totalAllocated > 0 ? Math.round((totalCompleted / totalAllocated) * 100) : 0;

  // Upcoming deadlines: pending (non-completed, non-excluded) allocated tasks sorted by nearest dueDate
  const upcomingDeadlines = [...pendingTasks]
    .filter(t => Boolean(t.dueDate))
    .sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime());

  return {
    isClusterB: true,
    clusterTier: 'B',
    batch: {
      _id: normalizeIdStr(enrollment?.batchId || batchDoc?._id),
      batchName: batchDoc?.batchName || 'Batch'
    },
    cluster: {
      _id: normalizeIdStr(activeClusterDoc?._id || enrollment?.clusterId),
      name: activeClusterDoc?.name || enrollment?.clusterNameSnapshot || 'Cluster B'
    },
    week: {
      weekStartDate,
      weekEndDate,
      weekKey
    },
    myWeeklyWorkload: {
      approvedWorkloadPercent: approvedPercent,
      categoryCounts,
      totals: {
        allocated: totalAllocated,
        completed: totalCompleted,
        pending: totalPending,
        completionPercentage
      },
      upcomingDeadlines,
      completedTasks,
      pendingTasks,
      tasks
    },
    myWorkloadPreferences: {
      currentApprovedWorkloadPercent: approvedPercent,
      excludeSundayWorkload: approvedPreferences.excludeSundayWorkload,
      excludeFestivalWorkload: approvedPreferences.excludeFestivalWorkload,
      excludeDailyWfhWorkload: approvedPreferences.excludeDailyWfhWorkload,
      effectiveFromDateStr: approvedPreferences.effectiveFromDateStr,
      approvedAt: approvedPreferences.approvedAt,
      preferenceStatus: appStatus.status,
      submittedAt: appStatus.submittedAt,
      pendingRequest: appStatus.activeRequest || null,
      latestRequest: appStatus.latestRequest || null
    }
  };
};

module.exports = {
  isWorkloadCategoryExcludedForStudent,
  buildClusterBStudentWeeklySummary
};
