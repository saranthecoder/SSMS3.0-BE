const metricsService = require('../utils/metricsService');

const HEAVY_PATH_PREFIXES = [
  '/api/code/',
  '/api/reports',
  '/api/analytics',
  '/api/upload',
  '/api/tasks/parse-',
  '/api/tasks/bulk',
  '/api/quizzes/parse-',
  '/api/workload-publications'
];

const isHeavyEndpoint = (reqPath = '') => {
  const clean = String(reqPath || '').split('?')[0].toLowerCase();
  return HEAVY_PATH_PREFIXES.some((prefix) => clean.startsWith(prefix));
};

const isExemptFromShedding = (method = '', reqPath = '') => {
  if (String(method).toUpperCase() === 'OPTIONS') return true;
  const clean = String(reqPath || '').split('?')[0];
  if (metricsService.isProbePath(clean)) return true;
  return (
    clean === '/api/traffic/maintenance' ||
    clean === '/api/auth/logout'
  );
};

const extractClientKey = (req) => {
  const userId = req?.headers?.['x-user-id'] || req?.user?._id;
  if (userId) return `u:${String(userId)}`;
  const fwd = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = fwd || req?.ip || req?.socket?.remoteAddress || 'unknown';
  return `ip:${ip}`;
};

/**
 * Creates a lightweight admission controller & load shedder for 512 MB single-core containers.
 * Prevents OOM kills and event-loop stalls by gracefully rejecting excess work with HTTP 503 + Retry-After
 * so client Axios failover switches cleanly to healthier backend nodes.
 */
const createLoadShedder = (options = {}) => {
  const maxRssMb = Number(options.maxRssMb ?? process.env.MAX_RSS_MB) || 410;
  const maxInflight = Number(options.maxInflight ?? process.env.MAX_INFLIGHT_REQUESTS) || 85;
  const maxHeavyInflight = Number(options.maxHeavyInflight ?? process.env.MAX_HEAVY_INFLIGHT) || 24;
  const maxRpmPerKey = Number(options.maxRpmPerKey ?? process.env.MAX_RPM_PER_KEY) || 240;
  const getMemoryRssMb = options.getMemoryRssMb || (() => Math.round(process.memoryUsage().rss / (1024 * 1024)));

  let activeRequests = 0;
  let activeHeavyRequests = 0;
  let totalShedCount = 0;
  const rateBuckets = new Map();

  const sendShedResponse = (req, res, status, reason, retryAfterSec = 4) => {
    totalShedCount += 1;
    const origin = req?.headers?.origin;
    if (origin && !res.getHeader('Access-Control-Allow-Origin')) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    }
    res.setHeader('Retry-After', String(retryAfterSec));
    return res.status(status).json({
      message: reason,
      overloaded: true,
      retryAfterSeconds: retryAfterSec
    });
  };

  const checkRateWindow = (key, now) => {
    let bucket = rateBuckets.get(key);
    if (!bucket || (now - bucket.windowStart) >= 60000) {
      if (!bucket && rateBuckets.size >= 2500) {
        const oldestKey = rateBuckets.keys().next().value;
        rateBuckets.delete(oldestKey);
      }
      bucket = { windowStart: now, count: 1 };
      rateBuckets.set(key, bucket);
      return true;
    }
    bucket.count += 1;
    return bucket.count <= maxRpmPerKey;
  };

  const middleware = (req, res, next) => {
    const reqPath = req.originalUrl || req.path || '';
    if (isExemptFromShedding(req.method, reqPath)) {
      return next();
    }

    const rssMb = getMemoryRssMb();
    if (rssMb >= maxRssMb) {
      if (typeof global.gc === 'function') {
        try { global.gc(); } catch {}
      }
      return sendShedResponse(
        req,
        res,
        503,
        'Server memory near capacity. Retrying on an alternate node...',
        5
      );
    }

    if (activeRequests >= maxInflight) {
      return sendShedResponse(
        req,
        res,
        503,
        'Server busy handling peak traffic. Retrying on another healthy node...',
        3
      );
    }

    const heavy = isHeavyEndpoint(reqPath);
    if (heavy && activeHeavyRequests >= maxHeavyInflight) {
      return sendShedResponse(
        req,
        res,
        503,
        'Heavy compute queue busy on this node. Routing to another server...',
        4
      );
    }

    if (!checkRateWindow(extractClientKey(req), Date.now())) {
      return sendShedResponse(
        req,
        res,
        429,
        'Too many requests in a short window. Please wait a few seconds.',
        5
      );
    }

    activeRequests += 1;
    if (heavy) activeHeavyRequests += 1;

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeRequests = Math.max(0, activeRequests - 1);
      if (heavy) activeHeavyRequests = Math.max(0, activeHeavyRequests - 1);
    };

    res.on('finish', release);
    res.on('close', release);
    return next();
  };

  middleware.getStats = () => ({
    activeRequests,
    activeHeavyRequests,
    totalShedCount,
    maxRssMb,
    maxInflight,
    maxHeavyInflight
  });

  return middleware;
};

module.exports = {
  createLoadShedder,
  isHeavyEndpoint,
  isExemptFromShedding
};
