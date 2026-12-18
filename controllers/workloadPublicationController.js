const mongoose = require('mongoose');
const Batch = require('../models/Batch');
const Task = require('../models/Task');
const Cluster = require('../models/Cluster');
const Enrollment = require('../models/Enrollment');
const ClusterMembership = require('../models/ClusterMembership');
const ClusterRequest = require('../models/ClusterRequest');
const WeeklyWorkloadPublication = require('../models/WeeklyWorkloadPublication');
const ClusterBWorkloadPlan = require('../models/ClusterBWorkloadPlan');
const StudentTaskAllocation = require('../models/StudentTaskAllocation');
const WorkloadAllocationRun = require('../models/WorkloadAllocationRun');
const Submission = require('../models/Submission');
const Grade = require('../models/Grade');
const socketHandlers = require('../sockets/socketHandlers');
const { invalidateStudentAnalyticsCache } = require('./analyticsController');
const { getISTDateStr } = require('../utils/checkinEligibility');
const { isBatchMentorOrAdmin, normalizeIdStr, resolveClusterTier } = require('../utils/clusterHelper');
const {
  WORKLOAD_CATEGORIES,
  WORKLOAD_CATEGORY_LABELS,
  normalizeWeekRange,
  filterClusterASourceTasksForWeek,
  resolveTaskEffectiveISTDateStr,
  inferTaskWorkloadCategory,
  buildPublicationSnapshotPayload
} = require('../utils/weeklyWorkloadPublication');
const {
  ROUNDING_RULES,
  DEFAULT_ROUNDING_RULE,
  normalizeRoundingRule,
  formatClusterBTaskTitle,
  summarizePlanByPercentTier,
  generateClusterBWorkloadPreview
} = require('../utils/saruWorkloadEngine');
const {
  buildAllocationDiffPreview,
  buildStudentAllocationBulkOps,
  resolveRunOverallStatus
} = require('../utils/clusterBAllocationEngine');
const {
  computeWorkloadDashboardMetrics,
  buildStudentWorkloadDetailSummary
} = require('../utils/workloadDashboardHelper');
const {
  buildClusterBStudentWeeklySummary
} = require('../utils/studentWorkloadHelper');
const { getISTWeekBucketForDateStr } = require('../utils/clusterWorkloadReportHelper');
const { buildFestivalDateSet } = require('../utils/workloadPayload');

const validateBatchAccess = async (req, batchId) => {
  if (!batchId || !mongoose.Types.ObjectId.isValid(batchId)) {
    const err = new Error('Valid batchId is required.');
    err.statusCode = 400;
    throw err;
  }
  const batch = await Batch.findById(batchId)
    .populate('mentorId', 'name email role')
    .lean();
  if (!batch) {
    const err = new Error('Batch not found.');
    err.statusCode = 404;
    throw err;
  }
  if (!isBatchMentorOrAdmin(req.user, batch)) {
    const err = new Error('Not authorized to publish weekly workload for this batch.');
    err.statusCode = 403;
    throw err;
  }
  return batch;
};

/**
 * Post-publication SaRu AI calculation hook (Phase 6):
 * Runs deterministic quota/exclusion rules + SaRu AI balanced selection for every approved Cluster B student
 * whenever Cluster A's weekly workload is published or recalculated. Never modifies Cluster A tasks.
 */
const inFlightCalculations = new Map();

const loadWorkingHoursAndClusterBInputs = async ({
  batchId,
  taskIds = [],
  startDateStr = '',
  endDateStr = '',
  weekKey = '',
  preserveExistingActive = false
}) => {
  const DailyWorkload = require('../models/DailyWorkload');
  const [dbTasks, enrollments, activeWeekAllocs, batchDoc, batchClusters, weekDailyWorkloads] = await Promise.all([
    taskIds.length > 0 ? Task.find({ _id: { $in: taskIds } }).select('-codingSpec').lean() : Promise.resolve([]),
    Enrollment.find({ batchId, status: 'approved' })
      .select('batchId studentId clusterId clusterNameSnapshot clusterPreferences clusterAssignedAt status')
      .populate('studentId', 'name rollNumber email profileImage')
      .populate('clusterId', 'name color workloadType isDeleted')
      .lean(),
    (preserveExistingActive && weekKey)
      ? StudentTaskAllocation.find({
          batchId,
          weekKey,
          status: 'active'
        }).select('studentId taskId').lean()
      : Promise.resolve([]),
    Batch.findById(batchId).select('checkInTime autoWfhTime onsiteMinHours wfhMinHours batchName mentorId mentors festivalDates').lean(),
    Cluster.find({ batchId, isDeleted: false }).select('_id name workloadType').lean(),
    (startDateStr && endDateStr)
      ? DailyWorkload.find({
          batchId,
          dateStr: { $gte: startDateStr, $lte: endDateStr }
        }).select('dateStr clusterKey onsiteMinHours wfhMinHours autoWfhTime').lean()
      : Promise.resolve([])
  ]);

  const clusterA = batchClusters.find(c => resolveClusterTier(c) === 'A') || null;
  const clusterAKey = clusterA ? normalizeIdStr(clusterA._id) : '';
  const dailyWorkloadsByDate = new Map();
  for (const dw of weekDailyWorkloads) {
    if (!dw?.dateStr) continue;
    const prev = dailyWorkloadsByDate.get(dw.dateStr);
    if (!prev || (clusterAKey && dw.clusterKey === clusterAKey)) {
      if (dw.clusterKey === 'batch' || (clusterAKey && dw.clusterKey === clusterAKey)) {
        dailyWorkloadsByDate.set(dw.dateStr, dw);
      }
    }
  }
  const workingHoursContext = {
    checkInTime: batchDoc?.checkInTime || '09:00',
    autoWfhTime: batchDoc?.autoWfhTime || '19:00',
    onsiteMinHours: Number(batchDoc?.onsiteMinHours) > 0 ? Number(batchDoc.onsiteMinHours) : 4,
    wfhMinHours: Number(batchDoc?.wfhMinHours) > 0 ? Number(batchDoc.wfhMinHours) : 4,
    dailyWorkloadsByDate
  };

  const existingActiveTaskIdsByStudentMap = new Map();
  for (const alloc of activeWeekAllocs) {
    const sid = normalizeIdStr(alloc?.studentId);
    const tid = normalizeIdStr(alloc?.taskId);
    if (!sid || !tid) continue;
    if (!existingActiveTaskIdsByStudentMap.has(sid)) {
      existingActiveTaskIdsByStudentMap.set(sid, new Set());
    }
    existingActiveTaskIdsByStudentMap.get(sid).add(tid);
  }

  const clusterBEnrollments = enrollments.filter(enr => {
    if (!enr?.studentId?._id) return false;
    if (enr.clusterId && typeof enr.clusterId === 'object' && enr.clusterId.isDeleted) return false;
    return resolveClusterTier(enr.clusterId || enr.clusterNameSnapshot) === 'B';
  });

  const clusterBStudentIds = clusterBEnrollments.map(e => e.studentId._id);
  const memberships = clusterBStudentIds.length > 0
    ? await ClusterMembership.find({
        batchId,
        studentId: { $in: clusterBStudentIds }
      }).sort({ joinedAt: -1 }).lean()
    : [];

  const membershipsByStudentMap = new Map();
  for (const m of memberships) {
    const sId = normalizeIdStr(m.studentId);
    if (!sId) continue;
    if (!membershipsByStudentMap.has(sId)) membershipsByStudentMap.set(sId, []);
    membershipsByStudentMap.get(sId).push(m);
  }

  return {
    batchDoc,
    batchClusters,
    clusterByIdMap: new Map(batchClusters.map(c => [c._id.toString(), c])),
    dbTasks,
    workingHoursContext,
    existingActiveTaskIdsByStudentMap,
    clusterBEnrollments,
    membershipsByStudentMap
  };
};

const executeClusterBCalculationInternal = async (pub, { resolvedRule, strictPercentReduction = false, generatedBy, preserveExistingActive = false, scheduleOverride = null, preloadedInputs = null }) => {
  const taskIds = Array.from(
    new Set((pub?.tasks || []).map(item => normalizeIdStr(item.taskId)).filter(id => mongoose.Types.ObjectId.isValid(id)))
  );

  const {
    dbTasks,
    workingHoursContext,
    existingActiveTaskIdsByStudentMap,
    clusterBEnrollments,
    membershipsByStudentMap
  } = preloadedInputs || await loadWorkingHoursAndClusterBInputs({
    batchId: pub.batchId,
    taskIds,
    startDateStr: pub.weekStartDate,
    endDateStr: pub.weekEndDate,
    weekKey: pub.weekKey,
    preserveExistingActive
  });

  const computedPlan = generateClusterBWorkloadPreview({
    publication: pub,
    dbTasks,
    clusterBEnrollments,
    membershipsByStudentMap,
    existingActiveTaskIdsByStudentMap: preserveExistingActive ? existingActiveTaskIdsByStudentMap : null,
    roundingRule: resolvedRule,
    strictPercentReduction,
    generatedBy: generatedBy || pub.publishedBy,
    workingHoursContext,
    scheduleOverride
  });

  const existingPlan = await ClusterBWorkloadPlan.findOne({ publicationId: pub._id }).select('_id recalculationCount').lean();
  const nextRecalcCount = existingPlan ? (Number(existingPlan.recalculationCount) || 1) + 1 : 1;

  const savedPlan = await ClusterBWorkloadPlan.findOneAndUpdate(
    { publicationId: pub._id },
    {
      $set: {
        ...computedPlan,
        recalculationCount: nextRecalcCount,
        reviewStatus: 'pending_review',
        reviewedBy: null,
        reviewedByName: '',
        reviewedAt: null,
        reviewNote: ''
      }
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  ).lean();

  const generationMeta = {
    triggered: true,
    status: 'generated',
    triggeredAt: new Date(),
    note: `SaRu AI calculated Cluster B workloads for ${computedPlan.summaryStats.totalClusterBStudents} student(s) from Cluster A v${pub.version} using "${computedPlan.roundingRuleLabel}" (${computedPlan.summaryStats.totalTasksAssignedAcrossStudents} total task assignments queued for mentor review).`
  };

  const updatedPublication = await WeeklyWorkloadPublication.findByIdAndUpdate(
    pub._id,
    { $set: { clusterBGeneration: generationMeta } },
    { new: true }
  ).lean();

  return {
    publication: updatedPublication || { ...pub, clusterBGeneration: generationMeta },
    plan: savedPlan
  };
};

const runClusterBCalculationForPublication = async (publicationInput, { roundingRule = DEFAULT_ROUNDING_RULE, strictPercentReduction = false, generatedBy = null, preserveExistingActive = false, scheduleOverride = null, preloadedInputs = null } = {}) => {
  const pub = typeof publicationInput?.toObject === 'function' ? publicationInput.toObject() : publicationInput;
  const resolvedRule = normalizeRoundingRule(roundingRule);
  const flightKey = scheduleOverride
    ? `${normalizeIdStr(pub._id)}:${resolvedRule}:${strictPercentReduction ? 'strict' : 'std'}:${scheduleOverride.mode}:${scheduleOverride.startTime || ''}:${scheduleOverride.endTime || ''}`
    : `${normalizeIdStr(pub._id)}:${resolvedRule}:${preserveExistingActive ? 'inc' : 'full'}`;

  if (inFlightCalculations.has(flightKey)) {
    return inFlightCalculations.get(flightKey);
  }

  const jobPromise = executeClusterBCalculationInternal(pub, { resolvedRule, strictPercentReduction, generatedBy, preserveExistingActive, scheduleOverride, preloadedInputs })
    .finally(() => {
      inFlightCalculations.delete(flightKey);
    });
  inFlightCalculations.set(flightKey, jobPromise);
  return jobPromise;
};

const triggerClusterBGenerationProcess = async (publicationDoc, options = {}) => {
  const pub = typeof publicationDoc?.toObject === 'function' ? publicationDoc.toObject() : publicationDoc;
  try {
    const { publication } = await runClusterBCalculationForPublication(pub, options);
    return publication;
  } catch (calcErr) {
    const failMeta = {
      triggered: true,
      status: 'failed',
      triggeredAt: new Date(),
      note: `SaRu AI Cluster B calculation failed: ${calcErr.message}`
    };
    const updated = await WeeklyWorkloadPublication.findByIdAndUpdate(
      pub._id,
      { $set: { clusterBGeneration: failMeta } },
      { new: true }
    ).lean();
    return updated || { ...pub, clusterBGeneration: failMeta };
  }
};

// @desc    Preview Cluster A & common batch tasks available for weekly workload publication
// @route   GET /api/workload-publications/preview?batchId=...&weekStartDate=...&weekEndDate=...
// @access  Private (Mentor/Admin)
const getWeeklyWorkloadPreview = async (req, res) => {
  try {
    const { batchId, weekStartDate, weekEndDate } = req.query;
    const batch = await validateBatchAccess(req, batchId);

    const range = normalizeWeekRange({ weekStartDate, weekEndDate });
    if (!range.valid) {
      return res.status(400).json({ message: range.message });
    }

    const [clusters, batchTasks, weekPublications] = await Promise.all([
      Cluster.find({ batchId: batch._id, isDeleted: false }).select('_id name color workloadType').lean(),
      Task.find({ batchId: batch._id, status: { $ne: 'draft' } })
        .select('batchId clusterId title category workloadCategory maxMarks dueDate scheduledAt createdAt status isOptional difficulty')
        .populate('clusterId', 'name color workloadType isDeleted')
        .sort({ scheduledAt: 1, dueDate: 1, createdAt: 1 })
        .lean(),
      WeeklyWorkloadPublication.find({ batchId: batch._id, weekKey: range.weekKey })
        .sort({ version: -1 })
        .lean()
    ]);

    const clusterByIdMap = new Map(clusters.map(c => [c._id.toString(), c]));
    const sourceTasks = filterClusterASourceTasksForWeek({
      tasks: batchTasks,
      weekStartDate: range.weekStartDate,
      weekEndDate: range.weekEndDate,
      clusterByIdMap,
      holidayDateSet: buildFestivalDateSet(batch?.festivalDates)
    });

    const latestPub = weekPublications.find(p => p.isLatestVersion) || weekPublications[0] || null;
    let latestClusterBPlan = latestPub
      ? await ClusterBWorkloadPlan.findOne({ publicationId: latestPub._id }).lean()
      : null;

    if (latestPub && !latestClusterBPlan) {
      try {
        const calcRes = await runClusterBCalculationForPublication(latestPub, { generatedBy: req.user._id });
        latestClusterBPlan = calcRes.plan;
      } catch {}
    }

    const latestTaskCatMap = new Map();
    if (latestPub && Array.isArray(latestPub.tasks)) {
      latestPub.tasks.forEach(item => {
        const tid = normalizeIdStr(item.taskId);
        if (tid) latestTaskCatMap.set(tid, item.workloadCategory);
      });
    }

    const enrichedTasks = sourceTasks.map(t => {
      const tid = normalizeIdStr(t._id);
      const publishedCat = latestTaskCatMap.get(tid) || null;
      return {
        _id: t._id,
        title: t.title,
        taskCategory: t.category || 'General',
        workloadCategory: publishedCat || t.suggestedWorkloadCategory,
        maxMarks: t.maxMarks,
        dueDate: t.dueDate,
        scheduledAt: t.scheduledAt,
        effectiveDateStr: t.effectiveDateStr,
        clusterId: normalizeIdStr(t.clusterId) || null,
        clusterNameSnapshot: t.clusterNameSnapshot || (t.clusterId?.name || 'Common (Entire Batch)'),
        isOptional: Boolean(t.isOptional),
        inLatestPublication: Boolean(publishedCat)
      };
    });

    res.status(200).json({
      success: true,
      batch: {
        _id: batch._id,
        batchName: batch.batchName,
        mentorId: batch.mentorId?._id || batch.mentorId || null,
        mentorName: batch.mentorId?.name || 'Batch Mentor'
      },
      week: {
        weekStartDate: range.weekStartDate,
        weekEndDate: range.weekEndDate,
        weekKey: range.weekKey,
        daySpan: range.daySpan
      },
      categories: WORKLOAD_CATEGORIES.map(key => ({ key, label: WORKLOAD_CATEGORY_LABELS[key] })),
      roundingRules: Object.values(ROUNDING_RULES),
      tasks: enrichedTasks,
      latestPublication: latestPub,
      latestClusterBPlan,
      versions: weekPublications
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    List published weekly workload versions for accessible batches
// @route   GET /api/workload-publications?batchId=...&weekKey=...
// @access  Private (Mentor/Admin)
const getWeeklyWorkloadPublications = async (req, res) => {
  try {
    const { batchId, weekKey, latestOnly } = req.query;
    const query = {};

    if (batchId && batchId !== 'all') {
      await validateBatchAccess(req, batchId);
      query.batchId = batchId;
    } else if (req.user.role === 'mentor') {
      const mentorBatches = await Batch.find({
        $or: [{ mentorId: req.user._id }, { mentors: req.user._id }]
      }).select('_id').lean();
      query.batchId = { $in: mentorBatches.map(b => b._id) };
    }

    if (weekKey) query.weekKey = String(weekKey).trim();
    if (latestOnly === 'true') query.isLatestVersion = true;

    const publications = await WeeklyWorkloadPublication.find(query)
      .populate('mentorId', 'name email')
      .populate('publishedBy', 'name role')
      .sort({ weekStartDate: -1, version: -1, publishedAt: -1 })
      .limit(100)
      .lean();

    res.status(200).json({ success: true, publications });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Get single published weekly workload version snapshot
// @route   GET /api/workload-publications/:id
// @access  Private (Mentor/Admin)
const getWeeklyWorkloadPublicationById = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid publication ID.' });
    }
    const pub = await WeeklyWorkloadPublication.findById(req.params.id)
      .populate('mentorId', 'name email')
      .populate('publishedBy', 'name role')
      .populate('previousVersionId', 'version publishedAt')
      .lean();

    if (!pub) {
      return res.status(404).json({ message: 'Weekly workload publication not found.' });
    }

    await validateBatchAccess(req, pub.batchId);
    res.status(200).json({ success: true, publication: pub });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Publish (or publish a new version of) Cluster A Weekly Workload without duplicating/mutating tasks
// Concurrency-safe, supersede-aware snapshot creator shared by publish, auto-sync, and daily-split assign
const createVersionedPublicationSnapshot = async ({
  batch,
  actor,
  weekStartDate,
  weekEndDate,
  weekKey,
  weekLabel = '',
  taskEntries = [],
  dbTasks = [],
  changeSummary = '',
  clusterByIdMap = new Map()
}) => {
  let minVersionOverride = 0;

  for (let attempt = 0; attempt < 5; attempt++) {
    // Query highest version across ALL statuses (including superseded/cleared) so deleted/cleared loads never collide on v1
    const highestDoc = await WeeklyWorkloadPublication.findOne({
      batchId: batch._id,
      weekKey
    })
      .sort({ version: -1 })
      .lean();

    const activeLatestDoc = (highestDoc && highestDoc.isLatestVersion)
      ? highestDoc
      : await WeeklyWorkloadPublication.findOne({
          batchId: batch._id,
          weekKey,
          isLatestVersion: true
        })
          .sort({ version: -1 })
          .lean();

    const previousRef = activeLatestDoc || highestDoc || null;
    const baseVersion = Math.max(Number(highestDoc?.version) || 0, minVersionOverride);
    const effectivePrev = baseVersion > 0
      ? { ...(previousRef || {}), version: baseVersion, _id: previousRef?._id || null }
      : null;

    const built = buildPublicationSnapshotPayload({
      batch,
      actor,
      weekStartDate,
      weekEndDate,
      weekKey,
      weekLabel,
      taskEntries,
      dbTasks,
      previousLatestPublication: effectivePrev,
      changeSummary,
      clusterByIdMap
    });

    if (!built.valid) {
      return { valid: false, statusCode: built.statusCode || 400, message: built.message };
    }

    await WeeklyWorkloadPublication.updateMany(
      { batchId: batch._id, weekKey, isLatestVersion: true },
      { $set: { isLatestVersion: false, status: 'superseded' } }
    );

    try {
      const createdDoc = await WeeklyWorkloadPublication.create(built.payload);
      return { valid: true, publication: createdDoc, previousLatest: activeLatestDoc || null };
    } catch (dupErr) {
      if (dupErr?.code === 11000 && attempt < 4) {
        minVersionOverride = Math.max(minVersionOverride + 1, built.payload.version);
        continue;
      }
      throw dupErr;
    }
  }

  return { valid: false, statusCode: 409, message: 'Could not allocate next publication version safely.' };
};

// @route   POST /api/workload-publications/publish
// @access  Private (Mentor/Admin)
const publishWeeklyWorkload = async (req, res) => {
  try {
    const {
      batchId,
      weekStartDate,
      weekEndDate,
      weekLabel = '',
      taskEntries = [],
      changeSummary = '',
      roundingRule = DEFAULT_ROUNDING_RULE
    } = req.body || {};

    const batch = await validateBatchAccess(req, batchId);
    const range = normalizeWeekRange({ weekStartDate, weekEndDate });
    if (!range.valid) {
      return res.status(400).json({ message: range.message });
    }

    const rawTaskIds = Array.from(
      new Set((Array.isArray(taskEntries) ? taskEntries : []).map(e => normalizeIdStr(e?.taskId)).filter(id => mongoose.Types.ObjectId.isValid(id)))
    );

    const [clusters, dbTasks] = await Promise.all([
      Cluster.find({ batchId: batch._id, isDeleted: false }).select('_id name workloadType').lean(),
      rawTaskIds.length > 0
        ? Task.find({ _id: { $in: rawTaskIds } })
            .populate('clusterId', 'name workloadType')
            .lean()
        : Promise.resolve([])
    ]);

    const clusterByIdMap = new Map(clusters.map(c => [c._id.toString(), c]));
    const snap = await createVersionedPublicationSnapshot({
      batch,
      actor: req.user,
      weekStartDate: range.weekStartDate,
      weekEndDate: range.weekEndDate,
      weekKey: range.weekKey,
      weekLabel,
      taskEntries,
      dbTasks,
      changeSummary,
      clusterByIdMap
    });

    if (!snap.valid) {
      return res.status(snap.statusCode || 400).json({ message: snap.message });
    }
    const createdDoc = snap.publication;
    const previousLatest = snap.previousLatest;

    // Rule: Trigger SaRu AI Cluster B workload calculation ONLY after successful Cluster A publication
    const finalPublication = await triggerClusterBGenerationProcess(createdDoc, {
      roundingRule,
      generatedBy: req.user._id
    });
    const clusterBPlan = await ClusterBWorkloadPlan.findOne({ publicationId: createdDoc._id }).lean();

    try {
      socketHandlers.emitToBatch(batch._id.toString(), 'weekly_workload_published', {
        batchId: batch._id.toString(),
        publicationId: finalPublication._id.toString(),
        weekKey: finalPublication.weekKey,
        version: finalPublication.version,
        totalTaskCount: finalPublication.totalTaskCount,
        clusterBStatus: finalPublication.clusterBGeneration?.status || 'generated'
      });
    } catch {}

    res.status(201).json({
      success: true,
      message: previousLatest
        ? `Published Cluster A Weekly Workload v${finalPublication.version} (${finalPublication.totalTaskCount} task(s)) and calculated Cluster B plan. Previous v${previousLatest.version} preserved.`
        : `Published Cluster A Weekly Workload v1 (${finalPublication.totalTaskCount} task(s)) and generated SaRu AI Cluster B preview.`,
      publication: finalPublication,
      clusterBPlan
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Get (or auto-calculate) SaRu AI Cluster B workload preview for a published Cluster A workload
// @route   GET /api/workload-publications/:id/cluster-b-preview
// @access  Private (Mentor/Admin)
const getClusterBWorkloadPreview = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid publication ID.' });
    }
    const pub = await WeeklyWorkloadPublication.findById(req.params.id).lean();
    if (!pub) {
      return res.status(404).json({ message: 'Weekly workload publication not found.' });
    }
    await validateBatchAccess(req, pub.batchId);

    let plan = await ClusterBWorkloadPlan.findOne({ publicationId: pub._id }).lean();
    const forceRecalc = req.query?.recalculate === 'true';

    if (!plan || forceRecalc) {
      const rule = req.query?.roundingRule || plan?.roundingRule || DEFAULT_ROUNDING_RULE;
      const calcRes = await runClusterBCalculationForPublication(pub, {
        roundingRule: rule,
        generatedBy: req.user._id
      });
      plan = calcRes.plan;
    }

    res.status(200).json({
      success: true,
      publication: pub,
      plan,
      roundingRules: Object.values(ROUNDING_RULES)
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Recalculate SaRu AI Cluster B workload plan with configurable rounding rule
// @route   POST /api/workload-publications/:id/cluster-b-calculate
// @access  Private (Mentor/Admin)
const calculateClusterBWorkloadPlan = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid publication ID.' });
    }
    const pub = await WeeklyWorkloadPublication.findById(req.params.id).lean();
    if (!pub) {
      return res.status(404).json({ message: 'Weekly workload publication not found.' });
    }
    await validateBatchAccess(req, pub.batchId);

    const requestedRule = normalizeRoundingRule(req.body?.roundingRule || DEFAULT_ROUNDING_RULE);
    const { publication: updatedPub, plan } = await runClusterBCalculationForPublication(pub, {
      roundingRule: requestedRule,
      generatedBy: req.user._id
    });

    try {
      socketHandlers.emitToBatch(pub.batchId.toString(), 'weekly_workload_published', {
        batchId: pub.batchId.toString(),
        publicationId: pub._id.toString(),
        weekKey: pub.weekKey,
        version: pub.version,
        clusterBRecalculated: true
      });
    } catch {}

    res.status(200).json({
      success: true,
      message: `SaRu AI recalculated Cluster B workload for ${plan.summaryStats?.totalClusterBStudents || 0} student(s) using "${plan.roundingRuleLabel}".`,
      publication: updatedPub,
      plan,
      roundingRules: Object.values(ROUNDING_RULES)
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Mark generated Cluster B workload preview as reviewed by Mentor/Admin before allocation
// @route   PATCH /api/workload-publications/:id/cluster-b-review
// @access  Private (Mentor/Admin)
const markClusterBWorkloadReviewed = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid publication ID.' });
    }
    const pub = await WeeklyWorkloadPublication.findById(req.params.id).lean();
    if (!pub) {
      return res.status(404).json({ message: 'Weekly workload publication not found.' });
    }
    await validateBatchAccess(req, pub.batchId);

    const reviewNote = typeof req.body?.reviewNote === 'string' ? req.body.reviewNote.trim().slice(0, 300) : '';
    const updatedPlan = await ClusterBWorkloadPlan.findOneAndUpdate(
      { publicationId: pub._id },
      {
        $set: {
          reviewStatus: 'reviewed',
          reviewedBy: req.user._id,
          reviewedByName: req.user.name || req.user.role,
          reviewedAt: new Date(),
          reviewNote
        }
      },
      { new: true }
    ).lean();

    if (!updatedPlan) {
      return res.status(404).json({ message: 'Cluster B workload plan has not been calculated yet for this publication.' });
    }

    res.status(200).json({
      success: true,
      message: `Cluster B workload plan v${pub.version} marked as reviewed and ready for allocation.`,
      plan: updatedPlan
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

/**
 * Loads publication + plan + active week allocations + student submissions + run history to compute
 * an accurate Allocation / Difference Preview before allocating or modifying future workloads.
 */
const loadAllocationPreviewData = async ({ pub, actorId = null, allowReplaceUnsubmitted = false, preloadedPlan = null }) => {
  let plan = preloadedPlan || await ClusterBWorkloadPlan.findOne({ publicationId: pub._id }).lean();
  if (!plan) {
    const calcRes = await runClusterBCalculationForPublication(pub, { generatedBy: actorId || pub.publishedBy });
    plan = calcRes.plan;
  }

  const studentIds = (plan.studentPlans || []).map(sp => sp.studentId).filter(Boolean);
  const [existingAllocations, submissions, runs] = await Promise.all([
    StudentTaskAllocation.find({
      batchId: pub.batchId,
      weekKey: pub.weekKey,
      status: 'active'
    }).lean(),
    studentIds.length > 0
      ? Submission.find({ studentId: { $in: studentIds } }).select('studentId taskId status').lean()
      : Promise.resolve([]),
    WorkloadAllocationRun.find({ batchId: pub.batchId, weekKey: pub.weekKey })
      .sort({ createdAt: -1 })
      .limit(25)
      .lean()
  ]);

  const diffPreview = buildAllocationDiffPreview({
    plan,
    existingAllocations,
    submissions,
    now: new Date(),
    allowReplaceUnsubmitted
  });

  const latestRunForPub = runs.find(r => normalizeIdStr(r.publicationId) === normalizeIdStr(pub._id)) || runs[0] || null;
  const failedInLatestRun = latestRunForPub
    ? (latestRunForPub.studentResults || []).filter(sr => sr.status === 'failed' || sr.status === 'partial')
    : [];

  return {
    plan,
    existingAllocations,
    diffPreview,
    latestRun: latestRunForPub,
    runHistory: runs,
    failedStudentsCount: failedInLatestRun.length
  };
};

/**
 * Executes atomic idempotent student bulk writes without per-student transaction overhead.
 */
const writeStudentAllocationOps = async (ops) => {
  if (!Array.isArray(ops) || ops.length === 0) return;
  await StudentTaskAllocation.bulkWrite(ops, { ordered: false });
};

/**
 * Emits SSMS real-time notification + clears analytics cache when tasks are allocated to a student.
 */
const notifyStudentOfAllocatedTasks = async ({
  studentId,
  allocatedTaskIds = [],
  publication,
  workloadPercent,
  source = 'saru_ai',
  actorName = 'Mentor',
  manualTitle = ''
}) => {
  const sIdStr = normalizeIdStr(studentId);
  if (!sIdStr) return false;

  try {
    invalidateStudentAnalyticsCache(sIdStr);
    const firstTaskId = allocatedTaskIds[0] || null;
    const count = allocatedTaskIds.length;
    const title = manualTitle
      ? manualTitle
      : source === 'manual_mentor'
      ? `Manual Mentor Task Assigned`
      : `Cluster B Workload Allocated (${count} Task${count === 1 ? '' : 's'} @ ${workloadPercent}%)`;

    socketHandlers.emitToUser(sIdStr, 'new-task-assigned', {
      taskId: firstTaskId,
      title,
      batchId: normalizeIdStr(publication?.batchId),
      batchName: publication?.batchName || '',
      publicationId: normalizeIdStr(publication?._id),
      weekKey: publication?.weekKey || '',
      allocatedCount: count,
      allocationSource: source,
      approvedWorkloadPercent: workloadPercent,
      createdBy: actorName,
      createdAt: new Date()
    });
    return true;
  } catch {
    return false;
  }
};

/**
 * Core recoverable Phase 7 allocation executor:
 * - Idempotent & duplicate-free
 * - Isolates per-student failures so partial failures are never silently marked successful
 * - Supports initial allocation, diff_update (with explicit diff approval), and retry_failed
 */
const executeClusterBAllocationRun = async ({
  pub,
  actor,
  approvalNote = '',
  runType = 'initial_allocation',
  confirmDiff = false,
  applyFutureRemovals = false,
  allowReplaceUnsubmitted = false,
  preloadedPlan = null,
  perStudentHook = null,
  onProgress = null
}) => {
  const previewCtx = await loadAllocationPreviewData({ pub, actorId: actor?._id, allowReplaceUnsubmitted, preloadedPlan });
  const { plan, diffPreview, latestRun } = previewCtx;

  let effectiveRunType = runType;
  let parentRunId = null;

  if (runType !== 'retry_failed' && diffPreview.isRepublishDiff) {
    effectiveRunType = 'diff_update';
  }

  if (runType !== 'retry_failed' && diffPreview.requiresDiffApproval && !confirmDiff) {
    const err = new Error('Republished workload differs from active Cluster B allocations. Review the difference preview and confirm before applying changes.');
    err.statusCode = 409;
    err.requiresDiffApproval = true;
    err.diffPreview = diffPreview;
    throw err;
  }

  let targetPreviews = diffPreview.studentPreviews || [];

  if (runType === 'retry_failed') {
    if (!latestRun) {
      const err = new Error('No prior allocation run found to retry.');
      err.statusCode = 404;
      throw err;
    }
    const failedSet = new Set(
      (latestRun.studentResults || [])
        .filter(sr => sr.status === 'failed' || sr.status === 'partial')
        .map(sr => normalizeIdStr(sr.studentId))
    );
    if (failedSet.size === 0) {
      return {
        nothingToRetry: true,
        publication: pub,
        plan,
        diffPreview,
        run: latestRun
      };
    }
    parentRunId = latestRun._id;
    targetPreviews = targetPreviews.filter(sp => failedSet.has(normalizeIdStr(sp.studentId)));
  }

  // Record mentor approval on ClusterBWorkloadPlan before allocating
  if (plan.reviewStatus !== 'reviewed') {
    await ClusterBWorkloadPlan.findByIdAndUpdate(plan._id, {
      $set: {
        reviewStatus: 'reviewed',
        reviewedBy: actor._id,
        reviewedByName: actor.name || actor.role,
        reviewedAt: new Date(),
        reviewNote: approvalNote || 'Approved for Cluster B Task Allocation'
      }
    });
  }

  const clusterByStudentMap = new Map(
    (plan.studentPlans || []).map(sp => [normalizeIdStr(sp.studentId), { clusterId: sp.clusterId, clusterName: sp.clusterName }])
  );

  const runDoc = await WorkloadAllocationRun.create({
    publicationId: pub._id,
    publicationVersion: Number(pub.version) || 1,
    planId: plan._id,
    batchId: pub.batchId,
    batchName: pub.batchName || '',
    weekStartDate: pub.weekStartDate,
    weekEndDate: pub.weekEndDate,
    weekKey: pub.weekKey,
    runType: effectiveRunType,
    parentRunId,
    approvalConfirmed: true,
    approvedBy: actor._id,
    approvedByName: actor.name || actor.role,
    approvalNote: String(approvalNote || '').trim().slice(0, 300),
    overallStatus: 'in_progress',
    totalTargetedStudents: targetPreviews.length,
    diffSummary: {
      addedTasks: diffPreview.totals.toAdd,
      removedFutureTasks: applyFutureRemovals ? diffPreview.totals.futureRemovable : 0,
      preservedExistingTasks: diffPreview.totals.protectedExisting,
      alreadyAllocatedUnchanged: diffPreview.totals.alreadyAllocatedUnchanged
    },
    startedAt: new Date()
  });

  const studentResults = [];
  const errors = [];
  let succeededStudents = 0;
  let failedStudents = 0;
  let totalTasksAllocated = 0;
  let notificationsSent = 0;

  // Fast batch path: build all student bulk operations in memory and execute in a single
  // StudentTaskAllocation.bulkWrite round-trip, falling back to per-student isolation on errors/hooks.
  const now = new Date();
  const actionType = effectiveRunType === 'retry_failed' ? 'retried' : 'allocated';
  const preparedEntries = targetPreviews.map((sp) => {
    const sIdStr = normalizeIdStr(sp.studentId);
    const clusterMeta = clusterByStudentMap.get(sIdStr) || {};
    const enrichedPreview = { ...sp, clusterId: clusterMeta.clusterId || null, clusterName: clusterMeta.clusterName || 'Cluster B' };
    const built = buildStudentAllocationBulkOps({
      publication: pub,
      plan,
      runId: runDoc._id,
      studentPreview: enrichedPreview,
      actor,
      applyFutureRemovals: Boolean(applyFutureRemovals && confirmDiff),
      actionType,
      now
    });
    return { sp, enrichedPreview, ...built };
  });

  let batchWriteSucceeded = false;
  let lastProgressEmitMs = 0;
  const emitAllocProgress = (idx, sp) => {
    if (typeof onProgress !== 'function') return;
    const nowMs = Date.now();
    const isEdge = idx === 0 || idx >= preparedEntries.length - 1;
    if (!isEdge && nowMs - lastProgressEmitMs < 150) return;
    lastProgressEmitMs = nowMs;
    const sampleTask = sp?.toAdd?.[0] || sp?.unchangedTasks?.[0] || null;
    try {
      onProgress({
        completedStudents: idx + 1,
        totalStudents: preparedEntries.length,
        tierPercent: Number(sp?.approvedWorkloadPercent || 0),
        studentName: sp?.studentName || '',
        currentTaskTitle: sampleTask?.allocatedTitle || sampleTask?.taskTitleSnapshot || ''
      });
    } catch {}
  };

  if (typeof perStudentHook !== 'function') {
    const combinedOps = [];
    preparedEntries.forEach((entry) => {
      if (entry.ops.length > 0) combinedOps.push(...entry.ops);
    });
    try {
      if (combinedOps.length > 0) {
        await writeStudentAllocationOps(combinedOps);
      }
      batchWriteSucceeded = true;
    } catch {
      batchWriteSucceeded = false;
    }
  }

  if (batchWriteSucceeded) {
    for (let idx = 0; idx < preparedEntries.length; idx += 1) {
      const { sp, allocatedTaskIds, newlyTargetedCount, removedFutureCount } = preparedEntries[idx];
      emitAllocProgress(idx, sp);
      let notified = false;
      if (newlyTargetedCount > 0 || (effectiveRunType === 'retry_failed' && (sp.unchangedCount || 0) > 0)) {
        const notifyIds = allocatedTaskIds.length > 0 ? allocatedTaskIds : (sp.unchangedTasks || []).map(u => u.taskId);
        notified = await notifyStudentOfAllocatedTasks({
          studentId: sp.studentId,
          allocatedTaskIds: notifyIds,
          publication: pub,
          workloadPercent: sp.approvedWorkloadPercent,
          source: 'saru_ai',
          actorName: actor.name || actor.role
        });
      }
      succeededStudents += 1;
      totalTasksAllocated += newlyTargetedCount;
      if (notified) notificationsSent += 1;
      studentResults.push({
        studentId: sp.studentId,
        studentName: sp.studentName,
        rollNumber: sp.rollNumber,
        approvedWorkloadPercent: sp.approvedWorkloadPercent,
        expectedTaskCount: sp.counts?.totalCount || 0,
        allocatedCount: newlyTargetedCount,
        alreadyActiveCount: sp.unchangedCount || 0,
        removedFutureCount,
        allocationSource: 'saru_ai',
        status: 'allocated',
        taskIds: allocatedTaskIds,
        notified,
        errorMessage: '',
        retriedAt: effectiveRunType === 'retry_failed' ? now : null
      });
    }
  } else {
    const ALLOCATION_CHUNK_SIZE = 25;
    for (let offset = 0; offset < preparedEntries.length; offset += ALLOCATION_CHUNK_SIZE) {
      const chunk = preparedEntries.slice(offset, offset + ALLOCATION_CHUNK_SIZE);
      const chunkOutcomes = await Promise.all(chunk.map(async ({ sp, enrichedPreview, ops, allocatedTaskIds, newlyTargetedCount, removedFutureCount }) => {
        try {
          if (typeof perStudentHook === 'function') {
            await perStudentHook(enrichedPreview);
          }

          await writeStudentAllocationOps(ops);

          let notified = false;
          if (newlyTargetedCount > 0 || (effectiveRunType === 'retry_failed' && (sp.unchangedCount || 0) > 0)) {
            const notifyIds = allocatedTaskIds.length > 0 ? allocatedTaskIds : (sp.unchangedTasks || []).map(u => u.taskId);
            notified = await notifyStudentOfAllocatedTasks({
              studentId: sp.studentId,
              allocatedTaskIds: notifyIds,
              publication: pub,
              workloadPercent: sp.approvedWorkloadPercent,
              source: 'saru_ai',
              actorName: actor.name || actor.role
            });
          }

          return {
            ok: true,
            newlyTargetedCount,
            notified,
            studentResult: {
              studentId: sp.studentId,
              studentName: sp.studentName,
              rollNumber: sp.rollNumber,
              approvedWorkloadPercent: sp.approvedWorkloadPercent,
              expectedTaskCount: sp.counts?.totalCount || 0,
              allocatedCount: newlyTargetedCount,
              alreadyActiveCount: sp.unchangedCount || 0,
              removedFutureCount,
              allocationSource: 'saru_ai',
              status: 'allocated',
              taskIds: allocatedTaskIds,
              notified,
              errorMessage: '',
              retriedAt: effectiveRunType === 'retry_failed' ? now : null
            }
          };
        } catch (studentErr) {
          const msg = studentErr?.message || 'Unknown allocation error';
          return {
            ok: false,
            errorEntry: {
              studentId: sp.studentId,
              studentName: sp.studentName,
              step: effectiveRunType === 'retry_failed' ? 'retry_failed_allocation' : 'allocate_student_tasks',
              message: msg,
              timestamp: new Date()
            },
            studentResult: {
              studentId: sp.studentId,
              studentName: sp.studentName,
              rollNumber: sp.rollNumber,
              approvedWorkloadPercent: sp.approvedWorkloadPercent,
              expectedTaskCount: sp.counts?.totalCount || 0,
              allocatedCount: 0,
              alreadyActiveCount: sp.unchangedCount || 0,
              removedFutureCount: 0,
              allocationSource: 'saru_ai',
              status: 'failed',
              taskIds: [],
              notified: false,
              errorMessage: msg,
              retriedAt: effectiveRunType === 'retry_failed' ? new Date() : null
            }
          };
        }
      }));

      for (const outcome of chunkOutcomes) {
        studentResults.push(outcome.studentResult);
        if (outcome.ok) {
          succeededStudents += 1;
          totalTasksAllocated += outcome.newlyTargetedCount;
          if (outcome.notified) notificationsSent += 1;
        } else {
          failedStudents += 1;
          errors.push(outcome.errorEntry);
        }
      }
    }
  }

  const overallStatus = resolveRunOverallStatus({
    totalTargetedStudents: targetPreviews.length,
    succeededStudents,
    failedStudents
  });

  // Compute remaining failed students if this was a partial retry
  let effectiveFailedAfterRun = failedStudents;
  if (effectiveRunType === 'retry_failed' && latestRun) {
    const retriedOutcomeMap = new Map(studentResults.map(r => [normalizeIdStr(r.studentId), r.status]));
    effectiveFailedAfterRun = (latestRun.studentResults || []).filter(sr => {
      const sid = normalizeIdStr(sr.studentId);
      const latestStatus = retriedOutcomeMap.has(sid) ? retriedOutcomeMap.get(sid) : sr.status;
      return latestStatus === 'failed' || latestStatus === 'partial';
    }).length;
  }

  const finalRunStatus = effectiveRunType === 'retry_failed' && effectiveFailedAfterRun > 0 && failedStudents === 0
    ? 'partial_failure'
    : overallStatus;

  const updatedRun = await WorkloadAllocationRun.findByIdAndUpdate(
    runDoc._id,
    {
      $set: {
        overallStatus: finalRunStatus,
        succeededStudents,
        failedStudents,
        totalTasksAllocated,
        notificationsSent,
        studentResults,
        errors,
        completedAt: new Date()
      }
    },
    { new: true }
  ).lean();

  const pubAllocStatus = overallStatus === 'completed'
    ? (effectiveFailedAfterRun > 0 ? 'partial_failure' : 'allocated')
    : (overallStatus === 'partial_failure' ? 'partial_failure' : 'failed');

  const updatedPublication = await WeeklyWorkloadPublication.findByIdAndUpdate(
    pub._id,
    {
      $set: {
        allocationStatus: {
          status: pubAllocStatus,
          lastRunId: updatedRun._id,
          allocatedAt: new Date(),
          allocatedBy: actor._id,
          allocatedByName: actor.name || actor.role,
          succeededStudents,
          failedStudents: effectiveFailedAfterRun,
          totalTasksAllocated,
          note: pubAllocStatus === 'allocated'
            ? `Allocated personalized Cluster B workloads to ${succeededStudents} student(s) (${totalTasksAllocated} task record(s) created/updated).`
            : `Allocation finished with status "${pubAllocStatus}": ${succeededStudents} succeeded, ${effectiveFailedAfterRun} failed.`
        }
      }
    },
    { new: true }
  ).lean();

  return {
    nothingToRetry: false,
    publication: updatedPublication,
    plan,
    diffPreview,
    run: updatedRun
  };
};

// @desc    Get complete Allocation & Difference Preview before approving Cluster B allocation
// @route   GET /api/workload-publications/:id/allocation-preview
// @access  Private (Mentor/Admin)
const getAllocationPreview = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid publication ID.' });
    }
    const pub = await WeeklyWorkloadPublication.findById(req.params.id).lean();
    if (!pub) {
      return res.status(404).json({ message: 'Weekly workload publication not found.' });
    }
    await validateBatchAccess(req, pub.batchId);

    const data = await loadAllocationPreviewData({ pub, actorId: req.user._id });
    res.status(200).json({
      success: true,
      publication: pub,
      plan: data.plan,
      diffPreview: data.diffPreview,
      latestRun: data.latestRun,
      runHistory: data.runHistory,
      failedStudentsCount: data.failedStudentsCount
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Mentor approves & executes automatic Cluster B task allocation (idempotent & recoverable)
// @route   POST /api/workload-publications/:id/allocate
// @access  Private (Mentor/Admin)
const approveAndAllocateClusterBWorkload = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid publication ID.' });
    }
    const pub = await WeeklyWorkloadPublication.findById(req.params.id).lean();
    if (!pub) {
      return res.status(404).json({ message: 'Weekly workload publication not found.' });
    }
    await validateBatchAccess(req, pub.batchId);

    const {
      approvalNote = '',
      confirmDiff = false,
      applyFutureRemovals = false
    } = req.body || {};

    const result = await executeClusterBAllocationRun({
      pub,
      actor: req.user,
      approvalNote,
      runType: 'initial_allocation',
      confirmDiff: Boolean(confirmDiff),
      applyFutureRemovals: Boolean(applyFutureRemovals)
    });

    const isPartial = result.run.overallStatus === 'partial_failure';
    const isFailed = result.run.overallStatus === 'failed';

    res.status(isPartial ? 207 : isFailed ? 422 : 200).json({
      success: result.run.overallStatus === 'completed',
      partialFailure: isPartial,
      message: result.run.overallStatus === 'completed'
        ? `Successfully allocated Cluster B workloads to ${result.run.succeededStudents} student(s) (${result.run.totalTasksAllocated} new task assignment(s), ${result.run.notificationsSent} notified).`
        : `Allocation finished as "${result.run.overallStatus}": ${result.run.succeededStudents} succeeded, ${result.run.failedStudents} failed. Retry failed allocations safely below.`,
      publication: result.publication,
      run: result.run,
      diffPreview: result.diffPreview
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({
      message: error.message,
      requiresDiffApproval: Boolean(error.requiresDiffApproval),
      diffPreview: error.diffPreview || null
    });
  }
};

// @desc    Retry ONLY failed student allocations from the latest run
// @route   POST /api/workload-publications/:id/retry-failed-allocations
// @access  Private (Mentor/Admin)
const retryFailedClusterBAllocations = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid publication ID.' });
    }
    const pub = await WeeklyWorkloadPublication.findById(req.params.id).lean();
    if (!pub) {
      return res.status(404).json({ message: 'Weekly workload publication not found.' });
    }
    await validateBatchAccess(req, pub.batchId);

    const { approvalNote = '', applyFutureRemovals = false } = req.body || {};
    const result = await executeClusterBAllocationRun({
      pub,
      actor: req.user,
      approvalNote: approvalNote || 'Retrying failed student allocations only',
      runType: 'retry_failed',
      confirmDiff: true,
      applyFutureRemovals: Boolean(applyFutureRemovals)
    });

    if (result.nothingToRetry) {
      return res.status(200).json({
        success: true,
        message: 'No failed student allocations remain to retry.',
        publication: result.publication,
        run: result.run
      });
    }

    const isPartial = result.run.overallStatus === 'partial_failure';
    res.status(isPartial ? 207 : 200).json({
      success: result.run.overallStatus === 'completed',
      partialFailure: isPartial,
      message: result.run.overallStatus === 'completed'
        ? `Retried and recovered ${result.run.succeededStudents} failed student allocation(s).`
        : `Retry completed with ${result.run.failedStudents} remaining failure(s).`,
      publication: result.publication,
      run: result.run,
      diffPreview: result.diffPreview
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Manual Mentor Override (add or remove an original task for a Cluster B student with mandatory reason)
// @route   POST /api/workload-publications/:id/manual-override
// @access  Private (Mentor/Admin)
const manualOverrideStudentAllocation = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid publication ID.' });
    }
    const pub = await WeeklyWorkloadPublication.findById(req.params.id).lean();
    if (!pub) {
      return res.status(404).json({ message: 'Weekly workload publication not found.' });
    }
    await validateBatchAccess(req, pub.batchId);

    const { studentId, action, taskId, reason } = req.body || {};
    const trimmedReason = String(reason || '').trim();
    if (!trimmedReason) {
      return res.status(400).json({ message: 'A reason is required for manual mentor overrides.' });
    }
    if (!['add', 'remove'].includes(action)) {
      return res.status(400).json({ message: 'action must be "add" or "remove".' });
    }
    if (!mongoose.Types.ObjectId.isValid(studentId) || !mongoose.Types.ObjectId.isValid(taskId)) {
      return res.status(400).json({ message: 'Valid studentId and taskId are required.' });
    }

    const [enrollment, taskDoc, existingAlloc] = await Promise.all([
      Enrollment.findOne({ batchId: pub.batchId, studentId, status: 'approved' })
        .populate('studentId', 'name rollNumber')
        .populate('clusterId', 'name workloadType')
        .lean(),
      Task.findOne({ _id: taskId, batchId: pub.batchId, status: { $ne: 'draft' } }).lean(),
      StudentTaskAllocation.findOne({ studentId, taskId }).lean()
    ]);

    if (!enrollment || !enrollment.studentId) {
      return res.status(404).json({ message: 'Approved student enrollment not found in this batch.' });
    }
    if (!taskDoc) {
      return res.status(404).json({ message: 'Published source task not found in this batch.' });
    }

    const now = new Date();
    const pubSnap = (pub.tasks || []).find(t => normalizeIdStr(t.taskId) === normalizeIdStr(taskId));
    const workloadCategory = pubSnap?.workloadCategory || taskDoc.workloadCategory || 'regular_classroom';
    const workloadPercent = Number(enrollment.clusterPreferences?.workloadPercent) || 100;

    const runDoc = await WorkloadAllocationRun.create({
      publicationId: pub._id,
      publicationVersion: Number(pub.version) || 1,
      batchId: pub.batchId,
      batchName: pub.batchName || '',
      weekStartDate: pub.weekStartDate,
      weekEndDate: pub.weekEndDate,
      weekKey: pub.weekKey,
      runType: 'manual_override',
      approvalConfirmed: true,
      approvedBy: req.user._id,
      approvedByName: req.user.name || req.user.role,
      approvalNote: trimmedReason.slice(0, 300),
      overallStatus: 'completed',
      totalTargetedStudents: 1,
      succeededStudents: 1,
      failedStudents: 0,
      startedAt: now,
      completedAt: now
    });

    if (action === 'add') {
      await StudentTaskAllocation.findOneAndUpdate(
        { studentId, taskId },
        {
          $set: {
            batchId: pub.batchId,
            publicationId: pub._id,
            publicationVersion: Number(pub.version) || 1,
            allocationRunId: runDoc._id,
            weekStartDate: pub.weekStartDate,
            weekEndDate: pub.weekEndDate,
            weekKey: pub.weekKey,
            clusterId: enrollment.clusterId?._id || enrollment.clusterId || null,
            clusterNameSnapshot: enrollment.clusterId?.name || enrollment.clusterNameSnapshot || 'Cluster B',
            approvedWorkloadPercent: [25, 50, 75, 100].includes(workloadPercent) ? workloadPercent : 100,
            approvedExclusions: {
              excludeSundayWorkload: Boolean(enrollment.clusterPreferences?.excludeSundayWorkload),
              excludeFestivalWorkload: Boolean(enrollment.clusterPreferences?.excludeFestivalWorkload),
              excludeDailyWfhWorkload: Boolean(enrollment.clusterPreferences?.excludeDailyWfhWorkload)
            },
            workloadCategory,
            taskCategorySnapshot: taskDoc.category || 'General',
            taskTitleSnapshot: formatClusterBTaskTitle(taskDoc.title, [25, 50, 75, 100].includes(workloadPercent) ? workloadPercent : 100),
            allocationSource: 'manual_mentor',
            status: 'active',
            dueDate: taskDoc.dueDate || null,
            scheduledAt: taskDoc.scheduledAt || null,
            isManualOverride: true,
            overrideReason: trimmedReason.slice(0, 300),
            allocatedBy: req.user._id,
            allocatedByName: req.user.name || req.user.role,
            allocatedAt: now,
            notifiedAt: now,
            lastError: ''
          },
          $push: {
            history: {
              action: 'manual_added',
              source: 'manual_mentor',
              publicationId: pub._id,
              publicationVersion: Number(pub.version) || 1,
              actorId: req.user._id,
              actorName: req.user.name || req.user.role,
              reason: trimmedReason.slice(0, 300),
              at: now
            }
          }
        },
        { new: true, upsert: true, setDefaultsOnInsert: true }
      );

      await notifyStudentOfAllocatedTasks({
        studentId,
        allocatedTaskIds: [taskId],
        publication: pub,
        workloadPercent,
        source: 'manual_mentor',
        actorName: req.user.name || req.user.role,
        manualTitle: `Manual Task Assigned: ${taskDoc.title}`
      });

      await WorkloadAllocationRun.findByIdAndUpdate(runDoc._id, {
        $set: {
          totalTasksAllocated: 1,
          notificationsSent: 1,
          studentResults: [{
            studentId,
            studentName: enrollment.studentId.name,
            rollNumber: enrollment.studentId.rollNumber || '',
            approvedWorkloadPercent: workloadPercent,
            expectedTaskCount: 1,
            allocatedCount: 1,
            allocationSource: 'manual_mentor',
            status: 'allocated',
            taskIds: [taskId],
            notified: true
          }]
        }
      });

      return res.status(200).json({
        success: true,
        message: `Manually assigned "${taskDoc.title}" to ${enrollment.studentId.name} (Reason: ${trimmedReason}).`
      });
    }

    // action === 'remove'
    if (!existingAlloc || existingAlloc.status !== 'active') {
      return res.status(404).json({ message: 'Task is not currently actively allocated to this student.' });
    }
    const existingSub = await Submission.findOne({ studentId, taskId }).select('_id status').lean();
    if (existingSub) {
      return res.status(409).json({ message: `Cannot remove "${taskDoc.title}" because ${enrollment.studentId.name} has already submitted it.` });
    }

    await StudentTaskAllocation.findByIdAndUpdate(existingAlloc._id, {
      $set: {
        status: 'removed',
        allocationSource: 'manual_mentor',
        isManualOverride: true,
        overrideReason: trimmedReason.slice(0, 300),
        allocationRunId: runDoc._id
      },
      $push: {
        history: {
          action: 'manual_removed',
          source: 'manual_mentor',
          publicationId: pub._id,
          publicationVersion: Number(pub.version) || 1,
          actorId: req.user._id,
          actorName: req.user.name || req.user.role,
          reason: trimmedReason.slice(0, 300),
          at: now
        }
      }
    });

    invalidateStudentAnalyticsCache(normalizeIdStr(studentId));

    await WorkloadAllocationRun.findByIdAndUpdate(runDoc._id, {
      $set: {
        diffSummary: { removedFutureTasks: 1 },
        studentResults: [{
          studentId,
          studentName: enrollment.studentId.name,
          rollNumber: enrollment.studentId.rollNumber || '',
          approvedWorkloadPercent: workloadPercent,
          expectedTaskCount: 0,
          allocatedCount: 0,
          removedFutureCount: 1,
          allocationSource: 'manual_mentor',
          status: 'allocated',
          taskIds: [taskId],
          notified: false
        }]
      }
    });

    return res.status(200).json({
      success: true,
      message: `Manually removed "${taskDoc.title}" from ${enrollment.studentId.name}'s allocation (Reason: ${trimmedReason}).`
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Get Cluster B allocation run history & active allocation summary
// @route   GET /api/workload-publications/:id/allocation-history
// @access  Private (Mentor/Admin)
const getAllocationHistory = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid publication ID.' });
    }
    const pub = await WeeklyWorkloadPublication.findById(req.params.id).lean();
    if (!pub) {
      return res.status(404).json({ message: 'Weekly workload publication not found.' });
    }
    await validateBatchAccess(req, pub.batchId);

    const [runs, activeAllocations] = await Promise.all([
      WorkloadAllocationRun.find({ batchId: pub.batchId, weekKey: pub.weekKey })
        .select('-errors')
        .sort({ createdAt: -1 })
        .limit(30)
        .lean(),
      StudentTaskAllocation.find({ batchId: pub.batchId, weekKey: pub.weekKey, status: 'active' })
        .select('-history')
        .populate('studentId', 'name rollNumber')
        .populate('taskId', 'title category dueDate scheduledAt')
        .lean()
    ]);

    res.status(200).json({
      success: true,
      runs,
      activeAllocationsCount: activeAllocations.length,
      activeAllocations
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

const getCurrentISTWeekBounds = () => {
  const todayStr = getISTDateStr();
  const baseMs = new Date(`${todayStr}T00:00:00+05:30`).getTime();
  const istRef = new Date(new Date(baseMs).toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const day = istRef.getDay();
  const diffToMon = day === 0 ? -6 : (1 - day);
  const monMs = baseMs + diffToMon * 24 * 60 * 60 * 1000;
  const sunMs = monMs + 6 * 24 * 60 * 60 * 1000;
  return {
    weekStartDate: getISTDateStr(new Date(monMs)),
    weekEndDate: getISTDateStr(new Date(sunMs))
  };
};

// @desc    Centralized SaRu AI Workload Management Dashboard (Mentor/Admin)
// @route   GET /api/workload-publications/dashboard
// @access  Private (Mentor/Admin)
const getWorkloadDashboard = async (req, res) => {
  try {
    const {
      batchId = 'all',
      mentorId = 'all',
      clusterFilter = 'all',
      dateStr: rawDateStr,
      weekStartDate: rawStart,
      weekEndDate: rawEnd,
      search = ''
    } = req.query;

    const todayIST = getISTDateStr();
    const effDate = /^\d{4}-\d{2}-\d{2}$/.test(String(rawDateStr || '').trim())
      ? String(rawDateStr).trim()
      : (rawStart && rawEnd ? null : todayIST);
    const range = effDate
      ? normalizeWeekRange({ weekStartDate: effDate, weekEndDate: effDate })
      : normalizeWeekRange({
          weekStartDate: rawStart || todayIST,
          weekEndDate: rawEnd || rawStart || todayIST
        });
    if (!range.valid) {
      return res.status(400).json({ message: range.message });
    }

    const batchQuery = req.user.role === 'mentor'
      ? { $or: [{ mentorId: req.user._id }, { mentors: req.user._id }] }
      : {};

    const accessibleBatches = await Batch.find(batchQuery)
      .populate('mentorId', 'name email role')
      .populate('mentors', 'name email role')
      .sort({ createdAt: -1 })
      .lean();

    const mentorOptionsMap = new Map();
    const batchMentorMap = new Map();
    const batchMetaMap = new Map();

    for (const b of accessibleBatches) {
      const bIdStr = normalizeIdStr(b._id);
      batchMetaMap.set(bIdStr, b);
      const ids = [];
      if (b.mentorId?._id || b.mentorId) {
        const mId = normalizeIdStr(b.mentorId);
        ids.push(mId);
        if (typeof b.mentorId === 'object' && b.mentorId.name) {
          mentorOptionsMap.set(mId, { _id: mId, name: b.mentorId.name, email: b.mentorId.email || '' });
        }
      }
      if (Array.isArray(b.mentors)) {
        b.mentors.forEach(m => {
          const mId = normalizeIdStr(m);
          if (mId && !ids.includes(mId)) ids.push(mId);
          if (typeof m === 'object' && m.name) {
            mentorOptionsMap.set(mId, { _id: mId, name: m.name, email: m.email || '' });
          }
        });
      }
      batchMentorMap.set(bIdStr, ids);
    }

    // Determine scoped batches matching batchId & mentorId filters
    let scopedBatches = accessibleBatches;
    if (mentorId && mentorId !== 'all') {
      scopedBatches = scopedBatches.filter(b => (batchMentorMap.get(normalizeIdStr(b._id)) || []).includes(String(mentorId)));
    }
    if (batchId && batchId !== 'all') {
      scopedBatches = scopedBatches.filter(b => normalizeIdStr(b._id) === String(batchId));
    }

    const scopedBatchIds = scopedBatches.map(b => b._id);

    if (scopedBatchIds.length === 0) {
      return res.status(200).json({
        success: true,
        week: {
          weekStartDate: range.weekStartDate,
          weekEndDate: range.weekEndDate,
          weekKey: range.weekKey
        },
        filters: {
          batches: accessibleBatches.map(b => ({ _id: b._id, batchName: b.batchName, mentorName: b.mentorId?.name || '' })),
          mentors: Array.from(mentorOptionsMap.values()),
          clusters: []
        },
        overview: {
          totalStudents: 0,
          clusterACount: 0,
          clusterBCount: 0,
          otherClusterCount: 0,
          unassignedCount: 0,
          percentCounts: { 100: 0, 75: 0, 50: 0, 25: 0 },
          exclusionCounts: { noSunday: 0, noFestival: 0, noDailyWfh: 0 }
        },
        weeklyStatus: {
          clusterAPublicationStatus: 'not_published',
          clusterBGenerationStatus: 'not_started',
          allocationStatus: 'not_allocated',
          pendingAllocationApprovals: 0,
          successfullyAllocatedStudents: 0,
          failedAllocations: 0,
          studentsNeedingManualReview: 0,
          pendingClusterApplications: 0
        },
        batchSummaries: [],
        activePublication: null,
        activePlan: null,
        activeDiffPreview: null,
        activeLatestRun: null,
        activeRunHistory: [],
        students: []
      });
    }

    const [
      clusters,
      enrollments,
      weekPublications,
      weekPlans,
      weekAllocations,
      weekRuns,
      pendingRequests,
      batchTasks,
      allActiveBatchAllocations
    ] = await Promise.all([
      Cluster.find({ batchId: { $in: scopedBatchIds }, isDeleted: false }).sort({ createdAt: 1 }).lean(),
      Enrollment.find({ batchId: { $in: scopedBatchIds }, status: 'approved' })
        .select('batchId studentId clusterId clusterNameSnapshot clusterPreferences clusterAssignedAt status')
        .populate('studentId', 'name rollNumber email profileImage')
        .populate('clusterId', 'name color workloadType isDeleted')
        .lean(),
      WeeklyWorkloadPublication.find({
        batchId: { $in: scopedBatchIds },
        isLatestVersion: true,
        $or: [
          { weekKey: range.weekKey },
          { weekStartDate: { $lte: range.weekEndDate }, weekEndDate: { $gte: range.weekStartDate } }
        ]
      }).sort({ weekEndDate: 1, publishedAt: -1 }).lean(),
      ClusterBWorkloadPlan.find({
        batchId: { $in: scopedBatchIds },
        $or: [
          { weekKey: range.weekKey },
          { weekStartDate: { $lte: range.weekEndDate }, weekEndDate: { $gte: range.weekStartDate } }
        ]
      })
        .select('-studentPlans.selectedTasks.description -studentPlans.selectedTasks.selectionReason -studentPlans.selectedTasks.requiredLinks')
        .sort({ weekEndDate: 1, publicationVersion: -1 })
        .lean(),
      StudentTaskAllocation.find({
        batchId: { $in: scopedBatchIds },
        status: 'active',
        $or: [
          { weekKey: range.weekKey },
          { weekStartDate: { $lte: range.weekEndDate }, weekEndDate: { $gte: range.weekStartDate } }
        ]
      }).select('-history').lean(),
      WorkloadAllocationRun.find({
        batchId: { $in: scopedBatchIds },
        $or: [
          { weekKey: range.weekKey },
          { weekStartDate: { $lte: range.weekEndDate }, weekEndDate: { $gte: range.weekStartDate } }
        ]
      }).select('-errors').sort({ createdAt: -1 }).limit(50).lean(),
      ClusterRequest.find({
        batchId: { $in: scopedBatchIds },
        status: 'pending'
      }).select('batchId studentId status').lean(),
      Task.find({
        batchId: { $in: scopedBatchIds },
        status: { $ne: 'draft' }
      })
        .select('batchId clusterId clusterNameSnapshot title category workloadCategory maxMarks dueDate scheduledAt createdAt status isOptional')
        .populate('clusterId', 'name workloadType isDeleted')
        .sort({ scheduledAt: -1, createdAt: -1 })
        .lean(),
      StudentTaskAllocation.find({
        batchId: { $in: scopedBatchIds },
        status: 'active'
      }).select('batchId taskId').lean()
    ]);

    // Filter tasks inside this week
    const weekTasksByBatch = new Map();
    const relevantTaskIdSet = new Set();
    for (const t of batchTasks) {
      const eff = resolveTaskEffectiveISTDateStr(t);
      if (!eff || eff < range.weekStartDate || eff > range.weekEndDate) continue;
      const bStr = normalizeIdStr(t.batchId);
      if (!weekTasksByBatch.has(bStr)) weekTasksByBatch.set(bStr, []);
      weekTasksByBatch.get(bStr).push(t);
      const tid = normalizeIdStr(t._id);
      if (tid) relevantTaskIdSet.add(tid);
    }
    for (const p of weekPublications) {
      for (const pt of p.tasks || []) {
        const tid = normalizeIdStr(pt.taskId);
        if (tid) relevantTaskIdSet.add(tid);
      }
    }
    for (const pl of weekPlans) {
      for (const sp of pl.studentPlans || []) {
        for (const st of sp.selectedTasks || []) {
          const tid = normalizeIdStr(st.taskId);
          if (tid) relevantTaskIdSet.add(tid);
        }
      }
    }
    for (const a of weekAllocations) {
      const tid = normalizeIdStr(a.taskId);
      if (tid) relevantTaskIdSet.add(tid);
    }

    const relevantTaskIds = Array.from(relevantTaskIdSet);
    const studentIds = Array.from(
      new Set(enrollments.map(e => normalizeIdStr(e.studentId)).filter(Boolean))
    );

    const [submissions, memberships] = await Promise.all([
      (studentIds.length > 0 && relevantTaskIds.length > 0)
        ? Submission.find({ studentId: { $in: studentIds }, taskId: { $in: relevantTaskIds } })
            .select('studentId taskId status submittedAt createdAt')
            .lean()
        : Promise.resolve([]),
      studentIds.length > 0
        ? ClusterMembership.find({ batchId: { $in: scopedBatchIds }, studentId: { $in: studentIds } }).lean()
        : Promise.resolve([])
    ]);

    const subIds = submissions.map(s => s._id);
    const grades = subIds.length > 0
      ? await Grade.find({ submissionId: { $in: subIds } }).select('submissionId marksObtained feedback').lean()
      : [];

    const gradeBySubId = new Map();
    for (const g of grades) {
      const sid = normalizeIdStr(g.submissionId);
      if (sid) gradeBySubId.set(sid, g);
    }
    const gradesByStudentMap = new Map();
    for (const s of submissions) {
      const g = gradeBySubId.get(normalizeIdStr(s._id));
      if (!g) continue;
      const stId = normalizeIdStr(s.studentId);
      if (!gradesByStudentMap.has(stId)) gradesByStudentMap.set(stId, []);
      gradesByStudentMap.get(stId).push(g);
    }

    const pubByBatch = new Map(weekPublications.map(p => [normalizeIdStr(p.batchId), p]));
    const planByPubId = new Map(weekPlans.map(pl => [normalizeIdStr(pl.publicationId), pl]));

    // Build managed taskIds per batch for Cluster B visibility consistency
    const managedTaskIdsByBatch = new Map();
    for (const pub of weekPublications) {
      if (!['allocated', 'partial_failure'].includes(pub.allocationStatus?.status)) continue;
      const bStr = normalizeIdStr(pub.batchId);
      const set = new Set((pub.tasks || []).map(x => normalizeIdStr(x.taskId)).filter(Boolean));
      managedTaskIdsByBatch.set(bStr, set);
    }

    // Aggregate per-batch weekly summary cards + compute overall metrics cleanly
    const batchSummaries = [];
    const aggregateOverview = {
      totalStudents: 0,
      clusterACount: 0,
      clusterBCount: 0,
      otherClusterCount: 0,
      unassignedCount: 0,
      percentCounts: { 100: 0, 75: 0, 50: 0, 25: 0 },
      exclusionCounts: { noSunday: 0, noFestival: 0, noDailyWfh: 0 }
    };
    const aggregateWeeklyStatus = {
      publishedBatchesCount: 0,
      generatedBatchesCount: 0,
      pendingAllocationApprovals: 0,
      successfullyAllocatedStudents: 0,
      failedAllocations: 0,
      studentsNeedingManualReview: 0,
      pendingClusterApplications: 0
    };

    const diffPreviewByBatch = new Map();
    const latestRunByBatch = new Map();
    const studentPlanLookupByStudentBatch = new Map();

    for (const b of scopedBatches) {
      const bIdStr = normalizeIdStr(b._id);
      const pub = pubByBatch.get(bIdStr) || null;
      const plan = pub ? (planByPubId.get(normalizeIdStr(pub._id)) || null) : null;
      const bEnrs = enrollments.filter(e => normalizeIdStr(e.batchId) === bIdStr);
      const bAllocs = weekAllocations.filter(a => normalizeIdStr(a.batchId) === bIdStr);
      const bRuns = weekRuns.filter(r => normalizeIdStr(r.batchId) === bIdStr);
      const bLatestRun = pub
        ? (bRuns.find(r => normalizeIdStr(r.publicationId) === normalizeIdStr(pub._id)) || bRuns[0] || null)
        : (bRuns[0] || null);
      const bReqs = pendingRequests.filter(r => normalizeIdStr(r.batchId) === bIdStr);

      let bDiff = null;
      if (plan) {
        const bStudentIds = new Set(bEnrs.map(e => normalizeIdStr(e.studentId)));
        const bSubs = submissions.filter(s => bStudentIds.has(normalizeIdStr(s.studentId)));
        bDiff = buildAllocationDiffPreview({
          plan,
          existingAllocations: bAllocs,
          submissions: bSubs,
          now: new Date()
        });
        for (const sp of plan.studentPlans || []) {
          studentPlanLookupByStudentBatch.set(`${bIdStr}:${normalizeIdStr(sp.studentId)}`, sp);
        }
      }

      diffPreviewByBatch.set(bIdStr, bDiff);
      latestRunByBatch.set(bIdStr, bLatestRun);

      const metrics = computeWorkloadDashboardMetrics({
        enrollments: bEnrs,
        weekPublication: pub,
        clusterBPlan: plan,
        diffPreview: bDiff,
        latestRun: bLatestRun,
        activeWeekAllocations: bAllocs,
        pendingClusterRequests: bReqs,
        mentorFilter: mentorId,
        clusterFilter,
        batchMentorMap
      });

      aggregateOverview.totalStudents += metrics.overview.totalStudents;
      aggregateOverview.clusterACount += metrics.overview.clusterACount;
      aggregateOverview.clusterBCount += metrics.overview.clusterBCount;
      aggregateOverview.otherClusterCount += metrics.overview.otherClusterCount;
      aggregateOverview.unassignedCount += metrics.overview.unassignedCount;
      [100, 75, 50, 25].forEach(p => {
        aggregateOverview.percentCounts[p] += metrics.overview.percentCounts[p] || 0;
      });
      aggregateOverview.exclusionCounts.noSunday += metrics.overview.exclusionCounts.noSunday;
      aggregateOverview.exclusionCounts.noFestival += metrics.overview.exclusionCounts.noFestival;
      aggregateOverview.exclusionCounts.noDailyWfh += metrics.overview.exclusionCounts.noDailyWfh;

      if (metrics.weeklyStatus.clusterAPublicationStatus === 'published') aggregateWeeklyStatus.publishedBatchesCount += 1;
      if (metrics.weeklyStatus.clusterBGenerationStatus === 'generated') aggregateWeeklyStatus.generatedBatchesCount += 1;
      aggregateWeeklyStatus.pendingAllocationApprovals += metrics.weeklyStatus.pendingAllocationApprovals;
      aggregateWeeklyStatus.successfullyAllocatedStudents += metrics.weeklyStatus.successfullyAllocatedStudents;
      aggregateWeeklyStatus.failedAllocations += metrics.weeklyStatus.failedAllocations;
      aggregateWeeklyStatus.studentsNeedingManualReview += metrics.weeklyStatus.studentsNeedingManualReview;
      aggregateWeeklyStatus.pendingClusterApplications += metrics.weeklyStatus.pendingClusterApplications;

      batchSummaries.push({
        batchId: b._id,
        batchName: b.batchName,
        mentorName: b.mentorId?.name || 'Mentor',
        publicationId: pub?._id || null,
        publicationVersion: pub?.version || null,
        totalPublishedTasks: pub?.totalTaskCount || 0,
        overview: metrics.overview,
        weeklyStatus: metrics.weeklyStatus
      });
    }

    // Active batch detail selection for quick actions & inline preview
    const focusBatchIdStr = (batchId && batchId !== 'all')
      ? String(batchId)
      : (weekPublications[0] ? normalizeIdStr(weekPublications[0].batchId) : normalizeIdStr(scopedBatches[0]._id));

    const activePublication = pubByBatch.get(focusBatchIdStr) || null;
    const activePlan = activePublication ? (planByPubId.get(normalizeIdStr(activePublication._id)) || null) : null;
    const activeDiffPreview = diffPreviewByBatch.get(focusBatchIdStr) || null;
    const activeLatestRun = latestRunByBatch.get(focusBatchIdStr) || null;
    const activeRunHistory = weekRuns.filter(r => normalizeIdStr(r.batchId) === focusBatchIdStr);

    const allocScopeSet = new Set(
      (batchId && batchId !== 'all')
        ? [String(batchId)]
        : (focusBatchIdStr ? [focusBatchIdStr] : scopedBatchIds.map(String))
    );
    const allocatedIdSet = new Set();
    for (const a of allActiveBatchAllocations) {
      if (allocScopeSet.has(normalizeIdStr(a.batchId))) {
        const tid = normalizeIdStr(a.taskId);
        if (tid) allocatedIdSet.add(tid);
      }
    }
    const allocatedSourceTaskIds = Array.from(allocatedIdSet);

    const plannerSourceTasks = batchTasks
      .filter(t => {
        if (focusBatchIdStr && normalizeIdStr(t.batchId) !== focusBatchIdStr) return false;
        const cName = t.clusterId?.name || t.clusterNameSnapshot || '';
        const isClusterB = t.clusterId?.workloadType === 'flexible' || /\bcluster[\s_-]*b\b/i.test(cName);
        return !isClusterB;
      })
      .map(t => ({
        _id: t._id,
        title: t.title,
        category: t.category || 'General',
        workloadCategory: t.workloadCategory || 'regular_classroom',
        maxMarks: t.maxMarks || 10,
        scheduledAt: t.scheduledAt || null,
        dueDate: t.dueDate || null,
        createdAt: t.createdAt || null,
        isOptional: Boolean(t.isOptional)
      }));

    // Derive aggregate status labels cleanly across scoped batches
    const primaryWeeklyStatus = (batchId && batchId !== 'all' && batchSummaries[0])
      ? batchSummaries[0].weeklyStatus
      : {
          clusterAPublicationStatus: aggregateWeeklyStatus.publishedBatchesCount > 0 ? 'published' : 'not_published',
          publicationVersion: activePublication?.version || null,
          publishedTaskCount: activePublication?.totalTaskCount || 0,
          publishedAt: activePublication?.publishedAt || null,
          clusterBGenerationStatus: activePublication?.clusterBGeneration?.status || (aggregateWeeklyStatus.generatedBatchesCount > 0 ? 'generated' : 'not_started'),
          planReviewStatus: activePlan?.reviewStatus || 'none',
          roundingRule: activePlan?.roundingRule || 'ceil',
          roundingRuleLabel: activePlan?.roundingRuleLabel || 'Round Up (Ceiling)',
          allocationStatus: aggregateWeeklyStatus.failedAllocations > 0
            ? 'partial_failure'
            : aggregateWeeklyStatus.successfullyAllocatedStudents > 0
            ? 'allocated'
            : 'not_allocated',
          ...aggregateWeeklyStatus
        };

    // Build per-student dashboard rows with actual tasks/submissions/grades metrics
    const subsByStudentMap = new Map();
    submissions.forEach(s => {
      const sid = normalizeIdStr(s.studentId);
      if (!sid) return;
      if (!subsByStudentMap.has(sid)) subsByStudentMap.set(sid, []);
      subsByStudentMap.get(sid).push(s);
    });
    const memByStudentMap = new Map();
    memberships.forEach(m => {
      const sid = normalizeIdStr(m.studentId);
      if (!sid) return;
      if (!memByStudentMap.has(sid)) memByStudentMap.set(sid, []);
      memByStudentMap.get(sid).push(m);
    });
    const allocByStudentBatchMap = new Map();
    weekAllocations.forEach(a => {
      const key = `${normalizeIdStr(a.batchId)}:${normalizeIdStr(a.studentId)}`;
      if (!allocByStudentBatchMap.has(key)) allocByStudentBatchMap.set(key, []);
      allocByStudentBatchMap.get(key).push(a);
    });
    const runResultByBatchStudentMap = new Map();
    latestRunByBatch.forEach((r, bKey) => {
      if (!r || !Array.isArray(r.studentResults)) return;
      r.studentResults.forEach(sr => {
        runResultByBatchStudentMap.set(`${bKey}:${normalizeIdStr(sr.studentId)}`, sr);
      });
    });

    const searchQ = String(search || '').trim().toLowerCase();
    const studentRows = [];

    for (const enr of enrollments) {
      if (!enr || !enr.studentId || enr.status !== 'approved') continue;
      const bStr = normalizeIdStr(enr.batchId);
      const sStr = normalizeIdStr(enr.studentId);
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

      if (searchQ) {
        const hay = `${enr.studentId.name || ''} ${enr.studentId.rollNumber || ''} ${enr.studentId.email || ''}`.toLowerCase();
        if (!hay.includes(searchQ)) continue;
      }

      const bDoc = batchMetaMap.get(bStr);
      const summary = buildStudentWorkloadDetailSummary({
        enrollment: enr,
        batchDoc: bDoc,
        clusterDoc: activeClusterDoc,
        clusterTier: tier,
        weekStartDate: range.weekStartDate,
        weekEndDate: range.weekEndDate,
        weekKey: range.weekKey,
        weekPublication: pubByBatch.get(bStr) || null,
        studentPlan: studentPlanLookupByStudentBatch.get(`${bStr}:${sStr}`) || null,
        studentWeekAllocations: allocByStudentBatchMap.get(`${bStr}:${sStr}`) || [],
        weekTasks: weekTasksByBatch.get(bStr) || [],
        memberships: memByStudentMap.get(sStr) || [],
        submissions: subsByStudentMap.get(sStr) || [],
        grades: gradesByStudentMap.get(sStr) || [],
        managedTaskIdsByBatch,
        latestRunResult: runResultByBatchStudentMap.get(`${bStr}:${sStr}`) || null
      });

      const fmtWindowTime = (dt) => {
        if (!dt) return '';
        const ms = dt instanceof Date ? dt.getTime() : new Date(dt).getTime();
        if (!Number.isFinite(ms)) return '';
        const ist = new Date(ms + 19800000);
        const h24 = ist.getUTCHours();
        const mins = ist.getUTCMinutes();
        const suffix = h24 >= 12 ? 'pm' : 'am';
        const h12 = h24 % 12 || 12;
        return `${String(h12).padStart(2, '0')}:${String(mins).padStart(2, '0')} ${suffix}`;
      };
      const taskTimes = (summary.allocatedTasks || [])
        .map(t => ({
          sMs: t.scheduledAt ? new Date(t.scheduledAt).getTime() : NaN,
          eMs: t.dueDate ? new Date(t.dueDate).getTime() : NaN
        }))
        .filter(x => Number.isFinite(x.sMs) || Number.isFinite(x.eMs));
      const minStartMs = taskTimes.filter(x => Number.isFinite(x.sMs)).reduce((m, x) => (m === null || x.sMs < m ? x.sMs : m), null);
      const maxEndMs = taskTimes.filter(x => Number.isFinite(x.eMs)).reduce((m, x) => (m === null || x.eMs > m ? x.eMs : m), null);
      const scheduleWindowLabel = (minStartMs && maxEndMs)
        ? `${fmtWindowTime(minStartMs)} → ${fmtWindowTime(maxEndMs)}`
        : (maxEndMs ? `Due ${fmtWindowTime(maxEndMs)}` : '');

      studentRows.push({
        student: summary.student,
        batch: summary.batch,
        mentorName: bDoc?.mentorId?.name || 'Mentor',
        approvedCluster: summary.approvedCluster,
        approvedWorkloadPercent: summary.approvedWorkloadPercent,
        exclusionPreferences: summary.exclusionPreferences,
        allocationState: summary.allocationState,
        allocationError: summary.allocationError,
        weeklyPerformance: summary.weeklyPerformance,
        scheduleWindowLabel
      });
    }

    studentRows.sort((a, b) => a.student.name.localeCompare(b.student.name));

    res.status(200).json({
      success: true,
      week: {
        weekStartDate: range.weekStartDate,
        weekEndDate: range.weekEndDate,
        weekKey: range.weekKey
      },
      filters: {
        batches: accessibleBatches.map(b => ({ _id: b._id, batchName: b.batchName, mentorName: b.mentorId?.name || '' })),
        mentors: Array.from(mentorOptionsMap.values()),
        clusters
      },
      overview: aggregateOverview,
      weeklyStatus: primaryWeeklyStatus,
      batchSummaries,
      activePublication,
      activePlan,
      activeDiffPreview,
      activeLatestRun,
      activeRunHistory,
      allocatedSourceTaskIds,
      plannerSourceTasks,
      students: studentRows
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Get detailed student workload breakdown for a batch & week (Allocated, Completed, Pending & Performance)
// @route   GET /api/workload-publications/student/:studentId
// @access  Private (Mentor/Admin)
const getStudentWorkloadDetails = async (req, res) => {
  try {
    const { studentId } = req.params;
    const { batchId, dateStr: rawDateStr, weekStartDate: rawStart, weekEndDate: rawEnd } = req.query;

    if (!mongoose.Types.ObjectId.isValid(studentId)) {
      return res.status(400).json({ message: 'Valid studentId is required.' });
    }
    const batch = await validateBatchAccess(req, batchId);

    const todayIST = getISTDateStr();
    const effDate = /^\d{4}-\d{2}-\d{2}$/.test(String(rawDateStr || '').trim())
      ? String(rawDateStr).trim()
      : (rawStart && rawEnd ? null : todayIST);
    const range = effDate
      ? normalizeWeekRange({ weekStartDate: effDate, weekEndDate: effDate })
      : normalizeWeekRange({
          weekStartDate: rawStart || todayIST,
          weekEndDate: rawEnd || rawStart || todayIST
        });
    if (!range.valid) {
      return res.status(400).json({ message: range.message });
    }

    const enrollment = await Enrollment.findOne({
      batchId: batch._id,
      studentId,
      status: 'approved'
    })
      .populate('studentId', 'name rollNumber email profileImage')
      .populate('clusterId', 'name color workloadType isDeleted')
      .lean();

    if (!enrollment || !enrollment.studentId) {
      return res.status(404).json({ message: 'Approved student enrollment not found in this batch.' });
    }

    const activeClusterDoc = enrollment.clusterId && typeof enrollment.clusterId === 'object' && !enrollment.clusterId.isDeleted
      ? enrollment.clusterId
      : null;
    const tier = activeClusterDoc
      ? resolveClusterTier(activeClusterDoc)
      : (enrollment.clusterNameSnapshot ? resolveClusterTier(enrollment.clusterNameSnapshot) : 'unassigned');

    const [weekPublication, weekAllocations, batchTasks, memberships, recentRuns] = await Promise.all([
      WeeklyWorkloadPublication.findOne({
        batchId: batch._id,
        isLatestVersion: true,
        $or: [
          { weekKey: range.weekKey },
          { weekStartDate: { $lte: range.weekEndDate }, weekEndDate: { $gte: range.weekStartDate } }
        ]
      }).sort({ weekEndDate: 1, version: -1 }).lean(),
      StudentTaskAllocation.find({
        batchId: batch._id,
        studentId,
        status: 'active',
        $or: [
          { weekKey: range.weekKey },
          { weekStartDate: { $lte: range.weekEndDate }, weekEndDate: { $gte: range.weekStartDate } }
        ]
      }).populate('taskId', 'title description category workloadCategory maxMarks dueDate scheduledAt isOptional').lean(),
      Task.find({ batchId: batch._id, status: { $ne: 'draft' } })
        .select('batchId clusterId title category workloadCategory maxMarks dueDate scheduledAt createdAt status isOptional')
        .populate('clusterId', 'name workloadType isDeleted')
        .lean(),
      ClusterMembership.find({ batchId: batch._id, studentId }).lean(),
      WorkloadAllocationRun.find({
        batchId: batch._id,
        $or: [
          { weekKey: range.weekKey },
          { weekStartDate: { $lte: range.weekEndDate }, weekEndDate: { $gte: range.weekStartDate } }
        ]
      })
        .sort({ createdAt: -1 })
        .limit(10)
        .lean()
    ]);

    const weekPlan = weekPublication
      ? await ClusterBWorkloadPlan.findOne({ publicationId: weekPublication._id }).lean()
      : null;

    const studentPlan = weekPlan?.studentPlans?.find(sp => normalizeIdStr(sp.studentId) === String(studentId)) || null;
    const weekTasks = batchTasks.filter(t => {
      const eff = resolveTaskEffectiveISTDateStr(t);
      return eff && eff >= range.weekStartDate && eff <= range.weekEndDate;
    });

    const relevantTaskIdSet = new Set();
    weekTasks.forEach(t => { const id = normalizeIdStr(t._id); if (id) relevantTaskIdSet.add(id); });
    weekAllocations.forEach(a => { const id = normalizeIdStr(a.taskId); if (id) relevantTaskIdSet.add(id); });
    (weekPublication?.tasks || []).forEach(pt => { const id = normalizeIdStr(pt.taskId); if (id) relevantTaskIdSet.add(id); });
    (studentPlan?.selectedTasks || []).forEach(st => { const id = normalizeIdStr(st.taskId); if (id) relevantTaskIdSet.add(id); });
    const relevantTaskIds = Array.from(relevantTaskIdSet);

    const submissions = relevantTaskIds.length > 0
      ? await Submission.find({ studentId, taskId: { $in: relevantTaskIds } }).select('taskId status submittedAt createdAt').lean()
      : [];
    const subIds = submissions.map(s => s._id);
    const grades = subIds.length > 0
      ? await Grade.find({ submissionId: { $in: subIds } }).select('submissionId marksObtained feedback').lean()
      : [];

    const managedTaskIdsByBatch = new Map();
    if (weekPublication && ['allocated', 'partial_failure'].includes(weekPublication.allocationStatus?.status)) {
      managedTaskIdsByBatch.set(
        normalizeIdStr(batch._id),
        new Set((weekPublication.tasks || []).map(x => normalizeIdStr(x.taskId)).filter(Boolean))
      );
    }

    const latestRunResult = recentRuns[0]?.studentResults?.find(sr => normalizeIdStr(sr.studentId) === String(studentId)) || null;

    const studentDetails = buildStudentWorkloadDetailSummary({
      enrollment,
      batchDoc: batch,
      clusterDoc: activeClusterDoc,
      clusterTier: tier,
      weekStartDate: range.weekStartDate,
      weekEndDate: range.weekEndDate,
      weekKey: range.weekKey,
      weekPublication,
      studentPlan,
      studentWeekAllocations: weekAllocations,
      weekTasks,
      memberships,
      submissions,
      grades,
      managedTaskIdsByBatch,
      latestRunResult
    });

    res.status(200).json({
      success: true,
      studentDetails,
      recentRuns: recentRuns.filter(r =>
        (r.studentResults || []).some(sr => normalizeIdStr(sr.studentId) === String(studentId))
      )
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Student Panel endpoint returning personalized Cluster B "My Weekly Workload" & "My Workload Preferences"
//          Returns { isClusterB: false } for Cluster A students to leave Cluster A Student Panel untouched.
// @route   GET /api/workload-publications/my-weekly-workload
// @access  Private (Student)
const getMyWeeklyWorkload = async (req, res) => {
  try {
    const { batchId, weekStartDate: rawStart, weekEndDate: rawEnd } = req.query;
    const defaults = getCurrentISTWeekBounds();
    const range = normalizeWeekRange({
      weekStartDate: rawStart || defaults.weekStartDate,
      weekEndDate: rawEnd || defaults.weekEndDate
    });
    if (!range.valid) {
      return res.status(400).json({ message: range.message });
    }

    const enrollments = await Enrollment.find({
      studentId: req.user._id,
      status: 'approved',
      ...(batchId && batchId !== 'all' ? { batchId } : {})
    })
      .populate('batchId', 'batchName status')
      .populate('clusterId', 'name color workloadType isDeleted')
      .lean();

    if (enrollments.length === 0) {
      return res.status(200).json({
        success: true,
        isClusterB: false,
        week: {
          weekStartDate: range.weekStartDate,
          weekEndDate: range.weekEndDate,
          weekKey: range.weekKey
        }
      });
    }

    // Prefer an enrollment in flexible Cluster B when active
    const targetEnrollment = enrollments.find(enr => {
      const cDoc = enr.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted ? enr.clusterId : null;
      return resolveClusterTier(cDoc || enr.clusterNameSnapshot) === 'B';
    }) || enrollments[0];

    const activeClusterDoc = targetEnrollment.clusterId && typeof targetEnrollment.clusterId === 'object' && !targetEnrollment.clusterId.isDeleted
      ? targetEnrollment.clusterId
      : null;

    if (resolveClusterTier(activeClusterDoc || targetEnrollment.clusterNameSnapshot) !== 'B') {
      return res.status(200).json({
        success: true,
        isClusterB: false,
        clusterTier: resolveClusterTier(activeClusterDoc || targetEnrollment.clusterNameSnapshot),
        week: {
          weekStartDate: range.weekStartDate,
          weekEndDate: range.weekEndDate,
          weekKey: range.weekKey
        }
      });
    }

    const targetBatchId = targetEnrollment.batchId?._id || targetEnrollment.batchId;

    const [weekAllocations, clusterRequests] = await Promise.all([
      StudentTaskAllocation.find({
        studentId: req.user._id,
        batchId: targetBatchId,
        status: 'active',
        $or: [
          { weekKey: range.weekKey },
          { weekStartDate: { $lte: range.weekEndDate }, weekEndDate: { $gte: range.weekStartDate } }
        ]
      })
        .populate('taskId', 'title category workloadCategory maxMarks dueDate scheduledAt isOptional')
        .lean(),
      ClusterRequest.find({
        studentId: req.user._id,
        batchId: targetBatchId
      })
        .populate('targetClusterId', 'name color workloadType')
        .sort({ createdAt: -1 })
        .limit(15)
        .lean()
    ]);

    const allocTaskIds = Array.from(
      new Set(weekAllocations.map(a => normalizeIdStr(a.taskId)).filter(Boolean))
    );
    const submissions = allocTaskIds.length > 0
      ? await Submission.find({ studentId: req.user._id, taskId: { $in: allocTaskIds } }).select('taskId status submittedAt createdAt').lean()
      : [];

    const subIds = submissions.map(s => s._id);
    const grades = subIds.length > 0
      ? await Grade.find({ submissionId: { $in: subIds } }).select('submissionId marksObtained feedback').lean()
      : [];

    const summary = buildClusterBStudentWeeklySummary({
      enrollment: targetEnrollment,
      batchDoc: typeof targetEnrollment.batchId === 'object' ? targetEnrollment.batchId : { _id: targetBatchId },
      clusterDoc: activeClusterDoc,
      weekStartDate: range.weekStartDate,
      weekEndDate: range.weekEndDate,
      weekKey: range.weekKey,
      weekAllocations,
      submissions,
      grades,
      clusterRequests,
      now: new Date()
    });

    res.status(200).json({
      success: true,
      ...summary
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

/**
 * Automatically snapshots published Cluster A / Common Batch tasks into WeeklyWorkloadPublication,
 * splits workload via SaRu AI according to each Cluster B student's approved % and exclusions,
 * and allocates the resulting tasks cleanly in StudentTaskAllocation without manual publication steps.
 */
const autoSyncClusterBWorkloadForPublishedTasks = async ({
  batchId,
  tasks = [],
  actor = null,
  roundingRule = 'round',
  strictPercentReduction = true,
  restrictToTaskIds = true
} = {}) => {
  if (!batchId || !mongoose.Types.ObjectId.isValid(batchId)) {
    return { skipped: true, reason: 'invalid_batch' };
  }
  const publishedList = (Array.isArray(tasks) ? tasks : []).filter(t => t && t.status !== 'draft');
  if (publishedList.length === 0) {
    return { skipped: true, reason: 'no_published_tasks' };
  }

    const [batch, clusters] = await Promise.all([
    Batch.findById(batchId).populate('mentorId', 'name email role').select('batchName mentorId mentors festivalDates').lean(),
    Cluster.find({ batchId, isDeleted: false }).select('_id name workloadType').lean()
  ]);
  if (!batch) {
    return { skipped: true, reason: 'batch_not_found' };
  }
  const festivalDateSet = buildFestivalDateSet(batch.festivalDates);

  const clusterByIdMap = new Map(clusters.map(c => [c._id.toString(), c]));
  const eligibleTasks = publishedList.filter(t => {
    const cIdStr = normalizeIdStr(t.clusterId);
    if (!cIdStr) return true; // Common (Entire Batch)
    const cDoc = clusterByIdMap.get(cIdStr);
    const tier = resolveClusterTier(cDoc || t.clusterNameSnapshot || '');
    return tier !== 'B'; // Only Cluster A or Common trigger Cluster B auto-split
  });

  if (eligibleTasks.length === 0) {
    return { skipped: true, reason: 'cluster_b_direct_only' };
  }

  // Bucket strictly per daily IST date so each day's Cluster B % & time window is independent of other days
  const dayBucketsMap = new Map();
  for (const t of eligibleTasks) {
    const effDate = resolveTaskEffectiveISTDateStr(t);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(effDate || '')) continue;
    dayBucketsMap.set(effDate, {
      weekStartDate: effDate,
      weekEndDate: effDate,
      weekKey: `${effDate}_to_${effDate}`
    });
  }
  const weekBuckets = Array.from(dayBucketsMap.values()).sort((a, b) => a.weekStartDate.localeCompare(b.weekStartDate));
  if (weekBuckets.length === 0) {
    return { skipped: true, reason: 'no_valid_dates' };
  }

  const passedTaskIdSet = new Set(
    eligibleTasks.map(t => normalizeIdStr(t._id)).filter(Boolean)
  );
  const taskFilterQuery = {
    batchId: batch._id,
    status: { $ne: 'draft' }
  };
  if (restrictToTaskIds && passedTaskIdSet.size > 0) {
    taskFilterQuery._id = { $in: Array.from(passedTaskIdSet) };
  }

  const allPublishedBatchTasks = await Task.find(taskFilterQuery)
    .populate('clusterId', 'name workloadType isDeleted')
    .sort({ scheduledAt: 1, dueDate: 1, createdAt: 1 })
    .lean();

  const actorObj = actor && actor._id ? actor : { _id: batch.mentorId?._id || batch.mentorId, name: batch.mentorId?.name || 'Mentor', role: 'mentor' };
  let totalClusterBStudents = 0;
  let totalTasksAllocated = 0;
  let partialFailure = false;
  const weeksSynced = [];

  for (const bucket of weekBuckets) {
    const sourceTasks = filterClusterASourceTasksForWeek({
      tasks: allPublishedBatchTasks,
      weekStartDate: bucket.weekStartDate,
      weekEndDate: bucket.weekEndDate,
      clusterByIdMap,
      holidayDateSet: festivalDateSet
    });
    if (sourceTasks.length === 0) continue;

    const taskEntries = sourceTasks.map(t => ({
      taskId: t._id,
      workloadCategory: t.workloadCategory || t.suggestedWorkloadCategory
    }));

    const snap = await createVersionedPublicationSnapshot({
      batch,
      actor: actorObj,
      weekStartDate: bucket.weekStartDate,
      weekEndDate: bucket.weekEndDate,
      weekKey: bucket.weekKey,
      weekLabel: `Week ${bucket.weekStartDate} – ${bucket.weekEndDate}`,
      taskEntries,
      dbTasks: allPublishedBatchTasks,
      changeSummary: `Auto-synced on Cluster A task allocation (${eligibleTasks.length} new task(s))`,
      clusterByIdMap
    });
    const createdPub = snap.valid ? snap.publication : null;

    if (!createdPub) continue;

    const calcRes = await runClusterBCalculationForPublication(createdPub, {
      roundingRule,
      strictPercentReduction,
      generatedBy: actorObj._id,
      preserveExistingActive: true
    });

    const allocRes = await executeClusterBAllocationRun({
      pub: calcRes.publication,
      actor: actorObj,
      approvalNote: 'Auto-split & allocated by SaRu AI upon Cluster A task allocation',
      runType: 'initial_allocation',
      confirmDiff: true,
      applyFutureRemovals: false,
      preloadedPlan: calcRes.plan
    });

    totalClusterBStudents = Math.max(totalClusterBStudents, calcRes.plan?.summaryStats?.totalClusterBStudents || 0);
    totalTasksAllocated += Number(allocRes.run?.totalTasksAllocated || 0);
    if (allocRes.run?.overallStatus === 'partial_failure') partialFailure = true;

    weeksSynced.push({
      weekKey: bucket.weekKey,
      publicationId: createdPub._id,
      version: createdPub.version,
      newlyAllocatedTasks: allocRes.run?.totalTasksAllocated || 0
    });

    try {
      socketHandlers.emitToBatch(batch._id.toString(), 'weekly_workload_published', {
        batchId: batch._id.toString(),
        publicationId: createdPub._id.toString(),
        weekKey: bucket.weekKey,
        version: createdPub.version,
        autoAllocated: true
      });
    } catch {}
  }

  return {
    skipped: false,
    triggered: weeksSynced.length > 0,
    weeksSynced,
    totalClusterBStudents,
    totalTasksAllocated,
    partialFailure
  };
};

const validateDailySplitRequest = async ({ req, batchId, dateStr: rawDateStr, taskIds = [], scheduleMode = 'custom_window', startTime = '', endTime = '', loadExistingActive = false }) => {
  const batch = await validateBatchAccess(req, batchId);
  const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(String(rawDateStr || '').trim())
    ? String(rawDateStr).trim()
    : getISTDateStr();

  const cleanTaskIds = Array.from(
    new Set((Array.isArray(taskIds) ? taskIds : []).map(id => normalizeIdStr(id)).filter(id => mongoose.Types.ObjectId.isValid(id)))
  );
  if (cleanTaskIds.length === 0) {
    const err = new Error('Select at least one Cluster A / Common batch task to split with SaRu AI.');
    err.statusCode = 400;
    throw err;
  }

  const mode = scheduleMode === 'workload_hours' ? 'workload_hours' : 'custom_window';
  const parseHHmm = (val, fallback) => {
    const m = String(val || '').trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return fallback;
    const h = Math.min(23, Math.max(0, Number(m[1])));
    const min = Math.min(59, Math.max(0, Number(m[2])));
    return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
  };
  const toMins = (hhmm) => {
    const [h, m] = String(hhmm).split(':').map(Number);
    return h * 60 + m;
  };

  const resolvedStart = parseHHmm(startTime, batch.checkInTime || '09:00');
  const resolvedEnd = mode === 'custom_window' ? parseHHmm(endTime, '17:00') : '';

  if (mode === 'custom_window' && toMins(resolvedEnd) <= toMins(resolvedStart)) {
    const err = new Error('End Time must be strictly later than Start Time.');
    err.statusCode = 400;
    throw err;
  }

  const weekKey = `${dateStr}_to_${dateStr}`;
  const inputs = await loadWorkingHoursAndClusterBInputs({
    batchId: batch._id,
    taskIds: cleanTaskIds,
    startDateStr: dateStr,
    endDateStr: dateStr,
    weekKey,
    preserveExistingActive: Boolean(loadExistingActive)
  });

  const validSourceTasks = inputs.dbTasks.filter(t => {
    if (!t || normalizeIdStr(t.batchId) !== normalizeIdStr(batch._id) || t.status === 'draft') return false;
    const cIdStr = normalizeIdStr(t.clusterId);
    if (!cIdStr) return true;
    const cDoc = inputs.clusterByIdMap.get(cIdStr);
    return resolveClusterTier(cDoc || t.clusterNameSnapshot || '') !== 'B';
  });

  if (validSourceTasks.length === 0) {
    const err = new Error('None of the selected tasks are published Cluster A / Common batch tasks for this batch.');
    err.statusCode = 400;
    throw err;
  }

  const taskEntries = validSourceTasks.map(t => ({
    taskId: t._id,
    workloadCategory: inferTaskWorkloadCategory(t, buildFestivalDateSet(batch.festivalDates))
  }));

  return {
    batch,
    dateStr,
    weekKey,
    scheduleOverride: {
      mode,
      dateStr,
      startTime: resolvedStart,
      endTime: resolvedEnd
    },
    validSourceTasks,
    taskEntries,
    inputs
  };
};

// @desc    Generate non-persisted SaRu AI daily workload % split preview for selected Cluster A tasks
// @route   POST /api/workload-publications/daily-split-preview
// @access  Private (Mentor/Admin)
const previewDailyClusterBSplit = async (req, res) => {
  try {
    const {
      batchId,
      dateStr: rawDateStr,
      taskIds,
      scheduleMode,
      startTime,
      endTime,
      roundingRule = 'round'
    } = req.body;

    const ctx = await validateDailySplitRequest({
      req,
      batchId,
      dateStr: rawDateStr,
      taskIds,
      scheduleMode,
      startTime,
      endTime
    });

    const built = buildPublicationSnapshotPayload({
      batch: ctx.batch,
      actor: req.user,
      weekStartDate: ctx.dateStr,
      weekEndDate: ctx.dateStr,
      weekKey: ctx.weekKey,
      weekLabel: `Daily ${ctx.dateStr}`,
      taskEntries: ctx.taskEntries,
      dbTasks: ctx.validSourceTasks,
      previousLatestPublication: null,
      changeSummary: `Daily preview (${ctx.scheduleOverride.mode})`,
      clusterByIdMap: ctx.inputs.clusterByIdMap
    });

    if (!built.valid) {
      return res.status(400).json({ message: built.message || 'Could not build split preview.' });
    }

    const virtualPub = {
      _id: new mongoose.Types.ObjectId(),
      version: 1,
      ...built.payload
    };

    const previewPlan = generateClusterBWorkloadPreview({
      publication: virtualPub,
      dbTasks: ctx.validSourceTasks,
      clusterBEnrollments: ctx.inputs.clusterBEnrollments,
      membershipsByStudentMap: ctx.inputs.membershipsByStudentMap,
      roundingRule: normalizeRoundingRule(roundingRule),
      strictPercentReduction: true,
      generatedBy: req.user._id,
      workingHoursContext: ctx.inputs.workingHoursContext,
      scheduleOverride: ctx.scheduleOverride
    });

    const tierSummaries = summarizePlanByPercentTier(previewPlan);
    const dwForDay = ctx.inputs.workingHoursContext.dailyWorkloadsByDate?.get(ctx.dateStr) || null;

    res.status(200).json({
      success: true,
      scheduleConfig: {
        ...ctx.scheduleOverride,
        onsiteMinHours: Number(dwForDay?.onsiteMinHours) > 0
          ? Number(dwForDay.onsiteMinHours)
          : ctx.inputs.workingHoursContext.onsiteMinHours,
        wfhMinHours: Number(dwForDay?.wfhMinHours) > 0
          ? Number(dwForDay.wfhMinHours)
          : ctx.inputs.workingHoursContext.wfhMinHours
      },
      sourceTasks: ctx.validSourceTasks.map(t => ({
        _id: t._id,
        title: t.title,
        category: t.category,
        workloadCategory: inferTaskWorkloadCategory(t),
        maxMarks: t.maxMarks,
        scheduledAt: t.scheduledAt,
        dueDate: t.dueDate
      })),
      tierSummaries,
      plan: previewPlan
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Persist SaRu AI daily workload % split & assign schedules to all Cluster B students
// @route   POST /api/workload-publications/daily-split-assign
// @access  Private (Mentor/Admin)
const assignDailyClusterBSplit = async (req, res) => {
  try {
    const {
      batchId,
      dateStr: rawDateStr,
      taskIds,
      scheduleMode,
      startTime,
      endTime,
      roundingRule = 'round',
      approvalNote = '',
      replaceExisting = false,
      operationId = ''
    } = req.body;

    const emitSplitProgress = (payload) => {
      try {
        const msg = {
          operationId: String(operationId || ''),
          batchId: String(batchId || ''),
          dateStr: String(rawDateStr || ''),
          ...payload
        };
        if (req.user?._id) {
          socketHandlers.emitToUser?.(req.user._id.toString(), 'workload-split-assign-progress', msg);
        }
        if (batchId && batchId !== 'all') {
          socketHandlers.emitToBatch?.(String(batchId), 'workload-split-assign-progress', msg);
        }
      } catch {}
    };

    emitSplitProgress({
      phase: 'validating',
      percent: 12,
      message: 'Validating Cluster A source tasks and Cluster B student rosters...'
    });

    const shouldReplace = Boolean(replaceExisting);
    const ctx = await validateDailySplitRequest({
      req,
      batchId,
      dateStr: rawDateStr,
      taskIds,
      scheduleMode,
      startTime,
      endTime,
      loadExistingActive: !shouldReplace
    });

    emitSplitProgress({
      phase: 'publishing',
      percent: 28,
      message: `Publishing daily Cluster B workload snapshot (${ctx.validSourceTasks.length} tasks)...`,
      currentTaskTitle: ctx.validSourceTasks[0]?.title || ''
    });

    const snap = await createVersionedPublicationSnapshot({
      batch: ctx.batch,
      actor: req.user,
      weekStartDate: ctx.dateStr,
      weekEndDate: ctx.dateStr,
      weekKey: ctx.weekKey,
      weekLabel: `Daily ${ctx.dateStr}`,
      taskEntries: ctx.taskEntries,
      dbTasks: ctx.validSourceTasks,
      changeSummary: `Mentor SaRu AI Split (${ctx.scheduleOverride.mode} @ ${ctx.scheduleOverride.startTime}${ctx.scheduleOverride.endTime ? '–' + ctx.scheduleOverride.endTime : ''})`,
      clusterByIdMap: ctx.inputs.clusterByIdMap
    });
    if (!snap.valid) {
      return res.status(snap.statusCode || 400).json({ message: snap.message || 'Could not publish split workload.' });
    }
    const createdPub = snap.publication;

    emitSplitProgress({
      phase: 'calculating',
      percent: 48,
      message: 'Calculating % load schedules across 100%, 75%, 50%, and 25% tiers...'
    });

    const calcRes = await runClusterBCalculationForPublication(createdPub, {
      roundingRule: normalizeRoundingRule(roundingRule),
      strictPercentReduction: true,
      generatedBy: req.user._id,
      preserveExistingActive: !shouldReplace,
      scheduleOverride: ctx.scheduleOverride,
      preloadedInputs: ctx.inputs
    });

    emitSplitProgress({
      phase: 'allocating',
      percent: 60,
      message: 'Allocating tasks to Cluster B students...'
    });

    const allocRes = await executeClusterBAllocationRun({
      pub: calcRes.publication,
      actor: req.user,
      approvalNote: approvalNote || `SaRu AI ${ctx.scheduleOverride.mode} split assigned (${ctx.dateStr})`,
      runType: 'initial_allocation',
      confirmDiff: true,
      // Keep previously assigned Cluster B tasks intact when adding new loads unless replaceExisting=true is explicitly requested
      applyFutureRemovals: shouldReplace,
      allowReplaceUnsubmitted: shouldReplace,
      preloadedPlan: calcRes.plan,
      onProgress: ({ completedStudents, totalStudents, tierPercent, studentName, currentTaskTitle }) => {
        const ratio = totalStudents > 0 ? completedStudents / totalStudents : 1;
        const pct = Math.min(96, 60 + Math.round(ratio * 36));
        emitSplitProgress({
          phase: 'allocating',
          percent: pct,
          tierPercent,
          studentName,
          currentTaskTitle,
          completedStudents,
          totalStudents,
          message: `Allocating ${tierPercent || ''}% load (${completedStudents}/${totalStudents} students)${currentTaskTitle ? ` — ${currentTaskTitle}` : ''}`
        });
      }
    });

    const tierSummaries = summarizePlanByPercentTier(calcRes.plan);

    emitSplitProgress({
      phase: 'completed',
      percent: 100,
      message: 'All Cluster B tasks allocated & scheduled!'
    });

    try {
      socketHandlers.emitToBatch(ctx.batch._id.toString(), 'weekly_workload_published', {
        batchId: ctx.batch._id.toString(),
        publicationId: createdPub._id.toString(),
        weekKey: ctx.weekKey,
        version: createdPub.version,
        autoAllocated: true
      });
    } catch {}

    res.status(200).json({
      success: true,
      message: `SaRu AI assigned split workloads across ${calcRes.plan?.summaryStats?.totalClusterBStudents || 0} Cluster B student(s) for ${ctx.dateStr}.`,
      publication: calcRes.publication,
      plan: calcRes.plan,
      run: allocRes.run,
      tierSummaries,
      partialFailure: allocRes.run?.overallStatus === 'partial_failure'
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Delete / clear SaRu AI assigned loads for all Cluster B students (for a batch & date or entire batch)
// @route   POST /api/workload-publications/clear-cluster-b-loads
// @access  Private (Mentor/Admin)
const clearClusterBAssignedLoads = async (req, res) => {
  try {
    const {
      batchId = 'all',
      dateStr: rawDateStr = '',
      approvedWorkloadPercent = null,
      scope = 'date'
    } = req.body || {};

    let targetBatches = [];
    if (batchId && batchId !== 'all') {
      if (!mongoose.Types.ObjectId.isValid(batchId)) {
        return res.status(400).json({ message: 'Invalid batchId.' });
      }
      const batch = await Batch.findById(batchId).lean();
      if (!batch) {
        return res.status(404).json({ message: 'Batch not found.' });
      }
      if (!isBatchMentorOrAdmin(req.user, batch)) {
        return res.status(403).json({ message: 'Not authorized to manage workloads for this batch.' });
      }
      targetBatches = [batch];
    } else {
      const bQuery = req.user.role === 'mentor'
        ? { $or: [{ mentorId: req.user._id }, { mentors: req.user._id }] }
        : {};
      targetBatches = await Batch.find(bQuery).lean();
    }

    const targetBatchIds = targetBatches.map(b => b._id);
    if (targetBatchIds.length === 0) {
      return res.json({ success: true, removedAllocationsCount: 0, message: 'No batches found.' });
    }

    const effDate = /^\d{4}-\d{2}-\d{2}$/.test(String(rawDateStr || '').trim())
      ? String(rawDateStr).trim()
      : getISTDateStr();

    const allocQuery = {
      batchId: { $in: targetBatchIds },
      status: 'active'
    };

    const parsedPct = Number(approvedWorkloadPercent);
    const hasPctFilter = [100, 75, 50, 25].includes(parsedPct);
    if (hasPctFilter) {
      allocQuery.approvedWorkloadPercent = parsedPct;
    }

    if (scope !== 'all') {
      const weekKey = `${effDate}_to_${effDate}`;
      allocQuery.$or = [
        { weekKey },
        { weekStartDate: { $lte: effDate }, weekEndDate: { $gte: effDate } }
      ];
    }

    const now = new Date();
    const reasonText = hasPctFilter
      ? `Cleared Cluster B ${parsedPct}% loads by mentor`
      : 'Cleared all Cluster B SaRu AI loads by mentor';

    const updRes = await StudentTaskAllocation.updateMany(allocQuery, {
      $set: {
        status: 'removed',
        removedAt: now,
        removedBy: req.user._id,
        overrideReason: reasonText
      },
      $push: {
        history: {
          action: 'manual_removed',
          source: 'manual_mentor',
          actorId: req.user._id,
          actorName: req.user.name || 'Mentor',
          reason: reasonText,
          at: now
        }
      }
    });

    // When clearing all % tiers for a date/week (or all), mark matching active publications superseded so dashboard resets cleanly
    if (!hasPctFilter) {
      const pubQuery = {
        batchId: { $in: targetBatchIds },
        isLatestVersion: true
      };
      if (scope !== 'all') {
        const weekKey = `${effDate}_to_${effDate}`;
        pubQuery.$or = [
          { weekKey },
          { weekStartDate: { $lte: effDate }, weekEndDate: { $gte: effDate } }
        ];
      }
      await WeeklyWorkloadPublication.updateMany(pubQuery, {
        $set: {
          isLatestVersion: false,
          status: 'superseded',
          'allocationStatus.status': 'not_allocated'
        }
      });
    }

    invalidateStudentAnalyticsCache();
    targetBatchIds.forEach(bId => {
      try {
        socketHandlers.emitToBatch(bId.toString(), 'weekly_workload_published', {
          batchId: bId.toString(),
          clearedClusterB: true,
          dateStr: scope === 'all' ? 'all' : effDate
        });
      } catch {}
    });

    const removedCount = updRes.modifiedCount || 0;
    res.status(200).json({
      success: true,
      removedAllocationsCount: removedCount,
      message: removedCount > 0
        ? `Deleted ${removedCount} Cluster B task allocation(s)${hasPctFilter ? ` (${parsedPct}% tier)` : ''}.`
        : 'All Cluster B loads are already cleared.'
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

/**
 * Automatically backfills active current/upcoming Cluster B task allocations for students
 * who were newly shifted, approved, or assigned into Cluster B after publications were already allocated.
 * Only touches the targeted student IDs and never modifies other Cluster B students' schedules.
 */
const backfillClusterBAllocationsForStudents = async ({
  batchId,
  studentIds = [],
  actor = null,
  now = new Date()
}) => {
  const uniqueIds = Array.from(
    new Set((Array.isArray(studentIds) ? studentIds : []).map(id => normalizeIdStr(id)).filter(id => mongoose.Types.ObjectId.isValid(id)))
  );
  if (!batchId || uniqueIds.length === 0) {
    return { publicationsProcessed: 0, totalTasksAllocated: 0 };
  }

  const todayStr = getISTDateStr(now);
  const candidatePubs = await WeeklyWorkloadPublication.find({
    batchId,
    weekEndDate: { $gte: todayStr },
    'allocationStatus.status': { $in: ['allocated', 'partial_failure'] }
  })
    .sort({ createdAt: 1 })
    .lean();

  if (candidatePubs.length === 0) {
    return { publicationsProcessed: 0, totalTasksAllocated: 0 };
  }

  const targetIdSet = new Set(uniqueIds);
  const submissions = await Submission.find({ studentId: { $in: uniqueIds } })
    .select('studentId taskId status')
    .lean();
  const submittedKeySet = new Set(submissions.map(s => `${normalizeIdStr(s.studentId)}:${normalizeIdStr(s.taskId)}`));

  let publicationsProcessed = 0;
  let totalTasksAllocated = 0;
  const actorObj = actor && actor._id ? actor : { _id: null, name: 'System', role: 'mentor' };

  for (const pub of candidatePubs) {
    const hasActiveAllocs = pub.status === 'published'
      ? true
      : Boolean(await StudentTaskAllocation.exists({ publicationId: pub._id, status: 'active' }));
    if (!hasActiveAllocs) continue;

    const pubTaskIds = Array.from(
      new Set((pub.tasks || []).map(item => normalizeIdStr(item?.taskId)).filter(id => mongoose.Types.ObjectId.isValid(id)))
    );
    if (pubTaskIds.length === 0) continue;

    const [inputs, weekExistingAllocs, peerPubAllocs] = await Promise.all([
      loadWorkingHoursAndClusterBInputs({
        batchId: pub.batchId,
        taskIds: pubTaskIds,
        startDateStr: pub.weekStartDate,
        endDateStr: pub.weekEndDate,
        weekKey: pub.weekKey,
        preserveExistingActive: true
      }),
      StudentTaskAllocation.find({
        batchId: pub.batchId,
        weekKey: pub.weekKey,
        studentId: { $in: uniqueIds },
        status: 'active'
      }).lean(),
      StudentTaskAllocation.find({
        publicationId: pub._id,
        status: 'active'
      })
        .select('taskId approvedWorkloadPercent scheduledAt dueDate')
        .lean()
    ]);

    const scopedEnrollments = (inputs.clusterBEnrollments || []).filter(e =>
      targetIdSet.has(normalizeIdStr(e.studentId?._id || e.studentId))
    );
    if (scopedEnrollments.length === 0) continue;

    const peerTimingByKey = new Map();
    for (const pa of peerPubAllocs) {
      const key = `${normalizeIdStr(pa.taskId)}:${Number(pa.approvedWorkloadPercent) || 100}`;
      if (!peerTimingByKey.has(key)) {
        peerTimingByKey.set(key, { scheduledAt: pa.scheduledAt || null, dueDate: pa.dueDate || null });
      }
    }

    const previewPlan = generateClusterBWorkloadPreview({
      publication: pub,
      dbTasks: inputs.dbTasks,
      clusterBEnrollments: scopedEnrollments,
      membershipsByStudentMap: inputs.membershipsByStudentMap,
      existingActiveTaskIdsByStudentMap: inputs.existingActiveTaskIdsByStudentMap,
      roundingRule: normalizeRoundingRule(pub.clusterBGeneration?.roundingRule || DEFAULT_ROUNDING_RULE),
      strictPercentReduction: true,
      generatedBy: actorObj._id || pub.publishedBy,
      workingHoursContext: inputs.workingHoursContext
    });

    // Apply peer personalized timings when available and keep only tasks that are still open (or submitted)
    const filteredStudentPlans = (previewPlan.studentPlans || []).map((sp) => {
      const sIdStr = normalizeIdStr(sp.studentId);
      const filteredSelected = (sp.selectedTasks || [])
        .map((st) => {
          const peerTiming = peerTimingByKey.get(`${normalizeIdStr(st.taskId)}:${sp.approvedWorkloadPercent}`);
          return peerTiming
            ? { ...st, scheduledAt: peerTiming.scheduledAt, dueDate: peerTiming.dueDate }
            : st;
        })
        .filter((st) => {
          if (submittedKeySet.has(`${sIdStr}:${normalizeIdStr(st.taskId)}`)) return true;
          if (!st.dueDate) return true;
          return new Date(st.dueDate).getTime() >= now.getTime();
        });
      return {
        ...sp,
        selectedTasks: filteredSelected
      };
    });

    const diffPreview = buildAllocationDiffPreview({
      plan: { ...previewPlan, studentPlans: filteredStudentPlans },
      existingAllocations: weekExistingAllocs,
      submissions,
      now,
      allowReplaceUnsubmitted: false
    });

    const clusterMetaByStudent = new Map(
      scopedEnrollments.map(e => [
        normalizeIdStr(e.studentId?._id || e.studentId),
        {
          clusterId: e.clusterId?._id || e.clusterId || null,
          clusterName: e.clusterId?.name || e.clusterNameSnapshot || 'Cluster B'
        }
      ])
    );

    const syntheticRunId = new mongoose.Types.ObjectId();
    const combinedOps = [];
    const notifications = [];

    for (const sp of diffPreview.studentPreviews || []) {
      const sIdStr = normalizeIdStr(sp.studentId);
      const cMeta = clusterMetaByStudent.get(sIdStr) || { clusterId: null, clusterName: 'Cluster B' };
      const built = buildStudentAllocationBulkOps({
        publication: pub,
        plan: { ...previewPlan, _id: null },
        runId: syntheticRunId,
        studentPreview: { ...sp, clusterId: cMeta.clusterId, clusterName: cMeta.clusterName },
        actor: actorObj,
        applyFutureRemovals: false,
        actionType: 'allocated',
        now
      });
      if (built.ops.length > 0) {
        combinedOps.push(...built.ops);
      }
      if (built.newlyTargetedCount > 0) {
        totalTasksAllocated += built.newlyTargetedCount;
        notifications.push({
          studentId: sp.studentId,
          allocatedTaskIds: built.allocatedTaskIds,
          workloadPercent: sp.approvedWorkloadPercent
        });
      }
    }

    if (combinedOps.length > 0) {
      await writeStudentAllocationOps(combinedOps);
      publicationsProcessed += 1;
      for (const n of notifications) {
        await notifyStudentOfAllocatedTasks({
          studentId: n.studentId,
          allocatedTaskIds: n.allocatedTaskIds,
          publication: pub,
          workloadPercent: n.workloadPercent,
          source: 'saru_ai',
          actorName: actorObj.name || 'Mentor'
        });
      }
    }
  }

  return { publicationsProcessed, totalTasksAllocated };
};

module.exports = {
  getWeeklyWorkloadPreview,
  getWeeklyWorkloadPublications,
  getWeeklyWorkloadPublicationById,
  publishWeeklyWorkload,
  triggerClusterBGenerationProcess,
  runClusterBCalculationForPublication,
  getClusterBWorkloadPreview,
  calculateClusterBWorkloadPlan,
  markClusterBWorkloadReviewed,
  executeClusterBAllocationRun,
  getAllocationPreview,
  approveAndAllocateClusterBWorkload,
  retryFailedClusterBAllocations,
  manualOverrideStudentAllocation,
  getAllocationHistory,
  getWorkloadDashboard,
  getStudentWorkloadDetails,
  getMyWeeklyWorkload,
  autoSyncClusterBWorkloadForPublishedTasks,
  createVersionedPublicationSnapshot,
  previewDailyClusterBSplit,
  assignDailyClusterBSplit,
  clearClusterBAssignedLoads,
  backfillClusterBAllocationsForStudents
};
