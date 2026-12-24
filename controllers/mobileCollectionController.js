const MobileCollectionSession = require('../models/MobileCollectionSession');
const MobileCollectionRecord = require('../models/MobileCollectionRecord');
const Enrollment = require('../models/Enrollment');
const Batch = require('../models/Batch');
const Leave = require('../models/Leave');
const Attendance = require('../models/Attendance');
const CheckInAccess = require('../models/CheckInAccess');
const DailyWorkload = require('../models/DailyWorkload');
const MobileDeposit = require('../models/MobileDeposit');
const MobileDepositCommand = require('../models/MobileDepositCommand');
const Cluster = require('../models/Cluster');
const { ACTIVE_COMMAND_STATUSES } = require('../utils/mobileDepositHelper');
const User = require('../models/User');
const socketHandlers = require('../sockets/socketHandlers');
const { getISTDateStr } = require('../utils/checkinEligibility');
const { isWfhOnlyStudentToday, resumeStudentCheckInForLock } = require('../utils/mobileCheckInSync');
const { isSundayIST } = require('../utils/workloadBonusHelper');
const { buildClusterKey, normalizeIdStr, resolveClusterTier, isBatchMentorOrAdmin } = require('../utils/clusterHelper');
const { buildFestivalDateSet, resolveStudentEffectiveDailyWorkload } = require('../utils/workloadPayload');
const {
  MOBILE_STATUS,
  CLEARED_STATUSES,
  hasCompletedInitialMobileClearance,
  normalizeRollNumber,
  generateNonce,
  generateSessionCode,
  extractTokenFromQrInput,
  signDynamicQrToken,
  verifyDynamicQrToken,
  rotateSessionNonceIfDue,
  canStudentScanQr,
  evaluateMobileCheckInRestriction,
  computeMobileCollectionCounts,
  applyCheckInHoldToAttendance,
  resumeHeldAttendanceTimer
} = require('../utils/mobileCollectionHelper');

const buildClientOrigin = (req) => {
  const origin = req.headers.origin;
  if (origin) return origin.replace(/\/$/, '');
  if (req.headers.referer) {
    try {
      return new URL(req.headers.referer).origin;
    } catch {
      // ignore invalid referer
    }
  }
  const configured = process.env.FRONTEND_URL || process.env.CLIENT_URL;
  if (configured) return configured.replace(/\/$/, '');
  const host = req.get('host') || 'localhost:5173';
  const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = fwdProto || req.protocol || 'http';
  if (host.includes('localhost:3000')) {
    return `${proto}://localhost:5173`;
  }
  return `${proto}://${host}`;
};

const buildSessionQrPayload = (session, req) => {
  if (!session) return null;
  const intervalSec = Math.max(15, Number(session.rotationIntervalSeconds || 300));
  const rotatedMs = session.qrRotatedAt ? new Date(session.qrRotatedAt).getTime() : Date.now();
  // Give 2 rotation cycles + 15s grace so camera capture right near a tick remains valid
  const ttlMs = (intervalSec * 2 + 15) * 1000;

  const { token, payload } = signDynamicQrToken({
    batchId: session.batchId,
    dateStr: session.dateStr,
    nonce: session.currentTokenNonce,
    issuedAtMs: rotatedMs,
    ttlMs
  });

  const scanUrl = `${buildClientOrigin(req)}/student/mobile-scan?t=${encodeURIComponent(token)}`;
  return {
    token,
    scanUrl,
    issuedAt: new Date(payload.iat).toISOString(),
    expiresAt: new Date(payload.exp).toISOString(),
    nextRotateAt: new Date(rotatedMs + intervalSec * 1000).toISOString(),
    rotationIntervalSeconds: intervalSec
  };
};

const getActorSnapshot = (user, req) => ({
  actorId: user?._id || null,
  actorName: user?.name || 'System',
  actorRole: user?.role || '',
  ipAddress: req?.ip || req?.headers?.['x-forwarded-for'] || ''
});

/**
 * Ensures an approved CheckInAccess ('on-site') exists when physical mobile deposit is confirmed
 * or Admin approves Mobile Not Brought (respecting Leave, DailyWorkload, and Cluster B scaling).
 */
const enableDailyCheckInForClearedStudent = async ({
  studentId,
  batchId,
  dateStr,
  actorUser,
  session
}) => {
  if (session && session.autoEnableCheckInOnConfirm === false) {
    return { enabled: false, reason: 'autoEnableCheckInOnConfirm disabled by mentor' };
  }

  // Do not enable On-Site check-in if student has an approved leave today
  const approvedLeave = await Leave.findOne({
    studentId,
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

  if (approvedLeave) {
    return { enabled: false, reason: 'Student is on approved leave today.' };
  }

  const existing = await CheckInAccess.findOne({ studentId, batchId, dateStr });

  const [batch, enrollment, clusters] = await Promise.all([
    Batch.findById(batchId).select('onsiteMinHours onsiteMaxHours wfhMinHours wfhMaxHours festivalDates').lean(),
    Enrollment.findOne({ studentId, batchId, status: 'approved' })
      .populate('clusterId', 'name color workloadType isDeleted')
      .lean(),
    Cluster.find({ batchId, isDeleted: false }).select('_id name workloadType').lean()
  ]);

  const cDoc = enrollment?.clusterId && typeof enrollment.clusterId === 'object' && !enrollment.clusterId.isDeleted
    ? enrollment.clusterId
    : null;
  const studentTier = resolveClusterTier(cDoc || enrollment?.clusterNameSnapshot || '');
  const clusterA = clusters.find(c => resolveClusterTier(c) === 'A') || null;
  const studentClusterKey = buildClusterKey(cDoc?._id || enrollment?.clusterId);

  let sourceDw = null;
  if (studentTier === 'B' && clusterA?._id) {
    sourceDw = await DailyWorkload.findOne({ batchId, clusterKey: buildClusterKey(clusterA._id), dateStr }).lean();
  }
  if (!sourceDw && studentClusterKey !== 'batch') {
    sourceDw = await DailyWorkload.findOne({ batchId, clusterKey: studentClusterKey, dateStr }).lean();
  }
  if (!sourceDw) {
    sourceDw = await DailyWorkload.findOne({ batchId, clusterKey: 'batch', dateStr }).lean();
  }

  const baseDw = sourceDw || {
    onsiteAllocated: true,
    onsiteMinHours: batch?.onsiteMinHours ?? 4,
    onsiteMaxHours: batch?.onsiteMaxHours ?? 10,
    wfhAllocated: false,
    wfhMinHours: batch?.wfhMinHours ?? 4,
    wfhMaxHours: batch?.wfhMaxHours ?? 10
  };

  const festivalDateSet = buildFestivalDateSet(batch?.festivalDates || []);
  const effectivePolicy = resolveStudentEffectiveDailyWorkload({
    baseWorkload: baseDw,
    enrollment,
    clusterTier: cDoc?.workloadType || '',
    dateStr,
    festivalDateSet
  }) || baseDw;

  // Mobile collection grants Check-In access ONLY for On-Site workload — WFH never needs mobile deposit
  if (effectivePolicy.holidayExempt) {
    return { enabled: false, reason: 'Student has festival/Sunday holiday exemption today.' };
  }
  if (!effectivePolicy.onsiteAllocated && effectivePolicy.wfhAllocated) {
    return { enabled: false, reason: 'WFH-only schedule today — mobile deposit check-in grant skipped.' };
  }

  const onsiteMin = Number(effectivePolicy.onsiteMinHours ?? baseDw.onsiteMinHours ?? batch?.onsiteMinHours ?? 4);
  const onsiteMax = Number(effectivePolicy.onsiteMaxHours ?? baseDw.onsiteMaxHours ?? batch?.onsiteMaxHours ?? 10);
  const wfhMin = Number(effectivePolicy.wfhMinHours ?? baseDw.wfhMinHours ?? batch?.wfhMinHours ?? 4);
  const wfhMax = Number(effectivePolicy.wfhMaxHours ?? baseDw.wfhMaxHours ?? batch?.wfhMaxHours ?? 10);

  let created = existing;
  if (created) {
    let changed = false;
    if (created.accessType !== 'on-site') {
      created.accessType = 'on-site';
      changed = true;
    }
    if (!created.onsiteAllocated) {
      created.onsiteAllocated = true;
      changed = true;
    }
    if (!created.workHours || created.workHours !== onsiteMin) {
      created.workHours = onsiteMin;
      created.minHours = onsiteMin;
      created.maxHours = onsiteMax;
      changed = true;
    }
    if (!created.onsiteMinHours) {
      created.onsiteMinHours = onsiteMin;
      created.onsiteMaxHours = onsiteMax;
      changed = true;
    }
    if (actorUser?._id && !created.grantedBy) {
      created.grantedBy = actorUser._id;
      changed = true;
    }
    if (changed) {
      await created.save();
    }
  } else {
    created = await CheckInAccess.findOneAndUpdate(
      { studentId, batchId, dateStr },
      {
        $setOnInsert: {
          studentId,
          batchId,
          dateStr,
          accessType: 'on-site',
          workHours: onsiteMin,
          minHours: onsiteMin,
          maxHours: onsiteMax,
          onsiteAllocated: true,
          onsiteMinHours: onsiteMin,
          onsiteMaxHours: onsiteMax,
          wfhAllocated: Boolean(effectivePolicy.wfhAllocated),
          wfhMinHours: wfhMin,
          wfhMaxHours: wfhMax,
          clusterId: cDoc?._id || enrollment?.clusterId || null,
          clusterNameSnapshot: cDoc?.name || enrollment?.clusterNameSnapshot || '',
          grantedBy: actorUser?._id || null
        }
      },
      { upsert: true, returnDocument: 'after' }
    );
  }

  try {
    await DailyWorkload.findOneAndUpdate(
      { batchId, clusterKey: studentClusterKey, dateStr },
      {
        $setOnInsert: {
          batchId,
          clusterId: studentClusterKey === 'batch' ? null : studentClusterKey,
          clusterKey: studentClusterKey,
          dateStr,
          onsiteAllocated: true,
          onsiteMinHours: onsiteMin,
          onsiteMaxHours: onsiteMax,
          wfhMinHours: wfhMin,
          wfhMaxHours: wfhMax,
          updatedBy: actorUser?._id || null
        },
        $addToSet: { activatedStudentIds: studentId }
      },
      { upsert: true }
    );
  } catch (err) {
    // Non-fatal if workload lock or index variance occurs
  }

  return { enabled: true, existing: false, access: created };
};

/**
 * Revokes On-Site CheckInAccess for any batch student who has NOT yet submitted/cleared their mobile today,
 * ensuring ONLY students with confirmed mobile deposit (or Admin-approved Not Brought) hold On-Site access.
 */
const revokeUnsubmittedOnsiteCheckInAccess = async ({ batchId, dateStr }) => {
  if (!batchId || !dateStr) return 0;
  const clearedRecords = await MobileCollectionRecord.find({
    batchId,
    dateStr,
    $or: [
      { status: { $in: Array.from(CLEARED_STATUSES) } },
      { initialCheckInGranted: true },
      { depositCount: { $gte: 1 } }
    ]
  }).select('studentId').lean();

  const clearedIds = clearedRecords.map(r => r.studentId).filter(Boolean);
  const delRes = await CheckInAccess.deleteMany({
    batchId,
    dateStr,
    accessType: 'on-site',
    ...(clearedIds.length > 0 ? { studentId: { $nin: clearedIds } } : {})
  });
  return delRes?.deletedCount || 0;
};

const emitMobileUpdate = (batchId, studentIds = [], eventPayload = {}) => {
  try {
    if (batchId) {
      socketHandlers.emitToBatch(batchId, 'mobile-collection-updated', { batchId, ...eventPayload });
      if (eventPayload.action === 'session_updated' || eventPayload.action === 'session_toggled') {
        socketHandlers.emitToBatch(batchId, 'checkin-access-updated', { batchId, ...eventPayload });
      }
    }
    for (const sId of studentIds) {
      socketHandlers.emitToUser(sId, 'mobile-collection-updated', { batchId, ...eventPayload });
      socketHandlers.emitToUser(sId, 'checkin-access-updated', { batchId, ...eventPayload });
      if (eventPayload.holdChanged || eventPayload.timerResumed) {
        socketHandlers.emitToUser(sId, 'attendance-updated', { batchId, ...eventPayload });
      }
    }
  } catch {
    // Non-fatal socket emit
  }
};

// @desc    Generate or regenerate today's dynamic QR code session for a batch
// @route   POST /api/mobile-collection/session/generate
// @access  Private (Mentor/Admin)
const generateDailySession = async (req, res) => {
  try {
    const {
      batchId,
      rotationIntervalSeconds,
      isEnforced,
      autoEnableCheckInOnConfirm,
      note,
      regenerate
    } = req.body;

    if (!batchId) {
      return res.status(400).json({ message: 'batchId is required.' });
    }

    const batch = await Batch.findById(batchId).select('_id batchName mentorId mentors requireMobileCollection');
    if (!batch) {
      return res.status(404).json({ message: 'Batch not found.' });
    }

    if (!isBatchMentorOrAdmin(req.user, batch)) {
      return res.status(403).json({ message: 'Not authorized to manage mobile collection for this batch.' });
    }

    const dateStr = getISTDateStr();
    const actor = getActorSnapshot(req.user, req);
    let session = await MobileCollectionSession.findOne({ batchId, dateStr });
    const parsedInterval = rotationIntervalSeconds !== undefined
      ? Math.min(1800, Math.max(15, Number(rotationIntervalSeconds) || 300))
      : undefined;

    if (!session) {
      session = await MobileCollectionSession.create({
        batchId,
        dateStr,
        sessionCode: generateSessionCode(),
        currentTokenNonce: generateNonce(16),
        previousTokenNonce: '',
        qrRotatedAt: new Date(),
        rotationIntervalSeconds: parsedInterval || 300,
        isActive: true,
        isEnforced: isEnforced !== undefined ? Boolean(isEnforced) : true,
        autoEnableCheckInOnConfirm: autoEnableCheckInOnConfirm !== undefined ? Boolean(autoEnableCheckInOnConfirm) : true,
        note: note ? String(note).trim() : '',
        createdBy: req.user._id,
        lastRotatedBy: req.user._id,
        auditLogs: [{
          action: 'SESSION_CREATED',
          actorId: actor.actorId,
          actorName: actor.actorName,
          actorRole: actor.actorRole,
          details: `Daily mobile collection QR initialized for ${dateStr}`
        }]
      });
    } else {
      const shouldRotate = regenerate !== false;
      if (shouldRotate) {
        rotateSessionNonceIfDue(session, Date.now(), true);
        session.lastRotatedBy = req.user._id;
      }
      session.isActive = true;
      session.closedAt = null;
      session.closedBy = null;
      if (parsedInterval !== undefined) session.rotationIntervalSeconds = parsedInterval;
      if (isEnforced !== undefined) session.isEnforced = Boolean(isEnforced);
      if (autoEnableCheckInOnConfirm !== undefined) session.autoEnableCheckInOnConfirm = Boolean(autoEnableCheckInOnConfirm);
      if (note !== undefined) session.note = String(note).trim();

      session.auditLogs.push({
        action: shouldRotate ? 'QR_ROTATED' : 'SESSION_UPDATED',
        actorId: actor.actorId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        details: shouldRotate ? 'Dynamic QR token regenerated' : 'Session settings updated'
      });
      await session.save();
    }

    if (session.isEnforced !== false) {
      if (!batch.requireMobileCollection) {
        batch.requireMobileCollection = true;
        await batch.save();
      }
      await revokeUnsubmittedOnsiteCheckInAccess({ batchId, dateStr });
    }

    const qr = buildSessionQrPayload(session, req);
    emitMobileUpdate(batchId, [], { action: 'session_updated', dateStr });

    res.status(200).json({
      session,
      qr,
      batch: {
        _id: batch._id,
        batchName: batch.batchName,
        requireMobileCollection: Boolean(batch.requireMobileCollection)
      }
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get live Mobile Collection dashboard (QR + live counts + student roster & statuses)
// @route   GET /api/mobile-collection/session/live
// @access  Private (Mentor/Admin)
const getLiveSessionDashboard = async (req, res) => {
  try {
    const { batchId, dateStr: reqDateStr } = req.query;
    if (!batchId) {
      return res.status(400).json({ message: 'batchId is required.' });
    }

    const batch = await Batch.findById(batchId).select('_id batchName mentorId mentors requireMobileCollection');
    if (!batch) {
      return res.status(404).json({ message: 'Batch not found.' });
    }

    if (!isBatchMentorOrAdmin(req.user, batch)) {
      return res.status(403).json({ message: 'Not authorized to view mobile collection for this batch.' });
    }

    const todayDateStr = getISTDateStr();
    const dateStr = reqDateStr || todayDateStr;
    const isToday = dateStr === todayDateStr;

    let session = await MobileCollectionSession.findOne({ batchId, dateStr });
    if (session) {
      const hasExplicitRotationSetting = (session.auditLogs || []).some(
        l => l.action === 'SESSION_SETTINGS_UPDATED' && String(l.details || '').includes('rotationInterval=')
      );
      let dirty = false;
      if (session.rotationIntervalSeconds === 30 && !hasExplicitRotationSetting) {
        session.rotationIntervalSeconds = 300;
        session.qrRotatedAt = new Date();
        dirty = true;
      }
      if (isToday && session.isActive) {
        const rotated = rotateSessionNonceIfDue(session, Date.now(), false);
        if (rotated) dirty = true;
      }
      if (dirty) {
        await session.save();
      }
    }

    const [enrollments, records, attendances, checkInAccesses, leaves] = await Promise.all([
      Enrollment.find({ batchId, status: 'approved' })
        .populate('studentId', 'name email rollNumber profileImage phone')
        .populate('clusterId', 'name color workloadType isDeleted')
        .lean(),
      MobileCollectionRecord.find({ batchId, dateStr })
        .populate('confirmedBy', 'name role')
        .populate('adminReviewedBy', 'name role')
        .populate('returnedBy', 'name role')
        .populate('depositCycles.confirmedBy', 'name role')
        .populate('depositCycles.releasedBy', 'name role')
        .lean(),
      Attendance.find({ dateStr }).select('studentId status isActive accessType checkInTime').lean(),
      CheckInAccess.find({ batchId, dateStr }).select('studentId accessType').lean(),
      Leave.find({
        status: 'approved',
        $or: [
          { startDate: dateStr },
          { leaveType: 'multiple_days', startDate: { $lte: dateStr }, endDate: { $gte: dateStr } }
        ]
      }).select('studentId reason').lean()
    ]);

    const recordMap = new Map();
    records.forEach(r => {
      if (r?.studentId) recordMap.set(r.studentId.toString(), r);
    });

    const attMap = new Map();
    attendances.forEach(a => {
      if (a?.studentId) attMap.set(a.studentId.toString(), a);
    });

    const accessMap = new Map();
    checkInAccesses.forEach(ac => {
      if (ac?.studentId) accessMap.set(ac.studentId.toString(), ac);
    });

    const leaveMap = new Map();
    leaves.forEach(l => {
      if (l?.studentId) leaveMap.set(l.studentId.toString(), l);
    });

    const students = enrollments
      .filter(e => e.studentId && e.studentId._id)
      .map(e => {
        const s = e.studentId;
        const sId = s._id.toString();
        const rec = recordMap.get(sId) || null;
        const att = attMap.get(sId) || null;
        const acc = accessMap.get(sId) || null;
        const leave = leaveMap.get(sId) || null;
        const clusterObj = e.clusterId && typeof e.clusterId === 'object' && !e.clusterId.isDeleted ? e.clusterId : null;

        return {
          studentId: s._id,
          name: s.name || 'Student',
          email: s.email || '',
          rollNumber: s.rollNumber || '',
          profileImage: s.profileImage || '',
          clusterName: clusterObj?.name || e.clusterNameSnapshot || '',
          clusterColor: clusterObj?.color || 'indigo',
          record: rec,
          status: rec?.status || 'not_scanned',
          attendanceStatus: att?.status || null,
          isCheckedInActive: Boolean(att?.isActive),
          accessType: acc?.accessType || null,
          hasCheckInAccess: Boolean(acc),
          onApprovedLeave: Boolean(leave),
          leaveReason: leave?.reason || ''
        };
      })
      .sort((a, b) => {
        const rank = (st) => {
          if (st === MOBILE_STATUS.AWAITING_DEPOSIT) return 0;
          if (st === MOBILE_STATUS.RELEASED_FOR_BREAK) return 1;
          if (st === MOBILE_STATUS.NOT_BROUGHT_PENDING) return 2;
          if (st === MOBILE_STATUS.DEPOSITED) return 3;
          if (st === MOBILE_STATUS.NOT_BROUGHT_APPROVED) return 4;
          if (st === MOBILE_STATUS.NOT_BROUGHT_REJECTED) return 5;
          return 6;
        };
        const diff = rank(a.status) - rank(b.status);
        if (diff !== 0) return diff;
        return (a.rollNumber || a.name || '').localeCompare(b.rollNumber || b.name || '');
      });

    const counts = computeMobileCollectionCounts({
      totalStudents: students.length,
      records
    });

    const qr = (session && isToday) ? buildSessionQrPayload(session, req) : null;

    res.status(200).json({
      dateStr,
      isToday,
      batch: {
        _id: batch._id,
        batchName: batch.batchName,
        requireMobileCollection: Boolean(batch.requireMobileCollection)
      },
      session: session || null,
      qr,
      counts,
      students
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Toggle daily QR session settings or batch-level enforcement
// @route   PATCH /api/mobile-collection/session/:id/toggle
// @access  Private (Mentor/Admin)
const updateSessionSettings = async (req, res) => {
  try {
    const { id } = req.params;
    const session = await MobileCollectionSession.findById(id);
    if (!session) {
      return res.status(404).json({ message: 'Mobile collection session not found.' });
    }

    const batch = await Batch.findById(session.batchId).select('_id mentorId mentors requireMobileCollection');
    if (!batch || !isBatchMentorOrAdmin(req.user, batch)) {
      return res.status(403).json({ message: 'Not authorized to update this mobile collection session.' });
    }

    const {
      isActive,
      isEnforced,
      autoEnableCheckInOnConfirm,
      rotationIntervalSeconds,
      requireMobileCollection
    } = req.body;

    const changes = [];
    if (isActive !== undefined) {
      session.isActive = Boolean(isActive);
      if (!session.isActive) {
        session.closedAt = new Date();
        session.closedBy = req.user._id;
      } else {
        session.closedAt = null;
        session.closedBy = null;
      }
      changes.push(`isActive=${session.isActive}`);
    }
    if (isEnforced !== undefined) {
      session.isEnforced = Boolean(isEnforced);
      changes.push(`isEnforced=${session.isEnforced}`);
    }
    if (autoEnableCheckInOnConfirm !== undefined) {
      session.autoEnableCheckInOnConfirm = Boolean(autoEnableCheckInOnConfirm);
      changes.push(`autoEnableCheckIn=${session.autoEnableCheckInOnConfirm}`);
    }
    if (rotationIntervalSeconds !== undefined) {
      const nextInterval = Math.min(1800, Math.max(15, Number(rotationIntervalSeconds) || 300));
      if (session.rotationIntervalSeconds !== nextInterval) {
        session.rotationIntervalSeconds = nextInterval;
        session.qrRotatedAt = new Date();
      }
      changes.push(`rotationInterval=${session.rotationIntervalSeconds}s`);
    }

    if (requireMobileCollection !== undefined) {
      batch.requireMobileCollection = Boolean(requireMobileCollection);
      await batch.save();
      changes.push(`batchRequireMobile=${batch.requireMobileCollection}`);
    }

    const actor = getActorSnapshot(req.user, req);
    session.auditLogs.push({
      action: 'SESSION_SETTINGS_UPDATED',
      actorId: actor.actorId,
      actorName: actor.actorName,
      actorRole: actor.actorRole,
      details: changes.join(', ') || 'Settings updated'
    });
    await session.save();

    if (session.isEnforced !== false) {
      await revokeUnsubmittedOnsiteCheckInAccess({ batchId: session.batchId, dateStr: session.dateStr });
    }

    const qr = buildSessionQrPayload(session, req);
    emitMobileUpdate(session.batchId, [], { action: 'session_toggled', dateStr: session.dateStr });

    res.status(200).json({
      session,
      qr,
      requireMobileCollection: Boolean(batch.requireMobileCollection)
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Toggle batch-wide daily morning mobile collection enforcement even before QR generation
// @route   PATCH /api/mobile-collection/batch/:batchId/enforce
// @access  Private (Mentor/Admin)
const updateBatchMobileEnforcement = async (req, res) => {
  try {
    const { batchId } = req.params;
    const { requireMobileCollection } = req.body;
    const batch = await Batch.findById(batchId).select('_id batchName mentorId mentors requireMobileCollection');
    if (!batch) {
      return res.status(404).json({ message: 'Batch not found.' });
    }
    if (!isBatchMentorOrAdmin(req.user, batch)) {
      return res.status(403).json({ message: 'Not authorized to update mobile policy for this batch.' });
    }

    const nextRequired = requireMobileCollection !== undefined ? Boolean(requireMobileCollection) : !batch.requireMobileCollection;
    batch.requireMobileCollection = nextRequired;
    await batch.save();

    const dateStr = getISTDateStr();
    const session = await MobileCollectionSession.findOne({ batchId, dateStr });
    if (session) {
      session.isEnforced = nextRequired;
      const actor = getActorSnapshot(req.user, req);
      session.auditLogs.push({
        action: 'BATCH_ENFORCEMENT_UPDATED',
        actorId: actor.actorId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        details: `Batch requireMobileCollection=${nextRequired}`
      });
      await session.save();
    }

    if (nextRequired) {
      await revokeUnsubmittedOnsiteCheckInAccess({ batchId, dateStr });
    }

    emitMobileUpdate(batchId, [], { action: 'session_toggled', dateStr });
    res.status(200).json({
      batchId: batch._id,
      requireMobileCollection: Boolean(batch.requireMobileCollection),
      session
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const upsertAwaitingDepositRecord = async ({
  studentUser,
  batchId,
  enrollment,
  sessionId = null,
  dateStr,
  nonce = '',
  deviceTag = '',
  initialAction = 'QR_SCANNED',
  redepositAction = 'QR_SCANNED_REDEPOSIT',
  initialNote = 'Student scanned live QR code — awaiting physical submission at front bench',
  redepositNoteBuilder,
  ipAddress = ''
}) => {
  const existing = await MobileCollectionRecord.findOne({
    studentId: studentUser._id,
    batchId,
    dateStr
  });

  const scanCheck = canStudentScanQr(existing);
  if (!scanCheck.allowed) {
    return { allowed: false, scanCheck, record: existing };
  }

  const now = new Date();
  const cObj = enrollment?.clusterId && typeof enrollment.clusterId === 'object' && !enrollment.clusterId.isDeleted
    ? enrollment.clusterId
    : null;

  let record = existing;
  if (!record) {
    record = await MobileCollectionRecord.create({
      studentId: studentUser._id,
      batchId,
      sessionId,
      dateStr,
      clusterId: cObj?._id || enrollment?.clusterId || null,
      clusterNameSnapshot: cObj?.name || enrollment?.clusterNameSnapshot || '',
      status: MOBILE_STATUS.AWAITING_DEPOSIT,
      depositCount: 0,
      scannedAt: now,
      scannedNonce: nonce,
      scanCount: 1,
      deviceTag: deviceTag ? String(deviceTag).trim().slice(0, 60) : '',
      auditLogs: [{
        action: initialAction,
        fromStatus: '',
        toStatus: MOBILE_STATUS.AWAITING_DEPOSIT,
        actorId: studentUser._id,
        actorName: studentUser.name,
        actorRole: studentUser.role || 'student',
        note: initialNote,
        ipAddress,
        timestamp: now
      }]
    });
  } else {
    const prevStatus = record.status;
    const isRedeposit = prevStatus === MOBILE_STATUS.RELEASED_FOR_BREAK || Boolean(record.initialCheckInGranted) || (record.depositCount || 0) >= 1;
    const nextRound = (record.depositCount || 0) + 1;
    record.status = MOBILE_STATUS.AWAITING_DEPOSIT;
    if (sessionId) record.sessionId = sessionId;
    record.scannedAt = now;
    if (nonce) record.scannedNonce = nonce;
    record.scanCount = (record.scanCount || 0) + 1;
    record.returnedAt = null;
    record.returnedBy = null;
    if (deviceTag) record.deviceTag = String(deviceTag).trim().slice(0, 60);
    record.auditLogs.push({
      action: isRedeposit ? redepositAction : initialAction,
      fromStatus: prevStatus,
      toStatus: MOBILE_STATUS.AWAITING_DEPOSIT,
      actorId: studentUser._id,
      actorName: studentUser.name,
      actorRole: studentUser.role || 'student',
      note: isRedeposit
        ? (redepositNoteBuilder ? redepositNoteBuilder(nextRound) : `Round #${nextRound} re-deposit submitted — awaiting physical confirmation`)
        : initialNote,
      ipAddress,
      timestamp: now
    });
    await record.save();
  }

  emitMobileUpdate(batchId, [studentUser._id], {
    action: 'qr_scanned',
    studentId: studentUser._id,
    status: record.status,
    dateStr
  });

  return { allowed: true, record };
};

// @desc    Student submits mobile directly from the React Native App -> sets status to Awaiting Deposit
// @route   POST /api/mobile-collection/app-submit
// @access  Private (Student)
const appSubmitMobile = async (req, res) => {
  try {
    if (req.user.role !== 'student') {
      return res.status(403).json({ message: 'Only student accounts can submit mobile deposits.' });
    }

    const { deviceTag, deviceModel } = req.body || {};
    const dateStr = getISTDateStr();

    const myEnrollments = await Enrollment.find({ studentId: req.user._id, status: 'approved' })
      .populate('batchId', 'batchName status requireMobileCollection')
      .populate('clusterId', 'name isDeleted')
      .lean();

    const activeEnrollments = myEnrollments.filter(e => e.batchId && e.batchId.status === 'Active');
    const primaryEnrollment = activeEnrollments[0] || myEnrollments[0] || null;
    const primaryBatch = primaryEnrollment?.batchId || null;

    if (!primaryBatch) {
      return res.status(403).json({ message: 'You do not have an approved active batch enrollment.' });
    }

    const session = await MobileCollectionSession.findOne({ batchId: primaryBatch._id, dateStr }).lean();
    if (session && session.isActive === false) {
      return res.status(400).json({ message: 'Today\'s Mobile Collection session is currently paused by Mentor/Admin.' });
    }
    if (!session && !primaryBatch.requireMobileCollection) {
      return res.status(400).json({ message: 'Daily Mobile Collection is not active for your batch today.' });
    }

    const tagText = String(deviceTag || deviceModel || '').trim().slice(0, 60);
    const actorIp = req?.ip || req?.headers?.['x-forwarded-for'] || '';
    const outcome = await upsertAwaitingDepositRecord({
      studentUser: req.user,
      batchId: primaryBatch._id,
      enrollment: primaryEnrollment,
      sessionId: session?._id || null,
      dateStr,
      nonce: 'mobile-app',
      deviceTag: tagText,
      initialAction: 'APP_MOBILE_SUBMITTED',
      redepositAction: 'APP_REDEPOSIT_SUBMITTED',
      initialNote: 'Submitted from SRSMS Mobile App — auto-confirmed (On-Site automation)',
      redepositNoteBuilder: (nextRound) => `Round #${nextRound} post-break re-deposit submitted via SRSMS Mobile App — auto-confirmed`,
      ipAddress: actorIp
    });

    if (!outcome.allowed) {
      return res.status(409).json({
        message: outcome.scanCheck.message,
        code: outcome.scanCheck.code,
        record: outcome.record
      });
    }

    // Auto-confirm deposit & auto-start/resume On-Site Check-In (strictly leaves WFH untouched!)
    const isWfhOnly = await isWfhOnlyStudentToday({ studentId: req.user._id, batchId: primaryBatch._id, dateStr });
    let finalRecord = outcome.record;
    if (!isWfhOnly) {
      try {
        const now = new Date();
        const syncRes = await resumeStudentCheckInForLock({
          studentId: req.user._id,
          batchId: primaryBatch._id,
          actorUser: req.user,
          reason: 'Mobile App deposit — auto-confirmed & On-Site Check-In started/resumed',
          autoStartTimer: true,
          now
        });
        const refreshed = await MobileCollectionRecord.findById(outcome.record._id);
        if (refreshed) finalRecord = refreshed;
        emitMobileUpdate(primaryBatch._id, [req.user._id], {
          action: 'deposit_confirmed',
          studentId: req.user._id,
          status: finalRecord.status,
          autoConfirmed: true,
          dateStr
        });
        return res.status(200).json({
          message: syncRes?.autoStarted
            ? 'Mobile deposit confirmed & On-Site Check-In started automatically!'
            : 'Mobile re-deposited & On-Site Check-In resumed automatically!',
          autoConfirmed: true,
          checkInStarted: Boolean(syncRes?.autoStarted || syncRes?.resumed),
          roundNumber: Math.max(1, Number(finalRecord.depositCount || 1)),
          record: finalRecord
        });
      } catch {}
    }

    const roundNum = Math.max(1, Number(finalRecord.depositCount || 1));
    res.status(200).json({
      message: isWfhOnly
        ? 'WFH student today — On-Site mobile lock skipped.'
        : 'Mobile deposit recorded automatically!',
      autoConfirmed: !isWfhOnly,
      roundNumber: roundNum,
      record: finalRecord
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ message: 'Duplicate submit blocked: Daily record already exists for today.' });
    }
    res.status(500).json({ message: error.message });
  }
};

// @desc    Student scans daily dynamic QR code -> sets status to Awaiting Deposit
// @route   POST /api/mobile-collection/scan
// @access  Private (Student)
const scanDailyQrCode = async (req, res) => {
  try {
    if (req.user.role !== 'student') {
      return res.status(403).json({ message: 'Only student accounts can scan mobile collection QR codes.' });
    }

    const { qrData, token, deviceTag } = req.body;
    const rawInput = qrData || token || '';
    if (!rawInput) {
      return res.status(400).json({ message: 'QR token or scan payload is required.' });
    }

    const dateStr = getISTDateStr();
    // Look up active session for today across student's approved batches
    const myEnrollments = await Enrollment.find({ studentId: req.user._id, status: 'approved' })
      .populate('batchId', 'batchName status')
      .populate('clusterId', 'name isDeleted')
      .lean();

    const activeEnrollments = myEnrollments.filter(e => e.batchId && e.batchId.status === 'Active');
    const candidateEnrollments = activeEnrollments.length > 0 ? activeEnrollments : myEnrollments;
    const batchIds = candidateEnrollments.map(e => e.batchId?._id || e.batchId).filter(Boolean);

    if (batchIds.length === 0) {
      return res.status(403).json({ message: 'You do not have an approved batch enrollment.' });
    }

    const sessions = await MobileCollectionSession.find({ batchId: { $in: batchIds }, dateStr });
    if (sessions.length === 0) {
      return res.status(404).json({ message: 'No active Daily Mobile Collection session found for your batch today.' });
    }

    let matchedSession = null;
    let verificationResult = null;
    for (const s of sessions) {
      const check = verifyDynamicQrToken({
        rawInput,
        session: s,
        todayDateStr: dateStr,
        nowMs: Date.now()
      });
      if (check.valid) {
        matchedSession = s;
        verificationResult = check;
        break;
      }
      if (!verificationResult) {
        verificationResult = check;
      }
    }

    if (!matchedSession || !verificationResult?.valid) {
      return res.status(400).json({
        message: verificationResult?.reason || 'Invalid or expired QR code.'
      });
    }

    const batchId = matchedSession.batchId;
    const matchedEnrollment = candidateEnrollments.find(
      e => normalizeIdStr(e.batchId) === normalizeIdStr(batchId)
    );
    if (!matchedEnrollment) {
      return res.status(403).json({ message: 'You are not enrolled in the batch for this QR code.' });
    }

    const existing = await MobileCollectionRecord.findOne({
      studentId: req.user._id,
      batchId,
      dateStr
    });

    const scanCheck = canStudentScanQr(existing);
    if (!scanCheck.allowed) {
      return res.status(409).json({
        message: scanCheck.message,
        code: scanCheck.code,
        record: existing
      });
    }

    const actor = getActorSnapshot(req.user, req);
    const now = new Date();
    const cObj = matchedEnrollment.clusterId && typeof matchedEnrollment.clusterId === 'object' && !matchedEnrollment.clusterId.isDeleted
      ? matchedEnrollment.clusterId
      : null;

    let record = existing;
    if (!record) {
      record = await MobileCollectionRecord.create({
        studentId: req.user._id,
        batchId,
        sessionId: matchedSession._id,
        dateStr,
        clusterId: cObj?._id || matchedEnrollment.clusterId || null,
        clusterNameSnapshot: cObj?.name || matchedEnrollment.clusterNameSnapshot || '',
        status: MOBILE_STATUS.AWAITING_DEPOSIT,
        depositCount: 0,
        scannedAt: now,
        scannedNonce: verificationResult.payload.n,
        scanCount: 1,
        deviceTag: deviceTag ? String(deviceTag).trim().slice(0, 60) : '',
        auditLogs: [{
          action: 'QR_SCANNED',
          fromStatus: '',
          toStatus: MOBILE_STATUS.AWAITING_DEPOSIT,
          actorId: actor.actorId,
          actorName: actor.actorName,
          actorRole: actor.actorRole,
          note: 'Student scanned live QR code — awaiting physical submission at front bench',
          ipAddress: actor.ipAddress,
          timestamp: now
        }]
      });
    } else {
      const prevStatus = record.status;
      const isRedeposit = prevStatus === MOBILE_STATUS.RELEASED_FOR_BREAK || Boolean(record.initialCheckInGranted) || (record.depositCount || 0) >= 1;
      const nextRound = (record.depositCount || 0) + 1;
      record.status = MOBILE_STATUS.AWAITING_DEPOSIT;
      record.sessionId = matchedSession._id;
      record.scannedAt = now;
      record.scannedNonce = verificationResult.payload.n;
      record.scanCount = (record.scanCount || 0) + 1;
      record.returnedAt = null;
      record.returnedBy = null;
      if (deviceTag) record.deviceTag = String(deviceTag).trim().slice(0, 60);
      record.auditLogs.push({
        action: isRedeposit ? 'QR_SCANNED_REDEPOSIT' : 'QR_SCANNED',
        fromStatus: prevStatus,
        toStatus: MOBILE_STATUS.AWAITING_DEPOSIT,
        actorId: actor.actorId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        note: isRedeposit
          ? `Round #${nextRound} re-deposit QR scanned after lunch/break — awaiting physical confirmation (workload continues)`
          : 'Student scanned live QR code after previous status — awaiting physical submission at front bench',
        ipAddress: actor.ipAddress,
        timestamp: now
      });
      await record.save();
    }

    emitMobileUpdate(batchId, [req.user._id], {
      action: 'qr_scanned',
      studentId: req.user._id,
      status: record.status,
      dateStr
    });

    // AUTO-CONFIRM & AUTO-START On-Site Check-In (no mentor confirmation needed; WFH strictly untouched!)
    const isWfhOnly = await isWfhOnlyStudentToday({ studentId: req.user._id, batchId, dateStr });
    if (!isWfhOnly) {
      try {
        const syncRes = await resumeStudentCheckInForLock({
          studentId: req.user._id,
          batchId,
          actorUser: req.user,
          reason: 'QR scanned — auto-confirmed & On-Site Check-In started/resumed',
          autoStartTimer: true,
          now
        });
        const refreshed = await MobileCollectionRecord.findById(record._id);
        if (refreshed) record = refreshed;
        emitMobileUpdate(batchId, [req.user._id], {
          action: 'deposit_confirmed',
          studentId: req.user._id,
          status: record.status,
          autoConfirmed: true,
          dateStr
        });
        return res.status(200).json({
          message: syncRes?.autoStarted
            ? 'Mobile submitted & On-Site Check-In started automatically!'
            : 'Mobile re-deposited & On-Site Check-In resumed automatically!',
          autoConfirmed: true,
          checkInStarted: Boolean(syncRes?.autoStarted || syncRes?.resumed),
          record
        });
      } catch {}
    }

    const roundNum = (record.depositCount || 0) + 1;
    res.status(200).json({
      message: roundNum > 1
        ? `Round #${roundNum} re-deposit QR verified! Hand over your mobile at the front bench (your morning On-Site workload continues).`
        : 'QR verified! Status set to Awaiting Deposit. Hand over your mobile physically at the front bench for Mentor/Admin confirmation.',
      record
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ message: 'Duplicate scan blocked: Daily record already exists for today.' });
    }
    res.status(500).json({ message: error.message });
  }
};

// @desc    Student submits "Mobile Not Brought" request requiring Admin approval for check-in
// @route   POST /api/mobile-collection/not-brought
// @access  Private (Student)
const submitNotBroughtRequest = async (req, res) => {
  try {
    if (req.user.role !== 'student') {
      return res.status(403).json({ message: 'Only students can submit Mobile Not Brought requests.' });
    }

    const { batchId: reqBatchId, reason } = req.body;
    const trimmedReason = String(reason || '').trim();
    if (trimmedReason.length < 5) {
      return res.status(400).json({ message: 'Please provide a clear reason (at least 5 characters) why mobile was not brought.' });
    }

    const myEnrollments = await Enrollment.find({ studentId: req.user._id, status: 'approved' })
      .populate('batchId', 'batchName status')
      .populate('clusterId', 'name isDeleted')
      .lean();

    const activeEnrollments = myEnrollments.filter(e => e.batchId && e.batchId.status === 'Active');
    const matchedEnrollment = reqBatchId
      ? myEnrollments.find(e => normalizeIdStr(e.batchId) === normalizeIdStr(reqBatchId))
      : (activeEnrollments[0] || myEnrollments[0]);

    if (!matchedEnrollment || !matchedEnrollment.batchId) {
      return res.status(403).json({ message: 'No approved batch enrollment found.' });
    }

    const batchId = matchedEnrollment.batchId._id || matchedEnrollment.batchId;
    const dateStr = getISTDateStr();
    const existing = await MobileCollectionRecord.findOne({ studentId: req.user._id, batchId, dateStr });

    if (existing) {
      if (existing.status === MOBILE_STATUS.DEPOSITED) {
        return res.status(409).json({ message: 'Your mobile is already confirmed as Deposited today.' });
      }
      if (existing.status === MOBILE_STATUS.RELEASED_FOR_BREAK || (existing.depositCount || 0) >= 1) {
        return res.status(409).json({ message: 'You already deposited your mobile earlier today and it was released for lunch/break. Please scan the QR code again to re-deposit.' });
      }
      if (existing.status === MOBILE_STATUS.AWAITING_DEPOSIT) {
        return res.status(409).json({ message: 'You already scanned today\'s QR (Awaiting Deposit). Hand over your mobile at the front bench.' });
      }
      if (existing.status === MOBILE_STATUS.NOT_BROUGHT_APPROVED) {
        return res.status(409).json({ message: 'Your Mobile Not Brought request is already approved by Admin.' });
      }
      if (existing.status === MOBILE_STATUS.NOT_BROUGHT_PENDING) {
        return res.status(409).json({ message: 'Your Mobile Not Brought request is already pending Admin approval.' });
      }
    }

    const session = await MobileCollectionSession.findOne({ batchId, dateStr }).select('_id').lean();
    const actor = getActorSnapshot(req.user, req);
    const now = new Date();
    const cObj = matchedEnrollment.clusterId && typeof matchedEnrollment.clusterId === 'object' && !matchedEnrollment.clusterId.isDeleted
      ? matchedEnrollment.clusterId
      : null;

    let record = existing;
    if (!record) {
      record = await MobileCollectionRecord.create({
        studentId: req.user._id,
        batchId,
        sessionId: session?._id || null,
        dateStr,
        clusterId: cObj?._id || matchedEnrollment.clusterId || null,
        clusterNameSnapshot: cObj?.name || matchedEnrollment.clusterNameSnapshot || '',
        status: MOBILE_STATUS.NOT_BROUGHT_PENDING,
        notBroughtReason: trimmedReason,
        notBroughtRequestedAt: now,
        auditLogs: [{
          action: 'NOT_BROUGHT_REQUESTED',
          fromStatus: '',
          toStatus: MOBILE_STATUS.NOT_BROUGHT_PENDING,
          actorId: actor.actorId,
          actorName: actor.actorName,
          actorRole: actor.actorRole,
          note: trimmedReason,
          ipAddress: actor.ipAddress,
          timestamp: now
        }]
      });
    } else {
      const prevStatus = record.status;
      record.status = MOBILE_STATUS.NOT_BROUGHT_PENDING;
      record.sessionId = session?._id || record.sessionId;
      record.notBroughtReason = trimmedReason;
      record.notBroughtRequestedAt = now;
      record.adminReviewedAt = null;
      record.adminReviewedBy = null;
      record.adminReviewNote = '';
      record.auditLogs.push({
        action: 'NOT_BROUGHT_REQUESTED',
        fromStatus: prevStatus,
        toStatus: MOBILE_STATUS.NOT_BROUGHT_PENDING,
        actorId: actor.actorId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        note: trimmedReason,
        ipAddress: actor.ipAddress,
        timestamp: now
      });
      await record.save();
    }

    emitMobileUpdate(batchId, [req.user._id], {
      action: 'not_brought_requested',
      studentId: req.user._id,
      status: record.status,
      dateStr
    });

    res.status(200).json({
      message: 'Mobile Not Brought request submitted. Admin approval is required before check-in.',
      record
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Student cancels unreviewed "Mobile Not Brought" request (e.g., found phone and wants to scan QR)
// @route   DELETE /api/mobile-collection/not-brought/cancel
// @access  Private (Student)
const cancelNotBroughtRequest = async (req, res) => {
  try {
    if (req.user.role !== 'student') {
      return res.status(403).json({ message: 'Student access required.' });
    }
    const dateStr = getISTDateStr();
    const record = await MobileCollectionRecord.findOne({
      studentId: req.user._id,
      dateStr,
      status: MOBILE_STATUS.NOT_BROUGHT_PENDING
    });

    if (!record) {
      return res.status(404).json({ message: 'No pending Mobile Not Brought request found for today.' });
    }

    const batchId = record.batchId;
    await MobileCollectionRecord.deleteOne({ _id: record._id, status: MOBILE_STATUS.NOT_BROUGHT_PENDING });

    emitMobileUpdate(batchId, [req.user._id], { action: 'not_brought_cancelled', dateStr });
    res.status(200).json({ message: 'Pending Mobile Not Brought request cancelled. You can now scan today\'s QR code.' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Mentor/Admin confirms physical mobile submission at the front bench (single or bulk)
// @route   POST /api/mobile-collection/confirm-deposit
// @access  Private (Mentor/Admin ONLY — students strictly blocked)
const confirmPhysicalDeposit = async (req, res) => {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'mentor') {
      return res.status(403).json({ message: 'Unauthorized: Only Mentor or Admin can confirm physical mobile submission.' });
    }

    const { recordId, batchId: reqBatchId, studentId, studentIds, deviceTag, note, pin } = req.body;
    if (pin !== undefined && pin !== null && pin !== '' && String(pin).trim() !== '0610') {
      return res.status(403).json({ message: 'Invalid confirmation PIN.' });
    }
    const dateStr = getISTDateStr();
    const actor = getActorSnapshot(req.user, req);
    const now = new Date();

    let targetRecords = [];

    if (recordId) {
      const rec = await MobileCollectionRecord.findById(recordId);
      if (!rec) {
        return res.status(404).json({ message: 'Collection record not found.' });
      }
      targetRecords = [rec];
    } else if (reqBatchId && (studentId || (Array.isArray(studentIds) && studentIds.length > 0))) {
      const ids = Array.isArray(studentIds) && studentIds.length > 0 ? studentIds : [studentId];
      const existingList = await MobileCollectionRecord.find({
        batchId: reqBatchId,
        dateStr,
        studentId: { $in: ids }
      });
      const existingBySid = new Map(existingList.map(r => [r.studentId.toString(), r]));
      for (const sId of ids) {
        const rec = existingBySid.get(sId.toString());
        if (rec) {
          targetRecords.push(rec);
        } else {
          // Physical front-bench walk-up confirmation fallback
          const created = await MobileCollectionRecord.create({
            studentId: sId,
            batchId: reqBatchId,
            dateStr,
            status: MOBILE_STATUS.AWAITING_DEPOSIT,
            scannedAt: null,
            scanCount: 0
          });
          targetRecords.push(created);
        }
      }
    } else {
      return res.status(400).json({ message: 'recordId or (batchId and studentId/studentIds) is required.' });
    }

    if (targetRecords.length === 0) {
      return res.status(404).json({ message: 'No matching student mobile records found.' });
    }

    const resolvedBatchId = reqBatchId || targetRecords[0].batchId;
    const batch = await Batch.findById(resolvedBatchId).select('_id mentorId mentors');
    if (!batch || !isBatchMentorOrAdmin(req.user, batch)) {
      return res.status(403).json({ message: 'Not authorized to confirm deposits for this batch.' });
    }

    const session = await MobileCollectionSession.findOne({ batchId: resolvedBatchId, dateStr }).lean();
    const confirmedList = [];
    const affectedStudentIds = [];
    let initialCheckInGrantedCount = 0;
    let redepositCount = 0;
    let resumedTimerCount = 0;

    for (const rec of targetRecords) {
      if (rec.batchId.toString() !== resolvedBatchId.toString()) continue;
      const prevStatus = rec.status;
      const wasHeld = Boolean(rec.checkInOnHold);
      const shouldResumeTimer = Boolean(rec.checkInHoldWasActive);
      let timerResumedNow = false;
      let checkInRes = { enabled: false, continuedExisting: false };

      if (prevStatus !== MOBILE_STATUS.DEPOSITED || wasHeld) {
        const nextCycleNumber = prevStatus === MOBILE_STATUS.DEPOSITED
          ? Math.max(1, Number(rec.depositCount || 1))
          : (Number(rec.depositCount || 0)) + 1;
        const existingAccess = await CheckInAccess.findOne({
          studentId: rec.studentId,
          batchId: rec.batchId,
          dateStr: rec.dateStr
        })
          .select('accessType')
          .lean();
        // Always ensure initial On-Site Check-In access exists if missing (and never break Hold continuation)
        const shouldGrantInitialCheckIn = !rec.initialCheckInGranted || !existingAccess || existingAccess.accessType !== 'on-site';
        const isWalkUpAfterBreak = prevStatus === MOBILE_STATUS.RELEASED_FOR_BREAK;
        const cycleScannedAt = isWalkUpAfterBreak ? null : (rec.scannedAt || null);

        rec.status = MOBILE_STATUS.DEPOSITED;
        if (isWalkUpAfterBreak) {
          rec.scannedAt = null;
        }
        rec.confirmedAt = now;
        rec.confirmedBy = req.user._id;
        rec.returnedAt = null;
        rec.returnedBy = null;
        rec.depositCount = nextCycleNumber;
        rec.checkInOnHold = false;
        rec.checkInHoldAt = null;
        rec.checkInHoldBy = null;
        rec.checkInHoldReason = '';
        if (!rec.initialConfirmedAt) {
          rec.initialConfirmedAt = now;
        }
        if (deviceTag !== undefined && String(deviceTag).trim()) {
          rec.deviceTag = String(deviceTag).trim().slice(0, 60);
        }

        if (shouldGrantInitialCheckIn) {
          checkInRes = await enableDailyCheckInForClearedStudent({
            studentId: rec.studentId,
            batchId: rec.batchId,
            dateStr: rec.dateStr,
            actorUser: req.user,
            session
          });
          if (checkInRes.enabled) {
            rec.initialCheckInGranted = true;
            initialCheckInGrantedCount += 1;
          }
        }
        if (!checkInRes.enabled && nextCycleNumber >= 2) {
          if (prevStatus !== MOBILE_STATUS.DEPOSITED) {
            redepositCount += 1;
          }
          checkInRes = {
            enabled: false,
            continuedExisting: true,
            reason: `Round #${nextCycleNumber} re-deposit: continuing existing On-Site workload from hold/pause.`
          };
        }

        // Automatically resume held On-Site Attendance timer from exact paused duration (Hold continuation)
        const attDoc = await Attendance.findOne({ studentId: rec.studentId, dateStr: rec.dateStr });
        const hasPriorTimerSession = Boolean(
          shouldResumeTimer ||
          attDoc?.checkInTime ||
          Number(attDoc?.onsiteDurationSeconds || 0) > 0
        );
        if (attDoc && attDoc.accessType !== 'wfh' && (shouldResumeTimer || attDoc.isOnHold)) {
          if (!attDoc.isActive && hasPriorTimerSession) {
            const resObj = resumeHeldAttendanceTimer(attDoc, { now });
            timerResumedNow = Boolean(resObj.resumed);
            if (timerResumedNow) resumedTimerCount += 1;
          } else if (attDoc.isOnHold) {
            attDoc.isOnHold = false;
            attDoc.holdReason = '';
            attDoc.holdStartedAt = null;
          }
          await attDoc.save();
          try {
            require('./analyticsController').invalidateStudentAnalyticsCache(rec.studentId);
          } catch {}
        }
        rec.checkInHoldWasActive = false;

        if (prevStatus !== MOBILE_STATUS.DEPOSITED) {
          rec.depositCycles.push({
            cycleNumber: nextCycleNumber,
            scannedAt: cycleScannedAt,
            confirmedAt: now,
            confirmedBy: req.user._id,
            deviceTag: rec.deviceTag || '',
            checkInGranted: Boolean(checkInRes.enabled)
          });
        }

        rec.auditLogs.push({
          action: shouldGrantInitialCheckIn
            ? 'PHYSICAL_DEPOSIT_CONFIRMED'
            : (timerResumedNow ? 'REDEPOSIT_CONFIRMED_TIMER_RESUMED' : 'REDEPOSIT_CONFIRMED'),
          fromStatus: prevStatus,
          toStatus: MOBILE_STATUS.DEPOSITED,
          actorId: actor.actorId,
          actorName: actor.actorName,
          actorRole: actor.actorRole,
          note: note
            ? String(note).trim()
            : shouldGrantInitialCheckIn
              ? 'Morning deposit #1 confirmed at front bench — initial On-Site check-in enabled'
              : timerResumedNow
                ? `Re-deposit #${nextCycleNumber} confirmed — On-Site timer resumed from hold`
                : `Post-lunch re-deposit #${nextCycleNumber} confirmed at front bench — existing On-Site workload continues`,
          ipAddress: actor.ipAddress,
          timestamp: now
        });
        await rec.save();
      } else {
        // Legacy idempotent safety: only grant if never granted on initial deposit #1
        const isFirstDeposit = !rec.initialCheckInGranted && Number(rec.depositCount || 0) <= 1;
        if (isFirstDeposit) {
          checkInRes = await enableDailyCheckInForClearedStudent({
            studentId: rec.studentId,
            batchId: rec.batchId,
            dateStr: rec.dateStr,
            actorUser: req.user,
            session
          });
          if (checkInRes.enabled) {
            rec.initialCheckInGranted = true;
            if (!rec.depositCount) rec.depositCount = 1;
            await rec.save();
            initialCheckInGrantedCount += 1;
          }
        }
      }

      confirmedList.push({
        record: rec,
        checkInEnabled: Boolean(checkInRes.enabled),
        continuedExistingWorkload: Boolean(checkInRes.continuedExisting),
        timerResumed: timerResumedNow
      });
      affectedStudentIds.push(rec.studentId);
    }

    emitMobileUpdate(resolvedBatchId, affectedStudentIds, {
      action: 'deposit_confirmed',
      dateStr,
      holdChanged: true,
      timerResumed: resumedTimerCount > 0
    });
    try {
      const { issueLockCommandsForStudentsSafe } = require('./mobileDepositController');
      await issueLockCommandsForStudentsSafe(affectedStudentIds, req.user);
    } catch {}

    const summaryParts = [];
    if (initialCheckInGrantedCount > 0) summaryParts.push(`${initialCheckInGrantedCount} initial On-Site check-in(s) enabled`);
    if (resumedTimerCount > 0) summaryParts.push(`${resumedTimerCount} On-Site timer(s) resumed from Hold`);
    if (redepositCount > 0 && resumedTimerCount === 0) summaryParts.push(`${redepositCount} post-lunch re-deposit(s) confirmed (workload continues)`);

    res.status(200).json({
      message: summaryParts.length > 0
        ? `Confirmed deposit for ${confirmedList.length} student(s): ${summaryParts.join('; ')}.`
        : `Confirmed physical mobile deposit for ${confirmedList.length} student(s).`,
      confirmedCount: confirmedList.length,
      initialCheckInGrantedCount,
      redepositCount,
      results: confirmedList
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Admin-only approval/rejection of "Mobile Not Brought" check-in exception
// @route   PUT /api/mobile-collection/not-brought/:id/review
// @access  Private (Admin ONLY — Mentors and Students receive 403)
const reviewNotBroughtRequest = async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Admin approval required: Only Admins can approve or reject Mobile Not Brought check-in requests.' });
    }

    const { id } = req.params;
    const { decision, note } = req.body;
    if (!['approve', 'reject'].includes(decision)) {
      return res.status(400).json({ message: 'Invalid decision. Must be approve or reject.' });
    }

    const record = await MobileCollectionRecord.findById(id);
    if (!record) {
      return res.status(404).json({ message: 'Mobile collection record not found.' });
    }

    const prevStatus = record.status;
    if (prevStatus === MOBILE_STATUS.DEPOSITED) {
      return res.status(400).json({ message: 'Student has already physically deposited their mobile.' });
    }

    const now = new Date();
    const actor = getActorSnapshot(req.user, req);
    const nextStatus = decision === 'approve'
      ? MOBILE_STATUS.NOT_BROUGHT_APPROVED
      : MOBILE_STATUS.NOT_BROUGHT_REJECTED;

    record.status = nextStatus;
    record.adminReviewedAt = now;
    record.adminReviewedBy = req.user._id;
    record.adminReviewNote = note ? String(note).trim() : '';

    let checkInRes = { enabled: false };
    if (decision === 'approve' && !record.initialCheckInGranted) {
      const session = await MobileCollectionSession.findOne({
        batchId: record.batchId,
        dateStr: record.dateStr
      }).lean();
      checkInRes = await enableDailyCheckInForClearedStudent({
        studentId: record.studentId,
        batchId: record.batchId,
        dateStr: record.dateStr,
        actorUser: req.user,
        session
      });
      if (checkInRes.enabled) {
        record.initialCheckInGranted = true;
      }
    }

    record.auditLogs.push({
      action: decision === 'approve' ? 'NOT_BROUGHT_APPROVED' : 'NOT_BROUGHT_REJECTED',
      fromStatus: prevStatus,
      toStatus: nextStatus,
      actorId: actor.actorId,
      actorName: actor.actorName,
      actorRole: actor.actorRole,
      note: record.adminReviewNote || (decision === 'approve' ? 'Approved by Admin for check-in' : 'Rejected by Admin'),
      ipAddress: actor.ipAddress,
      timestamp: now
    });
    await record.save();

    emitMobileUpdate(record.batchId, [record.studentId], {
      action: decision === 'approve' ? 'not_brought_approved' : 'not_brought_rejected',
      status: nextStatus,
      dateStr: record.dateStr
    });

    res.status(200).json({
      message: decision === 'approve'
        ? 'Mobile Not Brought approved. Student check-in has been enabled.'
        : 'Mobile Not Brought request rejected.',
      record,
      checkInEnabled: Boolean(checkInRes.enabled)
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Mentor/Admin releases deposited phones for lunch/break (re-deposit required) OR marks final return
// @route   POST /api/mobile-collection/mark-returned (also POST /api/mobile-collection/release)
// @access  Private (Mentor/Admin)
const markMobilesReturned = async (req, res) => {
  try {
    const {
      recordIds,
      batchId,
      mode = 'final_return', // 'lunch_break' | 'final_return'
      releaseAllDeposited = false,
      holdCheckIn,
      note,
      pin
    } = req.body;
    // Default break releases to holdCheckIn = true so On-Site timers always pause (WFH untouched)
    const effectiveHoldCheckIn = holdCheckIn !== undefined ? Boolean(holdCheckIn) : mode === 'lunch_break';

    if (pin !== undefined && pin !== null && pin !== '' && String(pin).trim() !== '0610') {
      return res.status(403).json({ message: 'Invalid confirmation PIN.' });
    }

    const isLunchRelease = mode === 'lunch_break';
    const shouldHoldCheckIn = Boolean(effectiveHoldCheckIn || isLunchRelease);
    const dateStr = getISTDateStr();

    let records = [];
    if (Array.isArray(recordIds) && recordIds.length > 0) {
      records = await MobileCollectionRecord.find({
        _id: { $in: recordIds },
        status: MOBILE_STATUS.DEPOSITED
      });
    } else if ((isLunchRelease || releaseAllDeposited) && batchId) {
      records = await MobileCollectionRecord.find({
        batchId,
        dateStr,
        status: MOBILE_STATUS.DEPOSITED
      });
    } else {
      return res.status(400).json({ message: 'recordIds array or batchId (for batch release) is required.' });
    }

    if (records.length === 0) {
      return res.status(404).json({ message: 'No currently Deposited mobiles found to release.' });
    }

    const targetBatchId = batchId || records[0].batchId;
    const batch = await Batch.findById(targetBatchId).select('_id mentorId mentors');
    if (!batch || !isBatchMentorOrAdmin(req.user, batch)) {
      return res.status(403).json({ message: 'Not authorized to release or return mobiles for this batch.' });
    }

    const now = new Date();
    const actor = getActorSnapshot(req.user, req);
    const affectedStudentIds = [];
    let heldCount = 0;
    let pausedTimersCount = 0;
    const defaultNote = shouldHoldCheckIn
      ? 'Mobiles released & On-Site check-in placed on Hold (timer stopped until mobile re-deposit)'
      : isLunchRelease
        ? 'Mobiles released for lunch break — students must scan QR & re-deposit upon return (On-Site workload continues)'
        : 'Mobile physically returned to student after class';

    const targetStudentIdsForHold = shouldHoldCheckIn
      ? records.filter((r) => r.batchId.toString() === targetBatchId.toString()).map((r) => r.studentId)
      : [];
    const attendanceDocsForHold = targetStudentIdsForHold.length > 0
      ? await Attendance.find({ studentId: { $in: targetStudentIdsForHold }, dateStr })
      : [];
    const attendanceByStudentId = new Map(attendanceDocsForHold.map((a) => [String(a.studentId), a]));

    for (const rec of records) {
      if (rec.batchId.toString() !== targetBatchId.toString()) continue;
      if (!isLunchRelease && !shouldHoldCheckIn && rec.returnedAt) continue;

      let pausedThisStudentTimer = false;
      if (shouldHoldCheckIn) {
        const attDoc = attendanceByStudentId.get(String(rec.studentId));
        if (attDoc && attDoc.accessType !== 'wfh') {
          const holdRes = applyCheckInHoldToAttendance(attDoc, {
            reason: note ? String(note).trim() : 'Mobile released — Check-In on Hold',
            now
          });
          pausedThisStudentTimer = Boolean(holdRes.pausedActiveTimer);
          if (pausedThisStudentTimer) pausedTimersCount += 1;
          await attDoc.save();
          try {
            require('./analyticsController').invalidateStudentAnalyticsCache(rec.studentId);
          } catch {}
        }
        rec.checkInOnHold = true;
        rec.checkInHoldAt = now;
        rec.checkInHoldBy = req.user._id;
        rec.checkInHoldWasActive = pausedThisStudentTimer;
        rec.checkInHoldReason = note ? String(note).trim() : 'Mobile released — On-Site timer stopped until re-deposit';
        heldCount += 1;
      }

      const prevCycles = Array.isArray(rec.depositCycles) ? rec.depositCycles : [];
      if (prevCycles.length === 0) {
        // Backfill morning cycle 1 for records created before depositCycles existed
        rec.depositCycles.push({
          cycleNumber: Math.max(1, Number(rec.depositCount || 0)),
          scannedAt: rec.scannedAt || null,
          confirmedAt: rec.confirmedAt || now,
          confirmedBy: rec.confirmedBy || null,
          deviceTag: rec.deviceTag || '',
          releasedAt: now,
          releasedBy: req.user._id,
          releaseReason: note ? String(note).trim() : (isLunchRelease ? 'Lunch Break' : 'Mobile Hold Release'),
          checkInGranted: true,
          heldCheckIn: shouldHoldCheckIn
        });
      } else {
        const lastCycle = rec.depositCycles[rec.depositCycles.length - 1];
        if (!lastCycle.releasedAt) {
          lastCycle.releasedAt = now;
          lastCycle.releasedBy = req.user._id;
          lastCycle.releaseReason = note ? String(note).trim() : (isLunchRelease ? 'Lunch Break' : 'Mobile Hold Release');
          lastCycle.heldCheckIn = shouldHoldCheckIn;
        }
      }

      if (!rec.depositCount || rec.depositCount < 1) {
        rec.depositCount = 1;
      }
      rec.initialCheckInGranted = true;
      rec.returnedAt = now;
      rec.returnedBy = req.user._id;

      if (isLunchRelease || shouldHoldCheckIn) {
        // Move to released_for_break so student can re-scan/re-submit mobile to resume timer or continue
        rec.status = MOBILE_STATUS.RELEASED_FOR_BREAK;
      }

      rec.auditLogs.push({
        action: shouldHoldCheckIn
          ? 'MOBILE_RELEASED_CHECKIN_ON_HOLD'
          : isLunchRelease
            ? 'MOBILE_RELEASED_FOR_LUNCH'
            : 'MOBILE_RETURNED',
        fromStatus: MOBILE_STATUS.DEPOSITED,
        toStatus: rec.status,
        actorId: actor.actorId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        note: note ? String(note).trim() : defaultNote,
        ipAddress: actor.ipAddress,
        timestamp: now
      });
      await rec.save();
      affectedStudentIds.push(rec.studentId);
    }

    emitMobileUpdate(targetBatchId, affectedStudentIds, {
      action: shouldHoldCheckIn
        ? 'mobile_released_checkin_hold'
        : isLunchRelease
          ? 'mobile_released_for_lunch'
          : 'mobile_returned',
      holdChanged: shouldHoldCheckIn,
      dateStr
    });
    try {
      const { issueReleaseCommandsForStudentsSafe } = require('./mobileDepositController');
      await issueReleaseCommandsForStudentsSafe(affectedStudentIds, req.user);
    } catch {}
    res.status(200).json({
      message: shouldHoldCheckIn
        ? `Released ${affectedStudentIds.length} mobile(s) & placed On-Site check-in on Hold (${pausedTimersCount} active timer(s) paused until mobile is re-deposited).`
        : isLunchRelease
          ? `Released ${affectedStudentIds.length} mobile(s) for lunch/break. Existing On-Site check-ins continue; students can re-scan QR on return.`
          : `Marked ${affectedStudentIds.length} mobile(s) as returned.`,
      mode,
      holdCheckIn: shouldHoldCheckIn,
      heldCount,
      pausedTimersCount,
      returnedCount: affectedStudentIds.length
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Mentor/Admin fetches historical Daily Mobile Collection records & audit logs
// @route   GET /api/mobile-collection/history
// @access  Private (Mentor/Admin)
const getCollectionHistory = async (req, res) => {
  try {
    const { batchId, startDate, endDate, status, search } = req.query;
    const query = {};

    if (batchId) {
      const batch = await Batch.findById(batchId).select('_id mentorId mentors');
      if (!batch || !isBatchMentorOrAdmin(req.user, batch)) {
        return res.status(403).json({ message: 'Not authorized to view history for this batch.' });
      }
      query.batchId = batchId;
    } else if (req.user.role === 'mentor') {
      const mentorBatches = await Batch.find({
        $or: [{ mentorId: req.user._id }, { mentors: req.user._id }]
      }).select('_id').lean();
      query.batchId = { $in: mentorBatches.map(b => b._id) };
    }

    if (startDate || endDate) {
      query.dateStr = {};
      if (startDate) query.dateStr.$gte = String(startDate);
      if (endDate) query.dateStr.$lte = String(endDate);
    }
    if (status && status !== 'all') {
      query.status = status;
    }

    const [records, sessions] = await Promise.all([
      MobileCollectionRecord.find(query)
        .populate('studentId', 'name rollNumber email profileImage')
        .populate('batchId', 'batchName')
        .populate('confirmedBy', 'name role')
        .populate('adminReviewedBy', 'name role')
        .populate('returnedBy', 'name role')
        .populate('depositCycles.confirmedBy', 'name role')
        .populate('depositCycles.releasedBy', 'name role')
        .sort({ dateStr: -1, updatedAt: -1 })
        .limit(1000)
        .lean(),
      MobileCollectionSession.find({
        ...(query.batchId ? { batchId: query.batchId } : {}),
        ...(query.dateStr ? { dateStr: query.dateStr } : {})
      })
        .populate('batchId', 'batchName')
        .populate('createdBy', 'name role')
        .sort({ dateStr: -1 })
        .limit(90)
        .lean()
    ]);

    const q = String(search || '').trim().toLowerCase();
    const filteredRecords = q
      ? records.filter(r =>
          (r.studentId?.name || '').toLowerCase().includes(q) ||
          (r.studentId?.rollNumber || '').toLowerCase().includes(q) ||
          (r.deviceTag || '').toLowerCase().includes(q)
        )
      : records;

    res.status(200).json({
      records: filteredRecords,
      sessions
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Student gets their today Mobile Collection status, active session info, & personal history
// @route   GET /api/mobile-collection/my-status
// @access  Private (Student)
const getMyMobileCollectionStatus = async (req, res) => {
  try {
    const dateStr = getISTDateStr();
    const myEnrollments = await Enrollment.find({ studentId: req.user._id, status: 'approved' })
      .populate('batchId', 'batchName status requireMobileCollection checkInTime checkOutTime')
      .populate('clusterId', 'name color workloadType isDeleted')
      .lean();

    const activeEnrollments = myEnrollments.filter(e => e.batchId && e.batchId.status === 'Active');
    const primaryEnrollment = activeEnrollments[0] || myEnrollments[0] || null;
    const primaryBatch = primaryEnrollment?.batchId || null;

    if (!primaryBatch) {
      return res.status(200).json({
        dateStr,
        hasBatch: false,
        session: null,
        record: null,
        restriction: { allowed: true, enforced: false, status: 'none', message: '' },
        history: []
      });
    }

    const batchId = primaryBatch._id;
    const { startDate, endDate, limit: rawLimit } = req.query || {};
    const historyQuery = { studentId: req.user._id, batchId };
    if (startDate || endDate) {
      historyQuery.dateStr = {};
      if (startDate) historyQuery.dateStr.$gte = String(startDate);
      if (endDate) historyQuery.dateStr.$lte = String(endDate);
    }
    const historyLimit = Math.min(365, Math.max(1, Number(rawLimit) || 60));

    const [session, record, checkInAccess, history, clusters, batchMeta, kioskDeposit, pendingCommands] = await Promise.all([
      MobileCollectionSession.findOne({ batchId, dateStr })
        .select('dateStr sessionCode isActive isEnforced autoEnableCheckInOnConfirm note createdAt qrRotatedAt')
        .lean(),
      MobileCollectionRecord.findOne({ studentId: req.user._id, batchId, dateStr })
        .populate('confirmedBy', 'name role')
        .populate('adminReviewedBy', 'name role')
        .populate('returnedBy', 'name role')
        .populate('depositCycles.confirmedBy', 'name role')
        .populate('depositCycles.releasedBy', 'name role')
        .lean(),
      CheckInAccess.findOne({ studentId: req.user._id, batchId, dateStr }).select('accessType').lean(),
      MobileCollectionRecord.find(historyQuery)
        .sort({ dateStr: -1 })
        .limit(historyLimit)
        .populate('confirmedBy', 'name role')
        .populate('adminReviewedBy', 'name role')
        .populate('returnedBy', 'name role')
        .populate('depositCycles.confirmedBy', 'name role')
        .populate('depositCycles.releasedBy', 'name role')
        .lean(),
      Cluster.find({ batchId, isDeleted: false }).select('_id name workloadType').lean(),
      Batch.findById(batchId).select('onsiteAllocated wfhAllocated festivalDates').lean(),
      MobileDeposit.findOne({ studentId: req.user._id })
        .select('deviceId depositStatus isKioskLocked emergencyUnlockUntil emergencyPinEpoch')
        .lean(),
      MobileDepositCommand.find({
        studentId: req.user._id,
        commandStatus: { $in: ACTIVE_COMMAND_STATUSES },
        expiresAt: { $gt: new Date() }
      })
        .sort({ createdAt: 1 })
        .lean()
    ]);

    let resolvedAccessMode = checkInAccess?.accessType || null;
    if (!resolvedAccessMode) {
      const cObj = primaryEnrollment?.clusterId && typeof primaryEnrollment.clusterId === 'object' && !primaryEnrollment.clusterId.isDeleted
        ? primaryEnrollment.clusterId
        : null;
      const tier = resolveClusterTier(cObj || primaryEnrollment?.clusterNameSnapshot || '');
      const clusterA = clusters.find(c => resolveClusterTier(c) === 'A') || null;
      const cKey = buildClusterKey(cObj?._id || primaryEnrollment?.clusterId);
      let dw = null;
      if (tier === 'B' && clusterA?._id) {
        dw = await DailyWorkload.findOne({ batchId, clusterKey: buildClusterKey(clusterA._id), dateStr }).lean();
      }
      if (!dw && cKey !== 'batch') {
        dw = await DailyWorkload.findOne({ batchId, clusterKey: cKey, dateStr }).lean();
      }
      if (!dw) {
        dw = await DailyWorkload.findOne({ batchId, clusterKey: 'batch', dateStr }).lean();
      }
      if (dw) {
        const effDw = resolveStudentEffectiveDailyWorkload({
          baseWorkload: dw,
          enrollment: primaryEnrollment,
          clusterTier: cObj?.workloadType || '',
          dateStr,
          festivalDateSet: buildFestivalDateSet(batchMeta?.festivalDates || [])
        }) || dw;
        if (!effDw.onsiteAllocated && effDw.wfhAllocated) {
          resolvedAccessMode = 'wfh';
        }
      }
    }

    const isSundayToday = isSundayIST(dateStr);
    if (isSundayToday) {
      resolvedAccessMode = 'wfh';
    }

    const restriction = evaluateMobileCheckInRestriction({
      batch: primaryBatch,
      session,
      record,
      accessType: resolvedAccessMode || 'on-site',
      isTempAccessWithoutCheckIn: Boolean(req.user.tempAccessWithoutCheckIn),
      dateStr,
      isSunday: isSundayToday
    });

    res.status(200).json({
      dateStr,
      hasBatch: true,
      isSundaySpecial: isSundayToday,
      batch: {
        _id: primaryBatch._id,
        batchName: primaryBatch.batchName,
        requireMobileCollection: Boolean(primaryBatch.requireMobileCollection)
      },
      session: session || null,
      record: record || null,
      kioskDeposit: kioskDeposit || null,
      pendingCommands: pendingCommands || [],
      accessType: resolvedAccessMode,
      restriction,
      history
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const findMatchingSessionForQr = async (rawInput, dateStr) => {
  const tokenStr = extractTokenFromQrInput(rawInput);
  if (!tokenStr) {
    return { session: null, check: { valid: false, reason: 'QR token is missing or invalid.' } };
  }
  const sessions = await MobileCollectionSession.find({ dateStr })
    .populate('batchId', 'batchName status')
    .lean();
  if (sessions.length === 0) {
    return { session: null, check: { valid: false, reason: `No Mobile Collection QR session is active today (${dateStr}).` } };
  }

  let firstFailure = null;
  for (const s of sessions) {
    const check = verifyDynamicQrToken({
      rawInput: tokenStr,
      session: s,
      todayDateStr: dateStr,
      nowMs: Date.now()
    });
    if (check.valid) {
      return { session: s, check };
    }
    if (!firstFailure) firstFailure = check;
  }

  return {
    session: null,
    check: firstFailure || { valid: false, reason: 'Invalid or expired QR code.' }
  };
};

// @desc    Public QR session verification (for Google Lens / phone camera landing screen)
// @route   GET /api/mobile-collection/qr-info
// @access  Public (Requires valid cryptographic dynamic QR token; exposes NO student PII)
const getQrSessionInfoPublic = async (req, res) => {
  try {
    const rawInput = req.query.t || req.query.token || '';
    const dateStr = getISTDateStr();
    const { session, check } = await findMatchingSessionForQr(rawInput, dateStr);

    if (!session || !check.valid) {
      return res.status(400).json({
        valid: false,
        dateStr,
        message: check.reason || 'Invalid or expired QR code.'
      });
    }

    res.status(200).json({
      valid: true,
      dateStr: session.dateStr,
      sessionCode: session.sessionCode,
      isActive: Boolean(session.isActive),
      batchId: session.batchId?._id || session.batchId,
      batchName: session.batchId?.batchName || 'Classroom Batch'
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Google Lens / Phone Camera QR submit using Roll Number -> marks status Awaiting Deposit
// @route   POST /api/mobile-collection/scan-by-roll
// @access  Public (Requires valid live dynamic QR token + enrolled Roll Number; never confirms deposit)
const scanQrByRollNumber = async (req, res) => {
  try {
    const { qrData, token, rollNumber, deviceTag } = req.body;
    const rawInput = qrData || token || '';
    const cleanRoll = normalizeRollNumber(rollNumber);

    if (!rawInput) {
      return res.status(400).json({ message: 'Live QR code token is required. Scan the classroom QR with Google Lens.' });
    }
    if (!cleanRoll || cleanRoll.length < 2) {
      return res.status(400).json({ message: 'Please enter a valid Roll Number.' });
    }

    const dateStr = getISTDateStr();
    const { session: matchedSession, check: verificationResult } = await findMatchingSessionForQr(rawInput, dateStr);
    if (!matchedSession || !verificationResult?.valid) {
      return res.status(400).json({
        message: verificationResult?.reason || 'Invalid or expired QR code. Scan the live QR on the classroom screen again.'
      });
    }

    const batchId = matchedSession.batchId?._id || matchedSession.batchId;
    const batchName = matchedSession.batchId?.batchName || 'Classroom Batch';
    const escapedRoll = cleanRoll.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const studentUsers = await User.find({
      role: 'student',
      rollNumber: { $regex: new RegExp(`^\\s*${escapedRoll}\\s*$`, 'i') }
    })
      .select('_id name rollNumber email')
      .lean();

    if (studentUsers.length === 0) {
      return res.status(404).json({
        message: `Roll Number "${cleanRoll}" was not found. Please check your Roll Number and try again.`
      });
    }

    const studentUserIds = studentUsers.map(u => u._id);
    const matchedEnrollment = await Enrollment.findOne({
      batchId,
      studentId: { $in: studentUserIds },
      status: 'approved'
    })
      .populate('clusterId', 'name isDeleted')
      .lean();

    if (!matchedEnrollment) {
      return res.status(403).json({
        message: `Roll Number "${cleanRoll}" is not enrolled in ${batchName}.`
      });
    }

    const studentUser = studentUsers.find(
      u => normalizeIdStr(u._id) === normalizeIdStr(matchedEnrollment.studentId)
    ) || studentUsers[0];

    const existing = await MobileCollectionRecord.findOne({
      studentId: studentUser._id,
      batchId,
      dateStr
    });

    const scanCheck = canStudentScanQr(existing);
    if (!scanCheck.allowed) {
      return res.status(409).json({
        message: scanCheck.message,
        code: scanCheck.code,
        record: existing,
        student: {
          name: studentUser.name,
          rollNumber: studentUser.rollNumber,
          batchName
        }
      });
    }

    const now = new Date();
    const actorIp = req?.ip || req?.headers?.['x-forwarded-for'] || '';
    const cObj = matchedEnrollment.clusterId && typeof matchedEnrollment.clusterId === 'object' && !matchedEnrollment.clusterId.isDeleted
      ? matchedEnrollment.clusterId
      : null;

    let record = existing;
    if (!record) {
      record = await MobileCollectionRecord.create({
        studentId: studentUser._id,
        batchId,
        sessionId: matchedSession._id,
        dateStr,
        clusterId: cObj?._id || matchedEnrollment.clusterId || null,
        clusterNameSnapshot: cObj?.name || matchedEnrollment.clusterNameSnapshot || '',
        status: MOBILE_STATUS.AWAITING_DEPOSIT,
        depositCount: 0,
        scannedAt: now,
        scannedNonce: verificationResult.payload.n,
        scanCount: 1,
        deviceTag: deviceTag ? String(deviceTag).trim().slice(0, 60) : '',
        auditLogs: [{
          action: 'QR_SCANNED_ROLL_NUMBER',
          fromStatus: '',
          toStatus: MOBILE_STATUS.AWAITING_DEPOSIT,
          actorId: studentUser._id,
          actorName: studentUser.name,
          actorRole: 'student',
          note: `Submitted via Google Lens / Roll Number (${studentUser.rollNumber}) — awaiting physical deposit at front bench`,
          ipAddress: actorIp,
          timestamp: now
        }]
      });
    } else {
      const prevStatus = record.status;
      const isRedeposit = prevStatus === MOBILE_STATUS.RELEASED_FOR_BREAK || Boolean(record.initialCheckInGranted) || (record.depositCount || 0) >= 1;
      const nextRound = (record.depositCount || 0) + 1;
      record.status = MOBILE_STATUS.AWAITING_DEPOSIT;
      record.sessionId = matchedSession._id;
      record.scannedAt = now;
      record.scannedNonce = verificationResult.payload.n;
      record.scanCount = (record.scanCount || 0) + 1;
      record.returnedAt = null;
      record.returnedBy = null;
      if (deviceTag) record.deviceTag = String(deviceTag).trim().slice(0, 60);
      record.auditLogs.push({
        action: isRedeposit ? 'QR_SCANNED_REDEPOSIT_ROLL_NUMBER' : 'QR_SCANNED_ROLL_NUMBER',
        fromStatus: prevStatus,
        toStatus: MOBILE_STATUS.AWAITING_DEPOSIT,
        actorId: studentUser._id,
        actorName: studentUser.name,
        actorRole: 'student',
        note: isRedeposit
          ? `Round #${nextRound} re-deposit via Google Lens / Roll Number (${studentUser.rollNumber}) — workload continues`
          : `Submitted via Google Lens / Roll Number (${studentUser.rollNumber}) — awaiting physical deposit at front bench`,
        ipAddress: actorIp,
        timestamp: now
      });
      await record.save();
    }

    emitMobileUpdate(batchId, [studentUser._id], {
      action: 'qr_scanned',
      studentId: studentUser._id,
      status: record.status,
      dateStr
    });

    // AUTO-CONFIRM & AUTO-START On-Site Check-In for non-app QR students (no mentor confirm needed; WFH strictly untouched!)
    const isWfhOnly = await isWfhOnlyStudentToday({ studentId: studentUser._id, batchId, dateStr });
    if (!isWfhOnly) {
      try {
        const syncRes = await resumeStudentCheckInForLock({
          studentId: studentUser._id,
          batchId,
          actorUser: studentUser,
          reason: 'QR scanned (Roll No) — auto-confirmed & On-Site Check-In started/resumed',
          autoStartTimer: true,
          now
        });
        const refreshed = await MobileCollectionRecord.findById(record._id);
        if (refreshed) record = refreshed;
        emitMobileUpdate(batchId, [studentUser._id], {
          action: 'deposit_confirmed',
          studentId: studentUser._id,
          status: record.status,
          autoConfirmed: true,
          dateStr
        });
        return res.status(200).json({
          message: syncRes?.autoStarted
            ? `Confirmed for ${studentUser.name} (${studentUser.rollNumber}) — On-Site Check-In started automatically!`
            : `Re-deposited for ${studentUser.name} (${studentUser.rollNumber}) — On-Site Check-In resumed!`,
          autoConfirmed: true,
          checkInStarted: Boolean(syncRes?.autoStarted || syncRes?.resumed),
          record,
          student: {
            name: studentUser.name,
            rollNumber: studentUser.rollNumber,
            batchName
          }
        });
      } catch {}
    }

    const roundNum = (record.depositCount || 0) + 1;
    res.status(200).json({
      message: roundNum > 1
        ? `Round #${roundNum} re-deposit scanned for ${studentUser.name} (${studentUser.rollNumber})! Hand over your mobile at the front bench (your morning On-Site workload continues).`
        : `Submitted for ${studentUser.name} (${studentUser.rollNumber})! Status is now Awaiting Deposit — please hand over your mobile at the front bench.`,
      record,
      student: {
        name: studentUser.name,
        rollNumber: studentUser.rollNumber,
        batchName
      }
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ message: 'Duplicate scan blocked: Roll Number already recorded for today.' });
    }
    res.status(500).json({ message: error.message });
  }
};

module.exports = {
  enableDailyCheckInForClearedStudent,
  generateDailySession,
  getLiveSessionDashboard,
  updateSessionSettings,
  updateBatchMobileEnforcement,
  appSubmitMobile,
  scanDailyQrCode,
  submitNotBroughtRequest,
  cancelNotBroughtRequest,
  confirmPhysicalDeposit,
  reviewNotBroughtRequest,
  markMobilesReturned,
  getCollectionHistory,
  getMyMobileCollectionStatus,
  getQrSessionInfoPublic,
  scanQrByRollNumber
};
