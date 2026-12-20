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
const { buildClusterKey, normalizeIdStr, attachClusterStudentCounts, resolveClusterTier, isBatchMentorOrAdmin } = require('../utils/clusterHelper');
const { isSundayIST, resolveSpecialDayContext } = require('../utils/workloadBonusHelper');
const {
  normalizeWorkloadFields,
  dedupeBulkWorkloads,
  buildWorkloadsByClusterMap,
  resolveOverridePolicyForStudent,
  hasAssignedAttendanceRecord,
  buildFestivalDateSet,
  resolveStudentEffectiveDailyWorkload,
  deriveClusterBWorkloadFromSource
} = require('../utils/workloadPayload');

const resolveClusterSnapshotMap = async (batchId, studentIds = []) => {
  const Enrollment = require('../models/Enrollment');
  const query = { batchId, status: 'approved' };
  if (studentIds.length > 0) {
    query.studentId = { $in: studentIds };
  }
  const enrollments = await Enrollment.find(query)
    .populate('clusterId', 'name color workloadType isDeleted')
    .select('studentId clusterId clusterNameSnapshot clusterPreferences')
    .lean();

  const map = new Map();
  for (const enr of enrollments) {
    const sIdStr = normalizeIdStr(enr.studentId);
    if (!sIdStr) continue;
    const cDoc = enr.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted ? enr.clusterId : null;
    map.set(sIdStr, {
      clusterId: cDoc ? cDoc._id : (enr.clusterId && typeof enr.clusterId !== 'object' ? enr.clusterId : null),
      clusterName: cDoc ? cDoc.name : (enr.clusterNameSnapshot || ''),
      clusterColor: cDoc ? cDoc.color : 'indigo',
      clusterWorkloadType: cDoc ? cDoc.workloadType : '',
      clusterPreferences: enr.clusterPreferences || {},
      enrollment: {
        ...enr,
        clusterId: cDoc || enr.clusterId
      }
    });
  }
  return map;
};

/**
 * Loads batch festivalDates, Cluster A / B definitions, and approved enrollments for scaling.
 */
const loadBatchScalingContext = async (batchId) => {
  const Batch = require('../models/Batch');
  const Cluster = require('../models/Cluster');
  const Enrollment = require('../models/Enrollment');

  const [batch, clusters, enrollments] = await Promise.all([
    Batch.findById(batchId).select('batchName mentorId mentors festivalDates onsiteMinHours onsiteMaxHours wfhMinHours wfhMaxHours').lean(),
    Cluster.find({ batchId, isDeleted: false }).select('_id name workloadType').lean(),
    Enrollment.find({ batchId, status: 'approved' })
      .populate('clusterId', 'name color workloadType isDeleted')
      .select('studentId clusterId clusterNameSnapshot clusterPreferences')
      .lean()
  ]);

  const festivalDateSet = buildFestivalDateSet(batch?.festivalDates || []);
  const clusterA = clusters.find(c => resolveClusterTier(c) === 'A') || null;
  const clusterB = clusters.find(c => resolveClusterTier(c) === 'B') || null;
  const clusterBEnrollments = enrollments.filter(e =>
    resolveClusterTier(e.clusterId || e.clusterNameSnapshot || '') === 'B'
  );
  const enrollmentByStudentId = new Map();
  for (const e of enrollments) {
    const sid = normalizeIdStr(e.studentId);
    if (sid) enrollmentByStudentId.set(sid, e);
  }

  return {
    batch,
    clusters,
    clusterA,
    clusterB,
    festivalDateSet,
    clusterBEnrollments,
    enrollmentByStudentId
  };
};

/**
 * Whenever Mentor sets Cluster A (or Batch Default) DailyWorkload, automatically calculates
 * and stores Cluster B's DailyWorkload baseline (preserving deadlines & scaling hours).
 */
const autoSyncClusterBDailyWorkloadFromSource = async ({
  batchId,
  dateStr,
  sourceWorkload,
  updatedBy,
  DailyWorkload
}) => {
  if (!batchId || !sourceWorkload) return null;
  const ctx = await loadBatchScalingContext(batchId);
  if (!ctx.clusterB) return null;

  const derived = deriveClusterBWorkloadFromSource({
    sourceWorkload,
    clusterBId: ctx.clusterB._id,
    clusterBEnrollments: ctx.clusterBEnrollments,
    dateStr,
    festivalDateSet: ctx.festivalDateSet
  });
  if (!derived) return null;

  const currentISTTime = getISTTimeStr();
  const { clusterKey, setFields } = normalizeWorkloadFields(derived, currentISTTime);
  const doc = await DailyWorkload.findOneAndUpdate(
    { batchId, clusterKey, dateStr },
    {
      $set: { ...setFields, updatedBy },
      $setOnInsert: { restrictedToGranted: false }
    },
    { upsert: true, returnDocument: 'after' }
  );
  return doc;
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

    const [clusterSnapMap, scalingCtx] = await Promise.all([
      resolveClusterSnapshotMap(batchId, studentIds),
      loadBatchScalingContext(batchId)
    ]);

    const baseDwObj = dw.toObject ? dw.toObject() : dw;
    const eligibleWfhStudentIds = [];

    for (const sId of studentIds) {
      const snap = clusterSnapMap.get(sId.toString());
      const effectivePolicy = resolveStudentEffectiveDailyWorkload({
        baseWorkload: { ...baseDwObj, wfhAllocated: true, wfhMinHours: effWfhMin, wfhMaxHours: effWfhMax, onsiteMinHours: effOnsiteMin, onsiteMaxHours: effOnsiteMax },
        enrollment: snap?.enrollment || null,
        dateStr,
        festivalDateSet: scalingCtx.festivalDateSet
      });

      // Respect Sunday/Festival holiday exemption and "No Daily WFH" preference
      if (effectivePolicy?.holidayExempt || !effectivePolicy?.wfhAllocated) {
        continue;
      }

      eligibleWfhStudentIds.push(sId);
      const stWfhMin = effectivePolicy.wfhMinHours;
      const stWfhMax = effectivePolicy.wfhMaxHours;
      const stOnsiteMin = effectivePolicy.onsiteMinHours;
      const stOnsiteMax = effectivePolicy.onsiteMaxHours;

      const accessSet = {
        accessType: 'wfh',
        workHours: stWfhMin,
        minHours: stWfhMin,
        maxHours: stWfhMax,
        onsiteMinHours: stOnsiteMin,
        onsiteMaxHours: stOnsiteMax,
        wfhMinHours: stWfhMin,
        wfhMaxHours: stWfhMax,
        onsiteAllocated: Boolean(effectivePolicy.onsiteAllocated),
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
        const { evaluateAttendanceRecord } = require('./attendanceController');
        if (att.isActive && att.accessType !== 'wfh') {
          const prevElapsed = att.lastCheckInTime
            ? Math.max(0, Math.floor((Date.now() - new Date(att.lastCheckInTime).getTime()) / 1000))
            : 0;
          att.isActive = false;
          att.checkOutTime = Date.now();
          evaluateAttendanceRecord(att, prevElapsed);
        }
        att.onsiteAllocated = Boolean(effectivePolicy.onsiteAllocated || (att.onsiteDurationSeconds || 0) > 0);
        att.onsiteMinHours = stOnsiteMin;
        att.onsiteMaxHours = stOnsiteMax;
        att.wfhAllocated = true;
        att.wfhMinHours = stWfhMin;
        att.wfhMaxHours = stWfhMax;
        if (!att.clusterId && (snap?.clusterId || dw.clusterId)) {
          att.clusterId = snap?.clusterId || dw.clusterId || null;
          att.clusterNameSnapshot = snap?.clusterName || '';
        }
        if (!att.isActive) {
          evaluateAttendanceRecord(att, 0);
        }
        await att.save();
      }
    }

    try {
      const { invalidateStudentAnalyticsCache } = require('./analyticsController');
      eligibleWfhStudentIds.forEach(sId => invalidateStudentAnalyticsCache(sId));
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
      eligibleWfhStudentIds.forEach(sId => {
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

    // When Daily Mobile Collection is enforced today for this batch, ONLY students who submitted their mobile
    // (Deposited or Admin-approved Mobile Not Brought) may receive On-Site check-in access.
    if (type === 'on-site' && targetStudentIds.length > 0) {
      const Batch = require('../models/Batch');
      const MobileCollectionSession = require('../models/MobileCollectionSession');
      const MobileCollectionRecord = require('../models/MobileCollectionRecord');
      const { CLEARED_STATUSES } = require('../utils/mobileCollectionHelper');

      const [mobBatch, mobSession] = await Promise.all([
        Batch.findById(batchId).select('requireMobileCollection').lean(),
        MobileCollectionSession.findOne({ batchId, dateStr }).select('isEnforced').lean()
      ]);

      const mobileEnforcedToday = !isSundayIST(dateStr) && Boolean(mobBatch?.requireMobileCollection || (mobSession && mobSession.isEnforced !== false));
      if (mobileEnforcedToday) {
        const clearedRecords = await MobileCollectionRecord.find({
          batchId,
          dateStr,
          studentId: { $in: targetStudentIds },
          $or: [
            { status: { $in: Array.from(CLEARED_STATUSES) } },
            { initialCheckInGranted: true },
            { depositCount: { $gte: 1 } }
          ]
        }).select('studentId').lean();

        const clearedIdSet = new Set(clearedRecords.map(r => r.studentId.toString()));
        const filtered = targetStudentIds.filter(id => clearedIdSet.has(id.toString()));
        if (filtered.length === 0) {
          return res.status(400).json({
            message: 'On-Site check-in access can only be granted to students who have physically submitted their mobile (Deposited) or have Admin-approved Mobile Not Brought today.'
          });
        }
        targetStudentIds = filtered;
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

    const [clusterSnapMap, scalingCtx] = await Promise.all([
      resolveClusterSnapshotMap(batchId, targetStudentIds),
      loadBatchScalingContext(batchId)
    ]);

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
    const existingDws = await DailyWorkload.find({ batchId, dateStr }).lean();
    for (const dw of existingDws) {
      existingWlByKey.set(dw.clusterKey || buildClusterKey(dw.clusterId), dw);
    }

    const batchFallbackWl = existingWlByKey.get('batch') || null;
    const clusterAWl = scalingCtx.clusterA ? existingWlByKey.get(scalingCtx.clusterA._id.toString()) : null;
    const resolvedHoursByKey = new Map();
    const dailyWlByKey = new Map();

    for (const [cKey, ids] of studentIdsByKey.entries()) {
      const cObjId = cKey === 'batch' ? null : cKey;
      const savedWl = respectClusterWorkloads ? (existingWlByKey.get(cKey) || clusterAWl || batchFallbackWl) : null;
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

    const effectiveGrantedIds = [];
    let skippedHolidayCount = 0;
    let skippedWfhExcludedCount = 0;
    const effectivePolicyByStudent = new Map();

    for (const studentId of targetStudentIds) {
      const sIdStr = studentId.toString();
      const snap = clusterSnapMap.get(sIdStr);
      const cKey = explicitKey || buildClusterKey(snap?.clusterId);
      const baseWl = existingWlByKey.get(cKey) || clusterAWl || batchFallbackWl || {
        onsiteAllocated: !isWfh,
        onsiteMinHours: effMinHours,
        onsiteMaxHours: effMaxHours,
        wfhAllocated: isWfh,
        wfhMinHours: effMinHours,
        wfhMaxHours: effMaxHours
      };
      const sourceForScaling = resolveClusterTier(snap?.clusterName || '') === 'B' && clusterAWl
        ? clusterAWl
        : {
            ...baseWl,
            ...(isWfh
              ? { wfhAllocated: true, wfhMinHours: resolvedHoursByKey.get(cKey)?.min ?? effMinHours, wfhMaxHours: resolvedHoursByKey.get(cKey)?.max ?? effMaxHours }
              : { onsiteAllocated: true, onsiteMinHours: resolvedHoursByKey.get(cKey)?.min ?? effMinHours, onsiteMaxHours: resolvedHoursByKey.get(cKey)?.max ?? effMaxHours })
          };

      const scaled = resolveStudentEffectiveDailyWorkload({
        baseWorkload: sourceForScaling,
        enrollment: snap?.enrollment || null,
        dateStr,
        festivalDateSet: scalingCtx.festivalDateSet
      });

      if (scaled?.holidayExempt) {
        skippedHolidayCount += 1;
        continue;
      }
      if (isWfh && scaled && !scaled.wfhAllocated) {
        skippedWfhExcludedCount += 1;
        continue;
      }

      const stMin = isWfh
        ? (scaled?.wfhMinHours ?? resolvedHoursByKey.get(cKey)?.min ?? effMinHours)
        : (scaled?.onsiteMinHours ?? resolvedHoursByKey.get(cKey)?.min ?? effMinHours);
      const stMax = isWfh
        ? (scaled?.wfhMaxHours ?? resolvedHoursByKey.get(cKey)?.max ?? effMaxHours)
        : (scaled?.onsiteMaxHours ?? resolvedHoursByKey.get(cKey)?.max ?? effMaxHours);

      effectivePolicyByStudent.set(sIdStr, {
        min: stMin,
        max: stMax,
        onsiteAllocated: Boolean(scaled?.onsiteAllocated ?? !isWfh),
        onsiteMinHours: scaled?.onsiteMinHours ?? stMin,
        onsiteMaxHours: scaled?.onsiteMaxHours ?? stMax,
        wfhAllocated: Boolean(scaled?.wfhAllocated ?? isWfh),
        wfhMinHours: scaled?.wfhMinHours ?? stMin,
        wfhMaxHours: scaled?.wfhMaxHours ?? stMax
      });
      effectiveGrantedIds.push(studentId);
    }

    const promises = effectiveGrantedIds.map(studentId => {
      const sIdStr = studentId.toString();
      const snap = clusterSnapMap.get(sIdStr);
      const pol = effectivePolicyByStudent.get(sIdStr);
      const updateData = {
        accessType: type,
        grantedBy: req.user._id,
        workHours: pol.min,
        minHours: pol.min,
        maxHours: pol.max,
        clusterId: snap?.clusterId || null,
        clusterNameSnapshot: snap?.clusterName || ''
      };
      if (isWfh) {
        updateData.wfhAllocated = true;
        updateData.wfhMinHours = pol.wfhMinHours;
        updateData.wfhMaxHours = pol.wfhMaxHours;
      } else {
        updateData.onsiteAllocated = true;
        updateData.onsiteMinHours = pol.onsiteMinHours;
        updateData.onsiteMaxHours = pol.onsiteMaxHours;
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
      const todayAttendances = effectiveGrantedIds.length > 0
        ? await Attendance.find({ studentId: { $in: effectiveGrantedIds }, dateStr })
        : [];

      for (const att of todayAttendances) {
        if (att.isActive && att.accessType && att.accessType !== type) {
          const prevElapsed = att.lastCheckInTime
            ? Math.max(0, Math.floor((Date.now() - new Date(att.lastCheckInTime).getTime()) / 1000))
            : 0;
          att.isActive = false;
          att.checkOutTime = Date.now();
          evaluateAttendanceRecord(att, prevElapsed);
        }

        const sIdStr = att.studentId.toString();
        const snap = clusterSnapMap.get(sIdStr);
        const pol = effectivePolicyByStudent.get(sIdStr);
        const cKey = explicitKey || buildClusterKey(snap?.clusterId);
        const dailyWl = dailyWlByKey.get(cKey);

        att.workHours = pol?.min ?? effMinHours;
        att.minRequiredHours = pol?.min ?? effMinHours;
        att.maxValidHours = pol?.max ?? effMaxHours;
        att.accessType = type;
        if (snap) {
          att.clusterId = snap.clusterId;
          att.clusterNameSnapshot = snap.clusterName;
        }

        if (pol) {
          att.onsiteAllocated = Boolean(pol.onsiteAllocated || (att.onsiteDurationSeconds || 0) > 0);
          att.onsiteMinHours = pol.onsiteMinHours;
          att.onsiteMaxHours = pol.onsiteMaxHours;
          att.wfhAllocated = Boolean(pol.wfhAllocated || (att.wfhDurationSeconds || 0) > 0);
          att.wfhMinHours = pol.wfhMinHours;
          att.wfhMaxHours = pol.wfhMaxHours;
        } else if (dailyWl) {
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

        if (isWfh && pol) {
          att.wfhAllocated = true;
          att.wfhMinHours = pol.wfhMinHours;
          att.wfhMaxHours = pol.wfhMaxHours;
        } else if (!isWfh && pol) {
          att.onsiteAllocated = true;
          att.onsiteMinHours = pol.onsiteMinHours;
          att.onsiteMaxHours = pol.onsiteMaxHours;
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
      effectiveGrantedIds.forEach(id => {
        emitToUser(id, 'checkin-access-updated', payload);
      });
    } catch (socketErr) {
      console.warn('Socket emit error in grantAccess:', socketErr.message);
    }

    try {
      const { invalidateStudentAnalyticsCache } = require('./analyticsController');
      effectiveGrantedIds.forEach(id => invalidateStudentAnalyticsCache(id));
    } catch {}

    const skippedCount = studentIds.length - targetStudentIds.length;
    const msgParts = [`Access granted to ${effectiveGrantedIds.length} student(s).`];
    if (skippedCount > 0) msgParts.push(`${skippedCount} leave student(s) skipped.`);
    if (skippedHolidayCount > 0) msgParts.push(`${skippedHolidayCount} Cluster B student(s) exempt for Holiday.`);
    if (skippedWfhExcludedCount > 0) msgParts.push(`${skippedWfhExcludedCount} Cluster B student(s) excluded Daily WFH.`);
    const message = msgParts.join(' ');

    res.status(200).json({ message, grantedCount: effectiveGrantedIds.length, skippedCount, skippedHolidayCount, skippedWfhExcludedCount });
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

    const Batch = require('../models/Batch');
    const [grants, leaves, yesterdayLeaves, allDailyWorkloads, yesterdayDailyWorkloads, batchEnrollments, prevTasks, batchClusters, batchDoc] = await Promise.all([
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
      Leave.find({
        status: 'approved',
        $or: [
          { startDate: yesterdayDateStr },
          {
            leaveType: 'multiple_days',
            startDate: { $lte: yesterdayDateStr },
            endDate: { $gte: yesterdayDateStr }
          }
        ]
      }).select('studentId reason leaveType startDate endDate status').lean(),
      batchId ? DailyWorkload.find({ batchId, dateStr }).lean() : Promise.resolve([]),
      batchId ? DailyWorkload.find({ batchId, dateStr: yesterdayDateStr }).lean() : Promise.resolve([]),
      batchId
        ? Enrollment.find({ batchId, status: 'approved' })
            .populate('clusterId', 'name color workloadType isDeleted')
            .select('studentId batchId clusterId clusterNameSnapshot clusterPreferences')
            .lean()
        : Promise.resolve([]),
      batchId
        ? Task.find({
            batchId,
            status: { $ne: 'draft' },
            isOptional: { $ne: true },
            $expr: {
              $lt: [{ $ifNull: ['$scheduledAt', '$createdAt'] }, todayStartIST]
            }
          }).select('_id title category batchId clusterId scheduledAt createdAt dueDate deadline isOptional').lean()
        : Promise.resolve([]),
      batchId
        ? Cluster.find({ batchId, isDeleted: false }).sort({ createdAt: 1 }).lean()
        : Promise.resolve([]),
      batchId
        ? Batch.findById(batchId).select('festivalDates').lean()
        : Promise.resolve(null)
    ]);

    const festivalDates = Array.isArray(batchDoc?.festivalDates) ? batchDoc.festivalDates : [];
    const festivalDateSet = buildFestivalDateSet(festivalDates);
    const todayFestival = festivalDates.find(f => f.dateStr === dateStr) || null;

    const dailyWorkloadsByCluster = buildWorkloadsByClusterMap(allDailyWorkloads);
    const yesterdayWorkloadsByCluster = buildWorkloadsByClusterMap(yesterdayDailyWorkloads);

    let previousWorkloadsDateStr = '';
    let previousWorkloadsByCluster = {};
    if (batchId) {
      if (yesterdayDailyWorkloads.length > 0) {
        previousWorkloadsDateStr = yesterdayDateStr;
        previousWorkloadsByCluster = { ...yesterdayWorkloadsByCluster };
      } else {
        const latestPrevDoc = await DailyWorkload.findOne({ batchId, dateStr: { $lt: dateStr } })
          .sort({ dateStr: -1 })
          .select('dateStr')
          .lean();
        if (latestPrevDoc?.dateStr) {
          previousWorkloadsDateStr = latestPrevDoc.dateStr;
          const latestPrevDocs = await DailyWorkload.find({ batchId, dateStr: latestPrevDoc.dateStr }).lean();
          previousWorkloadsByCluster = buildWorkloadsByClusterMap(latestPrevDocs);
        }
      }
    }
    const dailyWorkload = dailyWorkloadsByCluster[requestedClusterKey] || dailyWorkloadsByCluster['batch'] || null;

    const clusterByStudent = new Map();
    const enrollmentByStudent = new Map();
    for (const enr of batchEnrollments) {
      if (!enr.studentId) continue;
      const cDoc = enr.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted ? enr.clusterId : null;
      const sIdStr = enr.studentId.toString();
      enrollmentByStudent.set(sIdStr, { ...enr, clusterId: cDoc || enr.clusterId });
      clusterByStudent.set(sIdStr, {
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

    const { loadBatchAllocationVisibilityContext } = require('../utils/allocationQueryHelper');
    const [rawAttendances, prevTaskSubmissions, yesterdayAttendances, clusterMemberships, batchAllocCtx] = await Promise.all([
      Attendance.find({ studentId: { $in: eligibilityStudentIds }, dateStr }).lean(),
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
          }).select('studentId batchId clusterId dateStr onsiteDurationSeconds wfhDurationSeconds sessionDurationSeconds onsiteMinHours wfhMinHours onsiteMaxHours wfhMaxHours onsiteAllocated wfhAllocated isActive lastCheckInTime checkInTime checkOutTime status manualOverride isLeave leaveHours accessType').lean()
        : Promise.resolve([]),
      batchId && eligibilityStudentIds.length > 0
        ? ClusterMembership.find({
            batchId,
            studentId: { $in: eligibilityStudentIds }
          }).select('studentId batchId clusterId joinedAt leftAt shiftReason').lean()
        : Promise.resolve([]),
      batchId && eligibilityStudentIds.length > 0
        ? loadBatchAllocationVisibilityContext({ batchId, studentIds: eligibilityStudentIds })
        : Promise.resolve({ allocationsByStudentMap: new Map(), managedTaskIdsByBatch: new Map() })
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
          clusterId: cDoc || enr.clusterId || null,
          clusterNameSnapshot: enr.clusterNameSnapshot || (cDoc?.name || ''),
          clusterPreferences: enr.clusterPreferences || {}
        };
      });

    const { eligibilityByStudent, summary: eligibilityStats } = evaluateBatchEligibility({
      studentIds: eligibilityStudentIds,
      prevTaskIds,
      prevTasks,
      enrollments: eligibilityEnrollments,
      memberships: clusterMemberships,
      submissions: prevTaskSubmissions,
      yesterdayAttendances,
      yesterdayLeaves,
      yesterdayWorkloadsByCluster,
      yesterdayDateStr,
      allocationsByStudentMap: batchAllocCtx.allocationsByStudentMap,
      managedTaskIdsByBatch: batchAllocCtx.managedTaskIdsByBatch,
      yesterdayFestivalDateSet: festivalDateSet
    });
    const eligibilitySummary = {
      ...eligibilityStats,
      yesterdayDateStr
    };
    const { evaluateAttendanceRecord } = require('./attendanceController');
    const nowMs = Date.now();
    const clusterADoc = batchClusters.find(c => resolveClusterTier(c) === 'A') || null;
    const clusterADwToday = clusterADoc ? (dailyWorkloadsByCluster[clusterADoc._id.toString()] || dailyWorkloadsByCluster['batch'] || null) : (dailyWorkloadsByCluster['batch'] || null);
    const attendances = rawAttendances.map(a => {
      const sId = a.studentId?.toString();
      const sCluster = sId ? clusterByStudent.get(sId) : null;
      const sEnr = sId ? enrollmentByStudent.get(sId) : null;
      const cKey = buildClusterKey(sCluster?.clusterId || a.clusterId);
      const rawDwToday = dailyWorkloadsByCluster[cKey] || dailyWorkloadsByCluster['batch'] || null;
      const sourceDw = (sEnr && resolveClusterTier(sCluster?.clusterName || '') === 'B' && clusterADwToday)
        ? clusterADwToday
        : rawDwToday;
      const dwToday = sourceDw
        ? resolveStudentEffectiveDailyWorkload({
            baseWorkload: sourceDw,
            enrollment: sEnr,
            dateStr,
            festivalDateSet
          })
        : null;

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

      if (!a.isActive && !a.manualOverride && !a.isLeave && a.status !== 'Leave' && dwToday) {
        const synced = {
          ...a,
          onsiteAllocated: Boolean(dwToday.onsiteAllocated || (a.onsiteDurationSeconds || 0) > 0),
          onsiteMinHours: dwToday.onsiteMinHours ?? a.onsiteMinHours,
          onsiteMaxHours: dwToday.onsiteMaxHours ?? a.onsiteMaxHours,
          wfhAllocated: Boolean(dwToday.wfhAllocated || (a.wfhDurationSeconds || 0) > 0),
          wfhMinHours: dwToday.wfhMinHours ?? a.wfhMinHours,
          wfhMaxHours: dwToday.wfhMaxHours ?? a.wfhMaxHours
        };
        evaluateAttendanceRecord(synced, 0);
        return synced;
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

    const clusterBTierBreakdown = {
      totalStudents: 0,
      percentCounts: { 100: 0, 75: 0, 50: 0, 25: 0 },
      exclusionCounts: { noSunday: 0, noFestival: 0, noDailyWfh: 0 }
    };
    for (const enr of batchEnrollments || []) {
      const cDoc = enr?.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted ? enr.clusterId : null;
      if (resolveClusterTier(cDoc || enr?.clusterNameSnapshot || '') !== 'B') continue;
      const rawPct = Number(enr?.clusterPreferences?.workloadPercent);
      const pct = [100, 75, 50, 25].includes(rawPct) ? rawPct : 100;
      clusterBTierBreakdown.totalStudents += 1;
      clusterBTierBreakdown.percentCounts[pct] = (clusterBTierBreakdown.percentCounts[pct] || 0) + 1;
      if (enr?.clusterPreferences?.excludeSundayWorkload) clusterBTierBreakdown.exclusionCounts.noSunday += 1;
      if (enr?.clusterPreferences?.excludeFestivalWorkload) clusterBTierBreakdown.exclusionCounts.noFestival += 1;
      if (enr?.clusterPreferences?.excludeDailyWfhWorkload) clusterBTierBreakdown.exclusionCounts.noDailyWfh += 1;
    }

    res.status(200).json({
      grants: enrichedGrants,
      leaves,
      dailyWorkload,
      dailyWorkloadsByCluster,
      previousWorkloadsDateStr,
      previousWorkloadsByCluster,
      clusters: enrichedClusters,
      clusterBTierBreakdown,
      attendances,
      eligibilityByStudent,
      eligibilitySummary,
      festivalDates,
      todayFestival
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
      .populate('clusterId', 'name color workloadType isDeleted')
      .lean();
    const activeEnrollments = myEnrollments.filter(e => e.batchId && e.batchId.status === 'Active');
    const primaryEnrollment = activeEnrollments.length > 0 ? activeEnrollments[0] : (myEnrollments[0] || null);
    const primaryBatch = primaryEnrollment?.batchId || null;

    const clusterDoc = primaryEnrollment?.clusterId && typeof primaryEnrollment.clusterId === 'object' && !primaryEnrollment.clusterId.isDeleted
      ? primaryEnrollment.clusterId
      : null;
    const studentCluster = clusterDoc
      ? { _id: clusterDoc._id, name: clusterDoc.name, color: clusterDoc.color || 'indigo', workloadType: clusterDoc.workloadType || '' }
      : (primaryEnrollment?.clusterNameSnapshot
          ? { _id: primaryEnrollment.clusterId || null, name: primaryEnrollment.clusterNameSnapshot, color: 'indigo', workloadType: '' }
          : null);
    const studentClusterKey = buildClusterKey(studentCluster?._id);
    const festivalDateSet = buildFestivalDateSet(primaryBatch?.festivalDates || []);

    let dailyWl = null;
    let sourceWlForStudent = null;
    const studentTier = resolveClusterTier(clusterDoc || studentCluster?.name || '');
    if (primaryBatch) {
      const bId = primaryBatch._id || primaryBatch;
      const Cluster = require('../models/Cluster');
      const batchClusters = studentTier === 'B'
        ? await Cluster.find({ batchId: bId, isDeleted: false }).select('_id name workloadType').lean()
        : [];
      const clusterADoc = batchClusters.find(c => resolveClusterTier(c) === 'A') || null;
      const clusterAKey = clusterADoc ? buildClusterKey(clusterADoc._id) : '';

      // Prefer cluster-specific DailyWorkload; for Cluster B students scale from Cluster A (fallback 'batch')
      if (studentTier === 'B') {
        if (clusterAKey) {
          sourceWlForStudent = await DailyWorkload.findOne({ batchId: bId, clusterKey: clusterAKey, dateStr }).lean();
        }
        if (!sourceWlForStudent) {
          sourceWlForStudent = await DailyWorkload.findOne({ batchId: bId, clusterKey: 'batch', dateStr }).lean();
        }
      }
      if (studentClusterKey !== 'batch') {
        dailyWl = await DailyWorkload.findOne({ batchId: bId, clusterKey: studentClusterKey, dateStr }).lean();
      }
      if (!dailyWl) {
        dailyWl = await DailyWorkload.findOne({ batchId: bId, clusterKey: 'batch', dateStr }).lean();
      }

      const timerDw = dailyWl || sourceWlForStudent;
      const dwClusterArg = timerDw?.clusterId || null;
      const currentISTTime = getISTTimeStr();
      if (timerDw && timerDw.autoOnsiteCheckoutEnabled && !timerDw.autoOnsiteCheckoutDone && currentISTTime >= normalizeHHmm(timerDw.autoOnsiteCheckoutTime, '17:00')) {
        await triggerAutoOnsiteCheckoutAndRevoke(bId, dateStr, dwClusterArg);
      }
      if (timerDw && timerDw.autoWfhEnabled && !timerDw.autoWfhGranted && currentISTTime >= normalizeHHmm(timerDw.autoWfhTime, '19:00')) {
        await triggerAutoWfhGrant(bId, dateStr, dwClusterArg);
        if (studentClusterKey !== 'batch') {
          dailyWl = await DailyWorkload.findOne({ batchId: bId, clusterKey: studentClusterKey, dateStr }).lean();
        }
        if (!dailyWl) {
          dailyWl = await DailyWorkload.findOne({ batchId: bId, clusterKey: 'batch', dateStr }).lean();
        }
      }
    }

    const rawBaseForStudent = (studentTier === 'B' && sourceWlForStudent)
      ? sourceWlForStudent
      : ((studentTier === 'B' && String(dailyWl?.notes || '').startsWith('Auto-calculated from Cluster A')) ? null : dailyWl);

    const baseDwForStudent = rawBaseForStudent || {
      onsiteAllocated: true,
      onsiteMinHours: primaryBatch?.onsiteMinHours !== undefined ? Number(primaryBatch.onsiteMinHours) : 2,
      onsiteMaxHours: primaryBatch?.onsiteMaxHours !== undefined ? Number(primaryBatch.onsiteMaxHours) : 10,
      wfhAllocated: true,
      wfhMinHours: primaryBatch?.wfhMinHours !== undefined ? Number(primaryBatch.wfhMinHours) : 3,
      wfhMaxHours: primaryBatch?.wfhMaxHours !== undefined ? Number(primaryBatch.wfhMaxHours) : 10,
      autoWfhEnabled: Boolean(primaryBatch?.autoWfhEnabled),
      autoWfhTime: primaryBatch?.autoWfhTime || '19:00'
    };
    const effectiveDw = resolveStudentEffectiveDailyWorkload({
      baseWorkload: baseDwForStudent,
      enrollment: primaryEnrollment,
      clusterTier: clusterDoc?.workloadType || '',
      dateStr,
      festivalDateSet
    }) || baseDwForStudent;

    const policy = {
      onsiteMinHours: effectiveDw.onsiteMinHours !== undefined ? Number(effectiveDw.onsiteMinHours) : (primaryBatch?.onsiteMinHours !== undefined ? Number(primaryBatch.onsiteMinHours) : 2),
      onsiteMaxHours: effectiveDw.onsiteMaxHours !== undefined ? Number(effectiveDw.onsiteMaxHours) : (primaryBatch?.onsiteMaxHours !== undefined ? Number(primaryBatch.onsiteMaxHours) : 10),
      wfhMinHours: effectiveDw.wfhMinHours !== undefined ? Number(effectiveDw.wfhMinHours) : (primaryBatch?.wfhMinHours !== undefined ? Number(primaryBatch.wfhMinHours) : 3),
      wfhMaxHours: effectiveDw.wfhMaxHours !== undefined ? Number(effectiveDw.wfhMaxHours) : (primaryBatch?.wfhMaxHours !== undefined ? Number(primaryBatch.wfhMaxHours) : 10),
      checkInTime: primaryBatch?.checkInTime || '09:00',
      checkOutTime: primaryBatch?.checkOutTime || '23:59',
      batchName: primaryBatch?.batchName || '',
      cluster: studentCluster,
      appliedWorkloadPercent: effectiveDw.appliedWorkloadPercent ?? 100,
      holidayExempt: Boolean(effectiveDw.holidayExempt),
      holidayReason: effectiveDw.holidayReason || ''
    };

    const grants = await CheckInAccess.find({ studentId: req.user._id, dateStr });
    const { hasActiveTemporaryAccess } = require('../utils/disciplinaryPolicy');
    const MobileCollectionSession = require('../models/MobileCollectionSession');
    const MobileCollectionRecord = require('../models/MobileCollectionRecord');
    const { evaluateMobileCheckInRestriction } = require('../utils/mobileCollectionHelper');
    const hasTempAccessToday = hasActiveTemporaryAccess(req.user, dateStr);
    const tempAccess = {
      active: Boolean(hasTempAccessToday),
      dateStr: req.user?.tempAccessDateStr || '',
      withoutCheckIn: Boolean(hasTempAccessToday && req.user?.tempAccessWithoutCheckIn),
      reason: hasTempAccessToday ? (req.user?.tempAccessReason || '') : ''
    };

    const activeBatchIds = myEnrollments.map(e => e.batchId?._id?.toString() || e.batchId?.toString()).filter(Boolean);
    const activeGrants = grants.filter(g => g.batchId && activeBatchIds.includes(g.batchId.toString()));
    const primaryGrant = grants.length > 0
      ? (activeGrants.length > 0 ? (activeGrants.find(g => g.accessType === 'wfh') || activeGrants[0]) : grants[0])
      : null;

    const specialDay = resolveSpecialDayContext({ dateStr, festivalDates: primaryBatch?.festivalDates });
    const isSundayToday = specialDay.isSundaySpecial;
    const isFestivalToday = specialDay.isFestivalSpecial;
    const isWfhOnlySpecial = specialDay.wfhOnly;
    const mobBatchId = primaryGrant?.batchId || primaryBatch?._id || null;
    let mobileCollection = {
      enforced: false,
      sessionActive: false,
      status: 'none',
      checkInBlocked: false,
      sundayExempt: isSundayToday,
      festivalExempt: isFestivalToday,
      festivalName: specialDay.festivalName,
      specialType: specialDay.specialType,
      specialTheme: specialDay.theme,
      message: ''
    };
    if (mobBatchId) {
      const [mobSession, mobRecord] = await Promise.all([
        MobileCollectionSession.findOne({ batchId: mobBatchId, dateStr }).select('sessionCode isActive isEnforced autoEnableCheckInOnConfirm qrRotatedAt').lean(),
        MobileCollectionRecord.findOne({ studentId: req.user._id, batchId: mobBatchId, dateStr }).select('status scannedAt confirmedAt returnedAt depositCount initialCheckInGranted checkInOnHold checkInHoldAt checkInHoldReason notBroughtReason notBroughtRequestedAt adminReviewNote deviceTag').lean()
      ]);
      const resolvedMobAccessType = isWfhOnlySpecial
        ? 'wfh'
        : (primaryGrant?.accessType || ((!effectiveDw.onsiteAllocated && effectiveDw.wfhAllocated) ? 'wfh' : 'on-site'));
      const gate = evaluateMobileCheckInRestriction({
        batch: primaryBatch,
        session: mobSession,
        record: mobRecord,
        accessType: resolvedMobAccessType,
        isTempAccessWithoutCheckIn: tempAccess.withoutCheckIn,
        dateStr,
        isSunday: isWfhOnlySpecial
      });
      mobileCollection = {
        enforced: Boolean(gate.enforced),
        sessionActive: Boolean(mobSession?.isActive),
        sessionCode: mobSession?.sessionCode || '',
        batchId: mobBatchId,
        status: mobRecord?.status || (gate.enforced ? 'not_submitted' : 'none'),
        checkInBlocked: Boolean(gate.enforced && !gate.allowed),
        sundayExempt: Boolean(gate.sundayExempt || isSundayToday),
        festivalExempt: isFestivalToday,
        festivalName: specialDay.festivalName,
        specialType: specialDay.specialType,
        specialTheme: specialDay.theme,
        checkInOnHold: Boolean(mobRecord?.checkInOnHold || gate.onHold),
        checkInHoldAt: mobRecord?.checkInHoldAt || null,
        checkInHoldReason: mobRecord?.checkInHoldReason || '',
        depositCount: Number(mobRecord?.depositCount || 0),
        initialCheckInGranted: Boolean(mobRecord?.initialCheckInGranted || gate.initialCleared),
        message: gate.message || '',
        scannedAt: mobRecord?.scannedAt || null,
        confirmedAt: mobRecord?.confirmedAt || null,
        returnedAt: mobRecord?.returnedAt || null,
        notBroughtReason: mobRecord?.notBroughtReason || '',
        notBroughtRequestedAt: mobRecord?.notBroughtRequestedAt || null,
        adminReviewNote: mobRecord?.adminReviewNote || '',
        deviceTag: mobRecord?.deviceTag || ''
      };
    }

    if (grants.length === 0) {
      const hasSavedSpecialWfhLoad = Boolean(
        isWfhOnlySpecial &&
        (dailyWl || sourceWlForStudent) &&
        !effectiveDw.holidayExempt &&
        effectiveDw.wfhAllocated
      );
      if (hasSavedSpecialWfhLoad) {
        return res.status(200).json({
          hasAccess: true,
          sundayAutoUnlocked: isSundayToday,
          festivalAutoUnlocked: isFestivalToday,
          isSundaySpecial: isSundayToday,
          isFestivalSpecial: isFestivalToday,
          festivalName: specialDay.festivalName,
          specialType: specialDay.specialType,
          specialTheme: specialDay.theme,
          bonusMultiplier: specialDay.multiplier,
          specialDateStr: dateStr,
          accessType: 'wfh',
          workHours: policy.wfhMinHours,
          minHours: policy.wfhMinHours,
          maxHours: policy.wfhMaxHours,
          tempAccess,
          mobileCollection,
          policy,
          cluster: studentCluster,
          appliedWorkloadPercent: policy.appliedWorkloadPercent,
          holidayExempt: policy.holidayExempt,
          holidayReason: policy.holidayReason,
          dailyWorkload: {
            clusterId: dailyWl?.clusterId || null,
            onsiteAllocated: false,
            onsiteMinHours: policy.onsiteMinHours,
            onsiteMaxHours: policy.onsiteMaxHours,
            wfhAllocated: true,
            wfhMinHours: policy.wfhMinHours,
            wfhMaxHours: policy.wfhMaxHours,
            autoWfhEnabled: Boolean(dailyWl?.autoWfhEnabled),
            autoWfhTime: dailyWl?.autoWfhTime || '19:00',
            autoWfhGranted: Boolean(dailyWl?.autoWfhGranted),
            appliedWorkloadPercent: policy.appliedWorkloadPercent,
            holidayExempt: policy.holidayExempt,
            holidayReason: policy.holidayReason
          }
        });
      }

      return res.status(200).json({
        hasAccess: false,
        isSundaySpecial: isSundayToday,
        isFestivalSpecial: isFestivalToday,
        festivalName: specialDay.festivalName,
        specialType: specialDay.specialType,
        specialTheme: specialDay.theme,
        bonusMultiplier: specialDay.multiplier,
        specialDateStr: dateStr,
        tempAccess,
        mobileCollection,
        policy,
        cluster: studentCluster,
        appliedWorkloadPercent: policy.appliedWorkloadPercent,
        holidayExempt: policy.holidayExempt,
        holidayReason: policy.holidayReason,
        minHours: policy.onsiteMinHours,
        maxHours: policy.onsiteMaxHours,
        dailyWorkload: {
          clusterId: dailyWl?.clusterId || null,
          onsiteAllocated: effectiveDw.holidayExempt ? false : Boolean(effectiveDw?.onsiteAllocated),
          onsiteMinHours: policy.onsiteMinHours,
          onsiteMaxHours: policy.onsiteMaxHours,
          wfhAllocated: effectiveDw.holidayExempt ? false : Boolean(effectiveDw?.wfhAllocated),
          wfhMinHours: policy.wfhMinHours,
          wfhMaxHours: policy.wfhMaxHours,
          autoWfhEnabled: Boolean(dailyWl?.autoWfhEnabled),
          autoWfhTime: dailyWl?.autoWfhTime || '19:00',
          autoWfhGranted: Boolean(dailyWl?.autoWfhGranted),
          appliedWorkloadPercent: policy.appliedWorkloadPercent,
          holidayExempt: policy.holidayExempt,
          holidayReason: policy.holidayReason
        }
      });
    }

    const isWfh = primaryGrant.accessType === 'wfh';
    const effMin = primaryGrant.minHours || primaryGrant.workHours || (isWfh ? policy.wfhMinHours : policy.onsiteMinHours);
    const effMax = primaryGrant.maxHours || (isWfh ? policy.wfhMaxHours : policy.onsiteMaxHours);
    const effectiveHasAccess = isWfh ? true : !mobileCollection.checkInBlocked;

    res.status(200).json({
      hasAccess: effectiveHasAccess,
      isSundaySpecial: isSundayToday,
      isFestivalSpecial: isFestivalToday,
      festivalName: specialDay.festivalName,
      specialType: specialDay.specialType,
      specialTheme: specialDay.theme,
      bonusMultiplier: specialDay.multiplier,
      specialDateStr: dateStr,
      tempAccess,
      mobileCollection,
      accessType: primaryGrant.accessType,
      workHours: primaryGrant.workHours || effMin,
      minHours: effMin,
      maxHours: effMax,
      policy,
      cluster: studentCluster,
      appliedWorkloadPercent: policy.appliedWorkloadPercent,
      holidayExempt: policy.holidayExempt,
      holidayReason: policy.holidayReason,
      dailyWorkload: {
        clusterId: dailyWl?.clusterId || null,
        onsiteAllocated: effectiveDw.holidayExempt ? false : Boolean((effectiveDw?.onsiteAllocated ?? dailyWl?.onsiteAllocated) || primaryGrant.onsiteAllocated),
        onsiteMinHours: policy.onsiteMinHours ?? primaryGrant.onsiteMinHours ?? 2,
        onsiteMaxHours: policy.onsiteMaxHours ?? primaryGrant.onsiteMaxHours ?? 10,
        wfhAllocated: effectiveDw.holidayExempt ? false : Boolean((effectiveDw?.wfhAllocated ?? dailyWl?.wfhAllocated) || primaryGrant.wfhAllocated || isWfh),
        wfhMinHours: policy.wfhMinHours ?? primaryGrant.wfhMinHours ?? 3,
        wfhMaxHours: policy.wfhMaxHours ?? primaryGrant.wfhMaxHours ?? 10,
        autoWfhEnabled: Boolean(dailyWl?.autoWfhEnabled),
        autoWfhTime: dailyWl?.autoWfhTime || '19:00',
        autoWfhGranted: Boolean(dailyWl?.autoWfhGranted),
        appliedWorkloadPercent: policy.appliedWorkloadPercent,
        holidayExempt: policy.holidayExempt,
        holidayReason: policy.holidayReason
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
// Internal helper: sync CheckInAccess & Attendance records for students scoped to one cluster workload
const syncScopedStudentsForWorkload = async ({
  batchId,
  dateStr,
  clusterKey,
  effectiveClusterId,
  setFields,
  currentISTTime,
  saveOnly,
  dedicatedClusterKeys,
  scalingCtx = null,
  DailyWorkload,
  Enrollment,
  Attendance,
  evaluateAttendanceRecord
}) => {
  if (!saveOnly && setFields.autoWfhEnabled && currentISTTime >= setFields.autoWfhTime) {
    await triggerAutoWfhGrant(batchId, dateStr, effectiveClusterId);
  }

  if (setFields.autoOnsiteCheckoutEnabled && currentISTTime >= setFields.autoOnsiteCheckoutTime) {
    await triggerAutoOnsiteCheckoutAndRevoke(batchId, dateStr, effectiveClusterId);
  }

  const ctx = scalingCtx || (await loadBatchScalingContext(batchId));
  const enrollmentQuery = { batchId, status: 'approved' };
  if (effectiveClusterId) {
    enrollmentQuery.clusterId = effectiveClusterId;
  }
  const clusterEnrollments = await Enrollment.find(enrollmentQuery)
    .populate('clusterId', 'name workloadType isDeleted')
    .select('studentId clusterId clusterNameSnapshot clusterPreferences')
    .lean();
  const enrollmentByStuId = new Map(
    clusterEnrollments.map(e => [normalizeIdStr(e.studentId), e])
  );
  let scopedStudentIds = clusterEnrollments.map(e => e.studentId);

  if (clusterKey === 'batch') {
    let dedicatedKeys = dedicatedClusterKeys;
    if (!dedicatedKeys) {
      const clusterWorkloadsToday = await DailyWorkload.find({
        batchId,
        dateStr,
        clusterKey: { $ne: 'batch' }
      }).select('clusterKey').lean();
      dedicatedKeys = new Set(clusterWorkloadsToday.map(w => w.clusterKey));
    }
    if (dedicatedKeys.size > 0) {
      scopedStudentIds = clusterEnrollments
        .filter(e => !dedicatedKeys.has(normalizeIdStr(e.clusterId)))
        .map(e => e.studentId);
    }
  }

  const scopedSet = new Set(scopedStudentIds.map(id => id.toString()));
  const existingGrants = scopedStudentIds.length > 0
    ? await CheckInAccess.find({
        batchId,
        dateStr,
        studentId: { $in: scopedStudentIds }
      }).select('studentId accessType').lean()
    : [];

  const filteredGrants = existingGrants.filter(g => scopedSet.has(g.studentId.toString()));
  const grantedIds = filteredGrants.map(g => g.studentId);
  const grantTypeMap = new Map(filteredGrants.map(g => [g.studentId.toString(), g.accessType || 'on-site']));
  const studentIds = saveOnly ? grantedIds : scopedStudentIds;

  const resolveStuPolicy = (stuIdStr) => {
    const enr = enrollmentByStuId.get(stuIdStr) || ctx.enrollmentByStudentId.get(stuIdStr) || null;
    const cTier = enr?.clusterId?.workloadType || '';
    return resolveStudentEffectiveDailyWorkload({
      baseWorkload: setFields,
      enrollment: enr,
      clusterTier: cTier,
      dateStr,
      festivalDateSet: ctx.festivalDateSet
    }) || setFields;
  };

  if (filteredGrants.length > 0) {
    const grantBulkOps = filteredGrants.map(g => {
      const stuIdStr = g.studentId.toString();
      const eff = resolveStuPolicy(stuIdStr);
      const isWfh = g.accessType === 'wfh';
      const activeMin = isWfh ? eff.wfhMinHours : eff.onsiteMinHours;
      const activeMax = isWfh ? eff.wfhMaxHours : eff.onsiteMaxHours;
      return {
        updateOne: {
          filter: { _id: g._id },
          update: {
            $set: {
              workHours: activeMin,
              minHours: activeMin,
              maxHours: activeMax,
              onsiteAllocated: eff.onsiteAllocated,
              onsiteMinHours: eff.onsiteMinHours,
              onsiteMaxHours: eff.onsiteMaxHours,
              wfhAllocated: eff.wfhAllocated,
              wfhMinHours: eff.wfhMinHours,
              wfhMaxHours: eff.wfhMaxHours
            }
          }
        }
      };
    });
    await CheckInAccess.bulkWrite(grantBulkOps);
  }

  const attendances = studentIds.length > 0
    ? await Attendance.find({ studentId: { $in: studentIds }, dateStr })
    : [];

  for (const att of attendances) {
    const stuIdStr = att.studentId.toString();
    const eff = resolveStuPolicy(stuIdStr);
    const mode = att.accessType || grantTypeMap.get(stuIdStr) || 'on-site';
    const activeMin = mode === 'wfh' ? eff.wfhMinHours : eff.onsiteMinHours;
    const activeMax = mode === 'wfh' ? eff.wfhMaxHours : eff.onsiteMaxHours;
    att.workHours = activeMin;
    att.minRequiredHours = activeMin;
    att.maxValidHours = activeMax;
    att.onsiteAllocated = Boolean(eff.onsiteAllocated || (att.onsiteDurationSeconds || 0) > 0);
    att.onsiteMinHours = eff.onsiteMinHours;
    att.onsiteMaxHours = eff.onsiteMaxHours;
    att.wfhAllocated = Boolean(eff.wfhAllocated || (att.wfhDurationSeconds || 0) > 0);
    att.wfhMinHours = eff.wfhMinHours;
    att.wfhMaxHours = eff.wfhMaxHours;
    if (!att.isActive) {
      evaluateAttendanceRecord(att, 0);
    }
    await att.save();
  }

  return attendances.length;
};

// @desc    Save or update daily workload allocation (On-Site / WFH / Auto-Schedule)
// @route   POST /api/checkin-access/workload
// @access  Private (Mentor/Admin)
const saveDailyWorkload = async (req, res) => {
  try {
    const { batchId, dateStr: reqDateStr, saveOnly, autoCalculateClusterB = true } = req.body;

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
    const currentISTTime = getISTTimeStr();
    const { clusterKey, effectiveClusterId, setFields, batchAutoFields } = normalizeWorkloadFields(req.body, currentISTTime);
    const scalingCtx = await loadBatchScalingContext(batchId);

    const workload = await DailyWorkload.findOneAndUpdate(
      { batchId, clusterKey, dateStr },
      {
        $set: {
          ...setFields,
          updatedBy: req.user._id
        },
        $setOnInsert: {
          restrictedToGranted: false
        }
      },
      { upsert: true, returnDocument: 'after' }
    );

    if (batchAutoFields) {
      await Batch.findByIdAndUpdate(batchId, { $set: batchAutoFields });
    }

    let updatedAttendancesCount = await syncScopedStudentsForWorkload({
      batchId,
      dateStr,
      clusterKey,
      effectiveClusterId,
      setFields,
      currentISTTime,
      saveOnly: Boolean(saveOnly),
      scalingCtx,
      DailyWorkload,
      Enrollment,
      Attendance,
      evaluateAttendanceRecord
    });

    // Auto-calculate and persist Cluster B DailyWorkload whenever Cluster A or Batch Default is saved
    let autoClusterBWorkload = null;
    const isSourceForClusterB = clusterKey === 'batch' ||
      (scalingCtx.clusterA && scalingCtx.clusterA._id.toString() === clusterKey);
    if (autoCalculateClusterB !== false && isSourceForClusterB && scalingCtx.clusterB) {
      const derived = await autoSyncClusterBDailyWorkloadFromSource({
        batchId,
        dateStr,
        sourceWorkload: workload.toObject ? workload.toObject() : workload,
        updatedBy: req.user._id,
        DailyWorkload
      });
      if (derived) {
        autoClusterBWorkload = derived;
        const bKey = buildClusterKey(derived.clusterId);
        // Pass unscaled Cluster A/Batch workload so each Cluster B student scales cleanly by their exact % once
        updatedAttendancesCount += await syncScopedStudentsForWorkload({
          batchId,
          dateStr,
          clusterKey: bKey,
          effectiveClusterId: derived.clusterId,
          setFields: workload.toObject ? workload.toObject() : workload,
          currentISTTime,
          saveOnly: Boolean(saveOnly),
          scalingCtx,
          DailyWorkload,
          Enrollment,
          Attendance,
          evaluateAttendanceRecord
        });
      }
    }

    const allTodayWorkloads = await DailyWorkload.find({ batchId, dateStr }).lean();
    const dailyWorkloadsByCluster = buildWorkloadsByClusterMap(allTodayWorkloads);

    try {
      const { emitToBatch } = require('../sockets/socketHandlers');
      emitToBatch(batchId.toString(), 'daily-workload-updated', {
        batchId,
        clusterId: effectiveClusterId,
        clusterKey,
        dateStr,
        workload,
        autoClusterBWorkload,
        dailyWorkloadsByCluster,
        updatedBy: req.user._id.toString()
      });
    } catch (e) {}

    try {
      require('./analyticsController').invalidateStudentAnalyticsCache();
    } catch {}

    // Re-sync this week's published Cluster B task schedule timings whenever Cluster A/Batch working hours change
    if (isSourceForClusterB) {
      resyncClusterBTaskTimingsForDate({ batchId, dateStr, actor: req.user });
    }

    res.status(200).json({
      success: true,
      message: saveOnly
        ? 'Daily workload rules saved. Cluster B hours auto-calculated; use Activate Daily Workload to grant access.'
        : 'Daily workload policy updated and attendance re-evaluated successfully.',
      workload,
      autoClusterBWorkload,
      dailyWorkloadsByCluster,
      updatedAttendancesCount
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Non-blocking helper to re-sync Cluster B task release/due schedule windows in this week
 * whenever Cluster A / Batch working hours change on `dateStr`.
 */
const resyncClusterBTaskTimingsForDate = ({ batchId, dateStr, actor }) => {
  try {
    const Task = require('../models/Task');
    const StudentTaskAllocation = require('../models/StudentTaskAllocation');
    const { autoSyncClusterBWorkloadForPublishedTasks } = require('./workloadPublicationController');
    const { resolveTaskEffectiveISTDateStr } = require('../utils/weeklyWorkloadPublication');
    StudentTaskAllocation.find({
      batchId,
      weekStartDate: { $lte: dateStr },
      weekEndDate: { $gte: dateStr },
      status: 'active'
    })
      .select('taskId')
      .lean()
      .then(existingAllocs => {
        if (!Array.isArray(existingAllocs) || existingAllocs.length === 0) return null;
        const allocatedIds = Array.from(new Set(existingAllocs.map(a => a.taskId).filter(Boolean)));
        if (allocatedIds.length === 0) return null;
        return Task.find({ _id: { $in: allocatedIds }, batchId, status: { $ne: 'draft' } })
          .select('_id batchId clusterId clusterNameSnapshot category workloadCategory scheduledAt dueDate status')
          .lean()
          .then(sameDayTasks => {
            const matched = sameDayTasks.filter(t => resolveTaskEffectiveISTDateStr(t) === dateStr);
            if (matched.length > 0) {
              return autoSyncClusterBWorkloadForPublishedTasks({
                batchId,
                tasks: matched,
                actor,
                restrictToTaskIds: true
              });
            }
            return null;
          });
      })
      .catch(() => {});
  } catch {}
};

// @desc    Bulk save or update daily workloads for multiple clusters (Batch Default, Cluster A, Cluster B, etc.) in one call
// @route   POST /api/checkin-access/workloads/bulk
// @access  Private (Mentor/Admin)
const saveBulkDailyWorkloads = async (req, res) => {
  try {
    const { batchId, dateStr: reqDateStr, workloads: rawWorkloads, saveOnly, autoCalculateClusterB = true } = req.body;

    if (!batchId) {
      return res.status(400).json({ message: 'batchId is required.' });
    }
    if (!Array.isArray(rawWorkloads) || rawWorkloads.length === 0) {
      return res.status(400).json({ message: 'workloads array must contain at least one cluster entry.' });
    }

    const dateStr = reqDateStr || getISTDateStr();
    const DailyWorkload = require('../models/DailyWorkload');
    const Enrollment = require('../models/Enrollment');
    const Attendance = require('../models/Attendance');
    const Batch = require('../models/Batch');
    const { evaluateAttendanceRecord } = require('./attendanceController');

    await DailyWorkload.ensureClusterIndexes();
    const scalingCtx = await loadBatchScalingContext(batchId);
    const currentISTTime = getISTTimeStr();
    const normalizedEntries = dedupeBulkWorkloads(rawWorkloads, currentISTTime);
    if (normalizedEntries.length === 0) {
      return res.status(400).json({ message: 'No valid workload entries provided.' });
    }

    const cAIdStr = scalingCtx.clusterA?._id?.toString();
    const cBIdStr = scalingCtx.clusterB?._id?.toString();
    let bulkSourceEntry = null;
    if (autoCalculateClusterB !== false && scalingCtx.clusterB) {
      bulkSourceEntry =
        (cAIdStr && normalizedEntries.find(e => e.clusterKey === cAIdStr)) ||
        normalizedEntries.find(e => e.clusterKey === 'batch') ||
        null;
      if (bulkSourceEntry) {
        const bIdx = normalizedEntries.findIndex(e => e.clusterKey === cBIdStr);
        const derived = deriveClusterBWorkloadFromSource({
          sourceWorkload: bulkSourceEntry.setFields,
          clusterBId: scalingCtx.clusterB._id,
          clusterBEnrollments: scalingCtx.clusterBEnrollments,
          existingClusterBWorkload: bIdx >= 0 ? normalizedEntries[bIdx].setFields : null,
          dateStr,
          festivalDateSet: scalingCtx.festivalDateSet
        });
        if (derived) {
          const derivedNorm = normalizeWorkloadFields(derived, currentISTTime);
          if (bIdx >= 0) {
            normalizedEntries[bIdx] = derivedNorm;
          } else {
            normalizedEntries.push(derivedNorm);
          }
        }
      }
    }

    const effectiveSaveOnly = saveOnly !== undefined ? Boolean(saveOnly) : true;

    const savedWorkloads = await Promise.all(
      normalizedEntries.map(({ clusterKey, setFields }) =>
        DailyWorkload.findOneAndUpdate(
          { batchId, clusterKey, dateStr },
          {
            $set: {
              ...setFields,
              updatedBy: req.user._id
            },
            $setOnInsert: {
              restrictedToGranted: false
            }
          },
          { upsert: true, returnDocument: 'after' }
        )
      )
    );

    const batchEntry = normalizedEntries.find(e => e.batchAutoFields);
    if (batchEntry?.batchAutoFields) {
      await Batch.findByIdAndUpdate(batchId, { $set: batchEntry.batchAutoFields });
    }

    const allTodayWorkloads = await DailyWorkload.find({ batchId, dateStr }).lean();
    const dailyWorkloadsByCluster = buildWorkloadsByClusterMap(allTodayWorkloads);
    const dedicatedClusterKeys = new Set(
      allTodayWorkloads
        .filter(w => (w.clusterKey || buildClusterKey(w.clusterId)) !== 'batch')
        .map(w => w.clusterKey || buildClusterKey(w.clusterId))
    );

    const updatedCounts = await Promise.all(
      normalizedEntries.map(({ clusterKey, effectiveClusterId, setFields }) =>
        syncScopedStudentsForWorkload({
          batchId,
          dateStr,
          clusterKey,
          effectiveClusterId,
          // Use unscaled Cluster A / Batch source fields for Cluster B students so each scales once by exact %
          setFields: (cBIdStr && clusterKey === cBIdStr && bulkSourceEntry) ? bulkSourceEntry.setFields : setFields,
          currentISTTime,
          saveOnly: effectiveSaveOnly,
          dedicatedClusterKeys,
          scalingCtx,
          DailyWorkload,
          Enrollment,
          Attendance,
          evaluateAttendanceRecord
        })
      )
    );
    const updatedAttendancesCount = updatedCounts.reduce((acc, c) => acc + c, 0);

    try {
      const { emitToBatch } = require('../sockets/socketHandlers');
      emitToBatch(batchId.toString(), 'daily-workload-updated', {
        batchId,
        dateStr,
        bulk: true,
        dailyWorkloadsByCluster,
        updatedBy: req.user._id.toString()
      });
    } catch (e) {}

    try {
      require('./analyticsController').invalidateStudentAnalyticsCache();
    } catch {}

    const touchedSource = normalizedEntries.some(e => e.clusterKey === 'batch' || (cAIdStr && e.clusterKey === cAIdStr));
    if (touchedSource) {
      resyncClusterBTaskTimingsForDate({ batchId, dateStr, actor: req.user });
    }

    res.status(200).json({
      success: true,
      message: `Saved workloads for ${savedWorkloads.length} cluster target(s) (Cluster B auto-calculated).`,
      count: savedWorkloads.length,
      workloads: savedWorkloads,
      dailyWorkloadsByCluster,
      updatedAttendancesCount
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
    const scalingCtx = await loadBatchScalingContext(batchId);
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

    const isSourceForClusterB = clusterKey === 'batch' ||
      (scalingCtx.clusterA && scalingCtx.clusterA._id.toString() === clusterKey);
    if (req.body.autoCalculateClusterB !== false && isSourceForClusterB && scalingCtx.clusterB) {
      await autoSyncClusterBDailyWorkloadFromSource({
        batchId,
        dateStr,
        sourceWorkload: workload.toObject ? workload.toObject() : workload,
        updatedBy: req.user._id,
        DailyWorkload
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

    const clusterAKey = scalingCtx.clusterA?._id?.toString() || '';
    const resolveStudentPolicy = (sIdStr, isLeave) => {
      const snap = clusterSnapMap.get(sIdStr);
      const isClusterB = resolveClusterTier(snap?.clusterWorkloadType || snap?.clusterName || '') === 'B';
      const stKey = isClusterB
        ? (clusterAKey && wlByKey.has(clusterAKey) ? clusterAKey : (wlByKey.has('batch') ? 'batch' : buildClusterKey(snap?.clusterId)))
        : (respectClusterWorkloads ? buildClusterKey(snap?.clusterId) : clusterKey);
      const rawBase = (respectClusterWorkloads && wlByKey.get(stKey)) || workload;
      const baseDw = (isClusterB && String(rawBase?.notes || '').startsWith('Auto-calculated from Cluster A'))
        ? (wlByKey.get(clusterAKey) || wlByKey.get('batch') || workload)
        : rawBase;
      const dw = resolveStudentEffectiveDailyWorkload({
        baseWorkload: baseDw,
        enrollment: snap?.enrollment,
        clusterTier: snap?.clusterWorkloadType || '',
        dateStr,
        festivalDateSet: scalingCtx.festivalDateSet
      }) || baseDw;

      if (dw.holidayExempt) {
        return {
          snap,
          holidayExempt: true,
          holidayReason: dw.holidayReason || 'Holiday exemption',
          studentOnsite: false,
          studentWfh: false,
          studentAccessType: 'on-site',
          onsiteMin: 0,
          onsiteMax: 0,
          wfhMin: 0,
          wfhMax: 0,
          activeMin: 0,
          activeMax: 0
        };
      }

      const stOnsiteEnabled = Boolean(dw.onsiteAllocated);
      const stWfhEnabled = Boolean(dw.wfhAllocated);
      const stOnsiteMin = dw.onsiteMinHours !== undefined ? Number(dw.onsiteMinHours) : effOnsiteMin;
      const stOnsiteMax = dw.onsiteMaxHours !== undefined ? Number(dw.onsiteMaxHours) : effOnsiteMax;
      const stWfhMin = dw.wfhMinHours !== undefined ? Number(dw.wfhMinHours) : effWfhMin;
      const stWfhMax = dw.wfhMaxHours !== undefined ? Number(dw.wfhMaxHours) : effWfhMax;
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
        holidayExempt: false,
        holidayReason: '',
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

    const MobileCollectionSession = require('../models/MobileCollectionSession');
    const MobileCollectionRecord = require('../models/MobileCollectionRecord');
    const { CLEARED_STATUSES } = require('../utils/mobileCollectionHelper');
    const [mobBatchDoc, mobSessionDoc] = await Promise.all([
      Batch.findById(batchId).select('requireMobileCollection').lean(),
      MobileCollectionSession.findOne({ batchId, dateStr }).select('isEnforced').lean()
    ]);
    const mobileEnforcedToday = !isSundayIST(dateStr) && Boolean(mobBatchDoc?.requireMobileCollection || (mobSessionDoc && mobSessionDoc.isEnforced !== false));
    let mobileClearedSet = null;
    if (mobileEnforcedToday) {
      const clearedRecs = await MobileCollectionRecord.find({
        batchId,
        dateStr,
        studentId: { $in: studentIds },
        $or: [
          { status: { $in: Array.from(CLEARED_STATUSES) } },
          { initialCheckInGranted: true },
          { depositCount: { $gte: 1 } }
        ]
      }).select('studentId').lean();
      mobileClearedSet = new Set(clearedRecs.map(r => r.studentId.toString()));
    }

    const activatedIds = [];
    let skippedLeaveCount = 0;
    let skippedHolidayCount = 0;
    let skippedMobileCount = 0;

    for (const rawId of studentIds) {
      const sIdStr = rawId.toString();
      const isLeave = leaveStudentSet.has(sIdStr);
      const policy = resolveStudentPolicy(sIdStr, isLeave);

      if (policy.holidayExempt) {
        skippedHolidayCount += 1;
        continue;
      }

      if (isLeave && !policy.studentWfh) {
        skippedLeaveCount += 1;
        continue;
      }

      // Only grant On-Site CheckInAccess to students who have physically deposited their mobile (or Admin-approved Not Brought)
      if (mobileEnforcedToday && policy.studentAccessType === 'on-site' && mobileClearedSet && !mobileClearedSet.has(sIdStr)) {
        skippedMobileCount += 1;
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
      const reasonMsg = skippedMobileCount > 0 && skippedHolidayCount === 0 && skippedLeaveCount === 0
        ? 'Daily Workload saved, but On-Site Check-In access is withheld until students submit their mobiles (Deposited / Admin-approved Not Brought).'
        : skippedHolidayCount > 0 && skippedLeaveCount === 0
        ? 'All selected students are exempt today under Sunday/Festival holiday preferences.'
        : 'All selected students are on approved leave or holiday exemption today.';
      return res.status(skippedMobileCount > 0 ? 200 : 400).json({
        success: skippedMobileCount > 0,
        activatedCount: 0,
        skippedMobileCount,
        message: reasonMsg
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
    if (skippedHolidayCount > 0) {
      msgParts.push(`${skippedHolidayCount} student(s) skipped (Sunday/Festival holiday exclusion).`);
    }

    res.status(200).json({
      success: true,
      message: msgParts.join(' '),
      activatedCount: activatedIds.length,
      skippedLeaveCount,
      skippedHolidayCount,
      workload
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Save updated cluster workloads and override assigned CheckInAccess + Attendance for all (or scoped) students
// @route   POST /api/checkin-access/workloads/override-all
// @access  Private (Mentor/Admin)
const overrideWorkloadForAllStudents = async (req, res) => {
  try {
    const {
      batchId,
      workloads: rawWorkloads,
      studentIds: rawStudentIds,
      dateStr: reqDateStr,
      reevaluateAttendance = true,
      autoCalculateClusterB = true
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
    const currentISTTime = getISTTimeStr();
    const scalingCtx = await loadBatchScalingContext(batchId);

    // 1. Load target approved enrollments and confirm assigned workloads exist before mutating
    const enrollQuery = { batchId, status: 'approved' };
    if (Array.isArray(rawStudentIds) && rawStudentIds.length > 0) {
      enrollQuery.studentId = { $in: rawStudentIds };
    }
    const targetEnrollments = await Enrollment.find(enrollQuery)
      .populate('clusterId', 'name color workloadType isDeleted')
      .select('studentId clusterId clusterNameSnapshot clusterPreferences')
      .lean();

    const targetIds = targetEnrollments.map(e => e.studentId).filter(Boolean);
    if (targetIds.length === 0) {
      return res.status(400).json({ message: 'No matching enrolled students found to override.' });
    }

    const [approvedLeaves, existingGrants, todayAttendances] = await Promise.all([
      Leave.find({
        studentId: { $in: targetIds },
        status: 'approved',
        $or: [
          { startDate: dateStr },
          { leaveType: 'multiple_days', startDate: { $lte: dateStr }, endDate: { $gte: dateStr } }
        ]
      }).select('studentId').lean(),
      CheckInAccess.find({ batchId, dateStr, studentId: { $in: targetIds } }).lean(),
      Attendance.find({ studentId: { $in: targetIds }, dateStr })
    ]);

    const leaveSet = new Set(approvedLeaves.map(l => l.studentId.toString()));
    const grantByStudent = new Map(existingGrants.map(g => [g.studentId.toString(), g]));
    const attByStudent = new Map(todayAttendances.map(a => [a.studentId.toString(), a]));

    // Override applies ONLY to students who already have an assigned workload
    // (a CheckInAccess grant or a non-leave / actually worked Attendance record today)
    const assignedAttKeys = [];
    for (const [sIdStr, att] of attByStudent.entries()) {
      if (hasAssignedAttendanceRecord(att)) {
        assignedAttKeys.push(sIdStr);
      }
    }
    const assignedStudentIdSet = new Set([...grantByStudent.keys(), ...assignedAttKeys]);
    if (assignedStudentIdSet.size === 0) {
      return res.status(400).json({
        message: 'No students have an assigned workload for today yet. Assign or activate Daily Workload first before overriding.'
      });
    }

    // 2. Save any pending cluster workload changes once assigned workloads are verified
    if (Array.isArray(rawWorkloads) && rawWorkloads.length > 0) {
      const normalizedEntries = dedupeBulkWorkloads(rawWorkloads, currentISTTime);
      if (autoCalculateClusterB !== false && scalingCtx.clusterB) {
        const cAIdStr = scalingCtx.clusterA?._id?.toString();
        const cBIdStr = scalingCtx.clusterB._id.toString();
        const sourceEntry =
          (cAIdStr && normalizedEntries.find(e => e.clusterKey === cAIdStr)) ||
          normalizedEntries.find(e => e.clusterKey === 'batch') ||
          null;
        if (sourceEntry) {
          const bIdx = normalizedEntries.findIndex(e => e.clusterKey === cBIdStr);
          const derived = deriveClusterBWorkloadFromSource({
            sourceWorkload: sourceEntry.setFields,
            clusterBId: scalingCtx.clusterB._id,
            clusterBEnrollments: scalingCtx.clusterBEnrollments,
            existingClusterBWorkload: bIdx >= 0 ? normalizedEntries[bIdx].setFields : null,
            dateStr,
            festivalDateSet: scalingCtx.festivalDateSet
          });
          if (derived) {
            const derivedNorm = normalizeWorkloadFields(derived, currentISTTime);
            if (bIdx >= 0) normalizedEntries[bIdx] = derivedNorm;
            else normalizedEntries.push(derivedNorm);
          }
        }
      }
      await Promise.all(
        normalizedEntries.map(({ clusterKey, setFields }) =>
          DailyWorkload.findOneAndUpdate(
            { batchId, clusterKey, dateStr },
            {
              $set: { ...setFields, updatedBy: req.user._id },
              $setOnInsert: { restrictedToGranted: false }
            },
            { upsert: true, returnDocument: 'after' }
          )
        )
      );
      const batchEntry = normalizedEntries.find(e => e.batchAutoFields);
      if (batchEntry?.batchAutoFields) {
        await Batch.findByIdAndUpdate(batchId, { $set: batchEntry.batchAutoFields });
      }
    }

    const allTodayWorkloads = await DailyWorkload.find({ batchId, dateStr }).lean();
    const dailyWorkloadsByCluster = buildWorkloadsByClusterMap(allTodayWorkloads);

    if (Object.keys(dailyWorkloadsByCluster).length === 0) {
      return res.status(400).json({ message: 'No Daily Workload found for today. Configure at least Batch Default first.' });
    }

    const bulkCheckInOps = [];
    const attUpdates = [];
    const overriddenPolicies = new Map();
    let overriddenCount = 0;
    let markedPresentCount = 0;
    let skippedLeaveCount = 0;
    let skippedHolidayCount = 0;

    for (const enr of targetEnrollments) {
      const sId = enr.studentId;
      const sIdStr = sId.toString();
      if (!assignedStudentIdSet.has(sIdStr)) continue;

      const cDoc = enr.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted ? enr.clusterId : null;
      const cId = cDoc ? cDoc._id : (enr.clusterId && typeof enr.clusterId !== 'object' ? enr.clusterId : null);
      const cName = cDoc ? cDoc.name : (enr.clusterNameSnapshot || '');
      const cKey = buildClusterKey(cId);

      const isOnLeave = leaveSet.has(sIdStr);
      const existingGrant = grantByStudent.get(sIdStr) || null;
      const att = attByStudent.get(sIdStr) || null;

      const isClusterB = resolveClusterTier(cDoc || cName) === 'B';
      const cAKey = scalingCtx.clusterA?._id?.toString();
      const rawBaseDw = isClusterB
        ? ((cAKey && dailyWorkloadsByCluster[cAKey]) || dailyWorkloadsByCluster.batch || dailyWorkloadsByCluster[cKey] || null)
        : (dailyWorkloadsByCluster[cKey] || dailyWorkloadsByCluster.batch || null);
      const scaledDw = rawBaseDw
        ? resolveStudentEffectiveDailyWorkload({
            baseWorkload: rawBaseDw,
            enrollment: enr,
            clusterTier: cDoc?.workloadType || '',
            dateStr,
            festivalDateSet: scalingCtx.festivalDateSet
          })
        : null;

      if (scaledDw?.holidayExempt) {
        skippedHolidayCount += 1;
        if (existingGrant) {
          bulkCheckInOps.push({
            deleteOne: { filter: { _id: existingGrant._id } }
          });
        }
        continue;
      }

      const policy = resolveOverridePolicyForStudent({
        studentClusterKey: cKey,
        workloadsByCluster: scaledDw
          ? { [cKey]: scaledDw, batch: scaledDw }
          : dailyWorkloadsByCluster,
        existingGrantAccessType: existingGrant?.accessType || att?.accessType || null,
        isOnLeave,
        currentISTTime
      });

      if (!policy) continue;

      if (policy.skipGrant) {
        skippedLeaveCount += 1;
        if (existingGrant && existingGrant.accessType !== 'wfh') {
          bulkCheckInOps.push({
            deleteOne: { filter: { studentId: sId, batchId, dateStr } }
          });
        }
        continue;
      }

      overriddenCount += 1;

      if (existingGrant) {
        overriddenPolicies.set(sIdStr, policy);
        bulkCheckInOps.push({
          updateOne: {
            filter: { _id: existingGrant._id },
            update: {
              $set: {
                accessType: policy.accessType,
                grantedBy: req.user._id,
                workHours: policy.workHours,
                minHours: policy.minHours,
                maxHours: policy.maxHours,
                onsiteAllocated: policy.onsiteAllocated,
                onsiteMinHours: policy.onsiteMinHours,
                onsiteMaxHours: policy.onsiteMaxHours,
                wfhAllocated: policy.wfhAllocated,
                wfhMinHours: policy.wfhMinHours,
                wfhMaxHours: policy.wfhMaxHours,
                clusterId: cId || null,
                clusterNameSnapshot: cName
              }
            },
            upsert: false
          }
        });
      }

      if (att) {
        // Preserve ALL worked session fields (onsiteDurationSeconds, wfhDurationSeconds, sessionDurationSeconds,
        // checkInTime, lastCheckInTime, checkOutTime, isActive, isLeave) without modification.
        if (!att.isActive) {
          att.accessType = policy.accessType;
        }
        att.workHours = policy.workHours;
        att.minRequiredHours = policy.minHours;
        att.maxValidHours = policy.maxHours;
        att.onsiteAllocated = Boolean(policy.onsiteAllocated || (att.onsiteDurationSeconds || 0) > 0);
        att.onsiteMinHours = policy.onsiteMinHours;
        att.onsiteMaxHours = policy.onsiteMaxHours;
        att.wfhAllocated = Boolean(policy.wfhAllocated || (att.wfhDurationSeconds || 0) > 0);
        att.wfhMinHours = policy.wfhMinHours;
        att.wfhMaxHours = policy.wfhMaxHours;
        att.clusterId = cId || null;
        att.clusterNameSnapshot = cName;

        if (
          reevaluateAttendance &&
          !att.isActive &&
          (!att.isLeave || existingGrant || (att.onsiteDurationSeconds || 0) > 0 || (att.wfhDurationSeconds || 0) > 0)
        ) {
          att.manualOverride = false;
          evaluateAttendanceRecord(att, 0);
          if (att.status === 'Present') {
            markedPresentCount += 1;
          }
        }
        attUpdates.push(att.save());
      }
    }

    if (bulkCheckInOps.length > 0) {
      await CheckInAccess.bulkWrite(bulkCheckInOps);
    }
    if (attUpdates.length > 0) {
      await Promise.all(attUpdates);
    }

    try {
      const { emitToUser, emitToBatch } = require('../sockets/socketHandlers');
      emitToBatch(batchId.toString(), 'daily-workload-updated', {
        batchId,
        dateStr,
        overrideAll: true,
        dailyWorkloadsByCluster,
        updatedBy: req.user._id.toString()
      });
      emitToBatch(batchId.toString(), 'attendance_policy_updated', { batchId, overrideAll: true });
      for (const [sIdStr, policy] of overriddenPolicies.entries()) {
        emitToUser(sIdStr, 'checkin-access-updated', {
          hasAccess: true,
          accessType: policy.accessType,
          workHours: policy.workHours,
          minHours: policy.minHours,
          maxHours: policy.maxHours,
          batchId
        });
      }
    } catch (socketErr) {
      console.warn('Socket emit error in overrideWorkloadForAllStudents:', socketErr.message);
    }

    try {
      const { invalidateStudentAnalyticsCache } = require('./analyticsController');
      assignedStudentIdSet.forEach(sIdStr => invalidateStudentAnalyticsCache(sIdStr));
    } catch {}

    const msgParts = [`Overrode existing workload for ${overriddenCount} assigned student(s) (worked hours preserved).`];
    if (attUpdates.length > 0) {
      msgParts.push(`${markedPresentCount} of ${attUpdates.length} checked-out attendance record(s) marked Present.`);
    }
    if (skippedLeaveCount > 0) {
      msgParts.push(`${skippedLeaveCount} leave student(s) skipped (On-Site only).`);
    }
    if (skippedHolidayCount > 0) {
      msgParts.push(`${skippedHolidayCount} holiday-exempt student(s) cleared.`);
    }

    res.status(200).json({
      success: true,
      message: msgParts.join(' '),
      overriddenCount,
      updatedAttendancesCount: attUpdates.length,
      markedPresentCount,
      skippedLeaveCount,
      skippedHolidayCount,
      dailyWorkloadsByCluster
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// Helper: after adding/removing a festival date, sync today's Cluster B DailyWorkload and week's published tasks
const syncAfterFestivalChange = async ({ batchId, targetDateStr, isAdded, actor }) => {
  const DailyWorkload = require('../models/DailyWorkload');
  const Enrollment = require('../models/Enrollment');
  const Attendance = require('../models/Attendance');
  const Task = require('../models/Task');
  const StudentTaskAllocation = require('../models/StudentTaskAllocation');
  const { evaluateAttendanceRecord } = require('./attendanceController');
  const { resolveTaskEffectiveISTDateStr, getISTWeekBucketForDateStr } = require('../utils/weeklyWorkloadPublication');
  const { autoSyncClusterBWorkloadForPublishedTasks } = require('./workloadPublicationController');

  const todayStr = getISTDateStr();
  if (targetDateStr === todayStr) {
    const scalingCtx = await loadBatchScalingContext(batchId);
    const sourceKeys = [
      ...(scalingCtx.clusterA?._id ? [scalingCtx.clusterA._id.toString()] : []),
      'batch'
    ];
    const sourceDw = await DailyWorkload.findOne({
      batchId,
      dateStr: todayStr,
      clusterKey: { $in: sourceKeys }
    }).sort({ clusterKey: 1 }).lean();

    if (sourceDw && scalingCtx.clusterB) {
      const derived = await autoSyncClusterBDailyWorkloadFromSource({
        batchId,
        dateStr: todayStr,
        sourceWorkload: sourceDw,
        updatedBy: actor?._id,
        DailyWorkload
      });
      if (derived) {
        await syncScopedStudentsForWorkload({
          batchId,
          dateStr: todayStr,
          clusterKey: buildClusterKey(derived.clusterId),
          effectiveClusterId: derived.clusterId,
          setFields: derived.toObject ? derived.toObject() : derived,
          currentISTTime: getISTTimeStr(),
          saveOnly: true,
          scalingCtx,
          DailyWorkload,
          Enrollment,
          Attendance,
          evaluateAttendanceRecord
        });
      }
    }
  }

  // Update tasks falling on targetDateStr & re-sync Cluster B weekly allocations if applicable
  const bucket = getISTWeekBucketForDateStr(targetDateStr);
  const allBatchTasks = await Task.find({ batchId, status: { $ne: 'draft' } })
    .select('_id title batchId clusterId clusterNameSnapshot category workloadCategory scheduledAt dueDate status')
    .lean();

  const sameDayTasks = allBatchTasks.filter(t => resolveTaskEffectiveISTDateStr(t) === targetDateStr);
  if (sameDayTasks.length > 0) {
    const sameDayIds = sameDayTasks.map(t => t._id);
    if (isAdded) {
      await Task.updateMany(
        { _id: { $in: sameDayIds } },
        { $set: { workloadCategory: 'festival_holiday' } }
      );
      await StudentTaskAllocation.updateMany(
        {
          batchId,
          taskId: { $in: sameDayIds },
          status: 'active',
          'approvedExclusions.excludeFestivalWorkload': true
        },
        {
          $set: {
            status: 'removed',
            removedAt: new Date(),
            removalReason: `Marked Festival Holiday (${targetDateStr})`
          }
        }
      );
    } else {
      await Task.updateMany(
        { _id: { $in: sameDayIds }, workloadCategory: 'festival_holiday' },
        { $set: { workloadCategory: 'regular_classroom' } }
      );
    }
  }

  const existingActiveAllocs = await StudentTaskAllocation.find({
    batchId,
    weekStartDate: { $lte: targetDateStr },
    weekEndDate: { $gte: targetDateStr },
    status: 'active'
  }).select('taskId').lean();
  if (existingActiveAllocs.length > 0) {
    const activeAllocTaskIdSet = new Set(existingActiveAllocs.map(a => String(a.taskId)));
    const weekTasks = allBatchTasks.filter(t => {
      if (!activeAllocTaskIdSet.has(String(t._id))) return false;
      const d = resolveTaskEffectiveISTDateStr(t);
      return bucket.weekStartDate && bucket.weekEndDate && d >= bucket.weekStartDate && d <= bucket.weekEndDate;
    });
    if (weekTasks.length > 0) {
      await autoSyncClusterBWorkloadForPublishedTasks({
        batchId,
        tasks: weekTasks,
        actor,
        restrictToTaskIds: true
      }).catch(err => console.warn('Festival task auto-sync warning:', err.message));
    }
  }
};

// @desc    Get festival/holiday dates configured by mentor for a batch
// @route   GET /api/checkin-access/festivals/:batchId
// @access  Private (Mentor/Admin)
const getBatchFestivals = async (req, res) => {
  try {
    const { batchId } = req.params;
    const Batch = require('../models/Batch');
    const batch = await Batch.findById(batchId).select('batchName mentorId mentors festivalDates').lean();
    if (!batch) {
      return res.status(404).json({ message: 'Batch not found.' });
    }
    if (!isBatchMentorOrAdmin(req.user, batch)) {
      return res.status(403).json({ message: 'Not authorized to manage festival dates for this batch.' });
    }

    const todayDateStr = getISTDateStr();
    const festivalDates = [...(batch.festivalDates || [])]
      .sort((a, b) => String(a.dateStr || '').localeCompare(String(b.dateStr || '')));
    const todayFestival = festivalDates.find(f => f.dateStr === todayDateStr) || null;

    res.status(200).json({
      success: true,
      batchId,
      batchName: batch.batchName,
      todayDateStr,
      todayFestival,
      festivalDates
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Add or update a festival/public holiday date for a batch
// @route   POST /api/checkin-access/festivals/:batchId
// @access  Private (Mentor/Admin)
const upsertBatchFestival = async (req, res) => {
  try {
    const { batchId } = req.params;
    const { dateStr, name } = req.body;
    const normalizedDate = String(dateStr || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) {
      return res.status(400).json({ message: 'Valid dateStr (YYYY-MM-DD) is required.' });
    }

    const Batch = require('../models/Batch');
    const batch = await Batch.findById(batchId).select('batchName mentorId mentors festivalDates');
    if (!batch) {
      return res.status(404).json({ message: 'Batch not found.' });
    }
    if (!isBatchMentorOrAdmin(req.user, batch)) {
      return res.status(403).json({ message: 'Not authorized to manage festival dates for this batch.' });
    }

    const festivalName = String(name || '').trim() || 'Festival Holiday';
    const existingList = (batch.festivalDates || []).filter(f => f.dateStr !== normalizedDate);
    existingList.push({ dateStr: normalizedDate, name: festivalName });
    existingList.sort((a, b) => String(a.dateStr).localeCompare(String(b.dateStr)));

    batch.festivalDates = existingList;
    await batch.save();

    await syncAfterFestivalChange({
      batchId,
      targetDateStr: normalizedDate,
      isAdded: true,
      actor: req.user
    });

    const todayDateStr = getISTDateStr();
    const todayFestival = existingList.find(f => f.dateStr === todayDateStr) || null;

    res.status(200).json({
      success: true,
      message: `Marked ${normalizedDate} (${festivalName}) as a Festival Holiday. Students with "No Festival" exclusion will receive 0 workload on this date.`,
      todayDateStr,
      todayFestival,
      festivalDates: existingList
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Remove a festival/holiday date from a batch
// @route   DELETE /api/checkin-access/festivals/:batchId/:dateStr
// @access  Private (Mentor/Admin)
const deleteBatchFestival = async (req, res) => {
  try {
    const { batchId, dateStr } = req.params;
    const normalizedDate = String(dateStr || '').trim();

    const Batch = require('../models/Batch');
    const batch = await Batch.findById(batchId).select('batchName mentorId mentors festivalDates');
    if (!batch) {
      return res.status(404).json({ message: 'Batch not found.' });
    }
    if (!isBatchMentorOrAdmin(req.user, batch)) {
      return res.status(403).json({ message: 'Not authorized to manage festival dates for this batch.' });
    }

    const existingList = (batch.festivalDates || [])
      .filter(f => f.dateStr !== normalizedDate)
      .sort((a, b) => String(a.dateStr).localeCompare(String(b.dateStr)));

    batch.festivalDates = existingList;
    await batch.save();

    await syncAfterFestivalChange({
      batchId,
      targetDateStr: normalizedDate,
      isAdded: false,
      actor: req.user
    });

    const todayDateStr = getISTDateStr();
    const todayFestival = existingList.find(f => f.dateStr === todayDateStr) || null;

    res.status(200).json({
      success: true,
      message: `Removed Festival Holiday on ${normalizedDate}.`,
      todayDateStr,
      todayFestival,
      festivalDates: existingList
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
  saveBulkDailyWorkloads,
  overrideWorkloadForAllStudents,
  activateDailyWorkload,
  getBatchFestivals,
  upsertBatchFestival,
  deleteBatchFestival,
  triggerAutoWfhGrant,
  triggerAutoOnsiteCheckoutAndRevoke,
  getISTTimeStr,
  getISTDateStr
};
