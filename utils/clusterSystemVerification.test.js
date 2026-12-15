const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { admin: adminMiddleware, mentorOrAdmin } = require('../middleware/authMiddleware');
const {
  isBatchMentorOrAdmin,
  assertReviewerAuthorizedForClusterRequest,
  validateAndNormalizeClusterPreferences
} = require('./clusterHelper');
const { generateClusterBWorkloadPreview } = require('./saruWorkloadEngine');
const { buildAllocationDiffPreview, resolveRunOverallStatus } = require('./clusterBAllocationEngine');
const { buildClusterWorkloadAnalyticsReport } = require('./clusterWorkloadReportHelper');
const { getStudentClusterHistory } = require('../controllers/clusterController');

const oid = () => new mongoose.Types.ObjectId();

const invokeMiddleware = (mw, user) => {
  let statusCode = 200;
  let body = null;
  let nextCalled = false;
  const req = { user };
  const res = {
    status(code) { statusCode = code; return this; },
    json(payload) { body = payload; return this; }
  };
  mw(req, res, () => { nextCalled = true; });
  return { statusCode, body, nextCalled };
};

test('Phase 11 Security: Students cannot access Mentor/Admin endpoints or self-approve applications or modify approved preferences', async () => {
  const studentUser = { _id: oid(), role: 'student', name: 'Student One' };
  const mentorUser = { _id: oid(), role: 'mentor', name: 'Mentor One' };
  const outsiderMentor = { _id: oid(), role: 'mentor', name: 'Outsider Mentor' };
  const adminUser = { _id: oid(), role: 'admin', name: 'Super Admin' };

  // 1. Router middleware blocks student from Mentor/Admin endpoints
  const studentMentorCheck = invokeMiddleware(mentorOrAdmin, studentUser);
  assert.equal(studentMentorCheck.nextCalled, false);
  assert.equal(studentMentorCheck.statusCode, 403);

  // 2. Admin-only middleware blocks Mentor and Student
  assert.equal(invokeMiddleware(adminMiddleware, studentUser).statusCode, 403);
  assert.equal(invokeMiddleware(adminMiddleware, mentorUser).statusCode, 403);
  assert.equal(invokeMiddleware(adminMiddleware, adminUser).nextCalled, true);

  // 3. Batch authorization isolates mentors strictly to their assigned batches
  const batch = { _id: oid(), mentorId: mentorUser._id, mentors: [] };
  assert.equal(isBatchMentorOrAdmin(mentorUser, batch), true);
  assert.equal(isBatchMentorOrAdmin(outsiderMentor, batch), false);
  assert.equal(isBatchMentorOrAdmin(studentUser, batch), false);
  assert.equal(isBatchMentorOrAdmin(adminUser, batch), true);

  // 4. Student self-approval & unauthorized mentor approval blocked cleanly
  const selfReqCheck = assertReviewerAuthorizedForClusterRequest({
    user: { _id: studentUser._id, role: 'student' },
    batch,
    requestDoc: { studentId: studentUser._id }
  });
  assert.equal(selfReqCheck.authorized, false);
  assert.equal(selfReqCheck.statusCode, 403);

  const sameIdReviewerCheck = assertReviewerAuthorizedForClusterRequest({
    user: { _id: studentUser._id, role: 'admin' },
    batch,
    requestDoc: { studentId: studentUser._id }
  });
  assert.equal(sameIdReviewerCheck.authorized, false);
  assert.equal(sameIdReviewerCheck.statusCode, 403);

  const outsiderApproveCheck = assertReviewerAuthorizedForClusterRequest({
    user: outsiderMentor,
    batch,
    requestDoc: { studentId: studentUser._id }
  });
  assert.equal(outsiderApproveCheck.authorized, false);
  assert.equal(outsiderApproveCheck.statusCode, 403);

  // 5. Cluster A strictly blocks custom percentage/exclusion tampering
  const clusterAOverride = validateAndNormalizeClusterPreferences(
    { workloadPercent: 50, excludeSundayWorkload: true },
    { name: 'Cluster A', workloadType: 'structured' },
    { strict: true }
  );
  assert.equal(clusterAOverride.valid, false);

  // 6. Private student cluster history blocks Student X from querying Student Y
  let historyStatus = 200;
  let historyBody = null;
  await getStudentClusterHistory(
    {
      user: studentUser,
      params: { studentId: oid().toString() },
      query: {}
    },
    {
      status(c) { historyStatus = c; return this; },
      json(p) { historyBody = p; return this; }
    }
  );
  assert.equal(historyStatus, 403);
  assert.ok(/own cluster history|Not authorized/i.test(historyBody?.message || ''));
});

test('Phase 11 Performance: Large batch (500 Cluster B students x 38 tasks) computes plans, diffs, and analytics under latency threshold', () => {
  const batchId = oid();
  const clusterBId = oid();
  const mentorId = oid();
  const pubId = oid();

  const dbTasks = [];
  const pubTasks = [];
  for (let i = 0; i < 38; i++) {
    const tId = oid();
    const wCat = i < 20 ? 'regular_classroom' : i < 30 ? 'daily_wfh' : i < 34 ? 'sunday_workload' : 'festival_holiday';
    const dt = new Date(Date.UTC(2026, 11, 14 + (i % 7), 4, 30, 0));
    dbTasks.push({
      _id: tId,
      batchId,
      title: `W4D${(i % 6) + 1}T${i + 1} Practice Module`,
      description: `Instructions for task ${i + 1}`,
      category: wCat === 'daily_wfh' ? 'HW' : 'CW',
      workloadCategory: wCat,
      maxMarks: 10 + (i % 3) * 5,
      scheduledAt: dt,
      dueDate: new Date(dt.getTime() + 8 * 3600000),
      status: 'published'
    });
    pubTasks.push({
      taskId: tId,
      title: `W4D${(i % 6) + 1}T${i + 1} Practice Module`,
      taskCategory: wCat === 'daily_wfh' ? 'HW' : 'CW',
      workloadCategory: wCat,
      maxMarks: 10 + (i % 3) * 5,
      scheduledAt: dt,
      dueDate: new Date(dt.getTime() + 8 * 3600000)
    });
  }

  const publication = {
    _id: pubId,
    batchId,
    batchName: 'Mega Batch 500',
    weekStartDate: '2026-12-14',
    weekEndDate: '2026-12-20',
    weekKey: '2026-12-14_to_2026-12-20',
    version: 1,
    mentorId,
    tasks: pubTasks
  };

  const percents = [100, 75, 50, 25];
  const enrollments = [];
  for (let s = 0; s < 500; s++) {
    enrollments.push({
      batchId,
      status: 'approved',
      clusterId: { _id: clusterBId, name: 'Cluster B', workloadType: 'flexible', isDeleted: false },
      studentId: { _id: oid(), name: `Student ${s + 1}`, rollNumber: `R${String(s + 1).padStart(4, '0')}` },
      clusterPreferences: {
        workloadPercent: percents[s % 4],
        excludeSundayWorkload: s % 2 === 0,
        excludeFestivalWorkload: s % 3 === 0,
        excludeDailyWfhWorkload: s % 5 === 0,
        effectiveFromDateStr: '2026-12-01'
      }
    });
  }

  const t0 = performance.now();
  const plan = generateClusterBWorkloadPreview({
    publication,
    dbTasks,
    clusterBEnrollments: enrollments,
    roundingRule: 'ceil',
    generatedBy: mentorId
  });
  const diff = buildAllocationDiffPreview({ plan, existingAllocations: [], submissions: [] });
  const analytics = buildClusterWorkloadAnalyticsReport({
    batches: [{ _id: batchId, batchName: 'Mega Batch 500' }],
    enrollments,
    publications: [publication],
    tasks: dbTasks,
    startDateStr: '2026-12-14',
    endDateStr: '2026-12-20'
  });
  const elapsedMs = performance.now() - t0;

  assert.equal(plan.studentPlans.length, 500);
  assert.equal(diff.totals.studentsCount, 500);
  assert.equal(analytics.adminReports.clusterDistribution.clusterB, 500);
  assert.equal(analytics.mentorReports.studentReports.length, 500);
  // Generous 2000ms CI ceiling; typical runtime is ~50-200ms
  assert.ok(elapsedMs < 2000, `Large batch 500-student pipeline took too long: ${elapsedMs.toFixed(1)}ms`);
});

test('Phase 11 Concurrency: Simultaneous multi-batch workload calculations remain strictly isolated', async () => {
  const scenarios = [1, 2, 3, 4, 5].map(idx => {
    const batchId = oid();
    const clusterBId = oid();
    const tIds = [oid(), oid(), oid(), oid()];
    const dt = new Date('2026-12-15T05:00:00Z');
    const dbTasks = tIds.map((id, i) => ({
      _id: id,
      batchId,
      title: `Batch${idx}_Task${i + 1}`,
      workloadCategory: 'regular_classroom',
      maxMarks: 10,
      scheduledAt: dt,
      dueDate: new Date(dt.getTime() + 8 * 3600000),
      status: 'published'
    }));
    const pub = {
      _id: oid(),
      batchId,
      batchName: `Batch ${idx}`,
      weekStartDate: '2026-12-14',
      weekEndDate: '2026-12-20',
      weekKey: '2026-12-14_to_2026-12-20',
      version: 1,
      tasks: dbTasks.map(d => ({ taskId: d._id, title: d.title, workloadCategory: d.workloadCategory, maxMarks: 10 }))
    };
    const enr = [{
      batchId,
      status: 'approved',
      clusterId: { _id: clusterBId, name: 'Cluster B', workloadType: 'flexible', isDeleted: false },
      studentId: { _id: oid(), name: `B${idx}_Stu`, rollNumber: `B${idx}` },
      clusterPreferences: { workloadPercent: idx % 2 === 0 ? 50 : 75 }
    }];
    return { idx, batchId, dbTasks, pub, enr };
  });

  const results = await Promise.all(scenarios.map(async sc => {
    const plan = generateClusterBWorkloadPreview({
      publication: sc.pub,
      dbTasks: sc.dbTasks,
      clusterBEnrollments: sc.enr,
      roundingRule: 'ceil'
    });
    return { sc, plan };
  }));

  for (const { sc, plan } of results) {
    assert.equal(plan.batchId.toString(), sc.batchId.toString());
    const validIds = new Set(sc.dbTasks.map(d => d._id.toString()));
    plan.studentPlans[0].selectedTasks.forEach(st => {
      assert.ok(validIds.has(st.taskId.toString()), `Cross-batch task leak detected in Batch ${sc.idx}`);
    });
  }

  // Partial-failure recovery state transition check
  assert.equal(resolveRunOverallStatus({ totalTargetedStudents: 5, succeededStudents: 4, failedStudents: 1 }), 'partial_failure');
  assert.equal(resolveRunOverallStatus({ totalTargetedStudents: 1, succeededStudents: 1, failedStudents: 0 }), 'completed');
});
