const getISTDateStr = (date = new Date()) => {
  const istTime = new Date(new Date(date).toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const year = istTime.getFullYear();
  const month = String(istTime.getMonth() + 1).padStart(2, '0');
  const day = String(istTime.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const getISTWeekday = (dateStr) => {
  // Using noon IST avoids any midnight boundary ambiguity
  const d = new Date(`${dateStr}T12:00:00+05:30`);
  return isNaN(d.getTime()) ? null : d.getUTCDay(); // 0=Sun, 6=Sat (with +05:30 noon -> 06:30 UTC same calendar day)
};

const addCalendarDays = (dateStr, delta) => {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
};

const isTrainingDay = (dateStr, daysPerWeek = 6) => {
  const wd = getISTWeekday(dateStr);
  if (wd === null) return true;
  const dpw = Number(daysPerWeek) || 6;
  if (dpw >= 7) return true;
  if (dpw === 5) return wd !== 0 && wd !== 6; // Mon-Fri
  return wd !== 0; // Mon-Sat (default 6 days/week)
};

/**
 * Counts how many training days occur when stepping from `fromDateStr` (exclusive)
 * to `toDateStr` (inclusive or reverse if `toDateStr < fromDateStr`).
 */
const countTrainingDayDelta = (fromDateStr, toDateStr, daysPerWeek = 6) => {
  if (!fromDateStr || !toDateStr || fromDateStr === toDateStr) return 0;
  const forward = toDateStr > fromDateStr;
  const step = forward ? 1 : -1;
  let cur = fromDateStr;
  let delta = 0;
  let guard = 0;
  while (cur !== toDateStr && guard < 3650) {
    cur = addCalendarDays(cur, step);
    if (isTrainingDay(cur, daysPerWeek)) {
      delta += step;
    }
    guard += 1;
  }
  return delta;
};

/**
 * Computes effective (week, day) from a mentor's profile taskSequenceConfig for a given date (defaults to today IST).
 */
const resolveEffectiveWeekAndDay = (config = {}, targetDate = new Date()) => {
  const daysPerWeek = [5, 6, 7].includes(Number(config?.daysPerWeek)) ? Number(config.daysPerWeek) : 6;
  const anchorWeek = Math.max(1, parseInt(config?.anchorWeek, 10) || 1);
  const anchorDay = Math.min(daysPerWeek, Math.max(1, parseInt(config?.anchorDay, 10) || 1));
  const autoAdvanceDaily = config?.autoAdvanceDaily !== false;
  const todayStr = getISTDateStr(targetDate);
  const anchorDateStr = (config?.anchorDateStr && /^\d{4}-\d{2}-\d{2}$/.test(config.anchorDateStr))
    ? config.anchorDateStr
    : todayStr;

  if (!autoAdvanceDaily || anchorDateStr === todayStr) {
    return {
      week: anchorWeek,
      day: anchorDay,
      daysPerWeek,
      autoAdvanceDaily,
      anchorWeek,
      anchorDay,
      anchorDateStr,
      dateStr: todayStr,
      prefix: `W${anchorWeek}D${anchorDay}`
    };
  }

  const trainingDelta = countTrainingDayDelta(anchorDateStr, todayStr, daysPerWeek);
  const zeroBased = Math.max(0, (anchorWeek - 1) * daysPerWeek + (anchorDay - 1) + trainingDelta);
  const week = Math.floor(zeroBased / daysPerWeek) + 1;
  const day = (zeroBased % daysPerWeek) + 1;

  return {
    week,
    day,
    daysPerWeek,
    autoAdvanceDaily,
    anchorWeek,
    anchorDay,
    anchorDateStr,
    dateStr: todayStr,
    prefix: `W${week}D${day}`
  };
};

/**
 * Formats a cluster name into its task title suffix:
 * - Common / Batch-wide (empty name) -> ''
 * - 'Cluster A' -> 'C_A'
 * - 'Cluster B' -> 'C_B'
 * - 'Cluster 1' -> 'C_1'
 * - 'Alpha' -> 'C_ALPHA'
 */
const formatClusterCodeSuffix = (clusterName = '') => {
  const raw = String(clusterName || '').trim();
  if (!raw) return '';

  const clusterMatch = raw.match(/^cluster\s*[-_:\s]*([a-z0-9_ ]+)$/i);
  const tokenRaw = clusterMatch ? clusterMatch[1] : raw;
  const cleanToken = tokenRaw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

  if (!cleanToken) return '';
  return `C_${cleanToken}`;
};

const buildSequentialTaskTitle = ({ week, day, taskNumber, clusterName = '' }) => {
  const w = Math.max(1, parseInt(week, 10) || 1);
  const d = Math.max(1, parseInt(day, 10) || 1);
  const t = Math.max(1, parseInt(taskNumber, 10) || 1);
  const suffix = formatClusterCodeSuffix(clusterName);
  return `W${w}D${d}T${t}${suffix}`;
};

const parseSequentialTaskTitle = (title = '') => {
  const str = String(title || '').trim();
  const match = str.match(/^W(\d+)D(\d+)T(\d+)(?:\s*C_([A-Za-z0-9_]+))?(?:\s|[-:]|$)/i);
  if (!match) return null;
  return {
    week: Number(match[1]),
    day: Number(match[2]),
    taskNumber: Number(match[3]),
    clusterCode: match[4] ? `C_${match[4].toUpperCase()}` : ''
  };
};

/**
 * Given existing tasks for a batch in a specific (week, day), computes the next
 * sequential task number (max + 1) per stream ('common' and each clusterId),
 * while avoiding collisions with any existing title in the same (week, day) (including legacy spaced titles like "W3D2T2 C_B" or plain "W3D2T2" under a cluster).
 */
const computeNextTaskNumbers = ({ tasks = [], clusters = [], week, day }) => {
  const w = Math.max(1, parseInt(week, 10) || 1);
  const d = Math.max(1, parseInt(day, 10) || 1);

  const clusterCodeToId = new Map();
  const clusterNameByKey = { common: '' };
  for (const c of clusters || []) {
    if (!c || !c._id) continue;
    const cid = String(c._id);
    clusterNameByKey[cid] = c.name || '';
    const suffix = formatClusterCodeSuffix(c.name || '');
    if (suffix) clusterCodeToId.set(suffix.toUpperCase(), cid);
  }

  const maxByStream = { common: 0 };
  for (const c of clusters || []) {
    if (c && c._id) maxByStream[String(c._id)] = 0;
  }

  const usedTitleKeys = new Set();

  for (const task of tasks || []) {
    const rawTitle = String(task?.title || '').trim();
    if (!rawTitle) continue;
    const parsed = parseSequentialTaskTitle(rawTitle);
    if (!parsed || parsed.week !== w || parsed.day !== d) continue;

    // Normalize both spaced ("W3D2T2 C_B") and compact ("W3D2T2C_B") title forms for collision detection
    const canonicalKey = `W${parsed.week}D${parsed.day}T${parsed.taskNumber}${parsed.clusterCode}`.toUpperCase();
    usedTitleKeys.add(canonicalKey);
    usedTitleKeys.add(rawTitle.replace(/\s+/g, '').toUpperCase());

    let streamKey = task?.clusterId ? String(task.clusterId._id || task.clusterId) : '';
    if (!streamKey && parsed.clusterCode) {
      streamKey = clusterCodeToId.get(parsed.clusterCode.toUpperCase()) || '';
    }
    if (!streamKey) streamKey = 'common';

    const prevMax = maxByStream[streamKey] || 0;
    if (parsed.taskNumber > prevMax) {
      maxByStream[streamKey] = parsed.taskNumber;
    }

    // Legacy tasks that were assigned to a cluster WITHOUT a cluster suffix (e.g. title "W3D2T2" on Cluster A)
    // still occupy plain W#D#T# slots, so Common must skip past them instead of creating duplicate "W3D2T2".
    if (!parsed.clusterCode && parsed.taskNumber > (maxByStream.common || 0)) {
      maxByStream.common = parsed.taskNumber;
    }
  }

  const nextNumbers = {};
  for (const [k, maxVal] of Object.entries(maxByStream)) {
    let candidate = maxVal + 1;
    const cName = clusterNameByKey[k] || '';
    while (
      usedTitleKeys.has(
        buildSequentialTaskTitle({ week: w, day: d, taskNumber: candidate, clusterName: cName }).toUpperCase()
      )
    ) {
      candidate += 1;
    }
    nextNumbers[k] = candidate;
  }
  return { maxByStream, nextNumbers };
};

module.exports = {
  getISTDateStr,
  isTrainingDay,
  countTrainingDayDelta,
  resolveEffectiveWeekAndDay,
  formatClusterCodeSuffix,
  buildSequentialTaskTitle,
  parseSequentialTaskTitle,
  computeNextTaskNumbers
};
