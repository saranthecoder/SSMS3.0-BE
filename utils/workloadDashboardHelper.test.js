const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const {
  computeWorkloadDashboardMetrics,
  buildStudentWorkloadDetailSummary
} = require('./workloadDashboardHelper');

const oid = () => new mongoose.Types.ObjectId();

test('Phase 8: computeWorkloadDashboardMetrics aggregates real Cluster A/B tiers, exclusions, and weekly status accurately', () => {
  const batchId = oid();
  const mentorA = oid();
  const mentorB = oid();
  const clusterA = { _id: oid(), name: 'Cluster A', workloadType: 'structured', isDeleted: false };
  const clusterB = { _id: oid(), name: 'Cluster B', workloadType: 'flexible', isDeleted: false };

  const s1 = oid(); // Cluster A
  const s2 = oid(); // Cluster B 100%, allocated
  const s3 = oid(); // Cluster B 75% No Sunday, failed
  const s4 = oid(); // Cluster B 50% No Festival + No WFH, pending approval
  const s5 = oid(); // Cluster B 25% all 3 exclusions, pending approval
  const s6 = oid(); // Unassigned

  const enrollments = [
    { batchId, status: 'approved', studentId: { _id: s1, name: 'S1' }, clusterId: clusterA },
    {
      batchId,
      status: 'approved',
      studentId: { _id: s2, name: 'S2' },
      clusterId: clusterB,
      clusterPreferences: { workloadPercent: 100, excludeSundayWorkload: false, excludeFestivalWorkload: false, excludeDailyWfhWorkload: false }
    },
    {
      batchId,
      status: 'approved',
      studentId: { _id: s3, name: 'S3' },
      clusterId: clusterB,
      clusterPreferences: { workloadPercent: 75, excludeSundayWorkload: true, excludeFestivalWorkload: false, excludeDailyWfhWorkload: false }
    },
    {
      batchId,
      status: 'approved',
      studentId: { _id: s4, name: 'S4' },
      clusterId: clusterB,
      clusterPreferences: { workloadPercent: 50, excludeSundayWorkload: false, excludeFestivalWorkload: true, excludeDailyWfhWorkload: true }
    },
    {
      batchId,
      status: 'approved',
      studentId: { _id: s5, name: 'S5' },
      clusterId: clusterB,
      clusterPreferences: { workloadPercent: 25, excludeSundayWorkload: true, excludeFestivalWorkload: true, excludeDailyWfhWorkload: true }
    },
    { batchId, status: 'approved', studentId: { _id: s6, name: 'S6' }, clusterId: null }
  ];

  const weekPublication = {
    _id: oid(),
    version: 2,
    totalTaskCount: 15,
    publishedAt: new Date(),
    clusterBGeneration: { status: 'generated' },
    allocationStatus: { status: 'partial_failure' }
  };
  const clusterBPlan = { _id: oid(), reviewStatus: 'pending_review', roundingRule: 'ceil', roundingRuleLabel: 'Round Up (Ceiling)' };
  const activeWeekAllocations = [{ studentId: s2, taskId: oid(), status: 'active' }];
  const latestRun = {
    studentResults: [
      { studentId: s2, status: 'allocated' },
      { studentId: s3, status: 'failed', errorMessage: 'Timeout' }
    ]
  };
  const diffPreview = {
    studentPreviews: [
      { studentId: s2, toAddCount: 0, futureRemovableCount: 0 },
      { studentId: s4, toAddCount: 5, futureRemovableCount: 0 }
    ]
  };

  const resAll = computeWorkloadDashboardMetrics({
    enrollments,
    weekPublication,
    clusterBPlan,
    diffPreview,
    latestRun,
    activeWeekAllocations,
    pendingClusterRequests: [{ studentId: s6, status: 'pending' }],
    mentorFilter: 'all',
    clusterFilter: 'all',
    batchMentorMap: new Map([[batchId.toString(), [mentorA.toString()]]])
  });

  assert.equal(resAll.overview.totalStudents, 6);
  assert.equal(resAll.overview.clusterACount, 1);
  assert.equal(resAll.overview.clusterBCount, 4);
  assert.equal(resAll.overview.unassignedCount, 1);
  assert.deepEqual(resAll.overview.percentCounts, { 100: 1, 75: 1, 50: 1, 25: 1 });
  assert.deepEqual(resAll.overview.exclusionCounts, { noSunday: 2, noFestival: 2, noDailyWfh: 2 });

  assert.equal(resAll.weeklyStatus.clusterAPublicationStatus, 'published');
  assert.equal(resAll.weeklyStatus.clusterBGenerationStatus, 'generated');
  assert.equal(resAll.weeklyStatus.successfullyAllocatedStudents, 1);
  assert.equal(resAll.weeklyStatus.failedAllocations, 1);
  assert.equal(resAll.weeklyStatus.pendingAllocationApprovals, 2); // s4 & s5
  assert.equal(resAll.weeklyStatus.studentsNeedingManualReview, 4); // s3 (failed), s4 & s5 (pending_review plan), s6 (pending app)

  // Mentor filter excluding mentorA hides students in batch
  const resMentorB = computeWorkloadDashboardMetrics({
    enrollments,
    mentorFilter: mentorB.toString(),
    batchMentorMap: new Map([[batchId.toString(), [mentorA.toString()]]])
  });
  assert.equal(resMentorB.overview.totalStudents, 0);
});

test('Phase 8: buildStudentWorkloadDetailSummary builds accurate allocated/completed/pending tasks and weekly performance', () => {
  const batchId = oid();
  const clusterB = { _id: oid(), name: 'Cluster B', workloadType: 'flexible', isDeleted: false };
  const studentId = oid();
  const t1 = oid();
  const t2 = oid();
  const t3 = oid();
  const sub1 = oid();

  const weekTasks = [
    { _id: t1, batchId, title: 'Arrays Task', category: 'CW', workloadCategory: 'regular_classroom', maxMarks: 20, dueDate: new Date('2026-12-20T00:00:00Z') },
    { _id: t2, batchId, title: 'SQL Joins', category: 'HW', workloadCategory: 'daily_wfh', maxMarks: 10, dueDate: new Date('2026-12-10T00:00:00Z') }, // overdue pending
    { _id: t3, batchId, title: 'Manual Mentor Bonus', category: 'CW', workloadCategory: 'regular_classroom', maxMarks: 10, dueDate: new Date('2026-12-22T00:00:00Z') }
  ];

  const allocations = [
    { studentId, taskId: t1, workloadCategory: 'regular_classroom', allocationSource: 'saru_ai', status: 'active' },
    { studentId, taskId: t2, workloadCategory: 'daily_wfh', allocationSource: 'saru_ai', status: 'active' },
    { studentId, taskId: t3, workloadCategory: 'regular_classroom', allocationSource: 'manual_mentor', isManualOverride: true, overrideReason: 'Makeup practice', status: 'active' }
  ];

  const submissions = [
    { _id: sub1, studentId, taskId: t1, status: 'graded', submittedAt: new Date('2026-12-15T10:00:00Z') }
  ];
  const grades = [
    { submissionId: sub1, marksObtained: 18, feedback: 'Clean solution' }
  ];

  const detail = buildStudentWorkloadDetailSummary({
    enrollment: {
      batchId,
      studentId: { _id: studentId, name: 'Ananya', rollNumber: '24HR01', email: 'ananya@example.com' },
      clusterId: clusterB,
      clusterPreferences: { workloadPercent: 75, excludeSundayWorkload: true, excludeFestivalWorkload: false, excludeDailyWfhWorkload: false }
    },
    batchDoc: { _id: batchId, batchName: 'Java FSD' },
    clusterDoc: clusterB,
    clusterTier: 'B',
    weekStartDate: '2026-12-14',
    weekEndDate: '2026-12-20',
    weekKey: '2026-12-14_to_2026-12-20',
    studentWeekAllocations: allocations,
    weekTasks,
    submissions,
    grades
  });

  assert.equal(detail.approvedCluster.tier, 'B');
  assert.equal(detail.approvedWorkloadPercent, 75);
  assert.equal(detail.exclusionPreferences.excludeSundayWorkload, true);
  assert.equal(detail.allocationState, 'allocated');
  assert.equal(detail.allocatedTasks.length, 3);
  assert.equal(detail.completedTasks.length, 1);
  assert.equal(detail.pendingTasks.length, 2);
  assert.equal(detail.weeklyPerformance.completionRatePct, 33);
  assert.equal(detail.weeklyPerformance.totalMarksObtained, 18);
  assert.equal(detail.weeklyPerformance.gradedMaxMarks, 20);
  assert.equal(detail.weeklyPerformance.performancePct, 90);
});
