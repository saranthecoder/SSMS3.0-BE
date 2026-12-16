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
  attachClusterStudentCounts,
  resolveClusterTier,
  isFlexibleClusterB,
  resolveEffectiveWorkloadType,
  validateAndNormalizeClusterPreferences,
  resolveStudentClusterApplicationStatus,
  resolveFutureWorkloadCycleDateStr,
  assertReviewerAuthorizedForClusterRequest,
  areClusterPreferencesEqual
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

  it('evaluateMonthlyShiftEligibility enforces 3-per-month limit across cluster shifts & Cluster B workload % updates while allowing initial joins and resets', () => {
    const decDate = new Date('2026-12-06T03:00:00.000Z'); // 2026-12-06 08:30 IST
    assert.equal(getISTMonthKey(decDate), '2026-12');
    assert.equal(getNextISTMonthStartStr(decDate), '2027-01-01');

    // Initial join (shiftReason: 'assigned') and mentor reset do NOT consume the 3 monthly chances
    const afterInitialJoin = evaluateMonthlyShiftEligibility({
      memberships: [
        { shiftReason: 'assigned', joinedDateStr: '2026-12-02' },
        { shiftReason: 'reset', joinedDateStr: '2026-12-03' }
      ],
      approvedShiftRequests: [],
      pendingRequests: [],
      now: decDate
    });
    assert.equal(afterInitialJoin.monthlyShiftLimit, 3);
    assert.equal(afterInitialJoin.shiftsUsedThisMonth, 0);
    assert.equal(afterInitialJoin.remainingShiftsThisMonth, 3);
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

    // 1 approved cluster shift + 1 preference update leaves 1/3 remaining
    const afterTwoChanges = evaluateMonthlyShiftEligibility({
      memberships: [
        { shiftReason: 'assigned', joinedDateStr: '2026-12-02' },
        { shiftReason: 'shifted', joinedDateStr: '2026-12-05' },
        { shiftReason: 'preference_update', joinedDateStr: '2026-12-06' }
      ],
      approvedShiftRequests: [
        { requestType: 'shift', status: 'approved', requestMonthKey: '2026-12' },
        { requestType: 'preference_update', status: 'approved', requestMonthKey: '2026-12' }
      ],
      pendingRequests: [],
      now: decDate
    });
    assert.equal(afterTwoChanges.shiftsUsedThisMonth, 2);
    assert.equal(afterTwoChanges.remainingShiftsThisMonth, 1);
    assert.equal(afterTwoChanges.canSubmitShift, true);

    // 3 changes in December exhausts allowance (0/3 left until 2027-01-01)
    const afterThreeChanges = evaluateMonthlyShiftEligibility({
      memberships: [
        { shiftReason: 'assigned', joinedDateStr: '2026-12-02' },
        { shiftReason: 'shifted', joinedDateStr: '2026-12-04' },
        { shiftReason: 'preference_update', joinedDateStr: '2026-12-05' },
        { shiftReason: 'preference_update', joinedDateStr: '2026-12-06' }
      ],
      approvedShiftRequests: [
        { requestType: 'shift', status: 'approved', requestMonthKey: '2026-12' },
        { requestType: 'preference_update', status: 'approved', requestMonthKey: '2026-12' },
        { requestType: 'preference_update', status: 'approved', requestMonthKey: '2026-12' }
      ],
      pendingRequests: [],
      now: decDate
    });
    assert.equal(afterThreeChanges.shiftsUsedThisMonth, 3);
    assert.equal(afterThreeChanges.remainingShiftsThisMonth, 0);
    assert.equal(afterThreeChanges.canSubmitShift, false);
    assert.equal(afterThreeChanges.nextEligibleDate, '2027-01-01');

    // Once calendar turns to January 2027 in IST, the student gets 3 chances again
    const janDate = new Date('2027-01-01T01:00:00.000Z'); // 2027-01-01 06:30 IST
    const nextMonth = evaluateMonthlyShiftEligibility({
      memberships: [
        { shiftReason: 'shifted', joinedDateStr: '2026-12-04' },
        { shiftReason: 'preference_update', joinedDateStr: '2026-12-05' },
        { shiftReason: 'preference_update', joinedDateStr: '2026-12-06' }
      ],
      approvedShiftRequests: [
        { requestType: 'shift', status: 'approved', requestMonthKey: '2026-12' },
        { requestType: 'preference_update', status: 'approved', requestMonthKey: '2026-12' },
        { requestType: 'preference_update', status: 'approved', requestMonthKey: '2026-12' }
      ],
      pendingRequests: [],
      now: janDate
    });
    assert.equal(nextMonth.monthKey, '2027-01');
    assert.equal(nextMonth.shiftsUsedThisMonth, 0);
    assert.equal(nextMonth.remainingShiftsThisMonth, 3);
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

  it('supports resetting student clusters while preserving historical dates and validating shiftReason=reset', () => {
    const ClusterMembership = require('../models/ClusterMembership');
    const mongoose = require('mongoose');
    const doc = new ClusterMembership({
      batchId: new mongoose.Types.ObjectId(),
      studentId: new mongoose.Types.ObjectId(),
      enrollmentId: new mongoose.Types.ObjectId(),
      clusterId: new mongoose.Types.ObjectId(),
      clusterNameSnapshot: 'Cluster A',
      joinedDateStr: '2026-12-01',
      leftAt: new Date('2026-12-14T09:00:00Z'),
      leftDateStr: '2026-12-14',
      shiftReason: 'reset'
    });
    const validationErr = doc.validateSync();
    assert.equal(validationErr, undefined);

    const memberships = [
      { clusterId: 'clusterA', joinedDateStr: '2026-12-01', leftDateStr: '2026-12-14', shiftReason: 'reset' }
    ];
    // Past dates still resolve to the historical cluster while post-reset future dates resolve to null
    assert.equal(resolveClusterIdForDate({ memberships, fallbackClusterId: null, dateStr: '2026-12-10' }), 'clusterA');
    assert.equal(resolveClusterIdForDate({ memberships, fallbackClusterId: null, dateStr: '2026-12-15' }), null);
  });

  it('classifies Cluster A (structured) vs Cluster B (flexible) and validates Cluster B preferences', () => {
    const clusterA = { name: 'Cluster A', workloadType: 'structured' };
    const clusterB = { name: 'Cluster B', workloadType: 'flexible' };

    assert.equal(resolveClusterTier(clusterA), 'A');
    assert.equal(isFlexibleClusterB(clusterA), false);
    assert.equal(resolveEffectiveWorkloadType(clusterA), 'structured');

    assert.equal(resolveClusterTier(clusterB), 'B');
    assert.equal(isFlexibleClusterB(clusterB), true);
    assert.equal(resolveEffectiveWorkloadType(clusterB), 'flexible');

    // Cluster A rejects any custom percentage or exclusions when strict
    const badA1 = validateAndNormalizeClusterPreferences({ workloadPercent: 75 }, clusterA, { strict: true });
    assert.equal(badA1.valid, false);
    const badA2 = validateAndNormalizeClusterPreferences({ excludeSundayWorkload: true }, clusterA, { strict: true });
    assert.equal(badA2.valid, false);

    // Cluster A with defaults passes cleanly
    const okA = validateAndNormalizeClusterPreferences({ workloadPercent: 100 }, clusterA, { strict: true });
    assert.equal(okA.valid, true);
    assert.equal(okA.preferences.workloadPercent, 100);

    // Cluster B validates percentage options (100, 75, 50, 25) and 3 independent exclusions
    for (const pct of [100, 75, 50, 25]) {
      const res = validateAndNormalizeClusterPreferences({
        workloadPercent: pct,
        excludeSundayWorkload: pct !== 100,
        excludeFestivalWorkload: pct === 50,
        excludeDailyWfhWorkload: pct === 25
      }, clusterB, { strict: true });
      assert.equal(res.valid, true);
      assert.deepEqual(res.preferences, {
        workloadPercent: pct,
        excludeSundayWorkload: pct !== 100,
        excludeFestivalWorkload: pct === 50,
        excludeDailyWfhWorkload: pct === 25
      });
    }

    // Invalid Cluster B percentage is rejected
    const invalidPct = validateAndNormalizeClusterPreferences({ workloadPercent: 60 }, clusterB, { strict: true });
    assert.equal(invalidPct.valid, false);
  });

  it('validates extended Cluster, Enrollment, ClusterRequest, ClusterMembership, and Batch schemas', () => {
    const mongoose = require('mongoose');
    const Batch = require('../models/Batch');
    const Cluster = require('../models/Cluster');
    const Enrollment = require('../models/Enrollment');
    const ClusterRequest = require('../models/ClusterRequest');
    const ClusterMembership = require('../models/ClusterMembership');

    const bId = new mongoose.Types.ObjectId();
    const sId = new mongoose.Types.ObjectId();
    const uId = new mongoose.Types.ObjectId();
    const eId = new mongoose.Types.ObjectId();
    const cId = new mongoose.Types.ObjectId();

    const batchDoc = new Batch({
      batchName: 'Cluster Test Batch',
      description: 'Test',
      startDate: new Date(),
      endDate: new Date(Date.now() + 86400000),
      mentorId: uId,
      mentors: [uId]
    });
    assert.equal(batchDoc.validateSync(), undefined);

    const clDoc = new Cluster({
      batchId: bId,
      name: 'Cluster B',
      workloadType: 'flexible',
      createdBy: uId
    });
    assert.equal(clDoc.validateSync(), undefined);

    const enrDoc = new Enrollment({
      studentId: sId,
      batchId: bId,
      status: 'approved',
      clusterId: cId,
      clusterPreferences: {
        workloadPercent: 50,
        excludeSundayWorkload: true,
        excludeFestivalWorkload: false,
        excludeDailyWfhWorkload: true
      }
    });
    assert.equal(enrDoc.validateSync(), undefined);

    const reqDoc = new ClusterRequest({
      batchId: bId,
      studentId: sId,
      enrollmentId: eId,
      requestType: 'preference_update',
      targetClusterId: cId,
      requestMonthKey: '2026-12',
      requestedPreferences: {
        workloadPercent: 25,
        excludeSundayWorkload: true,
        excludeFestivalWorkload: true,
        excludeDailyWfhWorkload: false
      }
    });
    assert.equal(reqDoc.validateSync(), undefined);

    const memDoc = new ClusterMembership({
      batchId: bId,
      studentId: sId,
      enrollmentId: eId,
      clusterId: cId,
      clusterNameSnapshot: 'Cluster B',
      joinedDateStr: '2026-12-14',
      shiftReason: 'preference_update',
      preferencesSnapshot: {
        workloadPercent: 25,
        excludeSundayWorkload: true,
        excludeFestivalWorkload: true,
        excludeDailyWfhWorkload: false
      }
    });
    assert.equal(memDoc.validateSync(), undefined);
  });

  it('resolves all 5 canonical student cluster application statuses cleanly', () => {
    // 1. Not Applied
    const notApplied = resolveStudentClusterApplicationStatus({
      currentCluster: null,
      requests: [],
      pendingRequest: null
    });
    assert.equal(notApplied.status, 'Not Applied');

    // 2. Pending Approval (unassigned + pending join request)
    const pendingJoin = {
      _id: 'req1',
      requestType: 'join',
      status: 'pending',
      createdAt: new Date('2026-12-14T10:00:00Z')
    };
    const pendingApproval = resolveStudentClusterApplicationStatus({
      currentCluster: null,
      requests: [pendingJoin],
      pendingRequest: pendingJoin
    });
    assert.equal(pendingApproval.status, 'Pending Approval');
    assert.equal(pendingApproval.submittedAt.toISOString(), '2026-12-14T10:00:00.000Z');

    // 3. Approved (assigned cluster + no pending request)
    const approvedReq = {
      _id: 'req1',
      requestType: 'join',
      status: 'approved',
      createdAt: new Date('2026-12-14T10:00:00Z'),
      reviewedAt: new Date('2026-12-14T10:30:00Z')
    };
    const approvedState = resolveStudentClusterApplicationStatus({
      currentCluster: { _id: 'clB', name: 'Cluster B' },
      requests: [approvedReq],
      pendingRequest: null
    });
    assert.equal(approvedState.status, 'Approved');

    // 4. Rejected (unassigned + rejected request, or post-approval change rejected)
    const rejectedReq = {
      _id: 'req2',
      requestType: 'join',
      status: 'rejected',
      createdAt: new Date('2026-12-14T11:00:00Z'),
      reviewedAt: new Date('2026-12-14T11:15:00Z')
    };
    const rejectedState = resolveStudentClusterApplicationStatus({
      currentCluster: null,
      requests: [rejectedReq],
      pendingRequest: null
    });
    assert.equal(rejectedState.status, 'Rejected');

    // 5. Change Requested (assigned Cluster B + pending preference_update or shift)
    const pendingPrefUpdate = {
      _id: 'req3',
      requestType: 'preference_update',
      status: 'pending',
      createdAt: new Date('2026-12-14T12:00:00Z')
    };
    const changeReqState = resolveStudentClusterApplicationStatus({
      currentCluster: { _id: 'clB', name: 'Cluster B' },
      requests: [pendingPrefUpdate, approvedReq],
      pendingRequest: pendingPrefUpdate
    });
    assert.equal(changeReqState.status, 'Change Requested');
    assert.equal(changeReqState.submittedAt.toISOString(), '2026-12-14T12:00:00.000Z');
  });

  it('enforces Phase 4 approval authorization, future workload cycle date, and preference modification detection', () => {
    const batch = { _id: 'batch1', mentorId: 'mentor1', mentors: ['coMentor2'] };
    const reqDoc = { _id: 'req1', studentId: 'student1', batchId: 'batch1' };

    // Rule #1 & #2: Authorized admin / assigned mentors allowed; student & outsider mentor rejected
    assert.equal(
      assertReviewerAuthorizedForClusterRequest({ user: { _id: 'admin1', role: 'admin' }, batch, requestDoc: reqDoc }).authorized,
      true
    );
    assert.equal(
      assertReviewerAuthorizedForClusterRequest({ user: { _id: 'mentor1', role: 'mentor' }, batch, requestDoc: reqDoc }).authorized,
      true
    );
    assert.equal(
      assertReviewerAuthorizedForClusterRequest({ user: { _id: 'coMentor2', role: 'mentor' }, batch, requestDoc: reqDoc }).authorized,
      true
    );
    assert.equal(
      assertReviewerAuthorizedForClusterRequest({ user: { _id: 'outsider', role: 'mentor' }, batch, requestDoc: reqDoc }).authorized,
      false
    );
    assert.equal(
      assertReviewerAuthorizedForClusterRequest({ user: { _id: 'student1', role: 'student' }, batch, requestDoc: reqDoc }).authorized,
      false
    );
    // Even if a student id somehow matches batch mentor, self-approval is strictly blocked
    assert.equal(
      assertReviewerAuthorizedForClusterRequest({
        user: { _id: 'student1', role: 'mentor' },
        batch: { _id: 'batch1', mentorId: 'student1' },
        requestDoc: reqDoc
      }).authorized,
      false
    );

    // Rule #4: Future workload cycle resolution (IST)
    const refNow = new Date('2026-12-14T10:00:00+05:30'); // Monday
    const nextDay = resolveFutureWorkloadCycleDateStr({ mode: 'next_day', now: refNow });
    assert.equal(nextDay.valid, true);
    assert.equal(nextDay.effectiveFromDateStr, '2026-12-15');

    const nextWeek = resolveFutureWorkloadCycleDateStr({ mode: 'next_week', now: refNow });
    assert.equal(nextWeek.valid, true);
    assert.equal(nextWeek.effectiveFromDateStr, '2026-12-21');

    const sameDayInvalid = resolveFutureWorkloadCycleDateStr({ customDateStr: '2026-12-14', now: refNow });
    assert.equal(sameDayInvalid.valid, false);

    const customFuture = resolveFutureWorkloadCycleDateStr({ customDateStr: '2026-12-18', now: refNow });
    assert.equal(customFuture.valid, true);
    assert.equal(customFuture.effectiveFromDateStr, '2026-12-18');

    // Preference diff detection
    const requested = { workloadPercent: 50, excludeSundayWorkload: true, excludeFestivalWorkload: false, excludeDailyWfhWorkload: false };
    const unmodified = { workloadPercent: 50, excludeSundayWorkload: true, excludeFestivalWorkload: false, excludeDailyWfhWorkload: false };
    const modified = { workloadPercent: 75, excludeSundayWorkload: true, excludeFestivalWorkload: false, excludeDailyWfhWorkload: false };
    assert.equal(areClusterPreferencesEqual(requested, unmodified), true);
    assert.equal(areClusterPreferencesEqual(requested, modified), false);
  });

  it('defines partial unique pending index and auditLogs schema on ClusterRequest', () => {
    const mongoose = require('mongoose');
    const ClusterRequest = require('../models/ClusterRequest');
    const indexes = ClusterRequest.schema.indexes();
    const pendingUnique = indexes.find(([fields, opts]) =>
      fields.studentId === 1 && fields.batchId === 1 && opts?.unique === true && opts?.partialFilterExpression?.status === 'pending'
    );
    assert.ok(pendingUnique, 'Expected unique partial pending index on (studentId, batchId)');

    const doc = new ClusterRequest({
      batchId: new mongoose.Types.ObjectId(),
      studentId: new mongoose.Types.ObjectId(),
      requestType: 'preference_update',
      targetClusterId: new mongoose.Types.ObjectId(),
      requestMonthKey: '2026-12',
      modifiedBeforeApproval: true,
      effectiveFromDateStr: '2026-12-15',
      effectiveCycleMode: 'next_day',
      auditLogs: [{
        action: 'modified_and_approved',
        performedBy: new mongoose.Types.ObjectId(),
        performedByName: 'Saran',
        performedByRole: 'mentor',
        modifiedBeforeApproval: true,
        effectiveFromDateStr: '2026-12-15'
      }]
    });
    assert.equal(doc.validateSync(), undefined);
  });

  it('keeps undated open tasks visible after a cluster shift while still hiding expired past-due tasks', () => {
    const batchId = 'b1';
    const clusterAId = 'clA';
    const shiftTime = new Date('2026-12-16T13:53:52.000Z');
    const preShiftCreatedAt = new Date('2026-12-16T10:00:00.000Z');

    const visible = filterTasksForStudentClusters({
      tasks: [
        { _id: 'undated_open', batchId, clusterId: clusterAId, scheduledAt: preShiftCreatedAt, dueDate: null },
        { _id: 'future_due', batchId, clusterId: clusterAId, scheduledAt: preShiftCreatedAt, dueDate: new Date('2026-12-16T15:00:00.000Z') },
        { _id: 'expired_pre_shift', batchId, clusterId: clusterAId, scheduledAt: preShiftCreatedAt, dueDate: new Date('2026-12-16T12:00:00.000Z') }
      ],
      enrollments: [{ batchId, clusterId: { _id: clusterAId, name: 'Cluster A', workloadType: 'structured' } }],
      memberships: [{ batchId, clusterId: clusterAId, joinedAt: shiftTime, leftAt: null, shiftReason: 'shifted' }],
      submittedTaskIds: []
    });

    assert.deepEqual(
      visible.map((t) => t._id),
      ['undated_open', 'future_due']
    );
  });
});
