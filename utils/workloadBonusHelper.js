const { normalizeIdStr } = require('./clusterHelper');

const WORKLOAD_BONUS_TIERS = Object.freeze([
  { milestone: 25, coins: 1000 },
  { milestone: 50, coins: 2000 },
  { milestone: 75, coins: 5000 },
  { milestone: 100, coins: 10000 }
]);

const SUNDAY_SPECIAL_BONUS_MULTIPLIER = 2;
const FESTIVAL_SPECIAL_BONUS_MULTIPLIER = 3;

const WORKLOAD_BONUS_TRACKS = Object.freeze({
  onsite: { key: 'onsite', label: 'Daily Onsite Work', workloadCategory: 'regular_classroom' },
  wfh: {
    key: 'wfh',
    label: 'Daily WFH Work',
    sundayLabel: 'Sunday Special WFH Work',
    festivalLabel: 'Festival Special WFH Work',
    workloadCategory: 'daily_wfh'
  }
});

const getISTDateStr = (date = new Date()) => {
  const istTime = new Date(date.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const y = istTime.getFullYear();
  const m = String(istTime.getMonth() + 1).padStart(2, '0');
  const d = String(istTime.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

const isSundayIST = (dateStr = getISTDateStr()) => {
  if (!dateStr) return false;
  const d = new Date(`${String(dateStr).trim()}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.getUTCDay() === 0;
};

/**
 * Matches a YYYY-MM-DD IST date string against a batch's festivalDates array.
 * Returns { dateStr, name } when matched, or null otherwise.
 */
const resolveFestivalDateEntry = (festivalDates = [], dateStr = getISTDateStr()) => {
  const target = String(dateStr || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(target) || !Array.isArray(festivalDates)) return null;
  for (const item of festivalDates) {
    const ds = typeof item === 'string' ? item.trim() : String(item?.dateStr || '').trim();
    if (ds === target) {
      const name = typeof item === 'string'
        ? 'Festival Holiday'
        : (String(item?.name || '').trim() || 'Festival Holiday');
      return { dateStr: ds, name };
    }
  }
  return null;
};

/**
 * Single source of truth for Special Day bonuses (IST).
 * Priority: Festival Special (3x, Purple Gold) > Sunday Special (2x, Gold) > Normal (1x).
 */
const resolveSpecialDayContext = ({ dateStr = getISTDateStr(), festivalDates = [] } = {}) => {
  const resolvedDateStr = String(dateStr || '').trim() || getISTDateStr();
  const festivalEntry = resolveFestivalDateEntry(festivalDates, resolvedDateStr);
  if (festivalEntry) {
    return {
      dateStr: resolvedDateStr,
      specialType: 'festival',
      isFestivalSpecial: true,
      isSundaySpecial: false,
      festivalName: festivalEntry.name,
      multiplier: FESTIVAL_SPECIAL_BONUS_MULTIPLIER,
      theme: 'purple-gold',
      title: `SaRu Workload Bonus — Festival Special (${festivalEntry.name})`,
      wfhOnly: true,
      mobileExempt: true
    };
  }
  if (isSundayIST(resolvedDateStr)) {
    return {
      dateStr: resolvedDateStr,
      specialType: 'sunday',
      isFestivalSpecial: false,
      isSundaySpecial: true,
      festivalName: null,
      multiplier: SUNDAY_SPECIAL_BONUS_MULTIPLIER,
      theme: 'gold',
      title: 'SaRu Workload Bonus — Sunday Special',
      wfhOnly: true,
      mobileExempt: true
    };
  }
  return {
    dateStr: resolvedDateStr,
    specialType: 'none',
    isFestivalSpecial: false,
    isSundaySpecial: false,
    festivalName: null,
    multiplier: 1,
    theme: null,
    title: 'SaRu Workload Bonus',
    wfhOnly: false,
    mobileExempt: false
  };
};

const getPreviousISTDateStr = (dateStr = getISTDateStr()) => {
  const baseMs = new Date(`${dateStr}T00:00:00+05:30`).getTime();
  return getISTDateStr(new Date(baseMs - 12 * 3600 * 1000));
};

/**
 * Returns the 11:59:59 PM IST expiry Date for a given YYYY-MM-DD IST day.
 */
const getTodayBonusExpiryIST = (dateStr = getISTDateStr()) => (
  new Date(`${dateStr}T23:59:59+05:30`)
);

const isSubmissionCompletedBeforeExpiry = (submission, dateStr) => {
  if (!submission || submission.status === 'resubmit') return false;
  const subTimeRaw = submission.submittedAt || submission.createdAt;
  if (!subTimeRaw) return true;
  const subMs = new Date(subTimeRaw).getTime();
  if (Number.isNaN(subMs)) return true;
  return subMs <= getTodayBonusExpiryIST(dateStr).getTime();
};

const isTaskScheduledForTodayIST = (task, todayDateStr = getISTDateStr(), effectiveScheduledAt = null) => {
  const ref = effectiveScheduledAt ?? task?.allocationMeta?.scheduledAt ?? task?.scheduledAt ?? task?.createdAt;
  if (!ref) return false;
  const d = new Date(ref);
  if (Number.isNaN(d.getTime())) return false;
  return getISTDateStr(d) === todayDateStr;
};

/**
 * Computes milestone lock/unlock/claimed state for a single daily bonus track
 * ('onsite' or 'wfh') enforcing the 11:59 PM IST same-day expiry cutoff.
 */
const buildTrackBonusStatus = ({
  track,
  label,
  tasks = [],
  completedTaskIdSet = new Set(),
  claimedMilestonesSet = new Set(),
  now = new Date(),
  expiresAt = null,
  dateStr = '',
  multiplier = 1,
  enabled = true
}) => {
  const resolvedDateStr = dateStr || getISTDateStr(now);
  const resolvedExpiry = expiresAt || getTodayBonusExpiryIST(resolvedDateStr);
  const effectiveMultiplier = Math.max(1, Number(multiplier) || 1);

  if (!enabled) {
    return {
      track,
      label,
      enabled: false,
      multiplier: 0,
      total: 0,
      completed: 0,
      pending: 0,
      percent: 0,
      unlockedCoins: 0,
      claimedCoins: 0,
      milestones: []
    };
  }

  const total = Array.isArray(tasks) ? tasks.length : 0;

  let completed = 0;
  for (const t of tasks || []) {
    const tid = normalizeIdStr(t?._id || t?.taskId || t);
    if (tid && completedTaskIdSet.has(tid)) {
      completed += 1;
    }
  }
  const pending = Math.max(0, total - completed);
  const percent = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
  const isBeforeCutoff = now.getTime() <= resolvedExpiry.getTime();

  let unlockedCoins = 0;
  let claimedCoins = 0;

  const milestones = WORKLOAD_BONUS_TIERS.map(({ milestone, coins: baseCoins }) => {
    const coins = baseCoins * effectiveMultiplier;
    const claimed = claimedMilestonesSet.has(milestone);
    const eligible = total > 0 && percent >= milestone;
    const unlocked = eligible && isBeforeCutoff && !claimed;
    const autoClaimEligible = eligible && !claimed;
    const expired = !claimed && !isBeforeCutoff;
    const status = claimed ? 'claimed' : (unlocked ? 'unlocked' : (expired ? 'expired' : 'locked'));

    if (unlocked) unlockedCoins += coins;
    if (claimed) claimedCoins += coins;

    return {
      milestone,
      coins,
      baseCoins,
      status,
      eligible,
      unlocked,
      autoClaimEligible,
      claimed,
      expired
    };
  });

  return {
    track,
    label,
    enabled: true,
    multiplier: effectiveMultiplier,
    total,
    completed,
    pending,
    percent,
    unlockedCoins,
    claimedCoins,
    milestones
  };
};

/**
 * Evaluates daily bonus trackers for today.
 * Priority: Festival Special (3x, WFH-only, Purple Gold) > Sunday Special (2x, WFH-only, Gold) > Normal (1x).
 */
const buildDailyWorkloadBonusSummary = ({
  onsiteTasks = [],
  wfhTasks = [],
  completedTaskIdSet = new Set(),
  claims = [],
  now = new Date(),
  dateStr = '',
  festivalDates = []
}) => {
  const resolvedDateStr = dateStr || getISTDateStr(now);
  const special = resolveSpecialDayContext({ dateStr: resolvedDateStr, festivalDates });
  const wfhOnly = special.wfhOnly;
  const wfhMultiplier = special.multiplier;
  const expiresAt = getTodayBonusExpiryIST(resolvedDateStr);
  const msRemainingToday = Math.max(0, expiresAt.getTime() - now.getTime());

  const claimedOnsite = new Set();
  const claimedWfh = new Set();
  for (const c of claims || []) {
    if (!c || (c.dateStr && c.dateStr !== resolvedDateStr)) continue;
    if (c.track === 'onsite') claimedOnsite.add(Number(c.milestone));
    else if (c.track === 'wfh') claimedWfh.add(Number(c.milestone));
  }

  const onsite = buildTrackBonusStatus({
    track: 'onsite',
    label: WORKLOAD_BONUS_TRACKS.onsite.label,
    tasks: wfhOnly ? [] : onsiteTasks,
    completedTaskIdSet,
    claimedMilestonesSet: claimedOnsite,
    now,
    expiresAt,
    dateStr: resolvedDateStr,
    multiplier: 1,
    enabled: !wfhOnly
  });

  const wfhLabel = special.isFestivalSpecial
    ? WORKLOAD_BONUS_TRACKS.wfh.festivalLabel
    : special.isSundaySpecial
      ? WORKLOAD_BONUS_TRACKS.wfh.sundayLabel
      : WORKLOAD_BONUS_TRACKS.wfh.label;

  const wfh = buildTrackBonusStatus({
    track: 'wfh',
    label: wfhLabel,
    tasks: wfhTasks,
    completedTaskIdSet,
    claimedMilestonesSet: claimedWfh,
    now,
    expiresAt,
    dateStr: resolvedDateStr,
    multiplier: wfhMultiplier,
    enabled: true
  });

  return {
    title: special.title,
    specialType: special.specialType,
    specialTheme: special.theme,
    isFestivalSpecial: special.isFestivalSpecial,
    festivalName: special.festivalName,
    isSundaySpecial: special.isSundaySpecial,
    bonusMultiplier: wfhMultiplier,
    dateStr: resolvedDateStr,
    expiresAtIso: expiresAt.toISOString(),
    cutoffLabel: '11:59 PM IST',
    msRemainingToday,
    isExpired: msRemainingToday <= 0,
    totalUnlockedCoins: onsite.unlockedCoins + wfh.unlockedCoins,
    totalClaimedCoins: onsite.claimedCoins + wfh.claimedCoins,
    tracks: { onsite, wfh }
  };
};

module.exports = {
  WORKLOAD_BONUS_TIERS,
  SUNDAY_SPECIAL_BONUS_MULTIPLIER,
  FESTIVAL_SPECIAL_BONUS_MULTIPLIER,
  WORKLOAD_BONUS_TRACKS,
  getISTDateStr,
  isSundayIST,
  resolveFestivalDateEntry,
  resolveSpecialDayContext,
  getPreviousISTDateStr,
  getTodayBonusExpiryIST,
  isSubmissionCompletedBeforeExpiry,
  isTaskScheduledForTodayIST,
  buildTrackBonusStatus,
  buildDailyWorkloadBonusSummary
};
