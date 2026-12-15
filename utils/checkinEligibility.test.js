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

test('evaluateBatchEligibility re-evaluates yesterday logged hours against yesterday cluster workload and detects approved leave & pending tasks', () => {
  const batchId = 'b1';
  const cB = 'clusterB';
  const prevTasks = [
    { _id: 't1', title: 'W3D2T1', category: 'CW', batchId, clusterId: cB, createdAt: '2026-12-07T00:00:00Z' },
    { _id: 't2', title: 'W3D2T2', category: 'HW', batchId, clusterId: cB, createdAt: '2026-12-08T00:00:00Z' }
  ];

  const { eligibilityByStudent } = evaluateBatchEligibility({
    studentIds: ['stuMetHours', 'stuOnLeave', 'stuAbsentShort'],
    prevTasks,
    enrollments: [
      { studentId: 'stuMetHours', batchId, clusterId: cB },
      { studentId: 'stuOnLeave', batchId, clusterId: cB },
      { studentId: 'stuAbsentShort', batchId, clusterId: cB }
    ],
    submissions: [
      { studentId: 'stuMetHours', taskId: 't1', status: 'submitted' }
    ],
    yesterdayDateStr: '2026-12-08',
    yesterdayWorkloadsByCluster: {
      [cB]: { onsiteAllocated: true, onsiteMinHours: 5, onsiteMaxHours: 10, wfhAllocated: true, wfhMinHours: 2, wfhMaxHours: 10 }
    },
    yesterdayAttendances: [
      // Stored status was stale 'Absent' with old 3h default, but logged 5h30m onsite + 2h15m wfh meets Cluster B (5h + 2h)
      {
        studentId: 'stuMetHours',
        status: 'Absent',
        onsiteDurationSeconds: 19800,
        wfhDurationSeconds: 8100,
        sessionDurationSeconds: 27900
      },
      {
        studentId: 'stuAbsentShort',
        status: 'Absent',
        onsiteDurationSeconds: 14400, // 4h (< 5h)
        wfhDurationSeconds: 3600,     // 1h (< 2h)
        sessionDurationSeconds: 18000
      }
    ],
    yesterdayLeaves: [
      { studentId: 'stuOnLeave', status: 'approved', reason: 'Medical checkup' }
    ]
  });

  assert.strictEqual(eligibilityByStudent.stuMetHours.presentYesterday, true);
  assert.strictEqual(eligibilityByStudent.stuMetHours.yesterdayStatus, 'Present');
  assert.strictEqual(eligibilityByStudent.stuMetHours.yesterdayDetails.onsiteSeconds, 19800);
  assert.strictEqual(eligibilityByStudent.stuMetHours.yesterdayDetails.wfhSeconds, 8100);
  assert.strictEqual(eligibilityByStudent.stuMetHours.pendingPrevTasks.length, 1);
  assert.strictEqual(eligibilityByStudent.stuMetHours.pendingPrevTasks[0].title, 'W3D2T2');

  assert.strictEqual(eligibilityByStudent.stuOnLeave.yesterdayStatus, 'Leave');
  assert.strictEqual(eligibilityByStudent.stuOnLeave.yesterdayDetails.onApprovedLeave, true);
  assert.strictEqual(eligibilityByStudent.stuOnLeave.presentYesterday, false);

  assert.strictEqual(eligibilityByStudent.stuAbsentShort.yesterdayStatus, 'Absent');
  assert.strictEqual(eligibilityByStudent.stuAbsentShort.presentYesterday, false);
});

test('evaluateBatchEligibility excludes isOptional tasks from check-in pending counts and eligibility', () => {
  const batchId = 'b1';
  const prevTasks = [
    { _id: 't_req', title: 'W4D1T1', category: 'CW', batchId, clusterId: null, isOptional: false, createdAt: '2026-12-13T00:00:00Z' },
    { _id: 't_opt', title: 'W4D1T2', category: 'HW', batchId, clusterId: null, isOptional: true, createdAt: '2026-12-13T00:00:00Z' }
  ];

  const { eligibilityByStudent, summary } = evaluateBatchEligibility({
    studentIds: ['stuDoneRequired', 'stuMissedRequired'],
    prevTasks,
    enrollments: [
      { studentId: 'stuDoneRequired', batchId, clusterId: null },
      { studentId: 'stuMissedRequired', batchId, clusterId: null }
    ],
    submissions: [
      { studentId: 'stuDoneRequired', taskId: 't_req', status: 'submitted' }
    ]
  });

  assert.strictEqual(summary.totalPrevTasks, 1);
  assert.strictEqual(summary.completedAllPrevTasksCount, 1);
  assert.strictEqual(eligibilityByStudent.stuDoneRequired.totalPrevTasks, 1);
  assert.strictEqual(eligibilityByStudent.stuDoneRequired.completedPrevTasksCount, 1);
  assert.strictEqual(eligibilityByStudent.stuDoneRequired.completedAllPrevTasks, true);
  assert.deepStrictEqual(eligibilityByStudent.stuDoneRequired.pendingPrevTasks, []);

  assert.strictEqual(eligibilityByStudent.stuMissedRequired.completedAllPrevTasks, false);
  assert.strictEqual(eligibilityByStudent.stuMissedRequired.pendingPrevTasks.length, 1);
  assert.strictEqual(eligibilityByStudent.stuMissedRequired.pendingPrevTasks[0].title, 'W4D1T1');
});
