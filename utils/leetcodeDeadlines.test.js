const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  TWENTY_FOUR_HOURS_MS,
  computeLeetcodeDeadlines,
  evaluateLeetcodeSubmissionWindow
} = require('./leetcodeDeadlines');

describe('computeLeetcodeDeadlines', () => {
  it('defaults rewardDeadline to the 24h deadline when omitted', () => {
    const now = new Date('2026-12-06T10:00:00.000Z');
    const result = computeLeetcodeDeadlines({ now });

    assert.equal(result.scheduledAt, null);
    assert.equal(result.deadline.getTime(), now.getTime() + TWENTY_FOUR_HOURS_MS);
    assert.equal(result.rewardDeadline.getTime(), result.deadline.getTime());
  });

  it('uses scheduledAt as the base release time when provided', () => {
    const scheduled = '2026-12-07T05:00:00.000Z';
    const customReward = '2026-12-07T11:00:00.000Z';
    const result = computeLeetcodeDeadlines({
      scheduledAt: scheduled,
      rewardDeadline: customReward
    });

    assert.equal(result.scheduledAt.toISOString(), scheduled);
    assert.equal(result.rewardDeadline.toISOString(), customReward);
    assert.equal(
      result.deadline.getTime(),
      new Date(scheduled).getTime() + TWENTY_FOUR_HOURS_MS
    );
  });

  it('throws when rewardDeadline is at or before release time', () => {
    const now = new Date('2026-12-06T10:00:00.000Z');
    assert.throws(
      () => computeLeetcodeDeadlines({ now, rewardDeadline: now.toISOString() }),
      (err) => Boolean(err && err.message)
    );
    assert.throws(
      () => computeLeetcodeDeadlines({ now, rewardDeadline: '2026-12-06T09:00:00.000Z' }),
      (err) => Boolean(err && err.message)
    );
  });

  it('throws when rewardDeadline exceeds the 24h submission deadline', () => {
    const now = new Date('2026-12-06T10:00:00.000Z');
    const tooLate = new Date(now.getTime() + TWENTY_FOUR_HOURS_MS + 60 * 1000).toISOString();
    assert.throws(
      () => computeLeetcodeDeadlines({ now, rewardDeadline: tooLate }),
      (err) => Boolean(err && err.message)
    );
  });
});

describe('evaluateLeetcodeSubmissionWindow', () => {
  const release = new Date('2026-12-06T10:00:00.000Z');
  const rewardCutoff = new Date('2026-12-06T16:00:00.000Z');
  const finalDeadline = new Date(release.getTime() + TWENTY_FOUR_HOURS_MS);
  const problem = {
    scheduledAt: release,
    rewardDeadline: rewardCutoff,
    deadline: finalDeadline
  };

  it('blocks submissions before scheduled unlock time', () => {
    const status = evaluateLeetcodeSubmissionWindow({
      problem,
      now: new Date('2026-12-06T09:30:00.000Z')
    });
    assert.equal(status.canSubmit, false);
    assert.equal(status.rewardEligible, false);
  });

  it('grants both coins/XP and streak on or before rewardDeadline', () => {
    const status = evaluateLeetcodeSubmissionWindow({
      problem,
      now: new Date('2026-12-06T16:00:00.000Z')
    });
    assert.equal(status.canSubmit, true);
    assert.equal(status.rewardEligible, true);
    assert.equal(status.streakEligible, true);
  });

  it('maintains streak without coins/XP between rewardDeadline and 24h close', () => {
    const status = evaluateLeetcodeSubmissionWindow({
      problem,
      now: new Date('2026-12-06T18:00:00.000Z')
    });
    assert.equal(status.canSubmit, true);
    assert.equal(status.rewardEligible, false);
    assert.equal(status.streakEligible, true);
  });

  it('closes submissions after the 24h deadline', () => {
    const status = evaluateLeetcodeSubmissionWindow({
      problem,
      now: new Date(finalDeadline.getTime() + 1000)
    });
    assert.equal(status.canSubmit, false);
    assert.equal(status.rewardEligible, false);
    assert.equal(status.streakEligible, false);
  });

  it('falls back to 24h deadline for legacy problems without rewardDeadline', () => {
    const legacyProblem = {
      scheduledAt: null,
      rewardDeadline: null,
      deadline: finalDeadline
    };
    const status = evaluateLeetcodeSubmissionWindow({
      problem: legacyProblem,
      now: new Date(finalDeadline.getTime() - 60 * 1000)
    });
    assert.equal(status.canSubmit, true);
    assert.equal(status.rewardEligible, true);
    assert.equal(status.streakEligible, true);
  });
});
