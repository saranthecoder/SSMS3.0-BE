const { normalizeIdStr } = require('./clusterHelper');
const { formatClusterBTaskTitle } = require('./saruWorkloadEngine');

/**
 * Checks whether an already-allocated task should remain strictly protected from automatic removal
 * during workload republishing (already submitted, already released/past-due, or manually overridden by mentor).
 */
const isAllocationProtectedFromOverwrite = ({ allocation, hasSubmission = false, now = new Date(), allowReplaceUnsubmitted = false } = {}) => {
  if (!allocation) return false;
  if (hasSubmission) return true;
  if (allocation.isManualOverride || allocation.allocationSource === 'manual_mentor') return true;
  if (allowReplaceUnsubmitted) return false;

  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const schedMs = allocation.scheduledAt ? new Date(allocation.scheduledAt).getTime() : null;
  const dueMs = allocation.dueDate ? new Date(allocation.dueDate).getTime() : null;

  // Released / active tasks (or past-due tasks) are never silently overwritten
  if (schedMs && Number.isFinite(schedMs) && schedMs <= nowMs) return true;
  if (!schedMs && (!dueMs || dueMs <= nowMs || Number.isFinite(dueMs))) {
    // If scheduledAt is null, the task was immediately released upon allocation unless dueDate is far future
    // Protect already-allocated active non-scheduled tasks unless explicitly future-scheduled
    return !schedMs && Boolean(allocation.allocatedAt && new Date(allocation.allocatedAt).getTime() <= nowMs);
  }
  return false;
};

/**
 * Compares a calculated ClusterBWorkloadPlan against existing active StudentTaskAllocation records
 * and Submissions in the same (batchId, weekKey) to generate a complete Allocation & Difference Preview.
 */
const buildAllocationDiffPreview = ({
  plan,
  existingAllocations = [],
  submissions = [],
  now = new Date(),
  allowReplaceUnsubmitted = false
} = {}) => {
  const existingByStudent = new Map();
  let totalActiveExisting = 0;

  for (const alloc of existingAllocations || []) {
    if (!alloc || alloc.status !== 'active') continue;
    const sId = normalizeIdStr(alloc.studentId);
    const tId = normalizeIdStr(alloc.taskId);
    if (!sId || !tId) continue;
    if (!existingByStudent.has(sId)) existingByStudent.set(sId, new Map());
    existingByStudent.get(sId).set(tId, alloc);
    totalActiveExisting += 1;
  }

  const submittedKeySet = new Set();
  for (const sub of submissions || []) {
    if (!sub || !sub.studentId || !sub.taskId) continue;
    submittedKeySet.add(`${normalizeIdStr(sub.studentId)}:${normalizeIdStr(sub.taskId)}`);
  }

  const totals = {
    studentsCount: 0,
    totalDesiredTasks: 0,
    toAdd: 0,
    alreadyAllocatedUnchanged: 0,
    protectedExisting: 0,
    futureRemovable: 0
  };

  const studentPreviews = [];

  for (const sp of plan?.studentPlans || []) {
    const sId = normalizeIdStr(sp.studentId);
    if (!sId) continue;

    const studentExistingMap = existingByStudent.get(sId) || new Map();
    const desiredTasks = Array.isArray(sp.selectedTasks) ? sp.selectedTasks : [];
    const desiredById = new Map();

    const unchangedTasks = [];
    const tasksToAdd = [];
    const scheduleUpdates = [];
    const protectedExistingTasks = [];
    const futureRemovableTasks = [];

    for (const dt of desiredTasks) {
      const tId = normalizeIdStr(dt.taskId);
      if (!tId || desiredById.has(tId)) continue; // Duplicate prevention guard
      desiredById.set(tId, dt);
      const desiredTitle = dt.allocatedTitle || formatClusterBTaskTitle(dt.title, sp.approvedPreferences?.workloadPercent ?? 100);

      if (studentExistingMap.has(tId)) {
        const existingAlloc = studentExistingMap.get(tId);
        const hasSub = submittedKeySet.has(`${sId}:${tId}`);
        const newSchedMs = dt.scheduledAt ? new Date(dt.scheduledAt).getTime() : 0;
        const oldSchedMs = existingAlloc.scheduledAt ? new Date(existingAlloc.scheduledAt).getTime() : 0;
        const newDueMs = dt.dueDate ? new Date(dt.dueDate).getTime() : 0;
        const oldDueMs = existingAlloc.dueDate ? new Date(existingAlloc.dueDate).getTime() : 0;
        const titleChanged = Boolean(desiredTitle && existingAlloc.taskTitleSnapshot !== desiredTitle);
        if (!hasSub && !existingAlloc.isManualOverride && (Math.abs(newSchedMs - oldSchedMs) > 60000 || Math.abs(newDueMs - oldDueMs) > 60000 || titleChanged)) {
          scheduleUpdates.push({
            taskId: dt.taskId,
            title: dt.title,
            allocatedTitle: desiredTitle,
            scheduledAt: dt.scheduledAt || null,
            dueDate: dt.dueDate || null
          });
        }
        unchangedTasks.push({
          taskId: dt.taskId,
          title: dt.title,
          allocatedTitle: desiredTitle,
          workloadCategory: dt.workloadCategory,
          dueDate: dt.dueDate || existingAlloc.dueDate || null,
          scheduledAt: dt.scheduledAt || existingAlloc.scheduledAt || null,
          allocationSource: existingAlloc.allocationSource || 'saru_ai'
        });
      } else {
        tasksToAdd.push({
          taskId: dt.taskId,
          title: dt.title,
          allocatedTitle: desiredTitle,
          taskCategory: dt.taskCategory || 'General',
          workloadCategory: dt.workloadCategory,
          maxMarks: dt.maxMarks || 10,
          dueDate: dt.dueDate || null,
          scheduledAt: dt.scheduledAt || null
        });
      }
    }

    for (const [existingTid, alloc] of studentExistingMap.entries()) {
      if (desiredById.has(existingTid)) continue;
      const hasSubmission = submittedKeySet.has(`${sId}:${existingTid}`);
      const isProtected = isAllocationProtectedFromOverwrite({
        allocation: alloc,
        hasSubmission,
        now,
        allowReplaceUnsubmitted
      });

      const entrySummary = {
        allocationId: alloc._id || null,
        taskId: alloc.taskId,
        workloadCategory: alloc.workloadCategory,
        dueDate: alloc.dueDate || null,
        scheduledAt: alloc.scheduledAt || null,
        allocationSource: alloc.allocationSource || 'saru_ai',
        reason: hasSubmission
          ? 'Already submitted by student'
          : (alloc.isManualOverride || alloc.allocationSource === 'manual_mentor')
          ? 'Manual mentor override'
          : isProtected
          ? 'Already released / active schedule'
          : 'Unstarted future allocation omitted from updated plan'
      };

      if (isProtected) {
        protectedExistingTasks.push(entrySummary);
      } else {
        futureRemovableTasks.push(entrySummary);
      }
    }

    totals.studentsCount += 1;
    totals.totalDesiredTasks += desiredById.size;
    totals.toAdd += tasksToAdd.length;
    totals.alreadyAllocatedUnchanged += unchangedTasks.length;
    totals.protectedExisting += protectedExistingTasks.length;
    totals.futureRemovable += futureRemovableTasks.length;

    studentPreviews.push({
      studentId: sp.studentId,
      studentName: sp.studentName,
      rollNumber: sp.rollNumber || '',
      approvedWorkloadPercent: sp.approvedPreferences?.workloadPercent ?? 100,
      approvedExclusions: {
        excludeSundayWorkload: Boolean(sp.approvedPreferences?.excludeSundayWorkload),
        excludeFestivalWorkload: Boolean(sp.approvedPreferences?.excludeFestivalWorkload),
        excludeDailyWfhWorkload: Boolean(sp.approvedPreferences?.excludeDailyWfhWorkload)
      },
      counts: sp.counts || {},
      unchangedCount: unchangedTasks.length,
      toAddCount: tasksToAdd.length,
      protectedCount: protectedExistingTasks.length,
      futureRemovableCount: futureRemovableTasks.length,
      tasksToAdd,
      scheduleUpdates,
      unchangedTasks,
      protectedExistingTasks,
      futureRemovableTasks
    });
  }

  const hasExistingAllocations = totalActiveExisting > 0;
  const isRepublishDiff = hasExistingAllocations && (
    totals.toAdd > 0 || totals.protectedExisting > 0 || totals.futureRemovable > 0
  );

  return {
    publicationId: plan?.publicationId || null,
    publicationVersion: Number(plan?.publicationVersion) || 1,
    batchId: plan?.batchId || null,
    weekKey: plan?.weekKey || '',
    hasExistingAllocations,
    isRepublishDiff,
    requiresDiffApproval: hasExistingAllocations && (totals.toAdd > 0 || totals.futureRemovable > 0),
    hasFutureRemovals: totals.futureRemovable > 0,
    totals,
    studentPreviews
  };
};

/**
 * Constructs idempotent MongoDB bulkWrite operations for one student's task allocation slice,
 * preserving original taskId, dueDate, scheduledAt, workloadCategory, approvedWorkloadPercent,
 * and publicationId while preventing duplicate (studentId, taskId) creation.
 */
const buildStudentAllocationBulkOps = ({
  publication,
  plan,
  runId,
  studentPreview,
  actor,
  applyFutureRemovals = false,
  actionType = 'allocated',
  now = new Date()
}) => {
  const ops = [];
  const seenTaskIds = new Set();
  const allocatedTaskIds = [];
  let newlyTargetedCount = 0;

  const actorId = actor?._id || actor?.id || publication?.publishedBy;
  const actorName = actor?.name || actor?.role || 'Mentor';

  for (const item of studentPreview.tasksToAdd || []) {
    const tIdStr = normalizeIdStr(item.taskId);
    if (!tIdStr || seenTaskIds.has(tIdStr)) continue;
    seenTaskIds.add(tIdStr);
    allocatedTaskIds.push(item.taskId);
    newlyTargetedCount += 1;

    ops.push({
      updateOne: {
        filter: {
          studentId: studentPreview.studentId,
          taskId: item.taskId
        },
        update: {
          $set: {
            batchId: publication.batchId,
            publicationId: publication._id,
            publicationVersion: Number(publication.version) || 1,
            planId: plan?._id || null,
            allocationRunId: runId,
            weekStartDate: publication.weekStartDate,
            weekEndDate: publication.weekEndDate,
            weekKey: publication.weekKey,
            clusterId: studentPreview.clusterId || null,
            clusterNameSnapshot: studentPreview.clusterName || 'Cluster B',
            approvedWorkloadPercent: studentPreview.approvedWorkloadPercent,
            approvedExclusions: studentPreview.approvedExclusions,
            workloadCategory: item.workloadCategory,
            taskCategorySnapshot: item.taskCategory || 'General',
            taskTitleSnapshot: item.allocatedTitle || formatClusterBTaskTitle(item.title, studentPreview.approvedWorkloadPercent),
            allocationSource: 'saru_ai',
            status: 'active',
            dueDate: item.dueDate || null,
            scheduledAt: item.scheduledAt || null,
            isManualOverride: false,
            overrideReason: '',
            allocatedBy: actorId,
            allocatedByName: actorName,
            allocatedAt: now,
            notifiedAt: now,
            lastError: ''
          },
          $push: {
            history: {
              action: actionType,
              source: 'saru_ai',
              publicationId: publication._id,
              publicationVersion: Number(publication.version) || 1,
              actorId,
              actorName,
              reason: actionType === 'retried'
                ? 'Recovered via failed-allocation retry'
                : `SaRu AI Cluster B v${publication.version} (${studentPreview.approvedWorkloadPercent}%)`,
              at: now
            }
          }
        },
        upsert: true
      }
    });
  }

  let removedFutureCount = 0;
  if (Array.isArray(studentPreview.scheduleUpdates) && studentPreview.scheduleUpdates.length > 0) {
    for (const upd of studentPreview.scheduleUpdates) {
      ops.push({
        updateOne: {
          filter: {
            studentId: studentPreview.studentId,
            taskId: upd.taskId,
            status: 'active',
            isManualOverride: { $ne: true }
          },
          update: {
            $set: {
              dueDate: upd.dueDate || null,
              scheduledAt: upd.scheduledAt || null,
              ...(upd.allocatedTitle ? { taskTitleSnapshot: upd.allocatedTitle } : {}),
              allocationRunId: runId
            }
          }
        }
      });
    }
  }
  if (applyFutureRemovals && Array.isArray(studentPreview.futureRemovableTasks) && studentPreview.futureRemovableTasks.length > 0) {
    for (const rem of studentPreview.futureRemovableTasks) {
      ops.push({
        updateOne: {
          filter: {
            studentId: studentPreview.studentId,
            taskId: rem.taskId,
            status: 'active'
          },
          update: {
            $set: {
              status: 'removed',
              allocationRunId: runId
            },
            $push: {
              history: {
                action: 'diff_updated',
                source: 'saru_ai',
                publicationId: publication._id,
                publicationVersion: Number(publication.version) || 1,
                actorId,
                actorName,
                reason: `Removed unstarted future task upon Mentor diff approval for v${publication.version}`,
                at: now
              }
            }
          }
        }
      });
      removedFutureCount += 1;
    }
  }

  return {
    ops,
    allocatedTaskIds,
    newlyTargetedCount,
    removedFutureCount
  };
};

/**
 * Computes authoritative run outcome status — never marks partial failure as 'completed'.
 */
const resolveRunOverallStatus = ({ totalTargetedStudents = 0, succeededStudents = 0, failedStudents = 0 }) => {
  if (totalTargetedStudents === 0) return 'completed';
  if (failedStudents === 0) return 'completed';
  if (succeededStudents > 0 && failedStudents > 0) return 'partial_failure';
  return 'failed';
};

module.exports = {
  isAllocationProtectedFromOverwrite,
  buildAllocationDiffPreview,
  buildStudentAllocationBulkOps,
  resolveRunOverallStatus
};
