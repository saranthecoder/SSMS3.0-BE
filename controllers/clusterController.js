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
  evaluateMonthlyShiftEligibility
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
  targetCluster, // Cluster doc or null (when removing)
  studentIds = [],
  actorId,
  shiftReasonOverride = null
}) => {
  const uniqueIds = Array.from(new Set(studentIds.map(id => normalizeIdStr(id)).filter(id => mongoose.Types.ObjectId.isValid(id))));
  if (uniqueIds.length === 0) return { updatedCount: 0, affectedStudentIds: [] };

  const now = new Date();
  const todayStr = getISTDateStr(now);
  const targetClusterId = targetCluster ? targetCluster._id : null;
  const targetClusterIdStr = targetClusterId ? targetClusterId.toString() : '';
  const targetName = targetCluster ? targetCluster.name : '';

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
    if (currentClusterStr === targetClusterIdStr) {
      // Already in the requested state
      continue;
    }

    affectedStudentIds.push(enr.studentId);
    if (currentClusterStr) oldClusterIds.add(currentClusterStr);

    const openMem = openByStudent.get(sIdStr);
    if (openMem) {
      toCloseMembershipIds.push(openMem._id);
    }

    if (targetClusterId) {
      const reason = shiftReasonOverride || (openMem || currentClusterStr ? 'shifted' : 'assigned');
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
        shiftReason: reason,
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
            clusterAssignedAt: targetClusterId ? now : null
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

  emitClusterUpdates(batchId, affectedStudentIds, {
    targetClusterId: targetClusterIdStr || null
  });

  return { updatedCount: affectedStudentIds.length, affectedStudentIds };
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
    const cluster = await Cluster.create({
      batchId: batch._id,
      name: trimmedName,
      description: (description || '').trim(),
      color: chosenColor,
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

    const result = await syncStudentClusterAssignments({
      batchId: cluster.batchId,
      targetCluster: cluster,
      studentIds: rawIds,
      actorId: req.user._id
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
      .populate('clusterId', 'name color isDeleted')
      .populate('batchId', 'batchName')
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

    const enrollments = await Enrollment.find(enrollmentQuery)
      .populate('batchId', 'batchName description status')
      .populate('clusterId', 'name description color isDeleted')
      .lean();

    const validEnrollments = enrollments.filter(e => e.batchId && e.batchId._id);
    if (validEnrollments.length === 0) {
      return res.status(200).json({ success: true, batches: [], requests: [] });
    }

    const batchIds = validEnrollments.map(e => e.batchId._id);
    const monthKey = getISTMonthKey(new Date());

    const [clusters, approvedCountsAgg, memberships, allRequests] = await Promise.all([
      Cluster.find({ batchId: { $in: batchIds }, isDeleted: false })
        .select('batchId name description color')
        .sort({ createdAt: 1 })
        .lean(),
      Enrollment.aggregate([
        { $match: { batchId: { $in: batchIds }, status: 'approved', clusterId: { $ne: null } } },
        { $group: { _id: { batchId: '$batchId', clusterId: '$clusterId' }, count: { $sum: 1 } } }
      ]),
      ClusterMembership.find({ studentId: req.user._id, batchId: { $in: batchIds } })
        .select('batchId clusterId joinedAt joinedDateStr shiftReason')
        .lean(),
      ClusterRequest.find({ studentId: req.user._id, batchId: { $in: batchIds } })
        .populate('fromClusterId', 'name color')
        .populate('targetClusterId', 'name color')
        .populate('batchId', 'batchName')
        .populate('reviewedBy', 'name')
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
          studentCount: countMap.get(`${bIdStr}:${c._id.toString()}`) || 0
        }));

      const curClusterDoc = enr.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted
        ? enr.clusterId
        : null;
      const batchRequests = allRequests.filter(r => normalizeIdStr(r.batchId) === bIdStr);
      const pendingRequests = batchRequests.filter(r => r.status === 'pending');
      const approvedShiftRequests = batchRequests.filter(r => r.status === 'approved' && r.requestType === 'shift');
      const batchMemberships = memberships.filter(m => normalizeIdStr(m.batchId) === bIdStr);

      const shiftEligibility = evaluateMonthlyShiftEligibility({
        memberships: batchMemberships,
        approvedShiftRequests,
        pendingRequests
      });

      return {
        batchId: enr.batchId._id,
        batchName: enr.batchId.batchName,
        batchStatus: enr.batchId.status,
        currentCluster: curClusterDoc
          ? { _id: curClusterDoc._id, name: curClusterDoc.name, color: curClusterDoc.color || 'indigo', description: curClusterDoc.description || '' }
          : (enr.clusterNameSnapshot
              ? { _id: enr.clusterId || null, name: enr.clusterNameSnapshot, color: 'indigo', description: '' }
              : null),
        clusters: batchClusters,
        pendingRequest: pendingRequests[0] || null,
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

    const { batchId, targetClusterId, reason = '' } = req.body;
    if (!batchId || !mongoose.Types.ObjectId.isValid(batchId)) {
      return res.status(400).json({ message: 'Valid batchId is required.' });
    }
    if (!targetClusterId || !mongoose.Types.ObjectId.isValid(targetClusterId)) {
      return res.status(400).json({ message: 'Valid targetClusterId is required.' });
    }

    const [batch, enrollment, targetCluster] = await Promise.all([
      Batch.findById(batchId).select('batchName mentorId mentors status endDate').lean(),
      Enrollment.findOne({ batchId, studentId: req.user._id, status: 'approved' }).populate('clusterId', 'name isDeleted'),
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

    if (currentClusterIdStr && currentClusterIdStr === targetCluster._id.toString()) {
      return res.status(400).json({ message: `You are already a member of ${targetCluster.name}.` });
    }

    const requestType = currentClusterIdStr ? 'shift' : 'join';
    const monthKey = getISTMonthKey(new Date());

    const [pendingRequests, approvedShiftRequests, memberships] = await Promise.all([
      ClusterRequest.find({ batchId, studentId: req.user._id, status: 'pending' }).lean(),
      requestType === 'shift'
        ? ClusterRequest.find({ batchId, studentId: req.user._id, requestType: 'shift', status: 'approved' })
            .select('requestType status requestMonthKey reviewedAt')
            .lean()
        : Promise.resolve([]),
      requestType === 'shift'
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

    if (requestType === 'shift') {
      const eligibility = evaluateMonthlyShiftEligibility({
        memberships,
        approvedShiftRequests,
        pendingRequests
      });
      if (!eligibility.canSubmitShift) {
        return res.status(429).json({
          message: `Monthly cluster shift limit reached (1 shift per month). Your next shift request unlocks on ${eligibility.nextEligibleDate}.`
        });
      }
    }

    const requestDoc = await ClusterRequest.create({
      batchId,
      studentId: req.user._id,
      enrollmentId: enrollment._id,
      requestType,
      fromClusterId: currentClusterId || null,
      fromClusterNameSnapshot: currentClusterName,
      targetClusterId: targetCluster._id,
      targetClusterNameSnapshot: targetCluster.name,
      reason: typeof reason === 'string' ? reason.trim().slice(0, 300) : '',
      status: 'pending',
      requestMonthKey: monthKey
    });

    const populated = await ClusterRequest.findById(requestDoc._id)
      .populate('studentId', 'name rollNumber email profileImage')
      .populate('batchId', 'batchName')
      .populate('fromClusterId', 'name color')
      .populate('targetClusterId', 'name color')
      .lean();

    emitClusterRequestEvent('cluster_request_created', batch, req.user._id, {
      batchId: normalizeIdStr(batchId),
      request: populated
    });

    res.status(201).json({
      success: true,
      message: requestType === 'shift'
        ? `Cluster shift request (${currentClusterName} → ${targetCluster.name}) sent to mentor.`
        : `Cluster join request (${targetCluster.name}) sent to mentor.`,
      request: populated
    });
  } catch (error) {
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

// @desc    Mentor/Admin lists student cluster join & shift requests
// @route   GET /api/clusters/requests?batchId=...&status=...
// @access  Private (Mentor/Admin)
const getClusterRequestsForMentor = async (req, res) => {
  try {
    const { batchId, status = 'pending' } = req.query;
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
      .populate('batchId', 'batchName')
      .populate('fromClusterId', 'name color isDeleted')
      .populate('targetClusterId', 'name color isDeleted')
      .populate('reviewedBy', 'name')
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();

    const studentIds = Array.from(new Set(requests.map(r => normalizeIdStr(r.studentId)).filter(Boolean)));
    const batchIds = Array.from(new Set(requests.map(r => normalizeIdStr(r.batchId)).filter(Boolean)));
    const monthKey = getISTMonthKey(new Date());

    const [approvedShifts, memberships] = studentIds.length > 0
      ? await Promise.all([
          ClusterRequest.find({
            studentId: { $in: studentIds },
            batchId: { $in: batchIds },
            requestType: 'shift',
            status: 'approved',
            requestMonthKey: monthKey
          }).select('studentId batchId requestType status requestMonthKey').lean(),
          ClusterMembership.find({
            studentId: { $in: studentIds },
            batchId: { $in: batchIds },
            shiftReason: 'shifted'
          }).select('studentId batchId shiftReason joinedAt joinedDateStr').lean()
        ])
      : [[], []];

    const enriched = requests.map(r => {
      const sId = normalizeIdStr(r.studentId);
      const bId = normalizeIdStr(r.batchId);
      const elig = evaluateMonthlyShiftEligibility({
        memberships: memberships.filter(m => normalizeIdStr(m.studentId) === sId && normalizeIdStr(m.batchId) === bId),
        approvedShiftRequests: approvedShifts.filter(a => normalizeIdStr(a.studentId) === sId && normalizeIdStr(a.batchId) === bId),
        pendingRequests: []
      });
      return {
        ...r,
        monthlyShiftStatus: elig
      };
    });

    res.status(200).json({ success: true, requests: enriched, monthKey });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Mentor/Admin approves a student cluster join or shift request (preserving all student history)
// @route   PUT /api/clusters/requests/:requestId/approve
// @access  Private (Mentor/Admin)
const approveClusterRequest = async (req, res) => {
  try {
    const requestDoc = await ClusterRequest.findById(req.params.requestId);
    if (!requestDoc) {
      return res.status(404).json({ message: 'Cluster request not found.' });
    }

    const batch = await validateBatchAccess(req, requestDoc.batchId);

    if (requestDoc.status !== 'pending') {
      return res.status(400).json({ message: `This request has already been ${requestDoc.status}.` });
    }

    const targetCluster = await Cluster.findOne({
      _id: requestDoc.targetClusterId,
      batchId: requestDoc.batchId,
      isDeleted: false
    }).lean();
    if (!targetCluster) {
      return res.status(404).json({ message: 'Target cluster no longer exists or was deleted.' });
    }

    if (requestDoc.requestType === 'shift') {
      const monthKey = getISTMonthKey(new Date());
      const [approvedShiftRequests, memberships] = await Promise.all([
        ClusterRequest.find({
          _id: { $ne: requestDoc._id },
          batchId: requestDoc.batchId,
          studentId: requestDoc.studentId,
          requestType: 'shift',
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
          message: `Cannot approve shift: student has already used their 1 cluster shift for ${monthKey}. Next shift unlocks on ${eligibility.nextEligibleDate}.`
        });
      }
    }

    await syncStudentClusterAssignments({
      batchId: requestDoc.batchId,
      targetCluster,
      studentIds: [requestDoc.studentId],
      actorId: req.user._id,
      shiftReasonOverride: requestDoc.requestType === 'join' ? 'assigned' : 'shifted'
    });

    requestDoc.status = 'approved';
    requestDoc.reviewedBy = req.user._id;
    requestDoc.reviewedAt = new Date();
    requestDoc.reviewNote = typeof req.body?.reviewNote === 'string' ? req.body.reviewNote.trim().slice(0, 300) : '';
    requestDoc.requestMonthKey = getISTMonthKey(new Date());
    await requestDoc.save();

    const populated = await ClusterRequest.findById(requestDoc._id)
      .populate('studentId', 'name rollNumber email profileImage')
      .populate('batchId', 'batchName')
      .populate('fromClusterId', 'name color')
      .populate('targetClusterId', 'name color')
      .populate('reviewedBy', 'name')
      .lean();

    emitClusterRequestEvent('cluster_request_resolved', batch, requestDoc.studentId, {
      batchId: requestDoc.batchId.toString(),
      request: populated,
      status: 'approved'
    });

    res.status(200).json({
      success: true,
      message: requestDoc.requestType === 'shift'
        ? `Approved shift to ${targetCluster.name}. All prior attendance, tasks & grades preserved.`
        : `Approved joining ${targetCluster.name}.`,
      request: populated
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Mentor/Admin rejects a student cluster join or shift request
// @route   PUT /api/clusters/requests/:requestId/reject
// @access  Private (Mentor/Admin)
const rejectClusterRequest = async (req, res) => {
  try {
    const requestDoc = await ClusterRequest.findById(req.params.requestId);
    if (!requestDoc) {
      return res.status(404).json({ message: 'Cluster request not found.' });
    }

    const batch = await validateBatchAccess(req, requestDoc.batchId);

    if (requestDoc.status !== 'pending') {
      return res.status(400).json({ message: `This request has already been ${requestDoc.status}.` });
    }

    requestDoc.status = 'rejected';
    requestDoc.reviewedBy = req.user._id;
    requestDoc.reviewedAt = new Date();
    requestDoc.reviewNote = typeof req.body?.reviewNote === 'string' ? req.body.reviewNote.trim().slice(0, 300) : '';
    await requestDoc.save();

    const populated = await ClusterRequest.findById(requestDoc._id)
      .populate('studentId', 'name rollNumber email profileImage')
      .populate('batchId', 'batchName')
      .populate('fromClusterId', 'name color')
      .populate('targetClusterId', 'name color')
      .populate('reviewedBy', 'name')
      .lean();

    emitClusterRequestEvent('cluster_request_resolved', batch, requestDoc.studentId, {
      batchId: requestDoc.batchId.toString(),
      request: populated,
      status: 'rejected'
    });

    res.status(200).json({
      success: true,
      message: 'Cluster request rejected.',
      request: populated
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
  getStudentClusterHistory,
  deleteCluster,
  syncStudentClusterAssignments,
  getAvailableClustersForStudent,
  createClusterRequest,
  cancelClusterRequest,
  getClusterRequestsForMentor,
  approveClusterRequest,
  rejectClusterRequest
};
