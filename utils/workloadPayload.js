const { buildClusterKey, resolveClusterTier, normalizeIdStr } = require('./clusterHelper');
const { normalizeHHmm, getISTTimeStr } = require('./autoWfhScheduler');

const isSundayDateStr = (dateStr = '') => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr))) return false;
  const [y, m, d] = String(dateStr).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 0;
};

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

/**
 * Scales daily check-in hours cleanly by Cluster B percentage (100/75/50/25) to nearest 0.5h.
 */
const scaleClusterBHours = (hours, workloadPercent = 100) => {
  const num = Number(hours);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const pct = [25, 50, 75, 100].includes(Number(workloadPercent)) ? Number(workloadPercent) : 100;
  if (pct === 100) return num;
  const rounded = Math.round(((num * pct) / 100) * 2) / 2;
  return Math.max(0.5, rounded);
};

const buildFestivalDateSet = (festivalDates = []) => {
  const set = new Set();
  for (const item of Array.isArray(festivalDates) ? festivalDates : []) {
    const ds = typeof item === 'string' ? item.trim() : String(item?.dateStr || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(ds)) {
      set.add(ds);
    }
  }
  return set;
};

/**
 * Resolves personalized Check-In hours & Sunday/Festival/WFH exclusions for one Cluster B student
 * using the Mentor-configured Cluster A / Batch DailyWorkload, approved Cluster B preferences,
 * and batch festival calendar. Cluster A & non-Cluster-B students return baseWorkload untouched.
 */
const resolveStudentEffectiveDailyWorkload = ({
  baseWorkload,
  enrollment = null,
  clusterTier = '',
  dateStr = '',
  festivalDateSet = null
}) => {
  if (!baseWorkload) return null;

  const tier = clusterTier || resolveClusterTier(
    enrollment?.clusterId?.name || enrollment?.clusterId?.workloadType || enrollment?.clusterNameSnapshot || ''
  );

  if (tier !== 'B') {
    return {
      ...baseWorkload,
      holidayExempt: false,
      holidayReason: '',
      appliedWorkloadPercent: 100,
      isClusterBScaled: false
    };
  }

  const prefs = enrollment?.clusterPreferences || {};
  const rawPct = prefs.workloadPercent ?? prefs.approvedWorkloadPercent;
  const pct = [25, 50, 75, 100].includes(Number(rawPct)) ? Number(rawPct) : 100;

  if (dateStr && isSundayDateStr(dateStr) && prefs.excludeSundayWorkload) {
    return {
      ...baseWorkload,
      onsiteAllocated: false,
      onsiteMinHours: 0,
      onsiteMaxHours: baseWorkload.onsiteMaxHours ?? 10,
      wfhAllocated: false,
      wfhMinHours: 0,
      wfhMaxHours: baseWorkload.wfhMaxHours ?? 10,
      autoWfhEnabled: false,
      autoOnsiteCheckoutEnabled: false,
      holidayExempt: true,
      holidayReason: 'Sunday Holiday (Cluster B preference)',
      appliedWorkloadPercent: pct,
      isClusterBScaled: true
    };
  }

  if (dateStr && festivalDateSet && festivalDateSet.has(dateStr) && prefs.excludeFestivalWorkload) {
    return {
      ...baseWorkload,
      onsiteAllocated: false,
      onsiteMinHours: 0,
      onsiteMaxHours: baseWorkload.onsiteMaxHours ?? 10,
      wfhAllocated: false,
      wfhMinHours: 0,
      wfhMaxHours: baseWorkload.wfhMaxHours ?? 10,
      autoWfhEnabled: false,
      autoOnsiteCheckoutEnabled: false,
      holidayExempt: true,
      holidayReason: 'Festival Holiday (Cluster B preference)',
      appliedWorkloadPercent: pct,
      isClusterBScaled: true
    };
  }

  const rawOnsiteMin = parseWorkloadHours(baseWorkload.onsiteMinHours, 2);
  const rawOnsiteMax = parseWorkloadHours(baseWorkload.onsiteMaxHours, 10);
  const rawWfhMin = parseWorkloadHours(baseWorkload.wfhMinHours, 3);
  const rawWfhMax = parseWorkloadHours(baseWorkload.wfhMaxHours, 10);

  // On-Site hours stay the same for every cluster/tier; only WFH hours scale by Cluster B %.
  const fixedOnsiteMin = baseWorkload.onsiteAllocated ? rawOnsiteMin : 0;
  const fixedOnsiteMax = baseWorkload.onsiteAllocated
    ? Math.max(fixedOnsiteMin || 1, rawOnsiteMax)
    : rawOnsiteMax;
  const excludeWfh = Boolean(prefs.excludeDailyWfhWorkload);
  const effectiveWfhAllocated = Boolean(baseWorkload.wfhAllocated) && !excludeWfh;
  const scaledWfhMin = effectiveWfhAllocated ? scaleClusterBHours(rawWfhMin, pct) : 0;

  return {
    ...baseWorkload,
    onsiteAllocated: Boolean(baseWorkload.onsiteAllocated),
    onsiteMinHours: fixedOnsiteMin,
    onsiteMaxHours: fixedOnsiteMax,
    wfhAllocated: effectiveWfhAllocated,
    wfhMinHours: scaledWfhMin,
    wfhMaxHours: Math.max(scaledWfhMin || 1, rawWfhMax),
    autoWfhEnabled: effectiveWfhAllocated ? Boolean(baseWorkload.autoWfhEnabled) : false,
    holidayExempt: false,
    holidayReason: '',
    appliedWorkloadPercent: pct,
    isClusterBScaled: true
  };
};

/**
 * Derives a default Cluster B DailyWorkload document automatically from Cluster A (or Batch Default)
 * keeping On-Site hours identical for everyone, scaling only WFH hours by active Cluster B %,
 * and preserving/accepting Cluster B CO (auto-checkout) & Auto-WFH schedule settings.
 */
const deriveClusterBWorkloadFromSource = ({
  sourceWorkload,
  clusterBId,
  clusterBEnrollments = [],
  existingClusterBWorkload = null,
  dateStr = '',
  festivalDateSet = null
}) => {
  if (!sourceWorkload || !clusterBId) return null;

  const pcts = (clusterBEnrollments || [])
    .map(e => Number(e?.clusterPreferences?.workloadPercent))
    .filter(p => [25, 50, 75, 100].includes(p));
  const avgPct = pcts.length > 0
    ? pcts.reduce((a, b) => a + b, 0) / pcts.length
    : 50;
  // Snap baseline preview hours cleanly to closest standard Cluster B tier (rounding up on exact midpoint tie)
  const snapTier = [100, 75, 50, 25].reduce((best, cand) =>
    Math.abs(cand - avgPct) < Math.abs(best - avgPct) ? cand : best
  , 100);

  const isFest = Boolean(dateStr && festivalDateSet && festivalDateSet.has(dateStr));
  const isSun = Boolean(dateStr && isSundayDateStr(dateStr));

  // On-Site stays the same as Cluster A / Batch Default; only WFH scales by Cluster B %
  const onsiteMinHours = sourceWorkload.onsiteAllocated
    ? parseWorkloadHours(sourceWorkload.onsiteMinHours, 4)
    : 0;
  const wfhMinHours = sourceWorkload.wfhAllocated
    ? scaleClusterBHours(parseWorkloadHours(sourceWorkload.wfhMinHours, 4), snapTier)
    : 0;

  const hasCustomAutoWfh = existingClusterBWorkload && typeof existingClusterBWorkload.autoWfhEnabled === 'boolean';
  const hasCustomAutoOnsite = existingClusterBWorkload && typeof existingClusterBWorkload.autoOnsiteCheckoutEnabled === 'boolean';

  return {
    clusterId: normalizeIdStr(clusterBId),
    clusterKey: normalizeIdStr(clusterBId),
    onsiteAllocated: Boolean(sourceWorkload.onsiteAllocated),
    onsiteMinHours,
    onsiteMaxHours: Math.max(onsiteMinHours || 1, parseWorkloadHours(sourceWorkload.onsiteMaxHours, 10)),
    wfhAllocated: Boolean(sourceWorkload.wfhAllocated),
    wfhMinHours,
    wfhMaxHours: Math.max(wfhMinHours || 1, parseWorkloadHours(sourceWorkload.wfhMaxHours, 10)),
    autoWfhEnabled: hasCustomAutoWfh ? existingClusterBWorkload.autoWfhEnabled : Boolean(sourceWorkload.autoWfhEnabled),
    autoWfhTime: normalizeHHmm(existingClusterBWorkload?.autoWfhTime || sourceWorkload.autoWfhTime, '19:00'),
    autoOnsiteCheckoutEnabled: hasCustomAutoOnsite ? existingClusterBWorkload.autoOnsiteCheckoutEnabled : Boolean(sourceWorkload.autoOnsiteCheckoutEnabled),
    autoOnsiteCheckoutTime: normalizeHHmm(existingClusterBWorkload?.autoOnsiteCheckoutTime || sourceWorkload.autoOnsiteCheckoutTime, '17:00'),
    notes: isFest
      ? `Auto-calculated from Cluster A (Festival date: excluded students exempt)`
      : isSun
      ? `Auto-calculated from Cluster A (Sunday: excluded students exempt)`
      : `Auto-calculated from Cluster A (On-Site same for all; WFH scaled to chosen % & exclusions)`
  };
};

module.exports = {
  parseWorkloadHours,
  normalizeWorkloadFields,
  dedupeBulkWorkloads,
  buildWorkloadsByClusterMap,
  resolveOverridePolicyForStudent,
  hasAssignedAttendanceRecord,
  scaleClusterBHours,
  buildFestivalDateSet,
  resolveStudentEffectiveDailyWorkload,
  deriveClusterBWorkloadFromSource
};
