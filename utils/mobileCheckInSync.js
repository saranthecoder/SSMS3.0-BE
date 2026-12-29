const Attendance = require('../models/Attendance');
const CheckInAccess = require('../models/CheckInAccess');
const MobileCollectionRecord = require('../models/MobileCollectionRecord');
const MobileCollectionSession = require('../models/MobileCollectionSession');
const { getISTDateStr } = require('./checkinEligibility');
const {
  MOBILE_STATUS,
  applyCheckInHoldToAttendance,
  resumeHeldAttendanceTimer
} = require('./mobileCollectionHelper');
const socketHandlers = require('../sockets/socketHandlers');

const invalidateAnalyticsSafe = (studentId) => {
  try {
    require('../controllers/analyticsController').invalidateStudentAnalyticsCache(studentId);
  } catch {}
  try {
    require('../controllers/attendanceController').clearActiveCountCache?.();
  } catch {}
};

const emitMobileCheckInSyncEvents = ({ studentId, batchId, dateStr, action, checkInOnHold }) => {
  try {
    socketHandlers.broadcast('mobile-collection-updated', {
      batchId: batchId ? String(batchId) : '',
      dateStr,
      action,
      studentId: String(studentId)
    });
    socketHandlers.emitToUser?.(String(studentId), 'attendance-updated', {
      studentId: String(studentId),
      checkInOnHold: Boolean(checkInOnHold),
      action
    });
  } catch {}
};

/**
 * Returns true when a student is strictly WFH-only today (must NEVER be locked, held, or modified by On-Site automation).
 */
const isWfhOnlyStudentToday = async ({ studentId, batchId = null, dateStr = null } = {}) => {
  if (!studentId) return false;
  const targetDate = dateStr || getISTDateStr(new Date());
  const accessQuery = { studentId, dateStr: targetDate };
  if (batchId) accessQuery.batchId = batchId;

  const [access, attDoc] = await Promise.all([
    CheckInAccess.findOne(accessQuery).select('accessType onsiteAllocated wfhAllocated').lean(),
    Attendance.findOne({ studentId, dateStr: targetDate }).select('accessType onsiteAllocated wfhAllocated').lean()
  ]);

  if (access) {
    if (access.wfhAllocated && !access.onsiteAllocated) return true;
    if (access.accessType === 'wfh' && !access.onsiteAllocated) return true;
  }
  if (attDoc) {
    if (attDoc.accessType === 'wfh' && !attDoc.onsiteAllocated) return true;
    if (attDoc.wfhAllocated && !attDoc.onsiteAllocated) return true;
  }
  return false;
};

/**
 * Automatically puts today's On-Site Attendance timer on Hold and moves today's
 * MobileCollectionRecord to released_for_break when a locked device is unlocked.
 */
const holdStudentCheckInForUnlock = async ({
  studentId,
  batchId = null,
  actorUser = null,
  reason = 'Mobile unlocked — Check-In placed on Hold until re-lock',
  now = new Date()
} = {}) => {
  if (!studentId) return { held: false, pausedTimer: false };
  const dateStr = getISTDateStr(now);
  if (await isWfhOnlyStudentToday({ studentId, batchId, dateStr })) {
    return { held: false, pausedTimer: false, wfhSkipped: true };
  }
  const attDoc = await Attendance.findOne({ studentId, dateStr });

  let pausedTimer = false;
  if (attDoc && attDoc.accessType !== 'wfh') {
    const holdRes = applyCheckInHoldToAttendance(attDoc, { reason, now });
    pausedTimer = Boolean(holdRes.pausedActiveTimer);
    await attDoc.save();
    invalidateAnalyticsSafe(studentId);
  }

  const resolvedBatchId = batchId || attDoc?.batchId || null;
  if (resolvedBatchId) {
    let rec = await MobileCollectionRecord.findOne({ studentId, batchId: resolvedBatchId, dateStr });
    if (rec && (rec.status === MOBILE_STATUS.DEPOSITED || rec.status === MOBILE_STATUS.RELEASED_FOR_BREAK || rec.initialCheckInGranted)) {
      const prevStatus = rec.status;
      rec.status = MOBILE_STATUS.RELEASED_FOR_BREAK;
      rec.checkInOnHold = true;
      rec.checkInHoldAt = now;
      rec.checkInHoldBy = actorUser?._id || null;
      rec.checkInHoldWasActive = rec.checkInHoldWasActive || pausedTimer;
      rec.checkInHoldReason = reason;
      rec.returnedAt = now;
      rec.returnedBy = actorUser?._id || null;
      if (!rec.depositCount || rec.depositCount < 1) rec.depositCount = 1;
      rec.initialCheckInGranted = true;
      if (Array.isArray(rec.depositCycles) && rec.depositCycles.length > 0) {
        const last = rec.depositCycles[rec.depositCycles.length - 1];
        if (!last.releasedAt) {
          last.releasedAt = now;
          last.releasedBy = actorUser?._id || null;
          last.releaseReason = reason;
          last.heldCheckIn = true;
        }
      }
      rec.auditLogs.push({
        action: 'MOBILE_RELEASED_CHECKIN_ON_HOLD',
        fromStatus: prevStatus,
        toStatus: MOBILE_STATUS.RELEASED_FOR_BREAK,
        actorId: actorUser?._id || studentId,
        actorName: actorUser?.name || actorUser?.role || 'Staff',
        actorRole: actorUser?.role || 'mentor',
        note: reason,
        timestamp: now
      });
      await rec.save();
    }
  }

  emitMobileCheckInSyncEvents({
    studentId,
    batchId: resolvedBatchId,
    dateStr,
    action: 'released',
    checkInOnHold: true
  });

  return { held: true, pausedTimer };
};

/**
 * Automatically clears Check-In Hold and resumes today's paused On-Site Attendance timer
 * when a student's phone is locked / re-deposited.
 */
const resumeStudentCheckInForLock = async ({
  studentId,
  batchId = null,
  actorUser = null,
  reason = 'Mobile locked — On-Site Check-In resumed',
  autoStartTimer = false,
  now = new Date()
} = {}) => {
  if (!studentId) return { resumed: false, autoStarted: false, initialGranted: false };
  const dateStr = getISTDateStr(now);
  if (await isWfhOnlyStudentToday({ studentId, batchId, dateStr })) {
    return { resumed: false, autoStarted: false, initialGranted: false, wfhSkipped: true };
  }
  let attDoc = await Attendance.findOne({ studentId, dateStr });

  let resolvedBatchId = batchId || attDoc?.batchId || null;
  let rec = resolvedBatchId
    ? await MobileCollectionRecord.findOne({ studentId, batchId: resolvedBatchId, dateStr })
    : await MobileCollectionRecord.findOne({ studentId, dateStr });

  if (!resolvedBatchId && rec) resolvedBatchId = rec.batchId;

  // Ensure initial On-Site Check-In access exists whenever mobile is confirmed/locked (respects Leave & WFH)
  let initialGranted = false;
  if (resolvedBatchId) {
    const existingAccess = await CheckInAccess.findOne({ studentId, batchId: resolvedBatchId, dateStr })
      .select('accessType')
      .lean();
    if (!existingAccess || existingAccess.accessType !== 'on-site') {
      try {
        const { enableDailyCheckInForClearedStudent } = require('../controllers/mobileCollectionController');
        if (typeof enableDailyCheckInForClearedStudent === 'function') {
          const session = await MobileCollectionSession.findOne({ batchId: resolvedBatchId, dateStr }).lean();
          const grantRes = await enableDailyCheckInForClearedStudent({
            studentId,
            batchId: resolvedBatchId,
            dateStr,
            actorUser,
            session
          });
          initialGranted = Boolean(grantRes?.enabled);
        }
      } catch {}
    }
  }

  const hasPriorTimerSession = Boolean(
    rec?.checkInHoldWasActive ||
    attDoc?.checkInTime ||
    Number(attDoc?.onsiteDurationSeconds || 0) > 0
  );
  let timerResumed = false;
  let autoStarted = false;
  if (attDoc && attDoc.accessType !== 'wfh' && (rec?.checkInHoldWasActive || attDoc.isOnHold)) {
    if (!attDoc.isActive && (hasPriorTimerSession || autoStartTimer)) {
      const resObj = resumeHeldAttendanceTimer(attDoc, { now });
      timerResumed = Boolean(resObj.resumed);
      if (!attDoc.checkInTime) attDoc.checkInTime = now;
      attDoc.checkOutTime = undefined;
      attDoc.onsiteAllocated = true;
      attDoc.accessType = 'on-site';
    } else if (attDoc.isOnHold) {
      attDoc.isOnHold = false;
      attDoc.holdReason = '';
      attDoc.holdStartedAt = null;
      if (autoStartTimer && !attDoc.isActive) {
        attDoc.isActive = true;
        attDoc.status = 'In Progress';
        attDoc.lastCheckInTime = now;
        attDoc.checkOutTime = undefined;
        timerResumed = true;
      }
    }
    await attDoc.save();
    invalidateAnalyticsSafe(studentId);
  } else if (autoStartTimer && resolvedBatchId) {
    if (!attDoc) {
      // Atomic upsert prevents duplicate (studentId, dateStr) Attendance rows across concurrent Render nodes
      try {
        attDoc = await Attendance.findOneAndUpdate(
          { studentId, dateStr },
          {
            $setOnInsert: {
              studentId,
              dateStr,
              checkInTime: now,
              onsiteDurationSeconds: 0,
              wfhDurationSeconds: 0
            },
            $set: {
              lastCheckInTime: now,
              accessType: 'on-site',
              onsiteAllocated: true,
              isActive: true,
              isOnHold: false,
              holdReason: '',
              holdStartedAt: null,
              status: 'In Progress'
            },
            $unset: { checkOutTime: '' }
          },
          { upsert: true, returnDocument: 'after' }
        );
      } catch (dupErr) {
        if (dupErr?.code === 11000) {
          attDoc = await Attendance.findOne({ studentId, dateStr });
          if (attDoc && attDoc.accessType !== 'wfh' && !attDoc.isActive) {
            attDoc.isActive = true;
            attDoc.isOnHold = false;
            attDoc.holdReason = '';
            attDoc.holdStartedAt = null;
            attDoc.status = 'In Progress';
            attDoc.accessType = 'on-site';
            attDoc.onsiteAllocated = true;
            attDoc.lastCheckInTime = now;
            attDoc.checkOutTime = undefined;
            await attDoc.save();
          }
        } else {
          throw dupErr;
        }
      }
      autoStarted = true;
      timerResumed = true;
      invalidateAnalyticsSafe(studentId);
    } else if (attDoc.accessType !== 'wfh' && (!attDoc.isActive || attDoc.isOnHold || attDoc.status !== 'In Progress')) {
      const wasActive = Boolean(attDoc.isActive);
      if (!attDoc.checkInTime) attDoc.checkInTime = now;
      if (!wasActive || !attDoc.lastCheckInTime) {
        attDoc.lastCheckInTime = now;
      }
      attDoc.isActive = true;
      attDoc.isOnHold = false;
      attDoc.holdReason = '';
      attDoc.holdStartedAt = null;
      attDoc.accessType = 'on-site';
      attDoc.onsiteAllocated = true;
      attDoc.status = 'In Progress';
      attDoc.checkOutTime = undefined;
      await attDoc.save();
      timerResumed = !wasActive;
      invalidateAnalyticsSafe(studentId);
    }
  }

  if (!rec && resolvedBatchId) {
    rec = await MobileCollectionRecord.create({
      studentId,
      batchId: resolvedBatchId,
      dateStr,
      status: MOBILE_STATUS.DEPOSITED,
      confirmedAt: now,
      confirmedBy: actorUser?._id || null,
      initialConfirmedAt: now,
      initialCheckInGranted: initialGranted,
      depositCount: 1,
      checkInOnHold: false,
      depositCycles: [{
        cycleNumber: 1,
        scannedAt: null,
        confirmedAt: now,
        confirmedBy: actorUser?._id || null,
        checkInGranted: initialGranted
      }],
      auditLogs: [{
        action: initialGranted ? 'PHYSICAL_DEPOSIT_CONFIRMED' : 'PHYSICAL_DEPOSIT_LOCKED',
        fromStatus: 'not_scanned',
        toStatus: MOBILE_STATUS.DEPOSITED,
        actorId: actorUser?._id || studentId,
        actorName: actorUser?.name || actorUser?.role || 'Staff',
        actorRole: actorUser?.role || 'mentor',
        note: reason,
        timestamp: now
      }]
    });
  } else if (rec) {
    const prevStatus = rec.status;
    const nextCycle = prevStatus === MOBILE_STATUS.DEPOSITED
      ? Math.max(1, Number(rec.depositCount || 1))
      : Math.max(1, Number(rec.depositCount || 0) + 1);
    rec.status = MOBILE_STATUS.DEPOSITED;
    rec.confirmedAt = now;
    rec.confirmedBy = actorUser?._id || rec.confirmedBy || null;
    rec.returnedAt = null;
    rec.returnedBy = null;
    rec.depositCount = nextCycle;
    rec.checkInOnHold = false;
    rec.checkInHoldAt = null;
    rec.checkInHoldBy = null;
    rec.checkInHoldReason = '';
    rec.checkInHoldWasActive = false;
    if (initialGranted) rec.initialCheckInGranted = true;
    if (!rec.initialConfirmedAt) rec.initialConfirmedAt = now;
    if (prevStatus !== MOBILE_STATUS.DEPOSITED) {
      rec.depositCycles.push({
        cycleNumber: nextCycle,
        scannedAt: null,
        confirmedAt: now,
        confirmedBy: actorUser?._id || null,
        deviceTag: rec.deviceTag || '',
        checkInGranted: Boolean(initialGranted || rec.initialCheckInGranted)
      });
    }
    rec.auditLogs.push({
      action: timerResumed ? 'REDEPOSIT_CONFIRMED_TIMER_RESUMED' : 'PHYSICAL_DEPOSIT_CONFIRMED',
      fromStatus: prevStatus,
      toStatus: MOBILE_STATUS.DEPOSITED,
      actorId: actorUser?._id || studentId,
      actorName: actorUser?.name || actorUser?.role || 'Staff',
      actorRole: actorUser?.role || 'mentor',
      note: reason,
      timestamp: now
    });
    await rec.save();
  }

  emitMobileCheckInSyncEvents({
    studentId,
    batchId: resolvedBatchId,
    dateStr,
    action: 'confirmed',
    checkInOnHold: false
  });

  return { resumed: timerResumed, autoStarted, initialGranted };
};

module.exports = {
  isWfhOnlyStudentToday,
  holdStudentCheckInForUnlock,
  resumeStudentCheckInForLock
};
