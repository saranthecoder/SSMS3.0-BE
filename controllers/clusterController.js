const mongoose = require('mongoose');
const Cluster = require('../models/Cluster');
const ClusterMembership = require('../models/ClusterMembership');
const ClusterRequest = require('../models/ClusterRequest');
const Batch = require('../models/Batch');
const Enrollment = require('../models/Enrollment');
const DailyWorkload = require('../models/DailyWorkload');
const CheckInAccess = require('../models/CheckInAccess');
const Attendance = require('../models/Attendance');
const { getISTDateStr } = require('../utils/checkinEligibility');
const {
  buildClusterKey,
  isBatchMentorOrAdmin,
  normalizeIdStr,
  getISTMonthKey,
  evaluateMonthlyShiftEligibility,
  DEFAULT_CLUSTER_PREFERENCES,
  resolveClusterTier,
  isFlexibleClusterB,
  resolveEffectiveWorkloadType,
  validateAndNormalizeClusterPreferences,
  resolveStudentClusterApplicationStatus,
  resolveFutureWorkloadCycleDateStr,
  assertReviewerAuthorizedForClusterRequest,
  areClusterPreferencesEqual
} = require('../utils/clusterHelper');

const validateBatchAccess = async (req, batchId) => {
  if (!batchId || !mongoose.Types.ObjectId.isValid(batchId)) {
    const err = new Error('Valid batchId is required.');
    err.statusCode = 400;
    throw err;
  }
  const batch = await Batch.findById(batchId).lean();
  if (!batch) {
    const err = new Error('Batch not found.');
    err.statusCode = 404;
    throw err;
  }
  if (!isBatchMentorOrAdmin(req.user, batch)) {
    const err = new Error('Not authorized to manage clusters for this batch.');
    err.statusCode = 403;
    throw err;
  }
  return batch;
};

const emitClusterUpdates = (batchId, affectedStudentIds = [], extra = {}) => {
  try {
    const { emitToBatch, emitToUser } = require('../sockets/socketHandlers');
    const bIdStr = normalizeIdStr(batchId);
    const payload = { batchId: bIdStr, ...extra };
    emitToBatch(bIdStr, 'clusters_updated', payload);
    emitToBatch(bIdStr, 'checkin-access-updated', { batchId: bIdStr });
    affectedStudentIds.forEach(sId => {
      const sIdStr = normalizeIdStr(sId);
      if (sIdStr) {
        emitToUser(sIdStr, 'clusters_updated', payload);
        emitToUser(sIdStr, 'checkin-access-updated', { batchId: bIdStr });
      }
    });
  } catch (e) {
    // non-fatal socket error
  }
  try {
    const { invalidateStudentAnalyticsCache, invalidateLeaderboardCache, invalidateAdminDashboardCache } = require('./analyticsController');
    affectedStudentIds.forEach(sId => invalidateStudentAnalyticsCache(sId));
    invalidateLeaderboardCache(batchId);
    invalidateAdminDashboardCache();
  } catch (e) {}
  try {
    const { invalidateMonitorCache } = require('./publicController');
    invalidateMonitorCache();
  } catch (e) {}
};

/**
 * Atomically assign/shift/remove students relative to a target cluster while preserving historical snapshots.
 */
const syncStudentClusterAssignments = async ({
  batchId,
  targetCluster, // Cluster doc or null (when removing / resetting)
  studentIds = [],
  actorId,
  shiftReasonOverride = null,
  preferencesOverride = null,
  effectiveFromDateStrOverride = '',
  extraEventPayload = {}
}) => {
  const uniqueIds = Array.from(new Set(studentIds.map(id => normalizeIdStr(id)).filter(id => mongoose.Types.ObjectId.isValid(id))));
  if (uniqueIds.length === 0) return { updatedCount: 0, affectedStudentIds: [] };

  const now = new Date();
  const todayStr = getISTDateStr(now);
  const targetClusterId = targetCluster ? targetCluster._id : null;
  const targetClusterIdStr = targetClusterId ? targetClusterId.toString() : '';
  const targetName = targetCluster ? targetCluster.name : '';
  const targetIsFlexibleB = Boolean(targetCluster && isFlexibleClusterB(targetCluster));
  const effFromDateStr = targetIsFlexibleB ? (effectiveFromDateStrOverride || todayStr) : '';

  let resolvedPreferences = { ...DEFAULT_CLUSTER_PREFERENCES };
  if (targetClusterId && targetIsFlexibleB && preferencesOverride) {
    const check = validateAndNormalizeClusterPreferences(preferencesOverride, targetCluster, { strict: false });
    if (check.valid && check.preferences) {
      resolvedPreferences = check.preferences;
    }
  }

  const enrollments = await Enrollment.find({
    batchId,
    studentId: { $in: uniqueIds },
    status: 'approved'
  });

  if (enrollments.length === 0) {
    return { updatedCount: 0, affectedStudentIds: [] };
  }

  const enrolledStudentIds = enrollments.map(e => e.studentId);
  const existingOpenMemberships = await ClusterMembership.find({
    batchId,
    studentId: { $in: enrolledStudentIds },
    leftAt: null
  }).lean();

  const openByStudent = new Map();
  existingOpenMemberships.forEach(m => {
    openByStudent.set(m.studentId.toString(), m);
  });

  const toCloseMembershipIds = [];
  const toInsertMemberships = [];
  const enrollmentBulkOps = [];
  const affectedStudentIds = [];
  const oldClusterIds = new Set();

  for (const enr of enrollments) {
    const sIdStr = enr.studentId.toString();
    const currentClusterStr = normalizeIdStr(enr.clusterId);
    const isSameCluster = currentClusterStr === targetClusterIdStr;
    const isPrefUpdateOnSameCluster = Boolean(
      isSameCluster &&
      targetClusterId &&
      targetIsFlexibleB &&
      (shiftReasonOverride === 'preference_update' || preferencesOverride)
    );

    if (isSameCluster && !isPrefUpdateOnSameCluster) {
      // Already in the requested state
      continue;
    }

    affectedStudentIds.push(enr.studentId);
    if (currentClusterStr && !isSameCluster) oldClusterIds.add(currentClusterStr);

    const openMem = openByStudent.get(sIdStr);
    if (openMem) {
      toCloseMembershipIds.push(openMem._id);
    }

    if (targetClusterId) {
      const reason = isPrefUpdateOnSameCluster
        ? 'preference_update'
        : (shiftReasonOverride || (openMem || currentClusterStr ? 'shifted' : 'assigned'));
      toInsertMemberships.push({
        batchId,
        studentId: enr.studentId,
        enrollmentId: enr._id,
        clusterId: targetClusterId,
        clusterNameSnapshot: targetName,
        joinedAt: now,
        joinedDateStr: todayStr,
        leftAt: null,
        leftDateStr: null,
        effectiveFromDateStr: effFromDateStr || todayStr,
        shiftReason: reason,
        preferencesSnapshot: { ...resolvedPreferences },
        changedBy: actorId
      });
    }

    enrollmentBulkOps.push({
      updateOne: {
        filter: { _id: enr._id },
        update: {
          $set: {
            clusterId: targetClusterId,
            clusterNameSnapshot: targetName,
            clusterAssignedAt: targetClusterId
              ? (isSameCluster && enr.clusterAssignedAt ? enr.clusterAssignedAt : now)
              : null,
            clusterPreferences: {
              ...resolvedPreferences,
              effectiveFromDateStr: targetClusterId && targetIsFlexibleB ? effFromDateStr : '',
              approvedAt: targetClusterId && targetIsFlexibleB ? now : null,
              approvedBy: targetClusterId && targetIsFlexibleB ? actorId : null
            }
          }
        }
      }
    });
  }

  if (affectedStudentIds.length === 0) {
    return { updatedCount: 0, affectedStudentIds: [] };
  }

  const closeReason = shiftReasonOverride || (targetClusterId ? 'shifted' : 'removed');
  if (toCloseMembershipIds.length > 0) {
    await ClusterMembership.updateMany(
      { _id: { $in: toCloseMembershipIds } },
      {
        $set: {
          leftAt: now,
          leftDateStr: todayStr,
          shiftReason: closeReason,
          changedBy: actorId
        }
      }
    );
  }

  if (toInsertMemberships.length > 0) {
    await ClusterMembership.insertMany(toInsertMemberships);
  }

  if (enrollmentBulkOps.length > 0) {
    await Enrollment.bulkWrite(enrollmentBulkOps);
  }

  // Sync today's CheckInAccess & Attendance threshold rules if target cluster has a DailyWorkload today
  try {
    await DailyWorkload.ensureClusterIndexes();
    const targetKey = buildClusterKey(targetClusterId);
    const targetDw = (await DailyWorkload.findOne({ batchId, clusterKey: targetKey, dateStr: todayStr }).lean())
      || (await DailyWorkload.findOne({ batchId, clusterKey: 'batch', dateStr: todayStr }).lean());

    const checkInUpdate = {
      clusterId: targetClusterId,
      clusterNameSnapshot: targetName
    };
    if (targetDw) {
      checkInUpdate.onsiteAllocated = Boolean(targetDw.onsiteAllocated);
      checkInUpdate.onsiteMinHours = targetDw.onsiteMinHours;
      checkInUpdate.onsiteMaxHours = targetDw.onsiteMaxHours;
      checkInUpdate.wfhAllocated = Boolean(targetDw.wfhAllocated);
      checkInUpdate.wfhMinHours = targetDw.wfhMinHours;
      checkInUpdate.wfhMaxHours = targetDw.wfhMaxHours;
    }

    await CheckInAccess.updateMany(
      { studentId: { $in: affectedStudentIds }, batchId, dateStr: todayStr },
      { $set: checkInUpdate }
    );

    if (targetDw) {
      await Promise.all([
        CheckInAccess.updateMany(
          { studentId: { $in: affectedStudentIds }, batchId, dateStr: todayStr, accessType: 'on-site' },
          {
            $set: {
              workHours: targetDw.onsiteMinHours,
              minHours: targetDw.onsiteMinHours,
              maxHours: targetDw.onsiteMaxHours
            }
          }
        ),
        CheckInAccess.updateMany(
          { studentId: { $in: affectedStudentIds }, batchId, dateStr: todayStr, accessType: 'wfh' },
          {
            $set: {
              workHours: targetDw.wfhMinHours,
              minHours: targetDw.wfhMinHours,
              maxHours: targetDw.wfhMaxHours
            }
          }
        )
      ]);
    }

    // Move activatedStudentIds from old cluster DailyWorkload(s) today to prevent cross-cluster auto-WFH
    if (oldClusterIds.size > 0) {
      await DailyWorkload.updateMany(
        { batchId, clusterKey: { $in: Array.from(oldClusterIds) }, dateStr: todayStr },
        { $pullAll: { activatedStudentIds: affectedStudentIds } }
      );
    }

    // Always sync today's Attendance cluster metadata, and re-evaluate thresholds if targetDw exists
    const { evaluateAttendanceRecord } = require('./attendanceController');
    const todayAtts = await Attendance.find({
      studentId: { $in: affectedStudentIds },
      dateStr: todayStr
    });
    for (const att of todayAtts) {
      att.clusterId = targetClusterId;
      att.clusterNameSnapshot = targetName;
      if (targetDw) {
        att.onsiteAllocated = Boolean(targetDw.onsiteAllocated || (att.onsiteDurationSeconds || 0) > 0);
        att.onsiteMinHours = targetDw.onsiteMinHours;
        att.onsiteMaxHours = targetDw.onsiteMaxHours;
        att.wfhAllocated = Boolean(targetDw.wfhAllocated || (att.wfhDurationSeconds || 0) > 0);
        att.wfhMinHours = targetDw.wfhMinHours;
        att.wfhMaxHours = targetDw.wfhMaxHours;
        if (!att.isActive && !att.manualOverride) {
          evaluateAttendanceRecord(att, 0);
        }
      }
      await att.save();
    }
  } catch (syncErr) {
    console.warn('Sync CheckInAccess/Attendance on cluster shift warning:', syncErr.message);
  }

  // Sync personalized Cluster B StudentTaskAllocations cleanly on cluster transition:
  // 1) Moving OUT of Cluster B -> deactivate unsubmitted Cluster B allocations so Cluster A titles/deadlines show cleanly.
  // 2) Moving INTO Cluster B -> backfill active current/upcoming Cluster B publications so student sees live tasks immediately.
  try {
    const StudentTaskAllocation = require('../models/StudentTaskAllocation');
    const Submission = require('../models/Submission');
    const submittedTaskIds = await Submission.distinct('taskId', { studentId: { $in: affectedStudentIds } });

    if (!targetClusterId || !targetIsFlexibleB) {
      await StudentTaskAllocation.updateMany(
        {
          batchId,
          studentId: { $in: affectedStudentIds },
          status: 'active',
          ...(submittedTaskIds.length > 0 ? { taskId: { $nin: submittedTaskIds } } : {})
        },
        {
          $set: {
            status: 'removed',
            removedAt: now,
            removalReason: 'Student shifted out of Cluster B'
          }
        }
      );
    } else if (targetClusterId && targetIsFlexibleB) {
      const { backfillClusterBAllocationsForStudents } = require('./workloadPublicationController');
      await backfillClusterBAllocationsForStudents({
        batchId,
        studentIds: affectedStudentIds,
        actor: { _id: actorId, name: 'Mentor', role: 'mentor' },
        now
      });
    }
  } catch (allocSyncErr) {
    console.warn('Cluster transition task backfill warning:', allocSyncErr.message);
  }

  emitClusterUpdates(batchId, affectedStudentIds, {
    targetClusterId: targetClusterIdStr || null,
    ...extraEventPayload
  });

  return { updatedCount: affectedStudentIds.length, affectedStudentIds };
};

/**
 * Ensures students in a batch default to Cluster A (Structured) when unassigned (or during batch reset).
 * Initial assignment / reset uses shiftReason 'assigned' or 'reset' so monthly 3-change quota stays untouched.
 */
const ensureDefaultClusterAForBatch = async ({
  batchId,
  studentIds = null,
  actorId = null,
  shiftReasonOverride = 'assigned',
  onlyUnassigned = true,
  extraEventPayload = {}
}) => {
  if (!batchId || !mongoose.Types.ObjectId.isValid(batchId)) {
    return { clusterA: null, updatedCount: 0, affectedStudentIds: [] };
  }
  const activeClusters = await Cluster.find({ batchId, isDeleted: false }).sort({ createdAt: 1 }).lean();
  const clusterA = activeClusters.find(c => resolveClusterTier(c) === 'A') || null;
  if (!clusterA) {
    return { clusterA: null, updatedCount: 0, affectedStudentIds: [] };
  }

  const activeClusterIds = activeClusters.map(c => c._id);
  const enrFilter = {
    batchId,
    status: 'approved'
  };
  if (Array.isArray(studentIds) && studentIds.length > 0) {
    enrFilter.studentId = { $in: studentIds };
  }
  if (onlyUnassigned) {
    enrFilter.$or = [
      { clusterId: null },
      { clusterId: { $nin: activeClusterIds } }
    ];
  } else {
    // Move anyone not currently in Cluster A (or unassigned) cleanly to Cluster A
    enrFilter.clusterId = { $ne: clusterA._id };
  }

  const targetEnrs = await Enrollment.find(enrFilter).select('studentId').lean();
  const targetStudentIds = Array.from(
    new Set(targetEnrs.map(e => normalizeIdStr(e.studentId)).filter(Boolean))
  );
  if (targetStudentIds.length === 0) {
    return { clusterA, updatedCount: 0, affectedStudentIds: [] };
  }

  const resSync = await syncStudentClusterAssignments({
    batchId,
    targetCluster: clusterA,
    studentIds: targetStudentIds,
    actorId: actorId || clusterA.createdBy || null,
    shiftReasonOverride,
    extraEventPayload
  });

  return {
    clusterA,
    updatedCount: resSync.updatedCount,
    affectedStudentIds: resSync.affectedStudentIds
  };
};

// @desc    List active clusters for a batch with student counts and roster assignment map
// @route   GET /api/clusters?batchId=...
// @access  Private (Mentor/Admin)
const getClustersByBatch = async (req, res) => {
  try {
    const { batchId } = req.query;
    const batch = await validateBatchAccess(req, batchId);

    const [clusters, enrollments] = await Promise.all([
      Cluster.find({ batchId: batch._id, isDeleted: false }).sort({ createdAt: 1 }).lean(),
      Enrollment.find({ batchId: batch._id, status: 'approved' })
        .populate('studentId', 'name email rollNumber phone profileImage')
        .select('studentId clusterId clusterNameSnapshot clusterAssignedAt')
        .lean()
    ]);

    const countMap = new Map();
    const membersMap = new Map();
    let unassignedStudents = [];

    for (const enr of enrollments) {
      if (!enr.studentId) continue;
      const cIdStr = normalizeIdStr(enr.clusterId);
      const studentItem = {
        _id: enr.studentId._id,
        name: enr.studentId.name,
        email: enr.studentId.email,
        rollNumber: enr.studentId.rollNumber,
        phone: enr.studentId.phone,
        profileImage: enr.studentId.profileImage,
        clusterId: cIdStr || null,
        clusterName: enr.clusterNameSnapshot || '',
        clusterAssignedAt: enr.clusterAssignedAt || null
      };

      if (cIdStr) {
        countMap.set(cIdStr, (countMap.get(cIdStr) || 0) + 1);
        if (!membersMap.has(cIdStr)) membersMap.set(cIdStr, []);
        membersMap.get(cIdStr).push(studentItem);
      } else {
        unassignedStudents.push(studentItem);
      }
    }

    const enrichedClusters = clusters.map(c => {
      const idStr = c._id.toString();
      return {
        ...c,
        studentCount: countMap.get(idStr) || 0,
        students: membersMap.get(idStr) || []
      };
    });

    res.status(200).json({
      success: true,
      batchId: batch._id,
      batchName: batch.batchName,
      totalEnrolled: enrollments.filter(e => e.studentId).length,
      unassignedCount: unassignedStudents.length,
      unassignedStudents,
      clusters: enrichedClusters
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Create a cluster within a batch
// @route   POST /api/clusters
// @access  Private (Mentor/Admin)
const createCluster = async (req, res) => {
  try {
    const { batchId, name, description, color, studentIds } = req.body;
    const batch = await validateBatchAccess(req, batchId);

    const trimmedName = (name || '').trim();
    if (!trimmedName) {
      return res.status(400).json({ message: 'Cluster name is required.' });
    }

    const existing = await Cluster.findOne({
      batchId: batch._id,
      isDeleted: false,
      name: { $regex: new RegExp(`^${trimmedName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
    }).lean();

    if (existing) {
      return res.status(400).json({ message: `Cluster "${trimmedName}" already exists in this batch.` });
    }

    const chosenColor = Cluster.CLUSTER_COLORS.includes(color) ? color : 'indigo';
    if (/\bcluster\s*[-_ ]*a\b/i.test(trimmedName) && req.body.workloadType === 'flexible') {
      return res.status(400).json({ message: 'Cluster A must remain on the existing structured workload and cannot use flexible customization.' });
    }
    const resolvedWorkloadType = resolveEffectiveWorkloadType({
      name: trimmedName,
      workloadType: req.body.workloadType
    });
    const cluster = await Cluster.create({
      batchId: batch._id,
      name: trimmedName,
      description: (description || '').trim(),
      color: chosenColor,
      workloadType: resolvedWorkloadType,
      createdBy: req.user._id
    });

    let assignmentResult = { updatedCount: 0, affectedStudentIds: [] };
    if (Array.isArray(studentIds) && studentIds.length > 0) {
      assignmentResult = await syncStudentClusterAssignments({
        batchId: batch._id,
        targetCluster: cluster,
        studentIds,
        actorId: req.user._id
      });
    } else if (resolveClusterTier(cluster) === 'A') {
      assignmentResult = await ensureDefaultClusterAForBatch({
        batchId: batch._id,
        actorId: req.user._id,
        shiftReasonOverride: 'assigned',
        onlyUnassigned: true,
        extraEventPayload: { createdClusterId: cluster._id.toString() }
      });
    } else {
      emitClusterUpdates(batch._id, [], { createdClusterId: cluster._id.toString() });
    }

    res.status(201).json({
      success: true,
      cluster: {
        ...cluster.toObject(),
        studentCount: assignmentResult.updatedCount
      },
      assignedCount: assignmentResult.updatedCount
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(400).json({ message: 'A cluster with this name already exists in this batch.' });
    }
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Rename or update a cluster
// @route   PUT /api/clusters/:clusterId
// @access  Private (Mentor/Admin)
const updateCluster = async (req, res) => {
  try {
    const cluster = await Cluster.findOne({ _id: req.params.clusterId, isDeleted: false });
    if (!cluster) {
      return res.status(404).json({ message: 'Cluster not found.' });
    }

    await validateBatchAccess(req, cluster.batchId);

    const { name, description, color } = req.body;
    let nameChanged = false;

    if (name !== undefined) {
      const trimmed = String(name).trim();
      if (!trimmed) {
        return res.status(400).json({ message: 'Cluster name cannot be empty.' });
      }
      if (trimmed !== cluster.name) {
        const duplicate = await Cluster.findOne({
          _id: { $ne: cluster._id },
          batchId: cluster.batchId,
          isDeleted: false,
          name: { $regex: new RegExp(`^${trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
        }).lean();
        if (duplicate) {
          return res.status(400).json({ message: `Cluster "${trimmed}" already exists in this batch.` });
        }
        cluster.name = trimmed;
        nameChanged = true;
      }
    }

    if (description !== undefined) cluster.description = String(description).trim();
    if (color && Cluster.CLUSTER_COLORS.includes(color)) cluster.color = color;

    await cluster.save();

    if (nameChanged) {
      // Update current active enrollments & open memberships only, keeping historical snapshots untouched
      await Promise.all([
        Enrollment.updateMany(
          { batchId: cluster.batchId, clusterId: cluster._id, status: 'approved' },
          { $set: { clusterNameSnapshot: cluster.name } }
        ),
        ClusterMembership.updateMany(
          { batchId: cluster.batchId, clusterId: cluster._id, leftAt: null },
          { $set: { clusterNameSnapshot: cluster.name } }
        )
      ]);
    }

    emitClusterUpdates(cluster.batchId, [], { updatedClusterId: cluster._id.toString() });

    res.status(200).json({ success: true, cluster });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Add or shift students into a cluster
// @route   POST /api/clusters/:clusterId/students
// @access  Private (Mentor/Admin)
const addOrShiftStudentsToCluster = async (req, res) => {
  try {
    const cluster = await Cluster.findOne({ _id: req.params.clusterId, isDeleted: false }).lean();
    if (!cluster) {
      return res.status(404).json({ message: 'Target cluster not found.' });
    }

    await validateBatchAccess(req, cluster.batchId);

    const rawIds = Array.isArray(req.body.studentIds)
      ? req.body.studentIds
      : (req.body.studentId ? [req.body.studentId] : []);

    if (rawIds.length === 0) {
      return res.status(400).json({ message: 'Please provide at least one studentId.' });
    }

    let preferencesOverride = null;
    if (req.body.clusterPreferences !== undefined) {
      const prefCheck = validateAndNormalizeClusterPreferences(req.body.clusterPreferences, cluster, { strict: true });
      if (!prefCheck.valid) {
        return res.status(400).json({ message: prefCheck.message });
      }
      if (isFlexibleClusterB(cluster)) {
        preferencesOverride = prefCheck.preferences;
      }
    }

    const result = await syncStudentClusterAssignments({
      batchId: cluster.batchId,
      targetCluster: cluster,
      studentIds: rawIds,
      actorId: req.user._id,
      preferencesOverride
    });

    res.status(200).json({
      success: true,
      message: `${result.updatedCount} student(s) moved to ${cluster.name}. Previous records preserved.`,
      updatedCount: result.updatedCount,
      cluster
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Remove a student from a cluster (unassigned within the batch)
// @route   DELETE /api/clusters/:clusterId/students/:studentId
// @access  Private (Mentor/Admin)
const removeStudentFromCluster = async (req, res) => {
  try {
    const cluster = await Cluster.findOne({ _id: req.params.clusterId, isDeleted: false }).lean();
    if (!cluster) {
      return res.status(404).json({ message: 'Cluster not found.' });
    }

    await validateBatchAccess(req, cluster.batchId);

    const { studentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(studentId)) {
      return res.status(400).json({ message: 'Invalid studentId.' });
    }

    const result = await syncStudentClusterAssignments({
      batchId: cluster.batchId,
      targetCluster: null,
      studentIds: [studentId],
      actorId: req.user._id,
      shiftReasonOverride: 'removed'
    });

    res.status(200).json({
      success: true,
      message: result.updatedCount > 0
        ? `Student removed from ${cluster.name}. Historical records remain saved.`
        : 'Student was not assigned to this cluster.',
      updatedCount: result.updatedCount
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Reset all students' cluster assignments in a batch back to default Cluster A (so only students wanting custom Cluster B options apply to change)
// @route   POST /api/clusters/reset
// @access  Private (Mentor/Admin)
const resetBatchStudentClusters = async (req, res) => {
  try {
    const { batchId } = req.body || {};
    const batch = await validateBatchAccess(req, batchId);

    // Cancel any open pending requests for this batch so students aren't blocked when applying cleanly
    const cancelRes = await ClusterRequest.updateMany(
      { batchId: batch._id, status: 'pending' },
      {
        $set: {
          status: 'cancelled',
          reviewedBy: req.user._id,
          reviewedAt: new Date(),
          reviewNote: 'Cancelled during mentor cluster reset — defaulted back to Cluster A'
        }
      }
    );
    const cancelledRequestsCount = cancelRes?.modifiedCount || 0;

    const activeClusters = await Cluster.find({ batchId: batch._id, isDeleted: false }).sort({ createdAt: 1 }).lean();
    const defaultClusterA = activeClusters.find(c => resolveClusterTier(c) === 'A') || null;

    let resetCount = 0;
    if (defaultClusterA) {
      const result = await ensureDefaultClusterAForBatch({
        batchId: batch._id,
        actorId: req.user._id,
        shiftReasonOverride: 'reset',
        onlyUnassigned: false,
        extraEventPayload: { resetAll: true, resetToDefaultClusterA: true }
      });
      resetCount = result.updatedCount;
      if (resetCount === 0 && cancelledRequestsCount > 0) {
        emitClusterUpdates(batch._id, [], { resetAll: true, resetCount: 0 });
      }

      return res.status(200).json({
        success: true,
        batchId: batch._id,
        batchName: batch.batchName,
        resetCount,
        cancelledRequestsCount,
        defaultedToClusterA: true,
        message: resetCount > 0
          ? `Moved ${resetCount} student(s) in ${batch.batchName} back to default ${defaultClusterA.name} (historical records preserved). Students wanting Cluster B can apply for a change.`
          : `All students in ${batch.batchName} are already in default ${defaultClusterA.name}${cancelledRequestsCount > 0 ? ` (${cancelledRequestsCount} pending request(s) cleared)` : ''}.`
      });
    }

    const assignedEnrollments = await Enrollment.find({
      batchId: batch._id,
      status: 'approved',
      $or: [
        { clusterId: { $ne: null } },
        { clusterNameSnapshot: { $nin: ['', null] } }
      ]
    }).select('studentId clusterId clusterNameSnapshot').lean();

    const affectedStudentIds = Array.from(
      new Set(assignedEnrollments.map(e => normalizeIdStr(e.studentId)).filter(Boolean))
    );

    if (affectedStudentIds.length > 0) {
      const result = await syncStudentClusterAssignments({
        batchId: batch._id,
        targetCluster: null,
        studentIds: affectedStudentIds,
        actorId: req.user._id,
        shiftReasonOverride: 'reset',
        extraEventPayload: { resetAll: true, resetCount: affectedStudentIds.length }
      });
      resetCount = result.updatedCount;

      await Enrollment.updateMany(
        {
          batchId: batch._id,
          status: 'approved',
          clusterId: null,
          clusterNameSnapshot: { $nin: ['', null] }
        },
        {
          $set: {
            clusterNameSnapshot: '',
            clusterAssignedAt: null
          }
        }
      );
    } else if (cancelledRequestsCount > 0) {
      emitClusterUpdates(batch._id, [], { resetAll: true, resetCount: 0 });
    }

    res.status(200).json({
      success: true,
      batchId: batch._id,
      batchName: batch.batchName,
      resetCount,
      cancelledRequestsCount,
      message: resetCount > 0
        ? `Reset cluster assignments for ${resetCount} student(s) in ${batch.batchName} (historical records preserved).`
        : `All students in ${batch.batchName} are already reset${cancelledRequestsCount > 0 ? ` (${cancelledRequestsCount} pending request(s) cleared)` : ''}.`
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Get a student's cluster membership & shift history timeline
// @route   GET /api/clusters/history/:studentId?batchId=...
// @access  Private (Mentor/Admin or Student viewing own history)
const getStudentClusterHistory = async (req, res) => {
  try {
    const targetStudentId = req.params.studentId === 'me' ? req.user._id : req.params.studentId;
    if (!mongoose.Types.ObjectId.isValid(targetStudentId)) {
      return res.status(400).json({ message: 'Invalid studentId.' });
    }

    if (req.user.role === 'student' && targetStudentId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'You can only view your own cluster history.' });
    }

    const query = { studentId: targetStudentId };
    if (req.query.batchId) {
      if (!mongoose.Types.ObjectId.isValid(req.query.batchId)) {
        return res.status(400).json({ message: 'Invalid batchId.' });
      }
      query.batchId = req.query.batchId;
      if (req.user.role === 'mentor') {
        await validateBatchAccess(req, req.query.batchId);
      }
    }

    const history = await ClusterMembership.find(query)
      .populate('clusterId', 'name color workloadType isDeleted')
      .populate('batchId', 'batchName')
      .populate('changedBy', 'name role')
      .sort({ joinedAt: -1 })
      .lean();

    res.status(200).json({ success: true, history });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Soft-delete a cluster and close active memberships while preserving historical snapshots
// @route   DELETE /api/clusters/:clusterId
// @access  Private (Mentor/Admin)
const deleteCluster = async (req, res) => {
  try {
    const cluster = await Cluster.findOne({ _id: req.params.clusterId, isDeleted: false });
    if (!cluster) {
      return res.status(404).json({ message: 'Cluster not found.' });
    }

    await validateBatchAccess(req, cluster.batchId);

    const activeEnrollments = await Enrollment.find({
      batchId: cluster.batchId,
      clusterId: cluster._id,
      status: 'approved'
    }).select('studentId').lean();

    const affectedStudentIds = activeEnrollments.map(e => e.studentId);
    if (affectedStudentIds.length > 0) {
      await syncStudentClusterAssignments({
        batchId: cluster.batchId,
        targetCluster: null,
        studentIds: affectedStudentIds,
        actorId: req.user._id,
        shiftReasonOverride: 'cluster_deleted'
      });
    }

    cluster.isDeleted = true;
    cluster.deletedAt = new Date();
    await cluster.save();

    emitClusterUpdates(cluster.batchId, affectedStudentIds, { deletedClusterId: cluster._id.toString() });

    res.status(200).json({
      success: true,
      message: `Cluster "${cluster.name}" deleted cleanly. Historical attendance, tasks & shift logs remain preserved.`,
      unassignedCount: affectedStudentIds.length
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

const emitClusterRequestEvent = (eventName, batch, studentId, payload = {}) => {
  try {
    const { emitToBatch, emitToUser } = require('../sockets/socketHandlers');
    const bIdStr = normalizeIdStr(batch?._id || batch);
    if (bIdStr) emitToBatch(bIdStr, eventName, payload);
    const sIdStr = normalizeIdStr(studentId);
    if (sIdStr) emitToUser(sIdStr, eventName, payload);
    const mentorIds = [
      normalizeIdStr(batch?.mentorId),
      ...(Array.isArray(batch?.mentors) ? batch.mentors.map(m => normalizeIdStr(m)) : [])
    ].filter(Boolean);
    Array.from(new Set(mentorIds)).forEach(mId => emitToUser(mId, eventName, payload));
  } catch (e) {}
  try {
    const { invalidateAdminDashboardCache } = require('./analyticsController');
    invalidateAdminDashboardCache();
  } catch (e) {}
};

// @desc    Student view: get available clusters, current cluster, requests, & monthly shift allowance
// @route   GET /api/clusters/student/available?batchId=...
// @access  Private (Student)
const getAvailableClustersForStudent = async (req, res) => {
  try {
    const enrollmentQuery = { studentId: req.user._id, status: 'approved' };
    if (req.query.batchId) {
      if (!mongoose.Types.ObjectId.isValid(req.query.batchId)) {
        return res.status(400).json({ message: 'Invalid batchId.' });
      }
      enrollmentQuery.batchId = req.query.batchId;
    }

    let enrollments = await Enrollment.find(enrollmentQuery)
      .populate('batchId', 'batchName description status')
      .populate('clusterId', 'name description color workloadType isDeleted')
      .populate('clusterPreferences.approvedBy', 'name role')
      .lean();

    let validEnrollments = enrollments.filter(e => e.batchId && e.batchId._id);
    if (validEnrollments.length === 0) {
      return res.status(200).json({ success: true, batches: [], requests: [] });
    }

    // Ensure any unassigned student (or deleted-cluster enrollment) is defaulted cleanly into Cluster A if Cluster A exists on that batch
    const unassignedBatchIds = validEnrollments
      .filter(e => !e.clusterId || (typeof e.clusterId === 'object' && e.clusterId.isDeleted))
      .map(e => e.batchId._id);
    if (unassignedBatchIds.length > 0) {
      let autoAssignedAny = false;
      for (const ubId of unassignedBatchIds) {
        const autoRes = await ensureDefaultClusterAForBatch({
          batchId: ubId,
          studentIds: [req.user._id],
          actorId: req.user._id,
          shiftReasonOverride: 'assigned',
          onlyUnassigned: true
        });
        if (autoRes.updatedCount > 0) autoAssignedAny = true;
      }
      if (autoAssignedAny) {
        enrollments = await Enrollment.find(enrollmentQuery)
          .populate('batchId', 'batchName description status')
          .populate('clusterId', 'name description color workloadType isDeleted')
          .populate('clusterPreferences.approvedBy', 'name role')
          .lean();
        validEnrollments = enrollments.filter(e => e.batchId && e.batchId._id);
      }
    }

    const batchIds = validEnrollments.map(e => e.batchId._id);
    const monthKey = getISTMonthKey(new Date());

    const [clusters, approvedCountsAgg, memberships, allRequests] = await Promise.all([
      Cluster.find({ batchId: { $in: batchIds }, isDeleted: false })
        .select('batchId name description color workloadType')
        .sort({ createdAt: 1 })
        .lean(),
      Enrollment.aggregate([
        { $match: { batchId: { $in: batchIds }, status: 'approved', clusterId: { $ne: null } } },
        { $group: { _id: { batchId: '$batchId', clusterId: '$clusterId' }, count: { $sum: 1 } } }
      ]),
      ClusterMembership.find({ studentId: req.user._id, batchId: { $in: batchIds } })
        .populate('clusterId', 'name color workloadType isDeleted')
        .populate('changedBy', 'name role')
        .select('batchId clusterId clusterNameSnapshot joinedAt joinedDateStr leftAt leftDateStr shiftReason preferencesSnapshot changedBy')
        .sort({ joinedAt: -1 })
        .lean(),
      ClusterRequest.find({ studentId: req.user._id, batchId: { $in: batchIds } })
        .populate('fromClusterId', 'name color workloadType')
        .populate('targetClusterId', 'name color workloadType')
        .populate('batchId', 'batchName')
        .populate('reviewedBy', 'name role')
        .sort({ createdAt: -1 })
        .limit(40)
        .lean()
    ]);

    const countMap = new Map();
    approvedCountsAgg.forEach(item => {
      const bStr = normalizeIdStr(item._id?.batchId);
      const cStr = normalizeIdStr(item._id?.clusterId);
      if (bStr && cStr) countMap.set(`${bStr}:${cStr}`, item.count);
    });

    const batchEntries = validEnrollments.map(enr => {
      const bIdStr = enr.batchId._id.toString();
      const batchClusters = clusters
        .filter(c => normalizeIdStr(c.batchId) === bIdStr)
        .map(c => ({
          ...c,
          tier: resolveClusterTier(c),
          workloadType: resolveEffectiveWorkloadType(c),
          studentCount: countMap.get(`${bIdStr}:${c._id.toString()}`) || 0
        }));

      const curClusterDoc = enr.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted
        ? enr.clusterId
        : null;
      const batchRequests = allRequests.filter(r => normalizeIdStr(r.batchId) === bIdStr);
      const pendingRequests = batchRequests.filter(r => r.status === 'pending');
      const approvedShiftRequests = batchRequests.filter(r => r.status === 'approved' && ['shift', 'preference_update'].includes(r.requestType));
      const batchMemberships = memberships.filter(m => normalizeIdStr(m.batchId) === bIdStr);

      const shiftEligibility = evaluateMonthlyShiftEligibility({
        memberships: batchMemberships,
        approvedShiftRequests,
        pendingRequests
      });

      const currentClusterObj = curClusterDoc
        ? {
            _id: curClusterDoc._id,
            name: curClusterDoc.name,
            color: curClusterDoc.color || 'indigo',
            description: curClusterDoc.description || '',
            tier: resolveClusterTier(curClusterDoc),
            workloadType: resolveEffectiveWorkloadType(curClusterDoc)
          }
        : (enr.clusterNameSnapshot
            ? {
                _id: enr.clusterId || null,
                name: enr.clusterNameSnapshot,
                color: 'indigo',
                description: '',
                tier: resolveClusterTier(enr.clusterNameSnapshot),
                workloadType: resolveEffectiveWorkloadType(enr.clusterNameSnapshot)
              }
            : null);

      const currentPreferences = currentClusterObj && isFlexibleClusterB(currentClusterObj)
        ? {
            workloadPercent: enr.clusterPreferences?.workloadPercent ?? 100,
            excludeSundayWorkload: Boolean(enr.clusterPreferences?.excludeSundayWorkload),
            excludeFestivalWorkload: Boolean(enr.clusterPreferences?.excludeFestivalWorkload),
            excludeDailyWfhWorkload: Boolean(enr.clusterPreferences?.excludeDailyWfhWorkload),
            approvedAt: enr.clusterPreferences?.approvedAt || enr.clusterAssignedAt || null,
            approvedByName: enr.clusterPreferences?.approvedBy?.name || ''
          }
        : null;

      const statusMeta = resolveStudentClusterApplicationStatus({
        currentCluster: currentClusterObj,
        requests: batchRequests,
        pendingRequest: pendingRequests[0] || null
      });

      return {
        batchId: enr.batchId._id,
        batchName: enr.batchId.batchName,
        batchStatus: enr.batchId.status,
        currentCluster: currentClusterObj,
        currentPreferences,
        clusterAssignedAt: enr.clusterAssignedAt || null,
        applicationStatus: statusMeta.status,
        submittedAt: statusMeta.submittedAt,
        latestRequest: statusMeta.latestRequest,
        clusters: batchClusters,
        pendingRequest: pendingRequests[0] || null,
        membershipHistory: batchMemberships,
        shiftEligibility: {
          ...shiftEligibility,
          monthKey
        }
      };
    });

    res.status(200).json({
      success: true,
      batches: batchEntries,
      requests: allRequests
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Student submits a cluster join or monthly cluster shift request to mentor
// @route   POST /api/clusters/requests
// @access  Private (Student)
const createClusterRequest = async (req, res) => {
  try {
    if (req.user.role !== 'student') {
      return res.status(403).json({ message: 'Only students can submit cluster join/shift requests.' });
    }

    const { batchId, targetClusterId, reason = '', requestedPreferences } = req.body;
    if (!batchId || !mongoose.Types.ObjectId.isValid(batchId)) {
      return res.status(400).json({ message: 'Valid batchId is required.' });
    }
    if (!targetClusterId || !mongoose.Types.ObjectId.isValid(targetClusterId)) {
      return res.status(400).json({ message: 'Valid targetClusterId is required.' });
    }

    const [batch, enrollment, targetCluster] = await Promise.all([
      Batch.findById(batchId).select('batchName mentorId mentors status endDate').lean(),
      Enrollment.findOne({ batchId, studentId: req.user._id, status: 'approved' }).populate('clusterId', 'name workloadType isDeleted'),
      Cluster.findOne({ _id: targetClusterId, batchId, isDeleted: false }).lean()
    ]);

    if (!batch) {
      return res.status(404).json({ message: 'Batch not found.' });
    }
    if (!enrollment) {
      return res.status(403).json({ message: 'You must be an approved student in this batch to request a cluster.' });
    }
    if (!targetCluster) {
      return res.status(404).json({ message: 'Selected target cluster was not found in this batch.' });
    }

    const currentClusterDoc = enrollment.clusterId && typeof enrollment.clusterId === 'object' && !enrollment.clusterId.isDeleted
      ? enrollment.clusterId
      : null;
    const currentClusterId = currentClusterDoc ? currentClusterDoc._id : (enrollment.clusterId || null);
    const currentClusterIdStr = normalizeIdStr(currentClusterId);
    const currentClusterName = currentClusterDoc ? currentClusterDoc.name : (enrollment.clusterNameSnapshot || '');

    const targetIsClusterB = isFlexibleClusterB(targetCluster);
    const isSameCluster = Boolean(currentClusterIdStr && currentClusterIdStr === targetCluster._id.toString());

    const prefValidation = validateAndNormalizeClusterPreferences(requestedPreferences, targetCluster, { strict: true });
    if (!prefValidation.valid) {
      return res.status(400).json({ message: prefValidation.message });
    }

    if (isSameCluster && !targetIsClusterB) {
      return res.status(400).json({ message: `You are already a member of ${targetCluster.name}.` });
    }
    if (isSameCluster && targetIsClusterB && !requestedPreferences) {
      return res.status(400).json({ message: 'Please specify the Cluster B workload preferences you want to update.' });
    }

    const requestType = isSameCluster
      ? 'preference_update'
      : (currentClusterIdStr ? 'shift' : 'join');
    const monthKey = getISTMonthKey(new Date());

    const isQuotaTrackedChange = requestType === 'shift' || requestType === 'preference_update';
    const [pendingRequests, approvedShiftRequests, memberships] = await Promise.all([
      ClusterRequest.find({ batchId, studentId: req.user._id, status: 'pending' }).lean(),
      isQuotaTrackedChange
        ? ClusterRequest.find({
            batchId,
            studentId: req.user._id,
            requestType: { $in: ['shift', 'preference_update'] },
            status: 'approved'
          })
            .select('requestType status requestMonthKey reviewedAt')
            .lean()
        : Promise.resolve([]),
      isQuotaTrackedChange
        ? ClusterMembership.find({ batchId, studentId: req.user._id })
            .select('shiftReason joinedAt joinedDateStr')
            .lean()
        : Promise.resolve([])
    ]);

    if (pendingRequests.length > 0) {
      return res.status(409).json({
        message: 'You already have a pending cluster request for this batch. Please wait for mentor review or cancel it first.'
      });
    }

    if (isQuotaTrackedChange) {
      const eligibility = evaluateMonthlyShiftEligibility({
        memberships,
        approvedShiftRequests,
        pendingRequests
      });
      if (!eligibility.canSubmitShift) {
        return res.status(429).json({
          message: `Monthly limit reached (3 cluster or workload % changes per month). Your next change unlocks on ${eligibility.nextEligibleDate}.`
        });
      }
    }

    const requestDoc = await ClusterRequest.create({
      batchId,
      studentId: req.user._id,
      enrollmentId: enrollment._id,
      requestType,
      requestedPreferences: prefValidation.preferences,
      fromClusterId: currentClusterId || null,
      fromClusterNameSnapshot: currentClusterName,
      targetClusterId: targetCluster._id,
      targetClusterNameSnapshot: targetCluster.name,
      reason: typeof reason === 'string' ? reason.trim().slice(0, 300) : '',
      status: 'pending',
      requestMonthKey: monthKey,
      auditLogs: [{
        action: 'submitted',
        performedBy: req.user._id,
        performedByName: req.user.name || 'Student',
        performedByRole: req.user.role || 'student',
        note: typeof reason === 'string' ? reason.trim().slice(0, 300) : '',
        previousPreferences: currentClusterIdStr ? (enrollment.clusterPreferences || null) : null,
        requestedPreferences: prefValidation.preferences,
        createdAt: new Date()
      }]
    });

    const populated = await ClusterRequest.findById(requestDoc._id)
      .populate('studentId', 'name rollNumber email profileImage')
      .populate('batchId', 'batchName')
      .populate('fromClusterId', 'name color workloadType')
      .populate('targetClusterId', 'name color workloadType')
      .lean();

    emitClusterRequestEvent('cluster_request_created', batch, req.user._id, {
      batchId: normalizeIdStr(batchId),
      request: populated
    });

    res.status(201).json({
      success: true,
      message: requestType === 'preference_update'
        ? `Cluster B workload preference update sent to mentor for approval.`
        : requestType === 'shift'
        ? `Cluster shift request (${currentClusterName} → ${targetCluster.name}) sent to mentor.`
        : `Cluster join request (${targetCluster.name}) sent to mentor.`,
      request: populated
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        message: 'You already have a pending cluster application for this batch. Please wait for mentor review or cancel it first.'
      });
    }
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Student cancels their own pending cluster request
// @route   DELETE /api/clusters/requests/:requestId
// @access  Private (Student)
const cancelClusterRequest = async (req, res) => {
  try {
    const requestDoc = await ClusterRequest.findById(req.params.requestId);
    if (!requestDoc) {
      return res.status(404).json({ message: 'Cluster request not found.' });
    }
    if (requestDoc.studentId.toString() !== req.user._id.toString() && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not authorized to cancel this request.' });
    }
    if (requestDoc.status !== 'pending') {
      return res.status(400).json({ message: `Cannot cancel a request that is already ${requestDoc.status}.` });
    }

    requestDoc.status = 'cancelled';
    requestDoc.auditLogs = [
      ...(Array.isArray(requestDoc.auditLogs) ? requestDoc.auditLogs : []),
      {
        action: 'cancelled',
        performedBy: req.user._id,
        performedByName: req.user.name || '',
        performedByRole: req.user.role || '',
        note: 'Cancelled by requester',
        requestedPreferences: requestDoc.requestedPreferences || null,
        createdAt: new Date()
      }
    ];
    await requestDoc.save();

    const batch = await Batch.findById(requestDoc.batchId).select('mentorId mentors').lean();
    emitClusterRequestEvent('cluster_request_resolved', batch || requestDoc.batchId, requestDoc.studentId, {
      batchId: requestDoc.batchId.toString(),
      requestId: requestDoc._id.toString(),
      status: 'cancelled'
    });

    res.status(200).json({ success: true, message: 'Cluster request cancelled.' });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Mentor/Admin lists student cluster applications with mentor, cluster tier, and preference snapshots
// @route   GET /api/clusters/requests?batchId=...&status=...&clusterTier=...
// @access  Private (Mentor/Admin)
const getClusterRequestsForMentor = async (req, res) => {
  try {
    const { batchId, status = 'all', clusterTier = 'all' } = req.query;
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

    if (status && status !== 'all') {
      query.status = status;
    }

    const requests = await ClusterRequest.find(query)
      .populate('studentId', 'name rollNumber email profileImage')
      .populate({
        path: 'batchId',
        select: 'batchName mentorId mentors clusterWorkloadCycleMode',
        populate: { path: 'mentorId', select: 'name email' }
      })
      .populate('fromClusterId', 'name color workloadType isDeleted')
      .populate('targetClusterId', 'name color workloadType isDeleted')
      .populate('reviewedBy', 'name role')
      .sort({ createdAt: -1 })
      .limit(300)
      .lean();

    const studentIds = Array.from(new Set(requests.map(r => normalizeIdStr(r.studentId)).filter(Boolean)));
    const batchIds = Array.from(new Set(requests.map(r => normalizeIdStr(r.batchId)).filter(Boolean)));
    const monthKey = getISTMonthKey(new Date());

    const [approvedShifts, memberships, enrollments] = studentIds.length > 0
      ? await Promise.all([
          ClusterRequest.find({
            studentId: { $in: studentIds },
            batchId: { $in: batchIds },
            requestType: { $in: ['shift', 'preference_update'] },
            status: 'approved',
            requestMonthKey: monthKey
          }).select('studentId batchId requestType status requestMonthKey').lean(),
          ClusterMembership.find({
            studentId: { $in: studentIds },
            batchId: { $in: batchIds },
            shiftReason: { $in: ['shifted', 'preference_update'] }
          }).select('studentId batchId shiftReason joinedAt joinedDateStr').lean(),
          Enrollment.find({
            studentId: { $in: studentIds },
            batchId: { $in: batchIds },
            status: 'approved'
          }).select('studentId batchId clusterId clusterNameSnapshot clusterPreferences').lean()
        ])
      : [[], [], []];

    const enrollmentMap = new Map();
    enrollments.forEach(e => {
      enrollmentMap.set(`${normalizeIdStr(e.batchId)}:${normalizeIdStr(e.studentId)}`, e);
    });

    const defaultCycle = resolveFutureWorkloadCycleDateStr({ mode: 'next_day' });

    const enriched = requests
      .map(r => {
        const sId = normalizeIdStr(r.studentId);
        const bId = normalizeIdStr(r.batchId);
        const elig = evaluateMonthlyShiftEligibility({
          memberships: memberships.filter(m => normalizeIdStr(m.studentId) === sId && normalizeIdStr(m.batchId) === bId),
          approvedShiftRequests: approvedShifts.filter(a => normalizeIdStr(a.studentId) === sId && normalizeIdStr(a.batchId) === bId),
          pendingRequests: []
        });
        const targetTier = resolveClusterTier(r.targetClusterId || r.targetClusterNameSnapshot);
        const enr = enrollmentMap.get(`${bId}:${sId}`);
        return {
          ...r,
          targetTier,
          mentorName: r.batchId?.mentorId?.name || 'Unassigned Mentor',
          currentApprovedClusterName: enr?.clusterNameSnapshot || '',
          currentApprovedPreferences: enr?.clusterPreferences || null,
          defaultEffectiveFromDateStr: defaultCycle.effectiveFromDateStr,
          monthlyShiftStatus: elig
        };
      })
      .filter(r => {
        if (clusterTier === 'A') return r.targetTier === 'A';
        if (clusterTier === 'B') return r.targetTier === 'B';
        return true;
      });

    res.status(200).json({ success: true, requests: enriched, monthKey, defaultEffectiveFromDateStr: defaultCycle.effectiveFromDateStr });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Mentor/Admin approves a student cluster application (supports modifying Cluster B preferences before approval & future cycle date)
// @route   PUT /api/clusters/requests/:requestId/approve
// @access  Private (Mentor/Admin)
const approveClusterRequest = async (req, res) => {
  try {
    const requestDoc = await ClusterRequest.findById(req.params.requestId);
    if (!requestDoc) {
      return res.status(404).json({ message: 'Cluster application not found.' });
    }

    const batch = await Batch.findById(requestDoc.batchId).select('batchName mentorId mentors clusterWorkloadCycleMode').lean();
    if (!batch) {
      return res.status(404).json({ message: 'Batch not found.' });
    }

    // Rule #1 & Rule #2: Only authorized Admin/Batch Mentors, and NEVER the student themselves
    const authCheck = assertReviewerAuthorizedForClusterRequest({ user: req.user, batch, requestDoc });
    if (!authCheck.authorized) {
      return res.status(authCheck.statusCode || 403).json({ message: authCheck.message });
    }

    if (requestDoc.status !== 'pending') {
      return res.status(400).json({ message: `This application has already been ${requestDoc.status}.` });
    }

    const targetCluster = await Cluster.findOne({
      _id: requestDoc.targetClusterId,
      batchId: requestDoc.batchId,
      isDeleted: false
    }).lean();
    if (!targetCluster) {
      return res.status(404).json({ message: 'Target cluster no longer exists or was deleted.' });
    }

    const targetIsB = isFlexibleClusterB(targetCluster);

    // Validate modifiedPreferences if Mentor/Admin edited Cluster B preferences before approval
    let finalPreferences = requestDoc.requestedPreferences || null;
    let modifiedBeforeApproval = false;
    if (req.body?.modifiedPreferences !== undefined) {
      const prefCheck = validateAndNormalizeClusterPreferences(req.body.modifiedPreferences, targetCluster, { strict: true });
      if (!prefCheck.valid) {
        return res.status(400).json({ message: prefCheck.message });
      }
      finalPreferences = prefCheck.preferences;
      modifiedBeforeApproval = targetIsB && !areClusterPreferencesEqual(requestDoc.requestedPreferences, finalPreferences);
    } else if (!targetIsB) {
      // Rule: Cluster A must never accept custom workload preferences
      finalPreferences = validateAndNormalizeClusterPreferences(null, targetCluster, { strict: false }).preferences;
    }

    // Rule #4: Resolve configured future workload cycle start date (must be > today IST)
    const cycleRes = targetIsB
      ? resolveFutureWorkloadCycleDateStr({
          mode: req.body?.effectiveCycleMode || batch.clusterWorkloadCycleMode || 'next_day',
          customDateStr: req.body?.effectiveFromDateStr || ''
        })
      : { valid: true, effectiveFromDateStr: '', cycleMode: 'next_day' };

    if (!cycleRes.valid) {
      return res.status(400).json({ message: cycleRes.message });
    }

    if (requestDoc.requestType === 'shift' || requestDoc.requestType === 'preference_update') {
      const monthKey = getISTMonthKey(new Date());
      const [approvedShiftRequests, memberships] = await Promise.all([
        ClusterRequest.find({
          _id: { $ne: requestDoc._id },
          batchId: requestDoc.batchId,
          studentId: requestDoc.studentId,
          requestType: { $in: ['shift', 'preference_update'] },
          status: 'approved'
        }).select('requestType status requestMonthKey reviewedAt').lean(),
        ClusterMembership.find({
          batchId: requestDoc.batchId,
          studentId: requestDoc.studentId
        }).select('shiftReason joinedAt joinedDateStr').lean()
      ]);

      const eligibility = evaluateMonthlyShiftEligibility({
        memberships,
        approvedShiftRequests,
        pendingRequests: []
      });

      if (eligibility.remainingShiftsThisMonth <= 0) {
        return res.status(409).json({
          message: `Cannot approve change: student has already used all 3 monthly cluster / Cluster B workload % changes for ${monthKey}. Next change unlocks on ${eligibility.nextEligibleDate}.`
        });
      }
    }

    const existingEnrollment = await Enrollment.findOne({
      batchId: requestDoc.batchId,
      studentId: requestDoc.studentId,
      status: 'approved'
    }).select('clusterPreferences').lean();
    const previousPreferences = existingEnrollment?.clusterPreferences || null;

    await syncStudentClusterAssignments({
      batchId: requestDoc.batchId,
      targetCluster,
      studentIds: [requestDoc.studentId],
      actorId: req.user._id,
      shiftReasonOverride:
        requestDoc.requestType === 'preference_update'
          ? 'preference_update'
          : (requestDoc.requestType === 'join' ? 'assigned' : 'shifted'),
      preferencesOverride: targetIsB ? finalPreferences : null,
      effectiveFromDateStrOverride: targetIsB ? cycleRes.effectiveFromDateStr : ''
    });

    const now = new Date();
    const reviewNote = typeof req.body?.reviewNote === 'string' ? req.body.reviewNote.trim().slice(0, 300) : '';

    requestDoc.status = 'approved';
    requestDoc.reviewedBy = req.user._id;
    requestDoc.reviewedAt = now;
    requestDoc.reviewNote = reviewNote;
    requestDoc.approvedPreferences = finalPreferences;
    requestDoc.modifiedBeforeApproval = modifiedBeforeApproval;
    requestDoc.effectiveFromDateStr = cycleRes.effectiveFromDateStr;
    requestDoc.effectiveCycleMode = cycleRes.cycleMode;
    requestDoc.requestMonthKey = getISTMonthKey(now);
    requestDoc.auditLogs = [
      ...(Array.isArray(requestDoc.auditLogs) ? requestDoc.auditLogs : []),
      {
        action: modifiedBeforeApproval ? 'modified_and_approved' : 'approved',
        performedBy: req.user._id,
        performedByName: req.user.name || req.user.role,
        performedByRole: req.user.role,
        note: reviewNote || (modifiedBeforeApproval ? 'Mentor modified preferences before approval' : 'Application approved'),
        previousPreferences,
        requestedPreferences: requestDoc.requestedPreferences || null,
        approvedPreferences: finalPreferences,
        modifiedBeforeApproval,
        effectiveFromDateStr: cycleRes.effectiveFromDateStr,
        createdAt: now
      }
    ];
    await requestDoc.save();

    const populated = await ClusterRequest.findById(requestDoc._id)
      .populate('studentId', 'name rollNumber email profileImage')
      .populate('batchId', 'batchName')
      .populate('fromClusterId', 'name color workloadType')
      .populate('targetClusterId', 'name color workloadType')
      .populate('reviewedBy', 'name role')
      .lean();

    emitClusterRequestEvent('cluster_request_resolved', batch, requestDoc.studentId, {
      batchId: requestDoc.batchId.toString(),
      request: populated,
      status: 'approved'
    });

    res.status(200).json({
      success: true,
      message: targetIsB
        ? `Approved ${targetCluster.name} application (effective from ${cycleRes.effectiveFromDateStr}).`
        : requestDoc.requestType === 'shift'
        ? `Approved shift to ${targetCluster.name}. Existing structured workload & history preserved.`
        : `Approved joining ${targetCluster.name}. Existing structured workload rules remain unchanged.`,
      request: populated
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Mentor/Admin rejects a student cluster application (requires explicit reason; never activates preferences)
// @route   PUT /api/clusters/requests/:requestId/reject
// @access  Private (Mentor/Admin)
const rejectClusterRequest = async (req, res) => {
  try {
    const requestDoc = await ClusterRequest.findById(req.params.requestId);
    if (!requestDoc) {
      return res.status(404).json({ message: 'Cluster application not found.' });
    }

    const batch = await Batch.findById(requestDoc.batchId).select('batchName mentorId mentors').lean();
    if (!batch) {
      return res.status(404).json({ message: 'Batch not found.' });
    }

    const authCheck = assertReviewerAuthorizedForClusterRequest({ user: req.user, batch, requestDoc });
    if (!authCheck.authorized) {
      return res.status(authCheck.statusCode || 403).json({ message: authCheck.message });
    }

    if (requestDoc.status !== 'pending') {
      return res.status(400).json({ message: `This application has already been ${requestDoc.status}.` });
    }

    // Rule #8: Rejections MUST include a reason
    const rawReason = typeof req.body?.reviewNote === 'string'
      ? req.body.reviewNote
      : (typeof req.body?.reason === 'string' ? req.body.reason : '');
    const rejectReason = rawReason.trim().slice(0, 300);
    if (!rejectReason) {
      return res.status(400).json({ message: 'A rejection reason is required when rejecting a cluster application.' });
    }

    const now = new Date();
    requestDoc.status = 'rejected';
    requestDoc.reviewedBy = req.user._id;
    requestDoc.reviewedAt = now;
    requestDoc.reviewNote = rejectReason;
    requestDoc.auditLogs = [
      ...(Array.isArray(requestDoc.auditLogs) ? requestDoc.auditLogs : []),
      {
        action: 'rejected',
        performedBy: req.user._id,
        performedByName: req.user.name || req.user.role,
        performedByRole: req.user.role,
        note: rejectReason,
        requestedPreferences: requestDoc.requestedPreferences || null,
        createdAt: now
      }
    ];
    await requestDoc.save();

    const populated = await ClusterRequest.findById(requestDoc._id)
      .populate('studentId', 'name rollNumber email profileImage')
      .populate('batchId', 'batchName')
      .populate('fromClusterId', 'name color workloadType')
      .populate('targetClusterId', 'name color workloadType')
      .populate('reviewedBy', 'name role')
      .lean();

    emitClusterRequestEvent('cluster_request_resolved', batch, requestDoc.studentId, {
      batchId: requestDoc.batchId.toString(),
      request: populated,
      status: 'rejected'
    });

    res.status(200).json({
      success: true,
      message: 'Cluster application rejected. Requested preferences were not activated.',
      request: populated
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Mentor/Admin bulk approves or rejects multiple pending student cluster requests
// @route   POST /api/clusters/requests/bulk-review
// @access  Private (Mentor/Admin)
const bulkReviewClusterRequests = async (req, res) => {
  try {
    const { requestIds = [], action = 'approve', reviewNote = '' } = req.body || {};
    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({ message: 'Invalid action. Use approve or reject.' });
    }

    const validReqIds = Array.from(
      new Set((Array.isArray(requestIds) ? requestIds : []).map(id => normalizeIdStr(id)).filter(id => mongoose.Types.ObjectId.isValid(id)))
    );
    if (validReqIds.length === 0) {
      return res.status(400).json({ message: 'Please select at least one pending request.' });
    }

    const docs = await ClusterRequest.find({ _id: { $in: validReqIds }, status: 'pending' }).lean();
    if (docs.length === 0) {
      return res.status(400).json({ message: 'None of the selected requests are still pending.' });
    }

    // Authorize each involved batch once
    const batchIds = Array.from(new Set(docs.map(d => normalizeIdStr(d.batchId)).filter(Boolean)));
    const batches = await Batch.find({ _id: { $in: batchIds } }).lean();
    const batchMap = new Map(batches.map(b => [b._id.toString(), b]));

    const authorizedDocs = docs.filter(d => {
      const b = batchMap.get(normalizeIdStr(d.batchId));
      return assertReviewerAuthorizedForClusterRequest({ user: req.user, batch: b, requestDoc: d }).authorized;
    });

    if (authorizedDocs.length === 0) {
      return res.status(403).json({ message: 'Not authorized to review selected cluster applications.' });
    }

    const safeNote = typeof reviewNote === 'string' ? reviewNote.trim().slice(0, 300) : '';
    const now = new Date();
    const monthKey = getISTMonthKey(now);

    if (action === 'reject') {
      if (!safeNote) {
        return res.status(400).json({ message: 'A rejection reason is required when rejecting cluster applications.' });
      }
      const rejectIds = authorizedDocs.map(d => d._id);
      await ClusterRequest.updateMany(
        { _id: { $in: rejectIds }, status: 'pending' },
        {
          $set: {
            status: 'rejected',
            reviewedBy: req.user._id,
            reviewedAt: now,
            reviewNote: safeNote
          },
          $push: {
            auditLogs: {
              action: 'rejected',
              performedBy: req.user._id,
              performedByName: req.user.name || req.user.role,
              performedByRole: req.user.role,
              note: safeNote,
              createdAt: now
            }
          }
        }
      );

      for (const doc of authorizedDocs) {
        const b = batchMap.get(normalizeIdStr(doc.batchId));
        emitClusterRequestEvent('cluster_request_resolved', b, doc.studentId, {
          batchId: normalizeIdStr(doc.batchId),
          requestId: doc._id.toString(),
          status: 'rejected'
        });
      }

      return res.status(200).json({
        success: true,
        action: 'reject',
        processedCount: rejectIds.length,
        skippedCount: validReqIds.length - rejectIds.length,
        message: `Rejected ${rejectIds.length} cluster application(s).`
      });
    }

    const cycleRes = resolveFutureWorkloadCycleDateStr({
      mode: req.body?.effectiveCycleMode || 'next_day',
      customDateStr: req.body?.effectiveFromDateStr || ''
    });
    if (!cycleRes.valid) {
      return res.status(400).json({ message: cycleRes.message });
    }

    // Action === 'approve': validate target clusters and monthly shift limits, then batch-sync per cluster
    const targetClusterIds = Array.from(
      new Set(authorizedDocs.map(d => normalizeIdStr(d.targetClusterId)).filter(Boolean))
    );
    const shiftStudentIds = Array.from(
      new Set(
        authorizedDocs
          .filter(d => ['shift', 'preference_update'].includes(d.requestType))
          .map(d => normalizeIdStr(d.studentId))
          .filter(Boolean)
      )
    );

    const [targetClusters, approvedShifts, shiftMemberships] = await Promise.all([
      Cluster.find({ _id: { $in: targetClusterIds }, isDeleted: false }).lean(),
      shiftStudentIds.length > 0
        ? ClusterRequest.find({
            studentId: { $in: shiftStudentIds },
            batchId: { $in: batchIds },
            requestType: { $in: ['shift', 'preference_update'] },
            status: 'approved'
          }).select('studentId batchId requestType status requestMonthKey reviewedAt').lean()
        : Promise.resolve([]),
      shiftStudentIds.length > 0
        ? ClusterMembership.find({
            studentId: { $in: shiftStudentIds },
            batchId: { $in: batchIds }
          }).select('studentId batchId shiftReason joinedAt joinedDateStr').lean()
        : Promise.resolve([])
    ]);

    const clusterMap = new Map(targetClusters.map(c => [c._id.toString(), c]));
    const skipped = [];
    const groupedApprove = new Map();
    const approvedDocs = [];

    for (const doc of authorizedDocs) {
      const bIdStr = normalizeIdStr(doc.batchId);
      const cIdStr = normalizeIdStr(doc.targetClusterId);
      const sIdStr = normalizeIdStr(doc.studentId);
      const targetCluster = clusterMap.get(cIdStr);

      if (!targetCluster || normalizeIdStr(targetCluster.batchId) !== bIdStr) {
        skipped.push({ requestId: doc._id.toString(), reason: 'Target cluster no longer exists' });
        continue;
      }

      if (doc.requestType === 'shift' || doc.requestType === 'preference_update') {
        const sShifts = approvedShifts.filter(a => normalizeIdStr(a.studentId) === sIdStr && normalizeIdStr(a.batchId) === bIdStr);
        const sMems = shiftMemberships.filter(m => normalizeIdStr(m.studentId) === sIdStr && normalizeIdStr(m.batchId) === bIdStr);
        const elig = evaluateMonthlyShiftEligibility({
          memberships: sMems,
          approvedShiftRequests: sShifts,
          pendingRequests: []
        });
        if (elig.remainingShiftsThisMonth <= 0) {
          skipped.push({ requestId: doc._id.toString(), reason: `Monthly 3-change limit reached (${monthKey})` });
          continue;
        }
      }

      const reasonOverride = doc.requestType === 'preference_update'
        ? 'preference_update'
        : (doc.requestType === 'join' ? 'assigned' : 'shifted');
      if (reasonOverride === 'preference_update' || isFlexibleClusterB(targetCluster)) {
        // Group individually when custom Cluster B preferences differ per request
        await syncStudentClusterAssignments({
          batchId: doc.batchId,
          targetCluster,
          studentIds: [doc.studentId],
          actorId: req.user._id,
          shiftReasonOverride: reasonOverride,
          preferencesOverride: doc.requestedPreferences || null,
          effectiveFromDateStrOverride: cycleRes.effectiveFromDateStr
        });
      } else {
        const groupKey = `${bIdStr}:${cIdStr}:${reasonOverride}`;
        if (!groupedApprove.has(groupKey)) {
          groupedApprove.set(groupKey, {
            batchId: doc.batchId,
            targetCluster,
            reasonOverride,
            studentIds: []
          });
        }
        groupedApprove.get(groupKey).studentIds.push(doc.studentId);
      }
      approvedDocs.push(doc);
    }

    for (const grp of groupedApprove.values()) {
      await syncStudentClusterAssignments({
        batchId: grp.batchId,
        targetCluster: grp.targetCluster,
        studentIds: grp.studentIds,
        actorId: req.user._id,
        shiftReasonOverride: grp.reasonOverride
      });
    }

    if (approvedDocs.length > 0) {
      await ClusterRequest.bulkWrite(
        approvedDocs.map(doc => {
          const targetCluster = clusterMap.get(normalizeIdStr(doc.targetClusterId));
          const isB = Boolean(targetCluster && isFlexibleClusterB(targetCluster));
          return {
            updateOne: {
              filter: { _id: doc._id, status: 'pending' },
              update: {
                $set: {
                  status: 'approved',
                  reviewedBy: req.user._id,
                  reviewedAt: now,
                  reviewNote: safeNote,
                  approvedPreferences: isB ? (doc.requestedPreferences || DEFAULT_CLUSTER_PREFERENCES) : DEFAULT_CLUSTER_PREFERENCES,
                  effectiveFromDateStr: isB ? cycleRes.effectiveFromDateStr : '',
                  effectiveCycleMode: isB ? cycleRes.cycleMode : 'next_day',
                  requestMonthKey: monthKey
                },
                $push: {
                  auditLogs: {
                    action: 'approved',
                    performedBy: req.user._id,
                    performedByName: req.user.name || req.user.role,
                    performedByRole: req.user.role,
                    note: safeNote || 'Bulk approved',
                    requestedPreferences: doc.requestedPreferences || null,
                    approvedPreferences: isB ? (doc.requestedPreferences || DEFAULT_CLUSTER_PREFERENCES) : DEFAULT_CLUSTER_PREFERENCES,
                    effectiveFromDateStr: isB ? cycleRes.effectiveFromDateStr : '',
                    createdAt: now
                  }
                }
              }
            }
          };
        })
      );

      for (const doc of approvedDocs) {
        const b = batchMap.get(normalizeIdStr(doc.batchId));
        emitClusterRequestEvent('cluster_request_resolved', b, doc.studentId, {
          batchId: normalizeIdStr(doc.batchId),
          requestId: doc._id.toString(),
          status: 'approved'
        });
      }
    }

    res.status(200).json({
      success: true,
      action: 'approve',
      processedCount: approvedDocs.length,
      skippedCount: skipped.length,
      skipped,
      message: approvedDocs.length > 0
        ? `Approved ${approvedDocs.length} cluster request(s)${skipped.length > 0 ? ` (${skipped.length} skipped)` : ''}. All prior attendance, tasks & grades preserved.`
        : 'No selected requests could be approved.'
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Centralized Cluster Management overview (Cluster A structured, Cluster B flexible preferences, mentors, batches, applications, counts)
// @route   GET /api/clusters/management/overview?batchId=...&mentorId=...&clusterFilter=...&appStatus=...
// @access  Private (Mentor/Admin)
const getClusterManagementOverview = async (req, res) => {
  try {
    const { batchId, mentorId, clusterFilter = 'all', appStatus = 'all', search = '' } = req.query;

    let accessibleBatchQuery = {};
    if (req.user.role === 'mentor') {
      accessibleBatchQuery = { $or: [{ mentorId: req.user._id }, { mentors: req.user._id }] };
    }

    const allAccessibleBatches = await Batch.find(accessibleBatchQuery)
      .populate('mentorId', 'name email profileImage')
      .populate('mentors', 'name email profileImage')
      .select('batchName status startDate endDate mentorId mentors')
      .sort({ createdAt: -1 })
      .lean();

    if (batchId && batchId !== 'all') {
      if (!mongoose.Types.ObjectId.isValid(batchId)) {
        return res.status(400).json({ message: 'Invalid batchId.' });
      }
      const allowed = allAccessibleBatches.some(b => b._id.toString() === batchId.toString());
      if (!allowed) {
        return res.status(403).json({ message: 'Not authorized to manage clusters for this batch.' });
      }
    }

    // Build distinct authorized mentors across accessible batches for filter dropdown
    const mentorMap = new Map();
    for (const b of allAccessibleBatches) {
      const mList = [];
      if (b.mentorId && b.mentorId._id) mList.push(b.mentorId);
      if (Array.isArray(b.mentors)) {
        b.mentors.forEach(m => { if (m && m._id) mList.push(m); });
      }
      for (const m of mList) {
        const mKey = m._id.toString();
        if (!mentorMap.has(mKey)) {
          mentorMap.set(mKey, {
            _id: m._id,
            name: m.name,
            email: m.email,
            profileImage: m.profileImage || '/logo.png'
          });
        }
      }
    }

    let scopedBatches = allAccessibleBatches;
    if (batchId && batchId !== 'all') {
      scopedBatches = scopedBatches.filter(b => b._id.toString() === batchId.toString());
    }
    if (mentorId && mentorId !== 'all') {
      scopedBatches = scopedBatches.filter(b => {
        const primaryStr = normalizeIdStr(b.mentorId);
        const coStrs = Array.isArray(b.mentors) ? b.mentors.map(m => normalizeIdStr(m)) : [];
        return primaryStr === mentorId.toString() || coStrs.includes(mentorId.toString());
      });
    }

    const scopedBatchIds = scopedBatches.map(b => b._id);
    if (scopedBatchIds.length === 0) {
      return res.status(200).json({
        success: true,
        batches: allAccessibleBatches.map(b => ({
          _id: b._id,
          batchName: b.batchName,
          status: b.status,
          mentorId: b.mentorId?._id || b.mentorId || null,
          mentorName: b.mentorId?.name || 'Unassigned Mentor'
        })),
        mentors: Array.from(mentorMap.values()),
        clusters: [],
        students: [],
        applications: [],
        counts: {
          totalStudents: 0,
          clusterACount: 0,
          clusterBCount: 0,
          otherClusterCount: 0,
          unassignedCount: 0,
          pendingApplicationsCount: 0,
          activeApplicationsCount: 0,
          approvedClusterBCount: 0,
          clusterBPercentCounts: { 100: 0, 75: 0, 50: 0, 25: 0 },
          clusterBExclusions: { noSunday: 0, noFestival: 0, noDailyWfh: 0 }
        }
      });
    }

    const batchMetaMap = new Map(scopedBatches.map(b => [b._id.toString(), b]));

    const reqQuery = { batchId: { $in: scopedBatchIds } };
    if (appStatus === 'active_and_pending') {
      reqQuery.status = { $in: ['pending', 'approved'] };
    } else if (appStatus && appStatus !== 'all') {
      reqQuery.status = appStatus;
    }

    let [clusters, enrollments, requests] = await Promise.all([
      Cluster.find({ batchId: { $in: scopedBatchIds }, isDeleted: false })
        .sort({ createdAt: 1 })
        .lean(),
      Enrollment.find({ batchId: { $in: scopedBatchIds }, status: 'approved' })
        .populate('studentId', 'name rollNumber email phone profileImage isBlocked')
        .populate('clusterId', 'name color workloadType isDeleted')
        .populate('clusterPreferences.approvedBy', 'name role')
        .lean(),
      ClusterRequest.find(reqQuery)
        .populate('studentId', 'name rollNumber email profileImage')
        .populate('batchId', 'batchName mentorId mentors')
        .populate('fromClusterId', 'name color workloadType')
        .populate('targetClusterId', 'name color workloadType')
        .populate('reviewedBy', 'name role')
        .sort({ createdAt: -1 })
        .limit(350)
        .lean()
    ]);

    // Auto-default any unassigned approved enrollments into Cluster A when Cluster A exists for that batch
    const clusterAByBatch = new Set(clusters.filter(c => resolveClusterTier(c) === 'A').map(c => normalizeIdStr(c.batchId)));
    const unassignedBatchIdsForOverview = Array.from(new Set(
      enrollments
        .filter(e => e.studentId && (!e.clusterId || (typeof e.clusterId === 'object' && e.clusterId.isDeleted)))
        .map(e => normalizeIdStr(e.batchId))
        .filter(bId => bId && clusterAByBatch.has(bId))
    ));
    if (unassignedBatchIdsForOverview.length > 0) {
      let syncedAny = false;
      for (const ubId of unassignedBatchIdsForOverview) {
        const resDef = await ensureDefaultClusterAForBatch({
          batchId: ubId,
          actorId: req.user._id,
          shiftReasonOverride: 'assigned',
          onlyUnassigned: true
        });
        if (resDef.updatedCount > 0) syncedAny = true;
      }
      if (syncedAny) {
        enrollments = await Enrollment.find({ batchId: { $in: scopedBatchIds }, status: 'approved' })
          .populate('studentId', 'name rollNumber email phone profileImage isBlocked')
          .populate('clusterId', 'name color workloadType isDeleted')
          .populate('clusterPreferences.approvedBy', 'name role')
          .lean();
      }
    }

    const pendingReqByStudentBatch = new Map();
    const approvedAppsCountMap = { pending: 0, approved: 0 };
    requests.forEach(r => {
      if (r.status === 'pending') {
        approvedAppsCountMap.pending += 1;
        const sId = normalizeIdStr(r.studentId);
        const bId = normalizeIdStr(r.batchId);
        if (sId && bId) pendingReqByStudentBatch.set(`${bId}:${sId}`, r);
      } else if (r.status === 'approved') {
        approvedAppsCountMap.approved += 1;
      }
    });

    // If appStatus filtered out pending/approved, compute exact counts across scoped batches
    const [exactPendingCount, exactActiveCount] = appStatus === 'all'
      ? [approvedAppsCountMap.pending, approvedAppsCountMap.approved]
      : await Promise.all([
          ClusterRequest.countDocuments({ batchId: { $in: scopedBatchIds }, status: 'pending' }),
          ClusterRequest.countDocuments({ batchId: { $in: scopedBatchIds }, status: 'approved' })
        ]);

    const clusterCountMap = new Map();
    const clusterBPercentCounts = { 100: 0, 75: 0, 50: 0, 25: 0 };
    const clusterBExclusions = { noSunday: 0, noFestival: 0, noDailyWfh: 0 };
    let clusterACount = 0;
    let clusterBCount = 0;
    let otherClusterCount = 0;
    let unassignedCount = 0;
    let approvedClusterBCount = 0;

    const studentRows = [];
    for (const enr of enrollments) {
      if (!enr.studentId || !enr.studentId._id) continue;
      const bIdStr = normalizeIdStr(enr.batchId);
      const batchDoc = batchMetaMap.get(bIdStr);
      const activeClusterDoc = enr.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted
        ? enr.clusterId
        : null;
      const cIdStr = activeClusterDoc ? activeClusterDoc._id.toString() : null;
      const cName = activeClusterDoc ? activeClusterDoc.name : (enr.clusterNameSnapshot || '');
      const tier = activeClusterDoc ? resolveClusterTier(activeClusterDoc) : (cName ? resolveClusterTier(cName) : 'unassigned');

      if (!cIdStr) {
        unassignedCount += 1;
      } else {
        clusterCountMap.set(cIdStr, (clusterCountMap.get(cIdStr) || 0) + 1);
        if (tier === 'A') clusterACount += 1;
        else if (tier === 'B') clusterBCount += 1;
        else otherClusterCount += 1;
      }

      const prefs = tier === 'B'
        ? {
            workloadPercent: [25, 50, 75, 100].includes(Number(enr.clusterPreferences?.workloadPercent))
              ? Number(enr.clusterPreferences.workloadPercent)
              : 100,
            excludeSundayWorkload: Boolean(enr.clusterPreferences?.excludeSundayWorkload),
            excludeFestivalWorkload: Boolean(enr.clusterPreferences?.excludeFestivalWorkload),
            excludeDailyWfhWorkload: Boolean(enr.clusterPreferences?.excludeDailyWfhWorkload),
            approvedAt: enr.clusterPreferences?.approvedAt || enr.clusterAssignedAt || null,
            approvedByName: enr.clusterPreferences?.approvedBy?.name || ''
          }
        : null;

      if (tier === 'B' && prefs) {
        approvedClusterBCount += 1;
        clusterBPercentCounts[prefs.workloadPercent] = (clusterBPercentCounts[prefs.workloadPercent] || 0) + 1;
        if (prefs.excludeSundayWorkload) clusterBExclusions.noSunday += 1;
        if (prefs.excludeFestivalWorkload) clusterBExclusions.noFestival += 1;
        if (prefs.excludeDailyWfhWorkload) clusterBExclusions.noDailyWfh += 1;
      }

      const pendingReq = pendingReqByStudentBatch.get(`${bIdStr}:${enr.studentId._id.toString()}`) || null;
      studentRows.push({
        enrollmentId: enr._id,
        _id: enr.studentId._id,
        name: enr.studentId.name,
        rollNumber: enr.studentId.rollNumber || '',
        email: enr.studentId.email || '',
        phone: enr.studentId.phone || '',
        profileImage: enr.studentId.profileImage || '/logo.png',
        isBlocked: Boolean(enr.studentId.isBlocked),
        batchId: enr.batchId,
        batchName: batchDoc?.batchName || '',
        mentorId: batchDoc?.mentorId?._id || null,
        mentorName: batchDoc?.mentorId?.name || 'Unassigned Mentor',
        clusterId: cIdStr,
        clusterName: cName,
        clusterColor: activeClusterDoc?.color || 'indigo',
        clusterTier: tier,
        workloadType: tier === 'B' ? 'flexible' : 'structured',
        clusterAssignedAt: enr.clusterAssignedAt || null,
        clusterPreferences: prefs,
        pendingRequest: pendingReq
      });
    }

    const enrichedClusters = clusters.map(c => {
      const bDoc = batchMetaMap.get(normalizeIdStr(c.batchId));
      const tier = resolveClusterTier(c);
      return {
        ...c,
        tier,
        workloadType: resolveEffectiveWorkloadType(c),
        batchName: bDoc?.batchName || '',
        mentorId: bDoc?.mentorId?._id || null,
        mentorName: bDoc?.mentorId?.name || 'Unassigned Mentor',
        studentCount: clusterCountMap.get(c._id.toString()) || 0
      };
    });

    const searchQ = String(search || '').trim().toLowerCase();
    const filteredStudents = studentRows.filter(st => {
      if (clusterFilter === 'A' && st.clusterTier !== 'A') return false;
      if (clusterFilter === 'B' && st.clusterTier !== 'B') return false;
      if (clusterFilter === 'unassigned' && st.clusterTier !== 'unassigned') return false;
      if (
        clusterFilter !== 'all' &&
        !['A', 'B', 'unassigned'].includes(clusterFilter) &&
        st.clusterId !== clusterFilter
      ) {
        return false;
      }
      if (!searchQ) return true;
      return (
        st.name.toLowerCase().includes(searchQ) ||
        st.rollNumber.toLowerCase().includes(searchQ) ||
        st.email.toLowerCase().includes(searchQ) ||
        st.batchName.toLowerCase().includes(searchQ) ||
        st.mentorName.toLowerCase().includes(searchQ) ||
        st.clusterName.toLowerCase().includes(searchQ)
      );
    });

    const enrichedApplications = requests
      .map(r => {
        const bDoc = batchMetaMap.get(normalizeIdStr(r.batchId));
        const targetTier = resolveClusterTier(r.targetClusterId || r.targetClusterNameSnapshot);
        return {
          ...r,
          targetTier,
          mentorId: bDoc?.mentorId?._id || null,
          mentorName: bDoc?.mentorId?.name || 'Unassigned Mentor'
        };
      })
      .filter(r => {
        if (clusterFilter === 'A' && r.targetTier !== 'A') return false;
        if (clusterFilter === 'B' && r.targetTier !== 'B') return false;
        if (
          clusterFilter !== 'all' &&
          !['A', 'B', 'unassigned'].includes(clusterFilter) &&
          normalizeIdStr(r.targetClusterId) !== clusterFilter
        ) {
          return false;
        }
        if (!searchQ) return true;
        return (
          (r.studentId?.name || '').toLowerCase().includes(searchQ) ||
          (r.studentId?.rollNumber || '').toLowerCase().includes(searchQ) ||
          (r.studentId?.email || '').toLowerCase().includes(searchQ) ||
          (r.batchId?.batchName || '').toLowerCase().includes(searchQ) ||
          (r.mentorName || '').toLowerCase().includes(searchQ) ||
          (r.targetClusterNameSnapshot || '').toLowerCase().includes(searchQ)
        );
      });

    res.status(200).json({
      success: true,
      batches: allAccessibleBatches.map(b => ({
        _id: b._id,
        batchName: b.batchName,
        status: b.status,
        mentorId: b.mentorId?._id || b.mentorId || null,
        mentorName: b.mentorId?.name || 'Unassigned Mentor'
      })),
      mentors: Array.from(mentorMap.values()),
      clusters: enrichedClusters,
      students: filteredStudents,
      applications: enrichedApplications,
      counts: {
        totalStudents: studentRows.length,
        clusterACount,
        clusterBCount,
        otherClusterCount,
        unassignedCount,
        pendingApplicationsCount: exactPendingCount,
        activeApplicationsCount: exactActiveCount,
        approvedClusterBCount,
        clusterBPercentCounts,
        clusterBExclusions
      }
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Update approved Cluster B workload preferences for an enrolled student
// @route   PUT /api/clusters/:clusterId/students/:studentId/preferences
// @access  Private (Mentor/Admin)
const updateStudentClusterPreferences = async (req, res) => {
  try {
    const cluster = await Cluster.findOne({ _id: req.params.clusterId, isDeleted: false }).lean();
    if (!cluster) {
      return res.status(404).json({ message: 'Cluster not found.' });
    }

    await validateBatchAccess(req, cluster.batchId);

    if (!isFlexibleClusterB(cluster)) {
      return res.status(400).json({
        message: 'Cluster A uses fixed structured workload and does not support custom workload preferences.'
      });
    }

    const { studentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(studentId)) {
      return res.status(400).json({ message: 'Invalid studentId.' });
    }

    const enrollment = await Enrollment.findOne({
      batchId: cluster.batchId,
      studentId,
      clusterId: cluster._id,
      status: 'approved'
    });
    if (!enrollment) {
      return res.status(404).json({ message: 'Student is not currently an approved member of this cluster.' });
    }

    const prefCheck = validateAndNormalizeClusterPreferences(req.body, cluster, { strict: true });
    if (!prefCheck.valid) {
      return res.status(400).json({ message: prefCheck.message });
    }

    const result = await syncStudentClusterAssignments({
      batchId: cluster.batchId,
      targetCluster: cluster,
      studentIds: [studentId],
      actorId: req.user._id,
      shiftReasonOverride: 'preference_update',
      preferencesOverride: prefCheck.preferences
    });

    res.status(200).json({
      success: true,
      message: `Updated Cluster B workload preferences for student in ${cluster.name}.`,
      preferences: prefCheck.preferences,
      updatedCount: result.updatedCount
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Get detailed application history & audit logs for an application / student-batch
// @route   GET /api/clusters/requests/:requestId/history
// @access  Private (Mentor/Admin)
const getClusterApplicationHistory = async (req, res) => {
  try {
    const requestDoc = await ClusterRequest.findById(req.params.requestId)
      .populate('studentId', 'name rollNumber email profileImage')
      .populate({
        path: 'batchId',
        select: 'batchName mentorId mentors clusterWorkloadCycleMode',
        populate: { path: 'mentorId', select: 'name email' }
      })
      .populate('fromClusterId', 'name color workloadType')
      .populate('targetClusterId', 'name color workloadType')
      .populate('reviewedBy', 'name role')
      .lean();

    if (!requestDoc) {
      return res.status(404).json({ message: 'Cluster application not found.' });
    }

    await validateBatchAccess(req, requestDoc.batchId?._id || requestDoc.batchId);

    const bId = requestDoc.batchId?._id || requestDoc.batchId;
    const sId = requestDoc.studentId?._id || requestDoc.studentId;

    const [applicationHistory, membershipHistory, enrollment] = await Promise.all([
      ClusterRequest.find({ batchId: bId, studentId: sId })
        .populate('fromClusterId', 'name color workloadType')
        .populate('targetClusterId', 'name color workloadType')
        .populate('reviewedBy', 'name role')
        .sort({ createdAt: -1 })
        .lean(),
      ClusterMembership.find({ batchId: bId, studentId: sId })
        .populate('clusterId', 'name color workloadType')
        .populate('changedBy', 'name role')
        .sort({ joinedAt: -1 })
        .lean(),
      Enrollment.findOne({ batchId: bId, studentId: sId, status: 'approved' })
        .populate('clusterId', 'name color workloadType')
        .populate('clusterPreferences.approvedBy', 'name role')
        .select('clusterId clusterNameSnapshot clusterAssignedAt clusterPreferences')
        .lean()
    ]);

    res.status(200).json({
      success: true,
      request: requestDoc,
      applicationHistory,
      membershipHistory,
      currentEnrollment: enrollment || null
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Instant Cluster A / Cluster B (+ custom options) switcher for isolated "SaRu AI - student" test accounts
// @route   POST /api/clusters/test-student/switch
// @access  Private (Test Student only)
const switchTestStudentCluster = async (req, res) => {
  try {
    if (!req.user?.isTestStudent) {
      return res.status(403).json({
        message: 'Instant cluster switching is restricted to SaRu AI - student test sessions.'
      });
    }

    const rawBatchId = req.body?.batchId || req.user?.testBatchId;
    if (!rawBatchId || !mongoose.Types.ObjectId.isValid(rawBatchId)) {
      return res.status(400).json({ message: 'Valid batchId is required.' });
    }

    const enrollment = await Enrollment.findOne({
      studentId: req.user._id,
      batchId: rawBatchId,
      status: 'approved'
    })
      .select('_id batchId clusterId clusterNameSnapshot clusterPreferences')
      .lean();

    if (!enrollment) {
      return res.status(403).json({ message: 'Test student is not enrolled in this batch.' });
    }

    const targetTier = String(req.body?.clusterTier || req.body?.tier || 'A').trim().toUpperCase();
    if (!['A', 'B'].includes(targetTier)) {
      return res.status(400).json({ message: 'clusterTier must be "A" or "B".' });
    }

    const activeClusters = await Cluster.find({ batchId: rawBatchId, isDeleted: false })
      .sort({ createdAt: 1 })
      .lean();
    const targetCluster = activeClusters.find((c) => resolveClusterTier(c) === targetTier) || null;
    if (!targetCluster) {
      return res.status(404).json({
        message: `Cluster ${targetTier} is not configured on this batch yet.`
      });
    }

    let normalizedPrefs = { ...DEFAULT_CLUSTER_PREFERENCES };
    if (isFlexibleClusterB(targetCluster)) {
      const check = validateAndNormalizeClusterPreferences(req.body?.preferences || {}, targetCluster, {
        strict: false
      });
      if (check.valid && check.preferences) {
        normalizedPrefs = check.preferences;
      }
    }

    const todayStr = getISTDateStr(new Date());
    const syncRes = await syncStudentClusterAssignments({
      batchId: rawBatchId,
      targetCluster,
      studentIds: [req.user._id],
      actorId: req.user._id,
      shiftReasonOverride: targetTier === 'A' ? 'reset' : 'preference_update',
      preferencesOverride: isFlexibleClusterB(targetCluster) ? normalizedPrefs : null,
      effectiveFromDateStrOverride: isFlexibleClusterB(targetCluster) ? todayStr : '',
      extraEventPayload: { testStudentSwitch: true, clusterTier: targetTier }
    });

    res.status(200).json({
      success: true,
      batchId: rawBatchId,
      clusterTier: targetTier,
      updatedCount: syncRes.updatedCount,
      cluster: {
        _id: targetCluster._id,
        name: targetCluster.name,
        color: targetCluster.color || 'indigo',
        workloadType: resolveEffectiveWorkloadType(targetCluster)
      },
      preferences: isFlexibleClusterB(targetCluster) ? normalizedPrefs : { ...DEFAULT_CLUSTER_PREFERENCES }
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

module.exports = {
  getClustersByBatch,
  createCluster,
  updateCluster,
  addOrShiftStudentsToCluster,
  removeStudentFromCluster,
  resetBatchStudentClusters,
  getStudentClusterHistory,
  deleteCluster,
  syncStudentClusterAssignments,
  ensureDefaultClusterAForBatch,
  getAvailableClustersForStudent,
  createClusterRequest,
  cancelClusterRequest,
  getClusterRequestsForMentor,
  approveClusterRequest,
  rejectClusterRequest,
  bulkReviewClusterRequests,
  getClusterManagementOverview,
  updateStudentClusterPreferences,
  getClusterApplicationHistory,
  switchTestStudentCluster
};
