const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const {
  isWorkloadCategoryExcludedForStudent,
  buildClusterBStudentWeeklySummary
} = require('./studentWorkloadHelper');

const oid = () => new mongoose.Types.ObjectId();

test('Phase 9: Cluster A student returns isClusterB=false leaving existing Student Panel unchanged', () => {
  const clusterA = { _id: oid(), name: 'Cluster A', workloadType: 'structured', isDeleted: false };
  const res = buildClusterBStudentWeeklySummary({
    enrollment: { batchId: oid(), clusterId: clusterA, clusterNameSnapshot: 'Cluster A' },
    clusterDoc: clusterA
  });
  assert.equal(res.isClusterB, false);
  assert.equal(res.clusterTier, 'A');
});

test('Phase 9: Cluster B student builds My Weekly Workload & My Workload Preferences without excluded overdue tasks', () => {
  const batchId = oid();
  const clusterB = { _id: oid(), name: 'Cluster B', workloadType: 'flexible', isDeleted: false };
  const now = new Date('2026-12-16T10:00:00Z');
  const futureDue = new Date('2026-12-18T18:00:00Z');
  const pastDue = new Date('2026-12-15T18:00:00Z');

  const clsDone = oid();
  const clsPending = oid();
  const wfhPending = oid();
  const sunExcludedTask = oid(); // Should NEVER count as pending/missing/overdue when Sunday is excluded!

  const weekAllocations = [
    {
      taskId: { _id: clsDone, title: 'Classroom Arrays', category: 'CW', workloadCategory: 'regular_classroom', maxMarks: 20, dueDate: pastDue },
      workloadCategory: 'regular_classroom',
      allocationSource: 'saru_ai',
      weekStartDate: '2026-12-14',
      weekEndDate: '2026-12-20',
      weekKey: '2026-12-14_to_2026-12-20',
      dueDate: pastDue,
      status: 'active'
    },
    {
      taskId: { _id: clsPending, title: 'Classroom React Hooks', category: 'CW', workloadCategory: 'regular_classroom', maxMarks: 15, dueDate: futureDue },
      workloadCategory: 'regular_classroom',
      allocationSource: 'manual_mentor',
      isManualOverride: true,
      overrideReason: 'Catchup task',
      weekStartDate: '2026-12-14',
      weekEndDate: '2026-12-20',
      weekKey: '2026-12-14_to_2026-12-20',
      dueDate: futureDue,
      status: 'active'
    },
    {
      taskId: { _id: wfhPending, title: 'WFH Practice Queries', category: 'HW', workloadCategory: 'daily_wfh', maxMarks: 10, dueDate: futureDue },
      workloadCategory: 'daily_wfh',
      allocationSource: 'saru_ai',
      weekStartDate: '2026-12-14',
      weekEndDate: '2026-12-20',
      weekKey: '2026-12-14_to_2026-12-20',
      dueDate: futureDue,
      status: 'active'
    },
    {
      taskId: { _id: sunExcludedTask, title: 'Sunday Revision Sprint', category: 'HW', workloadCategory: 'sunday_workload', maxMarks: 10, dueDate: pastDue },
      workloadCategory: 'sunday_workload',
      allocationSource: 'saru_ai',
      weekStartDate: '2026-12-14',
      weekEndDate: '2026-12-20',
      weekKey: '2026-12-14_to_2026-12-20',
      dueDate: pastDue,
      status: 'active'
    }
  ];

  const subId = oid();
  const submissions = [{ _id: subId, taskId: clsDone, status: 'graded', submittedAt: pastDue }];
  const grades = [{ submissionId: subId, marksObtained: 19, feedback: 'Great job' }];

  const clusterRequests = [{
    _id: oid(),
    requestType: 'preference_update',
    status: 'pending',
    requestedPreferences: { workloadPercent: 50, excludeSundayWorkload: true, excludeFestivalWorkload: true, excludeDailyWfhWorkload: false },
    createdAt: new Date('2026-12-15T12:00:00Z')
  }];

  const prefs = {
    workloadPercent: 75,
    excludeSundayWorkload: true,
    excludeFestivalWorkload: false,
    excludeDailyWfhWorkload: false,
    effectiveFromDateStr: '2026-12-01'
  };

  assert.equal(isWorkloadCategoryExcludedForStudent('regular_classroom', prefs), false);
  assert.equal(isWorkloadCategoryExcludedForStudent('sunday_workload', prefs), true);
  assert.equal(isWorkloadCategoryExcludedForStudent('festival_holiday', prefs), false);

  const summary = buildClusterBStudentWeeklySummary({
    enrollment: { batchId, clusterId: clusterB, clusterPreferences: prefs },
    batchDoc: { _id: batchId, batchName: 'Java-FSD' },
    clusterDoc: clusterB,
    weekStartDate: '2026-12-14',
    weekEndDate: '2026-12-20',
    weekKey: '2026-12-14_to_2026-12-20',
    weekAllocations,
    submissions,
    grades,
    clusterRequests,
    now
  });

  assert.equal(summary.isClusterB, true);
  assert.equal(summary.myWeeklyWorkload.approvedWorkloadPercent, 75);
  assert.equal(summary.myWeeklyWorkload.categoryCounts.regular_classroom.allocated, 2);
  assert.equal(summary.myWeeklyWorkload.categoryCounts.regular_classroom.completed, 1);
  assert.equal(summary.myWeeklyWorkload.categoryCounts.regular_classroom.pending, 1);
  assert.equal(summary.myWeeklyWorkload.categoryCounts.daily_wfh.allocated, 1);
  assert.equal(summary.myWeeklyWorkload.categoryCounts.sunday_workload.excluded, true);
  assert.equal(summary.myWeeklyWorkload.categoryCounts.sunday_workload.allocated, 0);

  // Sunday excluded task must NOT show in pending or upcomingDeadlines
  assert.equal(summary.myWeeklyWorkload.totals.allocated, 3);
  assert.equal(summary.myWeeklyWorkload.totals.completed, 1);
  assert.equal(summary.myWeeklyWorkload.totals.pending, 2);
  assert.equal(summary.myWeeklyWorkload.totals.completionPercentage, 33);
  assert.equal(summary.myWeeklyWorkload.upcomingDeadlines.length, 2);
  assert.ok(summary.myWeeklyWorkload.upcomingDeadlines.every(t => t.workloadCategory !== 'sunday_workload'));

  // My Workload Preferences reflects current approved settings + Change Requested state
  assert.equal(summary.myWorkloadPreferences.currentApprovedWorkloadPercent, 75);
  assert.equal(summary.myWorkloadPreferences.excludeSundayWorkload, true);
  assert.equal(summary.myWorkloadPreferences.excludeFestivalWorkload, false);
  assert.equal(summary.myWorkloadPreferences.excludeDailyWfhWorkload, false);
  assert.equal(summary.myWorkloadPreferences.preferenceStatus, 'Change Requested');
  assert.ok(summary.myWorkloadPreferences.pendingRequest);
});
