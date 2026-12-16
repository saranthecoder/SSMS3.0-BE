/**
 * Pure utility functions for Batch Cluster Division:
 * - Safe authorization checks across batch mentor/admin
 * - Cluster key normalization for per-cluster DailyWorkload
 * - Historical date-to-cluster resolution from ClusterMembership intervals
 * - Cluster-aware Task visibility preserving submitted history from previous clusters
 */

const normalizeIdStr = (val) => {
  if (!val) return '';
  if (typeof val === 'object' && val._id) return val._id.toString();
  return val.toString();
};

const buildClusterKey = (clusterId) => {
  const idStr = normalizeIdStr(clusterId);
  return (!idStr || idStr === 'batch' || idStr === 'all' || idStr === 'null') ? 'batch' : idStr;
};

const isBatchMentorOrAdmin = (user, batch) => {
  if (!user || !batch) return false;
  if (user.role === 'admin') return true;
  if (user.role !== 'mentor') return false;

  const uIdStr = normalizeIdStr(user._id);
  if (!uIdStr) return false;

  if (normalizeIdStr(batch.mentorId) === uIdStr) return true;
  if (Array.isArray(batch.mentors) && batch.mentors.some(m => normalizeIdStr(m) === uIdStr)) {
    return true;
  }
  return false;
};

/**
 * Given a student's sorted or unsorted ClusterMembership intervals for a batch,
 * returns the clusterId active at date `dateStr` (YYYY-MM-DD).
 * Note: When shifted mid-day (e.g., joinedDateStr === leftDateStr === D on old interval,
 * and joinedDateStr === D on new interval), prefers the newest membership interval covering D
 * so "continues from present cluster" takes effect on/after shift day, while previous days keep
 * the old cluster interval.
 */
const resolveClusterIdForDate = ({ memberships = [], fallbackClusterId = null, dateStr }) => {
  if (!Array.isArray(memberships) || memberships.length === 0) {
    return normalizeIdStr(fallbackClusterId) || null;
  }
  const targetDate = dateStr || '';
  if (!targetDate) {
    const active = memberships.find(m => !m.leftAt);
    return normalizeIdStr(active?.clusterId || fallbackClusterId) || null;
  }

  // Filter memberships covering targetDate: joinedDateStr <= targetDate && (!leftDateStr || targetDate <= leftDateStr)
  const matching = memberships.filter(m => {
    const jDate = m.joinedDateStr || '';
    const lDate = m.leftDateStr || null;
    if (jDate && targetDate < jDate) return false;
    if (lDate && targetDate > lDate) return false;
    return true;
  });

  if (matching.length > 0) {
    // Sort ascending by joinedAt so the latest active assignment on that date wins
    matching.sort((a, b) => new Date(a.joinedAt || 0) - new Date(b.joinedAt || 0));
    const chosen = matching[matching.length - 1];
    // If the student was removed BEFORE the end of targetDate (leftDateStr === targetDate && leftAt && shiftReason === 'removed'),
    // return the removed cluster only if nothing newer exists
    return normalizeIdStr(chosen.clusterId) || null;
  }

  return normalizeIdStr(fallbackClusterId) || null;
};

/**
 * Resolves the active membership's joinedAt Date per (batchId, clusterId) for a student.
 */
const isTaskVisibleToStudent = ({
  task,
  enrollmentByBatchMap,
  activeMembershipMap,
  submittedTaskIdSet,
  allocatedTaskIdSet = null,
  managedTaskIdsByBatchMap = null
}) => {
  if (!task) return false;
  const taskIdStr = normalizeIdStr(task._id);
  // 1. Any task already submitted by the student MUST remain visible (preserved historical data)
  if (submittedTaskIdSet && submittedTaskIdSet.has(taskIdStr)) {
    return true;
  }

  const batchIdStr = normalizeIdStr(task.batchId);
  const enrollment = enrollmentByBatchMap ? enrollmentByBatchMap.get(batchIdStr) : null;
  if (!enrollment) return false;

  // 2. Phase 7 Cluster B personalized task allocation check:
  //    - Tasks explicitly allocated to this Cluster B student via StudentTaskAllocation are visible (even if source is Cluster A).
  //    - Tasks belonging to a published & allocated weekly workload for this batch that were NOT allocated to this Cluster B student are hidden.
  const studentTier = resolveClusterTier(enrollment.clusterId || enrollment.clusterNameSnapshot || '');
  if (studentTier === 'B') {
    if (allocatedTaskIdSet && allocatedTaskIdSet.has(taskIdStr)) {
      return true;
    }
    if (managedTaskIdsByBatchMap) {
      const managedSet = managedTaskIdsByBatchMap.get(batchIdStr);
      if (managedSet && managedSet.has(taskIdStr)) {
        return false;
      }
    }
  }

  const taskClusterIdStr = normalizeIdStr(task.clusterId);
  // 3. Whole-batch task (no specific cluster targeted)
  if (!taskClusterIdStr) {
    return true;
  }

  // 4. Task targeted to a specific cluster: must match student's CURRENT active cluster in that batch
  const currentClusterIdStr = normalizeIdStr(enrollment.clusterId);
  if (!currentClusterIdStr || currentClusterIdStr !== taskClusterIdStr) {
    return false;
  }

  // 5. Respect cluster shift cutoff if an active shifted ClusterMembership exists:
  // Do not penalize a newly-shifted student with old Cluster B tasks that expired before they joined,
  // while keeping tasks created after the shift (or still open for submission).
  if (activeMembershipMap) {
    const activeMem = activeMembershipMap.get(`${batchIdStr}:${currentClusterIdStr}`);
    if (activeMem && activeMem.shiftReason === 'shifted' && activeMem.joinedAt) {
      const taskCreatedTime = new Date(task.scheduledAt || task.createdAt || 0).getTime();
      const rawDue = task.dueDate || task.deadline;
      const taskDueTime = rawDue ? new Date(rawDue).getTime() : 0;
      const shiftTime = new Date(activeMem.joinedAt).getTime();
      if (taskCreatedTime < shiftTime - 60000 && rawDue && taskDueTime < shiftTime) {
        return false;
      }
    }
  }

  return true;
};

/**
 * Filter a list of tasks for a student using cluster visibility & personalized Cluster B allocation rules
 * while preserving submitted work.
 */
const filterTasksForStudentClusters = ({
  tasks = [],
  enrollments = [],
  memberships = [],
  submittedTaskIds = [],
  studentTaskAllocations = null,
  managedTaskIdsByBatch = null
}) => {
  const enrollmentByBatchMap = new Map();
  for (const e of enrollments) {
    const bId = normalizeIdStr(e.batchId);
    if (bId) enrollmentByBatchMap.set(bId, e);
  }

  const activeMembershipMap = new Map();
  for (const m of memberships) {
    if (!m.leftAt) {
      const bId = normalizeIdStr(m.batchId);
      const cId = normalizeIdStr(m.clusterId);
      if (bId && cId) activeMembershipMap.set(`${bId}:${cId}`, m);
    }
  }

  const submittedTaskIdSet = new Set(
    (submittedTaskIds || []).map(id => normalizeIdStr(id)).filter(Boolean)
  );

  let allocatedTaskIdSet = null;
  if (Array.isArray(studentTaskAllocations)) {
    allocatedTaskIdSet = new Set(
      studentTaskAllocations
        .filter(a => !a.status || a.status === 'active')
        .map(a => normalizeIdStr(a.taskId))
        .filter(Boolean)
    );
  }

  let managedTaskIdsByBatchMap = null;
  if (managedTaskIdsByBatch instanceof Map) {
    managedTaskIdsByBatchMap = managedTaskIdsByBatch;
  } else if (managedTaskIdsByBatch && typeof managedTaskIdsByBatch === 'object') {
    managedTaskIdsByBatchMap = new Map();
    for (const [bId, idList] of Object.entries(managedTaskIdsByBatch)) {
      managedTaskIdsByBatchMap.set(bId, new Set((Array.isArray(idList) ? idList : Array.from(idList || [])).map(id => normalizeIdStr(id)).filter(Boolean)));
    }
  }

  return tasks.filter(task =>
    isTaskVisibleToStudent({
      task,
      enrollmentByBatchMap,
      activeMembershipMap,
      submittedTaskIdSet,
      allocatedTaskIdSet,
      managedTaskIdsByBatchMap
    })
  );
};

const getISTDateComponents = (date = new Date()) => {
  const istTime = new Date(new Date(date).toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  return {
    year: istTime.getFullYear(),
    month: istTime.getMonth() + 1,
    day: istTime.getDate()
  };
};

const getISTMonthKey = (date = new Date()) => {
  const { year, month } = getISTDateComponents(date);
  return `${year}-${String(month).padStart(2, '0')}`;
};

const getNextISTMonthStartStr = (date = new Date()) => {
  const { year, month } = getISTDateComponents(date);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;
};

const MONTHLY_SHIFT_LIMIT = 3;

/**
 * Evaluates a student's monthly cluster & Cluster B workload change eligibility
 * (up to 3 approved changes per IST calendar month across cluster shifts and Cluster B workload %/preference updates).
 * Initial joins ('assigned') and mentor resets ('reset') do not consume the monthly allowance.
 */
const evaluateMonthlyShiftEligibility = ({
  memberships = [],
  approvedShiftRequests = [],
  pendingRequests = [],
  now = new Date()
} = {}) => {
  const monthKey = getISTMonthKey(now);
  const nextEligibleDate = getNextISTMonthStartStr(now);

  const hasPendingRequest = Array.isArray(pendingRequests) && pendingRequests.length > 0;
  const approvedThisMonthCount = (approvedShiftRequests || []).filter(r =>
    ['shift', 'preference_update'].includes(r.requestType) &&
    r.status === 'approved' &&
    (r.requestMonthKey === monthKey || (r.reviewedAt && getISTMonthKey(r.reviewedAt) === monthKey))
  ).length;

  const shiftedMembershipsThisMonthCount = (memberships || []).filter(m =>
    ['shifted', 'preference_update'].includes(m.shiftReason) &&
    (
      (m.joinedDateStr && String(m.joinedDateStr).startsWith(`${monthKey}-`)) ||
      (m.joinedAt && getISTMonthKey(m.joinedAt) === monthKey)
    )
  ).length;

  const shiftsUsedThisMonth = Math.max(approvedThisMonthCount, shiftedMembershipsThisMonthCount);
  const remainingShiftsThisMonth = Math.max(0, MONTHLY_SHIFT_LIMIT - shiftsUsedThisMonth);
  const canSubmitShift = !hasPendingRequest && remainingShiftsThisMonth > 0;

  return {
    monthKey,
    nextEligibleDate,
    monthlyShiftLimit: MONTHLY_SHIFT_LIMIT,
    shiftsUsedThisMonth,
    remainingShiftsThisMonth,
    hasPendingRequest,
    canSubmitShift
  };
};

/**
 * Attaches accurate approved studentCount values to each cluster doc
 * using the batch's approved Enrollment list.
 */
const attachClusterStudentCounts = (clusters = [], enrollments = []) => {
  const countMap = new Map();
  for (const enr of enrollments || []) {
    if (!enr || !enr.studentId) continue;
    if (enr.status && enr.status !== 'approved') continue;
    const cDoc = enr.clusterId && typeof enr.clusterId === 'object' && enr.clusterId.isDeleted ? null : enr.clusterId;
    const cIdStr = normalizeIdStr(cDoc);
    if (cIdStr) {
      countMap.set(cIdStr, (countMap.get(cIdStr) || 0) + 1);
    }
  }
  return (clusters || []).map(c => {
    const idStr = normalizeIdStr(c?._id || c);
    return {
      ...c,
      studentCount: countMap.get(idStr) || 0
    };
  });
};

const ALLOWED_CLUSTER_B_PERCENTS = [100, 75, 50, 25];

const DEFAULT_CLUSTER_PREFERENCES = Object.freeze({
  workloadPercent: 100,
  excludeSundayWorkload: false,
  excludeFestivalWorkload: false,
  excludeDailyWfhWorkload: false
});

/**
 * Classifies a cluster into tier 'A' (Structured), 'B' (Flexible), or 'other'.
 * Matches canonical Cluster A / Cluster B naming as well as explicit `workloadType`.
 */
const resolveClusterTier = (clusterOrName) => {
  if (!clusterOrName) return 'other';
  const name = typeof clusterOrName === 'string'
    ? clusterOrName
    : String(clusterOrName.name || clusterOrName.clusterNameSnapshot || '');
  const workloadType = typeof clusterOrName === 'object' ? clusterOrName.workloadType : '';

  if (workloadType === 'flexible' || /\bcluster\s*[-_ ]*b\b/i.test(name)) {
    return 'B';
  }
  if (/\bcluster\s*[-_ ]*a\b/i.test(name)) {
    return 'A';
  }
  if (workloadType === 'structured' && name.trim().toUpperCase() === 'A') {
    return 'A';
  }
  return 'other';
};

const isFlexibleClusterB = (clusterOrName) => resolveClusterTier(clusterOrName) === 'B';

const resolveEffectiveWorkloadType = (clusterOrName) => (
  isFlexibleClusterB(clusterOrName) ? 'flexible' : 'structured'
);

/**
 * Validates and normalizes Cluster B flexible workload preferences.
 * Strictly blocks any workload customization on Cluster A / structured clusters.
 */
const validateAndNormalizeClusterPreferences = (rawPrefs = null, targetCluster = null, { strict = true } = {}) => {
  const input = rawPrefs && typeof rawPrefs === 'object' ? rawPrefs : {};
  const isClusterBTarget = isFlexibleClusterB(targetCluster);

  const hasPercentInput = input.workloadPercent !== undefined && input.workloadPercent !== null && input.workloadPercent !== '';
  const parsedPercent = hasPercentInput ? Number(input.workloadPercent) : 100;
  const exSunday = Boolean(input.excludeSundayWorkload);
  const exFestival = Boolean(input.excludeFestivalWorkload);
  const exDailyWfh = Boolean(input.excludeDailyWfhWorkload);

  if (!isClusterBTarget) {
    const attemptedCustom = (hasPercentInput && parsedPercent !== 100) || exSunday || exFestival || exDailyWfh;
    if (strict && attemptedCustom) {
      return {
        valid: false,
        message: 'Cluster A uses the existing structured workload and cannot have custom workload percentages or exclusions.',
        preferences: { ...DEFAULT_CLUSTER_PREFERENCES }
      };
    }
    return {
      valid: true,
      preferences: { ...DEFAULT_CLUSTER_PREFERENCES }
    };
  }

  if (hasPercentInput && (!Number.isFinite(parsedPercent) || !ALLOWED_CLUSTER_B_PERCENTS.includes(parsedPercent))) {
    return {
      valid: false,
      message: 'Cluster B workload percentage must be one of 100, 75, 50, or 25.',
      preferences: null
    };
  }

  return {
    valid: true,
    preferences: {
      workloadPercent: hasPercentInput ? parsedPercent : 100,
      excludeSundayWorkload: exSunday,
      excludeFestivalWorkload: exFestival,
      excludeDailyWfhWorkload: exDailyWfh
    }
  };
};

/**
 * Resolves a student's canonical Cluster Application Status across all 5 states:
 * 'Not Applied' | 'Pending Approval' | 'Approved' | 'Rejected' | 'Change Requested'
 */
const resolveStudentClusterApplicationStatus = ({
  currentCluster = null,
  requests = [],
  pendingRequest = null
} = {}) => {
  const nonCancelled = (Array.isArray(requests) ? requests : [])
    .filter(r => r && r.status !== 'cancelled')
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

  const activePending = pendingRequest || nonCancelled.find(r => r.status === 'pending') || null;
  const latestRequest = nonCancelled[0] || null;
  const hasAssignedCluster = Boolean(currentCluster && (currentCluster._id || currentCluster.name));

  if (activePending) {
    const isChange = hasAssignedCluster || activePending.requestType === 'shift' || activePending.requestType === 'preference_update';
    return {
      status: isChange ? 'Change Requested' : 'Pending Approval',
      submittedAt: activePending.createdAt || null,
      activeRequest: activePending,
      latestRequest
    };
  }

  if (latestRequest && latestRequest.status === 'rejected') {
    const latestApproved = nonCancelled.find(r => r.status === 'approved');
    const latestRejectedMs = new Date(latestRequest.reviewedAt || latestRequest.createdAt || 0).getTime();
    const latestApprovedMs = latestApproved ? new Date(latestApproved.reviewedAt || latestApproved.createdAt || 0).getTime() : 0;

    if (!hasAssignedCluster || latestRejectedMs >= latestApprovedMs) {
      return {
        status: 'Rejected',
        submittedAt: latestRequest.createdAt || null,
        activeRequest: null,
        latestRequest
      };
    }
  }

  if (hasAssignedCluster) {
    const latestApproved = nonCancelled.find(r => r.status === 'approved') || null;
    return {
      status: 'Approved',
      submittedAt: latestApproved?.createdAt || null,
      activeRequest: null,
      latestRequest
    };
  }

  return {
    status: 'Not Applied',
    submittedAt: null,
    activeRequest: null,
    latestRequest: null
  };
};

const getISTTodayDateStr = (now = new Date()) => {
  const { year, month, day } = getISTDateComponents(now);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};

const addDaysToDateStr = (dateStr, days) => {
  const dt = new Date(`${dateStr}T00:00:00+05:30`);
  const shifted = new Date(dt.getTime() + days * 24 * 60 * 60 * 1000);
  return getISTTodayDateStr(shifted);
};

/**
 * Resolves the configured future workload cycle start date (IST YYYY-MM-DD, strictly > todayIST).
 * Supported modes: 'next_day' (tomorrow IST), 'next_week' (next Monday IST), 'custom_date'.
 */
const resolveFutureWorkloadCycleDateStr = ({
  mode = 'next_day',
  customDateStr = '',
  now = new Date()
} = {}) => {
  const todayStr = getISTTodayDateStr(now);

  if (customDateStr) {
    const trimmed = String(customDateStr).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return { valid: false, message: 'Effective cycle date must be formatted as YYYY-MM-DD.', effectiveFromDateStr: '' };
    }
    if (trimmed <= todayStr) {
      return {
        valid: false,
        message: `Approved preferences must take effect on a future workload cycle date (after ${todayStr}).`,
        effectiveFromDateStr: ''
      };
    }
    return { valid: true, effectiveFromDateStr: trimmed, cycleMode: 'custom_date' };
  }

  if (mode === 'next_week') {
    const dt = new Date(`${todayStr}T00:00:00+05:30`);
    const istDayOfWeek = new Date(dt.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })).getDay(); // 0=Sun..6=Sat
    const daysUntilMonday = istDayOfWeek === 0 ? 1 : (8 - istDayOfWeek);
    return {
      valid: true,
      effectiveFromDateStr: addDaysToDateStr(todayStr, daysUntilMonday),
      cycleMode: 'next_week'
    };
  }

  // Default: 'next_day' (tomorrow IST)
  return {
    valid: true,
    effectiveFromDateStr: addDaysToDateStr(todayStr, 1),
    cycleMode: 'next_day'
  };
};

/**
 * Verifies Rule #1 (Admin or assigned Batch Mentor) and Rule #2 (no self-approval by student).
 */
const assertReviewerAuthorizedForClusterRequest = ({ user, batch, requestDoc }) => {
  if (!user || !['admin', 'mentor'].includes(user.role)) {
    return { authorized: false, statusCode: 403, message: 'Only Admin or authorized Mentors can review cluster applications.' };
  }
  if (requestDoc && normalizeIdStr(user._id) === normalizeIdStr(requestDoc.studentId)) {
    return { authorized: false, statusCode: 403, message: 'Students cannot approve or reject their own cluster applications.' };
  }
  if (!batch || !isBatchMentorOrAdmin(user, batch)) {
    return { authorized: false, statusCode: 403, message: 'Not authorized to review applications for this batch.' };
  }
  return { authorized: true };
};

const areClusterPreferencesEqual = (a = {}, b = {}) => (
  Number(a?.workloadPercent ?? 100) === Number(b?.workloadPercent ?? 100) &&
  Boolean(a?.excludeSundayWorkload) === Boolean(b?.excludeSundayWorkload) &&
  Boolean(a?.excludeFestivalWorkload) === Boolean(b?.excludeFestivalWorkload) &&
  Boolean(a?.excludeDailyWfhWorkload) === Boolean(b?.excludeDailyWfhWorkload)
);

module.exports = {
  normalizeIdStr,
  buildClusterKey,
  isBatchMentorOrAdmin,
  resolveClusterIdForDate,
  isTaskVisibleToStudent,
  filterTasksForStudentClusters,
  getISTMonthKey,
  getNextISTMonthStartStr,
  evaluateMonthlyShiftEligibility,
  attachClusterStudentCounts,
  MONTHLY_SHIFT_LIMIT,
  ALLOWED_CLUSTER_B_PERCENTS,
  DEFAULT_CLUSTER_PREFERENCES,
  resolveClusterTier,
  isFlexibleClusterB,
  resolveEffectiveWorkloadType,
  validateAndNormalizeClusterPreferences,
  resolveStudentClusterApplicationStatus,
  resolveFutureWorkloadCycleDateStr,
  assertReviewerAuthorizedForClusterRequest,
  areClusterPreferencesEqual
};
