const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeIdStr,
  buildClusterKey,
  isBatchMentorOrAdmin,
  resolveClusterIdForDate,
  isTaskVisibleToStudent,
  filterTasksForStudentClusters,
  getISTMonthKey,
  getNextISTMonthStartStr,
  evaluateMonthlyShiftEligibility,
  attachClusterStudentCounts
} = require('./clusterHelper');

describe('clusterHelper utilities', () => {
  it('normalizeIdStr handles strings, ObjectId-like objects, populated docs, and nullish values', () => {
    assert.equal(normalizeIdStr('abc123'), 'abc123');
    assert.equal(normalizeIdStr({ _id: 'doc456' }), 'doc456');
    assert.equal(normalizeIdStr({ _id: { toString: () => 'nested789' } }), 'nested789');
    assert.equal(normalizeIdStr(null), '');
    assert.equal(normalizeIdStr(undefined), '');
  });

  it('buildClusterKey normalizes batch-wide identifiers to "batch" and cluster IDs to strings', () => {
    assert.equal(buildClusterKey(null), 'batch');
    assert.equal(buildClusterKey(''), 'batch');
    assert.equal(buildClusterKey('batch'), 'batch');
    assert.equal(buildClusterKey('all'), 'batch');
    assert.equal(buildClusterKey('null'), 'batch');
    assert.equal(buildClusterKey({ _id: 'clusterA' }), 'clusterA');
    assert.equal(buildClusterKey('clusterB'), 'clusterB');
  });

  it('isBatchMentorOrAdmin authorizes admins, primary mentor, and co-mentors while blocking outsiders', () => {
    const batch = {
      mentorId: 'mentor1',
      mentors: ['mentor2', { _id: 'mentor3' }]
    };

    assert.equal(isBatchMentorOrAdmin({ _id: 'admin1', role: 'admin' }, batch), true);
    assert.equal(isBatchMentorOrAdmin({ _id: 'mentor1', role: 'mentor' }, batch), true);
    assert.equal(isBatchMentorOrAdmin({ _id: 'mentor2', role: 'mentor' }, batch), true);
    assert.equal(isBatchMentorOrAdmin({ _id: 'mentor3', role: 'mentor' }, batch), true);
    assert.equal(isBatchMentorOrAdmin({ _id: 'mentor4', role: 'mentor' }, batch), false);
    assert.equal(isBatchMentorOrAdmin({ _id: 'student1', role: 'student' }, batch), false);
    assert.equal(isBatchMentorOrAdmin(null, batch), false);
  });

  it('resolveClusterIdForDate preserves historical cluster dates and switches to new cluster on shift day onward', () => {
    const memberships = [
      {
        clusterId: 'clusterA',
        joinedAt: new Date('2026-12-01T09:00:00.000Z'),
        joinedDateStr: '2026-12-01',
        leftAt: new Date('2026-12-05T14:00:00.000Z'),
        leftDateStr: '2026-12-05',
        shiftReason: 'shifted'
      },
      {
        clusterId: 'clusterB',
        joinedAt: new Date('2026-12-05T14:00:01.000Z'),
        joinedDateStr: '2026-12-05',
        leftAt: null,
        leftDateStr: null,
        shiftReason: 'shifted'
      }
    ];

    // Historical days before shift remain in Cluster A
    assert.equal(resolveClusterIdForDate({ memberships, fallbackClusterId: 'clusterB', dateStr: '2026-12-02' }), 'clusterA');
    assert.equal(resolveClusterIdForDate({ memberships, fallbackClusterId: 'clusterB', dateStr: '2026-12-04' }), 'clusterA');
    // On the shift day and onward, newest interval covering that date (Cluster B) applies
    assert.equal(resolveClusterIdForDate({ memberships, fallbackClusterId: 'clusterB', dateStr: '2026-12-05' }), 'clusterB');
    assert.equal(resolveClusterIdForDate({ memberships, fallbackClusterId: 'clusterB', dateStr: '2026-12-10' }), 'clusterB');
    // Uncovered historical date falls back cleanly
    assert.equal(resolveClusterIdForDate({ memberships: [], fallbackClusterId: 'clusterA', dateStr: '2026-12-02' }), 'clusterA');
  });

  it('filterTasksForStudentClusters preserves submitted old-cluster tasks, hides unsubmitted old-cluster tasks, and respects shift cutoff', () => {
    const shiftTime = new Date('2026-12-05T12:00:00.000Z');
    const enrollments = [
      { batchId: 'batch1', clusterId: 'clusterB' }
    ];
    const memberships = [
      {
        batchId: 'batch1',
        clusterId: 'clusterA',
        joinedAt: new Date('2026-12-01T09:00:00.000Z'),
        leftAt: shiftTime,
        shiftReason: 'shifted'
      },
      {
        batchId: 'batch1',
        clusterId: 'clusterB',
        joinedAt: shiftTime,
        leftAt: null,
        shiftReason: 'shifted'
      }
    ];

    const tasks = [
      // Whole-batch task
      { _id: 't_batch', batchId: 'batch1', clusterId: null, createdAt: '2026-12-02T10:00:00Z', dueDate: '2026-12-10T10:00:00Z' },
      // Submitted task from previous cluster A -> MUST stay visible
      { _id: 't_old_submitted', batchId: 'batch1', clusterId: 'clusterA', createdAt: '2026-12-02T10:00:00Z', dueDate: '2026-12-04T10:00:00Z' },
      // Unsubmitted task from previous cluster A -> hidden
      { _id: 't_old_unsubmitted', batchId: 'batch1', clusterId: 'clusterA', createdAt: '2026-12-03T10:00:00Z', dueDate: '2026-12-08T10:00:00Z' },
      // Cluster B task that already expired BEFORE student shifted to Cluster B -> hidden
      { _id: 't_new_pre_shift_expired', batchId: 'batch1', clusterId: 'clusterB', createdAt: '2026-12-01T10:00:00Z', dueDate: '2026-12-04T10:00:00Z' },
      // Cluster B task still open after shift -> visible
      { _id: 't_new_open', batchId: 'batch1', clusterId: 'clusterB', createdAt: '2026-12-04T10:00:00Z', dueDate: '2026-12-09T10:00:00Z' },
      // Cluster B task created after shift -> visible
      { _id: 't_new_after_shift', batchId: 'batch1', clusterId: 'clusterB', createdAt: '2026-12-06T10:00:00Z', dueDate: '2026-12-12T10:00:00Z' }
    ];

    const visible = filterTasksForStudentClusters({
      tasks,
      enrollments,
      memberships,
      submittedTaskIds: ['t_old_submitted']
    });

    assert.deepEqual(
      visible.map(t => t._id),
      ['t_batch', 't_old_submitted', 't_new_open', 't_new_after_shift']
    );
  });

  it('evaluateMonthlyShiftEligibility enforces once-per-month shift limit while allowing initial joins and next-month reset', () => {
    const decDate = new Date('2026-12-06T03:00:00.000Z'); // 2026-12-06 08:30 IST
    assert.equal(getISTMonthKey(decDate), '2026-12');
    assert.equal(getNextISTMonthStartStr(decDate), '2027-01-01');

    // Initial join (shiftReason: 'assigned') does NOT consume the monthly shift allowance
    const afterInitialJoin = evaluateMonthlyShiftEligibility({
      memberships: [{ shiftReason: 'assigned', joinedDateStr: '2026-12-02' }],
      approvedShiftRequests: [],
      pendingRequests: [],
      now: decDate
    });
    assert.equal(afterInitialJoin.shiftsUsedThisMonth, 0);
    assert.equal(afterInitialJoin.remainingShiftsThisMonth, 1);
    assert.equal(afterInitialJoin.canSubmitShift, true);

    // Pending request blocks concurrent submission
    const whilePending = evaluateMonthlyShiftEligibility({
      memberships: [],
      approvedShiftRequests: [],
      pendingRequests: [{ _id: 'req1', status: 'pending' }],
      now: decDate
    });
    assert.equal(whilePending.hasPendingRequest, true);
    assert.equal(whilePending.canSubmitShift, false);

    // 1 approved shift in December consumes the December allowance (0 left until 2027-01-01)
    const afterOneShift = evaluateMonthlyShiftEligibility({
      memberships: [
        { shiftReason: 'assigned', joinedDateStr: '2026-12-02' },
        { shiftReason: 'shifted', joinedDateStr: '2026-12-05' }
      ],
      approvedShiftRequests: [
        { requestType: 'shift', status: 'approved', requestMonthKey: '2026-12' }
      ],
      pendingRequests: [],
      now: decDate
    });
    assert.equal(afterOneShift.shiftsUsedThisMonth, 1);
    assert.equal(afterOneShift.remainingShiftsThisMonth, 0);
    assert.equal(afterOneShift.canSubmitShift, false);
    assert.equal(afterOneShift.nextEligibleDate, '2027-01-01');

    // Once calendar turns to January 2027 in IST, the student gets 1 shift again
    const janDate = new Date('2027-01-01T01:00:00.000Z'); // 2027-01-01 06:30 IST
    const nextMonth = evaluateMonthlyShiftEligibility({
      memberships: [
        { shiftReason: 'assigned', joinedDateStr: '2026-12-02' },
        { shiftReason: 'shifted', joinedDateStr: '2026-12-05' }
      ],
      approvedShiftRequests: [
        { requestType: 'shift', status: 'approved', requestMonthKey: '2026-12' }
      ],
      pendingRequests: [],
      now: janDate
    });
    assert.equal(nextMonth.monthKey, '2027-01');
    assert.equal(nextMonth.shiftsUsedThisMonth, 0);
    assert.equal(nextMonth.remainingShiftsThisMonth, 1);
    assert.equal(nextMonth.canSubmitShift, true);
  });

  it('filterTasksForStudentClusters supports deadline-based LeetCode problems across cluster shifts', () => {
    const shiftTime = new Date('2026-12-05T12:00:00.000Z');
    const enrollments = [{ batchId: 'batch1', clusterId: 'clusterB' }];
    const memberships = [
      { batchId: 'batch1', clusterId: 'clusterB', joinedAt: shiftTime, leftAt: null, shiftReason: 'shifted' }
    ];

    const leetcodes = [
      { _id: 'lc_batch', batchId: 'batch1', clusterId: null, createdAt: '2026-12-01T10:00:00Z', deadline: '2026-12-10T10:00:00Z' },
      { _id: 'lc_old_solved', batchId: 'batch1', clusterId: 'clusterA', createdAt: '2026-12-02T10:00:00Z', deadline: '2026-12-03T10:00:00Z' },
      { _id: 'lc_old_unsolved', batchId: 'batch1', clusterId: 'clusterA', createdAt: '2026-12-04T10:00:00Z', deadline: '2026-12-07T10:00:00Z' },
      { _id: 'lc_new_expired', batchId: 'batch1', clusterId: 'clusterB', createdAt: '2026-12-01T10:00:00Z', deadline: '2026-12-04T10:00:00Z' },
      { _id: 'lc_new_active', batchId: 'batch1', clusterId: 'clusterB', createdAt: '2026-12-06T10:00:00Z', deadline: '2026-12-07T10:00:00Z' }
    ];

    const visible = filterTasksForStudentClusters({
      tasks: leetcodes,
      enrollments,
      memberships,
      submittedTaskIds: ['lc_old_solved']
    });

    assert.deepEqual(
      visible.map(p => p._id),
      ['lc_batch', 'lc_old_solved', 'lc_new_active']
    );
  });

  it('attachClusterStudentCounts attaches approved enrollment counts per cluster including populated clusterId docs', () => {
    const clusters = [
      { _id: 'clA', name: 'Cluster A' },
      { _id: 'clB', name: 'Cluster B' },
      { _id: 'clEmpty', name: 'Cluster Empty' }
    ];
    const enrollments = [
      { studentId: 's1', status: 'approved', clusterId: { _id: 'clA', name: 'Cluster A', isDeleted: false } },
      { studentId: 's2', status: 'approved', clusterId: 'clA' },
      { studentId: 's3', status: 'pending', clusterId: 'clA' },
      { studentId: 's4', status: 'approved', clusterId: { _id: 'clB', name: 'Cluster B', isDeleted: false } },
      { studentId: 's5', status: 'approved', clusterId: null }
    ];

    const enriched = attachClusterStudentCounts(clusters, enrollments);
    assert.deepEqual(
      enriched.map(c => ({ id: c._id, studentCount: c.studentCount })),
      [
        { id: 'clA', studentCount: 2 },
        { id: 'clB', studentCount: 1 },
        { id: 'clEmpty', studentCount: 0 }
      ]
    );
  });
});
