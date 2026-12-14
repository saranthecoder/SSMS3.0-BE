const { buildClusterKey } = require('./clusterHelper');
const { normalizeHHmm, getISTTimeStr } = require('./autoWfhScheduler');

const parseWorkloadHours = (raw, fallback) => {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return num;
};

/**
 * Normalizes an incoming single or bulk workload payload entry into canonical DailyWorkload update fields.
 */
const normalizeWorkloadFields = (entry = {}, currentISTTime = getISTTimeStr()) => {
  const clusterKey = buildClusterKey(entry.clusterId);
  const effectiveClusterId = clusterKey === 'batch' ? null : clusterKey;

  const onsiteMinHours = parseWorkloadHours(entry.onsiteMinHours, 2);
  const onsiteMaxHours = parseWorkloadHours(entry.onsiteMaxHours, 10);
  const wfhMinHours = parseWorkloadHours(entry.wfhMinHours, 3);
  const wfhMaxHours = parseWorkloadHours(entry.wfhMaxHours, 10);

  const autoWfhEnabled = entry.autoWfhEnabled !== undefined ? Boolean(entry.autoWfhEnabled) : false;
  const autoWfhTime = normalizeHHmm(entry.autoWfhTime, '19:00');
  const autoOnsiteCheckoutEnabled = entry.autoOnsiteCheckoutEnabled !== undefined
    ? Boolean(entry.autoOnsiteCheckoutEnabled)
    : false;
  const autoOnsiteCheckoutTime = normalizeHHmm(entry.autoOnsiteCheckoutTime, '17:00');

  return {
    clusterKey,
    effectiveClusterId,
    setFields: {
      clusterId: effectiveClusterId,
      clusterKey,
      onsiteAllocated: Boolean(entry.onsiteAllocated),
      onsiteMinHours,
      onsiteMaxHours,
      wfhAllocated: Boolean(entry.wfhAllocated),
      wfhMinHours,
      wfhMaxHours,
      autoWfhEnabled,
      autoWfhTime,
      ...(autoWfhEnabled && currentISTTime < autoWfhTime ? { autoWfhGranted: false } : {}),
      autoOnsiteCheckoutEnabled,
      autoOnsiteCheckoutTime,
      ...(autoOnsiteCheckoutEnabled && currentISTTime < autoOnsiteCheckoutTime ? { autoOnsiteCheckoutDone: false } : {}),
      notes: entry.notes || ''
    },
    batchAutoFields: clusterKey === 'batch'
      ? {
          autoWfhEnabled,
          autoWfhTime,
          autoOnsiteCheckoutEnabled,
          autoOnsiteCheckoutTime
        }
      : null
  };
};

/**
 * Deduplicates bulk workload entries by clusterKey (latest entry wins).
 */
const dedupeBulkWorkloads = (entries = [], currentISTTime = getISTTimeStr()) => {
  if (!Array.isArray(entries)) return [];
  const byKey = new Map();
  for (const rawEntry of entries) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;
    const normalized = normalizeWorkloadFields(rawEntry, currentISTTime);
    byKey.set(normalized.clusterKey, normalized);
  }
  return Array.from(byKey.values());
};

/**
 * Maps an array of DailyWorkload documents into a { [clusterKey]: doc } dictionary.
 */
const buildWorkloadsByClusterMap = (docs = []) => {
  const map = {};
  if (!Array.isArray(docs)) return map;
  for (const dw of docs) {
    if (!dw) continue;
    const key = dw.clusterKey || buildClusterKey(dw.clusterId);
    map[key] = dw;
  }
  return map;
};

/**
 * Resolve effective override CheckInAccess & Attendance targets for one student given their cluster's DailyWorkload.
 */
const resolveOverridePolicyForStudent = ({
  studentClusterKey = 'batch',
  workloadsByCluster = {},
  existingGrantAccessType = null,
  isOnLeave = false,
  currentISTTime = getISTTimeStr()
}) => {
  const dw = workloadsByCluster?.[studentClusterKey] || workloadsByCluster?.batch || null;
  if (!dw) {
    return null;
  }

  const rawOnsiteAllocated = Boolean(dw.onsiteAllocated);
  const wfhAllocated = Boolean(dw.wfhAllocated);
  const onsiteMinHours = parseWorkloadHours(dw.onsiteMinHours, 2);
  const onsiteMaxHours = parseWorkloadHours(dw.onsiteMaxHours, 10);
  const wfhMinHours = parseWorkloadHours(dw.wfhMinHours, 3);
  const wfhMaxHours = parseWorkloadHours(dw.wfhMaxHours, 10);

  const autoWfhTime = normalizeHHmm(dw.autoWfhTime, '19:00');
  const autoOnsiteTime = normalizeHHmm(dw.autoOnsiteCheckoutTime, '17:00');
  const preferWfhByTime = wfhAllocated && (
    (dw.autoWfhEnabled && currentISTTime >= autoWfhTime) ||
    (dw.autoOnsiteCheckoutEnabled && currentISTTime >= autoOnsiteTime)
  );

  const onsiteAllocated = isOnLeave ? false : rawOnsiteAllocated;

  let accessType = null;
  if (isOnLeave) {
    accessType = wfhAllocated ? 'wfh' : null;
  } else if (existingGrantAccessType === 'wfh' && wfhAllocated) {
    accessType = 'wfh';
  } else if (existingGrantAccessType === 'on-site' && onsiteAllocated) {
    accessType = 'on-site';
  } else if (preferWfhByTime || !onsiteAllocated) {
    accessType = wfhAllocated ? 'wfh' : 'on-site';
  } else {
    accessType = 'on-site';
  }

  if (!rawOnsiteAllocated && !wfhAllocated) {
    return null;
  }

  if (isOnLeave && !wfhAllocated) {
    return {
      skipGrant: true,
      accessType: 'wfh',
      workHours: 0,
      minHours: 0,
      maxHours: 0,
      onsiteAllocated: false,
      onsiteMinHours,
      onsiteMaxHours,
      wfhAllocated: false,
      wfhMinHours,
      wfhMaxHours
    };
  }

  const effectiveMode = accessType || 'on-site';
  const activeMin = effectiveMode === 'wfh' ? wfhMinHours : onsiteMinHours;
  const activeMax = effectiveMode === 'wfh' ? wfhMaxHours : onsiteMaxHours;

  return {
    skipGrant: isOnLeave && !wfhAllocated,
    accessType: effectiveMode,
    workHours: activeMin,
    minHours: activeMin,
    maxHours: activeMax,
    onsiteAllocated,
    onsiteMinHours,
    onsiteMaxHours,
    wfhAllocated,
    wfhMinHours,
    wfhMaxHours
  };
};

/**
 * Return true when an Attendance record reflects an assigned/worked session
 * rather than an untouched Leave approval placeholder.
 */
const hasAssignedAttendanceRecord = (att) => {
  if (!att) return false;
  if (!att.isLeave && att.status !== 'Leave') return true;
  return Boolean(
    att.isActive ||
    (att.onsiteDurationSeconds || 0) > 0 ||
    (att.wfhDurationSeconds || 0) > 0 ||
    (att.sessionDurationSeconds || 0) > 0
  );
};

module.exports = {
  parseWorkloadHours,
  normalizeWorkloadFields,
  dedupeBulkWorkloads,
  buildWorkloadsByClusterMap,
  resolveOverridePolicyForStudent,
  hasAssignedAttendanceRecord
};
