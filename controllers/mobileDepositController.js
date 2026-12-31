const mongoose = require('mongoose');
const MobileDeposit = require('../models/MobileDeposit');
const MobileDepositCommand = require('../models/MobileDepositCommand');
const MobileDepositLogs = require('../models/MobileDepositLogs');
const Enrollment = require('../models/Enrollment');
const Batch = require('../models/Batch');
const User = require('../models/User');
const Attendance = require('../models/Attendance');
const MobileCollectionRecord = require('../models/MobileCollectionRecord');
const socketHandlers = require('../sockets/socketHandlers');
const { isBatchMentorOrAdmin, normalizeIdStr } = require('../utils/clusterHelper');
const {
  ENROLLMENT_STATUS,
  LOCK_MODE,
  DEPOSIT_STATUS,
  EMERGENCY_UNLOCK_DURATION_MS,
  DEFAULT_OFFLINE_EMERGENCY_PIN,
  COMMAND_TYPE,
  COMMAND_STATUS,
  ACTIVE_COMMAND_STATUSES,
  isSupportedKioskEnrollment,
  resolveLockModeFromEnrollment,
  generateDailyOfflineUnlockPin,
  computeOfflineUnlockDigest,
  generateOfflinePinDigestWindow,
  verifyOfflineUnlockPin,
  createSignedMobileCommandSpec,
  validateStudentDepositRequest,
  validateCommandAcknowledgement,
  dispatchFcmRemoteCommand,
  isDeviceOnline,
  computeMobileDepositSummary
} = require('../utils/mobileDepositHelper');
const { getISTDateStr } = require('../utils/checkinEligibility');
const {
  isWfhOnlyStudentToday,
  holdStudentCheckInForUnlock,
  resumeStudentCheckInForLock
} = require('../utils/mobileCheckInSync');

const STAFF_ACTION_PIN = '0610';

// Events emitted when the kiosk guard *successfully blocked* an attempt while the phone stayed LOCKED.
// These must NOT mark isKioskLocked = false or pause On-Site Check-In!
const NON_UNLOCK_GUARD_REASONS = new Set([
  'ACCESSIBILITY_BLOCKED_UI',
  'INCOMING_CALL_BLOCKED',
  'MULTI_WINDOW_BLOCKED',
  'APP_EXIT_ATTEMPT',
  'AUTO_RELOCKED_AFTER_1H',
  'DEVICE_REBOOTED_WHILE_LOCKED'
]);

const isInvalidProvidedStaffPin = (body = {}) => {
  if (!body || body.pin === undefined || body.pin === null || body.pin === '') return false;
  return String(body.pin).trim() !== STAFF_ACTION_PIN;
};

const buildOfflinePinMetadata = ({ studentId, deviceId, pinEpoch = 0, now = new Date() }) => {
  const dateStr = getISTDateStr(now);
  const activeEpoch = Math.max(0, Number(pinEpoch) || 0);
  if (!studentId || !deviceId) {
    return { dateStr, pinEpoch: activeEpoch, offlinePinDigest: '', offlinePinDigests: [], autoUnlockAt: null };
  }
  const pin = generateDailyOfflineUnlockPin({ studentId, deviceId, dateStr, pinEpoch: activeEpoch });
  const offlinePinDigest = computeOfflineUnlockDigest({ pin, deviceId, dateStr, pinEpoch: activeEpoch });
  const offlinePinDigests = generateOfflinePinDigestWindow({
    studentId,
    deviceId,
    dateStr,
    startEpoch: activeEpoch
  });
  return { dateStr, pinEpoch: activeEpoch, offlinePinDigest, offlinePinDigests, autoUnlockAt: null };
};

const writeDepositLog = async ({
  studentId,
  mentorId = null,
  actorId = null,
  actorRole = '',
  deviceId = '',
  commandId = '',
  action,
  result,
  details = ''
}) => {
  try {
    return await MobileDepositLogs.create({
      studentId,
      mentorId,
      actorId,
      actorRole,
      deviceId,
      commandId,
      action,
      timestamp: new Date(),
      result,
      details
    });
  } catch (err) {
    console.warn('[MobileDepositLogs] Log write warning:', err.message);
    return null;
  }
};

const STUDENT_CTX_CACHE_TTL_MS = 60 * 1000;
const studentCtxCache = new Map();

const resolveStudentBatchAndMentor = async (studentId) => {
  const key = String(studentId || '');
  const nowMs = Date.now();
  const cached = studentCtxCache.get(key);
  if (cached && nowMs - cached.ts < STUDENT_CTX_CACHE_TTL_MS) {
    return cached.data;
  }

  const enrollments = await Enrollment.find({ studentId, status: 'approved' })
    .populate({
      path: 'batchId',
      select: 'batchName status mentorId mentors description',
      populate: { path: 'mentorId', select: 'name email phone' }
    })
    .lean();

  const active = enrollments.find(e => e.batchId && e.batchId.status === 'Active') || enrollments[0] || null;
  const batch = active?.batchId || null;
  let mentorDoc = batch?.mentorId && typeof batch.mentorId === 'object' ? batch.mentorId : null;
  if (!mentorDoc && Array.isArray(batch?.mentors) && batch.mentors.length > 0) {
    mentorDoc = await User.findById(batch.mentors[0]).select('name email phone').lean();
  }

  const data = {
    enrollment: active,
    batch,
    batchId: batch?._id || null,
    batchName: batch?.batchName || '',
    mentorId: mentorDoc?._id || null,
    mentor: mentorDoc
      ? {
          _id: mentorDoc._id,
          name: mentorDoc.name || 'Assigned Mentor',
          email: mentorDoc.email || '',
          phone: mentorDoc.phone || ''
        }
      : null
  };

  if (studentCtxCache.size >= 1500) {
    const firstKey = studentCtxCache.keys().next().value;
    if (firstKey) studentCtxCache.delete(firstKey);
  }
  studentCtxCache.set(key, { ts: nowMs, data });
  return data;
};

const authorizeStaffForStudentDeposit = async (staffUser, studentId, existingDeposit = null) => {
  if (!staffUser) return { allowed: false, statusCode: 401, message: 'Not authorized' };
  if (staffUser.role === 'admin') return { allowed: true };
  if (staffUser.role !== 'mentor') {
    return { allowed: false, statusCode: 403, message: 'Mentor or Admin role required.' };
  }

  const mentorIdStr = normalizeIdStr(staffUser._id);
  if (existingDeposit?.mentorId && normalizeIdStr(existingDeposit.mentorId) === mentorIdStr) {
    return { allowed: true };
  }

  const [mentorBatches, studentEnrollments] = await Promise.all([
    Batch.find({ $or: [{ mentorId: staffUser._id }, { mentors: staffUser._id }] }).select('_id').lean(),
    Enrollment.find({ studentId, status: 'approved' }).select('batchId').lean()
  ]);

  const mentorBatchSet = new Set(mentorBatches.map(b => normalizeIdStr(b._id)));
  const sharesBatch = studentEnrollments.some(e => mentorBatchSet.has(normalizeIdStr(e.batchId)));
  if (sharesBatch) return { allowed: true };

  return {
    allowed: false,
    statusCode: 403,
    message: 'Mentors can only manage mobile deposit/release commands for students assigned to their batches.'
  };
};

const dispatchCommandToDevice = async ({ command, deposit }) => {
  const commandPayload = {
    commandId: command.commandId,
    studentId: String(command.studentId),
    deviceId: command.deviceId,
    commandType: command.commandType,
    nonce: command.nonce,
    expiresAt: new Date(command.expiresAt).toISOString(),
    signature: command.signature
  };

  // Emit over authenticated Socket.IO channel immediately as low-latency companion
  try {
    socketHandlers.emitToUser(String(command.studentId), 'mobile-deposit-command', commandPayload);
  } catch {}

  const fcmRes = await dispatchFcmRemoteCommand({
    fcmToken: deposit?.fcmToken || '',
    commandPayload
  });

  command.lastDispatchAttemptAt = new Date();
  command.retryCount = Number(command.retryCount || 0) + 1;
  if (fcmRes.delivered) {
    command.commandStatus = COMMAND_STATUS.DISPATCHED;
    command.fcmMessageId = fcmRes.messageId || '';
    command.dispatchError = '';
  } else {
    command.commandStatus = COMMAND_STATUS.OFFLINE_PENDING;
    command.dispatchError = fcmRes.reason || 'DEFERRED';
  }
  await command.save();

  return fcmRes;
};

const emitThrottleCache = new Map();
const EMIT_THROTTLE_MS = 15 * 1000;

const emitDashboardUpdate = ({ studentId, mentorId = null, action, depositStatus }) => {
  try {
    const sid = String(studentId);
    const key = `${sid}:${action || ''}:${depositStatus || ''}`;
    const nowMs = Date.now();
    const lastMs = emitThrottleCache.get(key) || 0;
    if (nowMs - lastMs < EMIT_THROTTLE_MS) {
      return;
    }
    if (emitThrottleCache.size >= 2000) {
      const firstKey = emitThrottleCache.keys().next().value;
      if (firstKey) emitThrottleCache.delete(firstKey);
    }
    emitThrottleCache.set(key, nowMs);

    const payload = {
      studentId: sid,
      mentorId: mentorId ? String(mentorId) : null,
      action,
      depositStatus,
      timestamp: new Date(nowMs).toISOString()
    };
    // Single broadcast avoids 3x duplicate socket deliveries (student + mentor + broadcast)
    socketHandlers.broadcast('mobile-deposit-updated', payload);
  } catch {}
};

// @desc    Student fetches profile + batch + assigned mentor + deposit state after SSMS login
// @route   GET /api/mobile-deposit/student-context
// @access  Private (Student)
const getStudentMobileContext = async (req, res) => {
  try {
    if (req.user.role !== 'student') {
      return res.status(403).json({ message: 'Student account required.' });
    }

    const [ctx, deposit, pendingCommands] = await Promise.all([
      resolveStudentBatchAndMentor(req.user._id),
      MobileDeposit.findOne({ studentId: req.user._id }).lean(),
      MobileDepositCommand.find({
        studentId: req.user._id,
        commandStatus: { $in: ACTIVE_COMMAND_STATUSES },
        expiresAt: { $gt: new Date() }
      })
        .sort({ createdAt: 1 })
        .lean()
    ]);

    res.json({
      student: {
        _id: req.user._id,
        rollNumber: req.user.rollNumber || '',
        name: req.user.name || '',
        email: req.user.email || '',
        department: deposit?.department || req.user.department || '',
        batchId: ctx.batchId,
        batchName: ctx.batchName,
        mentor: ctx.mentor
      },
      deposit: deposit || null,
      pendingCommands,
      ...(deposit?.deviceId
        ? buildOfflinePinMetadata({
            studentId: req.user._id,
            deviceId: deposit.deviceId,
            pinEpoch: deposit.emergencyPinEpoch || 0
          })
        : { dateStr: getISTDateStr(), pinEpoch: 0, offlinePinDigest: '', offlinePinDigests: [], autoUnlockAt: null })
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Device heartbeat / enrollment sync / FCM token registration & missed command pull
// @route   POST /api/mobile-deposit/sync
// @access  Private (Student)
const syncStudentDevice = async (req, res) => {
  try {
    if (req.user.role !== 'student') {
      return res.status(403).json({ message: 'Student account required.' });
    }

    const {
      deviceId,
      fcmToken,
      deviceEnrollmentStatus,
      lockTaskActive,
      deviceModel,
      androidVersion,
      appVersion,
      department,
      relockedFromEmergency,
      consumedPinEpoch
    } = req.body || {};

    const cleanDeviceId = String(deviceId || '').trim();
    if (!cleanDeviceId) {
      return res.status(400).json({ message: 'deviceId is required for sync.' });
    }

    const ctx = await resolveStudentBatchAndMentor(req.user._id);
    const existing = await MobileDeposit.findOne({ studentId: req.user._id });
    if (existing?.deviceId && existing.deviceId !== cleanDeviceId) {
      const sameModel = Boolean(
        existing.deviceModel &&
        deviceModel &&
        String(existing.deviceModel).trim().toLowerCase() === String(deviceModel).trim().toLowerCase()
      );
      if (sameModel || !existing.isKioskLocked) {
        // Safe auto-rebind after app reinstall (Android reassigns ANDROID_ID on fresh installs/signing keys)
        const oldId = existing.deviceId;
        existing.deviceId = cleanDeviceId;
        await MobileDepositCommand.updateMany(
          {
            studentId: req.user._id,
            deviceId: oldId,
            commandStatus: { $in: ACTIVE_COMMAND_STATUSES }
          },
          { $set: { deviceId: cleanDeviceId } }
        ).catch(() => {});
        await writeDepositLog({
          studentId: req.user._id,
          mentorId: existing.mentorId || ctx.mentorId,
          actorId: req.user._id,
          actorRole: 'student',
          deviceId: cleanDeviceId,
          action: 'DEVICE_REBOUND_AFTER_REINSTALL',
          result: 'REBOUND',
          details: `Auto-rebound from ${oldId} to ${cleanDeviceId} (${deviceModel || existing.deviceModel || 'same student account'})`
        });
      } else {
        await writeDepositLog({
          studentId: req.user._id,
          mentorId: existing.mentorId || ctx.mentorId,
          actorId: req.user._id,
          actorRole: 'student',
          deviceId: cleanDeviceId,
          action: 'UNREGISTERED_DEVICE_SYNC_BLOCKED',
          result: 'REJECTED',
          details: `Mismatched deviceId ${cleanDeviceId}; registered device is ${existing.deviceId}`
        });
        return res.status(403).json({
          message: `This student account is bound to registered device ${existing.deviceId}.`
        });
      }
    }

    const now = new Date();
    let deposit = existing;
    if (!deposit) {
      deposit = await MobileDeposit.create({
        studentId: req.user._id,
        deviceId: cleanDeviceId,
        fcmToken: fcmToken ? String(fcmToken).trim() : '',
        deviceModel: deviceModel ? String(deviceModel).trim() : '',
        androidVersion: androidVersion ? String(androidVersion).trim() : '',
        appVersion: appVersion ? String(appVersion).trim() : '',
        deviceEnrollmentStatus: Object.values(ENROLLMENT_STATUS).includes(deviceEnrollmentStatus)
          ? deviceEnrollmentStatus
          : ENROLLMENT_STATUS.NOT_ENROLLED,
        lockMode: resolveLockModeFromEnrollment(deviceEnrollmentStatus),
        depositStatus: DEPOSIT_STATUS.NOT_DEPOSITED,
        isKioskLocked: false,
        lastSync: now,
        mentorId: ctx.mentorId,
        batchId: ctx.batchId,
        batchNameSnapshot: ctx.batchName,
        department: department ? String(department).trim() : ''
      });
      await writeDepositLog({
        studentId: req.user._id,
        mentorId: ctx.mentorId,
        actorId: req.user._id,
        actorRole: 'student',
        deviceId: cleanDeviceId,
        action: 'DEVICE_REGISTERED',
        result: deposit.deviceEnrollmentStatus,
        details: `Registered ${deposit.deviceModel || 'Android device'}`
      });
    } else {
      if (fcmToken !== undefined) deposit.fcmToken = String(fcmToken || '').trim();
      if (deviceModel) deposit.deviceModel = String(deviceModel).trim();
      if (androidVersion) deposit.androidVersion = String(androidVersion).trim();
      if (appVersion) deposit.appVersion = String(appVersion).trim();
      if (department) deposit.department = String(department).trim();
      if (Object.values(ENROLLMENT_STATUS).includes(deviceEnrollmentStatus)) {
        deposit.deviceEnrollmentStatus = deviceEnrollmentStatus;
        // Preserve active MENTOR_EXCEPTION lock mode so phone heartbeats don't silently undo a mentor approval
        if (deposit.lockMode !== 'MENTOR_EXCEPTION' || deposit.depositStatus !== DEPOSIT_STATUS.DEPOSITED) {
          deposit.lockMode = resolveLockModeFromEnrollment(deviceEnrollmentStatus);
        }
      }
      if (typeof lockTaskActive === 'boolean' && !(deposit.lockMode === 'MENTOR_EXCEPTION' && deposit.depositStatus === DEPOSIT_STATUS.DEPOSITED)) {
        const wasLocked = Boolean(deposit.isKioskLocked);
        const nowLocked = lockTaskActive && isSupportedKioskEnrollment(deposit.deviceEnrollmentStatus);
        deposit.isKioskLocked = nowLocked;

        // If the phone confirms lockTaskActive === true via heartbeat:
        // 1) If PENDING_LOCK -> finalize DEPOSITED & auto-start/resume Check-In immediately (self-heals dropped ACK calls!)
        // 2) If already DEPOSITED -> self-heal any falsely paused Attendance / MobileCollectionRecord!
        if (nowLocked && deposit.depositStatus === DEPOSIT_STATUS.PENDING_LOCK) {
          deposit.depositStatus = DEPOSIT_STATUS.DEPOSITED;
          deposit.emergencyUnlockUntil = null;
          deposit.depositTime = now;
          deposit.releaseTime = null;
          await MobileDepositCommand.updateMany(
            {
              studentId: deposit.studentId,
              deviceId: cleanDeviceId,
              commandType: COMMAND_TYPE.LOCK,
              commandStatus: { $in: ACTIVE_COMMAND_STATUSES }
            },
            {
              $set: {
                commandStatus: COMMAND_STATUS.ACKNOWLEDGED,
                acknowledgedAt: now,
                acknowledgementResult: 'LOCKED_CONFIRMED'
              }
            }
          ).catch(() => {});
          await resumeStudentCheckInForLock({
            studentId: deposit.studentId,
            batchId: deposit.batchId || ctx.batchId,
            actorUser: req.user,
            reason: 'Phone lock confirmed via sync — On-Site Check-In started/resumed',
            autoStartTimer: true,
            now
          }).catch(() => {});
          emitDashboardUpdate({
            studentId: deposit.studentId,
            mentorId: deposit.mentorId || ctx.mentorId,
            action: 'LOCKED_CONFIRMED',
            depositStatus: deposit.depositStatus
          });
        } else if (nowLocked && deposit.depositStatus === DEPOSIT_STATUS.DEPOSITED) {
          const todayStr = getISTDateStr(now);
          const [attRow, colRow] = await Promise.all([
            Attendance.findOne({ studentId: deposit.studentId, dateStr: todayStr })
              .select('accessType isActive isOnHold')
              .lean()
              .catch(() => null),
            MobileCollectionRecord.findOne({ studentId: deposit.studentId, dateStr: todayStr })
              .select('status checkInOnHold')
              .lean()
              .catch(() => null)
          ]);
          const isWfhAtt = attRow?.accessType === 'wfh';
          const needsResume =
            !isWfhAtt &&
            (
              !wasLocked ||
              !attRow ||
              Boolean(attRow.isOnHold) ||
              !attRow.isActive ||
              Boolean(colRow?.checkInOnHold) ||
              colRow?.status === 'released_for_break'
            );
          if (needsResume) {
            await resumeStudentCheckInForLock({
              studentId: deposit.studentId,
              batchId: deposit.batchId || ctx.batchId,
              actorUser: req.user,
              reason: 'Phone confirmed locked via sync — On-Site Check-In resumed automatically',
              autoStartTimer: true,
              now
            }).catch(() => {});
            emitDashboardUpdate({
              studentId: deposit.studentId,
              mentorId: deposit.mentorId || ctx.mentorId,
              action: 'LOCKED_CONFIRMED',
              depositStatus: deposit.depositStatus
            });
          }
        }

        // Grace window: ignore transient lockTaskActive:false during the first 45s after a fresh lock
        // while the Android overlay/accessibility guard finishes spinning up!
        const depositAgeMs = deposit.depositTime ? (now.getTime() - new Date(deposit.depositTime).getTime()) : Infinity;
        const inLockGraceWindow = depositAgeMs >= 0 && depositAgeMs < 45000;

        // If a DEPOSITED phone reports unlocked without an Admin release (outside grace window), move to RELEASED & auto-pause Check-In!
        if (
          !nowLocked &&
          !inLockGraceWindow &&
          deposit.depositStatus === DEPOSIT_STATUS.DEPOSITED &&
          (wasLocked || lockTaskActive === false)
        ) {
          deposit.depositStatus = DEPOSIT_STATUS.RELEASED;
          deposit.releaseTime = now;
          deposit.tamperCount = Number(deposit.tamperCount || 0) + 1;
          deposit.lastTamperAt = now;
          deposit.lastTamperReason = 'PHONE_UNLOCKED_DURING_CLASS';
          await holdStudentCheckInForUnlock({
            studentId: deposit.studentId,
            batchId: deposit.batchId || ctx.batchId,
            actorUser: req.user,
            reason: 'Mobile unlocked — Check-In paused automatically until re-locked',
            now
          }).catch(() => {});
          emitDashboardUpdate({
            studentId: deposit.studentId,
            mentorId: deposit.mentorId || ctx.mentorId,
            action: 'PHONE_UNLOCKED_PAUSED',
            depositStatus: deposit.depositStatus
          });
        }
      }
      if (Number.isFinite(Number(consumedPinEpoch)) && Number(consumedPinEpoch) >= (deposit.emergencyPinEpoch || 0)) {
        deposit.emergencyPinEpoch = Number(consumedPinEpoch) + 1;
      }
      if (relockedFromEmergency === true && deposit.depositStatus === DEPOSIT_STATUS.EMERGENCY_UNLOCKED) {
        deposit.depositStatus = DEPOSIT_STATUS.DEPOSITED;
        deposit.isKioskLocked = true;
        deposit.emergencyUnlockUntil = null;
        await resumeStudentCheckInForLock({
          studentId: deposit.studentId,
          batchId: deposit.batchId,
          actorUser: req.user,
          reason: 'Device automatically re-locked after 1-hour Emergency PIN — On-Site Check-In resumed',
          now
        }).catch(() => {});
        await writeDepositLog({
          studentId: deposit.studentId,
          mentorId: deposit.mentorId || ctx.mentorId,
          actorId: req.user._id,
          actorRole: 'student',
          deviceId: cleanDeviceId,
          action: 'AUTO_RELOCKED_AFTER_1H',
          result: 'DEPOSITED',
          details: 'Android device automatically re-locked after 1-hour Emergency PIN expiry'
        });
      } else if (
        deposit.depositStatus === DEPOSIT_STATUS.EMERGENCY_UNLOCKED &&
        deposit.emergencyUnlockUntil &&
        deposit.emergencyUnlockUntil.getTime() <= now.getTime()
      ) {
        deposit.depositStatus = DEPOSIT_STATUS.DEPOSITED;
        deposit.emergencyUnlockUntil = null;
        await resumeStudentCheckInForLock({
          studentId: deposit.studentId,
          batchId: deposit.batchId,
          actorUser: req.user,
          reason: '1-hour Emergency PIN expired — On-Site Check-In resumed',
          now
        }).catch(() => {});
        if (lockTaskActive === false && isSupportedKioskEnrollment(deposit.deviceEnrollmentStatus)) {
          await issueCommandForStudent({
            targetStudentId: deposit.studentId,
            commandType: COMMAND_TYPE.LOCK,
            actorUser: { _id: deposit.mentorId || req.user._id, role: 'admin', name: 'System 1H Re-Lock' }
          }).catch(() => {});
        }
      }
      deposit.lastSync = now;
      deposit.mentorId = ctx.mentorId || deposit.mentorId;
      deposit.batchId = ctx.batchId || deposit.batchId;
      deposit.batchNameSnapshot = ctx.batchName || deposit.batchNameSnapshot;
      await deposit.save();
    }

      let pendingCommands = await MobileDepositCommand.find({
        studentId: req.user._id,
        deviceId: cleanDeviceId,
        commandStatus: { $in: ACTIVE_COMMAND_STATUSES },
        expiresAt: { $gt: now }
      })
        .sort({ createdAt: 1 })
        .lean();

      // Recover stale PENDING_RELEASE if its 15-min command expired while the phone was offline
      if (
        deposit &&
        deposit.depositStatus === DEPOSIT_STATUS.PENDING_RELEASE &&
        !pendingCommands.some(c => c.commandType === COMMAND_TYPE.RELEASE)
      ) {
        const refreshedSpec = createSignedMobileCommandSpec({
          studentId: deposit.studentId,
          deviceId: deposit.deviceId,
          commandType: COMMAND_TYPE.RELEASE,
          requestedBy: deposit.mentorId || req.user._id,
          now
        });
        const refreshedCmd = await MobileDepositCommand.create(refreshedSpec);
        pendingCommands = [...pendingCommands, refreshedCmd.toObject()];
      }

    res.json({
      deposit,
      pendingCommands,
      emergencyUnlockUntil: deposit?.emergencyUnlockUntil || null,
      ...buildOfflinePinMetadata({
        studentId: req.user._id,
        deviceId: cleanDeviceId,
        pinEpoch: deposit?.emergencyPinEpoch || 0,
        now
      })
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Student deposits their enrolled Android device (ONLY records DEPOSITED if Device Owner kiosk lock is active)
// @route   POST /api/mobile-deposit/deposit
// @access  Private (Student)
const depositMobile = async (req, res) => {
  try {
    if (req.user.role !== 'student') {
      return res.status(403).json({ message: 'Only student accounts can initiate mobile deposit.' });
    }

    const {
      deviceId,
      deviceEnrollmentStatus,
      lockTaskActive,
      fcmToken,
      deviceModel,
      androidVersion,
      appVersion,
      department
    } = req.body || {};

    const ctx = await resolveStudentBatchAndMentor(req.user._id);
    const existing = await MobileDeposit.findOne({ studentId: req.user._id });

    const validation = validateStudentDepositRequest({
      existingDeposit: existing,
      requestedDeviceId: deviceId,
      deviceEnrollmentStatus,
      lockTaskActive
    });

    if (!validation.allowed) {
      await writeDepositLog({
        studentId: req.user._id,
        mentorId: existing?.mentorId || ctx.mentorId,
        actorId: req.user._id,
        actorRole: 'student',
        deviceId: String(deviceId || ''),
        action: 'DEPOSIT_REJECTED',
        result: validation.code,
        details: validation.message
      });
      return res.status(validation.statusCode).json({
        message: validation.message,
        code: validation.code
      });
    }

    const now = new Date();
    let deposit = existing;
    if (!deposit) {
      deposit = new MobileDeposit({
        studentId: req.user._id,
        deviceId: validation.deviceId
      });
    }

    const pinMeta = buildOfflinePinMetadata({
      studentId: req.user._id,
      deviceId: validation.deviceId,
      pinEpoch: deposit.emergencyPinEpoch || 0,
      now
    });

    deposit.deviceEnrollmentStatus = Object.values(ENROLLMENT_STATUS).includes(deviceEnrollmentStatus)
      ? deviceEnrollmentStatus
      : ENROLLMENT_STATUS.HYBRID_OVERLAY_ENROLLED;
    deposit.lockMode = validation.lockMode || resolveLockModeFromEnrollment(deposit.deviceEnrollmentStatus);
    deposit.depositStatus = DEPOSIT_STATUS.DEPOSITED;
    deposit.isKioskLocked = true;
    deposit.depositTime = now;
    deposit.releaseTime = null;
    deposit.emergencyUnlockUntil = null;
    deposit.autoUnlockAt = null;
    deposit.lastSync = now;
    deposit.mentorId = ctx.mentorId || deposit.mentorId;
    deposit.batchId = ctx.batchId || deposit.batchId;
    deposit.batchNameSnapshot = ctx.batchName || deposit.batchNameSnapshot;
    if (fcmToken !== undefined) deposit.fcmToken = String(fcmToken || '').trim();
    if (deviceModel) deposit.deviceModel = String(deviceModel).trim();
    if (androidVersion) deposit.androidVersion = String(androidVersion).trim();
    if (appVersion) deposit.appVersion = String(appVersion).trim();
    if (department) deposit.department = String(department).trim();

    await deposit.save();

    // Mark any prior pending LOCK commands as acknowledged cleanly
    await MobileDepositCommand.updateMany(
      {
        studentId: req.user._id,
        deviceId: validation.deviceId,
        commandType: COMMAND_TYPE.LOCK,
        commandStatus: { $in: ACTIVE_COMMAND_STATUSES }
      },
      {
        $set: {
          commandStatus: COMMAND_STATUS.ACKNOWLEDGED,
          acknowledgedAt: now,
          acknowledgementResult: 'CONFIRMED_BY_DEPOSIT'
        }
      }
    );

    await writeDepositLog({
      studentId: req.user._id,
      mentorId: deposit.mentorId,
      actorId: req.user._id,
      actorRole: 'student',
      deviceId: deposit.deviceId,
      action: 'MOBILE_DEPOSITED_LOCKED',
      result: 'DEPOSITED',
      details: `${deposit.lockMode} kiosk lock active and deposit recorded`
    });

    emitDashboardUpdate({
      studentId: req.user._id,
      mentorId: deposit.mentorId,
      action: 'DEPOSITED',
      depositStatus: DEPOSIT_STATUS.DEPOSITED
    });

    res.status(200).json({
      message: 'MOBILE SUCCESSFULLY DEPOSITED & LOCKED',
      deposit,
      ...pinMeta
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get single student's deposit status + pending commands + recent audit logs
// @route   GET /api/mobile-deposit/status/:studentId
// @access  Private (Student self OR authorized Mentor OR Admin)
const getStudentDepositStatus = async (req, res) => {
  try {
    const targetStudentId = req.params.studentId === 'me' ? String(req.user._id) : req.params.studentId;
    if (!mongoose.Types.ObjectId.isValid(targetStudentId)) {
      return res.status(400).json({ message: 'Invalid studentId.' });
    }

    if (req.user.role === 'student' && normalizeIdStr(req.user._id) !== normalizeIdStr(targetStudentId)) {
      return res.status(403).json({ message: 'Not authorized to inspect another student\'s deposit status.' });
    }

    const deposit = await MobileDeposit.findOne({ studentId: targetStudentId })
      .populate('studentId', 'name rollNumber email')
      .populate('mentorId', 'name email')
      .populate('batchId', 'batchName')
      .lean();

    if (req.user.role !== 'student') {
      const authCheck = await authorizeStaffForStudentDeposit(req.user, targetStudentId, deposit);
      if (!authCheck.allowed) {
        return res.status(authCheck.statusCode).json({ message: authCheck.message });
      }
    }

    const now = new Date();
    const [pendingCommands, logs] = await Promise.all([
      MobileDepositCommand.find({
        studentId: targetStudentId,
        commandStatus: { $in: ACTIVE_COMMAND_STATUSES },
        expiresAt: { $gt: now }
      })
        .sort({ createdAt: 1 })
        .lean(),
      MobileDepositLogs.find({ studentId: targetStudentId })
        .sort({ timestamp: -1 })
        .limit(25)
        .lean()
    ]);

    res.json({
      studentId: targetStudentId,
      deposit: deposit || null,
      depositStatus: deposit?.depositStatus || DEPOSIT_STATUS.NOT_DEPOSITED,
      isOnline: isDeviceOnline(deposit?.lastSync),
      pendingCommands,
      logs
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Mentor/Admin dashboard data: summary cards, scoped student table, audit logs
// @route   GET /api/mobile-deposit/all
// @access  Private (Mentor/Admin)
const getAllDeposits = async (req, res) => {
  try {
    const { batchId, retryOffline, light } = req.query || {};
    const isLight = String(light) === '1' || String(light) === 'true';
    const isAdmin = req.user.role === 'admin';

    let batchFilter = { status: { $in: ['Active', 'Upcoming'] } };
    if (!isAdmin) {
      batchFilter = { $or: [{ mentorId: req.user._id }, { mentors: req.user._id }] };
    }
    if (batchId && batchId !== 'all') {
      if (!mongoose.Types.ObjectId.isValid(batchId)) {
        return res.status(400).json({ message: 'Invalid batchId filter.' });
      }
      if (!isAdmin) {
        const chosenBatch = await Batch.findById(batchId).select('_id mentorId mentors').lean();
        if (!chosenBatch || !isBatchMentorOrAdmin(req.user, chosenBatch)) {
          return res.status(403).json({ message: 'Not authorized to view this batch.' });
        }
      }
      batchFilter = { _id: batchId };
    }

    const batches = await Batch.find(batchFilter)
      .select('_id batchName mentorId status')
      .populate('mentorId', 'name email')
      .lean();
    const scopedBatchIds = batches.map(b => b._id);

    const enrollments = scopedBatchIds.length > 0
      ? await Enrollment.find({ batchId: { $in: scopedBatchIds }, status: 'approved' })
          .populate('studentId', isLight ? 'name rollNumber barcodeId email' : 'name rollNumber barcodeId email profileImage')
          .populate('batchId', 'batchName mentorId')
          .lean()
      : [];

    // Deduplicate students across enrollments, preferring active batch enrollment
    const studentEnrollmentMap = new Map();
    for (const enr of enrollments) {
      if (!enr?.studentId?._id) continue;
      const key = normalizeIdStr(enr.studentId._id);
      if (!studentEnrollmentMap.has(key)) {
        studentEnrollmentMap.set(key, enr);
      }
    }

    const studentIds = Array.from(studentEnrollmentMap.values()).map(e => e.studentId._id);
    const nowDate = new Date();
    const [deposits, activeCommands, recentLogs] = await Promise.all([
      studentIds.length > 0
        ? (isLight
            ? MobileDeposit.find({ studentId: { $in: studentIds } }).lean()
            : MobileDeposit.find({ studentId: { $in: studentIds } }).populate('mentorId', 'name email').lean())
        : Promise.resolve([]),
      studentIds.length > 0
        ? MobileDepositCommand.find({
            studentId: { $in: studentIds },
            commandStatus: { $in: ACTIVE_COMMAND_STATUSES },
            expiresAt: { $gt: nowDate }
          })
            .sort({ createdAt: -1 })
            .lean()
        : Promise.resolve([]),
      (!isLight && studentIds.length > 0)
        ? MobileDepositLogs.find({ studentId: { $in: studentIds } })
            .populate('studentId', 'name rollNumber')
            .populate('actorId', 'name role')
            .sort({ timestamp: -1 })
            .limit(100)
            .lean()
        : Promise.resolve([])
    ]);

    // Only reconcile expired emergency unlocks when a scoped student actually has EMERGENCY_UNLOCKED status
    const hasExpiredEmergency = deposits.some(
      (d) => d.depositStatus === DEPOSIT_STATUS.EMERGENCY_UNLOCKED && d.emergencyUnlockUntil && new Date(d.emergencyUnlockUntil) <= nowDate
    );
    if (hasExpiredEmergency) {
      reconcileExpiredEmergencyUnlocks(nowDate, studentIds).catch(() => {});
    }

    if (String(retryOffline) === 'true' && activeCommands.length > 0) {
      const depByStudent = new Map(deposits.map(d => [normalizeIdStr(d.studentId), d]));
      const cmdDocs = await MobileDepositCommand.find({
        _id: { $in: activeCommands.map(c => c._id) },
        commandStatus: COMMAND_STATUS.OFFLINE_PENDING
      });
      await Promise.all(
        cmdDocs.map(cmd => dispatchCommandToDevice({
          command: cmd,
          deposit: depByStudent.get(normalizeIdStr(cmd.studentId))
        }))
      );
    }

    const depositMap = new Map(deposits.map(d => [normalizeIdStr(d.studentId), d]));
    const activeCmdMap = new Map();
    for (const cmd of activeCommands) {
      const key = normalizeIdStr(cmd.studentId);
      if (!activeCmdMap.has(key)) activeCmdMap.set(key, cmd);
    }

    const batchMentorById = new Map(
      batches.map(b => [normalizeIdStr(b._id), b.mentorId || null])
    );

    const students = Array.from(studentEnrollmentMap.values())
      .map(enr => {
        const s = enr.studentId;
        const sKey = normalizeIdStr(s._id);
        const dep = depositMap.get(sKey) || null;
        const cmd = activeCmdMap.get(sKey) || null;
        const assignedMentor = dep?.mentorId || batchMentorById.get(normalizeIdStr(enr.batchId?._id)) || null;
        return {
          studentId: s._id,
          rollNumber: s.rollNumber || '',
          name: s.name || 'Student',
          email: s.email || '',
          profileImage: s.profileImage || '',
          batchId: dep?.batchId || enr.batchId?._id || null,
          batchName: dep?.batchNameSnapshot || enr.batchId?.batchName || '',
          department: dep?.department || '',
          mentorName: assignedMentor?.name || '',
          deviceId: dep?.deviceId || '',
          deviceModel: dep?.deviceModel || '',
          deviceEnrollmentStatus: dep?.deviceEnrollmentStatus || ENROLLMENT_STATUS.NOT_ENROLLED,
          lockMode: dep?.lockMode || resolveLockModeFromEnrollment(dep?.deviceEnrollmentStatus || ''),
          depositStatus: dep?.depositStatus || DEPOSIT_STATUS.NOT_DEPOSITED,
          isKioskLocked: Boolean(dep?.isKioskLocked),
          emergencyUnlockUntil: dep?.emergencyUnlockUntil || null,
          emergencyPinEpoch: Number(dep?.emergencyPinEpoch || 0),
          emergencyUnlockCount: Number(dep?.emergencyUnlockCount || 0),
          tamperCount: Number(dep?.tamperCount || 0),
          lastTamperAt: dep?.lastTamperAt || null,
          lastTamperReason: dep?.lastTamperReason || '',
          autoUnlockAt: dep?.autoUnlockAt || null,
          depositTime: dep?.depositTime || null,
          releaseTime: dep?.releaseTime || null,
          lastSync: dep?.lastSync || null,
          pendingSince: dep?.pendingSince || cmd?.createdAt || null,
          exceptionApprovedAt: dep?.exceptionApprovedAt || null,
          exceptionReason: dep?.exceptionReason || '',
          barcodeId: s.barcodeId || '',
          isOnline: isDeviceOnline(dep?.lastSync),
          pendingCommand: cmd
            ? {
                commandId: cmd.commandId,
                commandType: cmd.commandType,
                commandStatus: cmd.commandStatus,
                createdAt: cmd.createdAt
              }
            : null
        };
      })
      .sort((a, b) => (a.rollNumber || a.name).localeCompare(b.rollNumber || b.name));

    const summary = computeMobileDepositSummary(students);

    res.json({
      summary,
      batches: batches.map(b => ({ _id: b._id, batchName: b.batchName })),
      students,
      logs: recentLogs
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const issueCommandForStudent = async ({
  targetStudentId,
  commandType,
  actorUser,
  beforeDispatch = null
}) => {
  const deposit = await MobileDeposit.findOne({ studentId: targetStudentId });
  if (!deposit) {
    return { ok: false, statusCode: 404, message: 'No registered Android device found for this student.' };
  }

  const authCheck = await authorizeStaffForStudentDeposit(actorUser, targetStudentId, deposit);
  if (!authCheck.allowed) {
    return { ok: false, statusCode: authCheck.statusCode, message: authCheck.message };
  }

  if (!isSupportedKioskEnrollment(deposit.deviceEnrollmentStatus)) {
    return {
      ok: false,
      statusCode: 400,
      message: 'Device is not enrolled in SRSMS Android Kiosk Mode (Device Owner or Display Over Other Apps).'
    };
  }

  const now = new Date();
  const prevStatus = deposit.depositStatus;
  if (commandType === COMMAND_TYPE.RELEASE && ![
    DEPOSIT_STATUS.DEPOSITED,
    DEPOSIT_STATUS.PENDING_RELEASE,
    DEPOSIT_STATUS.PENDING_LOCK,
    DEPOSIT_STATUS.EMERGENCY_UNLOCKED,
    DEPOSIT_STATUS.NOT_DEPOSITED
  ].includes(prevStatus)) {
    return {
      ok: false,
      statusCode: 400,
      message: `Cannot release device with current status ${prevStatus}.`
    };
  }

  // Cancel opposite queued commands so rapid Lock <-> Unlock toggles never fight each other
  const oppositeType = commandType === COMMAND_TYPE.RELEASE ? COMMAND_TYPE.LOCK : COMMAND_TYPE.RELEASE;
  await MobileDepositCommand.updateMany(
    {
      studentId: targetStudentId,
      deviceId: deposit.deviceId,
      commandType: oppositeType,
      commandStatus: { $in: ACTIVE_COMMAND_STATUSES }
    },
    { $set: { commandStatus: COMMAND_STATUS.EXPIRED } }
  );

  // If Unlock is pressed while only a queued LOCK existed (or device had NOT_DEPOSITED), finalize RELEASED
  // immediately while still queueing a RELEASE command so any locally-locked phone clears on sync.
  const canFinalizeImmediateRelease =
    commandType === COMMAND_TYPE.RELEASE &&
    !deposit.isKioskLocked &&
    (prevStatus === DEPOSIT_STATUS.PENDING_LOCK || prevStatus === DEPOSIT_STATUS.NOT_DEPOSITED);

  // Prevent duplicate active commands of the same type for this device
  const existingCmd = await MobileDepositCommand.findOne({
    studentId: targetStudentId,
    deviceId: deposit.deviceId,
    commandType,
    commandStatus: { $in: ACTIVE_COMMAND_STATUSES },
    expiresAt: { $gt: now }
  });

  if (existingCmd) {
    if (canFinalizeImmediateRelease) {
      deposit.depositStatus = DEPOSIT_STATUS.RELEASED;
      deposit.isKioskLocked = false;
      deposit.emergencyUnlockUntil = null;
      deposit.releaseTime = now;
      await deposit.save();
    }
    let beforeDispatchResult = null;
    if (typeof beforeDispatch === 'function') {
      try {
        beforeDispatchResult = await beforeDispatch(deposit, existingCmd);
      } catch {}
    }
    const fcmRes = await dispatchCommandToDevice({ command: existingCmd, deposit });
    return {
      ok: true,
      reusedExisting: true,
      command: existingCmd,
      deposit,
      beforeDispatchResult,
      fcmDelivered: Boolean(fcmRes.delivered),
      dispatchReason: fcmRes.reason || ''
    };
  }

  const spec = createSignedMobileCommandSpec({
    studentId: deposit.studentId,
    deviceId: deposit.deviceId,
    commandType,
    requestedBy: actorUser._id,
    now
  });
  const command = await MobileDepositCommand.create(spec);

  if (commandType === COMMAND_TYPE.RELEASE) {
    if (canFinalizeImmediateRelease) {
      deposit.depositStatus = DEPOSIT_STATUS.RELEASED;
      deposit.isKioskLocked = false;
      deposit.emergencyUnlockUntil = null;
      deposit.releaseTime = now;
    } else {
      deposit.depositStatus = DEPOSIT_STATUS.PENDING_RELEASE;
    }
  } else {
    deposit.depositStatus = DEPOSIT_STATUS.PENDING_LOCK;
    deposit.isKioskLocked = false;
    deposit.pendingSince = now;
    deposit.lastSync = now;
  }
  await deposit.save();

  let beforeDispatchResult = null;
  if (typeof beforeDispatch === 'function') {
    try {
      beforeDispatchResult = await beforeDispatch(deposit, command);
    } catch {}
  }

  const fcmRes = await dispatchCommandToDevice({ command, deposit });

  // Non-blocking audit log write so scans & lock commands return immediately
  writeDepositLog({
    studentId: deposit.studentId,
    mentorId: deposit.mentorId || actorUser._id,
    actorId: actorUser._id,
    actorRole: actorUser.role,
    deviceId: deposit.deviceId,
    commandId: command.commandId,
    action: `${commandType}_COMMAND_CREATED`,
    result: command.commandStatus,
    details: fcmRes.delivered
      ? `Dispatched via FCM (${fcmRes.messageId || 'ok'}) — awaiting device confirmation`
      : `Marked Pending (${fcmRes.reason || 'OFFLINE_PENDING'}) — will execute when device syncs`
  }).catch(() => {});

  emitDashboardUpdate({
    studentId: deposit.studentId,
    mentorId: deposit.mentorId,
    action: commandType === COMMAND_TYPE.RELEASE
      ? (deposit.depositStatus === DEPOSIT_STATUS.RELEASED ? 'RELEASED' : 'PENDING_RELEASE')
      : 'PENDING_LOCK',
    depositStatus: deposit.depositStatus
  });

  return {
    ok: true,
    reusedExisting: false,
    command,
    deposit,
    beforeDispatchResult,
    fcmDelivered: Boolean(fcmRes.delivered),
    dispatchReason: fcmRes.reason || ''
  };
};

// @desc    Mentor/Admin issues remote RELEASE command (stays PENDING_RELEASE until Android confirms exit from Lock Task Mode)
// @route   POST /api/mobile-deposit/release/:studentId
// @access  Private (Mentor for assigned student OR Admin)
const releaseStudentDevice = async (req, res) => {
  try {
    if (isInvalidProvidedStaffPin(req.body)) {
      return res.status(403).json({ message: 'Invalid confirmation PIN.' });
    }
    const { studentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(studentId)) {
      return res.status(400).json({ message: 'Invalid studentId.' });
    }

    const existing = await MobileDeposit.findOne({ studentId });
    if (existing && (existing.lockMode === 'MENTOR_EXCEPTION' || !isSupportedKioskEnrollment(existing.deviceEnrollmentStatus))) {
      const now = new Date();
      existing.depositStatus = DEPOSIT_STATUS.RELEASED;
      existing.isKioskLocked = false;
      existing.pendingSince = null;
      existing.releaseTime = now;
      existing.lastSync = now;
      existing.lastTamperReason = '';
      await existing.save();

      const holdRes = await holdStudentCheckInForUnlock({
        studentId,
        batchId: existing.batchId,
        actorUser: req.user,
        reason: 'Exception mobile released by Staff — Check-In placed on Hold',
        now
      }).catch(() => ({ held: false, pausedTimer: false }));

      await writeDepositLog({
        studentId,
        mentorId: existing.mentorId,
        actorId: req.user._id,
        actorRole: req.user.role,
        deviceId: existing.deviceId || 'EXCEPTION_NO_APP',
        action: 'EXCEPTION_RELEASED',
        result: 'UNLOCKED_CONFIRMED',
        details: 'Mentor/Admin released exception mobile & paused Check-In'
      });

      emitDashboardUpdate({
        studentId,
        mentorId: existing.mentorId,
        action: 'RELEASED',
        depositStatus: existing.depositStatus
      });

      return res.status(200).json({
        message: 'Exception mobile released & On-Site Check-In placed on Hold.',
        checkInHeld: Boolean(holdRes.held),
        pausedTimer: Boolean(holdRes.pausedTimer),
        depositStatus: existing.depositStatus
      });
    }
    if (existing && existing.depositStatus === DEPOSIT_STATUS.RELEASED) {
      await holdStudentCheckInForUnlock({
        studentId,
        batchId: existing.batchId,
        actorUser: req.user,
        reason: 'Mobile unlocked by Staff — Check-In placed on Hold'
      }).catch(() => {});
      return res.status(200).json({
        message: 'Device already unlocked; On-Site Check-In placed on Hold.',
        depositStatus: existing.depositStatus
      });
    }

    const outcome = await issueCommandForStudent({
      targetStudentId: studentId,
      commandType: COMMAND_TYPE.RELEASE,
      actorUser: req.user
    });

    if (!outcome.ok) {
      return res.status(outcome.statusCode).json({ message: outcome.message });
    }

    const holdRes = await holdStudentCheckInForUnlock({
      studentId,
      batchId: outcome.deposit?.batchId,
      actorUser: req.user,
      reason: 'Mobile unlocked by Staff — Check-In placed on Hold'
    }).catch(() => ({ held: false, pausedTimer: false }));

    res.status(200).json({
      message: outcome.fcmDelivered
        ? 'Mobile unlocked & On-Site Check-In placed on Hold.'
        : 'Unlock queued & On-Site Check-In placed on Hold.',
      checkInHeld: Boolean(holdRes.held),
      pausedTimer: Boolean(holdRes.pausedTimer),
      commandId: outcome.command.commandId,
      commandStatus: outcome.command.commandStatus,
      depositStatus: outcome.deposit.depositStatus,
      fcmDelivered: outcome.fcmDelivered
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Admin-only bulk release of all currently deposited devices (tracks each individual command & ACK)
// @route   POST /api/mobile-deposit/release-all
// @access  Private (Admin ONLY per SSMS role security rules)
const releaseAllDevices = async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Only Admins are permitted to execute bulk Release All.' });
    }

    const { batchId } = req.body || {};
    const query = {
      depositStatus: {
        $in: [
          DEPOSIT_STATUS.DEPOSITED,
          DEPOSIT_STATUS.PENDING_RELEASE,
          DEPOSIT_STATUS.PENDING_LOCK,
          DEPOSIT_STATUS.EMERGENCY_UNLOCKED
        ]
      },
      deviceEnrollmentStatus: {
        $in: [ENROLLMENT_STATUS.DEVICE_OWNER_ENROLLED, ENROLLMENT_STATUS.HYBRID_OVERLAY_ENROLLED]
      }
    };
    if (batchId && batchId !== 'all') {
      if (!mongoose.Types.ObjectId.isValid(batchId)) {
        return res.status(400).json({ message: 'Invalid batchId.' });
      }
      query.batchId = batchId;
    }

    const targets = await MobileDeposit.find(query).select('studentId').lean();
    if (targets.length === 0) {
      return res.status(200).json({
        message: 'No currently deposited devices found to release.',
        totalRequested: 0,
        commands: []
      });
    }

    const results = [];
    for (const row of targets) {
      const outcome = await issueCommandForStudent({
        targetStudentId: row.studentId,
        commandType: COMMAND_TYPE.RELEASE,
        actorUser: req.user
      });
      if (outcome.ok) {
        await holdStudentCheckInForUnlock({
          studentId: row.studentId,
          batchId: outcome.deposit?.batchId,
          actorUser: req.user,
          reason: 'Bulk unlock by Admin — On-Site Check-In placed on Hold'
        }).catch(() => {});
        results.push({
          studentId: row.studentId,
          commandId: outcome.command.commandId,
          commandStatus: outcome.command.commandStatus,
          depositStatus: outcome.deposit.depositStatus,
          fcmDelivered: outcome.fcmDelivered
        });
      }
    }

    res.status(200).json({
      message: `Unlocked ${results.length} device(s) & placed On-Site Check-In on Hold.`,
      totalRequested: results.length,
      commands: results
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Mentor/Admin bulk lock selected (or all) batch students' devices & grant/resume Check-In
// @route   POST /api/mobile-deposit/lock-bulk
// @access  Private (Mentor for batch OR Admin)
// @desc    Manual Mentor/Admin bulk lock is disabled — phones lock ONLY when student scans their ID card barcode.
// @route   POST /api/mobile-deposit/lock-bulk
// @access  Private (Mentor / Admin)
const bulkLockBatchDevices = async (_req, res) => {
  return res.status(403).json({
    message: 'Manual lock is disabled. Phones lock only when the student scans their ID card barcode.'
  });
};

// @desc    Mentor/Admin bulk unlock selected (or all) batch students' devices & place Check-In on Hold
// @route   POST /api/mobile-deposit/release-bulk
// @access  Private (Mentor for batch OR Admin)
const bulkReleaseBatchDevices = async (req, res) => {
  try {
    if (isInvalidProvidedStaffPin(req.body)) {
      return res.status(403).json({ message: 'Invalid confirmation PIN.' });
    }
    const { batchId, studentIds = [] } = req.body || {};
    if (!batchId || !mongoose.Types.ObjectId.isValid(batchId)) {
      return res.status(400).json({ message: 'Valid batchId is required.' });
    }
    const batch = await Batch.findById(batchId).select('_id mentorId mentors').lean();
    if (!batch || !isBatchMentorOrAdmin(req.user, batch)) {
      return res.status(403).json({ message: 'Not authorized to unlock devices in this batch.' });
    }

    let targetIds = Array.isArray(studentIds)
      ? [...new Set(studentIds.map(String).filter(id => mongoose.Types.ObjectId.isValid(id)))]
      : [];

    if (targetIds.length === 0) {
      const enrollments = await Enrollment.find({ batchId, status: 'approved' }).select('studentId').lean();
      targetIds = [...new Set(enrollments.map(e => String(e.studentId)).filter(Boolean))];
    }

    if (targetIds.length === 0) {
      return res.status(200).json({
        message: 'No target students found to unlock.',
        unlockedCount: 0,
        kioskReleasedCount: 0,
        pausedTimerCount: 0
      });
    }

    let unlockedCount = 0;
    let kioskReleasedCount = 0;
    let pausedTimerCount = 0;

    for (const sId of targetIds) {
      try {
        const outcome = await issueCommandForStudent({
          targetStudentId: sId,
          commandType: COMMAND_TYPE.RELEASE,
          actorUser: req.user
        });
        if (outcome?.ok) kioskReleasedCount += 1;
      } catch {}

      try {
        const holdRes = await holdStudentCheckInForUnlock({
          studentId: sId,
          batchId,
          actorUser: req.user,
          reason: 'Bulk Unlock by Staff — On-Site Check-In placed on Hold'
        });
        unlockedCount += 1;
        if (holdRes?.pausedTimer) pausedTimerCount += 1;
      } catch {}
    }

    res.status(200).json({
      message: `Unlocked ${unlockedCount} student(s) (${kioskReleasedCount} remote phone unlock(s) sent, ${pausedTimerCount} active timer(s) paused on Hold).`,
      unlockedCount,
      kioskReleasedCount,
      pausedTimerCount
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Manual Mentor/Admin lock is disabled — phones lock ONLY when student scans their ID card barcode.
// @route   POST /api/mobile-deposit/lock/:studentId
// @access  Private (Mentor / Admin)
const lockStudentDevice = async (_req, res) => {
  return res.status(403).json({
    message: 'Manual lock is disabled. Phones lock only when the student scans their ID card barcode.'
  });
};

// @desc    Android device confirms successful or failed execution of LOCK/RELEASE command
// @route   POST /api/mobile-deposit/device-acknowledgement
// @access  Private (Student device)
const acknowledgeDeviceCommand = async (req, res) => {
  try {
    const {
      commandId,
      deviceId,
      signature,
      executionStatus = 'SUCCESS',
      lockTaskActive
    } = req.body || {};

    if (!commandId) {
      return res.status(400).json({ message: 'commandId is required.' });
    }

    const command = await MobileDepositCommand.findOne({ commandId: String(commandId).trim() });
    const check = validateCommandAcknowledgement({
      command,
      studentId: req.user._id,
      deviceId,
      signature,
      executionStatus,
      lockTaskActive,
      now: new Date()
    });

    if (!check.valid) {
      await writeDepositLog({
        studentId: req.user._id,
        actorId: req.user._id,
        actorRole: req.user.role,
        deviceId: String(deviceId || ''),
        commandId: String(commandId || ''),
        action: 'COMMAND_ACK_REJECTED',
        result: check.code,
        details: check.message
      });
      return res.status(check.statusCode).json({ message: check.message, code: check.code });
    }

    const now = new Date();
    const deposit = await MobileDeposit.findOne({ studentId: req.user._id, deviceId: command.deviceId });
    if (!deposit) {
      return res.status(404).json({ message: 'Registered student mobile deposit record not found.' });
    }

    command.commandStatus = check.nextCommandStatus;
    command.acknowledgedAt = now;
    command.acknowledgementResult = check.succeeded
      ? (command.commandType === COMMAND_TYPE.RELEASE ? 'UNLOCKED_CONFIRMED' : 'LOCKED_CONFIRMED')
      : check.reason;
    await command.save();

    if (check.succeeded) {
      if (command.commandType === COMMAND_TYPE.RELEASE) {
        deposit.depositStatus = DEPOSIT_STATUS.RELEASED;
        deposit.isKioskLocked = false;
        deposit.emergencyUnlockUntil = null;
        deposit.releaseTime = now;
      } else {
        deposit.depositStatus = DEPOSIT_STATUS.DEPOSITED;
        deposit.isKioskLocked = true;
        deposit.emergencyUnlockUntil = null;
        deposit.depositTime = now;
        deposit.releaseTime = null;
      }
      deposit.lastSync = now;
      await deposit.save();

      // STRICT: Only auto-start / resume Check-In AFTER the phone confirms isKioskLocked: true!
      if (command.commandType === COMMAND_TYPE.LOCK && deposit.isKioskLocked) {
        await resumeStudentCheckInForLock({
          studentId: deposit.studentId,
          batchId: deposit.batchId,
          actorUser: req.user,
          reason: 'Phone locked & confirmed — On-Site Check-In started/resumed',
          autoStartTimer: true,
          now
        }).catch(() => {});
      }
    }

    await writeDepositLog({
      studentId: deposit.studentId,
      mentorId: deposit.mentorId,
      actorId: req.user._id,
      actorRole: req.user.role,
      deviceId: deposit.deviceId,
      commandId: command.commandId,
      action: command.commandType === COMMAND_TYPE.RELEASE ? 'RELEASE_ACKNOWLEDGED' : 'LOCK_ACKNOWLEDGED',
      result: command.acknowledgementResult,
      details: check.succeeded
        ? `Device verified ${deposit.depositStatus} (isKioskLocked=${deposit.isKioskLocked})`
        : check.reason
    });

    emitDashboardUpdate({
      studentId: deposit.studentId,
      mentorId: deposit.mentorId,
      action: command.acknowledgementResult,
      depositStatus: deposit.depositStatus
    });

    res.status(200).json({
      message: check.succeeded
        ? `Command acknowledged: device is now ${deposit.depositStatus}.`
        : check.reason,
      command,
      deposit
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Mentor/Admin retrieves single-use 6-digit Emergency PIN (unlocks phone for 1 hour only, then re-locks)
// @route   GET /api/mobile-deposit/offline-pin/:studentId
// @access  Private (Mentor / Admin)
const getOfflineUnlockPin = async (req, res) => {
  try {
    const { studentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(studentId)) {
      return res.status(400).json({ message: 'Invalid studentId.' });
    }
    const deposit = await MobileDeposit.findOne({ studentId }).lean();
    if (!deposit || !deposit.deviceId) {
      return res.status(404).json({ message: 'No registered mobile device found for this student.' });
    }
    const authCheck = await authorizeStaffForStudentDeposit(req.user, studentId, deposit);
    if (!authCheck.allowed) {
      return res.status(authCheck.statusCode).json({ message: authCheck.message });
    }

    const now = new Date();
    const dateStr = String(req.query?.dateStr || getISTDateStr(now)).slice(0, 10);
    const pinEpoch = Math.max(0, Number(deposit.emergencyPinEpoch || 0));
    const pin = DEFAULT_OFFLINE_EMERGENCY_PIN;

    await writeDepositLog({
      studentId: deposit.studentId,
      mentorId: deposit.mentorId || req.user._id,
      actorId: req.user._id,
      actorRole: req.user.role,
      deviceId: deposit.deviceId,
      action: 'OFFLINE_UNLOCK_PIN_VIEWED',
      result: 'DEFAULT_EMERGENCY_PIN',
      details: `Staff ${req.user.name || req.user.role} viewed default 1-hour Offline Emergency PIN`
    });

    res.json({
      studentId: deposit.studentId,
      deviceId: deposit.deviceId,
      deviceModel: deposit.deviceModel || '',
      dateStr,
      pinEpoch,
      pin,
      durationMinutes: 60,
      temporaryOnly: true,
      autoUnlockAt: null
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Student device activates/syncs a temporary 1-hour Emergency PIN unlock (auto re-locks after 1 hour)
// @route   POST /api/mobile-deposit/unlock-offline-pin
// @access  Private (Student)
const unlockViaOfflinePin = async (req, res) => {
  try {
    if (req.user.role !== 'student') {
      return res.status(403).json({ message: 'Student account required.' });
    }
    const { deviceId, pin, dateStr, pinEpoch, unlockedAtMs } = req.body || {};
    const cleanDeviceId = String(deviceId || '').trim();
    if (!cleanDeviceId || !pin) {
      return res.status(400).json({ message: 'deviceId and 6-digit PIN are required.' });
    }

    const deposit = await MobileDeposit.findOne({ studentId: req.user._id });
    if (!deposit || deposit.deviceId !== cleanDeviceId) {
      return res.status(404).json({ message: 'Registered device record mismatch.' });
    }

    const cleanPin = String(pin || '').trim();
    const now = new Date();
    const targetDateStr = String(dateStr || getISTDateStr(now)).slice(0, 10);
    const currentEpoch = Math.max(0, Number(deposit.emergencyPinEpoch || 0));
    const isDefaultPin = cleanPin === DEFAULT_OFFLINE_EMERGENCY_PIN;
    const candidateEpochs = Number.isFinite(Number(pinEpoch))
      ? [Math.max(0, Number(pinEpoch))]
      : [currentEpoch, currentEpoch + 1, currentEpoch + 2, currentEpoch + 3, currentEpoch + 4, currentEpoch + 5];

    let matchedEpoch = isDefaultPin ? currentEpoch : -1;
    if (matchedEpoch < 0) {
      for (const ep of candidateEpochs) {
        if (ep < currentEpoch) continue;
        if (verifyOfflineUnlockPin({
          studentId: req.user._id,
          deviceId: cleanDeviceId,
          dateStr: targetDateStr,
          enteredPin: cleanPin,
          pinEpoch: ep
        })) {
          matchedEpoch = ep;
          break;
        }
      }
    }

    if (matchedEpoch < 0) {
      return res.status(403).json({ message: 'Invalid Emergency PIN.' });
    }

    // Preserve exact offline unlock window if device synced later, clamped safely to [now - 60m, now]
    const rawUnlockMs = Number(unlockedAtMs);
    const effectiveUnlockMs = Number.isFinite(rawUnlockMs) && rawUnlockMs > 0
      ? Math.max(now.getTime() - EMERGENCY_UNLOCK_DURATION_MS, Math.min(now.getTime(), rawUnlockMs))
      : now.getTime();
    const emergencyUnlockUntil = new Date(effectiveUnlockMs + EMERGENCY_UNLOCK_DURATION_MS);
    const alreadyExpired = emergencyUnlockUntil.getTime() <= now.getTime();

    if (!isDefaultPin) {
      deposit.emergencyPinEpoch = matchedEpoch + 1;
    }
    deposit.emergencyUnlockCount = Number(deposit.emergencyUnlockCount || 0) + 1;
    deposit.lastSync = now;

    if (alreadyExpired) {
      deposit.depositStatus = DEPOSIT_STATUS.DEPOSITED;
      deposit.isKioskLocked = true;
      deposit.emergencyUnlockUntil = null;
      await resumeStudentCheckInForLock({
        studentId: deposit.studentId,
        batchId: deposit.batchId,
        actorUser: req.user,
        reason: '1-hour Emergency PIN expired — On-Site Check-In resumed',
        now
      }).catch(() => {});
    } else {
      deposit.depositStatus = DEPOSIT_STATUS.EMERGENCY_UNLOCKED;
      deposit.isKioskLocked = false;
      deposit.emergencyUnlockUntil = emergencyUnlockUntil;
      await holdStudentCheckInForUnlock({
        studentId: deposit.studentId,
        batchId: deposit.batchId,
        actorUser: req.user,
        reason: 'Emergency PIN 1-hour unlock active — On-Site Check-In on Hold',
        now
      }).catch(() => {});
    }
    await deposit.save();

    await MobileDepositCommand.updateMany(
      {
        studentId: req.user._id,
        deviceId: cleanDeviceId,
        commandType: COMMAND_TYPE.LOCK,
        commandStatus: { $in: ACTIVE_COMMAND_STATUSES }
      },
      {
        $set: {
          commandStatus: COMMAND_STATUS.ACKNOWLEDGED,
          acknowledgedAt: now,
          acknowledgementResult: 'SUPERSEDED_BY_EMERGENCY_PIN_1H'
        }
      }
    );

    await writeDepositLog({
      studentId: deposit.studentId,
      mentorId: deposit.mentorId,
      actorId: req.user._id,
      actorRole: 'student',
      deviceId: cleanDeviceId,
      action: 'EMERGENCY_PIN_1H_UNLOCK',
      result: alreadyExpired ? 'RE_LOCKED_EXPIRED' : 'EMERGENCY_UNLOCKED_1H',
      details: `Emergency PIN (epoch #${matchedEpoch}) unlocked device for 1 hour until ${emergencyUnlockUntil.toISOString()}`
    });

    emitDashboardUpdate({
      studentId: deposit.studentId,
      mentorId: deposit.mentorId,
      action: alreadyExpired ? 'AUTO_RELOCKED_AFTER_1H' : 'EMERGENCY_UNLOCKED_1H',
      depositStatus: deposit.depositStatus
    });

    const nextPinMeta = buildOfflinePinMetadata({
      studentId: req.user._id,
      deviceId: cleanDeviceId,
      pinEpoch: deposit.emergencyPinEpoch,
      now
    });

    res.json({
      unlocked: !alreadyExpired,
      temporary: true,
      durationMinutes: 60,
      consumedPinEpoch: matchedEpoch,
      emergencyUnlockUntil: deposit.emergencyUnlockUntil,
      deposit,
      ...nextPinMeta
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Student device reports a kiosk tamper / overlay escape / permission revocation event
// @route   POST /api/mobile-deposit/tamper
// @access  Private (Student device)
const reportTamperEvent = async (req, res) => {
  try {
    if (req.user.role !== 'student') {
      return res.status(403).json({ message: 'Student account required.' });
    }
    const { deviceId, reason = 'APP_SWITCH_OR_OVERLAY_TAMPER', details = '' } = req.body || {};
    const cleanDeviceId = String(deviceId || '').trim();
    const deposit = await MobileDeposit.findOne({ studentId: req.user._id });
    if (!deposit) {
      return res.status(404).json({ message: 'No registered mobile device record.' });
    }

    const now = new Date();
    const normalizedReason = String(reason || 'TAMPER_DETECTED').trim().toUpperCase().slice(0, 120);
    const isPreventiveBlock = NON_UNLOCK_GUARD_REASONS.has(normalizedReason);

    // Preventive guard events (e.g. ACCESSIBILITY_BLOCKED_UI, INCOMING_CALL_BLOCKED, MULTI_WINDOW_BLOCKED, APP_EXIT_ATTEMPT)
    // mean the lock HELD and blocked the action — NEVER mark unlocked or pause Check-In!
    if (isPreventiveBlock) {
      deposit.lastSync = now;
      await deposit.save();

      await writeDepositLog({
        studentId: deposit.studentId,
        mentorId: deposit.mentorId,
        actorId: req.user._id,
        actorRole: 'student',
        deviceId: cleanDeviceId || deposit.deviceId,
        action: 'KIOSK_GUARD_BLOCKED',
        result: 'BLOCKED_STAYED_LOCKED',
        details: `${normalizedReason}${details ? ` — ${details}` : ''}`
      });

      return res.status(200).json({
        recorded: true,
        preventiveBlock: true,
        keptLocked: Boolean(deposit.isKioskLocked),
        tamperCount: deposit.tamperCount
      });
    }

    // Protect MENTOR_EXCEPTION phones (e.g., Android 16/HyperOS devices that revoke overlay permission)
    // from falsely pausing Check-In or flipping locked status while mentor exception is active!
    if (
      deposit.lockMode === (LOCK_MODE.MENTOR_EXCEPTION || 'MENTOR_EXCEPTION') &&
      deposit.depositStatus === DEPOSIT_STATUS.DEPOSITED
    ) {
      deposit.lastSync = now;
      await deposit.save();

      await writeDepositLog({
        studentId: deposit.studentId,
        mentorId: deposit.mentorId,
        actorId: req.user._id,
        actorRole: 'student',
        deviceId: cleanDeviceId || deposit.deviceId,
        action: 'KIOSK_TAMPER_IGNORED_EXCEPTION',
        result: 'KEPT_EXCEPTION_ACTIVE',
        details: `${normalizedReason}${details ? ` — ${details}` : ''}`
      });

      return res.status(200).json({
        recorded: true,
        ignoredForException: true,
        keptLocked: Boolean(deposit.isKioskLocked),
        tamperCount: deposit.tamperCount
      });
    }

    // Respect the 45-second post-lock grace window so transient permission/state flicker right after locking
    // never instantly pauses Check-In (matches heartbeat guard).
    const depositAgeMs = deposit.depositTime ? (now.getTime() - new Date(deposit.depositTime).getTime()) : Infinity;
    const inLockGraceWindow =
      deposit.depositStatus === DEPOSIT_STATUS.DEPOSITED &&
      depositAgeMs >= 0 &&
      depositAgeMs < 45000;
    if (inLockGraceWindow) {
      deposit.lastSync = now;
      await deposit.save();

      await writeDepositLog({
        studentId: deposit.studentId,
        mentorId: deposit.mentorId,
        actorId: req.user._id,
        actorRole: 'student',
        deviceId: cleanDeviceId || deposit.deviceId,
        action: 'KIOSK_TAMPER_DEFERRED_GRACE',
        result: 'IN_LOCK_GRACE_WINDOW',
        details: `${normalizedReason}${details ? ` — ${details}` : ''}`
      });

      return res.status(200).json({
        recorded: true,
        inGraceWindow: true,
        keptLocked: Boolean(deposit.isKioskLocked),
        tamperCount: deposit.tamperCount
      });
    }

    deposit.tamperCount = Number(deposit.tamperCount || 0) + 1;
    deposit.lastTamperAt = now;
    deposit.lastTamperReason = normalizedReason;
    deposit.isKioskLocked = false;
    // Keep depositStatus strictly in sync with isKioskLocked so the panel never shows DEPOSITED + On Hold split state
    if (deposit.depositStatus === DEPOSIT_STATUS.DEPOSITED) {
      deposit.depositStatus = DEPOSIT_STATUS.RELEASED;
      deposit.releaseTime = now;
    }
    deposit.lastSync = now;
    await deposit.save();

    // Immediately pause active Check-In timer whenever phone is genuinely unlocked / escaped lock!
    await holdStudentCheckInForUnlock({
      studentId: deposit.studentId,
      batchId: deposit.batchId,
      actorUser: req.user,
      reason: `Mobile lock tampered (${deposit.lastTamperReason}) — Check-In paused automatically`,
      now
    }).catch(() => {});

    await writeDepositLog({
      studentId: deposit.studentId,
      mentorId: deposit.mentorId,
      actorId: req.user._id,
      actorRole: 'student',
      deviceId: cleanDeviceId || deposit.deviceId,
      action: 'MOBILE_LOCK_TAMPERED',
      result: 'TAMPER_ALERT',
      details: `${deposit.lastTamperReason}${details ? ` — ${details}` : ''}`
    });

    emitDashboardUpdate({
      studentId: deposit.studentId,
      mentorId: deposit.mentorId,
      action: 'TAMPER_ALERT',
      depositStatus: deposit.depositStatus
    });

    res.status(200).json({
      recorded: true,
      tamperCount: deposit.tamperCount,
      lastTamperAt: deposit.lastTamperAt
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const reconcileExpiredEmergencyUnlocks = async (now = new Date(), scopedStudentIds = null) => {
  const query = {
    depositStatus: DEPOSIT_STATUS.EMERGENCY_UNLOCKED,
    emergencyUnlockUntil: { $ne: null, $lte: now }
  };
  if (Array.isArray(scopedStudentIds) && scopedStudentIds.length > 0) {
    query.studentId = { $in: scopedStudentIds };
  }
  const expired = await MobileDeposit.find(query);
  if (expired.length === 0) return { relockedCount: 0 };

  let relockedCount = 0;
  for (const deposit of expired) {
    try {
      deposit.depositStatus = DEPOSIT_STATUS.DEPOSITED;
      deposit.isKioskLocked = true;
      deposit.emergencyUnlockUntil = null;
      await deposit.save();
      relockedCount += 1;

      await resumeStudentCheckInForLock({
        studentId: deposit.studentId,
        batchId: deposit.batchId,
        actorUser: { _id: deposit.mentorId || deposit.studentId, role: 'system', name: 'System 1H Re-Lock' },
        reason: '1-hour Emergency PIN expired; device locked & Check-In resumed',
        now
      }).catch(() => {});

      await writeDepositLog({
        studentId: deposit.studentId,
        mentorId: deposit.mentorId,
        actorId: deposit.mentorId || deposit.studentId,
        actorRole: 'system',
        deviceId: deposit.deviceId,
        action: 'AUTO_RELOCKED_AFTER_1H',
        result: 'DEPOSITED',
        details: '1-hour Emergency PIN window expired; device automatically returned to locked state'
      });

      if (isSupportedKioskEnrollment(deposit.deviceEnrollmentStatus) && deposit.deviceId) {
        const spec = createSignedMobileCommandSpec({
          studentId: deposit.studentId,
          deviceId: deposit.deviceId,
          commandType: COMMAND_TYPE.LOCK,
          requestedBy: deposit.mentorId || deposit.studentId,
          now
        });
        const cmd = await MobileDepositCommand.create(spec);
        await dispatchCommandToDevice({ command: cmd, deposit });
      }

      emitDashboardUpdate({
        studentId: deposit.studentId,
        mentorId: deposit.mentorId,
        action: 'AUTO_RELOCKED_AFTER_1H',
        depositStatus: DEPOSIT_STATUS.DEPOSITED
      });
    } catch (err) {
      console.error('[MobileDeposit] Emergency relock error:', err.message);
    }
  }
  return { relockedCount };
};

/**
 * Helper called by mobileCollectionController when staff releases phones for Lunch / Class End
 * so any locked SRSMS Android kiosk device for those students automatically receives RELEASE.
 */
const issueReleaseCommandsForStudentsSafe = async (studentIds = [], actorUser) => {
  if (!Array.isArray(studentIds) || studentIds.length === 0 || !actorUser) return [];
  const deposits = await MobileDeposit.find({
    studentId: { $in: studentIds },
    depositStatus: {
      $in: [
        DEPOSIT_STATUS.DEPOSITED,
        DEPOSIT_STATUS.PENDING_RELEASE,
        DEPOSIT_STATUS.PENDING_LOCK,
        DEPOSIT_STATUS.EMERGENCY_UNLOCKED
      ]
    },
    deviceEnrollmentStatus: {
      $in: [ENROLLMENT_STATUS.DEVICE_OWNER_ENROLLED, ENROLLMENT_STATUS.HYBRID_OVERLAY_ENROLLED]
    }
  })
    .select('studentId')
    .lean();

  const issued = [];
  for (const d of deposits) {
    try {
      const outcome = await issueCommandForStudent({
        targetStudentId: d.studentId,
        commandType: COMMAND_TYPE.RELEASE,
        actorUser
      });
      if (outcome.ok) issued.push(d.studentId);
    } catch {}
  }
  return issued;
};

/**
 * Helper called by mobileCollectionController when staff confirms physical deposit
 * so any enrolled SRSMS Android kiosk device for those students automatically receives LOCK.
 */
const issueLockCommandsForStudentsSafe = async (studentIds = [], actorUser) => {
  if (!Array.isArray(studentIds) || studentIds.length === 0 || !actorUser) return [];
  const deposits = await MobileDeposit.find({
    studentId: { $in: studentIds },
    deviceEnrollmentStatus: {
      $in: [ENROLLMENT_STATUS.DEVICE_OWNER_ENROLLED, ENROLLMENT_STATUS.HYBRID_OVERLAY_ENROLLED]
    }
  })
    .select('studentId')
    .lean();

  const issued = [];
  for (const d of deposits) {
    try {
      const outcome = await issueCommandForStudent({
        targetStudentId: d.studentId,
        commandType: COMMAND_TYPE.LOCK,
        actorUser
      });
      if (outcome.ok) issued.push(d.studentId);
    } catch {}
  }
  return issued;
};

const barcodeScanCache = new Map(); // studentId -> lastScanTimestampMs (5s debounce)

// @desc    Classroom ID-Card Barcode Scan -> sends LOCK command & auto-starts/resumes Check-In strictly after phone confirms isKioskLocked: true
// @route   POST /api/mobile-deposit/barcode-scan
// @access  Private (Mentor / Admin)
const scanBarcodeForCheckIn = async (req, res) => {
  try {
    const rawBarcode = String(req.body?.barcode || '').trim();
    const isRetry = Boolean(req.body?.retry);
    const requestedBatchId = req.body?.batchId && req.body.batchId !== 'all' ? String(req.body.batchId).trim() : null;
    if (!rawBarcode) {
      return res.status(400).json({ message: 'Please scan or enter a valid student ID barcode.' });
    }

    // Fast exact-match lookup first (uses indexes), fallback to case-insensitive regex
    let student = await User.findOne({
      role: 'student',
      $or: [
        { barcodeId: rawBarcode },
        { rollNumber: rawBarcode },
        { email: rawBarcode.toLowerCase() }
      ]
    })
      .select('name rollNumber barcodeId email profileImage isBlocked blockType blockReason')
      .lean();

    if (!student) {
      const escaped = rawBarcode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      student = await User.findOne({
        role: 'student',
        $or: [
          { barcodeId: new RegExp(`^${escaped}$`, 'i') },
          { rollNumber: new RegExp(`^${escaped}$`, 'i') },
          { email: new RegExp(`^${escaped}$`, 'i') }
        ]
      })
        .select('name rollNumber barcodeId email profileImage isBlocked blockType blockReason')
        .lean();
    }

    if (!student) {
      return res.status(404).json({
        status: 'NOT_FOUND',
        barcode: rawBarcode,
        message: `Barcode "${rawBarcode}" is not linked to a student yet. Select the student below once to link it permanently.`
      });
    }

    // Refuse ID card check-in & mobile lock for students whose panel is currently blocked
    if (student.isBlocked) {
      const reasonSuffix = student.blockReason ? ` — Reason: ${student.blockReason}` : '';
      return res.status(403).json({
        status: 'PANEL_BLOCKED',
        student: { _id: student._id, name: student.name, rollNumber: student.rollNumber || '' },
        blockType: student.blockType || 'manual',
        blockReason: student.blockReason || '',
        message: `⛔ Check-In Denied: ${student.name}${student.rollNumber ? ` (${student.rollNumber})` : ''}'s panel is BLOCKED${reasonSuffix}. Approve their unlock letter first.`
      });
    }

    const nowMs = Date.now();
    const lastMs = barcodeScanCache.get(String(student._id)) || 0;
    if (!isRetry && nowMs - lastMs < 5000) {
      return res.status(429).json({
        status: 'DEBOUNCED',
        student: { _id: student._id, name: student.name, rollNumber: student.rollNumber || '' },
        message: `${student.name} was just scanned. Please wait a few seconds.`
      });
    }
    barcodeScanCache.set(String(student._id), nowMs);

    const [ctx, deposit] = await Promise.all([
      resolveStudentBatchAndMentor(student._id),
      MobileDeposit.findOne({ studentId: student._id })
    ]);
    if (requestedBatchId && ctx.batchId && String(ctx.batchId) !== requestedBatchId) {
      const enrolledInRequested = await Enrollment.findOne({
        studentId: student._id,
        batchId: requestedBatchId,
        status: 'approved'
      }).select('_id').lean();
      if (!enrolledInRequested) {
        return res.status(403).json({
          status: 'WRONG_BATCH',
          student: { _id: student._id, name: student.name, rollNumber: student.rollNumber || '' },
          message: `${student.name} (${student.rollNumber || ''}) is not enrolled in the selected batch.`
        });
      }
    }

    const resolvedBatchId = requestedBatchId || ctx.batchId;

    // Strictly leave WFH-only students untouched!
    if (await isWfhOnlyStudentToday({ studentId: student._id, batchId: resolvedBatchId })) {
      return res.status(200).json({
        status: 'WFH_EXEMPT',
        student: { _id: student._id, name: student.name, rollNumber: student.rollNumber || '' },
        batchName: ctx.batchName || '',
        message: `${student.name} (${student.rollNumber || ''}) is WFH-only today — mobile lock skipped.`
      });
    }

    let depositDoc = deposit;
    if (!depositDoc || !isSupportedKioskEnrollment(depositDoc.deviceEnrollmentStatus)) {
      const now = new Date();
      // Queue student in WAITING PHONE LOCK so mentor can click "Accept Exception" (or student scans Classroom QR)!
      if (!depositDoc) {
        depositDoc = await MobileDeposit.create({
          studentId: student._id,
          deviceId: 'EXCEPTION_NO_APP',
          deviceModel: 'No App / Exception Pending',
          deviceEnrollmentStatus: ENROLLMENT_STATUS.NOT_ENROLLED,
          lockMode: 'NONE',
          depositStatus: DEPOSIT_STATUS.PENDING_LOCK,
          isKioskLocked: false,
          pendingSince: now,
          lastSync: now,
          lastTamperReason: 'NO_APP_AWAITING_EXCEPTION',
          mentorId: ctx.mentorId || req.user?._id || null,
          batchId: resolvedBatchId || null,
          batchNameSnapshot: ctx.batchName || ''
        });
      } else if (!(depositDoc.depositStatus === DEPOSIT_STATUS.DEPOSITED && depositDoc.lockMode === 'MENTOR_EXCEPTION' && depositDoc.isKioskLocked)) {
        depositDoc.depositStatus = DEPOSIT_STATUS.PENDING_LOCK;
        depositDoc.isKioskLocked = false;
        depositDoc.pendingSince = now;
        depositDoc.lastSync = now;
        depositDoc.lastTamperReason = 'NO_APP_AWAITING_EXCEPTION';
        if (resolvedBatchId) depositDoc.batchId = resolvedBatchId;
        if (ctx.batchName) depositDoc.batchNameSnapshot = ctx.batchName;
        await depositDoc.save();
      } else {
        // Already accepted as Exception today -> ensure Check-In is active/resumed
        const syncRes = await resumeStudentCheckInForLock({
          studentId: student._id,
          batchId: requestedBatchId || depositDoc.batchId || ctx.batchId,
          actorUser: req.user,
          reason: 'Exception mobile re-scanned — On-Site Check-In active',
          autoStartTimer: true,
          now
        });
        return res.status(200).json({
          status: 'LOCKED_ACTIVE',
          isException: true,
          student: { _id: student._id, name: student.name, rollNumber: student.rollNumber || '' },
          batchName: ctx.batchName || depositDoc.batchNameSnapshot || '',
          depositStatus: depositDoc.depositStatus,
          isKioskLocked: true,
          autoStarted: Boolean(syncRes.autoStarted),
          resumed: Boolean(syncRes.resumed),
          message: `${student.name} (${student.rollNumber || ''}) — Exception active & Check-In ${syncRes.autoStarted ? 'started' : 'active'}!`
        });
      }

      emitDashboardUpdate({
        studentId: student._id,
        mentorId: ctx.mentorId || req.user?._id || null,
        action: 'PENDING_EXCEPTION',
        depositStatus: DEPOSIT_STATUS.PENDING_LOCK
      });

      // Also return live Classroom QR fallback payload
      let qrPayload = null;
      try {
        const MobileCollectionSession = require('../models/MobileCollectionSession');
        const { signDynamicQrToken } = require('../utils/mobileCollectionHelper');
        if (resolvedBatchId) {
          const dateStr = getISTDateStr(now);
          const session = await MobileCollectionSession.findOne({ batchId: resolvedBatchId, dateStr }).lean();
          if (session?.currentTokenNonce) {
            const intervalSec = Math.max(15, Number(session.rotationIntervalSeconds || 300));
            const rotatedMs = session.qrRotatedAt ? new Date(session.qrRotatedAt).getTime() : Date.now();
            const { token } = signDynamicQrToken({
              batchId: session.batchId,
              dateStr: session.dateStr,
              nonce: session.currentTokenNonce,
              issuedAtMs: rotatedMs,
              ttlMs: (intervalSec * 2 + 15) * 1000
            });
            const origin = (req.headers.origin || process.env.FRONTEND_URL || 'https://ssms.saranv.in').replace(/\/$/, '');
            qrPayload = {
              token,
              sessionCode: session.sessionCode || '',
              scanUrl: `${origin}/student/mobile-scan?t=${encodeURIComponent(token)}`,
              batchId: String(session.batchId)
            };
          }
        }
      } catch {}

      return res.status(200).json({
        status: 'QR_FALLBACK_REQUIRED',
        allowException: true,
        depositStatus: DEPOSIT_STATUS.PENDING_LOCK,
        student: { _id: student._id, name: student.name, rollNumber: student.rollNumber || '' },
        batchName: ctx.batchName || '',
        qr: qrPayload,
        message: `${student.name} has no app — queued in Waiting List. Click "Accept Exception" to start Check-In (or scan Classroom QR).`
      });
    }

    // If the phone is ALREADY confirmed locked (isKioskLocked === true), auto-start / resume Check-In immediately!
    if (depositDoc.isKioskLocked && depositDoc.depositStatus === DEPOSIT_STATUS.DEPOSITED) {
      const syncRes = await resumeStudentCheckInForLock({
        studentId: student._id,
        batchId: requestedBatchId || depositDoc.batchId || ctx.batchId,
        actorUser: req.user,
        reason: 'ID barcode scanned — phone already locked, Check-In active',
        autoStartTimer: true,
        now: new Date()
      });

      return res.status(200).json({
        status: 'LOCKED_ACTIVE',
        student: { _id: student._id, name: student.name, rollNumber: student.rollNumber || '' },
        batchName: ctx.batchName || depositDoc.batchNameSnapshot || '',
        depositStatus: depositDoc.depositStatus,
        isKioskLocked: true,
        autoStarted: Boolean(syncRes.autoStarted),
        resumed: Boolean(syncRes.resumed),
        message: `${student.name} (${student.rollNumber || ''}) — Phone locked & Check-In ${syncRes.autoStarted ? 'started' : 'active'}!`
      });
    }

    // Otherwise queue signed LOCK command and strictly WAIT for device acknowledgement (isKioskLocked: true)
    const outcome = await issueCommandForStudent({
      targetStudentId: student._id,
      commandType: COMMAND_TYPE.LOCK,
      actorUser: req.user
    });

    if (!outcome.ok) {
      return res.status(outcome.statusCode || 400).json({
        status: 'ERROR',
        student: { _id: student._id, name: student.name, rollNumber: student.rollNumber || '' },
        message: outcome.message || 'Could not queue mobile lock command.'
      });
    }

    return res.status(200).json({
      status: 'PENDING_LOCK',
      student: { _id: student._id, name: student.name, rollNumber: student.rollNumber || '' },
      batchName: ctx.batchName || depositDoc.batchNameSnapshot || '',
      depositStatus: outcome.deposit.depositStatus,
      isKioskLocked: false,
      fcmDelivered: Boolean(outcome.fcmDelivered),
      commandId: outcome.command?.commandId || '',
      message: outcome.fcmDelivered
        ? `Lock sent to ${student.name}'s phone — waiting for lock confirmation to start Check-In.`
        : `${student.name}'s phone is offline — Lock queued; Check-In will start once phone locks.`
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    One-time link of a physical ID card barcode number (e.g. "200148") to a student account
// @route   POST /api/mobile-deposit/link-barcode
// @access  Private (Mentor / Admin)
const linkStudentBarcode = async (req, res) => {
  try {
    const cleanBarcode = String(req.body?.barcode || '').trim();
    const studentId = String(req.body?.studentId || '').trim();
    const rollOrEmail = String(req.body?.rollNumber || '').trim();
    if (!cleanBarcode) {
      return res.status(400).json({ message: 'Barcode value is required.' });
    }

    let student = null;
    if (studentId && mongoose.Types.ObjectId.isValid(studentId)) {
      student = await User.findOne({ _id: studentId, role: 'student' });
    } else if (rollOrEmail) {
      const esc = rollOrEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      student = await User.findOne({
        role: 'student',
        $or: [{ rollNumber: new RegExp(`^${esc}$`, 'i') }, { email: new RegExp(`^${esc}$`, 'i') }]
      });
    }
    if (!student) {
      return res.status(404).json({ message: 'Student not found. Check the Roll Number and try again.' });
    }

    // Ensure barcode isn't accidentally mapped to another student
    const escBc = cleanBarcode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const other = await User.findOne({
      _id: { $ne: student._id },
      barcodeId: new RegExp(`^${escBc}$`, 'i')
    }).select('name rollNumber').lean();
    if (other) {
      return res.status(409).json({
        message: `Barcode "${cleanBarcode}" is already linked to ${other.name} (${other.rollNumber || ''}).`
      });
    }

    student.barcodeId = cleanBarcode;
    await student.save();

    // Immediately trigger barcode scan flow after linking!
    req.body = { barcode: cleanBarcode, batchId: req.body?.batchId };
    return scanBarcodeForCheckIn(req, res);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

// @desc    List students in a batch (or all) for quick 1-time barcode linking & linked-card management
// @route   GET /api/mobile-deposit/barcode-students
// @access  Private (Mentor / Admin)
const getBarcodeStudents = async (req, res) => {
  try {
    const requestedBatchId = req.query?.batchId && req.query.batchId !== 'all' ? String(req.query.batchId).trim() : null;
    let studentIds = null;
    if (requestedBatchId && mongoose.Types.ObjectId.isValid(requestedBatchId)) {
      const enrollments = await Enrollment.find({ batchId: requestedBatchId, status: 'approved' }).select('studentId').lean();
      studentIds = enrollments.map((e) => e.studentId);
    }
    const q = { role: 'student' };
    if (studentIds) q._id = { $in: studentIds };
    const students = await User.find(q)
      .select('name rollNumber email barcodeId')
      .sort({ rollNumber: 1, name: 1 })
      .lean();
    res.json({ students });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Unlink a physical ID card barcode number from a student account
// @route   DELETE /api/mobile-deposit/link-barcode/:studentId
// @access  Private (Mentor / Admin)
const unlinkStudentBarcode = async (req, res) => {
  try {
    const { studentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(studentId)) {
      return res.status(400).json({ message: 'Invalid studentId.' });
    }
    const student = await User.findOne({ _id: studentId, role: 'student' });
    if (!student) return res.status(404).json({ message: 'Student not found.' });
    student.barcodeId = '';
    await student.save();
    res.json({ ok: true, message: `Unlinked barcode from ${student.name}.` });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Mentor/Admin approves Exception Mobile (no app / phone can't lock) -> marks active & auto-starts On-Site Check-In
// @route   POST /api/mobile-deposit/exception-checkin
// @access  Private (Mentor / Admin)
const approveExceptionCheckIn = async (req, res) => {
  try {
    const studentId = String(req.body?.studentId || '').trim();
    const requestedBatchId = req.body?.batchId && req.body.batchId !== 'all' ? String(req.body.batchId).trim() : null;
    const reason = String(req.body?.reason || 'Phone cannot run app — Mentor approved exception').trim().slice(0, 160);

    if (!studentId || !mongoose.Types.ObjectId.isValid(studentId)) {
      return res.status(400).json({ message: 'Valid studentId is required.' });
    }

    const student = await User.findOne({ _id: studentId, role: 'student' })
      .select('_id name rollNumber email isBlocked blockType blockReason')
      .lean();
    if (!student) {
      return res.status(404).json({ message: 'Student not found.' });
    }

    if (student.isBlocked) {
      const reasonSuffix = student.blockReason ? ` — Reason: ${student.blockReason}` : '';
      return res.status(403).json({
        status: 'PANEL_BLOCKED',
        student: { _id: student._id, name: student.name, rollNumber: student.rollNumber || '' },
        blockType: student.blockType || 'manual',
        blockReason: student.blockReason || '',
        message: `⛔ Check-In Denied: ${student.name}${student.rollNumber ? ` (${student.rollNumber})` : ''}'s panel is BLOCKED${reasonSuffix}. Approve their unlock letter first.`
      });
    }

    const ctx = await resolveStudentBatchAndMentor(student._id);
    const resolvedBatchId = requestedBatchId || ctx.batchId;

    if (await isWfhOnlyStudentToday({ studentId: student._id, batchId: resolvedBatchId })) {
      return res.status(200).json({
        status: 'WFH_EXEMPT',
        student: { _id: student._id, name: student.name, rollNumber: student.rollNumber || '' },
        message: `${student.name} is WFH-only today — no exception needed.`
      });
    }

    const now = new Date();
    let deposit = await MobileDeposit.findOne({ studentId: student._id });
    if (!deposit) {
      deposit = await MobileDeposit.create({
        studentId: student._id,
        deviceId: 'EXCEPTION_NO_APP',
        deviceModel: 'Exception Mobile (No App)',
        deviceEnrollmentStatus: ENROLLMENT_STATUS.NOT_ENROLLED,
        lockMode: 'MENTOR_EXCEPTION',
        depositStatus: DEPOSIT_STATUS.DEPOSITED,
        isKioskLocked: true,
        depositTime: now,
        pendingSince: null,
        lastSync: now,
        lastTamperReason: '',
        exceptionApprovedBy: req.user._id,
        exceptionApprovedAt: now,
        exceptionReason: reason,
        mentorId: ctx.mentorId || req.user._id,
        batchId: resolvedBatchId || null,
        batchNameSnapshot: ctx.batchName || ''
      });
    } else {
      deposit.depositStatus = DEPOSIT_STATUS.DEPOSITED;
      deposit.isKioskLocked = true;
      deposit.lockMode = 'MENTOR_EXCEPTION';
      deposit.depositTime = now;
      deposit.releaseTime = null;
      deposit.pendingSince = null;
      deposit.lastSync = now;
      deposit.lastTamperReason = '';
      deposit.emergencyUnlockUntil = null;
      deposit.exceptionApprovedBy = req.user._id;
      deposit.exceptionApprovedAt = now;
      deposit.exceptionReason = reason;
      if (resolvedBatchId) deposit.batchId = resolvedBatchId;
      if (ctx.batchName) deposit.batchNameSnapshot = ctx.batchName;
      await deposit.save();
    }

    // Cancel any stale pending lock commands so they don't overwrite the mentor exception
    await MobileDepositCommand.updateMany(
      {
        studentId: student._id,
        commandStatus: { $in: ACTIVE_COMMAND_STATUSES }
      },
      {
        $set: {
          commandStatus: COMMAND_STATUS.ACKNOWLEDGED,
          acknowledgedAt: now,
          acknowledgementResult: 'EXCEPTION_APPROVED'
        }
      }
    ).catch(() => {});

    const syncRes = await resumeStudentCheckInForLock({
      studentId: student._id,
      batchId: resolvedBatchId,
      actorUser: req.user,
      reason: `Mobile Exception approved by ${req.user?.name || req.user?.role || 'Mentor'} — On-Site Check-In started`,
      autoStartTimer: true,
      now
    });

    // Non-blocking audit log write so manual/exception check-in returns immediately
    writeDepositLog({
      studentId: student._id,
      mentorId: deposit.mentorId || req.user._id,
      actorId: req.user._id,
      actorRole: req.user.role,
      deviceId: deposit.deviceId || 'EXCEPTION_NO_APP',
      action: 'EXCEPTION_CHECKIN_APPROVED',
      result: 'APPROVED',
      details: `${reason} (autoStarted=${Boolean(syncRes.autoStarted)}, resumed=${Boolean(syncRes.resumed)})`
    }).catch(() => {});

    emitDashboardUpdate({
      studentId: student._id,
      mentorId: deposit.mentorId || req.user._id,
      action: 'LOCKED_CONFIRMED',
      depositStatus: DEPOSIT_STATUS.DEPOSITED
    });

    res.status(200).json({
      status: 'LOCKED_ACTIVE',
      isException: true,
      student: { _id: student._id, name: student.name, rollNumber: student.rollNumber || '' },
      depositStatus: deposit.depositStatus,
      isKioskLocked: true,
      autoStarted: Boolean(syncRes.autoStarted),
      resumed: Boolean(syncRes.resumed),
      message: `${student.name} (${student.rollNumber || ''}) — Exception approved & On-Site Check-In started!`
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Remove a student from WAITING PHONE LOCK queue so they can scan & try again
// @route   POST /api/mobile-deposit/cancel-pending/:studentId
// @access  Private (Mentor/Admin)
const cancelPendingLock = async (req, res) => {
  try {
    const { studentId } = req.params;
    if (!studentId || !mongoose.Types.ObjectId.isValid(studentId)) {
      return res.status(400).json({ message: 'Valid studentId is required.' });
    }

    const deposit = await MobileDeposit.findOne({ studentId });
    if (!deposit) {
      return res.status(404).json({ message: 'No waiting lock record found for this student.' });
    }
    if (deposit.depositStatus !== DEPOSIT_STATUS.PENDING_LOCK) {
      return res.status(400).json({
        message: 'Student is not currently waiting for phone lock.'
      });
    }

    const now = new Date();
    // Cancel any queued/sent LOCK commands for this student so old commands don't fire later
    await MobileDepositCommand.updateMany(
      {
        studentId: deposit.studentId,
        commandType: COMMAND_TYPE.LOCK,
        commandStatus: { $in: ACTIVE_COMMAND_STATUSES }
      },
      {
        $set: {
          commandStatus: COMMAND_STATUS.CANCELLED || 'CANCELLED',
          acknowledgedAt: now,
          acknowledgementResult: 'REMOVED_BY_MENTOR'
        }
      }
    ).catch(() => {});

    deposit.depositStatus = DEPOSIT_STATUS.NOT_DEPOSITED;
    deposit.isKioskLocked = false;
    deposit.pendingSince = null;
    deposit.updatedAt = now;
    await deposit.save();

    writeDepositLog({
      studentId: deposit.studentId,
      mentorId: deposit.mentorId || req.user._id,
      actorId: req.user._id,
      actorRole: req.user.role,
      deviceId: deposit.deviceId || '',
      action: 'PENDING_LOCK_REMOVED',
      result: 'READY_TO_RESCAN',
      details: `Removed from Waiting Phone Lock queue by ${req.user.name || req.user.role} — ready to scan & try again`
    });

    emitDashboardUpdate({
      studentId: deposit.studentId,
      mentorId: deposit.mentorId || req.user._id,
      action: 'PENDING_LOCK_REMOVED',
      depositStatus: deposit.depositStatus
    });

    return res.status(200).json({
      success: true,
      studentId: String(deposit.studentId),
      depositStatus: deposit.depositStatus,
      message: 'Removed from Waiting Phone Lock — student can scan and try again.'
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

module.exports = {
  getStudentMobileContext,
  syncStudentDevice,
  depositMobile,
  getStudentDepositStatus,
  getAllDeposits,
  releaseStudentDevice,
  releaseAllDevices,
  lockStudentDevice,
  bulkLockBatchDevices,
  bulkReleaseBatchDevices,
  acknowledgeDeviceCommand,
  getOfflineUnlockPin,
  unlockViaOfflinePin,
  reportTamperEvent,
  scanBarcodeForCheckIn,
  approveExceptionCheckIn,
  cancelPendingLock,
  linkStudentBarcode,
  getBarcodeStudents,
  unlinkStudentBarcode,
  issueCommandForStudent,
  issueLockCommandsForStudentsSafe,
  issueReleaseCommandsForStudentsSafe,
  reconcileExpiredEmergencyUnlocks
};
