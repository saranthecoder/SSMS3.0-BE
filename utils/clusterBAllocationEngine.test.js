const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const StudentTaskAllocation = require('../models/StudentTaskAllocation');
const WorkloadAllocationRun = require('../models/WorkloadAllocationRun');
const { generateClusterBWorkloadPreview } = require('./saruWorkloadEngine');
const {
  buildAllocationDiffPreview,
  buildStudentAllocationBulkOps,
  resolveRunOverallStatus
} = require('./clusterBAllocationEngine');
const { filterTasksForStudentClusters } = require('./clusterHelper');
const { evaluateBatchEligibility } = require('./checkinEligibility');

const oid = () => new mongoose.Types.ObjectId();

const createBatchScenario = ({ batchName = 'Batch A', pct = 50, noSun = false, noWfh = false } = {}) => {
  const batchId = oid();
  const clusterAId = oid();
  const clusterBId = oid();
  const mentorId = oid();
  const studentId = oid();
  const pubId = oid();

  const dbTasks = [];
  const pubSnaps = [];
  for (let i = 1; i <= 8; i++) {
    const tId = oid();
    const isWfh = i > 6;
    const isSun = i === 6;
    const wCat = isSun ? 'sunday_workload' : isWfh ? 'daily_wfh' : 'regular_classroom';
    const sched = new Date('2026-12-15T03:30:00Z');
    const due = new Date('2026-12-16T18:29:59Z');
    dbTasks.push({
      _id: tId,
      batchId,
      clusterId: i % 2 === 0 ? clusterAId : null, // Mix of Cluster A-targeted & Common Batch tasks
      clusterNameSnapshot: i % 2 === 0 ? 'Cluster A' : '',
      title: `${batchName} Task ${i}`,
      description: `Instructions for ${batchName} Task ${i}`,
      taskType: 'text',
      category: isWfh ? 'HW' : 'CW',
      workloadCategory: wCat,
      maxMarks: 10,
      scheduledAt: sched,
      dueDate: due,
      status: 'published',
      isOptional: false
    });
    pubSnaps.push({
      taskId: tId,
      title: `${batchName} Task ${i}`,
      taskCategory: isWfh ? 'HW' : 'CW',
      workloadCategory: wCat,
      maxMarks: 10,
      scheduledAt: sched,
      dueDate: due,
      clusterId: i % 2 === 0 ? clusterAId : null
    });
  }

  const publication = {
    _id: pubId,
    batchId,
    batchName,
    weekStartDate: '2026-12-14',
    weekEndDate: '2026-12-20',
    weekKey: '2026-12-14_to_2026-12-20',
    version: 1,
    mentorId,
    publishedBy: mentorId,
    tasks: pubSnaps
  };

  const enrollmentB = {
    batchId,
    status: 'approved',
    clusterId: { _id: clusterBId, name: 'Cluster B', workloadType: 'flexible', isDeleted: false },
    studentId: { _id: studentId, name: `Student ${batchName} (${pct}%)`, rollNumber: `R_${pct}` },
    clusterPreferences: {
      workloadPercent: pct,
      excludeSundayWorkload: noSun,
      excludeFestivalWorkload: false,
      excludeDailyWfhWorkload: noWfh,
      effectiveFromDateStr: '2026-12-01'
    }
  };

  const plan = generateClusterBWorkloadPreview({
    publication,
    dbTasks,
    clusterBEnrollments: [enrollmentB],
    roundingRule: 'ceil',
    generatedBy: mentorId
  });

  return { batchId, clusterAId, clusterBId, mentorId, studentId, dbTasks, publication, enrollmentB, plan };
};

test('Phase 7: Multi-batch Cluster B allocation preserves original taskIds, schedules, percentages, and categories cleanly', () => {
  const b1 = createBatchScenario({ batchName: 'Java-FSD', pct: 50, noSun: true, noWfh: false });
  const b2 = createBatchScenario({ batchName: 'Python-FSD', pct: 25, noSun: false, noWfh: true });

  [b1, b2].forEach(scenario => {
    const diff = buildAllocationDiffPreview({ plan: scenario.plan, existingAllocations: [], submissions: [] });
    assert.equal(diff.hasExistingAllocations, false);
    assert.equal(diff.requiresDiffApproval, false);
    assert.equal(diff.totals.toAdd, scenario.plan.studentPlans[0].counts.totalCount);

    const runId = oid();
    const { ops, allocatedTaskIds, newlyTargetedCount } = buildStudentAllocationBulkOps({
      publication: scenario.publication,
      plan: { _id: oid() },
      runId,
      studentPreview: { ...diff.studentPreviews[0], clusterId: scenario.clusterBId, clusterName: 'Cluster B' },
      actor: { _id: scenario.mentorId, name: 'Mentor' }
    });

    assert.equal(newlyTargetedCount, diff.totals.toAdd);
    assert.equal(ops.length, newlyTargetedCount);

    // Every generated allocation preserves original taskId, publicationId, dueDate, scheduledAt, workloadPercent, and allocationSource
    const validTaskIdSet = new Set(scenario.dbTasks.map(t => t._id.toString()));
    ops.forEach(op => {
      const u = op.updateOne;
      assert.ok(validTaskIdSet.has(u.filter.taskId.toString()));
      assert.equal(u.update.$set.publicationId.toString(), scenario.publication._id.toString());
      assert.equal(u.update.$set.allocationSource, 'saru_ai');
      assert.equal(u.update.$set.approvedWorkloadPercent, scenario.enrollmentB.clusterPreferences.workloadPercent);
      assert.ok(u.update.$set.dueDate instanceof Date);
      assert.ok(u.update.$set.scheduledAt instanceof Date);
    });

    // Idempotent re-check after allocation: second diff run finds 0 new additions and 0 duplicates
    const simulatedActiveAllocs = allocatedTaskIds.map(tid => ({
      _id: oid(),
      studentId: scenario.studentId,
      taskId: tid,
      workloadCategory: 'regular_classroom',
      status: 'active',
      scheduledAt: scenario.dbTasks[0].scheduledAt,
      dueDate: scenario.dbTasks[0].dueDate,
      allocatedAt: new Date()
    }));

    const diffAfter = buildAllocationDiffPreview({
      plan: scenario.plan,
      existingAllocations: simulatedActiveAllocs,
      submissions: []
    });
    assert.equal(diffAfter.hasExistingAllocations, true);
    assert.equal(diffAfter.totals.toAdd, 0);
    assert.equal(diffAfter.totals.alreadyAllocatedUnchanged, simulatedActiveAllocs.length);
  });
});

test('Phase 7: Republish diff preview protects submitted, released, and manual override tasks while gating future removals', () => {
  const b1 = createBatchScenario({ batchName: 'Repub-Batch', pct: 50 });
  const now = new Date('2026-12-16T00:00:00Z');
  const futureSched = new Date('2026-12-20T09:00:00Z');
  const pastSched = new Date('2026-12-14T04:00:00Z');

  const submittedTid = oid();
  const releasedTid = oid();
  const manualTid = oid();
  const futureTid = oid();

  // Existing allocations omitted from v2 plan
  const existingAllocations = [
    { _id: oid(), studentId: b1.studentId, taskId: submittedTid, workloadCategory: 'regular_classroom', status: 'active', scheduledAt: futureSched, dueDate: futureSched, allocatedAt: pastSched },
    { _id: oid(), studentId: b1.studentId, taskId: releasedTid, workloadCategory: 'regular_classroom', status: 'active', scheduledAt: pastSched, dueDate: pastSched, allocatedAt: pastSched },
    { _id: oid(), studentId: b1.studentId, taskId: manualTid, workloadCategory: 'regular_classroom', status: 'active', scheduledAt: futureSched, dueDate: futureSched, isManualOverride: true, allocationSource: 'manual_mentor', allocatedAt: pastSched },
    { _id: oid(), studentId: b1.studentId, taskId: futureTid, workloadCategory: 'daily_wfh', status: 'active', scheduledAt: futureSched, dueDate: futureSched, allocatedAt: pastSched }
  ];

  const diff = buildAllocationDiffPreview({
    plan: { ...b1.plan, publicationVersion: 2 },
    existingAllocations,
    submissions: [{ studentId: b1.studentId, taskId: submittedTid, status: 'submitted' }],
    now
  });

  const sp = diff.studentPreviews[0];
  assert.equal(diff.isRepublishDiff, true);
  assert.equal(diff.requiresDiffApproval, true);
  assert.equal(sp.protectedCount, 3); // submitted + released + manual override NEVER auto-removed
  assert.equal(sp.futureRemovableCount, 1); // ONLY unstarted future non-manual unsubmitted task is removable
  assert.equal(sp.futureRemovableTasks[0].taskId.toString(), futureTid.toString());

  // Verify bulk ops only touch futureTid when applyFutureRemovals is explicitly true
  const opsSafe = buildStudentAllocationBulkOps({
    publication: b1.publication,
    plan: { _id: oid() },
    runId: oid(),
    studentPreview: sp,
    actor: { _id: b1.mentorId, name: 'Mentor' },
    applyFutureRemovals: false,
    now
  });
  assert.equal(opsSafe.removedFutureCount, 0);

  const opsApply = buildStudentAllocationBulkOps({
    publication: b1.publication,
    plan: { _id: oid() },
    runId: oid(),
    studentPreview: sp,
    actor: { _id: b1.mentorId, name: 'Mentor' },
    applyFutureRemovals: true,
    now
  });
  assert.equal(opsApply.removedFutureCount, 1);
});

test('Phase 7: Overall run status never marks partial failures as completed & schemas validate', () => {
  assert.equal(resolveRunOverallStatus({ totalTargetedStudents: 10, succeededStudents: 10, failedStudents: 0 }), 'completed');
  assert.equal(resolveRunOverallStatus({ totalTargetedStudents: 10, succeededStudents: 8, failedStudents: 2 }), 'partial_failure');
  assert.equal(resolveRunOverallStatus({ totalTargetedStudents: 5, succeededStudents: 0, failedStudents: 5 }), 'failed');

  const allocDoc = new StudentTaskAllocation({
    batchId: oid(),
    studentId: oid(),
    taskId: oid(),
    publicationId: oid(),
    publicationVersion: 1,
    weekStartDate: '2026-12-14',
    weekEndDate: '2026-12-20',
    weekKey: '2026-12-14_to_2026-12-20',
    approvedWorkloadPercent: 75,
    workloadCategory: 'regular_classroom',
    allocationSource: 'saru_ai',
    allocatedBy: oid()
  });
  assert.equal(allocDoc.validateSync(), undefined);

  const runDoc = new WorkloadAllocationRun({
    publicationId: oid(),
    batchId: oid(),
    weekStartDate: '2026-12-14',
    weekEndDate: '2026-12-20',
    weekKey: '2026-12-14_to_2026-12-20',
    approvedBy: oid(),
    overallStatus: 'partial_failure',
    totalTargetedStudents: 2,
    succeededStudents: 1,
    failedStudents: 1,
    errors: [{ message: 'Simulated write error' }]
  });
  assert.equal(runDoc.validateSync(), undefined);
});

test('Phase 7: Student task visibility & Check-In eligibility isolate Cluster B allocated tasks while leaving Cluster A untouched', () => {
  const b1 = createBatchScenario({ batchName: 'Alpha', pct: 25 });
  const clusterAStudent = oid();
  const allocatedForB = b1.plan.studentPlans[0].selectedTasks.map(t => ({
    studentId: b1.studentId,
    taskId: t.taskId,
    status: 'active'
  }));
  const managedTaskIdsByBatch = new Map([
    [b1.batchId.toString(), new Set(b1.dbTasks.map(t => t._id.toString()))]
  ]);

  // Cluster A student sees ALL 8 tasks (4 Cluster A + 4 Common)
  const visibleForA = filterTasksForStudentClusters({
    tasks: b1.dbTasks,
    enrollments: [{ batchId: b1.batchId, clusterId: b1.clusterAId, clusterNameSnapshot: 'Cluster A' }],
    memberships: [],
    submittedTaskIds: [],
    studentTaskAllocations: [],
    managedTaskIdsByBatch
  });
  assert.equal(visibleForA.length, 8);

  // Cluster B student (25%) sees ONLY their allocated original Task IDs (even those originally tagged clusterId=Cluster A!)
  const visibleForB = filterTasksForStudentClusters({
    tasks: b1.dbTasks,
    enrollments: [b1.enrollmentB],
    memberships: [],
    submittedTaskIds: [],
    studentTaskAllocations: allocatedForB,
    managedTaskIdsByBatch
  });
  assert.equal(visibleForB.length, allocatedForB.length);
  const expectedSet = new Set(allocatedForB.map(a => a.taskId.toString()));
  visibleForB.forEach(t => assert.ok(expectedSet.has(t._id.toString())));

  // Check-In eligibility treats Student B as 100% compliant once their allocated subset is submitted
  const subsForB = allocatedForB.map(a => ({
    studentId: b1.studentId,
    taskId: a.taskId,
    status: 'submitted'
  }));
  const { eligibilityByStudent } = evaluateBatchEligibility({
    studentIds: [b1.studentId, clusterAStudent],
    prevTasks: b1.dbTasks,
    enrollments: [
      { ...b1.enrollmentB, studentId: b1.studentId },
      { batchId: b1.batchId, studentId: clusterAStudent, clusterId: b1.clusterAId, clusterNameSnapshot: 'Cluster A' }
    ],
    memberships: [],
    submissions: subsForB,
    allocationsByStudentMap: new Map([[b1.studentId.toString(), allocatedForB]]),
    managedTaskIdsByBatch
  });

  assert.equal(eligibilityByStudent[b1.studentId.toString()].completedAllPrevTasks, true);
  assert.equal(eligibilityByStudent[b1.studentId.toString()].totalPrevTasks, allocatedForB.length);
  assert.equal(eligibilityByStudent[clusterAStudent.toString()].completedAllPrevTasks, false);
  assert.equal(eligibilityByStudent[clusterAStudent.toString()].totalPrevTasks, 8);
});

test('Phase 7: Allocation bulkOps persist unique taskTitleSnapshot per Cluster B % load and detect title updates', () => {
  const b75 = createBatchScenario({ batchName: 'Beta', pct: 75 });
  const initialDiff = buildAllocationDiffPreview({ plan: b75.plan, existingAllocations: [], submissions: [] });
  assert.ok(initialDiff.studentPreviews[0].tasksToAdd.every(t => t.allocatedTitle === `${t.title}2`));

  const opsRes = buildStudentAllocationBulkOps({
    publication: b75.publication,
    plan: b75.plan,
    runId: oid(),
    studentPreview: initialDiff.studentPreviews[0],
    actor: { _id: b75.mentorId, name: 'Mentor' }
  });
  const firstSet = opsRes.ops[0].updateOne.update.$set;
  assert.ok(firstSet.taskTitleSnapshot.endsWith('2'));

  // Missing taskTitleSnapshot on an existing unsubmitted allocation queues a scheduleUpdate
  const existingWithoutTitle = b75.plan.studentPlans[0].selectedTasks.map(t => ({
    studentId: b75.studentId,
    taskId: t.taskId,
    workloadCategory: t.workloadCategory,
    scheduledAt: t.scheduledAt,
    dueDate: t.dueDate,
    status: 'active',
    isManualOverride: false
  }));
  const syncDiff = buildAllocationDiffPreview({
    plan: b75.plan,
    existingAllocations: existingWithoutTitle,
    submissions: []
  });
  assert.equal(syncDiff.studentPreviews[0].scheduleUpdates.length, existingWithoutTitle.length);
  assert.ok(syncDiff.studentPreviews[0].scheduleUpdates.every(u => u.allocatedTitle === `${u.title}2`));

  // Explicit daily split assignment with allowReplaceUnsubmitted removes deselected unsubmitted tasks
  const filteredPlan = {
    ...b75.plan,
    studentPlans: [{
      ...b75.plan.studentPlans[0],
      selectedTasks: b75.plan.studentPlans[0].selectedTasks.slice(0, 1)
    }]
  };
  const releasedUnsubmittedAllocs = b75.plan.studentPlans[0].selectedTasks.map(t => ({
    studentId: b75.studentId,
    taskId: t.taskId,
    workloadCategory: t.workloadCategory,
    scheduledAt: new Date(Date.now() - 3600000),
    dueDate: t.dueDate,
    allocatedAt: new Date(Date.now() - 3600000),
    status: 'active',
    isManualOverride: false
  }));
  const replaceDiff = buildAllocationDiffPreview({
    plan: filteredPlan,
    existingAllocations: releasedUnsubmittedAllocs,
    submissions: [],
    allowReplaceUnsubmitted: true
  });
  assert.equal(replaceDiff.studentPreviews[0].futureRemovableCount, releasedUnsubmittedAllocs.length - 1);
  assert.equal(replaceDiff.studentPreviews[0].protectedCount, 0);

  // Additive split assignment (replaceExisting=false) preserves all previously assigned active tasks while adding new ones
  const newTaskId = oid();
  const additivePlan = {
    ...b75.plan,
    studentPlans: [{
      ...b75.plan.studentPlans[0],
      selectedTasks: [{
        taskId: newTaskId,
        title: 'W4D2T99C_A',
        allocatedTitle: 'W4D2T99C_A2',
        taskCategory: 'CW',
        workloadCategory: 'regular_classroom',
        maxMarks: 10,
        scheduledAt: new Date(Date.now() + 3600000),
        dueDate: new Date(Date.now() + 7200000)
      }]
    }]
  };
  const additiveDiff = buildAllocationDiffPreview({
    plan: additivePlan,
    existingAllocations: releasedUnsubmittedAllocs,
    submissions: [],
    allowReplaceUnsubmitted: false
  });
  assert.equal(additiveDiff.studentPreviews[0].toAddCount, 1);
  assert.equal(additiveDiff.studentPreviews[0].protectedCount, releasedUnsubmittedAllocs.length);
  assert.equal(additiveDiff.studentPreviews[0].futureRemovableCount, 0);

  const additiveOps = buildStudentAllocationBulkOps({
    publication: b75.publication,
    plan: additivePlan,
    runId: oid(),
    studentPreview: additiveDiff.studentPreviews[0],
    actor: { _id: b75.mentorId, name: 'Mentor' },
    applyFutureRemovals: false
  });
  assert.equal(additiveOps.newlyTargetedCount, 1);
  assert.equal(additiveOps.removedFutureCount, 0);
  assert.ok(!additiveOps.ops.some(op => op.updateOne?.update?.$set?.status === 'removed'));
});
