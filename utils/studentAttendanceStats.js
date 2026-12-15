/**
 * Shared student attendance evaluation helpers aligned with AttendanceTracker.jsx.
 * Evaluates dual-mode (On-Site + WFH) workloads against batch DailyWorkload targets
 * across all batch-tracked days so Dashboard stats match the Attendance component.
 */

const reconcileSplitSeconds = (sessionDurationSeconds = 0, onsiteDurationSeconds = 0, wfhDurationSeconds = 0, accessType = 'on-site') => {
  const currentDuration = sessionDurationSeconds || 0;
  const currentOnsite = onsiteDurationSeconds || 0;
  const currentWfh = wfhDurationSeconds || 0;
  const splitSum = currentOnsite + currentWfh;
  if (currentDuration > splitSum) {
    const unsplit = currentDuration - splitSum;
    if (accessType === 'wfh') {
      return { onsite: currentOnsite, wfh: currentWfh + unsplit };
    }
    return { onsite: currentOnsite + unsplit, wfh: currentWfh };
  }
  return { onsite: currentOnsite, wfh: currentWfh };
};

/**
 * Compute live/finalized On-Site and WFH seconds for a single Attendance record.
 */
const getRecordSplitSeconds = (record, nowMs = Date.now()) => {
  if (!record) return { onsiteSeconds: 0, wfhSeconds: 0, totalSeconds: 0 };

  const reconciled = reconcileSplitSeconds(
    record.sessionDurationSeconds || 0,
    record.onsiteDurationSeconds || 0,
    record.wfhDurationSeconds || 0,
    record.accessType || 'on-site'
  );
  let onsiteSeconds = reconciled.onsite;
  let wfhSeconds = reconciled.wfh;
  let totalSeconds = Math.max(record.sessionDurationSeconds || 0, onsiteSeconds + wfhSeconds);

  if (record.isActive && record.lastCheckInTime) {
    const delta = Math.max(0, Math.floor((nowMs - new Date(record.lastCheckInTime).getTime()) / 1000));
    totalSeconds += delta;
    if (record.accessType === 'wfh') {
      wfhSeconds += delta;
    } else {
      onsiteSeconds += delta;
    }
  }

  return { onsiteSeconds, wfhSeconds, totalSeconds };
};

/**
 * Determine a student's status for a single batch date ('Present' | 'Absent' | 'Leave' | 'Invalid' | 'In Progress').
 * Matches AttendanceTracker.jsx getDayWorkloadDetail() logic while respecting partial leave hours.
 */
const evaluateBatchDayStatus = (record, dateMeta = {}, nowMs = Date.now()) => {
  if (!record) return 'Absent';

  if (record.manualOverride && !record.isActive && record.status && record.status !== 'In Progress') {
    return record.status;
  }

  if (record.status === 'Leave' || (record.isLeave && (record.leaveHours || 0) === 0)) {
    return 'Leave';
  }

  const { onsiteSeconds, wfhSeconds } = getRecordSplitSeconds(record, nowMs);
  const hasExplicitOnsiteFlag = record.onsiteAllocated !== undefined;
  const hasExplicitWfhFlag = record.wfhAllocated !== undefined;
  const onsiteAlloc = hasExplicitOnsiteFlag
    ? Boolean(record.onsiteAllocated || onsiteSeconds > 0)
    : Boolean(dateMeta.onsiteAllocated || onsiteSeconds > 0);
  const wfhAlloc = hasExplicitWfhFlag
    ? Boolean(record.wfhAllocated || wfhSeconds > 0)
    : Boolean(dateMeta.wfhAllocated || wfhSeconds > 0);
  const effOnsiteAlloc = onsiteAlloc || (!wfhAlloc && record.accessType !== 'wfh');
  const effWfhAlloc = wfhAlloc || (!onsiteAlloc && record.accessType === 'wfh');

  const onsiteMin = dateMeta._fromWorkload
    ? (dateMeta.onsiteMinHours || record.onsiteMinHours || 2)
    : (record.onsiteMinHours || dateMeta.onsiteMinHours || 2);
  const wfhMin = dateMeta._fromWorkload
    ? (dateMeta.wfhMinHours || record.wfhMinHours || 3)
    : (record.wfhMinHours || dateMeta.wfhMinHours || 3);
  const onsiteMax = record.onsiteMaxHours || dateMeta.onsiteMaxHours || record.maxValidHours || 10;
  const wfhMax = record.wfhMaxHours || dateMeta.wfhMaxHours || record.maxValidHours || 10;

  const isOvertime = (onsiteSeconds / 3600) > onsiteMax || (wfhSeconds / 3600) > wfhMax;
  if (record.status === 'Invalid' || isOvertime) {
    return 'Invalid';
  }

  const leaveHours = record.leaveHours || 0;
  const reqOnsiteSec = (record.isLeave && leaveHours > 0 && effOnsiteAlloc && !effWfhAlloc)
    ? Math.max(1, onsiteMin - leaveHours) * 3600
    : onsiteMin * 3600;
  const reqWfhSec = (record.isLeave && leaveHours > 0 && effWfhAlloc && !effOnsiteAlloc)
    ? Math.max(1, wfhMin - leaveHours) * 3600
    : wfhMin * 3600;

  const onsiteMet = !effOnsiteAlloc || onsiteSeconds >= reqOnsiteSec;
  const wfhMet = !effWfhAlloc || wfhSeconds >= reqWfhSec;
  const bothMet = onsiteMet && wfhMet;

  if (bothMet && (onsiteSeconds > 0 || wfhSeconds > 0 || leaveHours > 0)) {
    return 'Present';
  }
  if (record.isActive) {
    return 'In Progress';
  }
  if (record.status === 'Present') {
    return 'Present';
  }
  return record.isLeave ? 'Leave' : 'Absent';
};

/**
 * Compute summary stats across all batch attendance dates matching AttendanceTracker.jsx studentStats.
 */
const computeStudentAttendanceStats = ({
  batchDates = [],
  studentLogsByDate = new Map(),
  dateMetaMap = new Map(),
  todayStr,
  nowMs = Date.now()
}) => {
  let present = 0;
  let absent = 0;
  let leave = 0;
  let inProgress = 0;
  let invalid = 0;

  const pastDates = batchDates.filter(d => d !== todayStr);
  for (const dateStr of pastDates) {
    const record = studentLogsByDate instanceof Map ? studentLogsByDate.get(dateStr) : studentLogsByDate[dateStr];
    const dateMeta = (dateMetaMap instanceof Map ? dateMetaMap.get(dateStr) : dateMetaMap[dateStr]) || {};
    const status = evaluateBatchDayStatus(record, dateMeta, nowMs);
    if (status === 'Present') present++;
    else if (status === 'Leave') leave++;
    else if (status === 'In Progress') inProgress++;
    else if (status === 'Invalid') invalid++;
    else absent++;
  }

  let todayStatus = null;
  if (batchDates.includes(todayStr)) {
    const todayRecord = studentLogsByDate instanceof Map ? studentLogsByDate.get(todayStr) : studentLogsByDate[todayStr];
    const todayMeta = (dateMetaMap instanceof Map ? dateMetaMap.get(todayStr) : dateMetaMap[todayStr]) || {};
    todayStatus = evaluateBatchDayStatus(todayRecord, todayMeta, nowMs);
    if (todayStatus === 'Present') present++;
    else if (todayStatus === 'Leave') leave++;
    else if (todayStatus === 'Invalid') invalid++;
    else if (todayStatus === 'In Progress') inProgress++;
  }

  const total = batchDates.length;
  const finalizedTodayCount = (todayStatus === 'Present' || todayStatus === 'Invalid') ? 1 : 0;
  const pastLeaveCount = leave - (todayStatus === 'Leave' ? 1 : 0);
  const denom = (pastDates.length - pastLeaveCount) + finalizedTodayCount;
  const percentage = denom > 0 ? Math.round((present / denom) * 100) : 0;

  return {
    present,
    absent,
    leave,
    inProgress,
    invalid,
    total,
    percentage
  };
};

/**
 * Builds per-date batch/cluster attendance requirement metadata for a student without
 * letting Leave-only holidays or stray peer records override DailyWorkload exclusions.
 */
const buildStudentDateMetaMap = ({
  batchDateAgg = [],
  dailyWorkloads = [],
  attendanceLogs = [],
  memberships = [],
  fallbackClusterId = null,
  resolveClusterIdForDate,
  buildClusterKey
}) => {
  const dateMetaMap = new Map();
  for (const row of batchDateAgg) {
    if (!row?._id) continue;
    const hasWorkloadOrActivity = Boolean(
      row.onsiteAllocated ||
      row.wfhAllocated ||
      (row.maxOnsiteSecs || 0) > 0 ||
      (row.maxWfhSecs || 0) > 0
    );
    const hasNonLeaveRecords = row.nonLeaveCount === undefined ? true : row.nonLeaveCount > 0;
    // Skip dates that only hold unallocated Leave rows (e.g. holidays/saturdays with 0 DailyWorkload)
    if (!hasNonLeaveRecords && !hasWorkloadOrActivity) continue;

    dateMetaMap.set(row._id, {
      onsiteAllocated: Boolean(row.onsiteAllocated || (row.maxOnsiteSecs || 0) > 0),
      wfhAllocated: Boolean(row.wfhAllocated || (row.maxWfhSecs || 0) > 0),
      onsiteMinHours: row.onsiteMinHours || 2,
      wfhMinHours: row.wfhMinHours || 3,
      onsiteMaxHours: row.onsiteMaxHours || 10,
      wfhMaxHours: row.wfhMaxHours || 10
    });
  }

  const keyFn = typeof buildClusterKey === 'function'
    ? buildClusterKey
    : (cid) => (cid ? String(cid) : 'batch');

  const wlByKeyDate = new Map();
  const wlDatesSet = new Set();
  for (const wl of dailyWorkloads) {
    if (!wl?.dateStr) continue;
    wlDatesSet.add(wl.dateStr);
    const cKey = wl.clusterKey || keyFn(wl.clusterId);
    const mapKey = `${cKey}:${wl.dateStr}`;
    if (!wlByKeyDate.has(mapKey)) wlByKeyDate.set(mapKey, wl);
  }

  const studentAttDatesSet = new Set(attendanceLogs.map(l => l.dateStr).filter(Boolean));
  for (const dStr of wlDatesSet) {
    const dateClusterId = typeof resolveClusterIdForDate === 'function'
      ? resolveClusterIdForDate({ memberships, fallbackClusterId, dateStr: dStr })
      : fallbackClusterId;
    const wl = wlByKeyDate.get(`${keyFn(dateClusterId)}:${dStr}`) || wlByKeyDate.get(`batch:${dStr}`);
    if (!wl) {
      if (!studentAttDatesSet.has(dStr)) {
        dateMetaMap.delete(dStr);
      }
      continue;
    }
    const existing = dateMetaMap.get(dStr) || {};
    dateMetaMap.set(dStr, {
      _fromWorkload: true,
      // Respect DailyWorkload allocation flags strictly instead of OR-ing across batch peers
      onsiteAllocated: Boolean(wl.onsiteAllocated),
      wfhAllocated: Boolean(wl.wfhAllocated),
      onsiteMinHours: wl.onsiteMinHours || existing.onsiteMinHours || 2,
      wfhMinHours: wl.wfhMinHours || existing.wfhMinHours || 3,
      onsiteMaxHours: wl.onsiteMaxHours || existing.onsiteMaxHours || 10,
      wfhMaxHours: wl.wfhMaxHours || existing.wfhMaxHours || 10
    });
  }

  const studentLogsByDate = new Map();
  for (const log of attendanceLogs) {
    if (!log?.dateStr || studentLogsByDate.has(log.dateStr)) continue;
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

  return { dateMetaMap, studentLogsByDate };
};

module.exports = {
  reconcileSplitSeconds,
  getRecordSplitSeconds,
  evaluateBatchDayStatus,
  computeStudentAttendanceStats,
  buildStudentDateMetaMap
};
