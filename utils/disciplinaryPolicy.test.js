const test = require('node:test');
const assert = require('node:assert/strict');
const WarningCard = require('../models/WarningCard');
const WarningPoolDistribution = require('../models/WarningPoolDistribution');
const DisciplinaryAppeal = require('../models/DisciplinaryAppeal');
const DisciplinaryPolicy = require('../models/DisciplinaryPolicy');
const StudentAccessLog = require('../models/StudentAccessLog');
const {
  calculateWarningCoinPenalty,
  calculateTop3PoolDistribution,
  shouldBlockForWarnings,
  isSundayDateStr,
  doesLeaveCoverDate,
  evaluatePreviousDayUnapprovedAbsences,
  hasActiveTemporaryAccess,
  resolveEffectivePanelAccess
} = require('./disciplinaryPolicy');

test('Disciplinary coin deduction calculates 50% removal cleanly', () => {
  assert.deepEqual(calculateWarningCoinPenalty(1000, 50), {
    coinsBefore: 1000,
    coinsDeducted: 500,
    coinsAfter: 500,
    penaltyPercent: 50
  });

  // Odd balance rounds down deduction so remaining never goes negative
  assert.deepEqual(calculateWarningCoinPenalty(501, 50), {
    coinsBefore: 501,
    coinsDeducted: 250,
    coinsAfter: 251,
    penaltyPercent: 50
  });

  // Zero / negative balances remain safe at 0
  assert.deepEqual(calculateWarningCoinPenalty(0, 50), {
    coinsBefore: 0,
    coinsDeducted: 0,
    coinsAfter: 0,
    penaltyPercent: 50
  });
});

test('Warning card block threshold triggers on the 5th active warning (>= 5) by default', () => {
  assert.equal(shouldBlockForWarnings(0), false);
  assert.equal(shouldBlockForWarnings(1), false);
  assert.equal(shouldBlockForWarnings(2), false);
  assert.equal(shouldBlockForWarnings(3), false);
  assert.equal(shouldBlockForWarnings(4), false);
  assert.equal(shouldBlockForWarnings(5), true);
  assert.equal(shouldBlockForWarnings(6), true);

  // Mentor custom threshold support
  assert.equal(shouldBlockForWarnings(1, 2), false);
  assert.equal(shouldBlockForWarnings(2, 2), true);
  assert.equal(shouldBlockForWarnings(3, 3), true);

  const policyDoc = new DisciplinaryPolicy({});
  assert.equal(policyDoc.maxWarningsBeforeBlock, 5);
});

test('Leave coverage and Sunday date helpers behave deterministically', () => {
  assert.equal(isSundayDateStr('2026-12-06'), true); // Sunday
  assert.equal(isSundayDateStr('2026-12-08'), false); // Tuesday

  assert.equal(
    doesLeaveCoverDate({ leaveType: 'full_day', startDate: '2026-12-08' }, '2026-12-08'),
    true
  );
  assert.equal(
    doesLeaveCoverDate({ leaveType: 'multiple_days', startDate: '2026-12-07', endDate: '2026-12-09' }, '2026-12-08'),
    true
  );
  assert.equal(
    doesLeaveCoverDate({ leaveType: 'multiple_days', startDate: '2026-12-07', endDate: '2026-12-09' }, '2026-12-10'),
    false
  );
});

test('evaluatePreviousDayUnapprovedAbsences blocks only unapproved absences on active working days', () => {
  const dateStr = '2026-12-08'; // Tuesday
  const batches = [
    { _id: 'b1', batchName: 'Batch A', status: 'Active', startDate: new Date('2026-11-01T00:00:00Z'), endDate: new Date('2027-01-31T00:00:00Z') },
    { _id: 'b2', batchName: 'Holiday Batch', status: 'Active', startDate: new Date('2026-11-01T00:00:00Z'), endDate: new Date('2027-01-31T00:00:00Z') }
  ];
  const enrollments = [
    { studentId: 's1', batchId: 'b1', status: 'approved', createdAt: new Date('2026-11-05T00:00:00Z') }, // Present
    { studentId: 's2', batchId: 'b1', status: 'approved', createdAt: new Date('2026-11-05T00:00:00Z') }, // Approved leave
    { studentId: 's3', batchId: 'b1', status: 'approved', createdAt: new Date('2026-11-05T00:00:00Z') }, // Absent, NO leave -> FLAG
    { studentId: 's4', batchId: 'b1', status: 'approved', createdAt: new Date('2026-11-05T00:00:00Z') }, // No record at all, NO approved leave -> FLAG
    { studentId: 's5', batchId: 'b1', status: 'approved', createdAt: new Date('2026-12-09T09:00:00+05:30') }, // Enrolled AFTER dateStr -> skip
    { studentId: 's6', batchId: 'b2', status: 'approved', createdAt: new Date('2026-11-05T00:00:00Z') } // Batch had no workload/attendance -> holiday -> skip
  ];
  const attendances = [
    { studentId: 's1', batchId: 'b1', dateStr, status: 'Present' },
    { studentId: 's3', batchId: 'b1', dateStr, status: 'Absent' }
  ];
  const approvedLeaves = [
    { studentId: 's2', status: 'approved', leaveType: 'full_day', startDate: dateStr }
  ];
  const workloads = [
    { batchId: 'b1', dateStr, onsiteAllocated: true, wfhAllocated: false }
  ];

  const flagged = evaluatePreviousDayUnapprovedAbsences({
    dateStr,
    batches,
    enrollments,
    attendances,
    approvedLeaves,
    workloads
  });

  assert.deepEqual(
    flagged.map(f => f.studentId).sort(),
    ['s3', 's4']
  );

  // Student whose stored status was stale 'Absent' but logged hours meet cluster DailyWorkload targets must NOT be flagged
  const clusterPresentFlagged = evaluatePreviousDayUnapprovedAbsences({
    dateStr,
    batches,
    enrollments: [
      { studentId: 's_b_present', batchId: 'b1', clusterId: 'cB', status: 'approved' },
      { studentId: 's_b_short', batchId: 'b1', clusterId: 'cB', status: 'approved' }
    ],
    attendances: [
      { studentId: 's_b_present', dateStr, status: 'Absent', onsiteDurationSeconds: 5.5 * 3600, wfhDurationSeconds: 2.2 * 3600, isActive: false },
      { studentId: 's_b_short', dateStr, status: 'Absent', onsiteDurationSeconds: 5.2 * 3600, wfhDurationSeconds: 0.5 * 3600, isActive: false }
    ],
    approvedLeaves: [],
    workloads: [
      { batchId: 'b1', clusterKey: 'batch', dateStr, onsiteAllocated: true, onsiteMinHours: 4, onsiteMaxHours: 10, wfhAllocated: true, wfhMinHours: 4, wfhMaxHours: 10 },
      { batchId: 'b1', clusterKey: 'cB', dateStr, onsiteAllocated: true, onsiteMinHours: 5, onsiteMaxHours: 10, wfhAllocated: true, wfhMinHours: 2, wfhMaxHours: 10 }
    ]
  });
  assert.deepEqual(clusterPresentFlagged.map(f => f.studentId), ['s_b_short']);

  // Sundays never flag anyone
  const sundayFlagged = evaluatePreviousDayUnapprovedAbsences({
    dateStr: '2026-12-06',
    batches,
    enrollments,
    attendances,
    approvedLeaves,
    workloads: [{ batchId: 'b1', dateStr: '2026-12-06', onsiteAllocated: true }]
  });
  assert.equal(sundayFlagged.length, 0);
});

test('Disciplinary Mongoose schemas validate expected fields and enums', () => {
  const wc = new WarningCard({
    studentId: '507f1f77bcf86cd799439011',
    issuedBy: '507f1f77bcf86cd799439022',
    issuedByName: 'Saran Velmurugan',
    issuedByRole: 'mentor',
    cardNumber: 4,
    reason: 'Repeated disruption during lab',
    coinsBefore: 400,
    coinsDeducted: 200,
    coinsAfter: 200,
    triggeredBlock: true
  });
  assert.equal(wc.validateSync(), undefined);

  const appeal = new DisciplinaryAppeal({
    studentId: '507f1f77bcf86cd799439011',
    blockType: 'unapproved_absence',
    absentDateStr: '2026-12-08',
    letterUrl: '/uploads/apology.pdf',
    studentExplanation: 'Hospital emergency documentation attached.'
  });
  assert.equal(appeal.validateSync(), undefined);

  const policy = new DisciplinaryPolicy({ scopeKey: 'global' });
  assert.equal(policy.validateSync(), undefined);

  const warnLog = new StudentAccessLog({
    studentId: '507f1f77bcf86cd799439011',
    studentName: 'Test Student',
    action: 'warning',
    coinsDeducted: 150,
    performedBy: '507f1f77bcf86cd799439022',
    performedByName: 'Mentor',
    performedByRole: 'mentor'
  });
  assert.equal(warnLog.validateSync(), undefined);

  const tempLog = new StudentAccessLog({
    studentId: '507f1f77bcf86cd799439011',
    studentName: 'Test Student',
    action: 'temp_access',
    tempAccessDateStr: '2026-12-09',
    reason: 'Emergency leave WFH task access without check-in',
    performedBy: '507f1f77bcf86cd799439022',
    performedByName: 'Admin',
    performedByRole: 'admin'
  });
  assert.equal(tempLog.validateSync(), undefined);
});

test('hasActiveTemporaryAccess & resolveEffectivePanelAccess allow panel on granted day only without check-in', () => {
  const blockedStudent = {
    isBlocked: true,
    tempAccessDateStr: '2026-12-09',
    tempAccessWithoutCheckIn: true,
    tempAccessReason: 'Medical emergency leave - WFH tasks'
  };

  assert.equal(hasActiveTemporaryAccess(blockedStudent, '2026-12-09'), true);
  assert.equal(hasActiveTemporaryAccess(blockedStudent, '2026-12-10'), false);

  const todayState = resolveEffectivePanelAccess(blockedStudent, '2026-12-09');
  assert.equal(todayState.isBlockedRaw, true);
  assert.equal(todayState.hasTempAccessToday, true);
  assert.equal(todayState.isPanelLocked, false);
  assert.equal(todayState.tempAccessWithoutCheckIn, true);

  const nextDayState = resolveEffectivePanelAccess(blockedStudent, '2026-12-10');
  assert.equal(nextDayState.isBlockedRaw, true);
  assert.equal(nextDayState.hasTempAccessToday, false);
  assert.equal(nextDayState.isPanelLocked, true);
  assert.equal(nextDayState.tempAccessWithoutCheckIn, false);
});

test('calculateTop3PoolDistribution splits warning coin pool 50% / 30% / 20% to top 3 leaderboard ranks', () => {
  const id1 = '507f1f77bcf86cd799439001';
  const id2 = '507f1f77bcf86cd799439002';
  const id3 = '507f1f77bcf86cd799439003';
  const id4 = '507f1f77bcf86cd799439004';
  const top3 = [
    { studentId: id1, name: 'Rank One', rollNumber: 'R01', clusterName: 'Cluster A', overallScore: 980 },
    { studentId: id2, name: 'Rank Two', rollNumber: 'R02', clusterName: 'Cluster B', overallScore: 910 },
    { studentId: id3, name: 'Rank Three', rollNumber: 'R03', clusterName: 'Cluster A', overallScore: 860 },
    { studentId: id4, name: 'Rank Four', rollNumber: 'R04', clusterName: 'Cluster A', overallScore: 800 }
  ];

  const evenSplit = calculateTop3PoolDistribution(1000, top3);
  assert.equal(evenSplit.totalDistributedCoins, 1000);
  assert.equal(evenSplit.allocations.length, 3);
  assert.deepEqual(
    evenSplit.allocations.map(a => ({ rank: a.rank, pct: a.sharePercent, coins: a.coinsAwarded, id: a.studentId })),
    [
      { rank: 1, pct: 50, coins: 500, id: id1 },
      { rank: 2, pct: 30, coins: 300, id: id2 },
      { rank: 3, pct: 20, coins: 200, id: id3 }
    ]
  );

  // Odd pool distributes full pool cleanly with integer remainder added to Rank 1
  const oddSplit = calculateTop3PoolDistribution(101, top3);
  assert.equal(oddSplit.totalDistributedCoins, 101);
  assert.deepEqual(oddSplit.allocations.map(a => a.coinsAwarded), [51, 30, 20]);

  const zeroSplit = calculateTop3PoolDistribution(0, top3);
  assert.equal(zeroSplit.allocations.length, 0);
  assert.equal(zeroSplit.totalDistributedCoins, 0);

  const distDoc = new WarningPoolDistribution({
    batchId: '507f1f77bcf86cd799439011',
    batchName: 'Batch A',
    totalPoolCoins: 1000,
    totalDistributedCoins: 1000,
    warningCardCount: 3,
    recipients: evenSplit.allocations,
    distributedBy: '507f1f77bcf86cd799439022',
    distributedByName: 'Saran Velmurugan',
    distributedByRole: 'mentor'
  });
  assert.equal(distDoc.validateSync(), undefined);
});
