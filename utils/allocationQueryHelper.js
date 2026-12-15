const StudentTaskAllocation = require('../models/StudentTaskAllocation');
const WeeklyWorkloadPublication = require('../models/WeeklyWorkloadPublication');
const { normalizeIdStr } = require('./clusterHelper');

/**
 * Loads active StudentTaskAllocation records for a student and the set of taskIds governed
 * by allocated WeeklyWorkloadPublications per batch so unallocated Cluster B tasks in allocated
 * weeks are cleanly hidden from that Cluster B student while preserving legacy & Cluster A flows.
 */
const loadStudentAllocationVisibilityContext = async ({ studentId, batchIds = [] }) => {
  const bIds = (Array.isArray(batchIds) ? batchIds : []).filter(Boolean);
  if (!studentId || bIds.length === 0) {
    return {
      studentTaskAllocations: [],
      allocationByTaskIdMap: new Map(),
      managedTaskIdsByBatch: new Map()
    };
  }

  const [allocations, allocatedPubs] = await Promise.all([
    StudentTaskAllocation.find({
      studentId,
      batchId: { $in: bIds },
      status: 'active'
    }).select('taskId batchId publicationId publicationVersion weekKey weekStartDate weekEndDate workloadCategory taskCategorySnapshot taskTitleSnapshot allocationSource approvedWorkloadPercent isManualOverride overrideReason dueDate scheduledAt allocatedAt').lean(),
    WeeklyWorkloadPublication.find({
      batchId: { $in: bIds },
      'allocationStatus.status': { $in: ['allocated', 'partial_failure'] }
    }).select('batchId tasks.taskId').lean()
  ]);

  const allocationByTaskIdMap = new Map();
  for (const a of allocations) {
    const tId = normalizeIdStr(a.taskId);
    if (tId) allocationByTaskIdMap.set(tId, a);
  }

  const managedTaskIdsByBatch = new Map();
  for (const pub of allocatedPubs) {
    const bId = normalizeIdStr(pub.batchId);
    if (!bId) continue;
    if (!managedTaskIdsByBatch.has(bId)) managedTaskIdsByBatch.set(bId, new Set());
    const set = managedTaskIdsByBatch.get(bId);
    for (const item of pub.tasks || []) {
      const tId = normalizeIdStr(item?.taskId);
      if (tId) set.add(tId);
    }
  }
  // Also mark any taskIds directly present in StudentTaskAllocation for this batch as managed
  for (const a of allocations) {
    const bId = normalizeIdStr(a.batchId);
    const tId = normalizeIdStr(a.taskId);
    if (bId && tId) {
      if (!managedTaskIdsByBatch.has(bId)) managedTaskIdsByBatch.set(bId, new Set());
      managedTaskIdsByBatch.get(bId).add(tId);
    }
  }

  return {
    studentTaskAllocations: allocations,
    allocationByTaskIdMap,
    managedTaskIdsByBatch
  };
};

/**
 * Loads batch-wide active allocations and managed publication taskIds for attendance/eligibility evaluation.
 */
const loadBatchAllocationVisibilityContext = async ({ batchId, studentIds = [] }) => {
  const sIds = (Array.isArray(studentIds) ? studentIds : []).filter(Boolean);
  if (!batchId) {
    return { allocationsByStudentMap: new Map(), managedTaskIdsByBatch: new Map() };
  }

  const [allocations, allocatedPubs] = await Promise.all([
    sIds.length > 0
      ? StudentTaskAllocation.find({
          batchId,
          studentId: { $in: sIds },
          status: 'active'
        }).select('studentId taskId status workloadCategory allocationSource').lean()
      : Promise.resolve([]),
    WeeklyWorkloadPublication.find({
      batchId,
      'allocationStatus.status': { $in: ['allocated', 'partial_failure'] }
    }).select('batchId tasks.taskId').lean()
  ]);

  const allocationsByStudentMap = new Map();
  for (const a of allocations) {
    const sId = normalizeIdStr(a.studentId);
    if (!sId) continue;
    if (!allocationsByStudentMap.has(sId)) allocationsByStudentMap.set(sId, []);
    allocationsByStudentMap.get(sId).push(a);
  }

  const managedSet = new Set();
  for (const pub of allocatedPubs) {
    for (const item of pub.tasks || []) {
      const tId = normalizeIdStr(item?.taskId);
      if (tId) managedSet.add(tId);
    }
  }
  for (const a of allocations) {
    const tId = normalizeIdStr(a.taskId);
    if (tId) managedSet.add(tId);
  }

  const managedTaskIdsByBatch = new Map();
  if (managedSet.size > 0) {
    managedTaskIdsByBatch.set(normalizeIdStr(batchId), managedSet);
  }

  return { allocationsByStudentMap, managedTaskIdsByBatch };
};

module.exports = {
  loadStudentAllocationVisibilityContext,
  loadBatchAllocationVisibilityContext
};
