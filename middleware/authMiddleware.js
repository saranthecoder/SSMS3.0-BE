const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { getISTDateStr } = require('../utils/checkinEligibility');
const { hasActiveTemporaryAccess } = require('../utils/disciplinaryPolicy');
const { registerManagedCache } = require('../utils/responseCache');

// Bounded in-memory user lookup cache to eliminate redundant User.findById queries during concurrent bursts
const userCache = new Map();
const USER_CACHE_TTL_MS = 30000; // 30 seconds
const USER_CACHE_MAX_ENTRIES = 500;

registerManagedCache('userAuthCache', {
  getSize: () => userCache.size,
  pruneFn: (now) => {
    for (const [k, entry] of userCache.entries()) {
      if (!entry || (now - entry.timestamp) >= USER_CACHE_TTL_MS) {
        userCache.delete(k);
      }
    }
    while (userCache.size > USER_CACHE_MAX_ENTRIES) {
      const oldestKey = userCache.keys().next().value;
      if (oldestKey === undefined) break;
      userCache.delete(oldestKey);
    }
  },
  clearFn: () => userCache.clear()
});

const invalidateUserCache = (userId) => {
  if (userId) {
    userCache.delete(userId.toString());
  } else {
    userCache.clear();
  }
};

const getCachedUser = async (userId) => {
  const now = Date.now();
  const cached = userCache.get(userId);
  if (cached && (now - cached.timestamp) < USER_CACHE_TTL_MS) {
    return cached.user;
  }

  const user = await User.findById(userId)
    .select('-password -rewardHistory -treasureChests -achievementProgress -secretAchievements -unlockedAvatars -unlockedBorders -unlockedTitles -unlockedThemes -unlockedEffects -unlockedNamecolors -unlockedPets -unlockedEmojis -badges')
    .lean();
  if (user) {
    // Keep cache bounded to at most USER_CACHE_MAX_ENTRIES
    if (userCache.size >= USER_CACHE_MAX_ENTRIES) {
      const oldestKey = userCache.keys().next().value;
      if (oldestKey !== undefined) userCache.delete(oldestKey);
    }
    userCache.set(userId, { user, timestamp: now });
  }
  return user;
};

const protect = async (req, res, next) => {
  let userId = req.headers['x-user-id'] || req.query.userId;

  if (!userId && req.cookies && req.cookies.jwt) {
    try {
      const decoded = jwt.verify(req.cookies.jwt, process.env.JWT_SECRET);
      userId = decoded.id;
    } catch (error) {}
  }

  // Also accept Authorization: Bearer <token>
  if (!userId && req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
    try {
      const token = req.headers.authorization.split(' ')[1];
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      userId = decoded.id;
    } catch (error) {}
  }

  if (userId) {
    try {
      const user = await getCachedUser(userId);
      if (user) {
        // Enforce student panel blocking and temporary suspensions
        if (user.role === 'student') {
          const hasTempAccessToday = hasActiveTemporaryAccess(user, getISTDateStr());

          // 1. Disciplinary / Panel Block -> allow ONLY blocked resolution, upload & rules endpoints (unless granted 1-day temp access)
          if (user.isBlocked && !hasTempAccessToday) {
            const reqPath = String(req.originalUrl || req.baseUrl || req.path || '').split('?')[0];
            const isAllowedBlockedEndpoint =
              reqPath.startsWith('/api/disciplinary') ||
              reqPath.startsWith('/api/upload') ||
              reqPath.startsWith('/uploads') ||
              reqPath.startsWith('/api/uploads') ||
              reqPath === '/api/auth/profile' ||
              reqPath === '/api/auth/logout' ||
              reqPath === '/api/auth/student-access-logs';

            if (!isAllowedBlockedEndpoint) {
              return res.status(403).json({
                message: `Your student panel access has been blocked: ${user.blockReason || 'Disciplinary hold'}. Please upload and submit an explanation letter to your mentor to reopen your panel.`,
                isBlocked: true,
                blockType: user.blockType || 'manual',
                blockReason: user.blockReason,
                blockedAt: user.blockedAt,
                blockedForDateStr: user.blockedForDateStr || '',
                activeWarningCount: user.activeWarningCount || 0
              });
            }
          }

          // 2. Temporary suspension check (also respects 1-day emergency temp access)
          if (user.isSuspended && user.suspendedUntil && !hasTempAccessToday) {
            const now = new Date();
            if (new Date(user.suspendedUntil) > now) {
              return res.status(403).json({
                message: `Your student panel access has been suspended until ${new Date(user.suspendedUntil).toLocaleString()}. Reason: ${user.suspensionReason || 'Disciplinary hold'}`,
                isSuspended: true,
                suspendedUntil: user.suspendedUntil,
                suspensionReason: user.suspensionReason,
                suspendedAt: user.suspendedAt
              });
            } else {
              // Suspension time elapsed! Auto-lift suspension
              User.findByIdAndUpdate(user._id, {
                isSuspended: false,
                suspendedUntil: null,
                suspensionReason: '',
                suspendedAt: null,
                suspendedBy: null
              }).exec().catch(() => {});
              invalidateUserCache(user._id);
              user.isSuspended = false;
              user.suspendedUntil = null;
              user.suspensionReason = '';
            }
          }
        }

        req.user = user;
        return next();
      }
    } catch (error) {
      console.error(error);
      const mongoose = require('mongoose');
      if (mongoose.connection.readyState !== 1 || error?.name === 'MongooseError' || /buffering timed out|ECONNREFUSED|Topology/i.test(error?.message || '')) {
        return res.status(503).json({ message: 'Database connection unavailable. Please try again.' });
      }
    }
  }
  
  res.status(401).json({ message: 'Not authorized, no valid user ID or token' });
};

// Admin middleware
const admin = (req, res, next) => {
  if (req.user && req.user.role === 'admin') {
    next();
  } else {
    res.status(403).json({ message: 'Not authorized as an admin' });
  }
};

// Mentor middleware
const mentor = (req, res, next) => {
  if (req.user && req.user.role === 'mentor') {
    next();
  } else {
    res.status(403).json({ message: 'Not authorized as a mentor' });
  }
};

// Admin or Mentor middleware
const mentorOrAdmin = (req, res, next) => {
  if (req.user && (req.user.role === 'admin' || req.user.role === 'mentor')) {
    next();
  } else {
    res.status(403).json({ message: 'Not authorized as admin or mentor' });
  }
};

module.exports = { protect, admin, mentor, mentorOrAdmin, invalidateUserCache };
