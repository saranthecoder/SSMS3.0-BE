const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

/**
 * Computes LeetCode challenge release time, 24h final deadline (streak + submission close),
 * and optional earlier Coins/XP reward deadline.
 */
const computeLeetcodeDeadlines = ({ scheduledAt = null, rewardDeadline = null, now = new Date() } = {}) => {
  const releaseTime = scheduledAt ? new Date(scheduledAt) : new Date(now);
  if (isNaN(releaseTime.getTime())) {
    const err = new Error('Invalid scheduled release date/time.');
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

module.exports = {
  TWENTY_FOUR_HOURS_MS,
  computeLeetcodeDeadlines,
  evaluateLeetcodeSubmissionWindow
};
