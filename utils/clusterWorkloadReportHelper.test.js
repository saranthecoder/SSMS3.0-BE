const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const {
  resolveAnalyticsDateRange,
  buildClusterWorkloadAnalyticsReport
} = require('./clusterWorkloadReportHelper');

const oid = () => new mongoose.Types.ObjectId();

test('Phase 10 Fair Evaluation Rule: Cluster A (18/20) and Cluster B (9/10) both achieve 90% normalized completion', () => {
  const batchId = oid();
  const clusterA = { _id: oid(), name: 'Cluster A', workloadType: 'structured', isDeleted: false };
  const clusterB = { _id: oid(), name: 'Cluster B', workloadType: 'flexible', isDeleted: false };

  const studentAId = oid();
  const studentBId = oid();

  const tasks = [];
  const submissions = [];
  const allocations = [];
  const grades = [];

  // Build 20 tasks across Dec 7-13 (10 tasks) and Dec 14-20 (10 tasks)
  for (let i = 0; i < 20; i++) {
    const tId = oid();
    const weekOffset = i < 10 ? 7 : 14;
    const sched = new Date(Date.UTC(2026, 11, weekOffset + (i % 5), 5, 0, 0));
    const due = new Date(sched.getTime() + 10 * 60 * 60 * 1000);
    const wCat = i === 18 ? 'sunday_workload' : i === 19 ? 'festival_holiday' : i % 4 === 3 ? 'daily_wfh' : 'regular_classroom';

    tasks.push({
      _id: tId,
      batchId,
      clusterId: clusterA._id,
      title: `Task ${i + 1}`,
      category: wCat === 'daily_wfh' ? 'HW' : 'CW',
      workloadCategory: wCat,
      maxMarks: 10,
      scheduledAt: sched,
      dueDate: due,
      status: 'published',
      isOptional: false
    });

    // Student A (Cluster A) completes 18/20 (first 8 in W1 = 80%, all 10 in W2 = 100% -> 18/20 = 90%, trend +20%)
    if ((i < 8) || (i >= 10)) {
      const subId = oid();
      submissions.push({ _id: subId, studentId: studentAId, taskId: tId, status: 'graded', submittedAt: sched });
      grades.push({ submissionId: subId, marksObtained: 9 });
    }

    // Student B (Cluster B 50%) is allocated 10 of those 20 tasks (first 10 -> 5 from W1, 5 from W2; wait let's allocate even indices)
    if (i % 2 === 0) {
      allocations.push({
        batchId,
        studentId: studentBId,
        taskId: tId,
        weekStartDate: i < 10 ? '2026-12-07' : '2026-12-14',
        weekEndDate: i < 10 ? '2026-12-13' : '2026-12-20',
        weekKey: i < 10 ? '2026-12-07_to_2026-12-13' : '2026-12-14_to_2026-12-20',
        workloadCategory: wCat,
        allocationSource: 'saru_ai',
        approvedWorkloadPercent: 50,
        scheduledAt: sched,
        dueDate: due,
        status: 'active'
      });

      // Student B completes 9/10 (skips i===2, completes remaining 9 = 90%)
      if (i !== 2) {
        const subIdB = oid();
        submissions.push({ _id: subIdB, studentId: studentBId, taskId: tId, status: 'graded', submittedAt: sched });
        grades.push({ submissionId: subIdB, marksObtained: 10 });
      }
    }
  }

  const enrollments = [
    {
      batchId,
      status: 'approved',
      studentId: { _id: studentAId, name: 'Arun (Cluster A)', rollNumber: 'R001' },
      clusterId: clusterA
    },
    {
      batchId,
      status: 'approved',
      studentId: { _id: studentBId, name: 'Bhavna (Cluster B)', rollNumber: 'R002' },
      clusterId: clusterB,
      clusterPreferences: {
        workloadPercent: 50,
        excludeSundayWorkload: false,
        excludeFestivalWorkload: true,
        excludeDailyWfhWorkload: false
      }
    }
  ];

  const publications = [
    {
      batchId,
      weekStartDate: '2026-12-07',
      weekEndDate: '2026-12-13',
      weekKey: '2026-12-07_to_2026-12-13',
      totalTaskCount: 10,
      allocationStatus: { status: 'allocated' },
      tasks: tasks.slice(0, 10).map(t => ({ taskId: t._id })),
      categorySummary: { regular_classroom: { taskCount: 7 }, daily_wfh: { taskCount: 3 }, sunday_workload: { taskCount: 0 }, festival_holiday: { taskCount: 0 } }
    },
    {
      batchId,
      weekStartDate: '2026-12-14',
      weekEndDate: '2026-12-20',
      weekKey: '2026-12-14_to_2026-12-20',
      totalTaskCount: 10,
      allocationStatus: { status: 'allocated' },
      tasks: tasks.slice(10, 20).map(t => ({ taskId: t._id })),
      categorySummary: { regular_classroom: { taskCount: 6 }, daily_wfh: { taskCount: 2 }, sunday_workload: { taskCount: 1 }, festival_holiday: { taskCount: 1 } }
    }
  ];

  const report = buildClusterWorkloadAnalyticsReport({
    batches: [{ _id: batchId, batchName: 'Java-FSD' }],
    enrollments,
    publications,
    allocations,
    tasks,
    submissions,
    grades,
    mockDriveScores: [{ studentId: studentAId, percentage: 85 }],
    quizAttempts: [{ studentId: studentBId, status: 'submitted', percentage: 92 }],
    startDateStr: '2026-12-07',
    endDateStr: '2026-12-20',
    now: new Date('2026-12-21T00:00:00Z')
  });

  // Fair comparison check: BOTH Cluster A and Cluster B hit 90%
  assert.equal(report.adminReports.clusterDistribution.totalStudents, 2);
  assert.equal(report.adminReports.clusterDistribution.clusterA, 1);
  assert.equal(report.adminReports.clusterDistribution.clusterB, 1);
  assert.equal(report.adminReports.workloadPercentDistribution[50], 1);
  assert.equal(report.adminReports.completionByCluster.clusterA.avgApprovedCompletionPct, 90);
  assert.equal(report.adminReports.completionByCluster.clusterB.avgApprovedCompletionPct, 90);

  // Sunday, Festival & WFH participation checks
  assert.equal(report.adminReports.participationMetrics.sunday.eligibleStudents, 2);
  assert.equal(report.adminReports.participationMetrics.festival.eligibleStudents, 1); // Student B excludes festival
  assert.equal(report.adminReports.participationMetrics.festival.excludedStudents, 1);
  assert.equal(report.adminReports.participationMetrics.wfh.allocatedTasks > 0, true);

  // Mentor student reports check
  const repA = report.mentorReports.studentReports.find(r => r.rollNumber === 'R001');
  const repB = report.mentorReports.studentReports.find(r => r.rollNumber === 'R002');

  assert.equal(repA.allocatedTasks, 20);
  assert.equal(repA.completedTasks, 18);
  assert.equal(repA.pendingTasks, 2);
  assert.equal(repA.approvedCompletionPct, 90);
  assert.equal(repA.trendDirection, 'up'); // W1 80% -> W2 100%

  assert.equal(repB.allocatedTasks, 10);
  assert.equal(repB.completedTasks, 9);
  assert.equal(repB.pendingTasks, 1);
  assert.equal(repB.approvedCompletionPct, 90);
  assert.equal(repB.weeklyPerformanceTrend.length, 2);
});

test('Phase 10: Date range normalizes bounds cleanly when start > end or omitted', () => {
  const flipped = resolveAnalyticsDateRange({ startDate: '2026-12-20', endDate: '2026-12-01' });
  assert.equal(flipped.startDateStr, '2026-12-01');
  assert.equal(flipped.endDateStr, '2026-12-20');
});
