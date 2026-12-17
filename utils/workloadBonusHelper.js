const { normalizeIdStr } = require('./clusterHelper');

const WORKLOAD_BONUS_TIERS = Object.freeze([
  { milestone: 25, coins: 1000 },
  { milestone: 50, coins: 2000 },
  { milestone: 75, coins: 5000 },
  { milestone: 100, coins: 10000 }
]);

const WORKLOAD_BONUS_TRACKS = Object.freeze({
  onsite: { key: 'onsite', label: 'Daily Onsite Work', workloadCategory: 'regular_classroom' },
  wfh: { key: 'wfh', label: 'Daily WFH Work', workloadCategory: 'daily_wfh' }
});

const getISTDateStr = (date = new Date()) => {
  const istTime = new Date(date.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const y = istTime.getFullYear();
  const m = String(istTime.getMonth() + 1).padStart(2, '0');
  const d = String(istTime.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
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
  dateStr = ''
}) => {
  const resolvedDateStr = dateStr || getISTDateStr(now);
  const resolvedExpiry = expiresAt || getTodayBonusExpiryIST(resolvedDateStr);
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

  const milestones = WORKLOAD_BONUS_TIERS.map(({ milestone, coins }) => {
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
 * Evaluates both Daily Onsite Work and Daily WFH Work bonus trackers for today.
 */
const buildDailyWorkloadBonusSummary = ({
  onsiteTasks = [],
  wfhTasks = [],
  completedTaskIdSet = new Set(),
  claims = [],
  now = new Date(),
  dateStr = ''
}) => {
  const resolvedDateStr = dateStr || getISTDateStr(now);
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
    tasks: onsiteTasks,
    completedTaskIdSet,
    claimedMilestonesSet: claimedOnsite,
    now,
    expiresAt,
    dateStr: resolvedDateStr
  });

  const wfh = buildTrackBonusStatus({
    track: 'wfh',
    label: WORKLOAD_BONUS_TRACKS.wfh.label,
    tasks: wfhTasks,
    completedTaskIdSet,
    claimedMilestonesSet: claimedWfh,
    now,
    expiresAt,
    dateStr: resolvedDateStr
  });

  return {
    title: 'SaRu Workload Bonus',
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
  WORKLOAD_BONUS_TRACKS,
  getISTDateStr,
  getPreviousISTDateStr,
  getTodayBonusExpiryIST,
  isSubmissionCompletedBeforeExpiry,
  isTaskScheduledForTodayIST,
  buildTrackBonusStatus,
  buildDailyWorkloadBonusSummary
};
