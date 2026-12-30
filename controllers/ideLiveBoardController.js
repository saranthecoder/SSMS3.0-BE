const mongoose = require('mongoose');
const IdeLiveBoard = require('../models/IdeLiveBoard');
const Batch = require('../models/Batch');
const Enrollment = require('../models/Enrollment');
const { emitToBatch, emitToAll } = require('../sockets/socketHandlers');

const setNoCache = (res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
};

const formatBoard = (doc) => {
  if (!doc) return null;
  return {
    _id: String(doc._id),
    scope: doc.scope || (doc.batchId ? 'batch' : 'all'),
    batchId: doc.batchId ? String(doc.batchId) : null,
    batchName: doc.batchName || (doc.scope === 'all' ? 'All Batches' : ''),
    title: doc.title || 'Live Question / Notes',
    content: String(doc.content || ''),
    updatedByName: doc.updatedByName || 'Mentor',
    updatedAt: doc.updatedAt || doc.createdAt || new Date()
  };
};

// @desc    Get active live IDE dynamic text board for logged-in user/batch
// @route   GET /api/code/live-board
// @access  Private
const getIdeLiveBoard = async (req, res) => {
  setNoCache(res);
  try {
    const requestedBatchId = req.query?.batchId;

    if (req.user.role === 'admin' || req.user.role === 'mentor') {
      if (requestedBatchId === 'all') {
        const board = await IdeLiveBoard.findOne({ scope: 'all', batchId: null }).lean();
        return res.json({ board: formatBoard(board) });
      }
      if (requestedBatchId && mongoose.Types.ObjectId.isValid(requestedBatchId)) {
        const board = await IdeLiveBoard.findOne({ scope: 'batch', batchId: requestedBatchId }).lean();
        return res.json({ board: formatBoard(board) });
      }
      if (req.user.role === 'mentor') {
        const batch = await Batch.findOne({
          $or: [{ mentorId: req.user._id }, { mentors: req.user._id }]
        }).select('_id').lean();
        if (batch) {
          const board = await IdeLiveBoard.findOne({ scope: 'batch', batchId: batch._id }).lean();
          if (board) return res.json({ board: formatBoard(board) });
        }
      }
      const fallback = await IdeLiveBoard.findOne({ scope: 'all', batchId: null }).lean();
      return res.json({ board: formatBoard(fallback) });
    }

    // Student: pick most recently updated board for their approved batch(es), falling back to global
    const enrs = await Enrollment.find({ studentId: req.user._id, status: 'approved' })
      .select('batchId')
      .lean();
    const batchIds = enrs.map((e) => e.batchId).filter(Boolean);

    const orFilters = [{ scope: 'all', batchId: null }];
    if (batchIds.length > 0) {
      orFilters.unshift({ scope: 'batch', batchId: { $in: batchIds } });
    }

    const boards = await IdeLiveBoard.find({ $or: orFilters })
      .sort({ updatedAt: -1 })
      .limit(4)
      .lean();

    // Prefer a batch board with non-empty content, else most recently updated
    const best =
      boards.find((b) => b.scope === 'batch' && String(b.content || '').trim().length > 0) ||
      boards.find((b) => String(b.content || '').trim().length > 0) ||
      boards[0] ||
      null;

    return res.json({ board: formatBoard(best) });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Mentor/Admin updates live IDE dynamic text board & broadcasts instantly
// @route   PUT /api/code/live-board
// @access  Private (Mentor/Admin)
const updateIdeLiveBoard = async (req, res) => {
  setNoCache(res);
  try {
    const { batchId, title, content } = req.body || {};
    const wantAll = !batchId || batchId === 'all';

    if (wantAll && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Please select a batch to update its live IDE text.' });
    }

    let scope = 'all';
    let resolvedBatchId = null;
    let resolvedBatchName = 'All Batches';

    if (!wantAll) {
      if (!mongoose.Types.ObjectId.isValid(batchId)) {
        return res.status(400).json({ message: 'Invalid batchId.' });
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
      scope = 'batch';
      resolvedBatchId = batch._id;
      resolvedBatchName = batch.batchName || 'Batch';
    }

    const cleanTitle = String(title ?? 'Live Question / Notes').trim().slice(0, 140) || 'Live Question / Notes';
    const cleanContent = String(content ?? '').slice(0, 10000);

    const board = await IdeLiveBoard.findOneAndUpdate(
      { scope, batchId: resolvedBatchId },
      {
        $set: {
          scope,
          batchId: resolvedBatchId,
          batchName: resolvedBatchName,
          title: cleanTitle,
          content: cleanContent,
          updatedBy: req.user._id,
          updatedByName: req.user.name || (req.user.role === 'admin' ? 'Admin' : 'Mentor')
        }
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    ).lean();

    const payload = formatBoard(board);
    try {
      if (scope === 'all' || !resolvedBatchId) {
        emitToAll('ide-live-board:updated', payload);
      } else {
        emitToBatch(String(resolvedBatchId), 'ide-live-board:updated', payload);
      }
    } catch {}

    return res.json({ success: true, board: payload });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

module.exports = {
  getIdeLiveBoard,
  updateIdeLiveBoard
};
