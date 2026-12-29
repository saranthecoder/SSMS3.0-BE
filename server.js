const express = require('express');
const dns = require('dns');
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {}
const mongoose = require('mongoose');
const dotenv = require('dotenv');
const cookieParser = require('cookie-parser');
const compression = require('compression');
const connectDB = require('./config/db');

// Load env vars
dotenv.config();

// Connect to database
connectDB().then(async () => {
  const seedTraffic = require('./utils/seedTraffic');
  seedTraffic();
  try {
    const DailyWorkload = require('./models/DailyWorkload');
    const QuizAttempt = require('./models/QuizAttempt');
    const MobileCollectionSession = require('./models/MobileCollectionSession');
    const MobileCollectionRecord = require('./models/MobileCollectionRecord');
    const MobileDeposit = require('./models/MobileDeposit');
    const MobileDepositCommand = require('./models/MobileDepositCommand');
    const MobileDepositLogs = require('./models/MobileDepositLogs');
    await Promise.all([
      DailyWorkload.ensureClusterIndexes(),
      QuizAttempt.ensureAttemptIndexes(),
      MobileCollectionSession.createIndexes(),
      MobileCollectionRecord.createIndexes(),
      MobileDeposit.createIndexes(),
      MobileDepositCommand.createIndexes(),
      MobileDepositLogs.createIndexes()
    ]);
  } catch (err) {
    console.warn('Database index init warning:', err.message);
  }
});

const http = require('http');
const { Server } = require('socket.io');

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);
// Allow long-running streaming IDE compile/submit handlers (90s) while bounding idle sockets behind Render proxy
server.keepAliveTimeout = 61000;
server.headersTimeout = 65000;
server.requestTimeout = 95000;

// Socket.io setup
const io = new Server(server, {
  cors: {
    origin: (origin, callback) => callback(null, true),
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'x-user-id', 'x-request-id', 'X-Request-Id', 'Accept', 'Cookie', 'Origin'],
    credentials: true,
  }
});

// Import socket handlers
require('./sockets/socketHandlers')(io);

// Global Allow-All CORS & Preflight OPTIONS Middleware
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, x-user-id, x-request-id, X-Request-Id, Accept, Cookie, Origin, Access-Control-Allow-Origin, Cache-Control, Pragma');
  res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id, X-Total-Count');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  next();
});

// Middleware
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));
app.use(cookieParser());

// Full Express HTTP compression (gzip) across JSON, text, HTML, and static responses (> 1 KB)
app.use(compression({ threshold: 1024, level: 5 }));

const crypto = require('crypto');
const metricsService = require('./utils/metricsService');
const { createLoadShedder } = require('./middleware/loadShedder');
const loadShedder = createLoadShedder();

// Request ID, Response Time & Structured Telemetry Logging Middleware
app.use((req, res, next) => {
  const startHrTime = process.hrtime.bigint();

  // Propagate incoming X-Request-Id or assign a unique UUID
  const reqId = req.headers['x-request-id'] || crypto.randomUUID();
  req.id = reqId;
  res.setHeader('X-Request-Id', reqId);

  // Hook response completion to record latency and emit structured logs
  res.on('finish', () => {
    const endHrTime = process.hrtime.bigint();
    const durationMs = Number(endHrTime - startHrTime) / 1e6;

    // Record truthful operational metrics
    const reqPath = req.originalUrl || req.path || '';
    metricsService.recordRequest({
      path: reqPath,
      durationMs,
      statusCode: res.statusCode
    });

    // Structured logging: log all mutating requests, slow requests (>500ms), and non-probe application traffic
    const isProbe = metricsService.isProbePath(reqPath);
    if (!isProbe || res.statusCode >= 400 || durationMs > 500) {
      console.log(`[REQ] ${reqId} ${req.method} ${reqPath} -> ${res.statusCode} (${durationMs.toFixed(1)}ms)`);
    }
  });

  next();
});

// Admission control & memory-pressure shedding (keeps container alive with clean CORS 503 failover instead of OOM crashes)
app.use(loadShedder);

// Route files
const authRoutes = require('./routes/authRoutes');
const batchRoutes = require('./routes/batchRoutes');
const enrollmentRoutes = require('./routes/enrollmentRoutes');
const taskRoutes = require('./routes/taskRoutes');
const submissionRoutes = require('./routes/submissionRoutes');
const gradeRoutes = require('./routes/gradeRoutes');
const analyticsRoutes = require('./routes/analyticsRoutes');
const attendanceRoutes = require('./routes/attendanceRoutes');
const uploadRoutes = require('./routes/uploadRoutes');
const chatRoutes = require('./routes/chatRoutes');
const announcementRoutes = require('./routes/announcementRoutes');
const leetcodeRoutes = require('./routes/leetcodeRoutes');
const leaveRoutes = require('./routes/leaveRoutes');
const publicRoutes = require('./routes/publicRoutes');
const mockDriveRoutes = require('./routes/mockDriveRoutes');
const checkInAccessRoutes = require('./routes/checkInAccessRoutes');
const trafficRoutes = require('./routes/trafficRoutes');
const gamificationRoutes = require('./routes/gamificationRoutes');
const festivalThemeRoutes = require('./routes/festivalThemeRoutes');
const noteRoutes = require('./routes/noteRoutes');
const mentorRoutes = require('./routes/mentorRoutes');
const monitorAccessRoutes = require('./routes/monitorAccessRoutes');
const syllabusRoutes = require('./routes/syllabusRoutes');
const reportRoutes = require('./routes/reportRoutes');
const clusterRoutes = require('./routes/clusterRoutes');
const disciplinaryRoutes = require('./routes/disciplinaryRoutes');
const quizRoutes = require('./routes/quizRoutes');
const workloadPublicationRoutes = require('./routes/workloadPublicationRoutes');
const codeRoutes = require('./routes/codeRoutes');
const mobileCollectionRoutes = require('./routes/mobileCollectionRoutes');
const mobileDepositRoutes = require('./routes/mobileDepositRoutes');
const classWheelRoutes = require('./routes/classWheelRoutes');
const demoReviewRoutes = require('./routes/demoReviewRoutes');
const classTimerRoutes = require('./routes/classTimerRoutes');
const path = require('path');
const fs = require('fs');
const { Readable } = require('stream');
const cloudinary = require('cloudinary').v2;

if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
  });
}

const pipeWebStreamToResponse = async (webStream, res) => {
  if (!webStream) return false;
  const nodeStream = Readable.fromWeb(webStream);
  await new Promise((resolve, reject) => {
    nodeStream.on('error', reject);
    res.on('close', resolve);
    res.on('finish', resolve);
    nodeStream.pipe(res);
  });
  return true;
};

const streamCloudinaryFileToResponse = async (dbFile, filename, res) => {
  if (!dbFile?.cloudinaryUrl) return false;

  try {
    const cldRes = await fetch(dbFile.cloudinaryUrl);
    if (cldRes.ok && cldRes.body) {
      await pipeWebStreamToResponse(cldRes.body, res);
      return true;
    }
  } catch (err) {
    // Fallback to signed download URL below
  }

  // Cloudinary blocks unsigned PDF/ZIP delivery with 401 ACL failure; stream via signed private_download_url
  if (
    dbFile.cloudinaryPublicId &&
    process.env.CLOUDINARY_CLOUD_NAME &&
    process.env.CLOUDINARY_API_KEY &&
    process.env.CLOUDINARY_API_SECRET
  ) {
    const ext = path.extname(filename || dbFile.cloudinaryUrl || '').replace('.', '').toLowerCase();
    const format = ext || (dbFile.contentType === 'application/pdf' ? 'pdf' : '');
    const preferredOrder = dbFile.cloudinaryUrl.includes('/raw/upload/')
      ? ['raw', 'image']
      : ['image', 'raw'];

    for (const resourceType of preferredOrder) {
      try {
        const signedDownloadUrl = cloudinary.utils.private_download_url(
          dbFile.cloudinaryPublicId,
          format,
          { resource_type: resourceType, type: 'upload' }
        );
        const signedRes = await fetch(signedDownloadUrl);
        if (signedRes.ok && signedRes.body) {
          await pipeWebStreamToResponse(signedRes.body, res);
          return true;
        }
      } catch (err) {
        // try next resourceType
      }
    }
  }

  return false;
};

app.use('/api/auth', authRoutes);
app.use('/api/batches', batchRoutes);
app.use('/api/enrollments', enrollmentRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/submissions', submissionRoutes);
app.use('/api/grades', gradeRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/announcements', announcementRoutes);
app.use('/api/leetcode', leetcodeRoutes);
app.use('/api/leaves', leaveRoutes);
app.use('/api/public', publicRoutes);
app.use('/api/mock-drives', mockDriveRoutes);
app.use('/api/checkin-access', checkInAccessRoutes);
app.use('/api/traffic', trafficRoutes);
app.use('/api/gamification', gamificationRoutes);
app.use('/api/festival-themes', festivalThemeRoutes);
app.use('/api/notes', noteRoutes);
app.use('/api/mentors', mentorRoutes);
app.use('/api/monitor-access', monitorAccessRoutes);
app.use('/api/syllabus', syllabusRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/clusters', clusterRoutes);
app.use('/api/disciplinary', disciplinaryRoutes);
app.use('/api/quizzes', quizRoutes);
app.use('/api/workload-publications', workloadPublicationRoutes);
app.use('/api/code', codeRoutes);
app.use('/api/mobile-collection', mobileCollectionRoutes);
app.use('/api/mobile-deposit', mobileDepositRoutes);
app.use('/api/class-wheel', classWheelRoutes);
app.use('/api/demo-reviews', demoReviewRoutes);
app.use('/api/class-timer', classTimerRoutes);

// Custom Domain Proxy Route: Serves Cloudinary / MongoDB / Disk files under your domain name
const Upload = require('./models/Upload');
const serveUploadedFile = async (req, res) => {
  try {
    const { filename } = req.params;
    const isPdf = filename.toLowerCase().endsWith('.pdf');

    const dbFile = await Upload.findOne({ filename }).select('-data').lean();
    if (dbFile) {
      res.setHeader('Content-Type', dbFile.contentType || (isPdf ? 'application/pdf' : 'image/jpeg'));
      res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
      if (isPdf || dbFile.contentType === 'application/pdf') {
        res.setHeader('Content-Disposition', `inline; filename="${filename.replace(/"/g, '')}"`);
      }

      // 1. If stored on Cloudinary: redirect standard images directly to Cloudinary CDN (zero Node proxy latency/RAM),
      // while keeping PDF/raw streaming proxy fallback for unsigned raw ACL compatibility.
      if (dbFile.cloudinaryUrl) {
        const isImageUpload = !isPdf &&
          !dbFile.cloudinaryUrl.includes('/raw/upload/') &&
          dbFile.contentType !== 'application/pdf' &&
          String(dbFile.contentType || '').toLowerCase().startsWith('image/');
        if (isImageUpload) {
          return res.redirect(302, dbFile.cloudinaryUrl);
        }
        const streamed = await streamCloudinaryFileToResponse(dbFile, filename, res);
        if (streamed) return;
      }

      // 2. Fallback: load binary payload from MongoDB only when Cloudinary unavailable or legacy Mongo upload
      const legacyBlob = await Upload.findById(dbFile._id).select('+data').lean();
      if (legacyBlob?.data && legacyBlob.data.length > 0) {
        return res.send(legacyBlob.data);
      }
    }

    // 3. Fallback to physical disk file (for backward compatibility)
    const filePath = path.join(__dirname, 'uploads', filename);
    if (fs.existsSync(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
      return res.sendFile(filePath);
    }

    // 4. For missing legacy uploaded images (e.g. stale profile avatars), return fallback logo instead of 404 console spam
    if (/\.(png|jpe?g|gif|webp|avif|svg)$/i.test(filename || '')) {
      const fallbackLogoPath = path.join(__dirname, '..', 'SSMS-FE', 'public', 'logo.png');
      if (fs.existsSync(fallbackLogoPath)) {
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Cache-Control', 'public, max-age=300');
        return res.sendFile(fallbackLogoPath);
      }
      res.setHeader('Content-Type', 'image/svg+xml');
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.status(200).send(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#0f172a"/><text x="32" y="39" font-family="sans-serif" font-size="22" font-weight="bold" text-anchor="middle" fill="#e2e8f0">SR</text></svg>'
      );
    }

    // 5. Not found
    res.removeHeader('Content-Type');
    return res.status(404).send('File not found: ' + filename);
  } catch (error) {
    console.error('Error serving file:', error);
    res.removeHeader('Content-Type');
    res.status(500).send('Server Error');
  }
};

app.get('/uploads/:filename', serveUploadedFile);
app.get('/api/uploads/:filename', serveUploadedFile);

// Root route
app.get('/', (req, res) => {
  res.send('LMS API is running');
});

// Liveness probe (checks process responsiveness without dependencies)
app.get(['/health/live', '/api/health/live', '/health/liveness', '/api/health/liveness'], (req, res) => {
  res.status(200).json({
    status: 'alive',
    uptime: Math.floor(process.uptime()),
    timestamp: Date.now()
  });
});

// Readiness probe (verifies database dependency and reports basic operational telemetry)
app.get(['/health/ready', '/api/health/ready', '/health/readiness', '/api/health/readiness'], (req, res) => {
  const isDbReady = mongoose.connection.readyState === 1;
  const metrics = metricsService.getSnapshot();
  if (isDbReady) {
    return res.status(200).json({
      status: 'ready',
      apiVersion: trafficRoutes.BACKEND_API_VERSION || '3.2.0',
      uptime: Math.floor(process.uptime()),
      dependencies: { database: 'connected' },
      timestamp: Date.now(),
      cpuPercent: metrics.cpuPercent,
      memoryPercent: metrics.memoryPercent,
      appRequests: metrics.appRequests,
      appRpm: metrics.appRpm,
      avgProcessingLatencyMs: metrics.avgProcessingLatencyMs
    });
  } else {
    return res.status(503).json({
      status: 'not_ready',
      uptime: Math.floor(process.uptime()),
      dependencies: { database: 'disconnected' },
      timestamp: Date.now(),
      cpuPercent: metrics.cpuPercent,
      memoryPercent: metrics.memoryPercent,
      appRequests: metrics.appRequests,
      appRpm: metrics.appRpm,
      avgProcessingLatencyMs: metrics.avgProcessingLatencyMs
    });
  }
});

// Backward-compatible general health probe
app.get(['/health', '/api/health'], (req, res) => {
  const isDbReady = mongoose.connection.readyState === 1;
  const metrics = metricsService.getSnapshot();
  const statusCode = isDbReady ? 200 : 503;
  res.status(statusCode).json({
    status: isDbReady ? 'ok' : 'degraded',
    apiVersion: trafficRoutes.BACKEND_API_VERSION || '3.2.0',
    uptime: Math.floor(process.uptime()),
    ready: isDbReady,
    timestamp: Date.now(),
    cpuPercent: metrics.cpuPercent,
    memoryPercent: metrics.memoryPercent,
    processRssMb: metrics.processRssMb,
    heapUsedMb: metrics.heapUsedMb,
    loadShedder: loadShedder.getStats(),
    caches: getCacheRegistryStats(),
    appRequests: metrics.appRequests,
    appRpm: metrics.appRpm,
    avgProcessingLatencyMs: metrics.avgProcessingLatencyMs
  });
});

// Global Express JSON Error Handler (prevents HTML stack traces or unhandled async throws from crashing Node)
app.use((err, req, res, next) => {
  console.error(`[EXPRESS ERROR] ${req?.method || ''} ${req?.originalUrl || ''}:`, err?.message || err);
  if (res.headersSent) {
    return next(err);
  }
  const statusCode = Number(err?.status || err?.statusCode) || (err?.type === 'entity.parse.failed' ? 400 : 500);
  res.status(statusCode).json({
    message: statusCode >= 500 ? 'Internal server error' : (err?.message || 'Request failed')
  });
});

const PORT = process.env.PORT || 3000;

// Setup node-cron for LeetCode streak logic
const cron = require('node-cron');
const Leetcode = require('./models/Leetcode');
const LeetcodeSubmission = require('./models/LeetcodeSubmission');
const Enrollment = require('./models/Enrollment');
const User = require('./models/User');
const Attendance = require('./models/Attendance');

const getISTDateStr = (date = new Date()) => {
  const istTime = new Date(date.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const year = istTime.getFullYear();
  const month = String(istTime.getMonth() + 1).padStart(2, '0');
  const day = String(istTime.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

// Distributed background job coordinator
const { runDistributedJob } = require('./utils/distributedJobRunner');
const { trimAllCaches, getCacheRegistryStats } = require('./utils/responseCache');

const MEMORY_SOFT_TRIM_RSS_MB = Number(process.env.MEMORY_SOFT_TRIM_RSS_MB) || 320;
const MEMORY_CRON_SKIP_RSS_MB = Number(process.env.MEMORY_CRON_SKIP_RSS_MB) || 350;

const getCurrentRssMb = () => Math.round(process.memoryUsage().rss / (1024 * 1024));

const isMemoryTooHighForCron = (jobLabel = 'cron') => {
  let rssMb = getCurrentRssMb();
  if (rssMb >= MEMORY_SOFT_TRIM_RSS_MB) {
    trimAllCaches({ aggressive: true });
    rssMb = getCurrentRssMb();
  }
  if (rssMb >= MEMORY_CRON_SKIP_RSS_MB) {
    console.warn(`[MemoryWatchdog] Deferring ${jobLabel} because RSS is ${rssMb} MB (limit ${MEMORY_CRON_SKIP_RSS_MB} MB) — letting peer cluster nodes take lock.`);
    return true;
  }
  return false;
};

// Proactive background RSS watchdog (runs every 30s without blocking exit)
const memoryWatchdogTimer = setInterval(() => {
  const rssMb = getCurrentRssMb();
  if (rssMb >= MEMORY_SOFT_TRIM_RSS_MB) {
    trimAllCaches({ aggressive: true });
    if (typeof global.gc === 'function') {
      try { global.gc(); } catch {}
    }
    const postTrimMb = getCurrentRssMb();
    console.warn(`[MemoryWatchdog] High RSS (${rssMb} MB >= ${MEMORY_SOFT_TRIM_RSS_MB} MB) — cleared caches -> ${postTrimMb} MB.`);
  }
}, 30 * 1000);
if (typeof memoryWatchdogTimer.unref === 'function') {
  memoryWatchdogTimer.unref();
}

// Run every day at exactly 12:00 AM (midnight) for Attendance reset (single instance lease)
cron.schedule('0 0 * * *', async () => {
  await runDistributedJob('attendance_midnight_reset', 300000, 3600000, async () => {
    const now = new Date();
    const todayStr = getISTDateStr(now);

    // Find all 'In Progress' record IDs from before today cleanly, then process in small chunks
    const activeRecordIds = await Attendance.find({
      status: 'In Progress',
      dateStr: { $lt: todayStr }
    }).select('_id').lean();

    const { evaluateAttendanceRecord } = require('./controllers/attendanceController');

    for (let i = 0; i < activeRecordIds.length; i += 25) {
      const chunkIds = activeRecordIds.slice(i, i + 25).map(r => r._id);
      const chunkDocs = await Attendance.find({ _id: { $in: chunkIds } });
      for (const record of chunkDocs) {
        let elapsedSec = 0;
        if (record.isActive) {
          // Since cron runs exactly at midnight, use 'now' as the cutoff
          const durationMs = now.getTime() - new Date(record.lastCheckInTime).getTime();
          elapsedSec = Math.max(0, Math.floor(durationMs / 1000));
          record.checkOutTime = now;
          record.isActive = false;
        }
        record.isOnHold = false;
        record.holdReason = '';
        record.holdStartedAt = null;

        // Compute final status for the past day maintaining On-Site and WFH records separately
        evaluateAttendanceRecord(record, elapsedSec);
        await record.save();
      }
    }
  });
});

// NOTE: Previous-day unapproved absence blocking is intentionally mentor-initiated
// via Audit Absences preview & selective blocking (/api/disciplinary/audit-absences/preview + /run-absence-check)
// rather than automatic overnight blocking.


// Leetcode Deadline Cron Job - runs every hour (single instance lease, bulk query to avoid N+1)
const { selectLeetcodeStreakResetStudentIds } = require('./utils/leetcodeDeadlines');
cron.schedule('0 * * * *', async () => {
  await runDistributedJob('leetcode_hourly_streaks', 300000, 1800000, async () => {
    const expiredProblems = await Leetcode.find({
      deadline: { $lt: new Date() },
      processed: false
    }).select('_id batchId clusterId optionalForClusterB').lean();

    if (expiredProblems.length === 0) return;

    const processedIds = [];
    for (const problem of expiredProblems) {
      const enrollQuery = { batchId: problem.batchId, status: 'approved' };
      if (problem.clusterId) {
        enrollQuery.clusterId = problem.clusterId;
      }
      const [enrollments, submittedIds] = await Promise.all([
        Enrollment.find(enrollQuery)
          .populate('clusterId', 'name workloadType')
          .select('studentId clusterId clusterNameSnapshot')
          .lean(),
        LeetcodeSubmission.distinct('studentId', { problemId: problem._id })
      ]);

      const missingStudentIds = selectLeetcodeStreakResetStudentIds({
        problem,
        enrollments,
        submittedStudentIds: submittedIds
      });

      if (missingStudentIds.length > 0) {
        await User.updateMany(
          { _id: { $in: missingStudentIds }, codingStreak: { $ne: 0 } },
          { $set: { codingStreak: 0 } }
        );
      }
      processedIds.push(problem._id);
    }

    if (processedIds.length > 0) {
      await Leetcode.updateMany(
        { _id: { $in: processedIds } },
        { $set: { processed: true } }
      );
    }
  });
});

// Daily 10:00 AM IST SRST (SaRu Service Tax) — 10% for every full 5 lakh slab paid automatically to Mentor
const { processDailySrstCollection } = require('./utils/dailySrstHelper');
cron.schedule('0 10 * * *', async () => {
  await runDistributedJob('daily_10am_srst_cron', 120000, 3600000, async () => {
    try {
      const summary = await processDailySrstCollection({ now: new Date(), force: false });
      if (summary.processedCount > 0) {
        console.log(`[Daily SRST] Collected ${summary.totalCollected.toLocaleString()} coins from ${summary.processedCount} student(s) for ${summary.dateKey}`);
      }
    } catch (err) {
      console.error('[Daily SRST] cron error:', err.message);
    }
  });
}, { timezone: 'Asia/Kolkata' });

// Auto-Schedule WFH Access & On-Site Auto-Checkout Check - runs every minute coordinated across replicas
cron.schedule('* * * * *', async () => {
  await runDistributedJob('minute_workload_maintenance_cron', 55000, 45000, async () => {
    try {
      const DailyWorkload = require('./models/DailyWorkload');
      const socketHandlers = require('./sockets/socketHandlers');
      const {
        triggerAutoWfhGrant,
        triggerAutoOnsiteCheckoutAndRevoke,
        getISTTimeStr,
        getISTDateStr
      } = require('./controllers/checkInAccessController');
      const { normalizeHHmm } = require('./utils/autoWfhScheduler');
      const dateStr = getISTDateStr();
      const currentISTTime = getISTTimeStr();

      const [pendingWorkloads, pendingOnsiteCheckouts] = await Promise.all([
        DailyWorkload.find({
          dateStr,
          autoWfhEnabled: true,
          autoWfhGranted: { $ne: true }
        }).select('batchId clusterId autoWfhTime').lean(),
        DailyWorkload.find({
          dateStr,
          autoOnsiteCheckoutEnabled: true,
          autoOnsiteCheckoutDone: { $ne: true }
        }).select('batchId clusterId autoOnsiteCheckoutTime').lean()
      ]);

      for (const dw of pendingWorkloads) {
        if (normalizeHHmm(dw.autoWfhTime, '19:00') <= currentISTTime) {
          await triggerAutoWfhGrant(dw.batchId, dateStr, dw.clusterId || null);
        }
      }

      for (const dw of pendingOnsiteCheckouts) {
        if (normalizeHHmm(dw.autoOnsiteCheckoutTime, '17:00') <= currentISTTime) {
          await triggerAutoOnsiteCheckoutAndRevoke(dw.batchId, dateStr, dw.clusterId || null);
        }
      }

      // End-of-day automatic claim of unlocked SaRu Workload Bonus coins (today >= 23:58 IST + once-daily yesterday catch-up)
      const { autoClaimWorkloadBonusesForDate } = require('./controllers/taskController');
      const { getPreviousISTDateStr } = require('./utils/workloadBonusHelper');
      const yesterdayStr = getPreviousISTDateStr(dateStr);
      await runDistributedJob(`workload_bonus_eod_${yesterdayStr}`, 120000, 12 * 3600 * 1000, async () => {
        await autoClaimWorkloadBonusesForDate(yesterdayStr);
      });
      if (currentISTTime >= '23:58') {
        await runDistributedJob(`workload_bonus_eod_${dateStr}`, 90000, 90000, async () => {
          await autoClaimWorkloadBonusesForDate(dateStr);
        });
      }

      // Auto-relock expired 1-hour Emergency PIN mobile unlocks
      const { reconcileExpiredEmergencyUnlocks } = require('./controllers/mobileDepositController');
      await reconcileExpiredEmergencyUnlocks(new Date());

      // Auto-clear expired Under Maintenance mode and broadcast restoration
      const TrafficConfig = require('./models/TrafficConfig');
      const expiredCfg = await TrafficConfig.findOneAndUpdate(
        { 'maintenanceMode.enabled': true, 'maintenanceMode.endsAt': { $ne: null, $lte: new Date() } },
        { $set: { 'maintenanceMode.enabled': false, 'maintenanceMode.endsAt': null } },
        { returnDocument: 'after' }
      );
      if (expiredCfg) {
        if (typeof trafficRoutes.invalidatePublicConfigCache === 'function') {
          trafficRoutes.invalidatePublicConfigCache();
        }
        try {
          socketHandlers.broadcast('maintenance-updated', {
            enabled: false,
            endsAt: null,
            message: '',
            startedAt: null,
            startedByName: ''
          });
        } catch {}
      }
    } catch (err) {
      console.error('Auto-Schedule WFH/Onsite cron error:', err.message);
    }
  });
});

// Self-ping to keep server awake on Render free tier
const selfPing = () => {
  // Only self-ping when running in deployed production environment on Render
  const envUrl = process.env.RENDER_EXTERNAL_URL;
  if (!envUrl) return; // Do not self-ping remote instances in local development
  
  setInterval(async () => {
    try {
      const cleanUrl = envUrl.endsWith('/') ? envUrl.slice(0, -1) : envUrl;
      const pingEndpoint = `${cleanUrl}/api/traffic/public-config`;
      const res = await fetch(pingEndpoint);
      console.log(`Self-ping to keep awake [${pingEndpoint}]: Status ${res.status}`);
    } catch (err) {
      console.error(`Self-ping keep-awake failed: ${err.message}`);
    }
  }, 14 * 60 * 1000); // Trigger every 14 minutes
};

// Initiate self-pinging routine
selfPing();

// Background cluster health probe (runs every 5 minutes via distributed lock so nodes never go stale when no admin tab is open)
if (typeof trafficRoutes.probeRegisteredServers === 'function') {
  const selfHost = (() => {
    try {
      return process.env.RENDER_EXTERNAL_URL ? new URL(process.env.RENDER_EXTERNAL_URL).host : '';
    } catch {
      return '';
    }
  })();
  setTimeout(() => {
    runDistributedJob('cluster_health_probe', 45000, 150000, async () => {
      await trafficRoutes.probeRegisteredServers(selfHost);
    });
  }, 3000);
  setInterval(async () => {
    if (isMemoryTooHighForCron('cluster_health_probe')) return;
    await runDistributedJob('cluster_health_probe', 45000, 150000, async () => {
      await trafficRoutes.probeRegisteredServers(selfHost);
    });
  }, 3 * 60 * 1000);
}

// Auto-Checkout & Batch Lifecycle Routine: Runs every 60 seconds with distributed lock coordination across instances
const { processBatchAutoCheckouts, autoCloseAllOldSessions } = require('./controllers/attendanceController');
const { autoCloseExpiredBatches } = require('./controllers/batchController');
const { evaluatePendingSubmissionsWithSaruAI } = require('./controllers/gradeController');
const { sweepQueuedCodingSubmissions } = require('./utils/codingAsyncEvaluator');
setInterval(async () => {
  if (isMemoryTooHighForCron('batch_auto_checkout')) return;
  await runDistributedJob('batch_auto_checkout', 110000, 90000, async () => {
    await processBatchAutoCheckouts();
    await autoCloseAllOldSessions();
    await autoCloseExpiredBatches();
  });
}, 120000);

// Automatic SaRu AI Grading Fallback Sweep (immediate grading already triggers on submit)
setTimeout(() => {
  if (isMemoryTooHighForCron('saru_auto_grade_pending_boot')) return;
  runDistributedJob('saru_auto_grade_pending', 50000, 45000, async () => {
    await evaluatePendingSubmissionsWithSaruAI({ batchLimit: 60 });
  });
}, 4000);
setInterval(async () => {
  if (isMemoryTooHighForCron('saru_auto_grade_pending')) return;
  await runDistributedJob('saru_auto_grade_pending', 50000, 45000, async () => {
    await evaluatePendingSubmissionsWithSaruAI({ batchLimit: 60 });
  });
}, 60000);

// Background SaRu IDE Coding Queue Recovery Sweep (handles queued/interrupted async submissions)
setTimeout(() => {
  if (isMemoryTooHighForCron('coding_async_eval_sweep_boot')) return;
  runDistributedJob('coding_async_eval_sweep', 40000, 30000, async () => {
    await sweepQueuedCodingSubmissions({ limit: 12 });
  });
}, 8000);
setInterval(async () => {
  if (isMemoryTooHighForCron('coding_async_eval_sweep')) return;
  await runDistributedJob('coding_async_eval_sweep', 40000, 30000, async () => {
    await sweepQueuedCodingSubmissions({ limit: 12 });
  });
}, 35000);

// Auto Cloudinary Migration Routine (single execution across instances)
const migrateFilesToCloudinary = require('./scripts/migrateToCloudinary');
setTimeout(async () => {
  await runDistributedJob('cloudinary_migration', 600000, 86400000, async () => {
    await migrateFilesToCloudinary();
  });
}, 5000);

// Ensure isolated "SaRu AI - student" test account exists in every batch
const { ensureSaruTestStudentForAllBatches } = require('./utils/saruTestStudent');
setTimeout(async () => {
  await runDistributedJob('ensure_saru_test_students', 90000, 90000, async () => {
    const res = await ensureSaruTestStudentForAllBatches();
    if (res?.createdUsers > 0 || res?.createdEnrollments > 0) {
      console.log(`[SaRuTestStudent] Synced ${res.ensuredCount}/${res.totalBatches} batches (+${res.createdUsers} users, +${res.createdEnrollments} enrollments).`);
    }
  });
}, 6000);

server.listen(PORT, () => {
  console.log(`Server running in ${process.env.NODE_ENV || 'development'} mode on port ${PORT}`);
});

// Graceful shutdown for zero-downtime cloud deployments (Render / Docker / PM2)
let shuttingDown = false;
const gracefulShutdown = (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Shutdown] Received ${signal}, draining active connections...`);
  server.close(async () => {
    try {
      await mongoose.connection.close(false);
    } catch {}
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 8000).unref();
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  console.error('[Process] Unhandled Promise Rejection prevented crash:', reason?.stack || reason?.message || reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception:', err?.stack || err?.message || err);
  // Fatal port/bind errors cannot recover in place
  if (err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
    process.exit(1);
  }
});
