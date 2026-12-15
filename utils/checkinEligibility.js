const { normalizeIdStr, buildClusterKey, filterTasksForStudentClusters, resolveClusterTier } = require('./clusterHelper');
const { resolveStudentEffectiveDailyWorkload } = require('./workloadPayload');

const isSundayDateStr = (dateStr = '') => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr))) return false;
  const [y, m, d] = String(dateStr).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 0;
};

const getISTDateStr = (date = new Date()) => {
  const ms = (date instanceof Date ? date.getTime() : new Date(date).getTime()) + 330 * 60 * 1000;
  const ist = new Date(ms);
  const year = ist.getUTCFullYear();
  const month = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const day = String(ist.getUTCDate()).padStart(2, '0');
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
 * Resolve split On-Site / WFH seconds & status for a previous-day Attendance record
 * against the student's previous-day cluster DailyWorkload and approved Leave.
 */
const resolveYesterdayAttendanceDetails = ({
  att = null,
  approvedLeave = null,
  workload = null,
  yesterdayDateStr = ''
}) => {
  const hasAtt = Boolean(att);
  const accessType = att?.accessType || 'on-site';
  let onsiteSec = Number(att?.onsiteDurationSeconds || 0);
  let wfhSec = Number(att?.wfhDurationSeconds || 0);
  const rawTotalSec = Number(att?.sessionDurationSeconds || 0);

  if (onsiteSec === 0 && wfhSec === 0 && rawTotalSec > 0) {
    if (accessType === 'wfh') wfhSec = rawTotalSec;
    else onsiteSec = rawTotalSec;
  }
  const totalSec = Math.max(rawTotalSec, onsiteSec + wfhSec);

  const onsiteAllocated = workload
    ? Boolean(workload.onsiteAllocated || onsiteSec > 0)
    : Boolean(att?.onsiteAllocated || onsiteSec > 0);
  const wfhAllocated = workload
    ? Boolean(workload.wfhAllocated || wfhSec > 0)
    : Boolean(att?.wfhAllocated || wfhSec > 0);

  const onsiteMinHours = (workload?.onsiteMinHours !== undefined && Number(workload.onsiteMinHours) > 0)
    ? Number(workload.onsiteMinHours)
    : ((att?.onsiteMinHours !== undefined && Number(att.onsiteMinHours) > 0) ? Number(att.onsiteMinHours) : 2);
  const wfhMinHours = (workload?.wfhMinHours !== undefined && Number(workload.wfhMinHours) > 0)
    ? Number(workload.wfhMinHours)
    : ((att?.wfhMinHours !== undefined && Number(att.wfhMinHours) > 0) ? Number(att.wfhMinHours) : 3);
  const onsiteMaxHours = (workload?.onsiteMaxHours !== undefined && Number(workload.onsiteMaxHours) > 0)
    ? Number(workload.onsiteMaxHours)
    : ((att?.onsiteMaxHours !== undefined && Number(att.onsiteMaxHours) > 0) ? Number(att.onsiteMaxHours) : 10);
  const wfhMaxHours = (workload?.wfhMaxHours !== undefined && Number(workload.wfhMaxHours) > 0)
    ? Number(workload.wfhMaxHours)
    : ((att?.wfhMaxHours !== undefined && Number(att.wfhMaxHours) > 0) ? Number(att.wfhMaxHours) : 10);

  let status = att?.status || 'No Record';
  const onsiteHrs = onsiteSec / 3600;
  const wfhHrs = wfhSec / 3600;

  if (hasAtt && att.manualOverride && !att.isActive && att.status && att.status !== 'In Progress') {
    status = att.status;
  } else if (hasAtt && att.isActive) {
    status = 'In Progress';
  } else if (hasAtt && (onsiteHrs > onsiteMaxHours || wfhHrs > wfhMaxHours)) {
    status = 'Invalid';
  } else if (hasAtt && (onsiteAllocated || wfhAllocated)) {
    // Evaluate dynamically against resolved yesterday workload/record thresholds when non-overtime & non-manual
    const onsiteOk = !onsiteAllocated || onsiteHrs >= onsiteMinHours;
    const wfhOk = !wfhAllocated || wfhHrs >= wfhMinHours;
    if (onsiteOk && wfhOk && totalSec > 0) {
      status = 'Present';
    } else if (approvedLeave || att.isLeave || att.status === 'Leave') {
      status = 'Leave';
    } else if (att.status && att.status !== 'Present') {
      status = att.status;
    } else {
      status = 'Absent';
    }
  } else if (!hasAtt && approvedLeave) {
    status = 'Leave';
  }

  return {
    dateStr: yesterdayDateStr,
    status,
    onsiteSeconds: onsiteSec,
    wfhSeconds: wfhSec,
    totalSeconds: totalSec,
    onsiteAllocated,
    wfhAllocated,
    onsiteMinHours: onsiteAllocated ? onsiteMinHours : 0,
    wfhMinHours: wfhAllocated ? wfhMinHours : 0,
    onApprovedLeave: Boolean(approvedLeave || att?.isLeave || status === 'Leave'),
    leaveReason: approvedLeave?.reason || '',
    hasAttendanceRecord: hasAtt
  };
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
  yesterdayAttendances = [],
  yesterdayLeaves = [],
  yesterdayWorkloadsByCluster = null,
  yesterdayDateStr = '',
  allocationsByStudentMap = null,
  managedTaskIdsByBatch = null,
  yesterdayFestivalDateSet = null
}) => {
  const hasClusterAwareInputs = Array.isArray(prevTasks) && Array.isArray(enrollments);
  const allPrevTasksList = hasClusterAwareInputs ? prevTasks.filter(t => t && !t.isOptional) : [];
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
  if (Array.isArray(enrollments)) {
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

  const yesterdayAttByStudent = new Map();
  yesterdayAttendances.forEach(att => {
    if (!att || !att.studentId) return;
    const sId = normalizeIdStr(att.studentId._id || att.studentId);
    if (!sId) return;
    const existing = yesterdayAttByStudent.get(sId);
    if (!existing || att.status === 'Present' || (Number(att.sessionDurationSeconds || 0) > Number(existing.sessionDurationSeconds || 0))) {
      yesterdayAttByStudent.set(sId, att);
    }
  });

  const yesterdayLeaveByStudent = new Map();
  (yesterdayLeaves || []).forEach(lv => {
    if (!lv || !lv.studentId || (lv.status && lv.status !== 'approved')) return;
    const sId = normalizeIdStr(lv.studentId._id || lv.studentId);
    if (sId && !yesterdayLeaveByStudent.has(sId)) {
      yesterdayLeaveByStudent.set(sId, lv);
    }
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
    let pendingPrevTasks = [];

    if (hasClusterAwareInputs) {
      const sEnrollments = enrollmentsByStudent.get(sId) || [];
      const sMemberships = membershipsByStudent.get(sId) || [];
      const submittedTaskIds = Array.from(submittedSet);
      const visiblePrevTasks = filterTasksForStudentClusters({
        tasks: allPrevTasksList,
        enrollments: sEnrollments,
        memberships: sMemberships,
        submittedTaskIds,
        studentTaskAllocations: allocationsByStudentMap ? (allocationsByStudentMap.get(sId) || []) : null,
        managedTaskIdsByBatch
      });
      studentTotalPrevTasks = visiblePrevTasks.length;
      const missingTasks = visiblePrevTasks.filter(t => !submittedSet.has(normalizeIdStr(t._id)));
      completedPrevTasksCount = visiblePrevTasks.length - missingTasks.length;
      pendingPrevTasks = missingTasks.map(t => ({
        _id: t._id,
        title: t.title || 'Untitled Task',
        category: t.category || 'General',
        dueDate: t.dueDate || t.deadline || null
      }));
    }

    const completedAllPrevTasks = studentTotalPrevTasks === 0
      ? true
      : completedPrevTasksCount >= studentTotalPrevTasks;

    const att = yesterdayAttByStudent.get(sId) || null;
    const approvedLeave = yesterdayLeaveByStudent.get(sId) || null;
    const sEnrs = enrollmentsByStudent.get(sId) || [];
    const primaryEnr = sEnrs[0] || null;
    const primaryClusterId = primaryEnr?.clusterId || att?.clusterId || null;
    const cKey = buildClusterKey(primaryClusterId);
    const sTier = resolveClusterTier(primaryEnr?.clusterId || primaryEnr?.clusterNameSnapshot || '');
    let rawYesterdayWorkload = yesterdayWorkloadsByCluster
      ? (yesterdayWorkloadsByCluster[cKey] || yesterdayWorkloadsByCluster.batch || null)
      : null;
    if (sTier === 'B' && String(rawYesterdayWorkload?.notes || '').startsWith('Auto-calculated from Cluster A') && yesterdayWorkloadsByCluster) {
      // Avoid double-scaling: pick the Cluster A / Batch Default source workload if Cluster B was auto-derived
      const nonDerivedEntry = Object.values(yesterdayWorkloadsByCluster).find(
        dw => dw && dw.clusterId && !String(dw.notes || '').startsWith('Auto-calculated from Cluster A')
      );
      rawYesterdayWorkload = nonDerivedEntry || yesterdayWorkloadsByCluster.batch || rawYesterdayWorkload;
    }

    const effectiveYesterdayWorkload = rawYesterdayWorkload
      ? resolveStudentEffectiveDailyWorkload({
          baseWorkload: rawYesterdayWorkload,
          enrollment: primaryEnr,
          dateStr: yesterdayDateStr,
          festivalDateSet: yesterdayFestivalDateSet
        })
      : null;
    const sPrefs = primaryEnr?.clusterPreferences || {};
    const isSundayHolidayExempt = Boolean(sTier === 'B' && yesterdayDateStr && isSundayDateStr(yesterdayDateStr) && sPrefs.excludeSundayWorkload);
    const isFestHolidayExempt = Boolean(sTier === 'B' && yesterdayDateStr && yesterdayFestivalDateSet && yesterdayFestivalDateSet.has(yesterdayDateStr) && sPrefs.excludeFestivalWorkload);
    const isYesterdayHolidayExempt = Boolean(effectiveYesterdayWorkload?.holidayExempt || isSundayHolidayExempt || isFestHolidayExempt);

    const yesterdayDetails = isYesterdayHolidayExempt
      ? {
          dateStr: yesterdayDateStr,
          status: 'Holiday',
          onsiteSeconds: Number(att?.onsiteDurationSeconds || 0),
          wfhSeconds: Number(att?.wfhDurationSeconds || 0),
          totalSeconds: Number(att?.sessionDurationSeconds || 0),
          onsiteAllocated: false,
          wfhAllocated: false,
          onsiteMinHours: 0,
          wfhMinHours: 0,
          onApprovedLeave: false,
          leaveReason: isFestHolidayExempt ? 'Festival Holiday' : 'Sunday Holiday',
          hasAttendanceRecord: Boolean(att)
        }
      : resolveYesterdayAttendanceDetails({
          att,
          approvedLeave,
          workload: effectiveYesterdayWorkload,
          yesterdayDateStr
        });
    const yesterdayStatus = yesterdayDetails.status;
    const presentYesterday = yesterdayStatus === 'Present' || yesterdayStatus === 'Holiday';

    if (completedAllPrevTasks) completedAllPrevTasksCount += 1;
    if (presentYesterday) presentYesterdayCount += 1;
    if (completedAllPrevTasks && presentYesterday) bothSatisfiedCount += 1;

    eligibilityByStudent[sId] = {
      completedPrevTasksCount,
      totalPrevTasks: studentTotalPrevTasks,
      completedAllPrevTasks,
      pendingPrevTasks,
      presentYesterday,
      yesterdayStatus,
      yesterdayDetails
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
