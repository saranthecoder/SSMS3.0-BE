const mongoose = require('mongoose');
const ClassTimer = require('../models/ClassTimer');
const Batch = require('../models/Batch');
const Enrollment = require('../models/Enrollment');
const { emitToBatch, emitToAll, emitToUsers } = require('../sockets/socketHandlers');

const formatTimerPayload = (doc) => {
  const nowMs = Date.now();
  let remainingMs = 0;
  if (doc.status === 'running') {
    remainingMs = Math.max(0, new Date(doc.endsAt).getTime() - nowMs);
  } else if (doc.status === 'paused') {
    remainingMs = Math.max(0, Number(doc.remainingMsWhenPaused) || 0);
  }
  return {
    _id: String(doc._id),
    title: doc.title || 'Class Timer',
    scope: doc.scope || (doc.batchId ? 'batch' : 'all'),
    batchId: doc.batchId ? String(doc.batchId) : null,
    batchName: doc.batchName || (doc.scope === 'all' ? 'All Students' : ''),
    durationSeconds: Number(doc.durationSeconds) || 0,
    startedAt: doc.startedAt ? new Date(doc.startedAt).toISOString() : null,
    endsAt: doc.endsAt ? new Date(doc.endsAt).toISOString() : null,
    remainingMs,
    remainingMsWhenPaused: Math.max(0, Number(doc.remainingMsWhenPaused) || 0),
    status: doc.status === 'running' && remainingMs <= 0 ? 'completed' : doc.status,
    voiceEnabled: doc.voiceEnabled !== false,
    soundEnabled: doc.soundEnabled !== false,
    createdByName: doc.createdByName || 'Admin',
    createdAt: doc.createdAt,
    serverNow: nowMs
  };
};

const emitTimerEvent = (timerDoc, eventName, payload) => {
  try {
    if (timerDoc.scope === 'all' || !timerDoc.batchId) {
      emitToAll(eventName, payload);
    } else {
      const bId = String(timerDoc.batchId);
      emitToBatch(bId, eventName, payload);
      // Safety net: also deliver directly to approved batch students & batch mentors
      // so sockets still joining batch_<id> rooms (or on pre-room-join nodes) NEVER miss a popup.
      Promise.all([
        Enrollment.find({ batchId: timerDoc.batchId, status: 'approved' }).select('studentId').lean(),
        Batch.findById(timerDoc.batchId).select('mentorId mentors').lean()
      ])
        .then(([enrs, batch]) => {
          const ids = new Set();
          for (const e of enrs || []) {
            if (e?.studentId) ids.add(String(e.studentId));
          }
          if (batch?.mentorId) ids.add(String(batch.mentorId));
          if (Array.isArray(batch?.mentors)) {
            for (const m of batch.mentors) {
              if (m) ids.add(String(m));
            }
          }
          if (ids.size > 0) {
            emitToUsers(Array.from(ids), eventName, payload);
          }
        })
        .catch(() => {});
    }
  } catch {}
};

const autoCompleteExpiredTimers = async (extraFilter = {}) => {
  try {
    const now = new Date();
    const expired = await ClassTimer.find({
      ...extraFilter,
      status: 'running',
      endsAt: { $lte: now }
    });
    if (!expired.length) return 0;
    for (const t of expired) {
      t.status = 'completed';
      t.remainingMsWhenPaused = 0;
      await t.save();
      emitTimerEvent(t, 'class-timer:completed', formatTimerPayload(t));
    }
    return expired.length;
  } catch {
    return 0;
  }
};

const canManageTimer = async (user, timer) => {
  if (!user || !timer) return false;
  if (user.role === 'admin') return true;
  if (user.role !== 'mentor') return false;
  if (timer.scope === 'all' || !timer.batchId) return false;
  const batch = await Batch.findById(timer.batchId).select('_id mentorId mentors').lean();
  if (!batch) return false;
  return (
    String(batch.mentorId) === String(user._id) ||
    (Array.isArray(batch.mentors) && batch.mentors.some((m) => String(m) === String(user._id)))
  );
};

// @desc    Create & immediately start a live countdown timer popup
// @route   POST /api/class-timer
// @access  Private (Admin / Mentor)
const createClassTimer = async (req, res) => {
  try {
    const {
      title,
      batchId,
      scope,
      durationSeconds,
      voiceEnabled = true,
      soundEnabled = true
    } = req.body || {};

    const totalSec = Math.round(Number(durationSeconds));
    if (!Number.isFinite(totalSec) || totalSec < 1 || totalSec > 86400) {
      return res.status(400).json({ message: 'Duration must be between 1 second and 24 hours.' });
    }

    const wantAll = scope === 'all' || !batchId || batchId === 'all';
    if (wantAll && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Only admins can broadcast a timer to all batches. Please select a batch.' });
    }

    let resolvedBatchId = null;
    let resolvedBatchName = 'All Students';
    let resolvedScope = 'all';

    if (!wantAll) {
      if (!mongoose.Types.ObjectId.isValid(batchId)) {
        return res.status(400).json({ message: 'Invalid batch selected.' });
      }
      const batch = await Batch.findById(batchId).select('_id batchName mentorId mentors').lean();
      if (!batch) return res.status(404).json({ message: 'Batch not found.' });
      if (req.user.role === 'mentor') {
        const isOwner =
          String(batch.mentorId) === String(req.user._id) ||
          (Array.isArray(batch.mentors) && batch.mentors.some((m) => String(m) === String(req.user._id)));
        if (!isOwner) {
          return res.status(403).json({ message: 'You are not assigned to this batch.' });
        }
      }
      resolvedBatchId = batch._id;
      resolvedBatchName = batch.batchName || 'Batch';
      resolvedScope = 'batch';
    }

    // Stop any previous active timer in the same scope/batch so popups don't stack
    const prevFilter = resolvedScope === 'all'
      ? { scope: 'all', status: { $in: ['running', 'paused'] } }
      : { scope: 'batch', batchId: resolvedBatchId, status: { $in: ['running', 'paused'] } };

    const previous = await ClassTimer.find(prevFilter);
    for (const old of previous) {
      old.status = 'stopped';
      old.remainingMsWhenPaused = 0;
      await old.save();
      emitTimerEvent(old, 'class-timer:stopped', formatTimerPayload(old));
    }

    const now = new Date();
    const endsAt = new Date(now.getTime() + totalSec * 1000);
    const cleanTitle = String(title || 'Class Timer').trim().slice(0, 100) || 'Class Timer';

    const timer = await ClassTimer.create({
      title: cleanTitle,
      scope: resolvedScope,
      batchId: resolvedBatchId,
      batchName: resolvedBatchName,
      durationSeconds: totalSec,
      startedAt: now,
      endsAt,
      remainingMsWhenPaused: 0,
      status: 'running',
      voiceEnabled: voiceEnabled !== false,
      soundEnabled: soundEnabled !== false,
      createdBy: req.user._id,
      createdByName: req.user.name || (req.user.role === 'admin' ? 'Admin' : 'Mentor')
    });

    const payload = formatTimerPayload(timer);
    emitTimerEvent(timer, 'class-timer:updated', payload);

    return res.status(201).json({
      success: true,
      timer: payload,
      message: `Live timer started for ${resolvedBatchName}!`
    });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Pause a running timer
// @route   PUT /api/class-timer/:id/pause
// @access  Private (Admin / Mentor)
const pauseClassTimer = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid timer ID.' });
    }
    const timer = await ClassTimer.findById(id);
    if (!timer) return res.status(404).json({ message: 'Timer not found.' });
    if (!(await canManageTimer(req.user, timer))) {
      return res.status(403).json({ message: 'Not authorized to control this timer.' });
    }
    if (timer.status !== 'running') {
      return res.status(400).json({ message: 'Only a running timer can be paused.' });
    }

    const remainingMs = Math.max(0, new Date(timer.endsAt).getTime() - Date.now());
    if (remainingMs <= 0) {
      timer.status = 'completed';
      timer.remainingMsWhenPaused = 0;
    } else {
      timer.status = 'paused';
      timer.remainingMsWhenPaused = remainingMs;
    }
    await timer.save();

    const payload = formatTimerPayload(timer);
    emitTimerEvent(timer, 'class-timer:updated', payload);
    return res.json({ success: true, timer: payload });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Resume a paused timer
// @route   PUT /api/class-timer/:id/resume
// @access  Private (Admin / Mentor)
const resumeClassTimer = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid timer ID.' });
    }
    const timer = await ClassTimer.findById(id);
    if (!timer) return res.status(404).json({ message: 'Timer not found.' });
    if (!(await canManageTimer(req.user, timer))) {
      return res.status(403).json({ message: 'Not authorized to control this timer.' });
    }
    if (timer.status !== 'paused') {
      return res.status(400).json({ message: 'Only a paused timer can be resumed.' });
    }

    const remMs = Math.max(1000, Number(timer.remainingMsWhenPaused) || 0);
    timer.status = 'running';
    timer.endsAt = new Date(Date.now() + remMs);
    timer.remainingMsWhenPaused = 0;
    await timer.save();

    const payload = formatTimerPayload(timer);
    emitTimerEvent(timer, 'class-timer:updated', payload);
    return res.json({ success: true, timer: payload });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Add or subtract seconds from a running or paused timer
// @route   PUT /api/class-timer/:id/adjust
// @access  Private (Admin / Mentor)
const adjustClassTimer = async (req, res) => {
  try {
    const { id } = req.params;
    const deltaSeconds = Math.round(Number(req.body?.deltaSeconds));
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid timer ID.' });
    }
    if (!Number.isFinite(deltaSeconds) || deltaSeconds === 0) {
      return res.status(400).json({ message: 'Valid deltaSeconds is required.' });
    }

    const timer = await ClassTimer.findById(id);
    if (!timer) return res.status(404).json({ message: 'Timer not found.' });
    if (!(await canManageTimer(req.user, timer))) {
      return res.status(403).json({ message: 'Not authorized to control this timer.' });
    }
    if (timer.status !== 'running' && timer.status !== 'paused') {
      return res.status(400).json({ message: 'Cannot adjust a finished timer.' });
    }

    const deltaMs = deltaSeconds * 1000;
    if (timer.status === 'running') {
      const nextEnds = Math.max(Date.now() + 1000, new Date(timer.endsAt).getTime() + deltaMs);
      timer.endsAt = new Date(nextEnds);
    } else {
      timer.remainingMsWhenPaused = Math.max(1000, (Number(timer.remainingMsWhenPaused) || 0) + deltaMs);
    }
    timer.durationSeconds = Math.min(86400, Math.max(1, (Number(timer.durationSeconds) || 0) + Math.max(0, deltaSeconds)));
    await timer.save();

    const payload = formatTimerPayload(timer);
    emitTimerEvent(timer, 'class-timer:updated', payload);
    return res.json({ success: true, timer: payload });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Stop & dismiss an active timer immediately
// @route   PUT /api/class-timer/:id/stop
// @access  Private (Admin / Mentor)
const stopClassTimer = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid timer ID.' });
    }
    const timer = await ClassTimer.findById(id);
    if (!timer) return res.status(404).json({ message: 'Timer not found.' });
    if (!(await canManageTimer(req.user, timer))) {
      return res.status(403).json({ message: 'Not authorized to control this timer.' });
    }

    timer.status = 'stopped';
    timer.remainingMsWhenPaused = 0;
    await timer.save();

    const payload = formatTimerPayload(timer);
    emitTimerEvent(timer, 'class-timer:stopped', payload);
    return res.json({ success: true, timer: payload });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

const setNoCacheHeaders = (res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Surrogate-Control', 'no-store');
};

// @desc    List active & recent timers for Admin / Mentor control panel
// @route   GET /api/class-timer/manage
// @access  Private (Admin / Mentor)
const getManagedTimers = async (req, res) => {
  setNoCacheHeaders(res);
  try {
    let filter = {};
    if (req.user.role === 'mentor') {
      const mentorBatches = await Batch.find({
        $or: [{ mentorId: req.user._id }, { mentors: req.user._id }]
      }).select('_id').lean();
      filter = { batchId: { $in: mentorBatches.map((b) => b._id) } };
    }

    await autoCompleteExpiredTimers(filter);

    const timers = await ClassTimer.find(filter)
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();

    return res.json({
      serverNow: Date.now(),
      timers: timers.map(formatTimerPayload)
    });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Get active running/paused timer(s) for logged-in student
// @route   GET /api/class-timer/active
// @access  Private
const getActiveTimersForStudent = async (req, res) => {
  setNoCacheHeaders(res);
  try {
    await autoCompleteExpiredTimers({});

    let orFilters = [{ scope: 'all' }];
    if (req.user.role === 'student') {
      const enrollments = await Enrollment.find({ studentId: req.user._id, status: 'approved' })
        .select('batchId')
        .lean();
      const batchIds = enrollments.map((e) => e.batchId).filter(Boolean);
      if (batchIds.length > 0) {
        orFilters.push({ scope: 'batch', batchId: { $in: batchIds } });
      }
    } else if (req.user.role === 'mentor') {
      const mentorBatches = await Batch.find({
        $or: [{ mentorId: req.user._id }, { mentors: req.user._id }]
      }).select('_id').lean();
      if (mentorBatches.length > 0) {
        orFilters.push({ scope: 'batch', batchId: { $in: mentorBatches.map((b) => b._id) } });
      }
    } else {
      orFilters = [{}];
    }

    const timers = await ClassTimer.find({
      status: { $in: ['running', 'paused'] },
      $or: orFilters
    })
      .sort({ createdAt: -1 })
      .limit(3)
      .lean();

    const active = timers
      .map(formatTimerPayload)
      .filter((t) => t.status === 'paused' || (t.status === 'running' && t.remainingMs > 0));

    return res.json({
      serverNow: Date.now(),
      timers: active
    });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

module.exports = {
  createClassTimer,
  pauseClassTimer,
  resumeClassTimer,
  adjustClassTimer,
  stopClassTimer,
  getManagedTimers,
  getActiveTimersForStudent
};
