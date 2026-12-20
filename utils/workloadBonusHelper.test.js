import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDailyWorkloadBonusSummary,
  getPreviousISTDateStr,
  getTodayBonusExpiryIST,
  isSubmissionCompletedBeforeExpiry,
  isSundayIST,
  isTaskScheduledForTodayIST
} from './workloadBonusHelper.js';

test('buildDailyWorkloadBonusSummary unlocks 25/50/75/100% tiers (1000/2000/5000/10000 coins) per track separately', () => {
  const dateStr = '2026-12-17';
  const now = new Date('2026-12-17T21:00:00+05:30');
  const onsiteTasks = [{ _id: 'o1' }, { _id: 'o2' }, { _id: 'o3' }, { _id: 'o4' }];
  const wfhTasks = [{ _id: 'w1' }, { _id: 'w2' }, { _id: 'w3' }, { _id: 'w4' }];
  const completedTaskIdSet = new Set(['o1', 'o2', 'o3', 'o4', 'w1', 'w2']); // Onsite 100%, WFH 50%

  const summary = buildDailyWorkloadBonusSummary({
    onsiteTasks,
    wfhTasks,
    completedTaskIdSet,
    claims: [{ track: 'onsite', milestone: 25, dateStr }],
    now,
    dateStr
  });

  assert.equal(summary.title, 'SaRu Workload Bonus');
  assert.equal(summary.isExpired, false);
  assert.equal(summary.tracks.onsite.percent, 100);
  assert.equal(summary.tracks.onsite.claimedCoins, 1000);
  assert.equal(summary.tracks.onsite.unlockedCoins, 2000 + 5000 + 10000);
  assert.deepEqual(
    summary.tracks.onsite.milestones.map(m => [m.milestone, m.status, m.coins]),
    [
      [25, 'claimed', 1000],
      [50, 'unlocked', 2000],
      [75, 'unlocked', 5000],
      [100, 'unlocked', 10000]
    ]
  );

  assert.equal(summary.tracks.wfh.percent, 50);
  assert.equal(summary.tracks.wfh.unlockedCoins, 1000 + 2000);
  assert.deepEqual(
    summary.tracks.wfh.milestones.map(m => [m.milestone, m.status]),
    [
      [25, 'unlocked'],
      [50, 'unlocked'],
      [75, 'locked'],
      [100, 'locked']
    ]
  );
  assert.equal(summary.totalUnlockedCoins, 20000);
  assert.equal(summary.totalClaimedCoins, 1000);
});

test('buildDailyWorkloadBonusSummary expires unclaimed bonuses strictly after 11:59 PM IST cutoff', () => {
  const dateStr = '2026-12-17';
  const afterMidnight = new Date('2026-12-18T00:00:05+05:30');
  const expiry = getTodayBonusExpiryIST(dateStr);
  assert.ok(afterMidnight.getTime() > expiry.getTime());

  const summary = buildDailyWorkloadBonusSummary({
    onsiteTasks: [{ _id: 'o1' }],
    wfhTasks: [],
    completedTaskIdSet: new Set(['o1']),
    claims: [{ track: 'onsite', milestone: 25, dateStr }],
    now: afterMidnight,
    dateStr
  });

  assert.equal(summary.isExpired, true);
  assert.equal(summary.tracks.onsite.unlockedCoins, 0);
  assert.deepEqual(
    summary.tracks.onsite.milestones.map(m => m.status),
    ['claimed', 'expired', 'expired', 'expired']
  );

  assert.equal(isTaskScheduledForTodayIST({ scheduledAt: '2026-12-17T18:00:00+05:30' }, dateStr), true);
  assert.equal(isTaskScheduledForTodayIST({ scheduledAt: '2026-12-16T18:00:00+05:30' }, dateStr), false);
});

test('auto-claim eligibility respects 11:59 PM IST submission timestamp cutoff and skips already claimed milestones', () => {
  const dateStr = '2026-12-17';
  assert.equal(getPreviousISTDateStr('2026-12-18'), '2026-12-17');

  const onTimeSub = { status: 'graded', submittedAt: '2026-12-17T23:55:00+05:30' };
  const lateSub = { status: 'graded', submittedAt: '2026-12-18T00:01:00+05:30' };
  assert.equal(isSubmissionCompletedBeforeExpiry(onTimeSub, dateStr), true);
  assert.equal(isSubmissionCompletedBeforeExpiry(lateSub, dateStr), false);

  const summary = buildDailyWorkloadBonusSummary({
    onsiteTasks: [{ _id: 'o1' }, { _id: 'o2' }],
    wfhTasks: [{ _id: 'w1' }, { _id: 'w2' }],
    completedTaskIdSet: new Set(['o1', 'o2', 'w1']),
    claims: [{ track: 'onsite', milestone: 25, dateStr }],
    now: new Date('2026-12-18T00:05:00+05:30'),
    dateStr
  });

  const pendingOnsiteAutoClaims = summary.tracks.onsite.milestones.filter(m => m.autoClaimEligible);
  const pendingWfhAutoClaims = summary.tracks.wfh.milestones.filter(m => m.autoClaimEligible);
  assert.deepEqual(pendingOnsiteAutoClaims.map(m => m.milestone), [50, 75, 100]);
  assert.deepEqual(pendingWfhAutoClaims.map(m => m.milestone), [25, 50]);
});

test('Sunday Special disables Onsite and doubles WFH bonus coins (2000/4000/10000/20000)', () => {
  const sundayDate = '2026-12-20';
  const mondayDate = '2026-12-21';
  assert.equal(isSundayIST(sundayDate), true);
  assert.equal(isSundayIST(mondayDate), false);

  const summary = buildDailyWorkloadBonusSummary({
    onsiteTasks: [{ _id: 'o1' }],
    wfhTasks: [{ _id: 'w1' }, { _id: 'w2' }, { _id: 'w3' }, { _id: 'w4' }],
    completedTaskIdSet: new Set(['o1', 'w1', 'w2', 'w3', 'w4']),
    claims: [],
    now: new Date('2026-12-20T14:00:00+05:30'),
    dateStr: sundayDate
  });

  assert.equal(summary.isSundaySpecial, true);
  assert.equal(summary.bonusMultiplier, 2);
  assert.equal(summary.tracks.onsite.enabled, false);
  assert.equal(summary.tracks.onsite.unlockedCoins, 0);
  assert.deepEqual(summary.tracks.onsite.milestones, []);

  assert.equal(summary.tracks.wfh.enabled, true);
  assert.equal(summary.tracks.wfh.label, 'Sunday Special WFH Work');
  assert.equal(summary.tracks.wfh.multiplier, 2);
  assert.deepEqual(
    summary.tracks.wfh.milestones.map(m => [m.milestone, m.coins, m.status]),
    [
      [25, 2000, 'unlocked'],
      [50, 4000, 'unlocked'],
      [75, 10000, 'unlocked'],
      [100, 20000, 'unlocked']
    ]
  );
  assert.equal(summary.totalUnlockedCoins, 36000);
});

test('Festival Special disables Onsite, triples WFH bonus coins (3000/6000/15000/30000), and takes precedence over Sunday', () => {
  const mondayDate = '2026-12-21';
  const sundayDate = '2026-12-20';
  const festivalDates = [
    { dateStr: mondayDate, name: 'Pongal' },
    { dateStr: sundayDate, name: 'Diwali' }
  ];

  // Weekday festival -> 3x Purple Gold
  const festSummary = buildDailyWorkloadBonusSummary({
    onsiteTasks: [{ _id: 'o1' }],
    wfhTasks: [{ _id: 'w1' }, { _id: 'w2' }],
    completedTaskIdSet: new Set(['w1', 'w2']),
    claims: [],
    now: new Date('2026-12-21T12:00:00+05:30'),
    dateStr: mondayDate,
    festivalDates
  });
  assert.equal(festSummary.specialType, 'festival');
  assert.equal(festSummary.specialTheme, 'purple-gold');
  assert.equal(festSummary.isFestivalSpecial, true);
  assert.equal(festSummary.isSundaySpecial, false);
  assert.equal(festSummary.festivalName, 'Pongal');
  assert.equal(festSummary.bonusMultiplier, 3);
  assert.equal(festSummary.tracks.onsite.enabled, false);
  assert.equal(festSummary.tracks.wfh.label, 'Festival Special WFH Work');
  assert.deepEqual(
    festSummary.tracks.wfh.milestones.map(m => [m.milestone, m.coins, m.status]),
    [
      [25, 3000, 'unlocked'],
      [50, 6000, 'unlocked'],
      [75, 15000, 'unlocked'],
      [100, 30000, 'unlocked']
    ]
  );
  assert.equal(festSummary.totalUnlockedCoins, 54000);

  // Festival falling on Sunday -> Festival 3x takes precedence over Sunday 2x
  const festOnSun = buildDailyWorkloadBonusSummary({
    onsiteTasks: [{ _id: 'o1' }],
    wfhTasks: [{ _id: 'w1' }],
    completedTaskIdSet: new Set(['w1']),
    claims: [],
    now: new Date('2026-12-20T12:00:00+05:30'),
    dateStr: sundayDate,
    festivalDates
  });
  assert.equal(festOnSun.specialType, 'festival');
  assert.equal(festOnSun.bonusMultiplier, 3);
  assert.equal(festOnSun.festivalName, 'Diwali');

  // Non-festival weekday -> normal 1x
  const normalSummary = buildDailyWorkloadBonusSummary({
    onsiteTasks: [{ _id: 'o1' }],
    wfhTasks: [{ _id: 'w1' }],
    completedTaskIdSet: new Set(['w1']),
    claims: [],
    now: new Date('2026-12-22T12:00:00+05:30'),
    dateStr: '2026-12-22',
    festivalDates
  });
  assert.equal(normalSummary.specialType, 'none');
  assert.equal(normalSummary.specialTheme, null);
  assert.equal(normalSummary.bonusMultiplier, 1);
  assert.equal(normalSummary.tracks.onsite.enabled, true);
});
