const { normalizeIdStr, resolveClusterTier, filterTasksForStudentClusters } = require('./clusterHelper');
const { formatClusterBTaskTitle } = require('./saruWorkloadEngine');

/**
 * Computes real Dashboard Overview (student & Cluster B tier/exclusion counts) and
 * Weekly Allocation Status indicators from live DB collections for the filtered scope.
 */
const computeWorkloadDashboardMetrics = ({
  enrollments = [],
  weekPublication = null,
  clusterBPlan = null,
  diffPreview = null,
  latestRun = null,
  activeWeekAllocations = [],
  pendingClusterRequests = [],
  mentorFilter = 'all',
  clusterFilter = 'all',
  batchMentorMap = new Map()
} = {}) => {
  const overview = {
    totalStudents: 0,
    clusterACount: 0,
    clusterBCount: 0,
    otherClusterCount: 0,
    unassignedCount: 0,
    percentCounts: { 100: 0, 75: 0, 50: 0, 25: 0 },
    exclusionCounts: { noSunday: 0, noFestival: 0, noDailyWfh: 0 }
  };

  // Deduplicate student enrollments inside scoped batches (respecting mentor & cluster filters)
  const scopedEnrollments = [];
  for (const enr of enrollments || []) {
    if (!enr || !enr.studentId || enr.status !== 'approved') continue;
    const bIdStr = normalizeIdStr(enr.batchId);
    if (mentorFilter && mentorFilter !== 'all') {
      const batchMentors = batchMentorMap.get(bIdStr) || [];
      if (!batchMentors.includes(String(mentorFilter))) continue;
    }

    const activeClusterDoc = enr.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted
      ? enr.clusterId
      : null;
    const tier = activeClusterDoc
      ? resolveClusterTier(activeClusterDoc)
      : (enr.clusterNameSnapshot ? resolveClusterTier(enr.clusterNameSnapshot) : 'unassigned');

    if (clusterFilter === 'A' && tier !== 'A') continue;
    if (clusterFilter === 'B' && tier !== 'B') continue;
    if (clusterFilter === 'unassigned' && tier !== 'unassigned') continue;
    if (clusterFilter && !['all', 'A', 'B', 'unassigned'].includes(clusterFilter)) {
      if (normalizeIdStr(activeClusterDoc?._id || enr.clusterId) !== String(clusterFilter)) continue;
    }

    scopedEnrollments.push({ enr, activeClusterDoc, tier });

    overview.totalStudents += 1;
    if (tier === 'A') {
      overview.clusterACount += 1;
    } else if (tier === 'B') {
      overview.clusterBCount += 1;
      const pct = [25, 50, 75, 100].includes(Number(enr.clusterPreferences?.workloadPercent))
        ? Number(enr.clusterPreferences.workloadPercent)
        : 100;
      overview.percentCounts[pct] = (overview.percentCounts[pct] || 0) + 1;
      if (enr.clusterPreferences?.excludeSundayWorkload) overview.exclusionCounts.noSunday += 1;
      if (enr.clusterPreferences?.excludeFestivalWorkload) overview.exclusionCounts.noFestival += 1;
      if (enr.clusterPreferences?.excludeDailyWfhWorkload) overview.exclusionCounts.noDailyWfh += 1;
    } else if (tier === 'unassigned') {
      overview.unassignedCount += 1;
    } else {
      overview.otherClusterCount += 1;
    }
  }

  // Real active allocation count per student for this batch+week
  const activeAllocatedStudentIds = new Set();
  for (const alloc of activeWeekAllocations || []) {
    if (alloc?.status === 'active' && alloc?.studentId) {
      activeAllocatedStudentIds.add(normalizeIdStr(alloc.studentId));
    }
  }

  const latestResultByStudent = new Map();
  for (const sr of latestRun?.studentResults || []) {
    const sid = normalizeIdStr(sr?.studentId);
    if (sid) latestResultByStudent.set(sid, sr);
  }

  const diffByStudent = new Map();
  for (const dp of diffPreview?.studentPreviews || []) {
    const sid = normalizeIdStr(dp?.studentId);
    if (sid) diffByStudent.set(sid, dp);
  }

  let pendingAllocationApprovals = 0;
  let successfullyAllocatedStudents = 0;
  let failedAllocations = 0;
  let studentsNeedingManualReview = 0;

  const pendingReqStudentIds = new Set(
    (pendingClusterRequests || [])
      .filter(r => r && r.status === 'pending' && r.studentId)
      .map(r => normalizeIdStr(r.studentId))
  );

  for (const item of scopedEnrollments) {
    if (item.tier !== 'B') {
      const sid = normalizeIdStr(item.enr.studentId);
      if (pendingReqStudentIds.has(sid)) {
        studentsNeedingManualReview += 1;
      }
      continue;
    }

    const sid = normalizeIdStr(item.enr.studentId);
    const runRes = latestResultByStudent.get(sid) || null;
    const diffRes = diffByStudent.get(sid) || null;
    const hasActiveAlloc = activeAllocatedStudentIds.has(sid);

    if (runRes && (runRes.status === 'failed' || runRes.status === 'partial')) {
      failedAllocations += 1;
      studentsNeedingManualReview += 1;
    } else if (hasActiveAlloc) {
      successfullyAllocatedStudents += 1;
      if (diffRes && (diffRes.toAddCount > 0 || diffRes.futureRemovableCount > 0)) {
        pendingAllocationApprovals += 1;
        if (diffRes.futureRemovableCount > 0) studentsNeedingManualReview += 1;
      } else if (pendingReqStudentIds.has(sid)) {
        studentsNeedingManualReview += 1;
      }
    } else if (weekPublication && clusterBPlan) {
      // Cluster B plan exists for student but allocation has not yet been approved/executed
      pendingAllocationApprovals += 1;
      if (clusterBPlan.reviewStatus === 'pending_review' || pendingReqStudentIds.has(sid)) {
        studentsNeedingManualReview += 1;
      }
    } else if (pendingReqStudentIds.has(sid)) {
      studentsNeedingManualReview += 1;
    }
  }

  const clusterAPublicationStatus = weekPublication ? 'published' : 'not_published';
  const clusterBGenerationStatus = weekPublication?.clusterBGeneration?.status || (clusterBPlan ? 'generated' : 'not_started');

  return {
    scopedEnrollments,
    overview,
    weeklyStatus: {
      clusterAPublicationStatus,
      publicationVersion: weekPublication?.version || null,
      publishedTaskCount: weekPublication?.totalTaskCount || 0,
      publishedAt: weekPublication?.publishedAt || null,
      clusterBGenerationStatus,
      planReviewStatus: clusterBPlan?.reviewStatus || 'none',
      roundingRule: clusterBPlan?.roundingRule || 'ceil',
      roundingRuleLabel: clusterBPlan?.roundingRuleLabel || 'Round Up (Ceiling)',
      allocationStatus: weekPublication?.allocationStatus?.status || 'not_allocated',
      pendingAllocationApprovals,
      successfullyAllocatedStudents,
      failedAllocations,
      studentsNeedingManualReview,
      pendingClusterApplications: pendingReqStudentIds.size
    }
  };
};

/**
 * Builds detailed student workload record: cluster, %, exclusions, allocated/completed/pending tasks & weekly performance.
 */
const buildStudentWorkloadDetailSummary = ({
  enrollment,
  batchDoc = null,
  clusterDoc = null,
  clusterTier = 'unassigned',
  weekStartDate = '',
  weekEndDate = '',
  weekKey = '',
  weekPublication = null,
  studentPlan = null,
  studentWeekAllocations = [],
  weekTasks = [],
  memberships = [],
  submissions = [],
  grades = [],
  managedTaskIdsByBatch = null,
  latestRunResult = null
} = {}) => {
  const studentObj = enrollment?.studentId && typeof enrollment.studentId === 'object'
    ? enrollment.studentId
    : { _id: enrollment?.studentId };
  const sIdStr = normalizeIdStr(studentObj._id);
  const bIdStr = normalizeIdStr(enrollment?.batchId || batchDoc?._id);

  const subByTaskMap = new Map();
  for (const sub of submissions || []) {
    if (!sub || !sub.taskId) continue;
    const tid = normalizeIdStr(sub.taskId);
    if (tid) subByTaskMap.set(tid, sub);
  }

  const gradeBySubIdMap = new Map();
  for (const g of grades || []) {
    if (!g || !g.submissionId) continue;
    const subId = normalizeIdStr(g.submissionId);
    if (subId) gradeBySubIdMap.set(subId, g);
  }

  const weekTaskByIdMap = new Map();
  for (const t of weekTasks || []) {
    if (t && t._id) weekTaskByIdMap.set(normalizeIdStr(t._id), t);
  }

  const activeAllocs = (studentWeekAllocations || []).filter(a => a && a.status === 'active');
  const activeAllocByTaskMap = new Map();
  activeAllocs.forEach(a => {
    const tid = normalizeIdStr(a.taskId);
    if (tid) activeAllocByTaskMap.set(tid, a);
  });

  let effectiveTasks = [];

  if (clusterTier === 'B') {
    if (activeAllocs.length > 0) {
      // Allocated via Phase 7 StudentTaskAllocation
      effectiveTasks = activeAllocs
        .map(a => {
          const tid = normalizeIdStr(a.taskId);
          const dbTask = weekTaskByIdMap.get(tid) || (typeof a.taskId === 'object' ? a.taskId : null) || {};
          return {
            _id: a.taskId?._id || a.taskId,
            title: a.taskTitleSnapshot || formatClusterBTaskTitle(dbTask.title || 'Allocated Task', a.approvedWorkloadPercent || 100),
            baseTitle: dbTask.title || 'Allocated Task',
            description: dbTask.description || '',
            taskCategory: dbTask.category || a.taskCategorySnapshot || 'General',
            workloadCategory: a.workloadCategory || dbTask.workloadCategory || 'regular_classroom',
            maxMarks: Number(dbTask.maxMarks ?? 10) || 10,
            dueDate: a.dueDate || dbTask.dueDate || null,
            scheduledAt: a.scheduledAt || dbTask.scheduledAt || null,
            isOptional: Boolean(dbTask.isOptional),
            allocationSource: a.allocationSource || 'saru_ai',
            isManualOverride: Boolean(a.isManualOverride),
            overrideReason: a.overrideReason || '',
            allocationState: 'allocated'
          };
        });
    } else if (studentPlan && Array.isArray(studentPlan.selectedTasks) && studentPlan.selectedTasks.length > 0) {
      // Planned by SaRu AI (awaiting mentor approval/allocation)
      effectiveTasks = studentPlan.selectedTasks.map(st => ({
        _id: st.taskId,
        title: st.allocatedTitle || formatClusterBTaskTitle(st.title, studentPlan.approvedPreferences?.workloadPercent ?? 100),
        baseTitle: st.title,
        description: st.description || '',
        taskCategory: st.taskCategory || 'General',
        workloadCategory: st.workloadCategory || 'regular_classroom',
        maxMarks: Number(st.maxMarks) || 10,
        dueDate: st.dueDate || null,
        scheduledAt: st.scheduledAt || null,
        isOptional: Boolean(st.isOptional),
        allocationSource: 'saru_ai',
        isManualOverride: false,
        overrideReason: '',
        allocationState: 'planned_pending_approval'
      }));
    } else {
      // Legacy / non-publication week fallback
      const visible = filterTasksForStudentClusters({
        tasks: weekTasks,
        enrollments: [enrollment],
        memberships,
        submittedTaskIds: Array.from(subByTaskMap.keys()),
        studentTaskAllocations: activeAllocs,
        managedTaskIdsByBatch
      });
      effectiveTasks = visible.map(t => ({
        _id: t._id,
        title: t.title,
        description: t.description || '',
        taskCategory: t.category || 'General',
        workloadCategory: t.workloadCategory || 'regular_classroom',
        maxMarks: Number(t.maxMarks) || 10,
        dueDate: t.dueDate || null,
        scheduledAt: t.scheduledAt || null,
        isOptional: Boolean(t.isOptional),
        allocationSource: 'cluster_direct',
        isManualOverride: false,
        overrideReason: '',
        allocationState: 'direct'
      }));
    }
  } else {
    // Cluster A or other structured cluster sees published/visible week tasks untouched
    const sourceForWeek = weekPublication && Array.isArray(weekPublication.tasks) && weekPublication.tasks.length > 0
      ? weekPublication.tasks.map(pt => weekTaskByIdMap.get(normalizeIdStr(pt.taskId)) || {
          _id: pt.taskId,
          batchId: enrollment.batchId,
          clusterId: pt.clusterId || null,
          title: pt.title,
          category: pt.taskCategory,
          workloadCategory: pt.workloadCategory,
          maxMarks: pt.maxMarks,
          dueDate: pt.dueDate,
          scheduledAt: pt.scheduledAt,
          isOptional: pt.isOptional
        })
      : filterTasksForStudentClusters({
          tasks: weekTasks,
          enrollments: [enrollment],
          memberships,
          submittedTaskIds: Array.from(subByTaskMap.keys())
        });

    effectiveTasks = sourceForWeek.map(t => ({
      _id: t._id,
      title: t.title,
      description: t.description || '',
      taskCategory: t.category || 'General',
      workloadCategory: t.workloadCategory || 'regular_classroom',
      maxMarks: Number(t.maxMarks) || 10,
      dueDate: t.dueDate || null,
      scheduledAt: t.scheduledAt || null,
      isOptional: Boolean(t.isOptional),
      allocationSource: 'cluster_a_structured',
      isManualOverride: false,
      overrideReason: '',
      allocationState: 'structured'
    }));
  }

  const nowMs = Date.now();
  const allocatedTasks = [];
  const completedTasks = [];
  const pendingTasks = [];
  let totalMaxMarks = 0;
  let totalMarksObtained = 0;
  let gradedTasksCount = 0;
  let gradedMaxMarks = 0;
  let overdueCount = 0;

  for (const t of effectiveTasks) {
    const tidStr = normalizeIdStr(t._id);
    const sub = subByTaskMap.get(tidStr) || null;
    const isCompleted = Boolean(sub && sub.status !== 'resubmit');
    const grade = sub ? (gradeBySubIdMap.get(normalizeIdStr(sub._id)) || null) : null;
    const isOverdue = Boolean(!isCompleted && t.dueDate && new Date(t.dueDate).getTime() < nowMs);
    if (isOverdue) overdueCount += 1;

    totalMaxMarks += Number(t.maxMarks) || 0;
    if (grade) {
      gradedTasksCount += 1;
      totalMarksObtained += Number(grade.marksObtained) || 0;
      gradedMaxMarks += Number(t.maxMarks) || 0;
    }

    const enrichedItem = {
      ...t,
      taskId: t._id,
      isCompleted,
      isOverdue,
      submissionStatus: sub?.status || 'pending',
      submittedAt: sub?.submittedAt || sub?.createdAt || null,
      marksObtained: grade ? Number(grade.marksObtained) : null,
      gradeFeedback: grade?.feedback || ''
    };

    allocatedTasks.push(enrichedItem);
    if (isCompleted) completedTasks.push(enrichedItem);
    else pendingTasks.push(enrichedItem);
  }

  const totalAllocated = allocatedTasks.length;
  const completedCount = completedTasks.length;
  const pendingCount = pendingTasks.length;
  const completionRatePct = totalAllocated > 0 ? Math.round((completedCount / totalAllocated) * 100) : 0;
  const performancePct = gradedMaxMarks > 0 ? Math.round((totalMarksObtained / gradedMaxMarks) * 100) : null;

  const approvedPercent = clusterTier === 'B'
    ? ([25, 50, 75, 100].includes(Number(enrollment?.clusterPreferences?.workloadPercent))
        ? Number(enrollment.clusterPreferences.workloadPercent)
        : 100)
    : 100;

  const exclusionPreferences = clusterTier === 'B'
    ? {
        excludeSundayWorkload: Boolean(enrollment?.clusterPreferences?.excludeSundayWorkload),
        excludeFestivalWorkload: Boolean(enrollment?.clusterPreferences?.excludeFestivalWorkload),
        excludeDailyWfhWorkload: Boolean(enrollment?.clusterPreferences?.excludeDailyWfhWorkload),
        effectiveFromDateStr: enrollment?.clusterPreferences?.effectiveFromDateStr || ''
      }
    : {
        excludeSundayWorkload: false,
        excludeFestivalWorkload: false,
        excludeDailyWfhWorkload: false,
        effectiveFromDateStr: ''
      };

  let stateBadge = 'unassigned';
  if (latestRunResult && (latestRunResult.status === 'failed' || latestRunResult.status === 'partial')) {
    stateBadge = 'failed';
  } else if (clusterTier === 'A') {
    stateBadge = weekPublication ? 'structured_published' : 'structured_idle';
  } else if (clusterTier === 'B') {
    if (activeAllocs.length > 0) stateBadge = 'allocated';
    else if (studentPlan) stateBadge = 'pending_approval';
    else stateBadge = 'no_weekly_plan';
  }

  return {
    student: {
      _id: studentObj._id,
      name: studentObj.name || 'Student',
      rollNumber: studentObj.rollNumber || '',
      email: studentObj.email || '',
      profileImage: studentObj.profileImage || '/logo.png'
    },
    batch: {
      _id: bIdStr,
      batchName: batchDoc?.batchName || 'Batch'
    },
    week: {
      weekStartDate,
      weekEndDate,
      weekKey
    },
    approvedCluster: {
      clusterId: clusterDoc?._id || enrollment?.clusterId || null,
      name: clusterDoc?.name || enrollment?.clusterNameSnapshot || 'Unassigned',
      tier: clusterTier,
      workloadType: clusterTier === 'B' ? 'flexible' : 'structured'
    },
    approvedWorkloadPercent: approvedPercent,
    exclusionPreferences,
    allocationState: stateBadge,
    allocationError: latestRunResult?.errorMessage || '',
    allocatedTasks,
    completedTasks,
    pendingTasks,
    weeklyPerformance: {
      totalAllocated,
      completedCount,
      pendingCount,
      overdueCount,
      completionRatePct,
      gradedTasksCount,
      totalMarksObtained,
      gradedMaxMarks,
      totalMaxMarks,
      performancePct
    }
  };
};

module.exports = {
  computeWorkloadDashboardMetrics,
  buildStudentWorkloadDetailSummary
};
