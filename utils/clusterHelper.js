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
  submittedTaskIdSet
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

  const taskClusterIdStr = normalizeIdStr(task.clusterId);
  // 2. Whole-batch task (no specific cluster targeted)
  if (!taskClusterIdStr) {
    return true;
  }

  // 3. Task targeted to a specific cluster: must match student's CURRENT active cluster in that batch
  const currentClusterIdStr = normalizeIdStr(enrollment.clusterId);
  if (!currentClusterIdStr || currentClusterIdStr !== taskClusterIdStr) {
    return false;
  }

  // 4. Respect cluster shift cutoff if an active shifted ClusterMembership exists:
  // Do not penalize a newly-shifted student with old Cluster B tasks that expired before they joined,
  // while keeping tasks created after the shift (or still open for submission).
  if (activeMembershipMap) {
    const activeMem = activeMembershipMap.get(`${batchIdStr}:${currentClusterIdStr}`);
    if (activeMem && activeMem.shiftReason === 'shifted' && activeMem.joinedAt) {
      const taskCreatedTime = new Date(task.scheduledAt || task.createdAt || 0).getTime();
      const rawDue = task.dueDate || task.deadline;
      const taskDueTime = rawDue ? new Date(rawDue).getTime() : 0;
      const shiftTime = new Date(activeMem.joinedAt).getTime();
      if (taskCreatedTime < shiftTime - 60000 && taskDueTime < shiftTime) {
        return false;
      }
    }
  }

  return true;
};

/**
 * Filter a list of tasks for a student using cluster visibility rules while preserving submitted work.
 */
const filterTasksForStudentClusters = ({
  tasks = [],
  enrollments = [],
  memberships = [],
  submittedTaskIds = []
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

  return tasks.filter(task =>
    isTaskVisibleToStudent({
      task,
      enrollmentByBatchMap,
      activeMembershipMap,
      submittedTaskIdSet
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

const MONTHLY_SHIFT_LIMIT = 1;

/**
 * Evaluates a student's monthly cluster shift eligibility (1 approved shift per IST calendar month).
 * Initial join requests (`assigned`) do not consume the monthly shift quota.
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
    r.requestType === 'shift' &&
    r.status === 'approved' &&
    (r.requestMonthKey === monthKey || (r.reviewedAt && getISTMonthKey(r.reviewedAt) === monthKey))
  ).length;

  const shiftedMembershipsThisMonthCount = (memberships || []).filter(m =>
    m.shiftReason === 'shifted' &&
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
  MONTHLY_SHIFT_LIMIT
};
