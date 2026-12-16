const { resolveClusterTier, normalizeIdStr } = require('./clusterHelper');

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

/**
 * Computes LeetCode challenge release time, 24h final deadline (streak + submission close),
 * and optional earlier Coins/XP reward deadline.
 */
const computeLeetcodeDeadlines = ({
  scheduledAt = null,
  rewardDeadline = null,
  now = new Date(),
  requireFutureSchedule = false
} = {}) => {
  const baseNow = new Date(now);
  const releaseTime = scheduledAt ? new Date(scheduledAt) : baseNow;
  if (isNaN(releaseTime.getTime())) {
    const err = new Error('Invalid scheduled release date/time.');
    err.statusCode = 400;
    throw err;
  }

  if (scheduledAt && requireFutureSchedule && releaseTime <= baseNow) {
    const err = new Error('Scheduled release date/time must be in the future. Leave Schedule Release blank to release immediately.');
    err.statusCode = 400;
    throw err;
  }

  const finalDeadline = new Date(releaseTime.getTime() + TWENTY_FOUR_HOURS_MS);

  let effectiveRewardDeadline = finalDeadline;
  if (rewardDeadline !== null && rewardDeadline !== undefined && rewardDeadline !== '') {
    const parsedReward = new Date(rewardDeadline);
    if (isNaN(parsedReward.getTime())) {
      const err = new Error('Invalid Coins & XP deadline date/time.');
      err.statusCode = 400;
      throw err;
    }
    if (parsedReward <= releaseTime) {
      const err = new Error('Coins & XP deadline must be after the challenge release time.');
      err.statusCode = 400;
      throw err;
    }
    if (parsedReward > finalDeadline) {
      const err = new Error('Coins & XP deadline cannot exceed the 24-hour submission & streak deadline.');
      err.statusCode = 400;
      throw err;
    }
    effectiveRewardDeadline = parsedReward;
  }

  return {
    scheduledAt: scheduledAt ? releaseTime : null,
    releaseTime,
    deadline: finalDeadline,
    rewardDeadline: effectiveRewardDeadline
  };
};

/**
 * Evaluates whether a student submission is allowed (<= 24h deadline) and
 * whether it still qualifies for Coins & XP rewards (<= rewardDeadline).
 */
const evaluateLeetcodeSubmissionWindow = ({ problem, now = new Date() } = {}) => {
  if (!problem) {
    return { canSubmit: false, reason: 'Problem not found', rewardEligible: false, streakEligible: false };
  }
  const currentTime = new Date(now);

  if (problem.scheduledAt) {
    const sched = new Date(problem.scheduledAt);
    if (!isNaN(sched.getTime()) && currentTime < sched) {
      return {
        canSubmit: false,
        reason: 'This challenge has not unlocked yet.',
        rewardEligible: false,
        streakEligible: false
      };
    }
  }

  const finalDeadline = new Date(problem.deadline);
  if (isNaN(finalDeadline.getTime()) || currentTime > finalDeadline) {
    return {
      canSubmit: false,
      reason: '24-hour submission & streak deadline has passed.',
      rewardEligible: false,
      streakEligible: false
    };
  }

  const rewardCutoff = problem.rewardDeadline ? new Date(problem.rewardDeadline) : finalDeadline;
  const rewardEligible = !isNaN(rewardCutoff.getTime()) ? currentTime <= rewardCutoff : true;

  return {
    canSubmit: true,
    reason: null,
    rewardEligible,
    streakEligible: true,
    rewardDeadline: rewardCutoff,
    deadline: finalDeadline
  };
};

/**
 * Selects studentIds whose codingStreak should be reset when an assigned LeetCode challenge expires.
 * When `problem.optionalForClusterB` is enabled, Cluster B students who skipped the challenge keep their streak.
 */
const selectLeetcodeStreakResetStudentIds = ({
  problem,
  enrollments = [],
  submittedStudentIds = []
} = {}) => {
  if (!problem) return [];
  const submittedSet = new Set((submittedStudentIds || []).map(id => normalizeIdStr(id)).filter(Boolean));
  const optionalForClusterB = Boolean(problem.optionalForClusterB);
  const resetIds = new Set();

  for (const enr of enrollments || []) {
    if (!enr || !enr.studentId) continue;
    const sId = normalizeIdStr(enr.studentId);
    if (!sId || submittedSet.has(sId)) continue;

    if (optionalForClusterB) {
      const tier = resolveClusterTier(enr.clusterId || enr.clusterNameSnapshot || '');
      if (tier === 'B') continue;
    }
    resetIds.add(sId);
  }
  return Array.from(resetIds);
};

/**
 * Checks whether a student who did not solve yesterday can preserve their streak today
 * because every missed challenge whose deadline fell between `prevSolvedDate` and `now`
 * was optional for their cluster tier (or none existed).
 */
const shouldPreserveCodingStreakAcrossGap = ({
  prevSolvedDate,
  now = new Date(),
  expiredProblems = [],
  submittedProblemIds = [],
  tierByBatchMap = new Map()
} = {}) => {
  if (!prevSolvedDate) return false;
  const prevMs = new Date(prevSolvedDate).getTime();
  const nowMs = new Date(now).getTime();
  if (isNaN(prevMs) || isNaN(nowMs) || prevMs >= nowMs) return false;

  const submittedSet = new Set((submittedProblemIds || []).map(id => normalizeIdStr(id)).filter(Boolean));
  for (const p of expiredProblems || []) {
    if (!p || !p._id || !p.deadline) continue;
    const dlMs = new Date(p.deadline).getTime();
    if (isNaN(dlMs) || dlMs <= prevMs || dlMs >= nowMs) continue;
    if (submittedSet.has(normalizeIdStr(p._id))) continue;

    const batchStr = normalizeIdStr(p.batchId);
    const tier = tierByBatchMap instanceof Map
      ? (tierByBatchMap.get(batchStr) || 'other')
      : 'other';

    if (p.clusterId) {
      const pTier = resolveClusterTier(p.clusterId || p.clusterNameSnapshot || '');
      if (pTier !== 'other' && tier !== 'other' && pTier !== tier) {
        continue;
      }
    }
    if (p.optionalForClusterB && tier === 'B') {
      continue;
    }
    // Found at least one missed mandatory challenge in the gap
    return false;
  }
  return true;
};

module.exports = {
  TWENTY_FOUR_HOURS_MS,
  computeLeetcodeDeadlines,
  evaluateLeetcodeSubmissionWindow,
  selectLeetcodeStreakResetStudentIds,
  shouldPreserveCodingStreakAcrossGap
};
