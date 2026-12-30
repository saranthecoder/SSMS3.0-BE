const Attendance = require('../models/Attendance');
const CheckInAccess = require('../models/CheckInAccess');
const DailyWorkload = require('../models/DailyWorkload');
const ClusterMembership = require('../models/ClusterMembership');
const { buildClusterKey, resolveClusterIdForDate, normalizeIdStr, resolveClusterTier } = require('../utils/clusterHelper');
const { buildFestivalDateSet, resolveStudentEffectiveDailyWorkload } = require('../utils/workloadPayload');
const { createManagedCache } = require('../utils/responseCache');

const getISTDateStr = (date = new Date()) => {
  const istTime = new Date(date.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const year = istTime.getFullYear();
  const month = String(istTime.getMonth() + 1).padStart(2, '0');
  const day = String(istTime.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const getBatchHourLimits = async (studentId, dateStr = null, forcedAccessType = null) => {
  try {
    const Enrollment = require('../models/Enrollment');
    const enrollment = await Enrollment.findOne({ studentId, status: 'approved' })
      .populate('batchId')
      .populate('clusterId', 'name workloadType isDeleted')
      .lean();
    const batch = enrollment && enrollment.batchId ? enrollment.batchId : null;

    const targetDate = dateStr || getISTDateStr();
    let access = null;
    if (studentId) {
      access = await CheckInAccess.findOne({ studentId, dateStr: targetDate }).lean();
    }

    let dailyWl = null;
    if (batch && batch._id) {
      const isClusterB = resolveClusterTier(enrollment?.clusterId || enrollment?.clusterNameSnapshot || '') === 'B';
      if (isClusterB) {
        const Cluster = require('../models/Cluster');
        const clusterA = await Cluster.findOne({ batchId: batch._id, isDeleted: false, workloadType: 'A' }).select('_id').lean();
        if (clusterA?._id) {
          dailyWl = await DailyWorkload.findOne({ batchId: batch._id, clusterKey: buildClusterKey(clusterA._id), dateStr: targetDate }).lean();
        }
        if (!dailyWl) {
          dailyWl = await DailyWorkload.findOne({ batchId: batch._id, clusterKey: 'batch', dateStr: targetDate }).lean();
        }
      } else {
        const cKey = buildClusterKey(access?.clusterId || enrollment?.clusterId);
        if (cKey !== 'batch') {
          dailyWl = await DailyWorkload.findOne({ batchId: batch._id, clusterKey: cKey, dateStr: targetDate }).lean();
        }
        if (!dailyWl) {
          dailyWl = await DailyWorkload.findOne({ batchId: batch._id, clusterKey: 'batch', dateStr: targetDate }).lean();
        }
      }
    }

    const festivalDateSet = buildFestivalDateSet(batch?.festivalDates);
    const effectiveDw = dailyWl
      ? resolveStudentEffectiveDailyWorkload({
          baseWorkload: dailyWl,
          enrollment,
          dateStr: targetDate,
          festivalDateSet
        })
      : null;

    const mode = forcedAccessType || (access && access.accessType) || 'on-site';

    // Default admin/workload limits based on work mode (respects Cluster B % scaling + exclusions)
    const defaultOnsiteMin = (effectiveDw && effectiveDw.onsiteMinHours !== undefined)
      ? effectiveDw.onsiteMinHours
      : ((dailyWl && dailyWl.onsiteMinHours) || batch?.onsiteMinHours || 2);
    const defaultOnsiteMax = (effectiveDw && effectiveDw.onsiteMaxHours !== undefined)
      ? effectiveDw.onsiteMaxHours
      : ((dailyWl && dailyWl.onsiteMaxHours) || batch?.onsiteMaxHours || 10);
    const defaultWfhMin = (effectiveDw && effectiveDw.wfhMinHours !== undefined)
      ? effectiveDw.wfhMinHours
      : ((dailyWl && dailyWl.wfhMinHours) || batch?.wfhMinHours || 3);
    const defaultWfhMax = (effectiveDw && effectiveDw.wfhMaxHours !== undefined)
      ? effectiveDw.wfhMaxHours
      : ((dailyWl && dailyWl.wfhMaxHours) || batch?.wfhMaxHours || 10);

    let minRequired = (mode === 'wfh') ? defaultWfhMin : defaultOnsiteMin;
    let maxAllowed = (mode === 'wfh') ? defaultWfhMax : defaultOnsiteMax;

    // Mentor day-wise fixed work time overrides default minRequired
    if (access && access.workHours !== undefined && access.workHours !== null) {
      minRequired = Number(access.workHours);
    } else if (access && access.minHours !== undefined && access.minHours !== null) {
      minRequired = Number(access.minHours);
    }

    if (access && access.maxHours !== undefined && access.maxHours !== null) {
      maxAllowed = Number(access.maxHours);
    }

    return {
      requiredPresentHours: minRequired,
      maxValidHours: maxAllowed,
      onsiteMinHours: (access && access.onsiteMinHours) || defaultOnsiteMin,
      onsiteMaxHours: (access && access.onsiteMaxHours) || defaultOnsiteMax,
      wfhMinHours: (access && access.wfhMinHours) || defaultWfhMin,
      wfhMaxHours: (access && access.wfhMaxHours) || defaultWfhMax,
      accessType: mode,
      workHours: access?.workHours || minRequired
    };
  } catch (err) {
    console.error('Error fetching batch hour limits:', err);
  }
  return { 
    requiredPresentHours: 2, 
    maxValidHours: 10,
    onsiteMinHours: 2,
    onsiteMaxHours: 10,
    wfhMinHours: 3,
    wfhMaxHours: 10,
    accessType: 'on-site', 
    workHours: 2 
  };
};

// Helper: Attribute any unsplit sessionDurationSeconds to the active bucket so totals never lose On-Site/WFH hours
const reconcileSplitSeconds = (currentDuration, currentOnsite, currentWfh, accessType) => {
  const splitSum = currentOnsite + currentWfh;
  if (currentDuration > splitSum) {
    const unsplit = currentDuration - splitSum;
    if (accessType === 'wfh') {
      return { onsite: currentOnsite, wfh: currentWfh + unsplit };
    }
    return { onsite: currentOnsite + unsplit, wfh: currentWfh };
  }
  return { onsite: currentOnsite, wfh: currentWfh };
};

// Helper: Evaluate attendance records maintaining On-Site and WFH records separately
const evaluateAttendanceRecord = (record, additionalSeconds = 0) => {
  const currentAccessType = record.accessType || 'on-site';

  // Recover any unsplit sessionDurationSeconds before adding additionalSeconds
  const reconciled = reconcileSplitSeconds(
    record.sessionDurationSeconds || 0,
    record.onsiteDurationSeconds || 0,
    record.wfhDurationSeconds || 0,
    currentAccessType
  );
  if (reconciled.onsite > (record.onsiteDurationSeconds || 0)) {
    record.onsiteDurationSeconds = reconciled.onsite;
    record.onsiteAllocated = true;
  }
  if (reconciled.wfh > (record.wfhDurationSeconds || 0)) {
    record.wfhDurationSeconds = reconciled.wfh;
    record.wfhAllocated = true;
  }

  if (additionalSeconds > 0) {
    if (currentAccessType === 'wfh') {
      record.wfhDurationSeconds = (record.wfhDurationSeconds || 0) + additionalSeconds;
      record.wfhAllocated = true;
    } else {
      record.onsiteDurationSeconds = (record.onsiteDurationSeconds || 0) + additionalSeconds;
      record.onsiteAllocated = true;
    }
  }

  record.sessionDurationSeconds = (record.onsiteDurationSeconds || 0) + (record.wfhDurationSeconds || 0);

  const onsiteHrs = (record.onsiteDurationSeconds || 0) / 3600;
  const wfhHrs = (record.wfhDurationSeconds || 0) / 3600;

  const onsiteMin = (record.onsiteMinHours !== undefined && Number(record.onsiteMinHours) > 0)
    ? Number(record.onsiteMinHours)
    : 2;

  const wfhMin = (record.wfhMinHours !== undefined && Number(record.wfhMinHours) > 0)
    ? Number(record.wfhMinHours)
    : 3;

  const onsiteMax = (record.onsiteMaxHours !== undefined && Number(record.onsiteMaxHours) > 0)
    ? Number(record.onsiteMaxHours)
    : (record.maxValidHours || 10);

  const wfhMax = (record.wfhMaxHours !== undefined && Number(record.wfhMaxHours) > 0)
    ? Number(record.wfhMaxHours)
    : (record.maxValidHours || 10);

  // Respect manual mentor/admin override when session is not actively running
  if (record.manualOverride && !record.isActive && record.status && record.status !== 'In Progress') {
    return record.status;
  }

  // Check over-time first: if either exceeds maximum allowed
  if (onsiteHrs > onsiteMax || wfhHrs > wfhMax) {
    record.status = 'Invalid';
    return record.status;
  }

  // If still actively checked in or temporarily on Hold (e.g. mobile released for lunch), keep status 'In Progress'
  if (record.isActive || record.isOnHold) {
    record.status = 'In Progress';
    return record.status;
  }

  // Determine which modes were allocated or undertaken
  const hasOnsite = Boolean(record.onsiteAllocated || (record.onsiteDurationSeconds || 0) > 0);
  const hasWfh = Boolean(record.wfhAllocated || (record.wfhDurationSeconds || 0) > 0);

  // Case 1: Both On-Site and WFH were allocated or undertaken today
  if (hasOnsite && hasWfh) {
    const onsiteSatisfied = onsiteHrs >= onsiteMin;
    const wfhSatisfied = wfhHrs >= wfhMin;

    if (onsiteSatisfied && wfhSatisfied) {
      record.status = 'Present';
    } else {
      record.status = record.isLeave ? 'Leave' : 'Absent';
    }
  }
  // Case 2: Holiday / WFH-only day (mentor only allocated WFH, no onsite expected)
  else if (hasWfh && !hasOnsite) {
    const minReq = (record.isLeave && record.leaveHours > 0)
      ? Math.max(1, wfhMin - record.leaveHours)
      : wfhMin;

    if (wfhHrs >= minReq && wfhHrs <= wfhMax) {
      record.status = 'Present';
    } else {
      record.status = record.isLeave ? 'Leave' : 'Absent';
    }
  }
  // Case 3: On-Site only day (mentor only allocated on-site, no WFH expected)
  else {
    const minReq = (record.isLeave && record.leaveHours > 0)
      ? Math.max(1, onsiteMin - record.leaveHours)
      : onsiteMin;

    if (onsiteHrs >= minReq && onsiteHrs <= onsiteMax) {
      record.status = 'Present';
    } else {
      record.status = record.isLeave ? 'Leave' : 'Absent';
    }
  }

  return record.status;
};

// Helper: Auto-close any open sessions from previous days for a student
const autoCloseOldSessions = async (studentId) => {
  try {
    const todayStr = getISTDateStr();

    // Find all active or held records from before today for this student
    const activeRecords = await Attendance.find({
      studentId: studentId,
      $or: [{ isActive: true }, { isOnHold: true }],
      dateStr: { $lt: todayStr }
    });

    if (!activeRecords || activeRecords.length === 0) {
      return;
    }

    for (const record of activeRecords) {
      let elapsedSec = 0;
      if (record.isActive && record.lastCheckInTime) {
        const recordDate = new Date(record.dateStr);
        const endOfDay = new Date(recordDate.getFullYear(), recordDate.getMonth(), recordDate.getDate(), 23, 59, 59);
        const lastCheckIn = new Date(record.lastCheckInTime);
        const checkoutTime = endOfDay > lastCheckIn ? endOfDay : lastCheckIn;

        const durationMs = checkoutTime.getTime() - lastCheckIn.getTime();
        elapsedSec = Math.max(0, Math.floor(durationMs / 1000));
        record.checkOutTime = checkoutTime;
      }
      record.isActive = false;
      record.isOnHold = false;
      record.holdReason = '';
      record.holdStartedAt = null;

      evaluateAttendanceRecord(record, elapsedSec);
      await record.save();
      console.log(`Auto-closed stale attendance record for student ${studentId} on date ${record.dateStr}`);
    }
  } catch (error) {
    console.error('Error auto-closing old sessions:', error);
  }
};

// Helper: Auto-close any open sessions from previous days globally
const autoCloseAllOldSessions = async () => {
  try {
    const todayStr = getISTDateStr();

    const activeRecords = await Attendance.find({
      isActive: true,
      dateStr: { $lt: todayStr }
    });

    for (const record of activeRecords) {
      const recordDate = new Date(record.dateStr);
      const endOfDay = new Date(recordDate.getFullYear(), recordDate.getMonth(), recordDate.getDate(), 23, 59, 59);
      const lastCheckIn = new Date(record.lastCheckInTime);
      const checkoutTime = endOfDay > lastCheckIn ? endOfDay : lastCheckIn;
      
      const durationMs = checkoutTime.getTime() - lastCheckIn.getTime();
      const elapsedSec = Math.max(0, Math.floor(durationMs / 1000));
      record.checkOutTime = checkoutTime;
      record.isActive = false;

      evaluateAttendanceRecord(record, elapsedSec);
      await record.save();
      console.log(`Auto-closed stale attendance record globally for student ${record.studentId} on date ${record.dateStr}`);
    }
  } catch (error) {
    console.error('Error in autoCloseAllOldSessions:', error);
  }
};

// Helper: Process auto checkout for active batches whose autoCheckOutTime has passed
const processBatchAutoCheckouts = async () => {
  try {
    const Batch = require('../models/Batch');
    const Enrollment = require('../models/Enrollment');

    const todayStr = getISTDateStr();

    // Get current IST time in HH:MM format
    const istTime = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
    const currentHrs = String(istTime.getHours()).padStart(2, '0');
    const currentMins = String(istTime.getMinutes()).padStart(2, '0');
    const currentTimeStr = `${currentHrs}:${currentMins}`;

    // Find all active batches with auto checkout enabled
    const batches = await Batch.find({ 
      status: 'Active', 
      autoCheckOutEnabled: { $ne: false } 
    }).lean();

    for (const batch of batches) {
      const checkoutCutoff = batch.autoCheckOutTime || batch.checkOutTime || '23:59';
      
      // Compare time HH:MM strings
      if (currentTimeStr >= checkoutCutoff) {
        // Find all approved students in this batch
        const enrollments = await Enrollment.find({ batchId: batch._id, status: 'approved' }).select('studentId').lean();
        const studentIds = enrollments.map(e => e.studentId);

        if (studentIds.length === 0) continue;

        // Find all active (still checked in) attendance records for today for these students
        const activeRecords = await Attendance.find({
          studentId: { $in: studentIds },
          dateStr: todayStr,
          isActive: true
        });

        for (const record of activeRecords) {
          const nowTime = new Date();
          const lastCheckIn = new Date(record.lastCheckInTime);
          const durationMs = Math.max(0, nowTime.getTime() - lastCheckIn.getTime());
          const elapsedSec = Math.floor(durationMs / 1000);

          record.checkOutTime = nowTime;
          record.isActive = false;

          evaluateAttendanceRecord(record, elapsedSec);
          await record.save();
          console.log(`[Auto-Checkout] Automatically checked out student ${record.studentId} for batch ${batch.batchName} at cutoff ${checkoutCutoff}`);
        }
      }
    }
  } catch (error) {
    console.error('Error in processBatchAutoCheckouts:', error);
  }
};

// @desc    Check-in student
// @route   POST /api/attendance/checkin
// @access  Private (Student)
const checkIn = async (req, res) => {
  try {
    const Enrollment = require('../models/Enrollment');
    const Batch = require('../models/Batch');

    // Get current time in HH:MM format
    const now = new Date();
    // Force IST timezone for currentTimeStr
    const istTime = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
    const hours = String(istTime.getHours()).padStart(2, '0');
    const minutes = String(istTime.getMinutes()).padStart(2, '0');
    const currentTimeStr = `${hours}:${minutes}`;

    // Verify against batch allowed times
    const myEnrollments = await Enrollment.find({ studentId: req.user._id, status: 'approved' })
      .populate('batchId')
      .populate('clusterId', 'name color workloadType isDeleted');
    const activeBatches = myEnrollments.map(e => e.batchId).filter(b => b && b.status === 'Active');

    let allowedBatchId = null;

    if (activeBatches.length > 0) {
      let isAllowed = false;
      let hasTimeRestrictions = false;

      for (const batch of activeBatches) {
        const allowedCheckIn = batch.checkInTime || '09:00';
        const allowedCheckOut = batch.checkOutTime || '23:59';
        hasTimeRestrictions = true;
        if (currentTimeStr >= allowedCheckIn && currentTimeStr <= allowedCheckOut) {
          isAllowed = true;
          allowedBatchId = batch._id;
          break;
        }
      }

      if (hasTimeRestrictions && !isAllowed) {
        return res.status(400).json({ message: 'Check-in is currently restricted outside of scheduled hours (09:00 AM - 11:59 PM).' });
      }
    }

    // Auto-close any previous active sessions first
    await autoCloseOldSessions(req.user._id);

    const dateStr = getISTDateStr();
    const { hasActiveTemporaryAccess } = require('../utils/disciplinaryPolicy');
    if (hasActiveTemporaryAccess(req.user, dateStr) && req.user.tempAccessWithoutCheckIn) {
      return res.status(400).json({
        message: `Temporary panel access is active for today (${dateStr}) without check-in. You can work on tasks directly without checking in.`
      });
    }

    // Check if daily check-in access has been granted by admin for their active batch
    let accessQuery = { studentId: req.user._id, dateStr };
    if (allowedBatchId) {
      accessQuery.batchId = allowedBatchId;
    }
    let access = await CheckInAccess.findOne(accessQuery);

    const MobileCollectionSession = require('../models/MobileCollectionSession');
    const MobileCollectionRecord = require('../models/MobileCollectionRecord');
    const { evaluateMobileCheckInRestriction } = require('../utils/mobileCollectionHelper');
    const { resolveSpecialDayContext } = require('../utils/workloadBonusHelper');

    const checkBatchId = access?.batchId || allowedBatchId || (myEnrollments[0]?.batchId?._id || myEnrollments[0]?.batchId || null);
    const checkBatchDoc = checkBatchId
      ? await Batch.findById(checkBatchId).select('requireMobileCollection festivalDates').lean()
      : null;
    const specialDay = resolveSpecialDayContext({ dateStr, festivalDates: checkBatchDoc?.festivalDates });
    const effectiveCheckType = access?.accessType || (specialDay.wfhOnly ? 'wfh' : 'on-site');
    if (checkBatchId && effectiveCheckType !== 'wfh' && !specialDay.mobileExempt) {
      const [mobBatch, mobSession, mobRecord] = await Promise.all([
        Promise.resolve(checkBatchDoc),
        MobileCollectionSession.findOne({ batchId: checkBatchId, dateStr }).select('isActive isEnforced').lean(),
        MobileCollectionRecord.findOne({ studentId: req.user._id, batchId: checkBatchId, dateStr }).select('status scannedAt confirmedAt depositCount initialCheckInGranted returnedAt checkInOnHold checkInHoldReason').lean()
      ]);
      const mobGate = evaluateMobileCheckInRestriction({
        batch: mobBatch,
        session: mobSession,
        record: mobRecord,
        accessType: effectiveCheckType,
        isTempAccessWithoutCheckIn: false,
        dateStr
      });
      if (!mobGate.allowed) {
        return res.status(403).json({
          message: mobGate.message,
          code: mobGate.code,
          mobileStatus: mobGate.status
        });
      }
    }

    if (!access && checkBatchId && specialDay.wfhOnly) {
      const targetEnrollment = myEnrollments.find(e => e.batchId && e.batchId._id.toString() === checkBatchId.toString()) || myEnrollments[0];
      const targetClusterObj = targetEnrollment?.clusterId && typeof targetEnrollment.clusterId === 'object' && !targetEnrollment.clusterId.isDeleted
        ? targetEnrollment.clusterId
        : null;
      const targetClusterId = targetClusterObj ? targetClusterObj._id : (targetEnrollment?.clusterId || null);
      const targetClusterName = targetClusterObj ? targetClusterObj.name : (targetEnrollment?.clusterNameSnapshot || '');
      const targetTier = resolveClusterTier(targetClusterObj || targetClusterName || '');
      const targetClusterKey = buildClusterKey(targetClusterId);
      const targetBatchDoc = targetEnrollment?.batchId || null;

      let sourceWl = null;
      if (targetTier === 'B') {
        const Cluster = require('../models/Cluster');
        const batchClusters = await Cluster.find({ batchId: checkBatchId, isDeleted: false }).select('_id name workloadType').lean();
        const clusterADoc = batchClusters.find(c => resolveClusterTier(c) === 'A') || null;
        if (clusterADoc) {
          sourceWl = await DailyWorkload.findOne({ batchId: checkBatchId, clusterKey: buildClusterKey(clusterADoc._id), dateStr }).lean();
        }
        if (!sourceWl) {
          sourceWl = await DailyWorkload.findOne({ batchId: checkBatchId, clusterKey: 'batch', dateStr }).lean();
        }
      }

      let clusterWl = null;
      if (targetClusterKey !== 'batch') {
        clusterWl = await DailyWorkload.findOne({ batchId: checkBatchId, clusterKey: targetClusterKey, dateStr }).lean();
      }
      if (!clusterWl) {
        clusterWl = await DailyWorkload.findOne({ batchId: checkBatchId, clusterKey: 'batch', dateStr }).lean();
      }

      const rawBase = (targetTier === 'B' && sourceWl)
        ? sourceWl
        : ((targetTier === 'B' && String(clusterWl?.notes || '').startsWith('Auto-calculated from Cluster A')) ? null : clusterWl);

      if (rawBase) {
        const festivalDateSet = buildFestivalDateSet(targetBatchDoc?.festivalDates || []);
        const effectiveSundayDw = resolveStudentEffectiveDailyWorkload({
          baseWorkload: rawBase,
          enrollment: targetEnrollment,
          clusterTier: targetClusterObj?.workloadType || '',
          dateStr,
          festivalDateSet
        }) || rawBase;

        if (!effectiveSundayDw.holidayExempt && effectiveSundayDw.wfhAllocated) {
          const sunWfhMin = Number(effectiveSundayDw.wfhMinHours || 3);
          const sunWfhMax = Number(effectiveSundayDw.wfhMaxHours || 10);
          access = await CheckInAccess.findOneAndUpdate(
            { studentId: req.user._id, batchId: checkBatchId, dateStr },
            {
              $setOnInsert: {
                studentId: req.user._id,
                batchId: checkBatchId,
                dateStr,
                grantedBy: clusterWl?.createdBy || sourceWl?.createdBy || req.user._id,
                accessType: 'wfh',
                workHours: sunWfhMin,
                minHours: sunWfhMin,
                maxHours: sunWfhMax,
                onsiteAllocated: false,
                wfhAllocated: true,
                onsiteMinHours: Number(effectiveSundayDw.onsiteMinHours || 2),
                onsiteMaxHours: Number(effectiveSundayDw.onsiteMaxHours || 10),
                wfhMinHours: sunWfhMin,
                wfhMaxHours: sunWfhMax,
                clusterId: targetClusterId,
                clusterNameSnapshot: targetClusterName
              }
            },
            { upsert: true, returnDocument: 'after' }
          );
        }
      }
    }

    if (!access) {
      return res.status(400).json({ message: 'Check-in access not granted for this batch today. Please contact your admin.' });
    }

    // Check if student has approved leave today
    const Leave = require('../models/Leave');
    const todayApprovedLeave = await Leave.findOne({
      studentId: req.user._id,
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

    if (todayApprovedLeave && access.accessType !== 'wfh') {
      return res.status(400).json({ 
        message: 'You are on approved leave today. On-site check-in is not permitted. Only WFH check-in is allowed if authorized by your mentor.' 
      });
    }

    let attendance = await Attendance.findOne({
      studentId: req.user._id,
      dateStr: dateStr
    });

    const isWfh = (access.accessType === 'wfh');
    const minH = access.minHours || access.workHours || (isWfh ? 3 : 2);
    const maxH = access.maxHours || 10;

    const matchedEnrollment = myEnrollments.find(e => e.batchId && access.batchId && e.batchId._id.toString() === access.batchId.toString()) || myEnrollments[0];
    const activeClusterObj = matchedEnrollment?.clusterId && typeof matchedEnrollment.clusterId === 'object' && !matchedEnrollment.clusterId.isDeleted
      ? matchedEnrollment.clusterId
      : null;
    const resolvedClusterId = activeClusterObj ? activeClusterObj._id : (matchedEnrollment?.clusterId || access.clusterId || null);
    const resolvedClusterName = activeClusterObj ? activeClusterObj.name : (matchedEnrollment?.clusterNameSnapshot || access.clusterNameSnapshot || '');

    let dailyWl = null;
    if (access.batchId) {
      const cKey = buildClusterKey(resolvedClusterId);
      if (cKey !== 'batch') {
        dailyWl = await DailyWorkload.findOne({ batchId: access.batchId, clusterKey: cKey, dateStr }).lean();
      }
      if (!dailyWl) {
        dailyWl = await DailyWorkload.findOne({ batchId: access.batchId, clusterKey: 'batch', dateStr }).lean();
      }
    }

    const resolvedOnsiteMin = access.onsiteMinHours || dailyWl?.onsiteMinHours || (isWfh ? 2 : minH);
    const resolvedOnsiteMax = access.onsiteMaxHours || dailyWl?.onsiteMaxHours || (isWfh ? 10 : maxH);
    const resolvedWfhMin = access.wfhMinHours || dailyWl?.wfhMinHours || (isWfh ? minH : 3);
    const resolvedWfhMax = access.wfhMaxHours || dailyWl?.wfhMaxHours || (isWfh ? maxH : 10);
    const resolvedOnsiteAlloc = access.onsiteAllocated !== undefined ? access.onsiteAllocated : (dailyWl ? dailyWl.onsiteAllocated : !isWfh);
    const resolvedWfhAlloc = access.wfhAllocated !== undefined ? access.wfhAllocated : (dailyWl ? dailyWl.wfhAllocated : isWfh);

    const targetMode = access.accessType || 'on-site';
    if (attendance) {
      if (attendance.isActive) {
        if (attendance.accessType === targetMode) {
          return res.status(200).json(attendance);
        }
        // Mode changed while still checked in: commit elapsed seconds of previous mode before switching
        const prevElapsed = attendance.lastCheckInTime
          ? Math.max(0, Math.floor((Date.now() - new Date(attendance.lastCheckInTime).getTime()) / 1000))
          : 0;
        evaluateAttendanceRecord(attendance, prevElapsed);
      }
      attendance.lastCheckInTime = Date.now();
      attendance.isActive = true;
      attendance.isOnHold = false;
      attendance.holdReason = '';
      attendance.holdStartedAt = null;
      attendance.status = 'In Progress';
      attendance.manualOverride = false;
      attendance.accessType = access.accessType || 'on-site';
      if (todayApprovedLeave) {
        attendance.isLeave = true;
      }
      if (isWfh) {
        attendance.wfhAllocated = true;
        attendance.wfhMinHours = access.wfhMinHours || dailyWl?.wfhMinHours || minH;
        attendance.wfhMaxHours = access.wfhMaxHours || dailyWl?.wfhMaxHours || maxH;
        attendance.onsiteMinHours = resolvedOnsiteMin;
        attendance.onsiteMaxHours = resolvedOnsiteMax;
        if (resolvedOnsiteAlloc) {
          attendance.onsiteAllocated = true;
        }
      } else {
        attendance.onsiteAllocated = true;
        attendance.onsiteMinHours = access.onsiteMinHours || dailyWl?.onsiteMinHours || minH;
        attendance.onsiteMaxHours = access.onsiteMaxHours || dailyWl?.onsiteMaxHours || maxH;
        attendance.wfhMinHours = resolvedWfhMin;
        attendance.wfhMaxHours = resolvedWfhMax;
        if (resolvedWfhAlloc) {
          attendance.wfhAllocated = true;
        }
      }
      attendance.minRequiredHours = minH;
      attendance.maxValidHours = maxH;
      attendance.workHours = minH;
      attendance.clusterId = resolvedClusterId;
      attendance.clusterNameSnapshot = resolvedClusterName;
      if (attendance.onsiteDurationSeconds === undefined) attendance.onsiteDurationSeconds = 0;
      if (attendance.wfhDurationSeconds === undefined) attendance.wfhDurationSeconds = 0;
      await attendance.save();
    } else {
      try {
        attendance = await Attendance.create({
          studentId: req.user._id,
          dateStr: dateStr,
          checkInTime: Date.now(),
          lastCheckInTime: Date.now(),
          accessType: access.accessType || 'on-site',
          clusterId: resolvedClusterId,
          clusterNameSnapshot: resolvedClusterName,
          workHours: minH,
          minRequiredHours: minH,
          maxValidHours: maxH,
          onsiteDurationSeconds: 0,
          wfhDurationSeconds: 0,
          onsiteAllocated: isWfh ? Boolean(resolvedOnsiteAlloc) : true,
          wfhAllocated: isWfh ? true : Boolean(resolvedWfhAlloc),
          onsiteMinHours: resolvedOnsiteMin,
          onsiteMaxHours: resolvedOnsiteMax,
          wfhMinHours: resolvedWfhMin,
          wfhMaxHours: resolvedWfhMax,
          isLeave: Boolean(todayApprovedLeave),
          isActive: true
        });
      } catch (createErr) {
        // Handle race condition where concurrent request already created today's record
        if (createErr.code === 11000) {
          attendance = await Attendance.findOne({
            studentId: req.user._id,
            dateStr: dateStr
          });
          if (attendance && attendance.isActive) {
            return res.status(200).json(attendance);
          }
        } else {
          throw createErr;
        }
      }
    }

    const isSundayCheckIn = specialDay.isSundaySpecial;
    const isFestivalCheckIn = specialDay.isFestivalSpecial;
    const baseCheckInCoins = 10;
    const baseCheckInXp = 20;
    const checkInMultiplier = specialDay.multiplier;
    let checkInCoinsAwarded = 0;
    let updatedStudentCoins;
    let alreadyAwardedToday = false;

    // ─── Attendance Streak Tracking (Concurrency-Safe) ───
    try {
      const User = require('../models/User');
      const { isSameDay, isYesterday, awardCoinsWithCap, awardXPWithCap, checkAndAwardBadges, checkAndAwardStreakMilestones } = require('../utils/gamification');
      
      const startOfToday = new Date(istTime.getFullYear(), istTime.getMonth(), istTime.getDate());
      // Atomically claim today's attendance streak to prevent duplicate rewards under concurrent requests
      const priorUserDoc = await User.findOneAndUpdate(
        {
          _id: req.user._id,
          $or: [
            { lastAttendanceDate: { $exists: false } },
            { lastAttendanceDate: null },
            { lastAttendanceDate: { $lt: startOfToday } }
          ]
        },
        { $set: { lastAttendanceDate: now } },
        { returnDocument: 'before' }
      );

      if (priorUserDoc) {
        const studentUser = await User.findById(req.user._id);
        if (studentUser) {
          if (isYesterday(priorUserDoc.lastAttendanceDate)) {
            studentUser.attendanceStreak = (priorUserDoc.attendanceStreak || 0) + 1;
          } else {
            studentUser.attendanceStreak = 1;
          }

          // Award base attendance coins & XP (3x on Festivals, 2x on Sundays!)
          const coinReason = isFestivalCheckIn
            ? `Festival Special (${specialDay.festivalName}) 3x attendance check-in`
            : isSundayCheckIn
              ? 'Sunday Special 2x attendance check-in'
              : 'Daily attendance check-in';
          checkInCoinsAwarded = awardCoinsWithCap(studentUser, baseCheckInCoins * checkInMultiplier, coinReason);
          awardXPWithCap(studentUser, baseCheckInXp * checkInMultiplier, coinReason);

          // Check milestones & badges
          checkAndAwardStreakMilestones(studentUser);
          checkAndAwardBadges(studentUser);
          await studentUser.save();
          updatedStudentCoins = studentUser.coins;
        }
      } else {
        alreadyAwardedToday = true;
      }
    } catch (streakErr) {
      console.error('Attendance streak tracking error:', streakErr);
    }

    try {
      require('./analyticsController').invalidateStudentAnalyticsCache(req.user._id);
    } catch {}

    const attendancePayload = attendance && typeof attendance.toObject === 'function'
      ? attendance.toObject()
      : { ...attendance };

    res.status(201).json({
      ...attendancePayload,
      checkInReward: {
        coinsAwarded: checkInCoinsAwarded,
        baseCoins: baseCheckInCoins,
        multiplier: checkInMultiplier,
        isSundaySpecial: isSundayCheckIn,
        isFestivalSpecial: isFestivalCheckIn,
        festivalName: specialDay.festivalName,
        specialType: specialDay.specialType,
        specialTheme: specialDay.theme,
        alreadyAwardedToday,
        totalCoins: updatedStudentCoins !== undefined ? updatedStudentCoins : req.user?.coins
      }
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Check-out student
// @route   POST /api/attendance/checkout/:id
// @access  Private (Student)
const checkOut = async (req, res) => {
  try {
    const attendance = await Attendance.findById(req.params.id);

    if (!attendance) {
      return res.status(404).json({ message: 'Session not found' });
    }

    if (attendance.studentId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    if (attendance.isActive) {
      const now = Date.now();
      const durationMs = now - new Date(attendance.lastCheckInTime).getTime();
      const elapsedSec = Math.max(0, Math.floor(durationMs / 1000));
      
      attendance.checkOutTime = now;
      attendance.isActive = false;

      evaluateAttendanceRecord(attendance, elapsedSec);
      await attendance.save();
      try {
        require('./analyticsController').invalidateStudentAnalyticsCache(attendance.studentId);
      } catch {}
    }

    try {
      require('./analyticsController').invalidateStudentAnalyticsCache(req.user._id);
    } catch {}

    res.json(attendance);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get all attendance logs
// @route   GET /api/attendance
// @access  Private/Admin
const getAllAttendance = async (req, res) => {
  try {
    const { batchId, page: pageQuery, limit: limitQuery, paginated } = req.query;
    let query = {};
    const Enrollment = require('../models/Enrollment');
    const Batch = require('../models/Batch');
    
    if (req.user.role === 'mentor') {
      const mentorBatches = await Batch.find({ mentorId: req.user._id }).select('_id').lean();
      const mentorBatchIds = mentorBatches.map(b => b._id);
      
      let targetBatchIds = mentorBatchIds;
      if (batchId && mentorBatchIds.map(id => id.toString()).includes(batchId.toString())) {
        targetBatchIds = [batchId];
      }
      
      const enrollments = await Enrollment.find({ batchId: { $in: targetBatchIds }, status: 'approved' }).select('studentId').lean();
      const studentIds = enrollments.map(e => e.studentId);
      query = { studentId: { $in: studentIds } };
    } else if (batchId) {
      const enrollments = await Enrollment.find({ batchId, status: 'approved' }).select('studentId').lean();
      const studentIds = enrollments.map(e => e.studentId);
      query = { studentId: { $in: studentIds } };
    }
    
    const page = parseInt(pageQuery, 10);
    const limit = parseInt(limitQuery, 10);

    if (page > 0 && limit > 0) {
      const skip = (page - 1) * limit;
      const [logs, total] = await Promise.all([
        Attendance.find(query)
          .populate('studentId', 'name email rollNumber')
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        Attendance.countDocuments(query)
      ]);
      res.setHeader('X-Total-Count', total);
      if (paginated === 'true') {
        return res.json({ logs, total, page, totalPages: Math.ceil(total / limit) });
      }
      return res.json(logs);
    }
    
    const logs = await Attendance.find(query)
      .populate('studentId', 'name email rollNumber')
      .sort({ createdAt: -1 })
      .lean();
    
    res.setHeader('X-Total-Count', logs.length);
    res.json(logs);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get my attendance logs
// @route   GET /api/attendance/my
// @access  Private (Student)
const getMyAttendance = async (req, res) => {
  try {
    const logs = await Attendance.find({ studentId: req.user._id })
      .sort({ createdAt: -1 })
      .lean();
    res.json(logs);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get summary of all attendance (Admin)
// @route   GET /api/attendance/summary
// @access  Private/Admin
const getAttendanceSummary = async (req, res) => {
  try {

    const { batchId, clusterId, dateStr, startDate, endDate } = req.query;
    const Enrollment = require('../models/Enrollment');
    const Batch = require('../models/Batch');
    require('../models/Cluster');

    let query = {};
    let batchStartDate = null;
    let scopedEnrollments = [];
    let mentorBatchIds = null;

    if (batchId && batchId !== 'all') {
      const enrollFilter = { batchId, status: 'approved' };
      if (req.user?.role === 'student') {
        enrollFilter.studentId = req.user._id;
      } else if (clusterId && clusterId !== 'all') {
        enrollFilter.clusterId = (clusterId === 'unassigned' || clusterId === 'batch') ? null : clusterId;
      }
      const [enrs, batch] = await Promise.all([
        Enrollment.find(enrollFilter)
          .populate('clusterId', 'name color isDeleted')
          .select('studentId clusterId clusterNameSnapshot')
          .lean(),
        Batch.findById(batchId).select('startDate').lean()
      ]);
      scopedEnrollments = enrs;
      const studentIds = scopedEnrollments.map(e => e.studentId);
      query = { studentId: { $in: studentIds } };
      if (batch && batch.startDate) {
        batchStartDate = batch.startDate;
      }
    } else if (req.user.role === 'mentor') {
      const mentorBatches = await Batch.find({
        $or: [{ mentorId: req.user._id }, { mentors: req.user._id }]
      }).select('_id startDate').lean();
      mentorBatchIds = mentorBatches.map(b => b._id);

      const enrollFilter = { batchId: { $in: mentorBatchIds }, status: 'approved' };
      if (clusterId && clusterId !== 'all') {
        enrollFilter.clusterId = (clusterId === 'unassigned' || clusterId === 'batch') ? null : clusterId;
      }
      scopedEnrollments = await Enrollment.find(enrollFilter)
        .populate('clusterId', 'name color isDeleted')
        .select('studentId clusterId clusterNameSnapshot')
        .lean();
      const studentIds = scopedEnrollments.map(e => e.studentId);
      query = { studentId: { $in: studentIds } };
    }

    // Apply narrow date filter when provided (e.g. Day view passes ?dateStr=YYYY-MM-DD → 100x smaller scan!)
    const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
    if (dateStr && dateRegex.test(String(dateStr))) {
      query.dateStr = String(dateStr);
    } else if (startDate || endDate) {
      const range = {};
      if (batchStartDate) {
        range.$gte = new Date(batchStartDate).toISOString().split('T')[0];
      }
      if (startDate && dateRegex.test(String(startDate))) {
        const s = String(startDate);
        range.$gte = range.$gte && range.$gte > s ? range.$gte : s;
      }
      if (endDate && dateRegex.test(String(endDate))) {
        range.$lte = String(endDate);
      }
      if (Object.keys(range).length > 0) {
        query.dateStr = range;
      }
    } else if (batchStartDate) {
      const batchStartStr = new Date(batchStartDate).toISOString().split('T')[0];
      query.dateStr = { $gte: batchStartStr };
    }

    // Fast path: empty student list needs zero DB round-trips
    if (Array.isArray(query.studentId?.$in) && query.studentId.$in.length === 0) {
      return res.json([]);
    }

    const logs = await Attendance.find(query)
      .select('studentId dateStr clusterId clusterNameSnapshot sessionDurationSeconds onsiteDurationSeconds wfhDurationSeconds onsiteMinHours onsiteMaxHours wfhMinHours wfhMaxHours onsiteAllocated wfhAllocated accessType isActive lastCheckInTime checkInTime checkOutTime isLeave leaveHours status manualOverride workHours minRequiredHours maxValidHours')
      .populate('studentId', 'name email rollNumber')
      .sort({ dateStr: -1, createdAt: -1 })
      .lean();

    if (logs.length === 0) {
      return res.json([]);
    }

    const currentClusterByStudent = new Map();
    scopedEnrollments.forEach(enr => {
      if (!enr.studentId) return;
      const cDoc = enr.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted ? enr.clusterId : null;
      currentClusterByStudent.set(enr.studentId.toString(), {
        clusterId: cDoc ? cDoc._id.toString() : (normalizeIdStr(enr.clusterId) || null),
        clusterName: cDoc ? cDoc.name : (enr.clusterNameSnapshot || '')
      });
    });

    const DailyWorkload = require('../models/DailyWorkload');
    const wlQuery = {};
    if (batchId && batchId !== 'all') {
      wlQuery.batchId = batchId;
    } else if (Array.isArray(mentorBatchIds)) {
      wlQuery.batchId = { $in: mentorBatchIds };
    } else if (req.user.role === 'mentor') {
      const mentorBatches = await Batch.find({
        $or: [{ mentorId: req.user._id }, { mentors: req.user._id }]
      }).select('_id').lean();
      wlQuery.batchId = { $in: mentorBatches.map(b => b._id) };
    }
    if (query.dateStr) {
      wlQuery.dateStr = query.dateStr;
    }

    const logStudentIds = Array.from(new Set(logs.map(l => l.studentId?._id || l.studentId).filter(Boolean)));
    const [dailyWorkloads, memberships] = await Promise.all([
      DailyWorkload.find(wlQuery).sort({ updatedAt: -1 }).lean(),
      logStudentIds.length > 0
        ? ClusterMembership.find({ studentId: { $in: logStudentIds } }).select('studentId clusterId joinedAt joinedDateStr leftAt leftDateStr').lean()
        : Promise.resolve([])
    ]);

    const membershipsByStudent = new Map();
    memberships.forEach(m => {
      const sid = normalizeIdStr(m.studentId);
      if (!sid) return;
      if (!membershipsByStudent.has(sid)) membershipsByStudent.set(sid, []);
      membershipsByStudent.get(sid).push(m);
    });

    const wlByKeyDate = new Map();
    for (const wl of dailyWorkloads) {
      const cKey = wl.clusterKey || buildClusterKey(wl.clusterId);
      const mapKey = `${cKey}:${wl.dateStr}`;
      if (!wlByKeyDate.has(mapKey)) wlByKeyDate.set(mapKey, wl);
    }

    const summaryList = logs.map(log => {
      const sId = normalizeIdStr(log.studentId?._id || log.studentId);
      const reconciled = reconcileSplitSeconds(
        log.sessionDurationSeconds || 0,
        log.onsiteDurationSeconds || 0,
        log.wfhDurationSeconds || 0,
        log.accessType || 'on-site'
      );
      let currentOnsite = reconciled.onsite;
      let currentWfh = reconciled.wfh;
      let currentDuration = Math.max(log.sessionDurationSeconds || 0, currentOnsite + currentWfh);

      if (log.isActive) {
        const delta = Math.floor((Date.now() - new Date(log.lastCheckInTime).getTime()) / 1000);
        currentDuration += delta;
        if (log.accessType === 'wfh') {
          currentWfh += delta;
        } else {
          currentOnsite += delta;
        }
      }

      const curMeta = currentClusterByStudent.get(sId);
      const logClusterId = resolveClusterIdForDate({
        memberships: membershipsByStudent.get(sId) || [],
        fallbackClusterId: curMeta?.clusterId || log.clusterId || null,
        dateStr: log.dateStr
      }) || normalizeIdStr(log.clusterId);
      const wl = wlByKeyDate.get(`${buildClusterKey(logClusterId)}:${log.dateStr}`)
        || wlByKeyDate.get(`batch:${log.dateStr}`);

      const effOnsiteMin = wl?.onsiteMinHours || log.onsiteMinHours || 2;
      const effOnsiteMax = wl?.onsiteMaxHours || log.onsiteMaxHours || 10;
      const effWfhMin = wl?.wfhMinHours || log.wfhMinHours || 3;
      const effWfhMax = wl?.wfhMaxHours || log.wfhMaxHours || 10;
      const effOnsiteAlloc = wl
        ? Boolean(wl.onsiteAllocated || (log.onsiteDurationSeconds || 0) > 0)
        : Boolean(log.onsiteAllocated || (log.onsiteDurationSeconds || 0) > 0);
      const effWfhAlloc = wl
        ? Boolean(wl.wfhAllocated || (log.wfhDurationSeconds || 0) > 0)
        : Boolean(log.wfhAllocated || (log.wfhDurationSeconds || 0) > 0);

      let effStatus = log.status;
      if (wl && !log.manualOverride && !log.isActive && !log.isLeave && log.status !== 'Leave') {
        if (currentOnsite > effOnsiteMax * 3600 || currentWfh > effWfhMax * 3600) {
          effStatus = 'Invalid';
        } else {
          const onsiteOk = !effOnsiteAlloc || currentOnsite >= effOnsiteMin * 3600;
          const wfhOk = !effWfhAlloc || currentWfh >= effWfhMin * 3600;
          effStatus = (onsiteOk && wfhOk && (currentOnsite > 0 || currentWfh > 0)) ? 'Present' : 'Absent';
        }
      }

      return {
        _id: log._id,
        studentId: log.studentId?._id,
        name: log.studentId?.name || 'Unknown',
        email: log.studentId?.email,
        rollNumber: log.studentId?.rollNumber,
        clusterId: logClusterId || curMeta?.clusterId || null,
        clusterName: curMeta?.clusterName || log.clusterNameSnapshot || '',
        recordedClusterName: log.clusterNameSnapshot || curMeta?.clusterName || '',
        date: log.dateStr,
        totalSeconds: currentDuration,
        onsiteSeconds: currentOnsite,
        wfhSeconds: currentWfh,
        onsiteMinHours: effOnsiteMin,
        onsiteMaxHours: effOnsiteMax,
        wfhMinHours: effWfhMin,
        wfhMaxHours: effWfhMax,
        onsiteAllocated: effOnsiteAlloc,
        wfhAllocated: effWfhAlloc,
        accessType: log.accessType || 'on-site',
        firstCheckIn: log.checkInTime,
        lastCheckOut: log.checkOutTime,
        isActive: log.isActive,
        isOnHold: Boolean(log.isOnHold && !log.isActive),
        holdReason: log.holdReason || '',
        holdStartedAt: log.holdStartedAt || null,
        isLeave: log.isLeave,
        leaveHours: log.leaveHours,
        requiredPresentHours: log.minRequiredHours || log.workHours || (log.accessType === 'wfh' ? effWfhMin : effOnsiteMin),
        maxValidHours: log.maxValidHours || 10,
        status: effStatus,
        manualOverride: Boolean(log.manualOverride)
      };
    });

    res.json(summaryList);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get my attendance summary (Student)
// @route   GET /api/attendance/my-summary
// @access  Private (Student)
const getMyAttendanceSummary = async (req, res) => {
  try {
    // Auto-close any previous active sessions first
    await autoCloseOldSessions(req.user._id);

    // Get batch start date to filter logs
    const Enrollment = require('../models/Enrollment');
    const enrollments = await Enrollment.find({ studentId: req.user._id, status: 'approved' }).populate('batchId').lean();
    
    let batchStartDate = null;
    let reqHours = 4;
    let maxHours = 10;

    if (enrollments.length > 0 && enrollments[0].batchId) {
      const b = enrollments[0].batchId;
      batchStartDate = b.startDate;
      if (b.requiredPresentHours !== undefined) reqHours = b.requiredPresentHours;
      if (b.maxValidHours !== undefined) maxHours = b.maxValidHours;
    }

    const query = { studentId: req.user._id };
    if (batchStartDate) {
      const batchStartStr = new Date(batchStartDate).toISOString().split('T')[0];
      query.dateStr = { $gte: batchStartStr };
    }

    const logs = await Attendance.find(query)
      .select('dateStr clusterId clusterNameSnapshot sessionDurationSeconds onsiteDurationSeconds wfhDurationSeconds onsiteMinHours onsiteMaxHours wfhMinHours wfhMaxHours onsiteAllocated wfhAllocated checkInTime lastCheckInTime checkOutTime isActive isOnHold holdReason holdStartedAt isLeave leaveHours status manualOverride accessType workHours minRequiredHours maxValidHours')
      .sort({ dateStr: -1, createdAt: -1 })
      .lean();
    
    const serverNowMs = Date.now();
    const summaryList = logs.map(log => {
      const reconciled = reconcileSplitSeconds(
        log.sessionDurationSeconds || 0,
        log.onsiteDurationSeconds || 0,
        log.wfhDurationSeconds || 0,
        log.accessType || 'on-site'
      );
      const baseOnsiteSeconds = reconciled.onsite;
      const baseWfhSeconds = reconciled.wfh;
      let currentOnsite = baseOnsiteSeconds;
      let currentWfh = baseWfhSeconds;
      let currentDuration = Math.max(log.sessionDurationSeconds || 0, currentOnsite + currentWfh);

      if (log.isActive && log.lastCheckInTime) {
        const delta = Math.max(0, Math.floor((serverNowMs - new Date(log.lastCheckInTime).getTime()) / 1000));
        currentDuration += delta;
        if (log.accessType === 'wfh') {
          currentWfh += delta;
        } else {
          currentOnsite += delta;
        }
      }
      
      const dayReqHours = log.minRequiredHours !== undefined ? log.minRequiredHours : (log.workHours || reqHours);
      const dayMaxHours = log.maxValidHours !== undefined ? log.maxValidHours : maxHours;

      return {
        _id: log._id,
        date: log.dateStr,
        clusterId: log.clusterId || null,
        clusterNameSnapshot: log.clusterNameSnapshot || '',
        totalSeconds: currentDuration,
        onsiteSeconds: currentOnsite,
        wfhSeconds: currentWfh,
        baseOnsiteSeconds,
        baseWfhSeconds,
        serverNowMs,
        onsiteMinHours: log.onsiteMinHours || 2,
        onsiteMaxHours: log.onsiteMaxHours || 10,
        wfhMinHours: log.wfhMinHours || 3,
        wfhMaxHours: log.wfhMaxHours || 10,
        onsiteAllocated: Boolean(log.onsiteAllocated || (log.onsiteDurationSeconds > 0)),
        wfhAllocated: Boolean(log.wfhAllocated || (log.wfhDurationSeconds > 0)),
        firstCheckIn: log.checkInTime,
        lastCheckInTime: log.lastCheckInTime,
        lastCheckOut: log.checkOutTime,
        isActive: log.isActive,
        isOnHold: Boolean(log.isOnHold && !log.isActive),
        holdReason: log.holdReason || '',
        holdStartedAt: log.holdStartedAt || null,
        isLeave: log.isLeave,
        leaveHours: log.leaveHours,
        status: log.status,
        accessType: log.accessType || 'on-site',
        workHours: log.workHours || dayReqHours,
        requiredPresentHours: dayReqHours,
        maxValidHours: dayMaxHours,
        manualOverride: Boolean(log.manualOverride)
      };
    });
    
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json(summaryList);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Admin check-out specific student
// @route   PUT /api/attendance/admin/checkout/:id
// @access  Private/Admin
const adminCheckOutStudent = async (req, res) => {
  try {
    const attendance = await Attendance.findById(req.params.id);

    if (!attendance) {
      return res.status(404).json({ message: 'Session not found' });
    }

    if (attendance.isActive) {
      const now = Date.now();
      const durationMs = now - new Date(attendance.lastCheckInTime).getTime();
      const elapsedSec = Math.max(0, Math.floor(durationMs / 1000));
      
      attendance.checkOutTime = now;
      attendance.isActive = false;

      evaluateAttendanceRecord(attendance, elapsedSec);
      await attendance.save();
      try {
        require('./analyticsController').invalidateStudentAnalyticsCache(attendance.studentId);
      } catch {}

      // Emit socket event
      try {
        const { emitToUser } = require('../sockets/socketHandlers');
        emitToUser(attendance.studentId.toString(), 'force-checkout', { attendanceId: attendance._id });
      } catch (err) {
        console.error('Failed to emit force-checkout socket event:', err);
      }
      try {
        require('./analyticsController').invalidateStudentAnalyticsCache(attendance.studentId);
      } catch {}
    }

    res.json(attendance);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Auto check-out student (e.g. on disciplinary suspension or block)
const autoCheckOutStudent = async (studentId, reason = 'Administrative action') => {
  try {
    const activeAttendance = await Attendance.findOne({ studentId, isActive: true });
    if (!activeAttendance) return null;

    const now = Date.now();
    const durationMs = activeAttendance.lastCheckInTime ? (now - new Date(activeAttendance.lastCheckInTime).getTime()) : 0;
    const elapsedSec = Math.max(0, Math.floor(durationMs / 1000));
    activeAttendance.checkOutTime = now;
    activeAttendance.isActive = false;

    evaluateAttendanceRecord(activeAttendance, elapsedSec);
    await activeAttendance.save();

    // Emit real-time socket events
    try {
      const { emitToUser, getIO } = require('../sockets/socketHandlers');
      emitToUser(studentId.toString(), 'force-checkout', { 
        attendanceId: activeAttendance._id, 
        reason: reason || 'Access suspended or blocked' 
      });
      const io = getIO();
      if (io) {
        io.emit('attendanceUpdate', { studentId: studentId.toString(), status: 'checked-out', reason });
      }
    } catch (socketErr) {
      console.warn('Socket emit warning on auto-checkout:', socketErr.message);
    }

    return activeAttendance;
  } catch (err) {
    console.error('Error in autoCheckOutStudent:', err);
    return null;
  }
};

// @desc    Admin check-out all active students
// @route   PUT /api/attendance/admin/checkout-all
// @access  Private/Admin
const adminCheckOutAll = async (req, res) => {
  try {
    const { studentIds } = req.body;
    let query = { isActive: true };
    
    if (studentIds && Array.isArray(studentIds) && studentIds.length > 0) {
      query.studentId = { $in: studentIds };
    }

    const activeSessions = await Attendance.find(query);
    const now = Date.now();

    for (let attendance of activeSessions) {
      const durationMs = now - new Date(attendance.lastCheckInTime).getTime();
      const elapsedSec = Math.max(0, Math.floor(durationMs / 1000));
      
      attendance.checkOutTime = now;
      attendance.isActive = false;

      evaluateAttendanceRecord(attendance, elapsedSec);
      await attendance.save();
      try {
        require('./analyticsController').invalidateStudentAnalyticsCache(attendance.studentId);
      } catch {}

      // Emit socket event
      try {
        const { emitToUser } = require('../sockets/socketHandlers');
        emitToUser(attendance.studentId.toString(), 'force-checkout', { attendanceId: attendance._id });
      } catch (err) {
        console.error('Failed to emit force-checkout socket event:', err);
      }
    }

    res.json({ message: `Successfully checked out ${activeSessions.length} students` });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// In-memory bounded cache for active student count
const ACTIVE_COUNT_CACHE_TTL_MS = 5000; // 5 seconds
const activeCountCache = createManagedCache('activeCountCache', {
  maxEntries: 250,
  defaultTtlMs: ACTIVE_COUNT_CACHE_TTL_MS,
  maxBytes: 512 * 1024
});

const clearActiveCountCache = () => {
  try {
    activeCountCache.clear();
  } catch {}
};

// @desc    Get count of active students
// @route   GET /api/attendance/active-count
// @access  Private (Student/Admin/Mentor)
const getActiveCount = async (req, res) => {
  try {
    const { batchId } = req.query;
    const cacheKey = `${req.user._id}_${req.user.role}_${batchId || 'default'}`;
    const now = Date.now();
    if (activeCountCache.has(cacheKey)) {
      const cached = activeCountCache.get(cacheKey);
      if (now - cached.timestamp < ACTIVE_COUNT_CACHE_TTL_MS) {
        return res.json({ activeCount: cached.count });
      }
    }

    const Enrollment = require('../models/Enrollment');
    const Batch = require('../models/Batch');

    let studentIdsToFilter = null;

    if (req.user.role === 'student') {
      // For student: Find all batch(es) student is enrolled in
      const studentEnrollments = await Enrollment.find({ studentId: req.user._id, status: 'approved' }).select('batchId').lean();
      const studentBatchIds = studentEnrollments.map(e => e.batchId).filter(Boolean);

      if (studentBatchIds.length === 0) {
        return res.json({ activeCount: 0 });
      }

      // Find all students enrolled in those same batches
      const peerEnrollments = await Enrollment.find({ batchId: { $in: studentBatchIds }, status: 'approved' }).select('studentId').lean();
      studentIdsToFilter = [...new Set(peerEnrollments.map(e => e.studentId.toString()))];

    } else if (req.user.role === 'mentor') {
      // For mentor: Filter by requested batchId or mentor's assigned batches
      let targetBatchIds = [];

      if (batchId && batchId !== 'all') {
        targetBatchIds = [batchId];
      } else {
        // Find all batches assigned to this mentor
        const mentorBatches = await Batch.find({ mentorId: req.user._id }).select('_id').lean();
        targetBatchIds = mentorBatches.map(b => b._id);

        // Also check if mentor object has batches array
        if (req.user.batches && Array.isArray(req.user.batches) && req.user.batches.length > 0) {
          req.user.batches.forEach(bId => {
            if (!targetBatchIds.some(id => id.toString() === bId.toString())) {
              targetBatchIds.push(bId);
            }
          });
        }
      }

      if (targetBatchIds.length === 0) {
        return res.json({ activeCount: 0 });
      }

      const batchEnrollments = await Enrollment.find({ batchId: { $in: targetBatchIds }, status: 'approved' }).select('studentId').lean();
      studentIdsToFilter = [...new Set(batchEnrollments.map(e => e.studentId.toString()))];

    } else if (req.user.role === 'admin') {
      // For admin: If batchId specified and not 'all', filter by that batch; otherwise global count
      if (batchId && batchId !== 'all') {
        const batchEnrollments = await Enrollment.find({ batchId, status: 'approved' }).select('studentId').lean();
        studentIdsToFilter = batchEnrollments.map(e => e.studentId).filter(Boolean);
      }
    }

    const todayStr = getISTDateStr();
    const query = { dateStr: todayStr, isActive: true, isOnHold: { $ne: true } };
    if (studentIdsToFilter !== null) {
      query.studentId = { $in: studentIdsToFilter };
    }

    // Count UNIQUE students active today so duplicate rows or stale past sessions never inflate Online count
    const uniqueActiveStudentIds = await Attendance.distinct('studentId', query);
    const activeCount = uniqueActiveStudentIds.length;
    activeCountCache.set(cacheKey, { count: activeCount, timestamp: Date.now() });
    res.json({ activeCount });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get public attendance summary (no auth required)
// @route   GET /api/public/attendance/summary
// @access  Public
const getPublicAttendanceSummary = async (req, res) => {
  try {
    const { batchId, clusterId, date } = req.query;
    const targetDateStr = date || getISTDateStr();

    let query = { dateStr: targetDateStr };
    let totalStrength = 0;
    let students = [];
    let studentClusterMap = new Map();

    if (batchId) {
      const Enrollment = require('../models/Enrollment');
      require('../models/Cluster');
      const enrollFilter = { batchId, status: 'approved' };
      if (clusterId && clusterId !== 'all') {
        enrollFilter.clusterId = (clusterId === 'unassigned' || clusterId === 'batch') ? null : clusterId;
      }
      const enrollments = await Enrollment.find(enrollFilter)
        .populate('studentId', 'name email rollNumber')
        .populate('clusterId', 'name color isDeleted')
        .lean();

      enrollments.forEach(e => {
        if (!e.studentId) return;
        const cDoc = e.clusterId && typeof e.clusterId === 'object' && !e.clusterId.isDeleted ? e.clusterId : null;
        studentClusterMap.set(String(e.studentId._id), {
          clusterId: cDoc ? String(cDoc._id) : (normalizeIdStr(e.clusterId) || null),
          clusterName: cDoc ? cDoc.name : (e.clusterNameSnapshot || '')
        });
      });

      students = enrollments.map(e => e.studentId).filter(Boolean);
      totalStrength = students.length;

      const studentIds = students.map(s => s._id);
      query.studentId = { $in: studentIds };
    } else {
      const User = require('../models/User');
      students = await User.find({ role: 'student' }).select('name email rollNumber').lean();
      totalStrength = students.length;

      const studentIds = students.map(s => s._id);
      query.studentId = { $in: studentIds };
    }

    const Leave = require('../models/Leave');
    const DailyWorkload = require('../models/DailyWorkload');

    const [logs, accessGrants, leaves, dailyWorkloads, memberships] = await Promise.all([
      Attendance.find(query)
        .select('studentId dateStr clusterId clusterNameSnapshot sessionDurationSeconds onsiteDurationSeconds wfhDurationSeconds onsiteMinHours onsiteMaxHours wfhMinHours wfhMaxHours onsiteAllocated wfhAllocated accessType isActive lastCheckInTime checkInTime checkOutTime isLeave leaveHours status manualOverride workHours minRequiredHours maxValidHours')
        .lean(),
      CheckInAccess.find(batchId ? { batchId, dateStr: targetDateStr } : { dateStr: targetDateStr })
        .select('studentId dateStr clusterId clusterNameSnapshot accessType workHours minHours maxHours onsiteAllocated wfhAllocated onsiteMinHours onsiteMaxHours wfhMinHours wfhMaxHours')
        .lean(),
      Leave.find({
        status: 'approved',
        $or: [
          { startDate: targetDateStr },
          {
            leaveType: 'multiple_days',
            startDate: { $lte: targetDateStr },
            endDate: { $gte: targetDateStr }
          }
        ]
      }).lean(),
      batchId ? DailyWorkload.find({ batchId, dateStr: targetDateStr }).lean() : Promise.resolve([]),
      students.length > 0
        ? ClusterMembership.find({ studentId: { $in: students.map(s => s._id) } })
            .select('studentId clusterId joinedAt joinedDateStr leftAt leftDateStr')
            .lean()
        : Promise.resolve([])
    ]);

    const wlByKey = new Map();
    dailyWorkloads.forEach(w => {
      wlByKey.set(w.clusterKey || buildClusterKey(w.clusterId), w);
    });

    const membershipsByStudent = new Map();
    memberships.forEach(m => {
      const sid = normalizeIdStr(m.studentId);
      if (!sid) return;
      if (!membershipsByStudent.has(sid)) membershipsByStudent.set(sid, []);
      membershipsByStudent.get(sid).push(m);
    });

    const logsMap = {};
    logs.forEach(log => {
      logsMap[String(log.studentId)] = log;
    });

    const accessMap = {};
    accessGrants.forEach(grant => {
      accessMap[String(grant.studentId)] = grant;
    });

    const leavesMap = {};
    leaves.forEach(l => {
      leavesMap[String(l.studentId)] = l;
    });

    const summaryList = students.map(student => {
      const sId = String(student._id);
      const log = logsMap[sId];
      const grant = accessMap[sId];
      const clusterMeta = studentClusterMap.get(sId);
      const activeClusterIdForDay = resolveClusterIdForDate({
        memberships: membershipsByStudent.get(sId) || [],
        fallbackClusterId: clusterMeta?.clusterId || log?.clusterId || grant?.clusterId || null,
        dateStr: targetDateStr
      }) || normalizeIdStr(log?.clusterId || grant?.clusterId);
      const dailyWorkload = wlByKey.get(buildClusterKey(activeClusterIdForDay)) || wlByKey.get('batch') || null;
      const accessType = grant?.accessType || log?.accessType || 'on-site';
      const workHours = grant?.workHours || grant?.minHours || log?.workHours || null;
      const minHours = grant?.minHours || log?.minRequiredHours || 4;
      const maxHours = grant?.maxHours || log?.maxValidHours || 10;
      const studentLeave = leavesMap[sId];
      
      const reconciled = reconcileSplitSeconds(
        log ? (log.sessionDurationSeconds || 0) : 0,
        log ? (log.onsiteDurationSeconds || 0) : 0,
        log ? (log.wfhDurationSeconds || 0) : 0,
        accessType
      );
      let currentOnsite = reconciled.onsite;
      let currentWfh = reconciled.wfh;
      let currentDuration = Math.max(log ? (log.sessionDurationSeconds || 0) : 0, currentOnsite + currentWfh);

      if (log && log.isActive) {
        const delta = Math.floor((Date.now() - new Date(log.lastCheckInTime).getTime()) / 1000);
        currentDuration += delta;
        if (accessType === 'wfh') {
          currentWfh += delta;
        } else {
          currentOnsite += delta;
        }
      }

      const onsiteMinHours = dailyWorkload?.onsiteMinHours || grant?.onsiteMinHours || log?.onsiteMinHours || 4;
      const onsiteMaxHours = dailyWorkload?.onsiteMaxHours || grant?.onsiteMaxHours || log?.onsiteMaxHours || 10;
      const wfhMinHours = dailyWorkload?.wfhMinHours || grant?.wfhMinHours || log?.wfhMinHours || 4;
      const wfhMaxHours = dailyWorkload?.wfhMaxHours || grant?.wfhMaxHours || log?.wfhMaxHours || 10;

      const onsiteAllocated = dailyWorkload
        ? Boolean(dailyWorkload.onsiteAllocated || currentOnsite > 0 || grant?.onsiteAllocated || accessType === 'on-site')
        : Boolean(log?.onsiteAllocated || grant?.onsiteAllocated || currentOnsite > 0 || accessType === 'on-site');
      const wfhAllocated = dailyWorkload
        ? Boolean(dailyWorkload.wfhAllocated || currentWfh > 0 || grant?.wfhAllocated || accessType === 'wfh')
        : Boolean(log?.wfhAllocated || grant?.wfhAllocated || currentWfh > 0 || accessType === 'wfh');

      const onsiteMet = !onsiteAllocated || currentOnsite >= (onsiteMinHours * 3600);
      const wfhMet = !wfhAllocated || currentWfh >= (wfhMinHours * 3600);
      const bothMet = onsiteMet && wfhMet;

      // Evaluate accurate day status (Present, In Progress, Invalid, Leave, Absent), respecting manual mentor/admin overrides
      let computedStatus = 'Absent';
      const isOvertime = (currentOnsite / 3600) > onsiteMaxHours || (currentWfh / 3600) > wfhMaxHours;
      if (log?.manualOverride && !log?.isActive && log?.status && log.status !== 'In Progress') {
        computedStatus = log.status;
      } else if (log?.status === 'Leave' || (studentLeave && studentLeave.leaveType !== 'hours' && !log?.isActive && !bothMet)) {
        computedStatus = 'Leave';
      } else if (log?.status === 'Invalid' || isOvertime) {
        computedStatus = 'Invalid';
      } else if (bothMet && (currentOnsite > 0 || currentWfh > 0 || (log?.leaveHours || 0) > 0)) {
        computedStatus = 'Present';
      } else if (log?.isActive) {
        computedStatus = 'In Progress';
      } else if (log?.status === 'Present' && bothMet) {
        computedStatus = 'Present';
      }
      
      return {
        _id: log ? log._id : `absent_${sId}`,
        studentId: sId,
        name: student.name || 'Unknown',
        email: student.email,
        rollNumber: student.rollNumber,
        clusterId: clusterMeta?.clusterId || activeClusterIdForDay || null,
        clusterName: clusterMeta?.clusterName || log?.clusterNameSnapshot || '',
        date: targetDateStr,
        totalSeconds: currentDuration,
        onsiteSeconds: currentOnsite,
        wfhSeconds: currentWfh,
        onsiteMinHours,
        onsiteMaxHours,
        wfhMinHours,
        wfhMaxHours,
        onsiteAllocated,
        wfhAllocated,
        onsiteMet,
        wfhMet,
        bothMet,
        firstCheckIn: log ? log.checkInTime : null,
        lastCheckOut: log ? log.checkOutTime : null,
        isActive: log ? log.isActive : false,
        manualOverride: Boolean(log?.manualOverride),
        isLeave: Boolean(log?.isLeave || (studentLeave && studentLeave.leaveType !== 'hours')),
        leaveHours: log ? log.leaveHours : 0,
        leaveInfo: studentLeave ? (
          studentLeave.leaveType === 'hours'
            ? `Hour Leave (${studentLeave.startTime} - ${studentLeave.endTime})`
            : studentLeave.leaveType === 'multiple_days'
              ? `Multiple Day Leave (${studentLeave.startDate} to ${studentLeave.endDate})`
              : 'Day Leave'
        ) : null,
        leaveType: studentLeave ? studentLeave.leaveType : null,
        status: computedStatus,
        accessType,
        workHours,
        minHours,
        maxHours,
        isCheckedIn: !!log
      };
    });
    
    res.json({ totalStrength, logs: summaryList });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const ALLOWED_ATTENDANCE_STATUSES = ['In Progress', 'Present', 'Absent', 'Invalid', 'Leave'];

const updateAttendanceRecord = async (req, res) => {
  try {
    const { id } = req.params;
    const { dateStr, hours, onsiteHours, wfhHours, status } = req.body;

    if (!ALLOWED_ATTENDANCE_STATUSES.includes(status)) {
      return res.status(400).json({ message: 'Invalid attendance status.' });
    }

    const hasSplitHours = onsiteHours !== undefined || wfhHours !== undefined;
    const onsiteSec = hasSplitHours ? Math.max(0, Math.round(Number(onsiteHours || 0) * 3600)) : null;
    const wfhSec = hasSplitHours ? Math.max(0, Math.round(Number(wfhHours || 0) * 3600)) : null;
    const totalSec = hasSplitHours
      ? (onsiteSec + wfhSec)
      : Math.max(0, Math.round(Number(hours || 0) * 3600));

    const isManualFinalStatus = status !== 'In Progress';
    const targetDate = dateStr || getISTDateStr();

    let record;
    if (id.startsWith('absent_')) {
      const studentId = id.replace('absent_', '');
      const Enrollment = require('../models/Enrollment');
      const enr = await Enrollment.findOne({ studentId, status: 'approved' }).select('clusterId clusterNameSnapshot').lean();
      const now = new Date();
      record = await Attendance.findOneAndUpdate(
        { studentId, dateStr: targetDate },
        {
          $set: {
            sessionDurationSeconds: totalSec,
            onsiteDurationSeconds: hasSplitHours ? onsiteSec : totalSec,
            wfhDurationSeconds: hasSplitHours ? wfhSec : 0,
            onsiteAllocated: hasSplitHours ? onsiteSec > 0 : totalSec > 0,
            wfhAllocated: hasSplitHours ? wfhSec > 0 : false,
            clusterId: enr?.clusterId || null,
            clusterNameSnapshot: enr?.clusterNameSnapshot || '',
            status,
            isLeave: status === 'Leave',
            isActive: !isManualFinalStatus,
            manualOverride: isManualFinalStatus,
            manualOverrideBy: req.user._id,
            ...(isManualFinalStatus ? { checkOutTime: now } : { lastCheckInTime: now })
          },
          $setOnInsert: {
            studentId,
            dateStr: targetDate,
            checkInTime: now,
            lastCheckInTime: now
          }
        },
        { upsert: true, returnDocument: 'after' }
      );
    } else {
      record = await Attendance.findById(id);
      if (!record) {
        return res.status(404).json({ message: 'Attendance record not found' });
      }
      record.sessionDurationSeconds = totalSec;
      if (hasSplitHours) {
        record.onsiteDurationSeconds = onsiteSec;
        record.wfhDurationSeconds = wfhSec;
        if (onsiteSec > 0) record.onsiteAllocated = true;
        if (wfhSec > 0) record.wfhAllocated = true;
      } else if (record.accessType === 'wfh') {
        record.wfhDurationSeconds = totalSec;
      } else {
        record.onsiteDurationSeconds = totalSec;
      }
      record.status = status;
      record.isLeave = status === 'Leave';
      record.manualOverride = isManualFinalStatus;
      record.manualOverrideBy = req.user._id;
      if (isManualFinalStatus) {
        record.isActive = false;
        record.checkOutTime = record.checkOutTime || new Date();
      } else {
        record.isActive = true;
        record.lastCheckInTime = new Date();
      }
      await record.save();
    }

    try {
      require('./analyticsController').invalidateStudentAnalyticsCache(record.studentId);
    } catch {}

    try {
      const { emitToUser, emitToBatch } = require('../sockets/socketHandlers');
      const Enrollment = require('../models/Enrollment');
      const socketPayload = {
        studentId: record.studentId.toString(),
        dateStr: record.dateStr,
        status: record.status,
        manualOverride: Boolean(record.manualOverride)
      };
      emitToUser(record.studentId.toString(), 'attendance_updated', socketPayload);
      const enrollments = await Enrollment.find({ studentId: record.studentId, status: 'approved' }).select('batchId').lean();
      enrollments.forEach(en => {
        if (en.batchId) emitToBatch(en.batchId.toString(), 'attendance_updated', socketPayload);
      });
    } catch {}

    res.json({ success: true, message: 'Attendance updated successfully', record });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

module.exports = {
  checkIn,
  checkOut,
  getAllAttendance,
  getMyAttendance,
  getAttendanceSummary,
  getMyAttendanceSummary,
  adminCheckOutStudent,
  adminCheckOutAll,
  autoCheckOutStudent,
  getActiveCount,
  clearActiveCountCache,
  getPublicAttendanceSummary,
  updateAttendanceRecord,
  processBatchAutoCheckouts,
  autoCloseAllOldSessions,
  evaluateAttendanceRecord,
  getBatchHourLimits
};
