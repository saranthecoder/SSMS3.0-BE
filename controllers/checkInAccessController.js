const CheckInAccess = require('../models/CheckInAccess');
const Leave = require('../models/Leave');
const {
  getISTDateStr,
  getPreviousDayISTDateStr,
  getISTDayStartUTC,
  evaluateBatchEligibility
} = require('../utils/checkinEligibility');
const {
  normalizeHHmm,
  getISTTimeStr,
  resolveAutoScheduleTargetIds
} = require('../utils/autoWfhScheduler');
const { buildClusterKey, normalizeIdStr, attachClusterStudentCounts } = require('../utils/clusterHelper');

const resolveClusterSnapshotMap = async (batchId, studentIds = []) => {
  const Enrollment = require('../models/Enrollment');
  const query = { batchId, status: 'approved' };
  if (studentIds.length > 0) {
    query.studentId = { $in: studentIds };
  }
  const enrollments = await Enrollment.find(query)
    .populate('clusterId', 'name color isDeleted')
    .select('studentId clusterId clusterNameSnapshot')
    .lean();

  const map = new Map();
  for (const enr of enrollments) {
    const sIdStr = normalizeIdStr(enr.studentId);
    if (!sIdStr) continue;
    const cDoc = enr.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted ? enr.clusterId : null;
    map.set(sIdStr, {
      clusterId: cDoc ? cDoc._id : (enr.clusterId && typeof enr.clusterId !== 'object' ? enr.clusterId : null),
      clusterName: cDoc ? cDoc.name : (enr.clusterNameSnapshot || ''),
      clusterColor: cDoc ? cDoc.color : 'indigo'
    });
  }
  return map;
};

// Helper: Automatically grant scheduled WFH access to all eligible/cohort students of a batch (or specific cluster)
const triggerAutoWfhGrant = async (batchId, dateStr = getISTDateStr(), clusterId = null) => {
  try {
    const DailyWorkload = require('../models/DailyWorkload');
    const Enrollment = require('../models/Enrollment');
    const Attendance = require('../models/Attendance');

    const clusterKey = buildClusterKey(clusterId);
    const dw = await DailyWorkload.findOne({ batchId, clusterKey, dateStr });
    if (!dw || !dw.autoWfhEnabled) return false;

    const effWfhMin = dw.wfhMinHours || 3;
    const effWfhMax = dw.wfhMaxHours || 10;
    const effOnsiteMin = dw.onsiteMinHours || 2;
    const effOnsiteMax = dw.onsiteMaxHours || 10;

    // Resolve enrolled students belonging strictly to this cluster (or non-cluster-specific batch cohort)
    const enrollmentQuery = { batchId, status: 'approved' };
    if (clusterKey !== 'batch') {
      enrollmentQuery.clusterId = dw.clusterId || clusterId;
    }
    const enrollments = await Enrollment.find(enrollmentQuery)
      .populate('clusterId', 'name isDeleted')
      .select('studentId clusterId clusterNameSnapshot')
      .lean();

    // If running batch-wide fallback, avoid overwriting students whose cluster already has its own DailyWorkload today
    let scopedEnrollments = enrollments;
    if (clusterKey === 'batch') {
      const clusterWorkloadsToday = await DailyWorkload.find({
        batchId,
        dateStr,
        clusterKey: { $ne: 'batch' }
      }).select('clusterKey').lean();
      const dedicatedClusterKeys = new Set(clusterWorkloadsToday.map(w => w.clusterKey));
      if (dedicatedClusterKeys.size > 0) {
        scopedEnrollments = enrollments.filter(e => !dedicatedClusterKeys.has(normalizeIdStr(e.clusterId)));
      }
    }

    const scopedStudentIdSet = new Set(scopedEnrollments.map(e => e.studentId.toString()));
    const existingGrants = await CheckInAccess.find({
      batchId,
      dateStr,
      ...(clusterKey !== 'batch' ? { studentId: { $in: Array.from(scopedStudentIdSet) } } : {})
    }).select('studentId').lean();

    const filteredExistingIds = clusterKey === 'batch'
      ? existingGrants.map(g => g.studentId).filter(id => scopedStudentIdSet.has(id.toString()))
      : existingGrants.map(g => g.studentId);

    const studentIds = resolveAutoScheduleTargetIds({
      restrictedToGranted: Boolean(dw.restrictedToGranted),
      activatedStudentIds: dw.activatedStudentIds || [],
      currentGrantedIds: filteredExistingIds,
      approvedStudentIds: dw.restrictedToGranted ? [] : scopedEnrollments.map(e => e.studentId)
    });

    // Guard against permanently locking autoWfhGranted=true if no target students exist yet
    if (studentIds.length === 0) {
      return false;
    }

    // Mark DailyWorkload as wfhAllocated: true and autoWfhGranted: true
    dw.wfhAllocated = true;
    dw.autoWfhGranted = true;
    await dw.save();

    const clusterSnapMap = await resolveClusterSnapshotMap(batchId, studentIds);

    for (const sId of studentIds) {
      const snap = clusterSnapMap.get(sId.toString());
      const accessSet = {
        accessType: 'wfh',
        workHours: effWfhMin,
        minHours: effWfhMin,
        maxHours: effWfhMax,
        onsiteMinHours: effOnsiteMin,
        onsiteMaxHours: effOnsiteMax,
        wfhMinHours: effWfhMin,
        wfhMaxHours: effWfhMax,
        onsiteAllocated: Boolean(dw.onsiteAllocated),
        wfhAllocated: true,
        clusterId: snap?.clusterId || dw.clusterId || null,
        clusterNameSnapshot: snap?.clusterName || ''
      };
      if (dw.updatedBy) {
        accessSet.grantedBy = dw.updatedBy;
      }

      await CheckInAccess.findOneAndUpdate(
        { studentId: sId, batchId, dateStr },
        { $set: accessSet },
        { upsert: true }
      );

      const att = await Attendance.findOne({ studentId: sId, dateStr });
      if (att) {
        if (att.isActive && att.accessType !== 'wfh') {
          const { evaluateAttendanceRecord } = require('./attendanceController');
          const prevElapsed = att.lastCheckInTime
            ? Math.max(0, Math.floor((Date.now() - new Date(att.lastCheckInTime).getTime()) / 1000))
            : 0;
          att.isActive = false;
          att.checkOutTime = Date.now();
          evaluateAttendanceRecord(att, prevElapsed);
        }
        att.wfhAllocated = true;
        att.wfhMinHours = effWfhMin;
        att.wfhMaxHours = effWfhMax;
        if (!att.clusterId && (snap?.clusterId || dw.clusterId)) {
          att.clusterId = snap?.clusterId || dw.clusterId || null;
          att.clusterNameSnapshot = snap?.clusterName || '';
        }
        await att.save();
      }
    }

    try {
      const { invalidateStudentAnalyticsCache } = require('./analyticsController');
      studentIds.forEach(sId => invalidateStudentAnalyticsCache(sId));
    } catch {}

    try {
      const { emitToUser, emitToBatch } = require('../sockets/socketHandlers');
      const socketPayload = {
        hasAccess: true,
        batchId: batchId.toString(),
        clusterId: dw.clusterId ? dw.clusterId.toString() : null,
        accessType: 'wfh',
        workHours: effWfhMin,
        minHours: effWfhMin,
        maxHours: effWfhMax,
        autoScheduled: true
      };
      emitToBatch(batchId.toString(), 'checkin-access-updated', socketPayload);
      emitToBatch(batchId.toString(), 'checkin_access_updated', socketPayload);
      emitToBatch(batchId.toString(), 'attendance_policy_updated', {
        batchId: batchId.toString(),
        clusterId: dw.clusterId ? dw.clusterId.toString() : null
      });
      studentIds.forEach(sId => {
        emitToUser(sId.toString(), 'checkin-access-updated', socketPayload);
      });
    } catch (socketErr) {}

    return true;
  } catch (err) {
    console.error('Error triggering auto WFH grant:', err);
    return false;
  }
};

// Helper: Automatically check out active On-Site students and revoke On-Site check-in access
const triggerAutoOnsiteCheckoutAndRevoke = async (batchId, dateStr = getISTDateStr(), clusterId = null) => {
  try {
    const DailyWorkload = require('../models/DailyWorkload');
    const Enrollment = require('../models/Enrollment');
    const Attendance = require('../models/Attendance');
    const { evaluateAttendanceRecord } = require('./attendanceController');

    const clusterKey = buildClusterKey(clusterId);
    const dw = await DailyWorkload.findOne({ batchId, clusterKey, dateStr });
    if (!dw || !dw.autoOnsiteCheckoutEnabled) return false;

    const enrollmentQuery = { batchId, status: 'approved' };
    if (clusterKey !== 'batch') {
      enrollmentQuery.clusterId = dw.clusterId || clusterId;
    }
    const enrollments = await Enrollment.find(enrollmentQuery).select('studentId clusterId').lean();

    let scopedEnrollments = enrollments;
    if (clusterKey === 'batch') {
      const clusterWorkloadsToday = await DailyWorkload.find({
        batchId,
        dateStr,
        clusterKey: { $ne: 'batch' }
      }).select('clusterKey').lean();
      const dedicatedClusterKeys = new Set(clusterWorkloadsToday.map(w => w.clusterKey));
      if (dedicatedClusterKeys.size > 0) {
        scopedEnrollments = enrollments.filter(e => !dedicatedClusterKeys.has(normalizeIdStr(e.clusterId)));
      }
    }

    const scopedStudentIdSet = new Set(scopedEnrollments.map(e => e.studentId.toString()));
    const existingGrants = await CheckInAccess.find({
      batchId,
      dateStr,
      ...(clusterKey !== 'batch' ? { studentId: { $in: Array.from(scopedStudentIdSet) } } : {})
    }).select('studentId').lean();

    const filteredExistingIds = clusterKey === 'batch'
      ? existingGrants.map(g => g.studentId).filter(id => scopedStudentIdSet.has(id.toString()))
      : existingGrants.map(g => g.studentId);

    const studentIds = resolveAutoScheduleTargetIds({
      restrictedToGranted: Boolean(dw.restrictedToGranted),
      activatedStudentIds: dw.activatedStudentIds || [],
      currentGrantedIds: filteredExistingIds,
      approvedStudentIds: dw.restrictedToGranted ? [] : scopedEnrollments.map(e => e.studentId)
    });

    // Mark DailyWorkload as autoOnsiteCheckoutDone: true (preserving activatedStudentIds for later Auto-WFH)
    dw.autoOnsiteCheckoutDone = true;
    await dw.save();

    if (studentIds.length > 0) {
      // 1. Auto-checkout all active On-Site sessions for these students today
      const activeOnsiteRecords = await Attendance.find({
        studentId: { $in: studentIds },
        dateStr,
        isActive: true,
        accessType: { $ne: 'wfh' }
      });

      for (const record of activeOnsiteRecords) {
        const nowTime = new Date();
        const lastCheckIn = new Date(record.lastCheckInTime);
        const durationMs = Math.max(0, nowTime.getTime() - lastCheckIn.getTime());
        const elapsedSec = Math.floor(durationMs / 1000);

        record.checkOutTime = nowTime;
        record.isActive = false;

        evaluateAttendanceRecord(record, elapsedSec);
        await record.save();
      }

      // 2. Remove On-Site check-in access for these students for today
      await CheckInAccess.deleteMany({
        studentId: { $in: studentIds },
        batchId,
        dateStr,
        accessType: { $ne: 'wfh' }
      });

      try {
        const { invalidateStudentAnalyticsCache } = require('./analyticsController');
        studentIds.forEach(sId => invalidateStudentAnalyticsCache(sId));
      } catch {}
    }

    try {
      const { emitToUser, emitToBatch } = require('../sockets/socketHandlers');
      const socketPayload = {
        hasAccess: false,
        batchId: batchId.toString(),
        clusterId: dw.clusterId ? dw.clusterId.toString() : null,
        accessType: 'none',
        autoOnsiteCheckout: true
      };
      emitToBatch(batchId.toString(), 'checkin-access-updated', socketPayload);
      emitToBatch(batchId.toString(), 'checkin_access_updated', socketPayload);
      emitToBatch(batchId.toString(), 'attendance_updated', {
        batchId: batchId.toString(),
        clusterId: dw.clusterId ? dw.clusterId.toString() : null,
        autoOnsiteCheckout: true
      });
      studentIds.forEach(sId => {
        emitToUser(sId.toString(), 'checkin-access-updated', socketPayload);
      });
    } catch (socketErr) {}

    return true;
  } catch (err) {
    console.error('Error triggering auto On-Site checkout & revoke:', err);
    return false;
  }
};

// @desc    Grant check-in access to students for today (batch/cluster-wise)
// @route   POST /api/checkin-access/grant
// @access  Private (Admin/Mentor)
const grantAccess = async (req, res) => {
  try {
    const { studentIds, accessType, batchId, clusterId, workHours, minHours, maxHours } = req.body;

    if (!batchId) {
      return res.status(400).json({ message: 'batchId is required for batch-wise authorization.' });
    }

    if (!studentIds || !Array.isArray(studentIds) || studentIds.length === 0) {
      return res.status(400).json({ message: 'studentIds array is required.' });
    }

    const type = accessType || 'on-site';
    if (!['on-site', 'wfh'].includes(type)) {
      return res.status(400).json({ message: 'Invalid accessType. Must be on-site or wfh.' });
    }

    const dateStr = getISTDateStr();

    // Check for approved leaves for the requested students today
    const approvedLeaves = await Leave.find({
      studentId: { $in: studentIds },
      status: 'approved',
      $or: [
        { startDate: dateStr },
        {
          leaveType: 'multiple_days',
          startDate: { $lte: dateStr },
          endDate: { $gte: dateStr }
        }
      ]
    }).lean();

    const leaveStudentIds = new Set(approvedLeaves.map(l => l.studentId.toString()));
    let targetStudentIds = studentIds;

    // Students on approved leave are restricted from on-site check-in; only WFH can be allocated
    if (type === 'on-site' && leaveStudentIds.size > 0) {
      if (studentIds.length === 1) {
        return res.status(400).json({
          message: 'Student is on approved leave today. On-site access is not allowed; only WFH access can be allocated.'
        });
      }
      targetStudentIds = studentIds.filter(id => !leaveStudentIds.has(id.toString()));
      if (targetStudentIds.length === 0) {
        return res.status(400).json({
          message: 'All selected students are on approved leave today. Only WFH access can be allocated to students on leave.'
        });
      }
    }

    const effWorkHours = (workHours !== undefined && workHours !== null && workHours !== '')
      ? Number(workHours)
      : 4;
    const effMinHours = (minHours !== undefined && minHours !== null && minHours !== '')
      ? Number(minHours)
      : effWorkHours;
    const effMaxHours = (maxHours !== undefined && maxHours !== null && maxHours !== '')
      ? Number(maxHours)
      : 10;

    const isWfh = (type === 'wfh');
    const DailyWorkload = require('../models/DailyWorkload');
    await DailyWorkload.ensureClusterIndexes();

    const clusterSnapMap = await resolveClusterSnapshotMap(batchId, targetStudentIds);

    // Group granted students by their cluster key (or explicit clusterId if passed)
    const explicitKey = clusterId ? buildClusterKey(clusterId) : null;
    const respectClusterWorkloads = Boolean(req.body.respectClusterWorkloads) && !explicitKey;
    const studentIdsByKey = new Map();
    for (const sId of targetStudentIds) {
      const snap = clusterSnapMap.get(sId.toString());
      const cKey = explicitKey || buildClusterKey(snap?.clusterId);
      if (!studentIdsByKey.has(cKey)) studentIdsByKey.set(cKey, []);
      studentIdsByKey.get(cKey).push(sId);
    }

    const existingWlByKey = new Map();
    if (respectClusterWorkloads) {
      const existingDws = await DailyWorkload.find({ batchId, dateStr }).lean();
      for (const dw of existingDws) {
        existingWlByKey.set(dw.clusterKey || buildClusterKey(dw.clusterId), dw);
      }
    }

    const batchFallbackWl = existingWlByKey.get('batch') || null;
    const resolvedHoursByKey = new Map();
    const dailyWlByKey = new Map();

    for (const [cKey, ids] of studentIdsByKey.entries()) {
      const cObjId = cKey === 'batch' ? null : cKey;
      const savedWl = respectClusterWorkloads ? (existingWlByKey.get(cKey) || batchFallbackWl) : null;
      const keyMin = savedWl
        ? (isWfh ? (savedWl.wfhMinHours ?? effMinHours) : (savedWl.onsiteMinHours ?? effMinHours))
        : effMinHours;
      const keyMax = savedWl
        ? (isWfh ? (savedWl.wfhMaxHours ?? effMaxHours) : (savedWl.onsiteMaxHours ?? effMaxHours))
        : effMaxHours;
      resolvedHoursByKey.set(cKey, { min: keyMin, max: keyMax });

      const keyWlUpdate = { updatedBy: req.user._id, clusterId: cObjId, clusterKey: cKey };
      if (isWfh) {
        keyWlUpdate.wfhAllocated = true;
        keyWlUpdate.wfhMinHours = keyMin;
        keyWlUpdate.wfhMaxHours = keyMax;
      } else {
        keyWlUpdate.onsiteAllocated = true;
        keyWlUpdate.onsiteMinHours = keyMin;
        keyWlUpdate.onsiteMaxHours = keyMax;
      }

      const wl = await DailyWorkload.findOneAndUpdate(
        { batchId, clusterKey: cKey, dateStr },
        {
          $set: keyWlUpdate,
          $addToSet: { activatedStudentIds: { $each: ids } }
        },
        { upsert: true, returnDocument: 'after' }
      );
      dailyWlByKey.set(cKey, wl);
    }

    const promises = targetStudentIds.map(studentId => {
      const snap = clusterSnapMap.get(studentId.toString());
      const cKey = explicitKey || buildClusterKey(snap?.clusterId);
      const { min: keyMin, max: keyMax } = resolvedHoursByKey.get(cKey) || { min: effMinHours, max: effMaxHours };
      const updateData = {
        accessType: type,
        grantedBy: req.user._id,
        workHours: keyMin,
        minHours: keyMin,
        maxHours: keyMax,
        clusterId: snap?.clusterId || null,
        clusterNameSnapshot: snap?.clusterName || ''
      };
      if (isWfh) {
        updateData.wfhAllocated = true;
        updateData.wfhMinHours = keyMin;
        updateData.wfhMaxHours = keyMax;
      } else {
        updateData.onsiteAllocated = true;
        updateData.onsiteMinHours = keyMin;
        updateData.onsiteMaxHours = keyMax;
      }
      return CheckInAccess.findOneAndUpdate(
        { studentId, batchId, dateStr },
        { $set: updateData },
        { upsert: true, returnDocument: 'after' }
      );
    });

    await Promise.all(promises);

    // Keep today's attendance records synchronized with newly granted hours and accessType
    try {
      const Attendance = require('../models/Attendance');
      const { evaluateAttendanceRecord } = require('./attendanceController');
      const todayAttendances = await Attendance.find({
        studentId: { $in: targetStudentIds },
        dateStr
      });

      for (const att of todayAttendances) {
        if (att.isActive && att.accessType && att.accessType !== type) {
          const prevElapsed = att.lastCheckInTime
            ? Math.max(0, Math.floor((Date.now() - new Date(att.lastCheckInTime).getTime()) / 1000))
            : 0;
          att.isActive = false;
          att.checkOutTime = Date.now();
          evaluateAttendanceRecord(att, prevElapsed);
        }

        const snap = clusterSnapMap.get(att.studentId.toString());
        const cKey = explicitKey || buildClusterKey(snap?.clusterId);
        const dailyWl = dailyWlByKey.get(cKey);
        const { min: keyMin, max: keyMax } = resolvedHoursByKey.get(cKey) || { min: effMinHours, max: effMaxHours };

        att.workHours = keyMin;
        att.minRequiredHours = keyMin;
        att.maxValidHours = keyMax;
        att.accessType = type;
        if (snap) {
          att.clusterId = snap.clusterId;
          att.clusterNameSnapshot = snap.clusterName;
        }

        if (dailyWl) {
          if (dailyWl.onsiteAllocated || (att.onsiteDurationSeconds || 0) > 0) {
            att.onsiteAllocated = true;
            att.onsiteMinHours = dailyWl.onsiteMinHours;
            att.onsiteMaxHours = dailyWl.onsiteMaxHours;
          }
          if (dailyWl.wfhAllocated || (att.wfhDurationSeconds || 0) > 0) {
            att.wfhAllocated = true;
            att.wfhMinHours = dailyWl.wfhMinHours;
            att.wfhMaxHours = dailyWl.wfhMaxHours;
          }
        }

        if (isWfh) {
          att.wfhAllocated = true;
          att.wfhMinHours = keyMin;
          att.wfhMaxHours = keyMax;
        } else {
          att.onsiteAllocated = true;
          att.onsiteMinHours = keyMin;
          att.onsiteMaxHours = keyMax;
        }

        if (!att.isActive) {
          evaluateAttendanceRecord(att, 0);
        }
        await att.save();
      }
    } catch (syncErr) {
      console.warn('Syncing attendance records on grantAccess warning:', syncErr.message);
    }

    // Emit real-time socket event so student dashboards update immediately without manual reload
    try {
      const { emitToUser, emitToBatch } = require('../sockets/socketHandlers');
      const payload = {
        hasAccess: true,
        accessType: type,
        workHours: effWorkHours,
        minHours: effMinHours,
        maxHours: effMaxHours,
        batchId
      };
      emitToBatch(batchId, 'checkin-access-updated', payload);
      targetStudentIds.forEach(id => {
        emitToUser(id, 'checkin-access-updated', payload);
      });
    } catch (socketErr) {
      console.warn('Socket emit error in grantAccess:', socketErr.message);
    }

    try {
      const { invalidateStudentAnalyticsCache } = require('./analyticsController');
      targetStudentIds.forEach(id => invalidateStudentAnalyticsCache(id));
    } catch {}

    const skippedCount = studentIds.length - targetStudentIds.length;
    let message = 'Access granted successfully.';
    if (skippedCount > 0) {
      message = `Access granted to ${targetStudentIds.length} student(s). ${skippedCount} student(s) on approved leave were skipped for On-Site (WFH must be allocated for them).`;
    }

    res.status(200).json({ message, grantedCount: targetStudentIds.length, skippedCount });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Revoke check-in access for a student today
// @route   POST /api/checkin-access/revoke
// @access  Private (Admin/Mentor)
const revokeAccess = async (req, res) => {
  try {
    const { studentId, studentIds, batchId } = req.body;

    if (!batchId) {
      return res.status(400).json({ message: 'batchId is required.' });
    }

    const dateStr = getISTDateStr();

    const revokedIds = (studentIds && Array.isArray(studentIds) && studentIds.length > 0)
      ? studentIds
      : (studentId ? [studentId] : []);

    if (revokedIds.length === 0) {
      return res.status(400).json({ message: 'studentId or studentIds is required.' });
    }

    await CheckInAccess.deleteMany({ studentId: { $in: revokedIds }, batchId, dateStr });

    try {
      const DailyWorkload = require('../models/DailyWorkload');
      await DailyWorkload.updateMany(
        { batchId, dateStr },
        { $pullAll: { activatedStudentIds: revokedIds } }
      );
    } catch {}

    try {
      const { emitToUser, emitToBatch } = require('../sockets/socketHandlers');
      const payload = { hasAccess: false, batchId };
      emitToBatch(batchId, 'checkin-access-updated', payload);
      if (studentId) emitToUser(studentId, 'checkin-access-updated', payload);
      if (studentIds && Array.isArray(studentIds)) {
        studentIds.forEach(id => emitToUser(id, 'checkin-access-updated', payload));
      }
    } catch (socketErr) {
      console.warn('Socket emit error in revokeAccess:', socketErr.message);
    }

    try {
      const { invalidateStudentAnalyticsCache } = require('./analyticsController');
      if (studentId) invalidateStudentAnalyticsCache(studentId);
      if (Array.isArray(studentIds)) studentIds.forEach(id => invalidateStudentAnalyticsCache(id));
    } catch {}

    res.status(200).json({ message: 'Access revoked successfully.' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get all access grants for today (optionally filtered by batchId and clusterId)
// @route   GET /api/checkin-access/today
// @access  Private (Admin/Mentor)
const getTodayAccess = async (req, res) => {
  try {
    const { batchId, clusterId } = req.query;
    const dateStr = getISTDateStr();
    const requestedClusterKey = buildClusterKey(clusterId);

    let query = { dateStr };
    if (batchId) {
      query.batchId = batchId;
    }

    const DailyWorkload = require('../models/DailyWorkload');
    const Attendance = require('../models/Attendance');
    const Enrollment = require('../models/Enrollment');
    const Cluster = require('../models/Cluster');
    const ClusterMembership = require('../models/ClusterMembership');
    const Task = require('../models/Task');
    const Submission = require('../models/Submission');

    await DailyWorkload.ensureClusterIndexes();

    const yesterdayDateStr = getPreviousDayISTDateStr();
    const todayStartIST = getISTDayStartUTC();

    // Check any due auto-checkout / auto-WFH across ALL cluster workloads for this batch today
    if (batchId) {
      const allBatchDws = await DailyWorkload.find({ batchId, dateStr }).lean();
      const currentISTTime = getISTTimeStr();
      for (const dw of allBatchDws) {
        const cId = dw.clusterId || null;
        if (dw.autoOnsiteCheckoutEnabled && !dw.autoOnsiteCheckoutDone && currentISTTime >= normalizeHHmm(dw.autoOnsiteCheckoutTime, '17:00')) {
          await triggerAutoOnsiteCheckoutAndRevoke(batchId, dateStr, cId);
        }
        if (dw.autoWfhEnabled && !dw.autoWfhGranted && currentISTTime >= normalizeHHmm(dw.autoWfhTime, '19:00')) {
          await triggerAutoWfhGrant(batchId, dateStr, cId);
        }
      }
    }

    const [grants, leaves, allDailyWorkloads, batchEnrollments, prevTasks, batchClusters] = await Promise.all([
      CheckInAccess.find(query)
        .populate('studentId', 'name email rollNumber')
        .populate('grantedBy', 'name')
        .populate('batchId', 'batchName')
        .lean(),
      Leave.find({
        status: 'approved',
        $or: [
          { startDate: dateStr },
          {
            leaveType: 'multiple_days',
            startDate: { $lte: dateStr },
            endDate: { $gte: dateStr }
          }
        ]
      }).select('studentId reason leaveType startDate endDate').lean(),
      batchId ? DailyWorkload.find({ batchId, dateStr }).lean() : Promise.resolve([]),
      batchId
        ? Enrollment.find({ batchId, status: 'approved' })
            .populate('clusterId', 'name color isDeleted')
            .select('studentId batchId clusterId clusterNameSnapshot')
            .lean()
        : Promise.resolve([]),
      batchId
        ? Task.find({
            batchId,
            status: { $ne: 'draft' },
            $expr: {
              $lt: [{ $ifNull: ['$scheduledAt', '$createdAt'] }, todayStartIST]
            }
          }).select('_id batchId clusterId scheduledAt createdAt dueDate deadline').lean()
        : Promise.resolve([]),
      batchId
        ? Cluster.find({ batchId, isDeleted: false }).sort({ createdAt: 1 }).lean()
        : Promise.resolve([])
    ]);

    const dailyWorkloadsByCluster = {};
    for (const dw of allDailyWorkloads) {
      const k = dw.clusterKey || buildClusterKey(dw.clusterId);
      dailyWorkloadsByCluster[k] = dw;
    }
    const dailyWorkload = dailyWorkloadsByCluster[requestedClusterKey] || dailyWorkloadsByCluster['batch'] || null;

    const clusterByStudent = new Map();
    for (const enr of batchEnrollments) {
      if (!enr.studentId) continue;
      const cDoc = enr.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted ? enr.clusterId : null;
      clusterByStudent.set(enr.studentId.toString(), {
        clusterId: cDoc ? cDoc._id.toString() : (normalizeIdStr(enr.clusterId) || null),
        clusterName: cDoc ? cDoc.name : (enr.clusterNameSnapshot || ''),
        clusterColor: cDoc ? cDoc.color : 'indigo'
      });
    }

    const sIds = grants.map(g => g.studentId?._id || g.studentId).filter(Boolean);
    const enrolledIds = batchEnrollments.map(e => e.studentId).filter(Boolean);
    const eligibilityStudentIdSet = new Set([
      ...sIds.map(id => id.toString()),
      ...enrolledIds.map(id => id.toString())
    ]);
    const eligibilityStudentIds = [...eligibilityStudentIdSet];
    const prevTaskIds = prevTasks.map(t => t._id);

    const [rawAttendances, prevTaskSubmissions, yesterdayAttendances, clusterMemberships] = await Promise.all([
      Attendance.find({ studentId: { $in: sIds }, dateStr }).lean(),
      batchId && eligibilityStudentIds.length > 0 && prevTaskIds.length > 0
        ? Submission.find({
            studentId: { $in: eligibilityStudentIds },
            taskId: { $in: prevTaskIds },
            status: { $in: ['submitted', 'graded'] }
          }).select('studentId taskId status').lean()
        : Promise.resolve([]),
      batchId && eligibilityStudentIds.length > 0
        ? Attendance.find({
            studentId: { $in: eligibilityStudentIds },
            dateStr: yesterdayDateStr
          }).select('studentId status').lean()
        : Promise.resolve([]),
      batchId && eligibilityStudentIds.length > 0
        ? ClusterMembership.find({
            batchId,
            studentId: { $in: eligibilityStudentIds }
          }).select('studentId batchId clusterId joinedAt leftAt shiftReason').lean()
        : Promise.resolve([])
    ]);

    const eligibilityEnrollments = batchEnrollments
      .filter(enr => Boolean(enr?.studentId))
      .map(enr => {
        const cDoc = enr.clusterId && typeof enr.clusterId === 'object' && enr.clusterId.isDeleted
          ? null
          : enr.clusterId;
        return {
          studentId: enr.studentId,
          batchId: enr.batchId || batchId,
          clusterId: cDoc?._id || cDoc || null
        };
      });

    const { eligibilityByStudent, summary: eligibilityStats } = evaluateBatchEligibility({
      studentIds: eligibilityStudentIds,
      prevTaskIds,
      prevTasks,
      enrollments: eligibilityEnrollments,
      memberships: clusterMemberships,
      submissions: prevTaskSubmissions,
      yesterdayAttendances
    });
    const eligibilitySummary = {
      ...eligibilityStats,
      yesterdayDateStr
    };
    const nowMs = Date.now();
    const attendances = rawAttendances.map(a => {
      if (a.isActive && a.lastCheckInTime) {
        const delta = Math.max(0, Math.floor((nowMs - new Date(a.lastCheckInTime).getTime()) / 1000));
        const liveOnsite = (a.onsiteDurationSeconds || 0) + (a.accessType === 'wfh' ? 0 : delta);
        const liveWfh = (a.wfhDurationSeconds || 0) + (a.accessType === 'wfh' ? delta : 0);
        return {
          ...a,
          onsiteDurationSeconds: liveOnsite,
          wfhDurationSeconds: liveWfh,
          sessionDurationSeconds: liveOnsite + liveWfh
        };
      }
      return a;
    });
    const attMap = {};
    attendances.forEach(a => {
      attMap[a.studentId.toString()] = a;
    });

    const leavesMap = {};
    leaves.forEach(l => {
      leavesMap[l.studentId.toString()] = l;
    });

    const enrichedGrants = grants.map(g => {
      const sId = g.studentId?._id ? g.studentId._id.toString() : g.studentId.toString();
      const clusterInfo = clusterByStudent.get(sId);
      return {
        ...g,
        clusterId: clusterInfo?.clusterId || normalizeIdStr(g.clusterId) || null,
        clusterName: clusterInfo?.clusterName || g.clusterNameSnapshot || '',
        attendance: attMap[sId] || null,
        isLeave: Boolean(g.studentId && leavesMap[sId])
      };
    });

    const enrichedClusters = attachClusterStudentCounts(batchClusters, batchEnrollments);

    res.status(200).json({
      grants: enrichedGrants,
      leaves,
      dailyWorkload,
      dailyWorkloadsByCluster,
      clusters: enrichedClusters,
      attendances,
      eligibilityByStudent,
      eligibilitySummary
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get student's own check-in access status for today (resolves cluster workload + fallback)
// @route   GET /api/checkin-access/my-status
// @access  Private (Student)
const getMyStatus = async (req, res) => {
  try {
    const Enrollment = require('../models/Enrollment');
    const DailyWorkload = require('../models/DailyWorkload');
    const dateStr = getISTDateStr();

    const myEnrollments = await Enrollment.find({ studentId: req.user._id, status: 'approved' })
      .populate('batchId')
      .populate('clusterId', 'name color isDeleted')
      .lean();
    const activeEnrollments = myEnrollments.filter(e => e.batchId && e.batchId.status === 'Active');
    const primaryEnrollment = activeEnrollments.length > 0 ? activeEnrollments[0] : (myEnrollments[0] || null);
    const primaryBatch = primaryEnrollment?.batchId || null;

    const clusterDoc = primaryEnrollment?.clusterId && typeof primaryEnrollment.clusterId === 'object' && !primaryEnrollment.clusterId.isDeleted
      ? primaryEnrollment.clusterId
      : null;
    const studentCluster = clusterDoc
      ? { _id: clusterDoc._id, name: clusterDoc.name, color: clusterDoc.color || 'indigo' }
      : (primaryEnrollment?.clusterNameSnapshot
          ? { _id: primaryEnrollment.clusterId || null, name: primaryEnrollment.clusterNameSnapshot, color: 'indigo' }
          : null);
    const studentClusterKey = buildClusterKey(studentCluster?._id);

    let dailyWl = null;
    if (primaryBatch) {
      const bId = primaryBatch._id || primaryBatch;
      // Prefer cluster-specific DailyWorkload if assigned to a cluster; fall back to 'batch' default
      if (studentClusterKey !== 'batch') {
        dailyWl = await DailyWorkload.findOne({ batchId: bId, clusterKey: studentClusterKey, dateStr }).lean();
      }
      if (!dailyWl) {
        dailyWl = await DailyWorkload.findOne({ batchId: bId, clusterKey: 'batch', dateStr }).lean();
      }

      const dwClusterArg = dailyWl?.clusterId || null;
      const currentISTTime = getISTTimeStr();
      if (dailyWl && dailyWl.autoOnsiteCheckoutEnabled && !dailyWl.autoOnsiteCheckoutDone && currentISTTime >= normalizeHHmm(dailyWl.autoOnsiteCheckoutTime, '17:00')) {
        await triggerAutoOnsiteCheckoutAndRevoke(bId, dateStr, dwClusterArg);
      }
      if (dailyWl && dailyWl.autoWfhEnabled && !dailyWl.autoWfhGranted && currentISTTime >= normalizeHHmm(dailyWl.autoWfhTime, '19:00')) {
        await triggerAutoWfhGrant(bId, dateStr, dwClusterArg);
        if (studentClusterKey !== 'batch') {
          dailyWl = await DailyWorkload.findOne({ batchId: bId, clusterKey: studentClusterKey, dateStr }).lean();
        }
        if (!dailyWl) {
          dailyWl = await DailyWorkload.findOne({ batchId: bId, clusterKey: 'batch', dateStr }).lean();
        }
      }
    }

    const policy = {
      onsiteMinHours: dailyWl?.onsiteMinHours !== undefined ? Number(dailyWl.onsiteMinHours) : (primaryBatch?.onsiteMinHours !== undefined ? Number(primaryBatch.onsiteMinHours) : 2),
      onsiteMaxHours: dailyWl?.onsiteMaxHours !== undefined ? Number(dailyWl.onsiteMaxHours) : (primaryBatch?.onsiteMaxHours !== undefined ? Number(primaryBatch.onsiteMaxHours) : 10),
      wfhMinHours: dailyWl?.wfhMinHours !== undefined ? Number(dailyWl.wfhMinHours) : (primaryBatch?.wfhMinHours !== undefined ? Number(primaryBatch.wfhMinHours) : 3),
      wfhMaxHours: dailyWl?.wfhMaxHours !== undefined ? Number(dailyWl.wfhMaxHours) : (primaryBatch?.wfhMaxHours !== undefined ? Number(primaryBatch.wfhMaxHours) : 10),
      checkInTime: primaryBatch?.checkInTime || '09:00',
      checkOutTime: primaryBatch?.checkOutTime || '23:59',
      batchName: primaryBatch?.batchName || '',
      cluster: studentCluster
    };

    const grants = await CheckInAccess.find({ studentId: req.user._id, dateStr });

    if (grants.length === 0) {
      return res.status(200).json({
        hasAccess: false,
        policy,
        cluster: studentCluster,
        minHours: policy.onsiteMinHours,
        maxHours: policy.onsiteMaxHours,
        dailyWorkload: {
          clusterId: dailyWl?.clusterId || null,
          onsiteAllocated: Boolean(dailyWl?.onsiteAllocated),
          onsiteMinHours: dailyWl?.onsiteMinHours || policy.onsiteMinHours || 2,
          onsiteMaxHours: dailyWl?.onsiteMaxHours || policy.onsiteMaxHours || 10,
          wfhAllocated: Boolean(dailyWl?.wfhAllocated),
          wfhMinHours: dailyWl?.wfhMinHours || policy.wfhMinHours || 3,
          wfhMaxHours: dailyWl?.wfhMaxHours || policy.wfhMaxHours || 10,
          autoWfhEnabled: Boolean(dailyWl?.autoWfhEnabled),
          autoWfhTime: dailyWl?.autoWfhTime || '19:00',
          autoWfhGranted: Boolean(dailyWl?.autoWfhGranted)
        }
      });
    }

    const activeBatchIds = myEnrollments.map(e => e.batchId?._id?.toString() || e.batchId?.toString()).filter(Boolean);
    const activeGrants = grants.filter(g => g.batchId && activeBatchIds.includes(g.batchId.toString()));
    const primaryGrant = activeGrants.length > 0
      ? (activeGrants.find(g => g.accessType === 'wfh') || activeGrants[0])
      : grants[0];

    const isWfh = primaryGrant.accessType === 'wfh';
    const effMin = primaryGrant.minHours || primaryGrant.workHours || (isWfh ? policy.wfhMinHours : policy.onsiteMinHours);
    const effMax = primaryGrant.maxHours || (isWfh ? policy.wfhMaxHours : policy.onsiteMaxHours);

    res.status(200).json({
      hasAccess: true,
      accessType: primaryGrant.accessType,
      workHours: primaryGrant.workHours || effMin,
      minHours: effMin,
      maxHours: effMax,
      policy,
      cluster: studentCluster,
      dailyWorkload: {
        clusterId: dailyWl?.clusterId || null,
        onsiteAllocated: Boolean(dailyWl?.onsiteAllocated || primaryGrant.onsiteAllocated),
        onsiteMinHours: dailyWl?.onsiteMinHours || primaryGrant.onsiteMinHours || policy.onsiteMinHours || 2,
        onsiteMaxHours: dailyWl?.onsiteMaxHours || primaryGrant.onsiteMaxHours || policy.onsiteMaxHours || 10,
        wfhAllocated: Boolean(dailyWl?.wfhAllocated || primaryGrant.wfhAllocated || isWfh),
        wfhMinHours: dailyWl?.wfhMinHours || primaryGrant.wfhMinHours || policy.wfhMinHours || 3,
        wfhMaxHours: dailyWl?.wfhMaxHours || primaryGrant.wfhMaxHours || policy.wfhMaxHours || 10,
        autoWfhEnabled: Boolean(dailyWl?.autoWfhEnabled),
        autoWfhTime: dailyWl?.autoWfhTime || '19:00',
        autoWfhGranted: Boolean(dailyWl?.autoWfhGranted)
      },
      grantedAt: primaryGrant.createdAt,
      grants: grants.map(g => ({
        batchId: g.batchId,
        clusterId: g.clusterId || null,
        clusterNameSnapshot: g.clusterNameSnapshot || '',
        accessType: g.accessType,
        workHours: g.workHours,
        minHours: g.minHours,
        maxHours: g.maxHours,
        onsiteAllocated: g.onsiteAllocated,
        onsiteMinHours: g.onsiteMinHours,
        onsiteMaxHours: g.onsiteMaxHours,
        wfhAllocated: g.wfhAllocated,
        wfhMinHours: g.wfhMinHours,
        wfhMaxHours: g.wfhMaxHours
      }))
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get daily workload allocation for a batch (+ optional cluster) today
// @route   GET /api/checkin-access/workload
// @access  Private (Mentor/Admin)
const getDailyWorkload = async (req, res) => {
  try {
    const { batchId, clusterId, dateStr: reqDateStr } = req.query;
    if (!batchId) {
      return res.status(400).json({ message: 'batchId is required.' });
    }
    const dateStr = reqDateStr || getISTDateStr();
    const DailyWorkload = require('../models/DailyWorkload');
    await DailyWorkload.ensureClusterIndexes();

    const clusterKey = buildClusterKey(clusterId);
    const allWorkloads = await DailyWorkload.find({ batchId, dateStr }).lean();
    const workloadsByCluster = {};
    allWorkloads.forEach(w => {
      workloadsByCluster[w.clusterKey || buildClusterKey(w.clusterId)] = w;
    });

    let workload = workloadsByCluster[clusterKey] || null;
    if (!workload) {
      workload = {
        batchId,
        clusterId: clusterKey === 'batch' ? null : clusterKey,
        clusterKey,
        dateStr,
        onsiteAllocated: true,
        onsiteMinHours: 4,
        onsiteMaxHours: 10,
        wfhAllocated: true,
        wfhMinHours: 4,
        wfhMaxHours: 10,
        autoWfhEnabled: true,
        autoWfhTime: '19:00',
        autoWfhGranted: false,
        autoOnsiteCheckoutEnabled: true,
        autoOnsiteCheckoutTime: '17:00',
        autoOnsiteCheckoutDone: false
      };
    }
    res.status(200).json({ success: true, workload, workloadsByCluster });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Save daily workload allocation for a batch or specific cluster today and synchronize attendance
// @route   POST /api/checkin-access/workload
// @access  Private (Mentor/Admin)
const saveDailyWorkload = async (req, res) => {
  try {
    const {
      batchId,
      clusterId,
      dateStr: reqDateStr,
      onsiteAllocated,
      onsiteMinHours,
      onsiteMaxHours,
      wfhAllocated,
      wfhMinHours,
      wfhMaxHours,
      autoWfhEnabled,
      autoWfhTime,
      autoOnsiteCheckoutEnabled,
      autoOnsiteCheckoutTime,
      notes,
      saveOnly
    } = req.body;

    if (!batchId) {
      return res.status(400).json({ message: 'batchId is required.' });
    }

    const dateStr = reqDateStr || getISTDateStr();
    const DailyWorkload = require('../models/DailyWorkload');
    const Enrollment = require('../models/Enrollment');
    const Attendance = require('../models/Attendance');
    const Batch = require('../models/Batch');
    const { evaluateAttendanceRecord } = require('./attendanceController');

    await DailyWorkload.ensureClusterIndexes();
    const clusterKey = buildClusterKey(clusterId);
    const effectiveClusterId = clusterKey === 'batch' ? null : clusterKey;

    const effOnsiteMin = (onsiteMinHours !== undefined && onsiteMinHours !== null && onsiteMinHours !== '')
      ? Number(onsiteMinHours) : 2;
    const effOnsiteMax = (onsiteMaxHours !== undefined && onsiteMaxHours !== null && onsiteMaxHours !== '')
      ? Number(onsiteMaxHours) : 10;
    const effWfhMin = (wfhMinHours !== undefined && wfhMinHours !== null && wfhMinHours !== '')
      ? Number(wfhMinHours) : 3;
    const effWfhMax = (wfhMaxHours !== undefined && wfhMaxHours !== null && wfhMaxHours !== '')
      ? Number(wfhMaxHours) : 10;

    const currentISTTime = getISTTimeStr();
    const effAutoWfhEnabled = autoWfhEnabled !== undefined ? Boolean(autoWfhEnabled) : false;
    const effAutoWfhTime = normalizeHHmm(autoWfhTime, '19:00');
    const effAutoOnsiteTime = normalizeHHmm(autoOnsiteCheckoutTime, '17:00');
    const effAutoOnsiteEnabled = autoOnsiteCheckoutEnabled !== undefined ? Boolean(autoOnsiteCheckoutEnabled) : false;

    const workload = await DailyWorkload.findOneAndUpdate(
      { batchId, clusterKey, dateStr },
      {
        $set: {
          clusterId: effectiveClusterId,
          clusterKey,
          onsiteAllocated: Boolean(onsiteAllocated),
          onsiteMinHours: effOnsiteMin,
          onsiteMaxHours: effOnsiteMax,
          wfhAllocated: Boolean(wfhAllocated),
          wfhMinHours: effWfhMin,
          wfhMaxHours: effWfhMax,
          autoWfhEnabled: effAutoWfhEnabled,
          autoWfhTime: effAutoWfhTime,
          ...(effAutoWfhEnabled && currentISTTime < effAutoWfhTime ? { autoWfhGranted: false } : {}),
          autoOnsiteCheckoutEnabled: effAutoOnsiteEnabled,
          autoOnsiteCheckoutTime: effAutoOnsiteTime,
          ...(effAutoOnsiteEnabled && currentISTTime < effAutoOnsiteTime ? { autoOnsiteCheckoutDone: false } : {}),
          notes: notes || '',
          updatedBy: req.user._id
        },
        $setOnInsert: {
          restrictedToGranted: false
        }
      },
      { upsert: true, returnDocument: 'after' }
    );

    if (clusterKey === 'batch') {
      await Batch.findByIdAndUpdate(batchId, {
        $set: {
          autoWfhEnabled: effAutoWfhEnabled,
          autoWfhTime: effAutoWfhTime,
          autoOnsiteCheckoutEnabled: effAutoOnsiteEnabled,
          autoOnsiteCheckoutTime: effAutoOnsiteTime
        }
      });
    }

    if (!saveOnly && effAutoWfhEnabled && currentISTTime >= effAutoWfhTime) {
      await triggerAutoWfhGrant(batchId, dateStr, effectiveClusterId);
    }

    if (effAutoOnsiteEnabled && currentISTTime >= effAutoOnsiteTime) {
      await triggerAutoOnsiteCheckoutAndRevoke(batchId, dateStr, effectiveClusterId);
    }

    // Scope synced students strictly to this cluster (or batch students not overridden by cluster workloads)
    const enrollmentQuery = { batchId, status: 'approved' };
    if (effectiveClusterId) {
      enrollmentQuery.clusterId = effectiveClusterId;
    }
    const clusterEnrollments = await Enrollment.find(enrollmentQuery).select('studentId clusterId').lean();
    let scopedStudentIds = clusterEnrollments.map(e => e.studentId);

    if (clusterKey === 'batch') {
      const clusterWorkloadsToday = await DailyWorkload.find({
        batchId,
        dateStr,
        clusterKey: { $ne: 'batch' }
      }).select('clusterKey').lean();
      const dedicatedKeys = new Set(clusterWorkloadsToday.map(w => w.clusterKey));
      if (dedicatedKeys.size > 0) {
        scopedStudentIds = clusterEnrollments
          .filter(e => !dedicatedKeys.has(normalizeIdStr(e.clusterId)))
          .map(e => e.studentId);
      }
    }

    const scopedSet = new Set(scopedStudentIds.map(id => id.toString()));
    const existingGrants = await CheckInAccess.find({
      batchId,
      dateStr,
      studentId: { $in: scopedStudentIds }
    }).select('studentId').lean();

    const grantedIds = existingGrants.map(g => g.studentId).filter(id => scopedSet.has(id.toString()));
    const studentIds = saveOnly ? grantedIds : scopedStudentIds;

    if (grantedIds.length > 0) {
      await CheckInAccess.updateMany(
        { batchId, dateStr, studentId: { $in: grantedIds } },
        {
          $set: {
            onsiteAllocated: Boolean(onsiteAllocated),
            onsiteMinHours: effOnsiteMin,
            onsiteMaxHours: effOnsiteMax,
            wfhAllocated: Boolean(wfhAllocated),
            wfhMinHours: effWfhMin,
            wfhMaxHours: effWfhMax
          }
        }
      );
    }

    const attendances = studentIds.length > 0
      ? await Attendance.find({ studentId: { $in: studentIds }, dateStr })
      : [];

    for (const att of attendances) {
      att.onsiteAllocated = Boolean(onsiteAllocated || (att.onsiteDurationSeconds || 0) > 0);
      att.onsiteMinHours = effOnsiteMin;
      att.onsiteMaxHours = effOnsiteMax;
      att.wfhAllocated = Boolean(wfhAllocated || (att.wfhDurationSeconds || 0) > 0);
      att.wfhMinHours = effWfhMin;
      att.wfhMaxHours = effWfhMax;
      if (!att.isActive) {
        evaluateAttendanceRecord(att, 0);
      }
      await att.save();
    }

    try {
      const { emitToBatch } = require('../sockets/socketHandlers');
      emitToBatch(batchId.toString(), 'daily-workload-updated', {
        batchId,
        clusterId: effectiveClusterId,
        clusterKey,
        dateStr,
        workload
      });
    } catch (e) {}

    try {
      require('./analyticsController').invalidateStudentAnalyticsCache();
    } catch {}

    res.status(200).json({
      success: true,
      message: saveOnly
        ? 'Daily workload rules saved. Use Activate Daily Workload to grant student access.'
        : 'Daily workload policy updated and attendance re-evaluated successfully.',
      workload,
      updatedAttendancesCount: attendances.length
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Activate saved Daily Workload features (On-Site/WFH/Auto-Schedule) for selected students (or cluster)
// @route   POST /api/checkin-access/activate-workload
// @access  Private (Mentor/Admin)
const activateDailyWorkload = async (req, res) => {
  try {
    const {
      batchId,
      clusterId,
      studentIds: rawStudentIds,
      onsiteAllocated,
      onsiteMinHours,
      onsiteMaxHours,
      wfhAllocated,
      wfhMinHours,
      wfhMaxHours,
      autoWfhEnabled,
      autoWfhTime,
      autoOnsiteCheckoutEnabled,
      autoOnsiteCheckoutTime,
      notes
    } = req.body;

    if (!batchId) {
      return res.status(400).json({ message: 'batchId is required.' });
    }

    const DailyWorkload = require('../models/DailyWorkload');
    const Attendance = require('../models/Attendance');
    const Batch = require('../models/Batch');
    const Enrollment = require('../models/Enrollment');
    const { evaluateAttendanceRecord } = require('./attendanceController');

    await DailyWorkload.ensureClusterIndexes();
    const clusterKey = buildClusterKey(clusterId);
    const effectiveClusterId = clusterKey === 'batch' ? null : clusterKey;

    // Allow activating directly for an entire cluster even if studentIds wasn't pre-populated on frontend
    let studentIds = Array.isArray(rawStudentIds) ? rawStudentIds : [];
    if (studentIds.length === 0 && effectiveClusterId) {
      const clusterEnrollments = await Enrollment.find({
        batchId,
        clusterId: effectiveClusterId,
        status: 'approved'
      }).select('studentId').lean();
      studentIds = clusterEnrollments.map(e => e.studentId);
    }

    if (studentIds.length === 0) {
      return res.status(400).json({ message: 'Please select at least one student to activate the Daily Workload.' });
    }

    const dateStr = getISTDateStr();
    const existingDw = (await DailyWorkload.findOne({ batchId, clusterKey, dateStr }).lean())
      || (clusterKey !== 'batch' ? await DailyWorkload.findOne({ batchId, clusterKey: 'batch', dateStr }).lean() : null);

    const effOnsiteAllocated = onsiteAllocated !== undefined ? Boolean(onsiteAllocated) : Boolean(existingDw?.onsiteAllocated ?? true);
    const effWfhAllocated = wfhAllocated !== undefined ? Boolean(wfhAllocated) : Boolean(existingDw?.wfhAllocated ?? true);

    if (!effOnsiteAllocated && !effWfhAllocated) {
      return res.status(400).json({ message: 'At least one mode (On-Site or WFH) must be enabled in Daily Workload Record.' });
    }

    const effOnsiteMin = Number(onsiteMinHours ?? existingDw?.onsiteMinHours ?? 4) || 4;
    const effOnsiteMax = Number(onsiteMaxHours ?? existingDw?.onsiteMaxHours ?? 10) || 10;
    const effWfhMin = Number(wfhMinHours ?? existingDw?.wfhMinHours ?? 4) || 4;
    const effWfhMax = Number(wfhMaxHours ?? existingDw?.wfhMaxHours ?? 10) || 10;
    const effAutoWfhEnabled = autoWfhEnabled !== undefined ? Boolean(autoWfhEnabled) : Boolean(existingDw?.autoWfhEnabled ?? true);
    const effAutoWfhTime = normalizeHHmm(autoWfhTime || existingDw?.autoWfhTime, '19:00');
    const effAutoOnsiteEnabled = autoOnsiteCheckoutEnabled !== undefined ? Boolean(autoOnsiteCheckoutEnabled) : Boolean(existingDw?.autoOnsiteCheckoutEnabled ?? true);
    const effAutoOnsiteTime = normalizeHHmm(autoOnsiteCheckoutTime || existingDw?.autoOnsiteCheckoutTime, '17:00');
    const currentISTTime = getISTTimeStr();

    // Persist DailyWorkload benchmark for this cluster & remember selected studentIds
    const workload = await DailyWorkload.findOneAndUpdate(
      { batchId, clusterKey, dateStr },
      {
        $set: {
          clusterId: effectiveClusterId,
          clusterKey,
          onsiteAllocated: effOnsiteAllocated,
          onsiteMinHours: effOnsiteMin,
          onsiteMaxHours: effOnsiteMax,
          wfhAllocated: effWfhAllocated,
          wfhMinHours: effWfhMin,
          wfhMaxHours: effWfhMax,
          autoWfhEnabled: effAutoWfhEnabled,
          autoWfhTime: effAutoWfhTime,
          ...(effAutoWfhEnabled && currentISTTime < effAutoWfhTime ? { autoWfhGranted: false } : {}),
          autoOnsiteCheckoutEnabled: effAutoOnsiteEnabled,
          autoOnsiteCheckoutTime: effAutoOnsiteTime,
          ...(effAutoOnsiteEnabled && currentISTTime < effAutoOnsiteTime ? { autoOnsiteCheckoutDone: false } : {}),
          restrictedToGranted: true,
          notes: notes !== undefined ? notes : (existingDw?.notes || ''),
          updatedBy: req.user._id
        },
        $addToSet: { activatedStudentIds: { $each: studentIds } }
      },
      { upsert: true, returnDocument: 'after' }
    );

    if (clusterKey === 'batch') {
      await Batch.findByIdAndUpdate(batchId, {
        $set: {
          autoWfhEnabled: effAutoWfhEnabled,
          autoWfhTime: effAutoWfhTime,
          autoOnsiteCheckoutEnabled: effAutoOnsiteEnabled,
          autoOnsiteCheckoutTime: effAutoOnsiteTime
        }
      });
    }

    const clusterSnapMap = await resolveClusterSnapshotMap(batchId, studentIds);
    const respectClusterWorkloads = Boolean(req.body.respectClusterWorkloads) && clusterKey === 'batch';

    const wlByKey = new Map([[clusterKey, workload]]);
    if (respectClusterWorkloads) {
      const allTodayWls = await DailyWorkload.find({ batchId, dateStr }).lean();
      for (const dw of allTodayWls) {
        wlByKey.set(dw.clusterKey || buildClusterKey(dw.clusterId), dw);
      }
      // Also record each cluster's activated studentIds in its own DailyWorkload
      const groupedIds = new Map();
      for (const rawId of studentIds) {
        const snap = clusterSnapMap.get(rawId.toString());
        const stKey = buildClusterKey(snap?.clusterId);
        if (stKey !== 'batch' && wlByKey.has(stKey)) {
          if (!groupedIds.has(stKey)) groupedIds.set(stKey, []);
          groupedIds.get(stKey).push(rawId);
        }
      }
      for (const [stKey, ids] of groupedIds.entries()) {
        await DailyWorkload.updateOne(
          { batchId, clusterKey: stKey, dateStr },
          { $addToSet: { activatedStudentIds: { $each: ids } }, $set: { restrictedToGranted: true } }
        );
      }
    }

    const resolveStudentPolicy = (sIdStr, isLeave) => {
      const snap = clusterSnapMap.get(sIdStr);
      const stKey = respectClusterWorkloads ? buildClusterKey(snap?.clusterId) : clusterKey;
      const dw = (respectClusterWorkloads && wlByKey.get(stKey)) || workload;
      const stOnsiteEnabled = Boolean(dw.onsiteAllocated);
      const stWfhEnabled = Boolean(dw.wfhAllocated);
      const stOnsiteMin = Number(dw.onsiteMinHours ?? effOnsiteMin) || effOnsiteMin;
      const stOnsiteMax = Number(dw.onsiteMaxHours ?? effOnsiteMax) || effOnsiteMax;
      const stWfhMin = Number(dw.wfhMinHours ?? effWfhMin) || effWfhMin;
      const stWfhMax = Number(dw.wfhMaxHours ?? effWfhMax) || effWfhMax;
      const stAutoWfhTime = normalizeHHmm(dw.autoWfhTime, effAutoWfhTime);
      const stAutoOnsiteTime = normalizeHHmm(dw.autoOnsiteCheckoutTime, effAutoOnsiteTime);
      const stPreferWfh = !stOnsiteEnabled || (
        stWfhEnabled && (
          (dw.autoWfhEnabled && currentISTTime >= stAutoWfhTime) ||
          (dw.autoOnsiteCheckoutEnabled && currentISTTime >= stAutoOnsiteTime)
        )
      );
      const studentOnsite = isLeave ? false : stOnsiteEnabled;
      const studentAccessType = (isLeave || stPreferWfh || !studentOnsite) ? 'wfh' : 'on-site';
      return {
        snap,
        studentOnsite,
        studentWfh: stWfhEnabled,
        studentAccessType,
        onsiteMin: stOnsiteMin,
        onsiteMax: stOnsiteMax,
        wfhMin: stWfhMin,
        wfhMax: stWfhMax,
        activeMin: studentAccessType === 'wfh' ? stWfhMin : stOnsiteMin,
        activeMax: studentAccessType === 'wfh' ? stWfhMax : stOnsiteMax
      };
    };

    // Check today's approved leaves for selected students
    const approvedLeaves = await Leave.find({
      studentId: { $in: studentIds },
      status: 'approved',
      $or: [
        { startDate: dateStr },
        { leaveType: 'multiple_days', startDate: { $lte: dateStr }, endDate: { $gte: dateStr } }
      ]
    }).lean();
    const leaveStudentSet = new Set(approvedLeaves.map(l => l.studentId.toString()));

    const activatedIds = [];
    let skippedLeaveCount = 0;

    for (const rawId of studentIds) {
      const sIdStr = rawId.toString();
      const isLeave = leaveStudentSet.has(sIdStr);
      const policy = resolveStudentPolicy(sIdStr, isLeave);

      if (isLeave && !policy.studentWfh) {
        skippedLeaveCount += 1;
        continue;
      }

      await CheckInAccess.findOneAndUpdate(
        { studentId: rawId, batchId, dateStr },
        {
          $set: {
            accessType: policy.studentAccessType,
            grantedBy: req.user._id,
            workHours: policy.activeMin,
            minHours: policy.activeMin,
            maxHours: policy.activeMax,
            onsiteAllocated: policy.studentOnsite,
            onsiteMinHours: policy.onsiteMin,
            onsiteMaxHours: policy.onsiteMax,
            wfhAllocated: policy.studentWfh,
            wfhMinHours: policy.wfhMin,
            wfhMaxHours: policy.wfhMax,
            clusterId: policy.snap?.clusterId || effectiveClusterId || null,
            clusterNameSnapshot: policy.snap?.clusterName || ''
          }
        },
        { upsert: true, returnDocument: 'after' }
      );
      activatedIds.push(rawId);
    }

    if (activatedIds.length === 0) {
      return res.status(400).json({
        message: 'All selected students are on approved leave today and WFH is not enabled in Daily Workload.'
      });
    }

    // Sync Attendance records strictly for activated selected students
    const attendances = await Attendance.find({ studentId: { $in: activatedIds }, dateStr });
    for (const att of attendances) {
      const sIdStr = att.studentId.toString();
      const isLeave = leaveStudentSet.has(sIdStr);
      const policy = resolveStudentPolicy(sIdStr, isLeave);

      if (att.isActive && att.accessType && att.accessType !== policy.studentAccessType) {
        const prevElapsed = att.lastCheckInTime
          ? Math.max(0, Math.floor((Date.now() - new Date(att.lastCheckInTime).getTime()) / 1000))
          : 0;
        att.isActive = false;
        att.checkOutTime = Date.now();
        evaluateAttendanceRecord(att, prevElapsed);
      }

      att.accessType = policy.studentAccessType;
      att.workHours = policy.activeMin;
      att.minRequiredHours = policy.activeMin;
      att.maxValidHours = policy.activeMax;
      att.onsiteAllocated = Boolean(policy.studentOnsite || (att.onsiteDurationSeconds || 0) > 0);
      att.onsiteMinHours = policy.onsiteMin;
      att.onsiteMaxHours = policy.onsiteMax;
      att.wfhAllocated = Boolean(policy.studentWfh || (att.wfhDurationSeconds || 0) > 0);
      att.wfhMinHours = policy.wfhMin;
      att.wfhMaxHours = policy.wfhMax;
      if (policy.snap) {
        att.clusterId = policy.snap.clusterId;
        att.clusterNameSnapshot = policy.snap.clusterName;
      }
      if (!att.isActive) {
        evaluateAttendanceRecord(att, 0);
      }
      await att.save();
    }

    try {
      const { emitToUser, emitToBatch } = require('../sockets/socketHandlers');
      emitToBatch(batchId.toString(), 'daily-workload-updated', {
        batchId,
        clusterId: effectiveClusterId,
        clusterKey,
        dateStr,
        workload
      });
      activatedIds.forEach(id => {
        const sIdStr = id.toString();
        const policy = resolveStudentPolicy(sIdStr, leaveStudentSet.has(sIdStr));
        emitToUser(id, 'checkin-access-updated', {
          hasAccess: true,
          accessType: policy.studentAccessType,
          workHours: policy.activeMin,
          minHours: policy.activeMin,
          maxHours: policy.activeMax,
          batchId
        });
      });
    } catch (socketErr) {
      console.warn('Socket emit error in activateDailyWorkload:', socketErr.message);
    }

    try {
      const { invalidateStudentAnalyticsCache } = require('./analyticsController');
      activatedIds.forEach(id => invalidateStudentAnalyticsCache(id));
    } catch {}

    const msgParts = [`Daily Workload activated for ${activatedIds.length} selected student(s).`];
    if (skippedLeaveCount > 0) {
      msgParts.push(`${skippedLeaveCount} leave student(s) skipped (On-Site only).`);
    }

    res.status(200).json({
      success: true,
      message: msgParts.join(' '),
      activatedCount: activatedIds.length,
      skippedLeaveCount,
      workload
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

module.exports = {
  grantAccess,
  revokeAccess,
  getTodayAccess,
  getMyStatus,
  getDailyWorkload,
  saveDailyWorkload,
  activateDailyWorkload,
  triggerAutoWfhGrant,
  triggerAutoOnsiteCheckoutAndRevoke,
  getISTTimeStr,
  getISTDateStr
};
