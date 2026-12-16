const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  TWENTY_FOUR_HOURS_MS,
  computeLeetcodeDeadlines,
  evaluateLeetcodeSubmissionWindow,
  selectLeetcodeStreakResetStudentIds,
  shouldPreserveCodingStreakAcrossGap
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

  it('rejects past scheduledAt when requireFutureSchedule is enabled', () => {
    const now = new Date('2026-12-15T17:33:00.000Z');
    assert.throws(
      () => computeLeetcodeDeadlines({
        now,
        scheduledAt: '2026-12-14T23:30:00.000Z',
        requireFutureSchedule: true
      }),
      (err) => err && err.statusCode === 400 && /future/i.test(err.message)
    );

    const validFuture = computeLeetcodeDeadlines({
      now,
      scheduledAt: '2026-12-15T23:30:00.000Z',
      requireFutureSchedule: true
    });
    assert.equal(validFuture.scheduledAt.toISOString(), '2026-12-15T23:30:00.000Z');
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

describe('Cluster B Optional LeetCode Streak Protection', () => {
  it('exempts missing Cluster B students from streak reset when optionalForClusterB is true while still resetting Cluster A', () => {
    const enrollments = [
      { studentId: 'a1', clusterId: { name: 'Cluster A' } },
      { studentId: 'a2', clusterId: { name: 'Cluster A' } },
      { studentId: 'b1', clusterId: { name: 'Cluster B', workloadType: 'flexible' } },
      { studentId: 'b2', clusterNameSnapshot: 'Cluster B' }
    ];

    const resetOptionalB = selectLeetcodeStreakResetStudentIds({
      problem: { _id: 'p1', clusterId: null, optionalForClusterB: true },
      enrollments,
      submittedStudentIds: ['a1', 'b2']
    });
    assert.deepEqual(resetOptionalB, ['a2']);

    const resetMandatoryAll = selectLeetcodeStreakResetStudentIds({
      problem: { _id: 'p2', clusterId: null, optionalForClusterB: false },
      enrollments,
      submittedStudentIds: ['a1']
    });
    assert.deepEqual(resetMandatoryAll, ['a2', 'b1', 'b2']);
  });

  it('continues codingStreak across skipped days only when missed expired problems were optional for Cluster B', () => {
    const day1 = new Date('2026-12-13T10:00:00.000Z');
    const day2Deadline = new Date('2026-12-14T18:00:00.000Z');
    const day3 = new Date('2026-12-15T10:00:00.000Z');
    const tierByBatchMap = new Map([['batch1', 'B']]);

    assert.equal(shouldPreserveCodingStreakAcrossGap({
      prevSolvedDate: day1,
      now: day3,
      expiredProblems: [
        { _id: 'optP', batchId: 'batch1', clusterId: null, optionalForClusterB: true, deadline: day2Deadline }
      ],
      submittedProblemIds: [],
      tierByBatchMap
    }), true);

    assert.equal(shouldPreserveCodingStreakAcrossGap({
      prevSolvedDate: day1,
      now: day3,
      expiredProblems: [
        { _id: 'mandP', batchId: 'batch1', clusterId: null, optionalForClusterB: false, deadline: day2Deadline }
      ],
      submittedProblemIds: [],
      tierByBatchMap
    }), false);
  });
});
