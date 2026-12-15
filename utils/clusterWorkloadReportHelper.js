const { getISTDateStr } = require('./checkinEligibility');
const { normalizeIdStr, resolveClusterTier, filterTasksForStudentClusters } = require('./clusterHelper');
const { isWorkloadCategoryExcludedForStudent } = require('./studentWorkloadHelper');
const { formatClusterBTaskTitle } = require('./saruWorkloadEngine');
const { resolveTaskEffectiveISTDateStr, inferTaskWorkloadCategory } = require('./weeklyWorkloadPublication');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const resolveAnalyticsDateRange = ({ startDate, endDate, now = new Date() } = {}) => {
  const todayStr = getISTDateStr(now);
  const startClean = String(startDate || '').trim();
  const endClean = String(endDate || '').trim();

  let endStr = DATE_RE.test(endClean) ? endClean : todayStr;
  let startStr = DATE_RE.test(startClean)
    ? startClean
    : getISTDateStr(new Date(new Date(`${endStr}T00:00:00+05:30`).getTime() - 27 * 24 * 60 * 60 * 1000));

  if (startStr > endStr) {
    const tmp = startStr;
    startStr = endStr;
    endStr = tmp;
  }

  return {
    startDateStr: startStr,
    endDateStr: endStr
  };
};

const getISTWeekBucketForDateStr = (dateStr) => {
  if (!DATE_RE.test(String(dateStr || ''))) {
    return { weekKey: 'undated', weekStartDate: '', weekEndDate: '' };
  }
  const baseMs = new Date(`${dateStr}T00:00:00+05:30`).getTime();
  const day = new Date(baseMs + 330 * 60 * 1000).getUTCDay(); // 0=Sun..6=Sat in IST
  const diffToMon = day === 0 ? -6 : (1 - day);
  const monMs = baseMs + diffToMon * 24 * 60 * 60 * 1000;
  const sunMs = monMs + 6 * 24 * 60 * 60 * 1000;
  const weekStartDate = getISTDateStr(new Date(monMs));
  const weekEndDate = getISTDateStr(new Date(sunMs));
  return {
    weekKey: `${weekStartDate}_to_${weekEndDate}`,
    weekStartDate,
    weekEndDate
  };
};

/**
 * Resolves effective student tasks in [startDateStr, endDateStr] using fair per-student workload scope:
 * - Cluster B students receive their personalized active StudentTaskAllocations (excluding excluded categories)
 *   for weeks/tasks managed by Phase 7, falling back to non-excluded visible cluster tasks otherwise.
 * - Cluster A students receive structured Cluster A + common batch tasks untouched.
 */
const resolveStudentScopedTasksInRange = ({
  enrollment,
  clusterTier,
  preferences,
  inRangeTasks = [],
  taskByIdMap = new Map(),
  studentAllocs = [],
  managedTaskIdsForBatch = new Set(),
  memberships = [],
  subByTaskMap = new Map(),
  startDateStr,
  endDateStr
}) => {
  const seenTaskIds = new Set();
  const scoped = [];

  if (clusterTier === 'B') {
    for (const alloc of studentAllocs) {
      if (!alloc || alloc.status !== 'active' || !alloc.taskId) continue;
      const tid = normalizeIdStr(alloc.taskId);
      if (!tid || seenTaskIds.has(tid)) continue;

      const dbTask = taskByIdMap.get(tid) || (typeof alloc.taskId === 'object' ? alloc.taskId : null) || {};
      const effDate = resolveTaskEffectiveISTDateStr({
        scheduledAt: alloc.scheduledAt || dbTask.scheduledAt,
        dueDate: alloc.dueDate || dbTask.dueDate,
        createdAt: dbTask.createdAt
      });

      const weekOverlaps = alloc.weekStartDate && alloc.weekEndDate
        ? (alloc.weekStartDate <= endDateStr && alloc.weekEndDate >= startDateStr)
        : false;
      const dateInside = effDate ? (effDate >= startDateStr && effDate <= endDateStr) : false;

      if (!dateInside && !weekOverlaps) continue;

      const wCat = alloc.workloadCategory || inferTaskWorkloadCategory(dbTask);
      const sub = subByTaskMap.get(tid) || null;
      const isCompleted = Boolean(sub && sub.status !== 'resubmit');

      if (isWorkloadCategoryExcludedForStudent(wCat, preferences) && !isCompleted) {
        continue;
      }

      seenTaskIds.add(tid);
      scoped.push({
        taskId: tid,
        title: alloc.taskTitleSnapshot || formatClusterBTaskTitle(dbTask.title || 'Allocated Task', alloc.approvedWorkloadPercent || 100),
        workloadCategory: wCat,
        taskCategory: dbTask.category || alloc.taskCategorySnapshot || 'General',
        maxMarks: Number(dbTask.maxMarks ?? 10) || 10,
        dueDate: alloc.dueDate || dbTask.dueDate || null,
        scheduledAt: alloc.scheduledAt || dbTask.scheduledAt || null,
        effectiveDateStr: effDate || alloc.weekStartDate || startDateStr,
        weekKey: alloc.weekKey || getISTWeekBucketForDateStr(effDate || alloc.weekStartDate).weekKey
      });
    }

    // Also include legacy/unallocated visible Cluster B tasks in range (excluding managed weeks & excluded categories)
    const fallbackCandidates = inRangeTasks.filter(t => {
      const tid = normalizeIdStr(t._id);
      return tid && !seenTaskIds.has(tid) && !managedTaskIdsForBatch.has(tid);
    });
    const visibleFallback = filterTasksForStudentClusters({
      tasks: fallbackCandidates,
      enrollments: [enrollment],
      memberships,
      submittedTaskIds: Array.from(subByTaskMap.keys())
    });

    for (const t of visibleFallback) {
      const tid = normalizeIdStr(t._id);
      const wCat = inferTaskWorkloadCategory(t);
      const sub = subByTaskMap.get(tid) || null;
      const isCompleted = Boolean(sub && sub.status !== 'resubmit');
      if (isWorkloadCategoryExcludedForStudent(wCat, preferences) && !isCompleted) continue;
      const effDate = resolveTaskEffectiveISTDateStr(t);
      seenTaskIds.add(tid);
      scoped.push({
        taskId: tid,
        title: t.title || 'Task',
        workloadCategory: wCat,
        taskCategory: t.category || 'General',
        maxMarks: Number(t.maxMarks ?? 10) || 10,
        dueDate: t.dueDate || null,
        scheduledAt: t.scheduledAt || null,
        effectiveDateStr: effDate,
        weekKey: getISTWeekBucketForDateStr(effDate).weekKey
      });
    }

    return scoped;
  }

  // Cluster A or structured cluster
  const visible = filterTasksForStudentClusters({
    tasks: inRangeTasks,
    enrollments: [enrollment],
    memberships,
    submittedTaskIds: Array.from(subByTaskMap.keys())
  });

  for (const t of visible) {
    const tid = normalizeIdStr(t._id);
    if (!tid || seenTaskIds.has(tid)) continue;
    const sub = subByTaskMap.get(tid) || null;
    const isCompleted = Boolean(sub && sub.status !== 'resubmit');
    // Skip optional tasks for completion denominator unless submitted, consistent with existing SSMS reports
    if (t.isOptional && !isCompleted) continue;

    seenTaskIds.add(tid);
    const effDate = resolveTaskEffectiveISTDateStr(t);
    scoped.push({
      taskId: tid,
      title: t.title || 'Task',
      workloadCategory: inferTaskWorkloadCategory(t),
      taskCategory: t.category || 'General',
      maxMarks: Number(t.maxMarks ?? 10) || 10,
      dueDate: t.dueDate || null,
      scheduledAt: t.scheduledAt || null,
      effectiveDateStr: effDate,
      weekKey: getISTWeekBucketForDateStr(effDate).weekKey
    });
  }

  return scoped;
};

/**
 * Phase 10 Analytics Engine (Pure):
 * Builds Admin Cluster Analytics + Mentor Fair Normalized Student Reports across a date range and batch filter.
 * Enforces normalized fairness: completion is computed strictly against each student's approved workload target
 * rather than comparing raw Cluster A vs Cluster B task counts.
 */
const buildClusterWorkloadAnalyticsReport = ({
  batches = [],
  enrollments = [],
  publications = [],
  allocations = [],
  tasks = [],
  submissions = [],
  grades = [],
  mockDriveScores = [],
  quizAttempts = [],
  memberships = [],
  startDateStr,
  endDateStr,
  clusterFilter = 'all',
  now = new Date()
} = {}) => {
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();

  const batchMetaMap = new Map();
  for (const b of batches || []) {
    batchMetaMap.set(normalizeIdStr(b._id), b);
  }

  const taskByIdMap = new Map();
  const inRangeTasksByBatch = new Map();

  for (const t of tasks || []) {
    if (!t || !t._id || t.status === 'draft') continue;
    const tid = normalizeIdStr(t._id);
    taskByIdMap.set(tid, t);
    const effDate = resolveTaskEffectiveISTDateStr(t);
    if (!effDate || effDate < startDateStr || effDate > endDateStr) continue;
    const bStr = normalizeIdStr(t.batchId);
    if (!inRangeTasksByBatch.has(bStr)) inRangeTasksByBatch.set(bStr, []);
    inRangeTasksByBatch.get(bStr).push(t);
  }

  // Publications overlapping range
  const inRangePubs = (publications || []).filter(p =>
    p && p.weekStartDate <= endDateStr && p.weekEndDate >= startDateStr
  );

  const managedTaskIdsByBatch = new Map();
  for (const p of inRangePubs) {
    if (!['allocated', 'partial_failure'].includes(p.allocationStatus?.status)) continue;
    const bStr = normalizeIdStr(p.batchId);
    if (!managedTaskIdsByBatch.has(bStr)) managedTaskIdsByBatch.set(bStr, new Set());
    const set = managedTaskIdsByBatch.get(bStr);
    (p.tasks || []).forEach(x => {
      const tid = normalizeIdStr(x.taskId);
      if (tid) set.add(tid);
    });
  }
  for (const a of allocations || []) {
    if (a?.status !== 'active') continue;
    const bStr = normalizeIdStr(a.batchId);
    const tid = normalizeIdStr(a.taskId);
    if (bStr && tid) {
      if (!managedTaskIdsByBatch.has(bStr)) managedTaskIdsByBatch.set(bStr, new Set());
      managedTaskIdsByBatch.get(bStr).add(tid);
    }
  }

  // Index submissions, grades, memberships, allocations, mockDrives, quizzes by student
  const subsByStudentMap = new Map();
  for (const s of submissions || []) {
    if (!s || !s.studentId) continue;
    const sid = normalizeIdStr(s.studentId);
    if (!subsByStudentMap.has(sid)) subsByStudentMap.set(sid, new Map());
    subsByStudentMap.get(sid).set(normalizeIdStr(s.taskId), s);
  }

  const gradeBySubIdMap = new Map();
  for (const g of grades || []) {
    if (g && g.submissionId) gradeBySubIdMap.set(normalizeIdStr(g.submissionId), g);
  }

  const allocsByStudentBatchMap = new Map();
  for (const a of allocations || []) {
    if (!a || a.status !== 'active') continue;
    const key = `${normalizeIdStr(a.batchId)}:${normalizeIdStr(a.studentId)}`;
    if (!allocsByStudentBatchMap.has(key)) allocsByStudentBatchMap.set(key, []);
    allocsByStudentBatchMap.get(key).push(a);
  }

  const membershipsByStudentBatchMap = new Map();
  for (const m of memberships || []) {
    if (!m || !m.studentId) continue;
    const key = `${normalizeIdStr(m.batchId)}:${normalizeIdStr(m.studentId)}`;
    if (!membershipsByStudentBatchMap.has(key)) membershipsByStudentBatchMap.set(key, []);
    membershipsByStudentBatchMap.get(key).push(m);
  }

  const mockByStudentMap = new Map();
  for (const md of mockDriveScores || []) {
    const sid = normalizeIdStr(md?.studentId);
    if (!sid) continue;
    if (!mockByStudentMap.has(sid)) mockByStudentMap.set(sid, []);
    mockByStudentMap.get(sid).push(md);
  }

  const quizByStudentMap = new Map();
  for (const qa of quizAttempts || []) {
    if (!qa || !['submitted', 'auto_submitted'].includes(qa.status)) continue;
    const sid = normalizeIdStr(qa.studentId);
    if (!sid) continue;
    if (!quizByStudentMap.has(sid)) quizByStudentMap.set(sid, []);
    quizByStudentMap.get(sid).push(qa);
  }

  // Admin Analytics Accumulators
  const clusterDistribution = {
    clusterA: 0,
    clusterB: 0,
    unassigned: 0,
    other: 0,
    totalStudents: 0
  };
  const workloadPercentDistribution = { 100: 0, 75: 0, 50: 0, 25: 0 };

  const clusterCompAccum = {
    A: { students: 0, withTargetCount: 0, sumCompletionPct: 0, totalAllocated: 0, totalCompleted: 0, gradePercentages: [] },
    B: { students: 0, withTargetCount: 0, sumCompletionPct: 0, totalAllocated: 0, totalCompleted: 0, gradePercentages: [] }
  };

  const categoryParticipation = {
    sunday_workload: { eligibleStudents: 0, excludedStudents: 0, participatingStudents: 0, allocatedTasks: 0, completedTasks: 0, pendingTasks: 0 },
    festival_holiday: { eligibleStudents: 0, excludedStudents: 0, participatingStudents: 0, allocatedTasks: 0, completedTasks: 0, pendingTasks: 0 },
    daily_wfh: { eligibleStudents: 0, excludedStudents: 0, participatingStudents: 0, allocatedTasks: 0, completedTasks: 0, pendingTasks: 0 },
    regular_classroom: { eligibleStudents: 0, excludedStudents: 0, participatingStudents: 0, allocatedTasks: 0, completedTasks: 0, pendingTasks: 0 }
  };

  const weeklyAllocationMap = new Map();
  for (const p of inRangePubs) {
    if (!weeklyAllocationMap.has(p.weekKey)) {
      weeklyAllocationMap.set(p.weekKey, {
        weekKey: p.weekKey,
        weekStartDate: p.weekStartDate,
        weekEndDate: p.weekEndDate,
        clusterAPublishedTasks: 0,
        clusterBAllocatedAssignments: 0,
        categoryBreakdown: { regular_classroom: 0, daily_wfh: 0, sunday_workload: 0, festival_holiday: 0 }
      });
    }
    const row = weeklyAllocationMap.get(p.weekKey);
    row.clusterAPublishedTasks += Number(p.totalTaskCount) || 0;
    row.categoryBreakdown.regular_classroom += p.categorySummary?.regular_classroom?.taskCount || 0;
    row.categoryBreakdown.daily_wfh += p.categorySummary?.daily_wfh?.taskCount || 0;
    row.categoryBreakdown.sunday_workload += p.categorySummary?.sunday_workload?.taskCount || 0;
    row.categoryBreakdown.festival_holiday += p.categorySummary?.festival_holiday?.taskCount || 0;
  }

  for (const a of allocations || []) {
    if (!a || a.status !== 'active') continue;
    const wk = a.weekKey || getISTWeekBucketForDateStr(resolveTaskEffectiveISTDateStr(a)).weekKey;
    if (!wk || wk === 'undated') continue;
    const wOverlaps = (a.weekStartDate && a.weekEndDate)
      ? (a.weekStartDate <= endDateStr && a.weekEndDate >= startDateStr)
      : true;
    if (!wOverlaps) continue;
    if (!weeklyAllocationMap.has(wk)) {
      weeklyAllocationMap.set(wk, {
        weekKey: wk,
        weekStartDate: a.weekStartDate || wk.split('_to_')[0] || '',
        weekEndDate: a.weekEndDate || wk.split('_to_')[1] || '',
        clusterAPublishedTasks: 0,
        clusterBAllocatedAssignments: 0,
        categoryBreakdown: { regular_classroom: 0, daily_wfh: 0, sunday_workload: 0, festival_holiday: 0 }
      });
    }
    weeklyAllocationMap.get(wk).clusterBAllocatedAssignments += 1;
  }

  const studentReports = [];

  for (const enr of enrollments || []) {
    if (!enr || !enr.studentId || enr.status !== 'approved') continue;
    const studentObj = typeof enr.studentId === 'object' ? enr.studentId : { _id: enr.studentId };
    const sIdStr = normalizeIdStr(studentObj._id);
    const bIdStr = normalizeIdStr(enr.batchId);
    const bDoc = batchMetaMap.get(bIdStr) || (typeof enr.batchId === 'object' ? enr.batchId : null);

    const activeClusterDoc = enr.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted
      ? enr.clusterId
      : null;
    const tier = activeClusterDoc
      ? resolveClusterTier(activeClusterDoc)
      : (enr.clusterNameSnapshot ? resolveClusterTier(enr.clusterNameSnapshot) : 'unassigned');

    const approvedPercent = tier === 'B'
      ? ([25, 50, 75, 100].includes(Number(enr.clusterPreferences?.workloadPercent))
          ? Number(enr.clusterPreferences.workloadPercent)
          : 100)
      : 100;

    const exclusions = tier === 'B'
      ? {
          excludeSundayWorkload: Boolean(enr.clusterPreferences?.excludeSundayWorkload),
          excludeFestivalWorkload: Boolean(enr.clusterPreferences?.excludeFestivalWorkload),
          excludeDailyWfhWorkload: Boolean(enr.clusterPreferences?.excludeDailyWfhWorkload)
        }
      : {
          excludeSundayWorkload: false,
          excludeFestivalWorkload: false,
          excludeDailyWfhWorkload: false
        };

    // Always count distribution before optional cluster table filtering
    clusterDistribution.totalStudents += 1;
    if (tier === 'A') clusterDistribution.clusterA += 1;
    else if (tier === 'B') {
      clusterDistribution.clusterB += 1;
      workloadPercentDistribution[approvedPercent] = (workloadPercentDistribution[approvedPercent] || 0) + 1;
    } else if (tier === 'unassigned') {
      clusterDistribution.unassigned += 1;
    } else {
      clusterDistribution.other += 1;
    }

    // Category eligibility counters
    categoryParticipation.regular_classroom.eligibleStudents += 1;
    if (exclusions.excludeSundayWorkload) categoryParticipation.sunday_workload.excludedStudents += 1;
    else categoryParticipation.sunday_workload.eligibleStudents += 1;
    if (exclusions.excludeFestivalWorkload) categoryParticipation.festival_holiday.excludedStudents += 1;
    else categoryParticipation.festival_holiday.eligibleStudents += 1;
    if (exclusions.excludeDailyWfhWorkload) categoryParticipation.daily_wfh.excludedStudents += 1;
    else categoryParticipation.daily_wfh.eligibleStudents += 1;

    const subByTaskMap = subsByStudentMap.get(sIdStr) || new Map();
    const studentAllocs = allocsByStudentBatchMap.get(`${bIdStr}:${sIdStr}`) || [];
    const studentMems = membershipsByStudentBatchMap.get(`${bIdStr}:${sIdStr}`) || [];

    const scopedTasks = resolveStudentScopedTasksInRange({
      enrollment: enr,
      clusterTier: tier,
      preferences: exclusions,
      inRangeTasks: inRangeTasksByBatch.get(bIdStr) || [],
      taskByIdMap,
      studentAllocs,
      managedTaskIdsForBatch: managedTaskIdsByBatch.get(bIdStr) || new Set(),
      memberships: studentMems,
      subByTaskMap,
      startDateStr,
      endDateStr
    });

    let completedCount = 0;
    let pendingCount = 0;
    let overdueCount = 0;
    let gradedTasksCount = 0;
    let taskMarksObtained = 0;
    let taskMaxMarks = 0;

    const catCompletedFlags = { sunday_workload: false, festival_holiday: false, daily_wfh: false, regular_classroom: false };
    const weekStatsMap = new Map();

    for (const item of scopedTasks) {
      const sub = subByTaskMap.get(item.taskId) || null;
      const isCompleted = Boolean(sub && sub.status !== 'resubmit');
      const dueMs = item.dueDate ? new Date(item.dueDate).getTime() : null;
      const isOverdue = Boolean(!isCompleted && dueMs && dueMs < nowMs);
      const grade = sub ? (gradeBySubIdMap.get(normalizeIdStr(sub._id)) || null) : null;

      if (isCompleted) completedCount += 1;
      else {
        pendingCount += 1;
        if (isOverdue) overdueCount += 1;
      }

      if (grade) {
        gradedTasksCount += 1;
        taskMarksObtained += Number(grade.marksObtained) || 0;
        taskMaxMarks += Number(item.maxMarks) || 10;
      }

      const cp = categoryParticipation[item.workloadCategory];
      if (cp) {
        cp.allocatedTasks += 1;
        if (isCompleted) {
          cp.completedTasks += 1;
          catCompletedFlags[item.workloadCategory] = true;
        } else {
          cp.pendingTasks += 1;
        }
      }

      const wk = item.weekKey || 'undated';
      if (!weekStatsMap.has(wk)) {
        weekStatsMap.set(wk, { weekKey: wk, allocated: 0, completed: 0, marksObtained: 0, maxMarks: 0 });
      }
      const wRow = weekStatsMap.get(wk);
      wRow.allocated += 1;
      if (isCompleted) wRow.completed += 1;
      if (grade) {
        wRow.marksObtained += Number(grade.marksObtained) || 0;
        wRow.maxMarks += Number(item.maxMarks) || 10;
      }
    }

    ['sunday_workload', 'festival_holiday', 'daily_wfh', 'regular_classroom'].forEach(ck => {
      if (catCompletedFlags[ck]) categoryParticipation[ck].participatingStudents += 1;
    });

    const allocatedCount = scopedTasks.length;
    const approvedCompletionPct = allocatedCount > 0 ? Math.round((completedCount / allocatedCount) * 100) : null;
    const taskScorePct = taskMaxMarks > 0 ? Math.round((taskMarksObtained / taskMaxMarks) * 100) : null;

    // Assessments across Mock Drives & Quizzes inside student record
    const studentMocks = mockByStudentMap.get(sIdStr) || [];
    const mockPctList = studentMocks
      .map(m => {
        if (m.percentage !== undefined && m.percentage !== null && Number.isFinite(Number(m.percentage))) {
          return Number(m.percentage);
        }
        const denom = Number(m.mockDriveId?.maxMarks || m.maxScore || 0);
        if (denom > 0) return ((Number(m.totalMarks ?? m.score ?? 0)) / denom) * 100;
        return null;
      })
      .filter(v => v !== null);
    const mockDriveScorePct = mockPctList.length > 0
      ? Math.round(mockPctList.reduce((a, b) => a + b, 0) / mockPctList.length)
      : null;

    const studentQuizzes = quizByStudentMap.get(sIdStr) || [];
    const quizAvgPct = studentQuizzes.length > 0
      ? Math.round(studentQuizzes.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / studentQuizzes.length)
      : null;

    const assessmentComponents = [taskScorePct, mockDriveScorePct, quizAvgPct].filter(v => v !== null);
    const overallAssessmentPct = assessmentComponents.length > 0
      ? Math.round(assessmentComponents.reduce((a, b) => a + b, 0) / assessmentComponents.length)
      : null;

    // Weekly trend array sorted chronologically
    const weeklyPerformanceTrend = Array.from(weekStatsMap.values())
      .filter(w => w.weekKey !== 'undated')
      .sort((a, b) => a.weekKey.localeCompare(b.weekKey))
      .map(w => ({
        weekKey: w.weekKey,
        weekLabel: w.weekKey.split('_to_')[0] || w.weekKey,
        allocated: w.allocated,
        completed: w.completed,
        approvedCompletionPct: w.allocated > 0 ? Math.round((w.completed / w.allocated) * 100) : 0,
        assessmentPct: w.maxMarks > 0 ? Math.round((w.marksObtained / w.maxMarks) * 100) : null
      }));

    let trendDirection = 'stable';
    let trendDeltaPct = 0;
    if (weeklyPerformanceTrend.length >= 2) {
      const first = weeklyPerformanceTrend[0].approvedCompletionPct;
      const last = weeklyPerformanceTrend[weeklyPerformanceTrend.length - 1].approvedCompletionPct;
      trendDeltaPct = last - first;
      trendDirection = trendDeltaPct > 0 ? 'up' : trendDeltaPct < 0 ? 'down' : 'stable';
    } else if (weeklyPerformanceTrend.length === 1) {
      trendDirection = 'single_week';
    }

    if (tier === 'A' || tier === 'B') {
      const bucket = clusterCompAccum[tier];
      bucket.students += 1;
      bucket.totalAllocated += allocatedCount;
      bucket.totalCompleted += completedCount;
      if (approvedCompletionPct !== null) {
        bucket.withTargetCount += 1;
        bucket.sumCompletionPct += approvedCompletionPct;
      }
      if (overallAssessmentPct !== null) {
        bucket.gradePercentages.push(overallAssessmentPct);
      }
    }

    if (clusterFilter === 'A' && tier !== 'A') continue;
    if (clusterFilter === 'B' && tier !== 'B') continue;
    if (clusterFilter === 'unassigned' && tier !== 'unassigned') continue;

    studentReports.push({
      studentId: studentObj._id,
      name: studentObj.name || 'Student',
      rollNumber: studentObj.rollNumber || '',
      email: studentObj.email || '',
      batchId: bIdStr,
      batchName: bDoc?.batchName || 'Batch',
      cluster: {
        _id: activeClusterDoc?._id || enr.clusterId || null,
        name: activeClusterDoc?.name || enr.clusterNameSnapshot || 'Unassigned',
        tier
      },
      approvedPercent,
      exclusions,
      allocatedTasks: allocatedCount,
      completedTasks: completedCount,
      pendingTasks: pendingCount,
      overdueTasks: overdueCount,
      approvedCompletionPct,
      assessmentScores: {
        gradedTasksCount,
        taskMarksObtained,
        taskMaxMarks,
        taskScorePct,
        mockDriveScorePct,
        quizAvgPct,
        overallAssessmentPct
      },
      weeklyPerformanceTrend,
      trendDirection,
      trendDeltaPct
    });
  }

  studentReports.sort((a, b) => a.name.localeCompare(b.name));

  const finalizeClusterSummary = (b) => ({
    studentCount: b.students,
    activeStudentsWithTarget: b.withTargetCount,
    avgApprovedCompletionPct: b.withTargetCount > 0 ? Math.round(b.sumCompletionPct / b.withTargetCount) : 0,
    totalAllocatedTasks: b.totalAllocated,
    totalCompletedTasks: b.totalCompleted,
    avgAssessmentPct: b.gradePercentages.length > 0
      ? Math.round(b.gradePercentages.reduce((x, y) => x + y, 0) / b.gradePercentages.length)
      : null
  });

  const finalizeParticipation = (cp) => ({
    ...cp,
    completionRatePct: cp.allocatedTasks > 0 ? Math.round((cp.completedTasks / cp.allocatedTasks) * 100) : 0,
    participationRatePct: cp.eligibleStudents > 0 ? Math.round((cp.participatingStudents / cp.eligibleStudents) * 100) : 0
  });

  return {
    dateRange: { startDateStr, endDateStr },
    evaluationRuleNote: 'Fair Workload Evaluation: Every student completion % is calculated strictly against their own approved workload target (Cluster A 100% vs Cluster B 100%/75%/50%/25%).',
    adminReports: {
      clusterDistribution,
      workloadPercentDistribution,
      completionByCluster: {
        clusterA: finalizeClusterSummary(clusterCompAccum.A),
        clusterB: finalizeClusterSummary(clusterCompAccum.B)
      },
      weeklyWorkloadAllocation: Array.from(weeklyAllocationMap.values()).sort((a, b) => a.weekKey.localeCompare(b.weekKey)),
      participationMetrics: {
        sunday: finalizeParticipation(categoryParticipation.sunday_workload),
        festival: finalizeParticipation(categoryParticipation.festival_holiday),
        wfh: finalizeParticipation(categoryParticipation.daily_wfh),
        classroom: finalizeParticipation(categoryParticipation.regular_classroom)
      }
    },
    mentorReports: {
      studentsCount: studentReports.length,
      studentReports
    }
  };
};

module.exports = {
  resolveAnalyticsDateRange,
  getISTWeekBucketForDateStr,
  buildClusterWorkloadAnalyticsReport
};
