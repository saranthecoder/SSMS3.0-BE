const { normalizeIdStr, filterTasksForStudentClusters } = require('./clusterHelper');

const getISTDateStr = (date = new Date()) => {
  const istTime = new Date(date.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const year = istTime.getFullYear();
  const month = String(istTime.getMonth() + 1).padStart(2, '0');
  const day = String(istTime.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const getPreviousDayISTDateStr = (date = new Date()) => {
  const todayStr = getISTDateStr(date);
  const todayMidnightIST = new Date(`${todayStr}T00:00:00+05:30`);
  const prevMs = todayMidnightIST.getTime() - 12 * 60 * 60 * 1000;
  return getISTDateStr(new Date(prevMs));
};

const getISTDayStartUTC = (date = new Date()) => {
  const todayStr = getISTDateStr(date);
  return new Date(`${todayStr}T00:00:00+05:30`);
};

/**
 * Computes per-student check-in eligibility for:
 * 1) Completing all tasks from all previous classes (tasks released before today IST, scoped per student's cluster)
 * 2) Being Present yesterday (IST previous day Attendance status === 'Present')
 *
 * When `prevTasks` and `enrollments` are provided, each student's previous task denominator
 * reflects only tasks visible to their cluster (whole-batch tasks + their cluster tasks + submitted history).
 * Falls back to flat `prevTaskIds` when `prevTasks` / `enrollments` are omitted.
 */
const evaluateBatchEligibility = ({
  studentIds = [],
  prevTaskIds = [],
  prevTasks = null,
  enrollments = null,
  memberships = null,
  submissions = [],
  yesterdayAttendances = []
}) => {
  const hasClusterAwareInputs = Array.isArray(prevTasks) && Array.isArray(enrollments);
  const allPrevTasksList = hasClusterAwareInputs ? prevTasks : [];
  const normalizedPrevTaskIds = new Set(
    hasClusterAwareInputs
      ? allPrevTasksList.map(t => normalizeIdStr(t._id)).filter(Boolean)
      : prevTaskIds.map(id => normalizeIdStr(id)).filter(Boolean)
  );
  const totalPrevTasks = normalizedPrevTaskIds.size;

  const completedTasksByStudent = new Map();
  submissions.forEach(sub => {
    if (!sub || !sub.studentId || !sub.taskId) return;
    if (sub.status && !['submitted', 'graded'].includes(sub.status)) return;
    const tId = normalizeIdStr(sub.taskId._id || sub.taskId);
    if (!tId || !normalizedPrevTaskIds.has(tId)) return;
    const sId = normalizeIdStr(sub.studentId._id || sub.studentId);
    if (!sId) return;
    if (!completedTasksByStudent.has(sId)) {
      completedTasksByStudent.set(sId, new Set());
    }
    completedTasksByStudent.get(sId).add(tId);
  });

  const enrollmentsByStudent = new Map();
  if (hasClusterAwareInputs) {
    for (const enr of enrollments) {
      const sId = normalizeIdStr(enr?.studentId);
      if (!sId) continue;
      if (!enrollmentsByStudent.has(sId)) enrollmentsByStudent.set(sId, []);
      enrollmentsByStudent.get(sId).push(enr);
    }
  }

  const membershipsByStudent = new Map();
  if (Array.isArray(memberships)) {
    for (const mem of memberships) {
      const sId = normalizeIdStr(mem?.studentId);
      if (!sId) continue;
      if (!membershipsByStudent.has(sId)) membershipsByStudent.set(sId, []);
      membershipsByStudent.get(sId).push(mem);
    }
  }

  const yesterdayByStudent = new Map();
  yesterdayAttendances.forEach(att => {
    if (!att || !att.studentId) return;
    const sId = normalizeIdStr(att.studentId._id || att.studentId);
    if (sId) yesterdayByStudent.set(sId, att.status || 'No Record');
  });

  const eligibilityByStudent = {};
  let completedAllPrevTasksCount = 0;
  let presentYesterdayCount = 0;
  let bothSatisfiedCount = 0;

  studentIds.forEach(rawId => {
    const sId = normalizeIdStr(rawId);
    if (!sId) return;
    const submittedSet = completedTasksByStudent.get(sId) || new Set();

    let studentTotalPrevTasks = totalPrevTasks;
    let completedPrevTasksCount = submittedSet.size;

    if (hasClusterAwareInputs) {
      const sEnrollments = enrollmentsByStudent.get(sId) || [];
      const sMemberships = membershipsByStudent.get(sId) || [];
      const submittedTaskIds = Array.from(submittedSet);
      const visiblePrevTasks = filterTasksForStudentClusters({
        tasks: allPrevTasksList,
        enrollments: sEnrollments,
        memberships: sMemberships,
        submittedTaskIds
      });
      studentTotalPrevTasks = visiblePrevTasks.length;
      completedPrevTasksCount = visiblePrevTasks.filter(t => submittedSet.has(normalizeIdStr(t._id))).length;
    }

    const completedAllPrevTasks = studentTotalPrevTasks === 0
      ? true
      : completedPrevTasksCount >= studentTotalPrevTasks;
    const yesterdayStatus = yesterdayByStudent.get(sId) || 'No Record';
    const presentYesterday = yesterdayStatus === 'Present';

    if (completedAllPrevTasks) completedAllPrevTasksCount += 1;
    if (presentYesterday) presentYesterdayCount += 1;
    if (completedAllPrevTasks && presentYesterday) bothSatisfiedCount += 1;

    eligibilityByStudent[sId] = {
      completedPrevTasksCount,
      totalPrevTasks: studentTotalPrevTasks,
      completedAllPrevTasks,
      presentYesterday,
      yesterdayStatus
    };
  });

  return {
    eligibilityByStudent,
    summary: {
      totalPrevTasks,
      completedAllPrevTasksCount,
      presentYesterdayCount,
      bothSatisfiedCount
    }
  };
};

/**
 * Selects student IDs matching active eligibility checkbox criteria.
 * When both checkboxes are checked, requires BOTH conditions to be satisfied.
 */
const selectEligibleStudentIds = (
  studentIds = [],
  eligibilityByStudent = {},
  { requireAllTasks = false, requirePresentYesterday = false } = {}
) => {
  if (!requireAllTasks && !requirePresentYesterday) return [];
  return studentIds
    .map(id => id.toString())
    .filter(sId => {
      const info = eligibilityByStudent[sId];
      if (!info) return false;
      if (requireAllTasks && !info.completedAllPrevTasks) return false;
      if (requirePresentYesterday && !info.presentYesterday) return false;
      return true;
    });
};

module.exports = {
  getISTDateStr,
  getPreviousDayISTDateStr,
  getISTDayStartUTC,
  evaluateBatchEligibility,
  selectEligibleStudentIds
};
