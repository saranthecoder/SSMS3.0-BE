const test = require('node:test');
const assert = require('node:assert');
const {
  getISTDateStr,
  getPreviousDayISTDateStr,
  evaluateBatchEligibility,
  selectEligibleStudentIds
} = require('./checkinEligibility');

test('getPreviousDayISTDateStr computes exact previous IST calendar day even right after IST midnight', () => {
  // 2026-11-27 00:05:00 IST == 2026-11-26 18:35:00 UTC
  const justAfterMidnightIST = new Date('2026-11-26T18:35:00.000Z');
  assert.strictEqual(getISTDateStr(justAfterMidnightIST), '2026-11-27');
  assert.strictEqual(getPreviousDayISTDateStr(justAfterMidnightIST), '2026-11-26');
});

test('evaluateBatchEligibility & selectEligibleStudentIds support single and combined AND checkboxes', () => {
  const sAllAndPresent = 'stu1';
  const sAllOnly = 'stu2';
  const sPresentOnly = 'stu3';
  const sNeither = 'stu4';

  const t1 = 'task1';
  const t2 = 'task2';

  const { eligibilityByStudent, summary } = evaluateBatchEligibility({
    studentIds: [sAllAndPresent, sAllOnly, sPresentOnly, sNeither],
    prevTaskIds: [t1, t2],
    submissions: [
      { studentId: sAllAndPresent, taskId: t1, status: 'graded' },
      { studentId: sAllAndPresent, taskId: t2, status: 'submitted' },
      { studentId: sAllOnly, taskId: t1, status: 'submitted' },
      { studentId: sAllOnly, taskId: t2, status: 'graded' },
      { studentId: sPresentOnly, taskId: t1, status: 'graded' },
      { studentId: sPresentOnly, taskId: t2, status: 'resubmit' }, // resubmit does NOT count as completed
      { studentId: sNeither, taskId: t1, status: 'submitted' }
    ],
    yesterdayAttendances: [
      { studentId: sAllAndPresent, status: 'Present' },
      { studentId: sAllOnly, status: 'Invalid' }, // Invalid does NOT count as Present
      { studentId: sPresentOnly, status: 'Present' },
      { studentId: sNeither, status: 'Absent' }
    ]
  });

  assert.deepStrictEqual(summary, {
    totalPrevTasks: 2,
    completedAllPrevTasksCount: 2,
    presentYesterdayCount: 2,
    bothSatisfiedCount: 1
  });

  const allIds = [sAllAndPresent, sAllOnly, sPresentOnly, sNeither];

  // Checkbox 1 only: completed all tasks of previous classes
  assert.deepStrictEqual(
    selectEligibleStudentIds(allIds, eligibilityByStudent, { requireAllTasks: true, requirePresentYesterday: false }),
    [sAllAndPresent, sAllOnly]
  );

  // Checkbox 2 only: present yesterday
  assert.deepStrictEqual(
    selectEligibleStudentIds(allIds, eligibilityByStudent, { requireAllTasks: false, requirePresentYesterday: true }),
    [sAllAndPresent, sPresentOnly]
  );

  // Both checkboxes clicked: must satisfy BOTH conditions
  assert.deepStrictEqual(
    selectEligibleStudentIds(allIds, eligibilityByStudent, { requireAllTasks: true, requirePresentYesterday: true }),
    [sAllAndPresent]
  );

  // Neither clicked: empty selection
  assert.deepStrictEqual(
    selectEligibleStudentIds(allIds, eligibilityByStudent, { requireAllTasks: false, requirePresentYesterday: false }),
    []
  );
});

test('evaluateBatchEligibility scopes previous task totals and completion per student cluster', () => {
  const batchId = 'batch1';
  const cA = 'clusterA';
  const cB = 'clusterB';

  const stuA = 'studentA';
  const stuB = 'studentB';
  const stuUnassigned = 'studentUnassigned';

  const prevTasks = [
    { _id: 'tShared', batchId, clusterId: null, createdAt: '2026-12-01T00:00:00Z' },
    { _id: 'tClusterA1', batchId, clusterId: cA, createdAt: '2026-12-02T00:00:00Z' },
    { _id: 'tClusterA2', batchId, clusterId: cA, createdAt: '2026-12-03T00:00:00Z' },
    { _id: 'tClusterB1', batchId, clusterId: cB, createdAt: '2026-12-02T00:00:00Z' }
  ];

  const enrollments = [
    { studentId: stuA, batchId, clusterId: cA },
    { studentId: stuB, batchId, clusterId: cB },
    { studentId: stuUnassigned, batchId, clusterId: null }
  ];

  const submissions = [
    // Cluster A student submitted all 3 of their tasks (1 shared + 2 Cluster A)
    { studentId: stuA, taskId: 'tShared', status: 'submitted' },
    { studentId: stuA, taskId: 'tClusterA1', status: 'graded' },
    { studentId: stuA, taskId: 'tClusterA2', status: 'submitted' },
    // Cluster B student submitted all 2 of their tasks (1 shared + 1 Cluster B)
    { studentId: stuB, taskId: 'tShared', status: 'submitted' },
    { studentId: stuB, taskId: 'tClusterB1', status: 'submitted' },
    // Unassigned student only submitted shared task? Not yet -> 0/1
  ];

  const { eligibilityByStudent, summary } = evaluateBatchEligibility({
    studentIds: [stuA, stuB, stuUnassigned],
    prevTasks,
    enrollments,
    memberships: [],
    submissions,
    yesterdayAttendances: [
      { studentId: stuA, status: 'Present' },
      { studentId: stuB, status: 'Present' },
      { studentId: stuUnassigned, status: 'Absent' }
    ]
  });

  // Cluster A has 3 total tasks (not 4), Cluster B has 2 total tasks (not 4), Unassigned has 1
  assert.strictEqual(eligibilityByStudent[stuA].totalPrevTasks, 3);
  assert.strictEqual(eligibilityByStudent[stuA].completedPrevTasksCount, 3);
  assert.strictEqual(eligibilityByStudent[stuA].completedAllPrevTasks, true);

  assert.strictEqual(eligibilityByStudent[stuB].totalPrevTasks, 2);
  assert.strictEqual(eligibilityByStudent[stuB].completedPrevTasksCount, 2);
  assert.strictEqual(eligibilityByStudent[stuB].completedAllPrevTasks, true);

  assert.strictEqual(eligibilityByStudent[stuUnassigned].totalPrevTasks, 1);
  assert.strictEqual(eligibilityByStudent[stuUnassigned].completedPrevTasksCount, 0);
  assert.strictEqual(eligibilityByStudent[stuUnassigned].completedAllPrevTasks, false);

  assert.deepStrictEqual(summary, {
    totalPrevTasks: 4,
    completedAllPrevTasksCount: 2,
    presentYesterdayCount: 2,
    bothSatisfiedCount: 2
  });
});
