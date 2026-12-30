const crypto = require('crypto');
const ClassWheelState = require('../models/ClassWheelState');
const Batch = require('../models/Batch');
const Enrollment = require('../models/Enrollment');
const Attendance = require('../models/Attendance');
require('../models/Cluster');
require('../models/User');
const { emitToBatch, emitToUsers } = require('../sockets/socketHandlers');

const getTodayISTStr = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

const setNoCacheHeaders = (res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Surrogate-Control', 'no-store');
};

const makeScopeKey = (batchId, clusterId = 'all') => {
  const c = clusterId && clusterId !== 'all' ? String(clusterId) : 'all';
  return `${String(batchId)}_${c}`;
};

const verifyHostAccess = async (user, batchId) => {
  const batch = await Batch.findById(batchId).select('batchName mentorId').lean();
  if (!batch) {
    return { ok: false, status: 404, message: 'Batch not found.' };
  }
  if (user.role === 'admin') {
    return { ok: true, batch };
  }
  if (user.role === 'mentor' && String(batch.mentorId) === String(user._id)) {
    return { ok: true, batch };
  }
  return { ok: false, status: 403, message: 'You are not authorized to host a spin wheel for this batch.' };
};

const loadApprovedRoster = async (batchId, clusterId = 'all') => {
  const filter = { batchId, status: 'approved' };
  if (clusterId && clusterId !== 'all') {
    filter.clusterId = clusterId === 'unassigned' ? null : clusterId;
  }
  const enrollments = await Enrollment.find(filter)
    .populate('studentId', 'name rollNumber')
    .populate('clusterId', 'name isDeleted')
    .lean();

  const seen = new Set();
  const roster = [];
  for (const enr of enrollments) {
    const st = enr.studentId;
    if (!st || !st._id) continue;
    const sid = String(st._id);
    if (seen.has(sid)) continue;
    seen.add(sid);
    const cDoc = enr.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted ? enr.clusterId : null;
    roster.push({
      studentId: sid,
      name: (st.name || 'Student').trim(),
      rollNumber: (st.rollNumber || '').trim(),
      clusterName: cDoc ? cDoc.name : ''
    });
  }
  roster.sort((a, b) => (a.rollNumber || a.name).localeCompare(b.rollNumber || b.name));

  // Strictly include ONLY students who are actively checked in right now today (IST)
  if (roster.length === 0) return [];
  const todayStr = getTodayISTStr();
  const activeAtts = await Attendance.find({
    studentId: { $in: roster.map((r) => r.studentId) },
    dateStr: todayStr,
    isActive: true,
    isOnHold: { $ne: true },
    isLeave: { $ne: true },
    status: { $nin: ['Absent', 'absent', 'Leave', 'leave', 'Invalid'] }
  })
    .select('studentId')
    .lean();

  const checkedInSet = new Set(activeAtts.map((a) => String(a.studentId)));
  return roster.filter((r) => checkedInSet.has(r.studentId));
};

const loadAllApprovedStudentIdsInBatch = async (batchId) => {
  const enrollments = await Enrollment.find({ batchId, status: 'approved' })
    .select('studentId')
    .lean();
  return Array.from(new Set(enrollments.map((e) => String(e.studentId)).filter(Boolean)));
};

const broadcastToBatch = async (batchId, event, payload) => {
  emitToBatch(batchId, event, payload);
  try {
    const allIds = await loadAllApprovedStudentIdsInBatch(batchId);
    if (allIds.length > 0) {
      emitToUsers(allIds, event, payload);
    }
  } catch (err) {
    console.warn('[ClassWheel] broadcast fallback failed:', err.message);
  }
};

const buildPublicPayload = (state, fullRosterCount = null) => {
  const hostDurationMs = Number(state.lastSpin?.durationMs) || 5500;
  const studentExtraMs = Number(state.lastSpin?.studentExtraDurationMs) || 2000;
  return {
    sessionId: state.sessionId || '',
    batchId: String(state.batchId),
    clusterId: state.clusterId || 'all',
    batchName: state.batchName || '',
    isOpen: Boolean(state.isOpen),
    hostId: state.hostId ? String(state.hostId) : '',
    hostName: state.hostName || 'Host',
    students: state.currentStudents || [],
    totalInBatch: fullRosterCount !== null ? fullRosterCount : (state.currentStudents?.length || 0) + (state.selectedStudentIds?.length || 0),
    selectedCount: state.selectedStudentIds?.length || 0,
    recentWinners: (state.recentWinners || []).slice(0, 30),
    lastSpin: state.lastSpin?.spinId
      ? { ...state.lastSpin, durationMs: hostDurationMs, studentExtraDurationMs: studentExtraMs }
      : null,
    serverNow: Date.now()
  };
};

// @desc    Get active open class spin wheel for logged-in student (restores overlay on refresh)
// @route   GET /api/class-wheel/active
// @access  Private (Student/Any)
const getActiveWheelForStudent = async (req, res) => {
  setNoCacheHeaders(res);
  try {
    const enrollments = await Enrollment.find({ studentId: req.user._id, status: 'approved' })
      .select('batchId')
      .lean();
    const batchIds = enrollments.map((e) => e.batchId).filter(Boolean);
    if (batchIds.length === 0) {
      return res.json({ active: null });
    }

    const openState = await ClassWheelState.findOne({
      batchId: { $in: batchIds },
      isOpen: true
    })
      .sort({ updatedAt: -1 })
      .lean();

    if (!openState) {
      return res.json({ active: null });
    }

    return res.json({ active: buildPublicPayload(openState) });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Get persisted wheel state & remaining students for Admin/Mentor
// @route   GET /api/class-wheel/state/:batchId
// @access  Private (Admin/Mentor)
const getWheelState = async (req, res) => {
  setNoCacheHeaders(res);
  try {
    const { batchId } = req.params;
    const clusterId = req.query.clusterId || 'all';
    const auth = await verifyHostAccess(req.user, batchId);
    if (!auth.ok) return res.status(auth.status).json({ message: auth.message });

    const scopeKey = makeScopeKey(batchId, clusterId);
    const fullRoster = await loadApprovedRoster(batchId, clusterId);
    let state = await ClassWheelState.findOne({ scopeKey }).lean();

    const selectedSet = new Set((state?.selectedStudentIds || []).map(String));
    const remaining = fullRoster.filter((s) => !selectedSet.has(s.studentId));
    const selectedList = fullRoster.filter((s) => selectedSet.has(s.studentId));

    return res.json({
      batchId: String(batchId),
      clusterId: String(clusterId),
      batchName: auth.batch.batchName,
      isOpen: Boolean(state?.isOpen),
      sessionId: state?.sessionId || '',
      hostName: state?.hostName || '',
      totalInBatch: fullRoster.length,
      selectedCount: selectedList.length,
      remainingStudents: remaining,
      selectedStudents: selectedList,
      recentWinners: (state?.recentWinners || []).slice(0, 30),
      lastSpin: state?.lastSpin?.spinId ? state.lastSpin : null
    });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Open live Class Student Spin Wheel overlay for all students in batch
// @route   POST /api/class-wheel/open
// @access  Private (Admin/Mentor)
const openWheel = async (req, res) => {
  try {
    const { batchId, clusterId = 'all' } = req.body;
    if (!batchId) return res.status(400).json({ message: 'batchId is required.' });

    const auth = await verifyHostAccess(req.user, batchId);
    if (!auth.ok) return res.status(auth.status).json({ message: auth.message });

    const scopeKey = makeScopeKey(batchId, clusterId);
    const fullRoster = await loadApprovedRoster(batchId, clusterId);
    if (fullRoster.length === 0) {
      return res.status(400).json({ message: 'No students are currently checked in today for this batch/cluster.' });
    }

    let state = await ClassWheelState.findOne({ scopeKey });
    if (!state) {
      state = new ClassWheelState({
        scopeKey,
        batchId,
        clusterId: String(clusterId || 'all'),
        batchName: auth.batch.batchName,
        selectedStudentIds: [],
        recentWinners: []
      });
    }

    // Keep only students who are still approved in batch AND not yet selected
    const selectedSet = new Set((state.selectedStudentIds || []).map(String));
    const remaining = fullRoster.filter((s) => !selectedSet.has(s.studentId));

    state.batchName = auth.batch.batchName;
    state.isOpen = true;
    state.sessionId = state.sessionId || `cw_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    state.hostId = req.user._id;
    state.hostName = req.user.name || (req.user.role === 'admin' ? 'Admin' : 'Mentor');
    state.currentStudents = remaining;
    state.lastSpin = { spinId: '', winnerIndex: -1, winner: null, targetRotation: 0, spinStartedAt: 0, durationMs: 5500 };
    await state.save();

    const payload = buildPublicPayload(state, fullRoster.length);
    await broadcastToBatch(batchId, 'class-wheel:open', payload);

    return res.json({ success: true, ...payload });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Spin the wheel server-side, pick winner, REMOVE & SAVE winner, broadcast live spin
// @route   POST /api/class-wheel/spin
// @access  Private (Admin/Mentor)
const spinClassWheel = async (req, res) => {
  try {
    const { batchId, clusterId = 'all', currentRotation = 0, durationMs = 5500 } = req.body;
    if (!batchId) return res.status(400).json({ message: 'batchId is required.' });

    const auth = await verifyHostAccess(req.user, batchId);
    if (!auth.ok) return res.status(auth.status).json({ message: auth.message });

    const scopeKey = makeScopeKey(batchId, clusterId);
    const fullRoster = await loadApprovedRoster(batchId, clusterId);
    let state = await ClassWheelState.findOne({ scopeKey });
    if (!state) {
      return res.status(404).json({ message: 'Open the Class Spin Wheel first.' });
    }

    const selectedSet = new Set((state.selectedStudentIds || []).map(String));
    const remaining = fullRoster.filter((s) => !selectedSet.has(s.studentId));
    if (remaining.length === 0) {
      return res.status(400).json({
        message: 'All students have already been selected! Click Reset to add everyone back.',
        allSelected: true
      });
    }

    // Fair cryptographic random winner selection from remaining students
    const winnerIndex = crypto.randomInt(0, remaining.length);
    const winner = remaining[winnerIndex];
    const safeDuration = Math.min(9000, Math.max(3000, Number(durationMs) || 5500));

    // Compute exact deterministic targetRotation so pointer at top (0°) lands inside winnerIndex slice
    const segAngle = 360 / remaining.length;
    const sliceCenterAngle = winnerIndex * segAngle + segAngle / 2;
    const jitter = (Math.random() - 0.5) * Math.min(segAngle * 0.45, 14);
    const desiredMod = (360 - sliceCenterAngle + jitter + 360) % 360;
    const baseRot = Number(currentRotation) || 0;
    const currentMod = ((baseRot % 360) + 360) % 360;
    const delta = (desiredMod - currentMod + 360) % 360;
    const extraSpins = 7 * 360;
    const targetRotation = baseRot + extraSpins + delta;
    const spinStartedAt = Date.now();
    const spinId = `spin_${spinStartedAt}_${crypto.randomBytes(2).toString('hex')}`;

    // Save active wheel list (with the picked student still visible during the spin animation!)
    state.isOpen = true;
    state.sessionId = state.sessionId || `cw_${spinStartedAt}`;
    state.hostId = req.user._id;
    state.hostName = req.user.name || (req.user.role === 'admin' ? 'Admin' : 'Mentor');
    state.currentStudents = remaining;
    state.lastSpin = {
      spinId,
      winnerIndex,
      winner,
      targetRotation,
      spinStartedAt,
      durationMs: safeDuration
    };

    // PERSIST selected student immediately so even if tab closes, winner is saved & removed on next spin
    if (!selectedSet.has(winner.studentId)) {
      state.selectedStudentIds.push(winner.studentId);
    }
    state.recentWinners.unshift({
      studentId: winner.studentId,
      name: winner.name,
      rollNumber: winner.rollNumber,
      clusterName: winner.clusterName,
      selectedAt: new Date(spinStartedAt)
    });
    if (state.recentWinners.length > 100) {
      state.recentWinners = state.recentWinners.slice(0, 100);
    }
    await state.save();

    const nextRemaining = remaining.filter((s) => s.studentId !== winner.studentId);

    const payload = {
      sessionId: state.sessionId,
      batchId: String(batchId),
      clusterId: String(clusterId || 'all'),
      batchName: auth.batch.batchName,
      hostName: state.hostName,
      spinId,
      winnerIndex,
      winner,
      targetRotation,
      spinStartedAt,
      durationMs: safeDuration,
      studentExtraDurationMs: 2000,
      students: remaining,
      nextRemainingStudents: nextRemaining,
      totalInBatch: fullRoster.length,
      selectedCount: state.selectedStudentIds.length,
      recentWinners: state.recentWinners.slice(0, 30),
      serverNow: Date.now()
    };

    // Respond to the Mentor/Admin FIRST so the host wheel starts & reveals before students
    res.json({ success: true, ...payload });
    setImmediate(() => {
      broadcastToBatch(batchId, 'class-wheel:spin', {
        ...payload,
        serverNow: Date.now()
      }).catch(() => {});
    });
    return undefined;
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Reset wheel so ALL approved students re-enter the spin wheel
// @route   POST /api/class-wheel/reset
// @access  Private (Admin/Mentor)
const resetClassWheel = async (req, res) => {
  try {
    const { batchId, clusterId = 'all' } = req.body;
    if (!batchId) return res.status(400).json({ message: 'batchId is required.' });

    const auth = await verifyHostAccess(req.user, batchId);
    if (!auth.ok) return res.status(auth.status).json({ message: auth.message });

    const scopeKey = makeScopeKey(batchId, clusterId);
    const fullRoster = await loadApprovedRoster(batchId, clusterId);

    let state = await ClassWheelState.findOne({ scopeKey });
    if (!state) {
      state = new ClassWheelState({
        scopeKey,
        batchId,
        clusterId: String(clusterId || 'all'),
        batchName: auth.batch.batchName
      });
    }

    state.selectedStudentIds = [];
    state.recentWinners = [];
    state.currentStudents = fullRoster;
    state.lastSpin = { spinId: '', winnerIndex: -1, winner: null, targetRotation: 0, spinStartedAt: 0, durationMs: 5500 };
    await state.save();

    const payload = buildPublicPayload(state, fullRoster.length);
    await broadcastToBatch(batchId, 'class-wheel:updated', payload);

    return res.json({ success: true, ...payload });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Close live Class Student Spin Wheel overlay for everyone
// @route   POST /api/class-wheel/close
// @access  Private (Admin/Mentor)
const closeClassWheel = async (req, res) => {
  try {
    const { batchId, clusterId = 'all' } = req.body;
    if (!batchId) return res.status(400).json({ message: 'batchId is required.' });

    const auth = await verifyHostAccess(req.user, batchId);
    if (!auth.ok) return res.status(auth.status).json({ message: auth.message });

    const scopeKey = makeScopeKey(batchId, clusterId);
    const state = await ClassWheelState.findOneAndUpdate(
      { scopeKey },
      { $set: { isOpen: false } },
      { returnDocument: 'after' }
    ).lean();

    const payload = {
      sessionId: state?.sessionId || '',
      batchId: String(batchId),
      clusterId: String(clusterId || 'all')
    };
    await broadcastToBatch(batchId, 'class-wheel:close', payload);

    return res.json({ success: true, ...payload });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

module.exports = {
  getActiveWheelForStudent,
  getWheelState,
  openWheel,
  spinClassWheel,
  resetClassWheel,
  closeClassWheel
};
