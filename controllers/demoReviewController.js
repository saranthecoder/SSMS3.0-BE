const crypto = require('crypto');
const mongoose = require('mongoose');
const DemoReviewSession = require('../models/DemoReviewSession');
const Batch = require('../models/Batch');
const Enrollment = require('../models/Enrollment');
const User = require('../models/User');
const { emitToBatch, emitToUser, emitToUsers } = require('../sockets/socketHandlers');

const setNoCacheHeaders = (res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Surrogate-Control', 'no-store');
};

const emitDemoReviewToBatch = (batchId, eventName, payload, excludeUserId = null) => {
  const bId = String(batchId || '');
  if (!bId) return;
  try {
    emitToBatch(bId, eventName, payload);
    Enrollment.find({ batchId, status: 'approved' })
      .select('studentId')
      .lean()
      .then((enrs) => {
        const exclude = excludeUserId ? String(excludeUserId) : '';
        const ids = Array.from(
          new Set(
            (enrs || [])
              .map((e) => (e?.studentId ? String(e.studentId) : ''))
              .filter((id) => id && id !== exclude)
          )
        );
        if (ids.length > 0) {
          emitToUsers(ids, eventName, payload);
        }
      })
      .catch(() => {});
  } catch {}
};

const DEMO_REVIEW_DURATION_MINUTES = 10;
const DEMO_REVIEW_DURATION_MS = DEMO_REVIEW_DURATION_MINUTES * 60 * 1000;

const getSessionExpiresAt = (doc) => {
  if (doc?.expiresAt) return new Date(doc.expiresAt);
  const createdMs = doc?.createdAt ? new Date(doc.createdAt).getTime() : Date.now();
  return new Date(createdMs + DEMO_REVIEW_DURATION_MS);
};

const autoCloseExpiredSessions = async (extraFilter = {}) => {
  try {
    const now = new Date();
    const legacyCutoff = new Date(now.getTime() - DEMO_REVIEW_DURATION_MS);
    const expired = await DemoReviewSession.find({
      ...extraFilter,
      status: 'open',
      $or: [
        { expiresAt: { $ne: null, $lte: now } },
        { expiresAt: null, createdAt: { $lte: legacyCutoff } }
      ]
    });
    if (!expired.length) return 0;

    for (const session of expired) {
      const expiresAt = getSessionExpiresAt(session);
      const { totalReviews, avgRating, avgCommunication, avgUnderstanding } = computeStats(session.reviews || []);
      session.status = 'closed';
      session.expiresAt = expiresAt;
      session.closedAt = expiresAt;
      session.totalReviews = totalReviews;
      session.avgRating = avgRating;
      session.avgCommunication = avgCommunication;
      session.avgUnderstanding = avgUnderstanding;
      await session.save();
      try {
        emitDemoReviewToBatch(session.batchId, 'demo-review:closed', {
          _id: String(session._id),
          batchId: String(session.batchId),
          status: 'closed',
          autoClosed: true,
          totalReviews,
          avgRating,
          avgCommunication,
          avgUnderstanding
        });
      } catch {}
    }
    return expired.length;
  } catch {
    return 0;
  }
};

const getAnonSecret = () =>
  String(process.env.DEMO_REVIEW_SECRET || process.env.JWT_SECRET || 'ssms-demo-review-anon-key-2027');

const hashReviewer = (sessionId, userId) =>
  crypto
    .createHmac('sha256', getAnonSecret())
    .update(`${String(sessionId)}:${String(userId)}`)
    .digest('hex');

const getAnonCipherKey = () =>
  crypto.createHash('sha256').update(`demo-like:${getAnonSecret()}`).digest();

// AES-256-GCM encryption strictly for server-side Like attribution (never exposed to clients)
const encryptReviewerId = (userId) => {
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getAnonCipherKey(), iv);
    const encrypted = Buffer.concat([cipher.update(String(userId), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
  } catch {
    return '';
  }
};

const decryptReviewerToken = (token) => {
  if (!token || typeof token !== 'string') return '';
  try {
    const parts = token.split(':');
    if (parts.length !== 3) return '';
    const [ivHex, tagHex, dataHex] = parts;
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      getAnonCipherKey(),
      Buffer.from(ivHex, 'hex')
    );
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataHex, 'hex')),
      decipher.final()
    ]);
    const id = decrypted.toString('utf8');
    return mongoose.Types.ObjectId.isValid(id) ? id : '';
  } catch {
    return '';
  }
};

const computeStats = (reviews = []) => {
  const totalReviews = reviews.length;
  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  const communicationDistribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  const understandingDistribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  if (totalReviews === 0) {
    return {
      totalReviews: 0,
      avgRating: 0,
      avgCommunication: 0,
      avgUnderstanding: 0,
      distribution,
      communicationDistribution,
      understandingDistribution
    };
  }
  let sum = 0;
  let commSum = 0;
  let commCount = 0;
  let undSum = 0;
  let undCount = 0;
  for (const r of reviews) {
    const score = Math.min(5, Math.max(1, Math.round(Number(r.rating) || 0)));
    sum += score;
    distribution[score] = (distribution[score] || 0) + 1;
    if (Number.isFinite(Number(r.communication)) && Number(r.communication) >= 1) {
      const cScore = Math.min(5, Math.max(1, Math.round(Number(r.communication))));
      commSum += cScore;
      commCount += 1;
      communicationDistribution[cScore] = (communicationDistribution[cScore] || 0) + 1;
    }
    if (Number.isFinite(Number(r.understanding)) && Number(r.understanding) >= 1) {
      const uScore = Math.min(5, Math.max(1, Math.round(Number(r.understanding))));
      undSum += uScore;
      undCount += 1;
      understandingDistribution[uScore] = (understandingDistribution[uScore] || 0) + 1;
    }
  }
  return {
    totalReviews,
    avgRating: Number((sum / totalReviews).toFixed(2)),
    avgCommunication: commCount > 0 ? Number((commSum / commCount).toFixed(2)) : 0,
    avgUnderstanding: undCount > 0 ? Number((undSum / undCount).toFixed(2)) : 0,
    distribution,
    communicationDistribution,
    understandingDistribution
  };
};

// Strictly strips reviewer hashes/tokens & returns ONLY anonymous feedback payload.
// When reportedReviewerMap is passed (Mentor/Admin GET /mentor ONLY), identity is attached
// SOLELY for reviews flagged with reportedByPresenter === true.
const formatPublicSession = (doc, { alreadySubmitted = false, reportedReviewerMap = null } = {}) => {
  const reviews = Array.isArray(doc.reviews) ? doc.reviews : [];
  const {
    totalReviews,
    avgRating,
    avgCommunication,
    avgUnderstanding,
    distribution,
    communicationDistribution,
    understandingDistribution
  } = computeStats(reviews);
  const expiresAtDate = getSessionExpiresAt(doc);
  const nowMs = Date.now();
  const remainingMs = doc.status === 'open' ? Math.max(0, expiresAtDate.getTime() - nowMs) : 0;
  const isExpired = doc.status === 'open' && remainingMs <= 0;
  return {
    _id: String(doc._id),
    presenterId: String(doc.presenterId),
    presenterName: doc.presenterName || 'Student',
    presenterRollNumber: doc.presenterRollNumber || '',
    batchId: String(doc.batchId),
    batchName: doc.batchName || '',
    topic: doc.topic || 'Student Demo Presentation',
    createdByName: doc.createdByName || 'Mentor',
    status: isExpired ? 'closed' : (doc.status || 'open'),
    durationMinutes: DEMO_REVIEW_DURATION_MINUTES,
    expiresAt: expiresAtDate.toISOString(),
    remainingMs,
    serverNow: nowMs,
    isExpired,
    closedAt: doc.closedAt || (isExpired ? expiresAtDate.toISOString() : null),
    createdAt: doc.createdAt,
    totalReviews,
    avgRating,
    avgCommunication,
    avgUnderstanding,
    distribution,
    communicationDistribution,
    understandingDistribution,
    alreadySubmitted: Boolean(alreadySubmitted),
    // Strictly anonymous reviews — zero student identity fields exist!
    reviews: reviews
      .slice()
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map((r) => ({
        _id: String(r._id || ''),
        communication: Number(r.communication) || 0,
        understanding: Number(r.understanding) || 0,
        rating: Number(r.rating) || 0,
        suggestion: String(r.suggestion || '').trim(),
        likedByPresenter: Boolean(r.likedByPresenter),
        likedAt: r.likedAt || null,
        reportedByPresenter: Boolean(r.reportedByPresenter),
        reportedAt: r.reportedAt || null,
        reportReason: String(r.reportReason || '').trim(),
        ...(reportedReviewerMap && r.reportedByPresenter
          ? (() => {
              const info = reportedReviewerMap.get(String(r._id || ''));
              return info
                ? { reportedReviewer: info, reportedReviewerUnavailable: false }
                : { reportedReviewer: null, reportedReviewerUnavailable: true };
            })()
          : {}),
        createdAt: r.createdAt
      }))
  };
};

// @desc    Mentor/Admin creates a Demo Review Session and broadcasts it live to class
// @route   POST /api/demo-reviews
// @access  Private (Mentor/Admin)
const createDemoReview = async (req, res) => {
  try {
    const { batchId, presenterId, topic } = req.body || {};
    if (!batchId || !mongoose.Types.ObjectId.isValid(batchId)) {
      return res.status(400).json({ message: 'Valid batchId is required.' });
    }
    if (!presenterId || !mongoose.Types.ObjectId.isValid(presenterId)) {
      return res.status(400).json({ message: 'Valid presenter student is required.' });
    }

    const [batch, presenter] = await Promise.all([
      Batch.findById(batchId).select('_id batchName mentorId mentors').lean(),
      User.findOne({ _id: presenterId, role: 'student' }).select('_id name rollNumber').lean()
    ]);

    if (!batch) return res.status(404).json({ message: 'Batch not found.' });
    if (!presenter) return res.status(404).json({ message: 'Presenter student not found.' });

    if (req.user.role === 'mentor') {
      const isOwner =
        String(batch.mentorId) === String(req.user._id) ||
        (Array.isArray(batch.mentors) && batch.mentors.some((m) => String(m) === String(req.user._id)));
      if (!isOwner) {
        return res.status(403).json({ message: 'You are not assigned to this batch.' });
      }
    }

    const cleanTopic = String(topic || 'Student Demo Presentation').trim().slice(0, 140) || 'Student Demo Presentation';
    const expiresAt = new Date(Date.now() + DEMO_REVIEW_DURATION_MS);
    const session = await DemoReviewSession.create({
      presenterId: presenter._id,
      presenterName: presenter.name || 'Student',
      presenterRollNumber: presenter.rollNumber || '',
      batchId: batch._id,
      batchName: batch.batchName || '',
      topic: cleanTopic,
      createdBy: req.user._id,
      createdByName: req.user.name || (req.user.role === 'admin' ? 'Admin' : 'Mentor'),
      status: 'open',
      expiresAt,
      reviews: [],
      submittedReviewerHashes: [],
      totalReviews: 0,
      avgRating: 0
    });

    const payload = formatPublicSession(session);
    emitDemoReviewToBatch(
      batch._id,
      'demo-review:opened',
      {
        ...payload,
        reviews: [] // Don't broadcast individual suggestions on open
      },
      presenter._id
    );

    return res.status(201).json({
      success: true,
      session: payload,
      message: `Anonymous demo review sent live to ${batch.batchName || 'class'} for ${DEMO_REVIEW_DURATION_MINUTES} minutes!`
    });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    List demo review sessions for Mentor/Admin (aggregate + strictly anonymous reviews)
// @route   GET /api/demo-reviews/mentor
// @access  Private (Mentor/Admin)
const getMentorDemoReviews = async (req, res) => {
  setNoCacheHeaders(res);
  try {
    const { batchId } = req.query || {};
    let filter = {};
    if (batchId && batchId !== 'all') {
      if (!mongoose.Types.ObjectId.isValid(batchId)) {
        return res.status(400).json({ message: 'Invalid batchId.' });
      }
      filter.batchId = batchId;
    } else if (req.user.role === 'mentor') {
      const mentorBatches = await Batch.find({
        $or: [{ mentorId: req.user._id }, { mentors: req.user._id }]
      }).select('_id').lean();
      filter.batchId = { $in: mentorBatches.map((b) => b._id) };
    }

    await autoCloseExpiredSessions(filter);

    const sessions = await DemoReviewSession.find(filter)
      .select('+reviews.reviewerToken')
      .sort({ createdAt: -1 })
      .limit(80)
      .lean();

    // Decrypt reviewer identity STRICTLY for reviews flagged as reportedByPresenter
    const reportedTokenByReviewId = new Map();
    const reviewerIdsToFetch = new Set();
    for (const s of sessions) {
      for (const r of s.reviews || []) {
        if (!r?.reportedByPresenter) continue;
        const rid = decryptReviewerToken(r.reviewerToken);
        if (rid) {
          reportedTokenByReviewId.set(String(r._id), rid);
          reviewerIdsToFetch.add(rid);
        }
      }
    }

    const userMap = new Map();
    if (reviewerIdsToFetch.size > 0) {
      const reviewers = await User.find({ _id: { $in: Array.from(reviewerIdsToFetch) } })
        .select('name rollNumber email')
        .lean();
      for (const u of reviewers) {
        userMap.set(String(u._id), {
          name: u.name || 'Student',
          rollNumber: u.rollNumber || '',
          email: u.email || ''
        });
      }
    }

    const reportedReviewerMap = new Map();
    for (const [revId, uId] of reportedTokenByReviewId.entries()) {
      const info = userMap.get(uId);
      if (info) reportedReviewerMap.set(revId, info);
    }

    return res.json({
      sessions: sessions.map((s) => formatPublicSession(s, { reportedReviewerMap }))
    });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Close live demo review session
// @route   PUT /api/demo-reviews/:id/close
// @access  Private (Mentor/Admin)
const closeDemoReview = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid session ID.' });
    }
    const session = await DemoReviewSession.findById(id);
    if (!session) return res.status(404).json({ message: 'Demo review session not found.' });

    session.status = 'closed';
    session.closedAt = new Date();
    const { totalReviews, avgRating, avgCommunication, avgUnderstanding } = computeStats(session.reviews || []);
    session.totalReviews = totalReviews;
    session.avgRating = avgRating;
    session.avgCommunication = avgCommunication;
    session.avgUnderstanding = avgUnderstanding;
    await session.save();

    const payload = formatPublicSession(session);
    emitDemoReviewToBatch(session.batchId, 'demo-review:closed', {
      _id: String(session._id),
      batchId: String(session.batchId),
      status: 'closed',
      totalReviews,
      avgRating,
      avgCommunication,
      avgUnderstanding
    });

    return res.json({ success: true, session: payload });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Delete a demo review session
// @route   DELETE /api/demo-reviews/:id
// @access  Private (Mentor/Admin)
const deleteDemoReview = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid session ID.' });
    }
    const deleted = await DemoReviewSession.findByIdAndDelete(id).lean();
    if (!deleted) return res.status(404).json({ message: 'Demo review session not found.' });
    emitDemoReviewToBatch(deleted.batchId, 'demo-review:closed', {
      _id: String(deleted._id),
      batchId: String(deleted.batchId),
      status: 'closed'
    });
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Get open demo review sessions for logged-in student (excluding own demos)
// @route   GET /api/demo-reviews/active
// @access  Private (Student)
const getActiveDemoReviewsForStudent = async (req, res) => {
  setNoCacheHeaders(res);
  try {
    const enrollments = await Enrollment.find({ studentId: req.user._id, status: 'approved' })
      .select('batchId')
      .lean();
    const batchIds = enrollments.map((e) => e.batchId).filter(Boolean);
    if (batchIds.length === 0) {
      return res.json({ serverNow: Date.now(), sessions: [] });
    }

    await autoCloseExpiredSessions({ batchId: { $in: batchIds } });

    const sessions = await DemoReviewSession.find({
      batchId: { $in: batchIds },
      status: 'open',
      presenterId: { $ne: req.user._id }
    })
      .select('+submittedReviewerHashes')
      .sort({ createdAt: -1 })
      .limit(10)
      .lean();

    const list = sessions
      .map((s) => {
        const reviewerHash = hashReviewer(s._id, req.user._id);
        const alreadySubmitted = Array.isArray(s.submittedReviewerHashes)
          ? s.submittedReviewerHashes.includes(reviewerHash)
          : false;
        const pub = formatPublicSession(s, { alreadySubmitted });
        // Classmates don't see other classmates' individual suggestions while reviewing
        return { ...pub, reviews: [] };
      })
      .filter((s) => s.remainingMs > 0);

    return res.json({ serverNow: Date.now(), sessions: list });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Submit a strictly ANONYMOUS rating + suggestion for a student demo
// @route   POST /api/demo-reviews/:id/submit
// @access  Private (Student)
const submitAnonymousDemoReview = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid session ID.' });
    }

    const communication = Math.round(Number(req.body?.communication));
    const understanding = Math.round(Number(req.body?.understanding));
    const rating = Math.round(Number(req.body?.rating));
    const suggestion = String(req.body?.suggestion || '').trim().slice(0, 600);

    if (!Number.isFinite(communication) || communication < 1 || communication > 5) {
      return res.status(400).json({ message: 'Please rate Communication between 1 and 5 stars.' });
    }
    if (!Number.isFinite(understanding) || understanding < 1 || understanding > 5) {
      return res.status(400).json({ message: 'Please rate Understanding between 1 and 5 stars.' });
    }
    if (!Number.isFinite(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ message: 'Please give an Overall Rating between 1 and 5 stars.' });
    }

    const session = await DemoReviewSession.findById(id).select('+submittedReviewerHashes');
    if (!session) return res.status(404).json({ message: 'Demo review session not found.' });
    if (session.status !== 'open') {
      return res.status(400).json({ message: 'This demo review session is already closed.' });
    }
    const expiresAt = getSessionExpiresAt(session);
    if (Date.now() >= expiresAt.getTime()) {
      const { totalReviews, avgRating, avgCommunication, avgUnderstanding } = computeStats(session.reviews || []);
      session.status = 'closed';
      session.expiresAt = expiresAt;
      session.closedAt = expiresAt;
      session.totalReviews = totalReviews;
      session.avgRating = avgRating;
      session.avgCommunication = avgCommunication;
      session.avgUnderstanding = avgUnderstanding;
      await session.save();
      try {
        emitDemoReviewToBatch(session.batchId, 'demo-review:closed', {
          _id: String(session._id),
          batchId: String(session.batchId),
          status: 'closed',
          autoClosed: true,
          totalReviews,
          avgRating,
          avgCommunication,
          avgUnderstanding
        });
      } catch {}
      return res.status(410).json({ message: 'This 10-minute demo review window has expired.' });
    }
    if (String(session.presenterId) === String(req.user._id)) {
      return res.status(403).json({ message: 'You cannot review your own demo presentation.' });
    }

    const reviewerHash = hashReviewer(session._id, req.user._id);
    if (Array.isArray(session.submittedReviewerHashes) && session.submittedReviewerHashes.includes(reviewerHash)) {
      return res.status(409).json({ message: 'You have already submitted an anonymous review for this demo.' });
    }

    // Store ONLY communication, understanding, overall rating, suggestion, and timestamp — ZERO reviewer identity anywhere!
    const updated = await DemoReviewSession.findOneAndUpdate(
      {
        _id: session._id,
        status: 'open',
        submittedReviewerHashes: { $ne: reviewerHash }
      },
      {
        $addToSet: { submittedReviewerHashes: reviewerHash },
        $push: {
          reviews: {
            communication,
            understanding,
            rating,
            suggestion,
            likedByPresenter: false,
            likedAt: null,
            reviewerToken: encryptReviewerId(req.user._id),
            createdAt: new Date()
          }
        }
      },
      { returnDocument: 'after' }
    );

    if (!updated) {
      return res.status(409).json({ message: 'You have already submitted an anonymous review for this demo.' });
    }

    const { totalReviews, avgRating, avgCommunication, avgUnderstanding, distribution } = computeStats(updated.reviews || []);
    updated.totalReviews = totalReviews;
    updated.avgRating = avgRating;
    updated.avgCommunication = avgCommunication;
    updated.avgUnderstanding = avgUnderstanding;
    await updated.save();

    // Broadcast aggregate count update ONLY (never emit reviewer identity!)
    try {
      emitToBatch(String(updated.batchId), 'demo-review:updated', {
        _id: String(updated._id),
        batchId: String(updated.batchId),
        totalReviews,
        avgRating,
        avgCommunication,
        avgUnderstanding,
        distribution
      });
      emitToUser(String(updated.presenterId), 'demo-review:received', {
        _id: String(updated._id),
        topic: updated.topic,
        totalReviews,
        avgRating,
        avgCommunication,
        avgUnderstanding
      });
    } catch {}

    return res.status(201).json({
      success: true,
      message: 'Your anonymous review was sent to the presenter!',
      totalReviews,
      avgRating,
      avgCommunication,
      avgUnderstanding
    });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Get ALL anonymous demo reviews stored in the logged-in student's panel + likes earned
// @route   GET /api/demo-reviews/my-received
// @access  Private (Student)
const getMyReceivedDemoReviews = async (req, res) => {
  setNoCacheHeaders(res);
  try {
    await autoCloseExpiredSessions({ presenterId: req.user._id });
    const [sessions, me] = await Promise.all([
      DemoReviewSession.find({ presenterId: req.user._id })
        .sort({ createdAt: -1 })
        .limit(100)
        .lean(),
      User.findById(req.user._id).select('demoReviewLikesCount').lean()
    ]);

    const formatted = sessions.map((s) => formatPublicSession(s));
    const allRatings = [];
    const allComm = [];
    const allUnd = [];
    let totalLikesGiven = 0;
    for (const s of formatted) {
      for (const r of s.reviews) {
        allRatings.push(r.rating);
        if (r.communication >= 1) allComm.push(r.communication);
        if (r.understanding >= 1) allUnd.push(r.understanding);
        if (r.likedByPresenter) totalLikesGiven += 1;
      }
    }
    const avgOf = (arr) => (arr.length > 0 ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2)) : 0);
    const likesEarned = Math.max(0, Number(me?.demoReviewLikesCount) || 0);

    return res.json({
      likesEarned,
      summary: {
        totalDemos: formatted.length,
        totalReviews: allRatings.length,
        overallAvgRating: avgOf(allRatings),
        avgCommunication: avgOf(allComm),
        avgUnderstanding: avgOf(allUnd),
        totalLikesGiven,
        likesEarned
      },
      sessions: formatted
    });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Presenter toggles Like on an anonymous review — credits reviewer anonymously via encrypted token
// @route   POST /api/demo-reviews/:id/reviews/:reviewId/toggle-like
// @access  Private (Student presenter only)
const toggleDemoReviewLike = async (req, res) => {
  try {
    const { id, reviewId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(reviewId)) {
      return res.status(400).json({ message: 'Invalid session or review ID.' });
    }

    const session = await DemoReviewSession.findById(id)
      .select('presenterId reviews._id reviews.likedByPresenter +reviews.reviewerToken')
      .lean();

    if (!session) {
      return res.status(404).json({ message: 'Demo review session not found.' });
    }
    if (String(session.presenterId) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only the presenter who received this review can like it.' });
    }

    const target = (session.reviews || []).find((r) => String(r._id) === String(reviewId));
    if (!target) {
      return res.status(404).json({ message: 'Review not found.' });
    }

    const wasLiked = Boolean(target.likedByPresenter);
    const nextLiked = !wasLiked;
    const nextLikedAt = nextLiked ? new Date() : null;

    // Atomic state flip guards against double-click races
    const updated = await DemoReviewSession.findOneAndUpdate(
      {
        _id: id,
        presenterId: req.user._id,
        reviews: {
          $elemMatch: {
            _id: reviewId,
            likedByPresenter: wasLiked ? true : { $ne: true }
          }
        }
      },
      {
        $set: {
          'reviews.$.likedByPresenter': nextLiked,
          'reviews.$.likedAt': nextLikedAt
        }
      },
      { returnDocument: 'after' }
    ).select('_id').lean();

    if (!updated) {
      return res.status(409).json({ message: 'Like status changed concurrently. Please refresh and try again.' });
    }

    // Notify Mentor/Admin view in real time (zero reviewer identity!)
    try {
      const fullBatch = await DemoReviewSession.findById(id).select('batchId').lean();
      if (fullBatch?.batchId) {
        emitToBatch(String(fullBatch.batchId), 'demo-review:updated', {
          _id: String(id),
          reviewId: String(reviewId),
          likedByPresenter: nextLiked
        });
      }
    } catch {}

    // Decrypt reviewer ID strictly in memory — NEVER return or log it!
    const reviewerId = decryptReviewerToken(target.reviewerToken);
    let credited = false;
    if (reviewerId) {
      credited = true;
      const delta = nextLiked ? 1 : -1;
      const revUser = await User.findOneAndUpdate(
        {
          _id: reviewerId,
          ...(delta < 0 ? { demoReviewLikesCount: { $gt: 0 } } : {})
        },
        { $inc: { demoReviewLikesCount: delta } },
        { returnDocument: 'after', projection: 'demoReviewLikesCount' }
      ).lean();

      const freshCount = revUser
        ? Math.max(0, Number(revUser.demoReviewLikesCount) || 0)
        : 0;
      const totalLikes = freshCount;
      try {
        emitToUser(reviewerId, 'demo-review:like-received', {
          liked: nextLiked,
          totalLikes
        });
      } catch {}
    }

    return res.json({
      success: true,
      sessionId: String(id),
      reviewId: String(reviewId),
      likedByPresenter: nextLiked,
      likedAt: nextLikedAt,
      credited
    });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// @desc    Presenter reports an inappropriate/abusive anonymous review to Mentor/Admin.
//          Reviewer identity is NEVER returned to the presenter — only Mentor/Admin sees it.
// @route   POST /api/demo-reviews/:id/reviews/:reviewId/report
// @access  Private (Student presenter only)
const reportDemoReview = async (req, res) => {
  try {
    const { id, reviewId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(reviewId)) {
      return res.status(400).json({ message: 'Invalid session or review ID.' });
    }
    const cleanReason = String(req.body?.reason || '').trim().slice(0, 300) || 'Inappropriate or abusive review comment';

    const session = await DemoReviewSession.findById(id)
      .select('presenterId batchId reviews._id reviews.reportedByPresenter')
      .lean();
    if (!session) {
      return res.status(404).json({ message: 'Demo review session not found.' });
    }
    if (String(session.presenterId) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only the presenter who received this review can report it.' });
    }

    const target = (session.reviews || []).find((r) => String(r._id) === String(reviewId));
    if (!target) {
      return res.status(404).json({ message: 'Review not found.' });
    }
    if (target.reportedByPresenter) {
      return res.status(409).json({ message: 'This review has already been reported to your Mentor/Admin.' });
    }

    const now = new Date();
    const updated = await DemoReviewSession.findOneAndUpdate(
      {
        _id: id,
        presenterId: req.user._id,
        reviews: {
          $elemMatch: {
            _id: reviewId,
            reportedByPresenter: { $ne: true }
          }
        }
      },
      {
        $set: {
          'reviews.$.reportedByPresenter': true,
          'reviews.$.reportedAt': now,
          'reviews.$.reportReason': cleanReason
        }
      },
      { returnDocument: 'after' }
    ).select('_id batchId').lean();

    if (!updated) {
      return res.status(409).json({ message: 'This review has already been reported.' });
    }

    // Notify Mentor/Admin panel in real time (zero reviewer identity over socket!)
    try {
      emitToBatch(String(updated.batchId), 'demo-review:updated', {
        _id: String(id),
        reviewId: String(reviewId),
        reportedByPresenter: true
      });
    } catch {}

    return res.json({
      success: true,
      sessionId: String(id),
      reviewId: String(reviewId),
      reportedByPresenter: true,
      reportedAt: now,
      reportReason: cleanReason,
      message: 'Review reported to your Mentor/Admin for action.'
    });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

module.exports = {
  createDemoReview,
  getMentorDemoReviews,
  closeDemoReview,
  deleteDemoReview,
  getActiveDemoReviewsForStudent,
  submitAnonymousDemoReview,
  getMyReceivedDemoReviews,
  toggleDemoReviewLike,
  reportDemoReview
};
