const { getISTDateStr } = require('./checkinEligibility');
const { normalizeIdStr, resolveClusterTier } = require('./clusterHelper');
const { isSundayDateStr } = require('./disciplinaryPolicy');

const WORKLOAD_CATEGORIES = [
  'regular_classroom',
  'daily_wfh',
  'sunday_workload',
  'festival_holiday'
];

const WORKLOAD_CATEGORY_LABELS = Object.freeze({
  regular_classroom: 'Regular Classroom Workload',
  daily_wfh: 'Daily WFH Workload',
  sunday_workload: 'Sunday Workload',
  festival_holiday: 'Festival / Public Holiday Workload'
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const normalizeWeekRange = ({ weekStartDate, weekEndDate }) => {
  const start = String(weekStartDate || '').trim();
  const end = String(weekEndDate || '').trim();
  if (!DATE_RE.test(start) || !DATE_RE.test(end)) {
    return { valid: false, message: 'weekStartDate and weekEndDate must be valid YYYY-MM-DD dates.' };
  }
  if (start > end) {
    return { valid: false, message: 'weekStartDate cannot be later than weekEndDate.' };
  }
  const startMs = new Date(`${start}T00:00:00+05:30`).getTime();
  const endMs = new Date(`${end}T00:00:00+05:30`).getTime();
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
    return { valid: false, message: 'Invalid week date values.' };
  }
  const daySpan = Math.round((endMs - startMs) / (24 * 60 * 60 * 1000)) + 1;
  if (daySpan > 14) {
    return { valid: false, message: 'Weekly workload window cannot exceed 14 days.' };
  }
  return {
    valid: true,
    weekStartDate: start,
    weekEndDate: end,
    weekKey: `${start}_to_${end}`,
    daySpan
  };
};

const resolveTaskEffectiveISTDateStr = (task) => {
  if (!task) return '';
  const refDate = task.scheduledAt || task.dueDate || task.createdAt;
  if (!refDate) return '';
  return getISTDateStr(new Date(refDate));
};

const inferTaskWorkloadCategory = (task = {}, holidayDateSet = null) => {
  const explicitCat = task.workloadCategory && WORKLOAD_CATEGORIES.includes(task.workloadCategory)
    ? task.workloadCategory
    : '';
  const dateStr = resolveTaskEffectiveISTDateStr(task);
  if (holidayDateSet && dateStr && holidayDateSet.has(dateStr) && (!explicitCat || explicitCat === 'regular_classroom')) {
    return 'festival_holiday';
  }
  if (explicitCat) {
    return explicitCat;
  }
  if (dateStr && isSundayDateStr(dateStr)) {
    return 'sunday_workload';
  }
  const titleText = String(task.title || '');
  if (/\b(festival|holiday|diwali|pongal|eid|christmas|republic|independence)\b/i.test(titleText)) {
    return 'festival_holiday';
  }
  if (task.category === 'HW' || /\b(wfh|work\s*from\s*home|homework)\b/i.test(titleText)) {
    return 'daily_wfh';
  }
  return 'regular_classroom';
};

/**
 * Selects eligible Cluster A / batch-common published tasks falling within [weekStartDate, weekEndDate] (IST).
 * Never duplicates tasks and excludes Cluster B-only tasks & drafts.
 */
const filterClusterASourceTasksForWeek = ({
  tasks = [],
  weekStartDate,
  weekEndDate,
  clusterByIdMap = new Map(),
  holidayDateSet = null
}) => {
  const seenTaskIds = new Set();
  const result = [];

  for (const t of tasks || []) {
    if (!t || !t._id || t.status === 'draft') continue;
    const tId = normalizeIdStr(t._id);
    if (seenTaskIds.has(tId)) continue;

    // Exclude Cluster B-only tasks; keep Cluster A and Common Batch (clusterId === null)
    const cIdStr = normalizeIdStr(t.clusterId);
    if (cIdStr) {
      const clusterDoc = (typeof t.clusterId === 'object' && t.clusterId?.name)
        ? t.clusterId
        : clusterByIdMap.get(cIdStr);
      const tier = resolveClusterTier(clusterDoc || t.clusterNameSnapshot || '');
      if (tier === 'B') continue;
    }

    const effDateStr = resolveTaskEffectiveISTDateStr(t);
    if (!effDateStr || effDateStr < weekStartDate || effDateStr > weekEndDate) {
      continue;
    }

    seenTaskIds.add(tId);
    result.push({
      ...t,
      effectiveDateStr: effDateStr,
      suggestedWorkloadCategory: inferTaskWorkloadCategory(t, holidayDateSet)
    });
  }

  return result;
};

/**
 * Validates selected task references and constructs an immutable versioned WeeklyWorkloadPublication snapshot.
 * Guarantees zero task duplication and zero silent edits to existing student Task records.
 */
const buildPublicationSnapshotPayload = ({
  batch,
  actor,
  weekStartDate,
  weekEndDate,
  weekKey,
  weekLabel = '',
  taskEntries = [],
  dbTasks = [],
  previousLatestPublication = null,
  changeSummary = '',
  clusterByIdMap = new Map()
}) => {
  if (!batch || !batch._id) {
    return { valid: false, statusCode: 400, message: 'Valid batch is required.' };
  }
  if (!Array.isArray(taskEntries) || taskEntries.length === 0) {
    return { valid: false, statusCode: 400, message: 'Select at least one Cluster A / common batch task to publish for this week.' };
  }

  const dbTaskMap = new Map((dbTasks || []).map(t => [normalizeIdStr(t._id), t]));
  const batchIdStr = normalizeIdStr(batch._id);
  const seenIds = new Set();

  const categorySummary = {
    regular_classroom: { taskCount: 0, taskIds: [] },
    daily_wfh: { taskCount: 0, taskIds: [] },
    sunday_workload: { taskCount: 0, taskIds: [] },
    festival_holiday: { taskCount: 0, taskIds: [] }
  };

  const taskSnapshots = [];

  for (const entry of taskEntries) {
    const tId = normalizeIdStr(entry?.taskId);
    if (!tId) {
      return { valid: false, statusCode: 400, message: 'Every workload entry must include a valid taskId.' };
    }
    if (seenIds.has(tId)) {
      return {
        valid: false,
        statusCode: 400,
        message: 'Duplicate task reference detected. Publishing weekly workload must not duplicate Cluster A tasks.'
      };
    }
    seenIds.add(tId);

    const dbTask = dbTaskMap.get(tId);
    if (!dbTask) {
      return { valid: false, statusCode: 404, message: `Task ${tId} was not found.` };
    }
    if (normalizeIdStr(dbTask.batchId) !== batchIdStr) {
      return { valid: false, statusCode: 400, message: `Task "${dbTask.title}" does not belong to the selected batch.` };
    }
    if (dbTask.status === 'draft') {
      return { valid: false, statusCode: 400, message: `Draft task "${dbTask.title}" cannot be published until it is allocated in Tasks.` };
    }

    const cIdStr = normalizeIdStr(dbTask.clusterId);
    if (cIdStr) {
      const cObj = (typeof dbTask.clusterId === 'object' && dbTask.clusterId?.name)
        ? dbTask.clusterId
        : clusterByIdMap.get(cIdStr);
      if (resolveClusterTier(cObj || dbTask.clusterNameSnapshot || '') === 'B') {
        return {
          valid: false,
          statusCode: 400,
          message: `Task "${dbTask.title}" targets Cluster B directly and cannot be published as Cluster A source workload.`
        };
      }
    }

    const wCat = entry.workloadCategory || inferTaskWorkloadCategory(dbTask);
    if (!WORKLOAD_CATEGORIES.includes(wCat)) {
      return {
        valid: false,
        statusCode: 400,
        message: `Invalid workload category "${wCat}". Allowed: ${WORKLOAD_CATEGORIES.join(', ')}.`
      };
    }

    categorySummary[wCat].taskCount += 1;
    categorySummary[wCat].taskIds.push(dbTask._id);

    taskSnapshots.push({
      taskId: dbTask._id,
      title: dbTask.title,
      taskCategory: dbTask.category || 'General',
      workloadCategory: wCat,
      maxMarks: Number(dbTask.maxMarks) || 10,
      dueDate: dbTask.dueDate || null,
      scheduledAt: dbTask.scheduledAt || null,
      clusterId: cIdStr ? dbTask.clusterId?._id || dbTask.clusterId : null,
      clusterNameSnapshot: dbTask.clusterNameSnapshot || (dbTask.clusterId?.name || ''),
      isOptional: Boolean(dbTask.isOptional)
    });
  }

  const nextVersion = previousLatestPublication ? (Number(previousLatestPublication.version) || 0) + 1 : 1;
  const mentorRef = batch.mentorId?._id || batch.mentorId || actor._id;
  const mentorName = batch.mentorId?.name || actor?.name || 'Mentor';

  return {
    valid: true,
    payload: {
      batchId: batch._id,
      batchName: batch.batchName || '',
      weekStartDate,
      weekEndDate,
      weekKey,
      weekLabel: String(weekLabel || '').trim() || `${weekStartDate} to ${weekEndDate}`,
      mentorId: mentorRef,
      mentorName,
      publishedBy: actor._id,
      publishedByName: actor.name || actor.role,
      publishedByRole: actor.role,
      tasks: taskSnapshots,
      categorySummary,
      totalTaskCount: taskSnapshots.length,
      version: nextVersion,
      status: 'published',
      isLatestVersion: true,
      publishedAt: new Date(),
      changeSummary: String(changeSummary || '').trim().slice(0, 300),
      previousVersionId: previousLatestPublication?._id || null,
      clusterBGeneration: {
        triggered: false,
        status: 'not_started',
        triggeredAt: null,
        note: ''
      }
    }
  };
};

/**
 * Post-publication hook stub for Phase 6 (SaRu AI Cluster B workload engine).
 * Strictly executes ONLY after a WeeklyWorkloadPublication is persisted as 'published'.
 */
const buildPostPublicationTriggerResult = (publication) => {
  if (!publication || !publication._id || publication.status !== 'published') {
    throw new Error('Cluster B workload generation cannot trigger before Cluster A publication succeeds.');
  }
  return {
    triggered: true,
    status: 'pending_saru_ai',
    triggeredAt: new Date(),
    note: `Cluster A publication v${publication.version} committed (${publication.totalTaskCount} task(s)); queued for SaRu AI Cluster B calculation.`
  };
};

module.exports = {
  WORKLOAD_CATEGORIES,
  WORKLOAD_CATEGORY_LABELS,
  normalizeWeekRange,
  resolveTaskEffectiveISTDateStr,
  inferTaskWorkloadCategory,
  filterClusterASourceTasksForWeek,
  buildPublicationSnapshotPayload,
  buildPostPublicationTriggerResult
};
