const os = require('os');
const mongoose = require('mongoose');
const StudentReport = require('../models/StudentReport');
const ReportConfig = require('../models/ReportConfig');
const ReportJob = require('../models/ReportJob');
const Batch = require('../models/Batch');
const User = require('../models/User');
const JobLock = require('../models/JobLock');
const socketHandlers = require('../sockets/socketHandlers');
const { createManagedCache } = require('../utils/responseCache');
const {
  DEFAULT_WEIGHTS,
  toISTDateStr,
  resolvePeriodDates,
  computeBatchPerformanceReports,
  fetchLatestReportSummaries,
  fetchBatchReportPeriods,
  resolveBatchPeriodSelection
} = require('../services/reportAnalyticsService');

const BATCH_REPORTS_CACHE_TTL_MS = 30000;
const batchReportsCache = createManagedCache('batchReportsCache', {
  maxEntries: 40,
  defaultTtlMs: BATCH_REPORTS_CACHE_TTL_MS,
  maxBytes: 6 * 1024 * 1024
});

const safeInvalidateMonitorCache = (batchId = null) => {
  if (batchId) {
    const prefix = `${String(batchId)}_`;
    for (const key of batchReportsCache.keys()) {
      if (key.startsWith(prefix)) batchReportsCache.delete(key);
    }
  } else {
    batchReportsCache.clear();
  }
  try {
    const { invalidateMonitorCache } = require('./publicController');
    if (typeof invalidateMonitorCache === 'function') {
      invalidateMonitorCache();
    }
  } catch {}
};

const INSTANCE_ID = `${os.hostname()}_${process.pid}`;

// In-memory live progress cache so GET /api/reports/jobs/:jobId never hammers MongoDB during polling
const activeReportJobs = new Map();
const setActiveJobSnapshot = (jobId, snapshot) => {
  const key = String(jobId);
  activeReportJobs.set(key, { ...snapshot, _id: key, updatedAt: Date.now() });
  if (snapshot.status === 'completed' || snapshot.status === 'failed') {
    setTimeout(() => {
      activeReportJobs.delete(key);
    }, 5 * 60 * 1000).unref?.();
  }
};

const verifyBatchAuthorization = async (user, batchId) => {
  if (!batchId || !mongoose.Types.ObjectId.isValid(batchId)) {
    return { ok: false, status: 400, message: 'Invalid batchId' };
  }
  const batch = await Batch.findById(batchId).select('batchName startDate mentorId mentors').lean();
  if (!batch) {
    return { ok: false, status: 404, message: 'Batch not found' };
  }
  if (user.role === 'admin') {
    return { ok: true, batch };
  }
  if (user.role === 'mentor') {
    const uid = user._id.toString();
    const bid = batchId.toString();
    const isLead = batch.mentorId && batch.mentorId.toString() === uid;
    const isCoMentor = Array.isArray(batch.mentors) && batch.mentors.some(m => m && m.toString() === uid);
    const isInUserBatches = Array.isArray(user.batches) && user.batches.some(b => b && b.toString() === bid);
    if (isLead || isCoMentor || isInUserBatches) {
      return { ok: true, batch };
    }
  }
  return { ok: false, status: 403, message: 'Not authorized to access reports for this batch' };
};

const getEffectiveWeights = async (batchId) => {
  const batchConfig = batchId
    ? await ReportConfig.findOne({ scope: 'batch', batchId }).lean()
    : null;
  if (batchConfig?.weights) return batchConfig.weights;
  const globalConfig = await ReportConfig.findOne({ scope: 'global' }).lean();
  return globalConfig?.weights || DEFAULT_WEIGHTS;
};

// @desc    Get released performance reports for logged-in student
// @route   GET /api/reports/my
// @access  Private (Student)
const getMyReports = async (req, res) => {
  try {
    const { reportType, page = 1, limit = 20 } = req.query;
    const query = {
      studentId: req.user._id,
      status: 'released'
    };
    if (reportType && ['weekly', 'monthly', 'cumulative'].includes(reportType)) {
      query.reportType = reportType;
    }

    const skip = (Math.max(1, Number(page)) - 1) * Math.min(50, Number(limit));
    const [reports, total] = await Promise.all([
      StudentReport.find(query)
        .populate('batchId', 'batchName')
        .populate('releasedBy', 'name role')
        .sort({ endDate: -1, releasedAt: -1 })
        .skip(skip)
        .limit(Math.min(50, Number(limit)))
        .lean(),
      StudentReport.countDocuments(query)
    ]);

    res.json({
      reports,
      total,
      page: Number(page),
      pages: Math.ceil(total / Math.min(50, Number(limit)))
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// @desc    Get single performance report by ID (role-enforced)
// @route   GET /api/reports/:id
// @access  Private (Student/Mentor/Admin)
const getReportById = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid report ID' });
    }

    const report = await StudentReport.findById(req.params.id)
      .populate('studentId', 'name email rollNumber')
      .populate('batchId', 'batchName mentorId mentors')
      .populate('generatedBy', 'name role')
      .populate('releasedBy', 'name role')
      .lean();

    if (!report) {
      return res.status(404).json({ message: 'Report not found' });
    }

    if (req.user.role === 'student') {
      if (report.studentId._id.toString() !== req.user._id.toString()) {
        return res.status(403).json({ message: 'Access denied: You can only view your own reports' });
      }
      if (report.status !== 'released') {
        return res.status(403).json({ message: 'This report has not been released yet' });
      }
      const updateOps = { $inc: { viewCount: 1 } };
      if (!report.viewedByStudentAt) {
        const viewedNow = new Date();
        report.viewedByStudentAt = viewedNow;
        updateOps.$set = { viewedByStudentAt: viewedNow };
      }
      report.viewCount = (report.viewCount || 0) + 1;
      await StudentReport.updateOne({ _id: report._id }, updateOps);
    } else if (req.user.role === 'mentor') {
      const auth = await verifyBatchAuthorization(req.user, report.batchId._id || report.batchId);
      if (!auth.ok) {
        return res.status(auth.status).json({ message: auth.message });
      }
    }

    // Hydrate cluster name & color (falling back to current enrollment if older snapshot lacked cluster metadata)
    require('../models/Cluster');
    const Enrollment = require('../models/Enrollment');
    const bId = report.batchId?._id || report.batchId;
    const sId = report.studentId?._id || report.studentId;
    if (bId && sId) {
      const enr = await Enrollment.findOne({ batchId: bId, studentId: sId, status: 'approved' })
        .populate('clusterId', 'name color isDeleted')
        .select('clusterId clusterNameSnapshot')
        .lean();
      const cDoc = enr?.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted ? enr.clusterId : null;
      const fallbackName = cDoc?.name || enr?.clusterNameSnapshot || '';
      const fallbackId = cDoc?._id || (enr?.clusterId || null);
      const fallbackColor = cDoc?.color || 'indigo';

      if (!report.clusterNameSnapshot && fallbackName) {
        report.clusterNameSnapshot = fallbackName;
      }
      if (!report.clusterId && fallbackId) {
        report.clusterId = fallbackId;
      }
      report.clusterColor = fallbackColor;
      if (report.dataSnapshot?.student) {
        if (!report.dataSnapshot.student.clusterName && (report.clusterNameSnapshot || fallbackName)) {
          report.dataSnapshot.student.clusterName = report.clusterNameSnapshot || fallbackName;
        }
        report.dataSnapshot.student.clusterColor = fallbackColor;
      }
    }

    res.json(report);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// @desc    Generate Weekly / Monthly / Cumulative reports for a batch (or selected students)
// @route   POST /api/reports/generate
// @access  Private (Mentor/Admin)
const generateReports = async (req, res) => {
  const {
    batchId,
    reportType = 'weekly',
    startDate,
    endDate,
    month,
    weekStart,
    studentIds,
    clusterId,
    regenerate = false,
    asyncJob = false
  } = req.body;

  if (!['weekly', 'monthly', 'cumulative'].includes(reportType)) {
    return res.status(400).json({ message: 'Invalid reportType. Must be weekly, monthly, or cumulative.' });
  }

  const auth = await verifyBatchAuthorization(req.user, batchId);
  if (!auth.ok) {
    return res.status(auth.status).json({ message: auth.message });
  }

  const batchStartStr = auth.batch.startDate
    ? toISTDateStr(auth.batch.startDate)
    : undefined;

  let period;
  try {
    period = resolvePeriodDates({
      reportType,
      startDate,
      endDate,
      month,
      weekStart,
      joiningDate: batchStartStr
    });
  } catch (periodErr) {
    return res.status(periodErr.statusCode || 400).json({ message: periodErr.message });
  }

  const isSingleStudent = Array.isArray(studentIds) && studentIds.length === 1;
  const lockName = isSingleStudent
    ? `report_gen_${batchId}_${reportType}_${period.periodKey}_${String(studentIds[0])}`
    : `report_gen_${batchId}_${reportType}_${period.periodKey}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 120000); // 2 min distributed lease

  let lockAcquired = false;
  let handoffToAsyncWorker = false;
  try {
    let lock = null;
    try {
      lock = await JobLock.findOneAndUpdate(
        {
          _id: lockName,
          $or: [{ expiresAt: { $lt: now } }, { lockedBy: INSTANCE_ID }]
        },
        { $set: { lockedBy: INSTANCE_ID, lockedAt: now, expiresAt, lastRunAt: now } },
        { upsert: true, returnDocument: 'after' }
      );
    } catch (lockErr) {
      if (lockErr?.code === 11000) {
        return res.status(409).json({ message: 'Report generation for this batch & period is already in progress on another worker.' });
      }
      throw lockErr;
    }

    if (!lock) {
      return res.status(409).json({ message: 'Report generation for this batch & period is already in progress on another worker.' });
    }
    lockAcquired = true;

    const weights = await getEffectiveWeights(batchId);
    let effectiveStudentIdsFilter = Array.isArray(studentIds) && studentIds.length > 0 ? studentIds : null;
    if (!effectiveStudentIdsFilter && clusterId && clusterId !== 'all') {
      const Enrollment = require('../models/Enrollment');
      const enrollClusterFilter = {
        batchId,
        status: 'approved',
        clusterId: clusterId === 'unassigned' ? null : clusterId
      };
      const clusterEnrs = await Enrollment.find(enrollClusterFilter).select('studentId').lean();
      effectiveStudentIdsFilter = clusterEnrs.map(e => e.studentId).filter(Boolean);
      if (effectiveStudentIdsFilter.length === 0) {
        return res.status(400).json({ message: 'No approved students found in the selected cluster.' });
      }
    }

    if (asyncJob) {
      // Create job & hand off immediately so the HTTP request never hits a MongoDB timeout
      const job = await ReportJob.create({
        jobKey: lockName,
        batchId,
        reportType,
        periodKey: period.periodKey,
        startDate: period.startDate,
        endDate: period.endDate,
        status: 'processing',
        totalStudents: effectiveStudentIdsFilter ? effectiveStudentIdsFilter.length : 0,
        processedStudents: 0,
        currentStudentName: 'Computing batch metrics & rankings...',
        currentStudentRoll: '',
        requestedBy: req.user._id,
        instanceId: INSTANCE_ID,
        startedAt: new Date()
      });

      handoffToAsyncWorker = true;
      res.status(202).json({
        success: true,
        async: true,
        jobId: job._id,
        period,
        totalStudents: effectiveStudentIdsFilter ? effectiveStudentIdsFilter.length : 0
      });

      // Run computation + student-by-student persistence in background on this worker
      (async () => {
        try {
          let studentReports = [];
          let computeErr = null;
          for (let attempt = 1; attempt <= 2; attempt++) {
            try {
              const computed = await computeBatchPerformanceReports({
                batchId,
                reportType,
                startDate: period.startDate,
                endDate: period.endDate,
                weights,
                studentIdsFilter: effectiveStudentIdsFilter
              });
              studentReports = computed.studentReports || [];
              computeErr = null;
              break;
            } catch (e) {
              computeErr = e;
              const isTimeout = /timed out|ETIMEDOUT|ECONNRESET|socket/i.test(e?.message || '');
              if (attempt === 1 && isTimeout) {
                await new Promise(r => setTimeout(r, 800));
                continue;
              }
              throw e;
            }
          }
          if (computeErr) throw computeErr;

          const total = studentReports.length;
          setActiveJobSnapshot(job._id, {
            status: 'processing',
            totalStudents: total,
            processedStudents: 0,
            createdCount: 0,
            reusedCount: 0,
            currentStudentName: total > 0 ? 'Saving student snapshots one by one...' : 'No students found',
            currentStudentRoll: '',
            recentEntries: []
          });
          await ReportJob.updateOne(
            { _id: job._id },
            {
              $set: {
                totalStudents: total,
                currentStudentName: total > 0 ? 'Saving student snapshots one by one...' : 'No students found'
              }
            }
          ).catch(() => {});
          try {
            socketHandlers.emitToUser(req.user._id.toString(), 'report-gen-progress', {
              jobId: job._id.toString(),
              status: 'processing',
              totalStudents: total,
              processedStudents: 0,
              createdCount: 0,
              reusedCount: 0,
              currentStudentName: total > 0 ? 'Saving student snapshots one by one...' : 'No students found',
              currentStudentRoll: '',
              recentEntries: []
            });
          } catch {}

          // Fetch latest existing version per student in a single bulk query
          const existingReports = await StudentReport.find({
            batchId,
            reportType,
            periodKey: period.periodKey
          })
            .sort({ version: -1 })
            .lean();

          const latestByStudent = new Map();
          for (const r of existingReports) {
            const sid = String(r.studentId);
            if (!latestByStudent.has(sid)) {
              latestByStudent.set(sid, r);
            }
          }

          let createdCount = 0;
          let reusedCount = 0;
          const recentEntries = [];
          const dbUpdateInterval = 5; // Socket + memory cache update every student; DB writes batched every 5 students to prevent Atlas pool exhaustion

          for (let i = 0; i < total; i++) {
            const sr = studentReports[i];
            const sid = String(sr.student._id);
            const latest = latestByStudent.get(sid);
            const studentName = sr.student.name || 'Student';
            const studentRoll = sr.student.rollNumber || '';
            let action = 'generated';

            if (latest && !regenerate) {
              reusedCount++;
              action = 'existing';
            } else {
              const nextVersion = latest ? latest.version + 1 : 1;
              await StudentReport.create({
                studentId: sr.student._id,
                batchId,
                clusterId: sr.clusterId || null,
                clusterNameSnapshot: sr.clusterNameSnapshot || '',
                reportType,
                periodKey: period.periodKey,
                startDate: sr.effectiveStart,
                endDate: sr.effectiveEnd,
                joiningDate: sr.joiningDate,
                status: 'generated',
                version: nextVersion,
                dataSnapshot: sr.snapshot,
                scoringWeights: weights,
                dataCompleteness: sr.dataCompleteness,
                mentorFeedback: latest?.mentorFeedback || {},
                generatedBy: req.user._id,
                generatedAt: new Date()
              });
              createdCount++;
            }

            recentEntries.unshift({ name: studentName, rollNumber: studentRoll, action });
            if (recentEntries.length > 6) recentEntries.length = 6;

            setActiveJobSnapshot(job._id, {
              status: 'processing',
              totalStudents: total,
              processedStudents: i + 1,
              createdCount,
              reusedCount,
              currentStudentName: studentName,
              currentStudentRoll: studentRoll,
              recentEntries: [...recentEntries]
            });

            try {
              socketHandlers.emitToUser(req.user._id.toString(), 'report-gen-progress', {
                jobId: job._id.toString(),
                status: 'processing',
                totalStudents: total,
                processedStudents: i + 1,
                createdCount,
                reusedCount,
                currentStudentName: studentName,
                currentStudentRoll: studentRoll,
                recentEntries
              });
            } catch {}

            if ((i + 1) === 1 || (i + 1) % dbUpdateInterval === 0 || i + 1 === total) {
              await ReportJob.updateOne(
                { _id: job._id },
                {
                  $set: {
                    processedStudents: i + 1,
                    createdCount,
                    reusedCount,
                    currentStudentName: studentName,
                    currentStudentRoll: studentRoll,
                    recentEntries
                  }
                }
              ).catch(() => {});
            }
          }

          setActiveJobSnapshot(job._id, {
            status: 'completed',
            totalStudents: total,
            processedStudents: total,
            createdCount,
            reusedCount,
            currentStudentName: 'All reports generated!',
            currentStudentRoll: '',
            recentEntries: [...recentEntries]
          });
          await ReportJob.updateOne(
            { _id: job._id },
            {
              $set: {
                processedStudents: total,
                createdCount,
                reusedCount,
                status: 'completed',
                completedAt: new Date()
              }
            }
          ).catch(() => {});

          safeInvalidateMonitorCache();

          try {
            socketHandlers.emitToUser(req.user._id.toString(), 'report-gen-progress', {
              jobId: job._id.toString(),
              status: 'completed',
              totalStudents: total,
              processedStudents: total,
              createdCount,
              reusedCount
            });
          } catch {}
        } catch (bgErr) {
          console.error('Async report generation failed:', bgErr);
          setActiveJobSnapshot(job._id, {
            status: 'failed',
            error: bgErr.message || 'Generation failed'
          });
          await ReportJob.updateOne(
            { _id: job._id },
            { $set: { status: 'failed', error: bgErr.message || 'Generation failed', completedAt: new Date() } }
          ).catch(() => {});
          try {
            socketHandlers.emitToUser(req.user._id.toString(), 'report-gen-progress', {
              jobId: job._id.toString(),
              status: 'failed',
              error: bgErr.message || 'Generation failed'
            });
          } catch {}
        } finally {
          await JobLock.deleteOne({ _id: lockName, lockedBy: INSTANCE_ID }).catch(() => {});
        }
      })();
      return;
    }

    const { studentReports, batchSummary } = await computeBatchPerformanceReports({
      batchId,
      reportType,
      startDate: period.startDate,
      endDate: period.endDate,
      weights,
      studentIdsFilter: effectiveStudentIdsFilter
    });

    const job = await ReportJob.create({
      jobKey: lockName,
      batchId,
      reportType,
      periodKey: period.periodKey,
      startDate: period.startDate,
      endDate: period.endDate,
      status: 'processing',
      totalStudents: studentReports.length,
      processedStudents: 0,
      requestedBy: req.user._id,
      instanceId: INSTANCE_ID,
      startedAt: new Date()
    });

    // Fetch latest existing version per student in a single bulk query (eliminates N+1 round-trips)
    const existingReports = await StudentReport.find({
      batchId,
      reportType,
      periodKey: period.periodKey
    })
      .sort({ version: -1 })
      .lean();

    const latestByStudent = new Map();
    for (const r of existingReports) {
      const sid = String(r.studentId);
      if (!latestByStudent.has(sid)) {
        latestByStudent.set(sid, r);
      }
    }

    const reusedReports = [];
    const docsToInsert = [];

    for (const sr of studentReports) {
      const sid = String(sr.student._id);
      const latest = latestByStudent.get(sid);

      if (latest && !regenerate) {
        reusedReports.push(latest);
        continue;
      }

      const nextVersion = latest ? latest.version + 1 : 1;
      docsToInsert.push({
        studentId: sr.student._id,
        batchId,
        clusterId: sr.clusterId || null,
        clusterNameSnapshot: sr.clusterNameSnapshot || '',
        reportType,
        periodKey: period.periodKey,
        startDate: sr.effectiveStart,
        endDate: sr.effectiveEnd,
        joiningDate: sr.joiningDate,
        status: 'generated',
        version: nextVersion,
        dataSnapshot: sr.snapshot,
        scoringWeights: weights,
        dataCompleteness: sr.dataCompleteness,
        mentorFeedback: latest?.mentorFeedback || {},
        generatedBy: req.user._id,
        generatedAt: new Date()
      });
    }

    const insertedReports = docsToInsert.length > 0
      ? await StudentReport.insertMany(docsToInsert)
      : [];

    const createdReports = [...reusedReports, ...insertedReports];

    job.processedStudents = studentReports.length;
    job.createdCount = insertedReports.length;
    job.reusedCount = reusedReports.length;
    job.status = 'completed';
    job.completedAt = new Date();
    await job.save();

    safeInvalidateMonitorCache();

    res.status(201).json({
      success: true,
      jobId: job._id,
      period,
      batchSummary,
      count: createdReports.length,
      reports: createdReports
    });
  } catch (err) {
    console.error('Error generating performance reports:', err);
    res.status(err.statusCode || 500).json({ message: err.message });
  } finally {
    if (lockAcquired && !handoffToAsyncWorker) {
      await JobLock.deleteOne({ _id: lockName, lockedBy: INSTANCE_ID }).catch(() => {});
    }
  }
};

// @desc    Get batch reports & batch analytics comparison
// @route   GET /api/reports/batch/:batchId
// @access  Private (Mentor/Admin)
const getBatchReports = async (req, res) => {
  try {
    const { batchId } = req.params;
    const { reportType, periodKey, status, limit = 500, refresh } = req.query;

    const auth = await verifyBatchAuthorization(req.user, batchId);
    if (!auth.ok) {
      return res.status(auth.status).json({ message: auth.message });
    }

    const cacheKey = `${batchId}_${reportType || 'all'}_${periodKey || 'latest'}_${status || 'all'}`;
    const bypassCache = refresh === '1' || refresh === 'true';
    const cached = !bypassCache ? batchReportsCache.get(cacheKey) : null;
    if (cached && (Date.now() - cached.timestamp) < BATCH_REPORTS_CACHE_TTL_MS) {
      return res.json(cached.payload);
    }

    const availablePeriods = await fetchBatchReportPeriods({ batchId, reportType });
    const effectivePeriodKey = resolveBatchPeriodSelection({
      requestedPeriodKey: periodKey,
      availablePeriods
    });

    const match = { batchId: new mongoose.Types.ObjectId(batchId) };
    if (reportType && ['weekly', 'monthly', 'cumulative'].includes(reportType)) {
      match.reportType = reportType;
    }
    if (effectivePeriodKey) {
      match.periodKey = effectivePeriodKey;
    }
    if (status && ['draft', 'generated', 'in_review', 'released', 'revoked'].includes(status)) {
      match.status = status;
    }

    // Server-side dedup + projection strips massive task/chart arrays for fast list loads
    const summaryDocs = await fetchLatestReportSummaries({
      match,
      limit: Math.min(500, Math.max(1, Number(limit) || 500))
    });

    const userIds = new Set();
    summaryDocs.forEach(r => {
      if (r.studentId) userIds.add(String(r.studentId));
      if (r.releasedBy) userIds.add(String(r.releasedBy));
    });

    require('../models/Cluster');
    const Enrollment = require('../models/Enrollment');

    const userMap = new Map();
    const enrollmentClusterMap = new Map();
    const [users, batchEnrollments] = await Promise.all([
      userIds.size > 0
        ? User.find({ _id: { $in: Array.from(userIds) } }).select('name email rollNumber role').lean()
        : Promise.resolve([]),
      Enrollment.find({ batchId, status: 'approved' })
        .populate('clusterId', 'name color isDeleted')
        .select('studentId clusterId clusterNameSnapshot')
        .lean()
    ]);
    users.forEach(u => userMap.set(String(u._id), u));
    batchEnrollments.forEach(enr => {
      if (!enr.studentId) return;
      const cDoc = enr.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted ? enr.clusterId : null;
      enrollmentClusterMap.set(String(enr.studentId), {
        clusterId: cDoc ? cDoc._id : (enr.clusterId || null),
        clusterName: cDoc ? cDoc.name : (enr.clusterNameSnapshot || ''),
        clusterColor: cDoc ? cDoc.color : 'indigo'
      });
    });

    // Keep ONLY currently approved batch students (exclude removed/unenrolled old students)
    const uniqueReports = summaryDocs
      .filter(r => r.studentId && enrollmentClusterMap.has(String(r.studentId)))
      .map(r => {
        const sid = String(r.studentId);
        const enrMeta = enrollmentClusterMap.get(sid);
        const resolvedClusterName = enrMeta?.clusterName || r.clusterNameSnapshot || r.dataSnapshot?.student?.clusterName || '';
        const resolvedClusterId = enrMeta?.clusterId || r.clusterId || r.dataSnapshot?.student?.clusterId || null;
        const resolvedClusterColor = enrMeta?.clusterColor || 'indigo';
        return {
          ...r,
          clusterId: resolvedClusterId,
          clusterNameSnapshot: resolvedClusterName,
          clusterColor: resolvedClusterColor,
          studentId: userMap.get(sid) || r.studentId,
          releasedBy: r.releasedBy ? (userMap.get(String(r.releasedBy)) || r.releasedBy) : null
        };
      });

    // Compute batch analytics from the loaded summary reports
    const n = uniqueReports.length;
    const avg = (arr) => n > 0 ? Number((arr.reduce((a, b) => a + b, 0) / n).toFixed(1)) : 0;
    const graded = uniqueReports.filter(r => r.dataSnapshot?.grades?.evaluatedAvailable);
    const mockEvaluated = uniqueReports.filter(r => r.dataSnapshot?.mockDrives?.evaluatedAvailable);

    const batchAnalytics = {
      totalReports: n,
      releasedCount: uniqueReports.filter(r => r.status === 'released').length,
      pendingReleaseCount: uniqueReports.filter(r => r.status !== 'released' && r.status !== 'revoked').length,
      viewedCount: uniqueReports.filter(r => Boolean(r.viewedByStudentAt)).length,
      avgAttendancePct: avg(uniqueReports.map(r => r.dataSnapshot?.attendance?.attendancePercentage || 0)),
      avgTaskCompletionPct: avg(uniqueReports.map(r => r.dataSnapshot?.tasks?.completionPercentage || 0)),
      avgGradePct: graded.length > 0
        ? Number((graded.reduce((s, r) => s + (r.dataSnapshot?.grades?.averagePercentage || 0), 0) / graded.length).toFixed(1))
        : null,
      avgMockDrivePct: mockEvaluated.length > 0
        ? Number((mockEvaluated.reduce((s, r) => s + (r.dataSnapshot?.mockDrives?.averagePercentage || 0), 0) / mockEvaluated.length).toFixed(1))
        : null,
      avgWorkingHours: avg(uniqueReports.map(r => r.dataSnapshot?.workingHours?.total?.totalHours || 0)),
      avgOnsiteHours: avg(uniqueReports.map(r => r.dataSnapshot?.workingHours?.onsite?.totalHours || 0)),
      avgWfhHours: avg(uniqueReports.map(r => r.dataSnapshot?.workingHours?.wfh?.totalHours || 0)),
      avgLeetcodeSolved: avg(uniqueReports.map(r => r.dataSnapshot?.leetcode?.totalSolved || 0)),
      avgConsistencyScore: avg(uniqueReports.map(r => r.dataSnapshot?.consistency?.overallScore || 0)),
      topPerformers: [...uniqueReports]
        .sort((a, b) => (b.dataSnapshot?.consistency?.overallScore || 0) - (a.dataSnapshot?.consistency?.overallScore || 0))
        .slice(0, 5)
        .map(r => ({
          reportId: r._id,
          name: r.studentId?.name,
          rollNumber: r.studentId?.rollNumber,
          score: r.dataSnapshot?.consistency?.overallScore || 0
        })),
      studentsNeedingAttention: uniqueReports
        .filter(r =>
          (r.dataSnapshot?.attendance?.attendancePercentage || 0) < 75 ||
          (r.dataSnapshot?.tasks?.overdue || 0) > 0 ||
          r.dataSnapshot?.grades?.trendLabel === 'Declining'
        )
        .map(r => ({
          reportId: r._id,
          name: r.studentId?.name,
          rollNumber: r.studentId?.rollNumber,
          attendancePct: r.dataSnapshot?.attendance?.attendancePercentage || 0,
          overdueTasks: r.dataSnapshot?.tasks?.overdue || 0,
          gradeTrend: r.dataSnapshot?.grades?.trendLabel || 'N/A'
        }))
    };

    const payload = {
      batch: auth.batch,
      reports: uniqueReports,
      batchAnalytics,
      effectivePeriodKey,
      availablePeriods
    };
    batchReportsCache.set(cacheKey, { payload, timestamp: Date.now() });

    res.json(payload);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// @desc    Get all preserved versions/periods of reports for a single student in a batch
// @route   GET /api/reports/batch/:batchId/student/:studentId/history
// @access  Private (Mentor/Admin)
const getStudentReportHistory = async (req, res) => {
  try {
    const { batchId, studentId } = req.params;
    const { reportType } = req.query;

    const auth = await verifyBatchAuthorization(req.user, batchId);
    if (!auth.ok) {
      return res.status(auth.status).json({ message: auth.message });
    }
    if (!mongoose.Types.ObjectId.isValid(studentId)) {
      return res.status(400).json({ message: 'Invalid studentId' });
    }

    const query = {
      batchId: new mongoose.Types.ObjectId(batchId),
      studentId: new mongoose.Types.ObjectId(studentId)
    };
    if (reportType && ['weekly', 'monthly', 'cumulative'].includes(reportType)) {
      query.reportType = reportType;
    }

    const versions = await StudentReport.find(query)
      .populate('studentId', 'name email rollNumber')
      .populate('generatedBy', 'name role')
      .populate('releasedBy', 'name role')
      .select('-feedbackAuditLog -dataSnapshot.tasks.details -dataSnapshot.mockDrives.details -dataSnapshot.attendance.calendar -dataSnapshot.workingHours.dailyTrend -dataSnapshot.leetcode.dailyActivity')
      .sort({ endDate: -1, version: -1, generatedAt: -1 })
      .lean();

    res.json({ versions });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// @desc    Update mentor feedback on a report
// @route   PUT /api/reports/:id/feedback
// @access  Private (Mentor/Admin)
const updateReportFeedback = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid report ID' });
    }

    const report = await StudentReport.findById(req.params.id);
    if (!report) {
      return res.status(404).json({ message: 'Report not found' });
    }

    const auth = await verifyBatchAuthorization(req.user, report.batchId);
    if (!auth.ok) {
      return res.status(auth.status).json({ message: auth.message });
    }

    const allowedFields = [
      'overallObservation',
      'strengths',
      'areasForImprovement',
      'academicFeedback',
      'codingFeedback',
      'attendanceFeedback',
      'workDisciplineFeedback',
      'nextMonthGoals',
      'recommendedPractice',
      'suggestedRoadmap'
    ];

    const updatedFeedback = { ...(report.mentorFeedback || {}) };
    allowedFields.forEach(field => {
      if (req.body[field] !== undefined) {
        updatedFeedback[field] = String(req.body[field]);
      }
    });
    updatedFeedback.editedBy = req.user._id;
    updatedFeedback.editedAt = new Date();

    report.mentorFeedback = updatedFeedback;
    if (report.status === 'generated' || report.status === 'draft') {
      report.status = 'in_review';
    } else if (report.status === 'released') {
      report.feedbackAuditLog.push({
        editedBy: req.user._id,
        editedAt: new Date(),
        version: report.version,
        summary: req.body.auditSummary || 'Post-release mentor feedback updated'
      });
    }

    await report.save();
    safeInvalidateMonitorCache();
    res.json({ success: true, report });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// @desc    Idempotent release of individual, selected, or batch reports to students
// @route   POST /api/reports/release
// @access  Private (Mentor/Admin)
const releaseReports = async (req, res) => {
  try {
    const { reportIds, batchId, reportType, periodKey } = req.body;

    let query = {};
    if (Array.isArray(reportIds) && reportIds.length > 0) {
      query = { _id: { $in: reportIds } };
    } else if (batchId) {
      const auth = await verifyBatchAuthorization(req.user, batchId);
      if (!auth.ok) return res.status(auth.status).json({ message: auth.message });
      query = { batchId, status: { $in: ['draft', 'generated', 'in_review'] } };
      if (reportType) query.reportType = reportType;
      if (periodKey) query.periodKey = periodKey;
    } else {
      return res.status(400).json({ message: 'Provide reportIds or batchId to release reports.' });
    }

    const targets = await StudentReport.find(query)
      .select('_id batchId studentId status notificationSent reportType periodKey startDate endDate')
      .lean();
    const toReleaseIds = [];
    let releasedCount = 0;
    const nowRelease = new Date();

    for (const rep of targets) {
      if (req.user.role === 'mentor') {
        const auth = await verifyBatchAuthorization(req.user, rep.batchId);
        if (!auth.ok) continue;
      }

      if (rep.status === 'revoked') continue;
      if (rep.status !== 'released') releasedCount++;
      toReleaseIds.push(rep._id);

      // Prevent duplicate release notifications
      if (!rep.notificationSent) {
        try {
          socketHandlers.emitToUser(rep.studentId.toString(), 'report-released', {
            reportId: rep._id,
            reportType: rep.reportType,
            periodKey: rep.periodKey,
            startDate: rep.startDate,
            endDate: rep.endDate
          });
        } catch (sockErr) {}
      }
    }

    if (toReleaseIds.length > 0) {
      await StudentReport.bulkWrite([
        {
          updateMany: {
            filter: {
              _id: { $in: toReleaseIds },
              $or: [{ releasedAt: null }, { releasedAt: { $exists: false } }]
            },
            update: {
              $set: {
                status: 'released',
                releasedAt: nowRelease,
                releasedBy: req.user._id,
                notificationSent: true
              }
            }
          }
        },
        {
          updateMany: {
            filter: {
              _id: { $in: toReleaseIds },
              releasedAt: { $ne: null }
            },
            update: {
              $set: {
                status: 'released',
                releasedBy: req.user._id,
                notificationSent: true
              }
            }
          }
        }
      ]);
      safeInvalidateMonitorCache();
    }

    res.json({
      success: true,
      releasedCount,
      totalMatched: targets.length,
      message: `${releasedCount} report(s) released to students.`
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// @desc    Revoke a released report (Admin only)
// @route   POST /api/reports/:id/revoke
// @access  Private (Admin)
const revokeReport = async (req, res) => {
  try {
    const report = await StudentReport.findById(req.params.id);
    if (!report) return res.status(404).json({ message: 'Report not found' });

    report.status = 'revoked';
    report.revokedBy = req.user._id;
    report.revokedAt = new Date();
    report.revokeReason = req.body.reason || 'Revoked by administrator';
    await report.save();
    safeInvalidateMonitorCache();

    res.json({ success: true, report });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

const deleteAuthorizedReports = async (user, rawReportIds) => {
  const uniqueIds = [...new Set(
    (Array.isArray(rawReportIds) ? rawReportIds : [])
      .map(id => String(id || '').trim())
      .filter(id => mongoose.Types.ObjectId.isValid(id))
  )];

  if (uniqueIds.length === 0) {
    return { ok: false, status: 400, message: 'No valid report IDs provided.' };
  }

  const targets = await StudentReport.find({ _id: { $in: uniqueIds } })
    .select('_id batchId')
    .lean();

  if (targets.length === 0) {
    return { ok: false, status: 404, message: 'Report(s) not found.' };
  }

  // Authorize once per distinct batch so mentors can only delete reports in their assigned batches.
  const batchIds = [...new Set(targets.map(t => String(t.batchId)).filter(Boolean))];
  const batchAuthMap = new Map();
  for (const bId of batchIds) {
    const auth = await verifyBatchAuthorization(user, bId);
    batchAuthMap.set(bId, auth);
  }

  const authorizedDocs = targets.filter(t => batchAuthMap.get(String(t.batchId))?.ok);
  if (authorizedDocs.length === 0) {
    const firstDenied = batchIds.map(bId => batchAuthMap.get(bId)).find(a => a && !a.ok);
    return {
      ok: false,
      status: firstDenied?.status || 403,
      message: firstDenied?.message || 'Not authorized to delete these reports.'
    };
  }

  const authorizedIds = authorizedDocs.map(d => d._id);
  const delRes = await StudentReport.deleteMany({ _id: { $in: authorizedIds } });

  const affectedBatchIds = [...new Set(authorizedDocs.map(d => String(d.batchId)).filter(Boolean))];
  for (const bId of affectedBatchIds) {
    safeInvalidateMonitorCache(bId);
  }

  return {
    ok: true,
    deletedCount: delRes.deletedCount ?? authorizedIds.length,
    deletedIds: authorizedIds.map(id => String(id))
  };
};

// @desc    Delete a single performance report
// @route   DELETE /api/reports/:id
// @access  Private (Mentor/Admin)
const deleteReport = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid report ID' });
    }

    const result = await deleteAuthorizedReports(req.user, [req.params.id]);
    if (!result.ok) {
      return res.status(result.status).json({ message: result.message });
    }

    res.json({
      success: true,
      deletedId: result.deletedIds[0],
      deletedCount: result.deletedCount,
      message: 'Report deleted successfully.'
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// @desc    Delete multiple performance reports
// @route   POST /api/reports/bulk-delete
// @access  Private (Mentor/Admin)
const deleteReportsBulk = async (req, res) => {
  try {
    const { reportIds } = req.body || {};
    if (!Array.isArray(reportIds) || reportIds.length === 0) {
      return res.status(400).json({ message: 'Provide reportIds to delete.' });
    }

    const result = await deleteAuthorizedReports(req.user, reportIds);
    if (!result.ok) {
      return res.status(result.status).json({ message: result.message });
    }

    res.json({
      success: true,
      deletedCount: result.deletedCount,
      deletedIds: result.deletedIds,
      message: `${result.deletedCount} report(s) deleted.`
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// @desc    Get report generation job progress
// @route   GET /api/reports/jobs/:jobId
// @access  Private (Mentor/Admin)
const getReportJobStatus = async (req, res) => {
  try {
    const cached = activeReportJobs.get(String(req.params.jobId));
    if (cached) {
      return res.json(cached);
    }
    const job = await ReportJob.findById(req.params.jobId).lean();
    if (!job) return res.status(404).json({ message: 'Report job not found' });
    res.json(job);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// @desc    Get/Update scoring weights config (Admin)
// @route   GET/PUT /api/reports/config
// @access  Private (Admin)
const getReportConfig = async (req, res) => {
  try {
    const { batchId } = req.query;
    const weights = await getEffectiveWeights(batchId || null);
    res.json({ weights, batchId: batchId || null });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

const updateReportConfig = async (req, res) => {
  try {
    const { batchId, weights } = req.body;
    if (!weights || typeof weights !== 'object') {
      return res.status(400).json({ message: 'weights object is required' });
    }

    const scope = batchId ? 'batch' : 'global';
    const doc = await ReportConfig.findOneAndUpdate(
      { scope, batchId: batchId || null },
      {
        $set: {
          weights: {
            attendance: Number(weights.attendance ?? 20),
            taskCompletion: Number(weights.taskCompletion ?? 25),
            grades: Number(weights.grades ?? 25),
            leetcode: Number(weights.leetcode ?? 15),
            workingConsistency: Number(weights.workingConsistency ?? 15)
          },
          updatedBy: req.user._id
        }
      },
      { upsert: true, returnDocument: 'after' }
    );

    res.json({ success: true, config: doc });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// @desc    Cross-batch admin overview & mentor audit
// @route   GET /api/reports/admin/overview
// @access  Private (Admin)
const getAdminReportsOverview = async (req, res) => {
  try {
    const [batches, allReports, recentJobs] = await Promise.all([
      Batch.find({ status: 'Active' }).populate('mentorId', 'name email').lean(),
      StudentReport.find()
        .populate('batchId', 'batchName')
        .populate('releasedBy', 'name role')
        .select('batchId reportType periodKey status generatedAt releasedAt viewedByStudentAt dataSnapshot.consistency.overallScore dataSnapshot.attendance.attendancePercentage dataSnapshot.tasks.completionPercentage dataSnapshot.grades.averagePercentage')
        .sort({ generatedAt: -1 })
        .limit(1000)
        .lean(),
      ReportJob.find().sort({ createdAt: -1 }).limit(20).populate('batchId', 'batchName').populate('requestedBy', 'name').lean()
    ]);

    const batchComparison = batches.map(b => {
      const bId = String(b._id);
      const bReports = allReports.filter(r => String(r.batchId?._id || r.batchId) === bId);
      const n = bReports.length;
      const avg = (fn) => n > 0 ? Number((bReports.reduce((s, r) => s + (fn(r) || 0), 0) / n).toFixed(1)) : 0;
      return {
        batchId: b._id,
        batchName: b.batchName,
        mentorName: b.mentorId?.name || 'Unassigned',
        totalReports: n,
        releasedCount: bReports.filter(r => r.status === 'released').length,
        unreleasedCount: bReports.filter(r => r.status !== 'released' && r.status !== 'revoked').length,
        revokedCount: bReports.filter(r => r.status === 'revoked').length,
        avgConsistencyScore: avg(r => r.dataSnapshot?.consistency?.overallScore),
        avgAttendancePct: avg(r => r.dataSnapshot?.attendance?.attendancePercentage),
        avgTaskPct: avg(r => r.dataSnapshot?.tasks?.completionPercentage)
      };
    });

    res.json({
      batchComparison,
      recentJobs,
      totalReports: allReports.length,
      releasedTotal: allReports.filter(r => r.status === 'released').length,
      unreleasedTotal: allReports.filter(r => r.status !== 'released' && r.status !== 'revoked').length
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// @desc    Cluster-based Workload Reports & Analytics (Admin overview + Mentor fair student reports)
// @route   GET /api/reports/cluster-analytics
// @access  Private (Mentor/Admin)
const getClusterWorkloadAnalytics = async (req, res) => {
  try {
    const Enrollment = require('../models/Enrollment');
    const Cluster = require('../models/Cluster');
    const ClusterMembership = require('../models/ClusterMembership');
    const WeeklyWorkloadPublication = require('../models/WeeklyWorkloadPublication');
    const StudentTaskAllocation = require('../models/StudentTaskAllocation');
    const Task = require('../models/Task');
    const Submission = require('../models/Submission');
    const Grade = require('../models/Grade');
    const MockDrive = require('../models/MockDrive');
    const MockDriveScore = require('../models/MockDriveScore');
    const QuizAttempt = require('../models/QuizAttempt');
    const {
      resolveAnalyticsDateRange,
      buildClusterWorkloadAnalyticsReport
    } = require('../utils/clusterWorkloadReportHelper');
    const { resolveTaskEffectiveISTDateStr } = require('../utils/weeklyWorkloadPublication');
    const { normalizeIdStr } = require('../utils/clusterHelper');

    const { batchId = 'all', clusterFilter = 'all', startDate, endDate } = req.query;
    const { startDateStr, endDateStr } = resolveAnalyticsDateRange({ startDate, endDate });

    const batchQuery = req.user.role === 'mentor'
      ? { $or: [{ mentorId: req.user._id }, { mentors: req.user._id }] }
      : {};

    const accessibleBatches = await Batch.find(batchQuery)
      .populate('mentorId', 'name email')
      .sort({ createdAt: -1 })
      .lean();

    const scopedBatches = (batchId && batchId !== 'all')
      ? accessibleBatches.filter(b => String(b._id) === String(batchId))
      : accessibleBatches;

    if (batchId && batchId !== 'all' && scopedBatches.length === 0) {
      return res.status(403).json({ message: 'Not authorized to view reports for this batch.' });
    }

    const scopedBatchIds = scopedBatches.map(b => b._id);
    if (scopedBatchIds.length === 0) {
      return res.json({
        success: true,
        dateRange: { startDateStr, endDateStr },
        batches: accessibleBatches.map(b => ({ _id: b._id, batchName: b.batchName })),
        clusters: [],
        ...buildClusterWorkloadAnalyticsReport({ startDateStr, endDateStr, clusterFilter })
      });
    }

    const rangeStartDateObj = new Date(`${startDateStr}T00:00:00+05:30`);
    const rangeEndDateObj = new Date(`${endDateStr}T23:59:59+05:30`);

    const [
      clusters,
      enrollments,
      publications,
      allocations,
      tasks,
      mockDrives
    ] = await Promise.all([
      Cluster.find({ batchId: { $in: scopedBatchIds }, isDeleted: false }).select('_id name color workloadType batchId').lean(),
      Enrollment.find({ batchId: { $in: scopedBatchIds }, status: 'approved' })
        .populate('studentId', 'name rollNumber email profileImage')
        .populate('clusterId', 'name color workloadType isDeleted')
        .lean(),
      WeeklyWorkloadPublication.find({
        batchId: { $in: scopedBatchIds },
        isLatestVersion: true,
        weekStartDate: { $lte: endDateStr },
        weekEndDate: { $gte: startDateStr }
      }).lean(),
      StudentTaskAllocation.find({
        batchId: { $in: scopedBatchIds },
        status: 'active',
        weekStartDate: { $lte: endDateStr },
        weekEndDate: { $gte: startDateStr }
      }).lean(),
      Task.find({
        batchId: { $in: scopedBatchIds },
        status: { $ne: 'draft' }
      })
        .select('batchId clusterId title category workloadCategory maxMarks dueDate scheduledAt createdAt status isOptional')
        .populate('clusterId', 'name workloadType isDeleted')
        .lean(),
      MockDrive.find({
        batchId: { $in: scopedBatchIds },
        date: { $gte: rangeStartDateObj, $lte: rangeEndDateObj }
      }).select('_id maxMarks').lean()
    ]);

    const studentIds = Array.from(new Set(enrollments.map(e => e.studentId?._id).filter(Boolean)));
    const mockDriveIds = mockDrives.map(m => m._id);

    const relevantTaskIdSet = new Set();
    tasks.forEach(t => {
      const eff = resolveTaskEffectiveISTDateStr(t);
      if (eff && eff >= startDateStr && eff <= endDateStr) {
        const tid = normalizeIdStr(t._id);
        if (tid) relevantTaskIdSet.add(tid);
      }
    });
    publications.forEach(p => {
      (p.tasks || []).forEach(pt => {
        const tid = normalizeIdStr(pt.taskId);
        if (tid) relevantTaskIdSet.add(tid);
      });
    });
    allocations.forEach(a => {
      const tid = normalizeIdStr(a.taskId);
      if (tid) relevantTaskIdSet.add(tid);
    });
    const relevantTaskIds = Array.from(relevantTaskIdSet);

    const [submissions, memberships, mockDriveScores, quizAttempts] = await Promise.all([
      (studentIds.length > 0 && relevantTaskIds.length > 0)
        ? Submission.find({ studentId: { $in: studentIds }, taskId: { $in: relevantTaskIds } })
            .select('_id studentId taskId status submittedAt createdAt')
            .lean()
        : Promise.resolve([]),
      studentIds.length > 0
        ? ClusterMembership.find({ batchId: { $in: scopedBatchIds }, studentId: { $in: studentIds } }).lean()
        : Promise.resolve([]),
      studentIds.length > 0 && mockDriveIds.length > 0
        ? MockDriveScore.find({ mockDriveId: { $in: mockDriveIds }, studentId: { $in: studentIds } })
            .populate('mockDriveId', 'maxMarks')
            .select('studentId mockDriveId totalMarks percentage')
            .lean()
        : Promise.resolve([]),
      studentIds.length > 0
        ? QuizAttempt.find({
            batchId: { $in: scopedBatchIds },
            studentId: { $in: studentIds },
            status: { $in: ['submitted', 'auto_submitted'] },
            submittedAt: { $gte: rangeStartDateObj, $lte: rangeEndDateObj }
          }).select('studentId status percentage submittedAt').lean()
        : Promise.resolve([])
    ]);

    const subIds = submissions.map(s => s._id);
    const grades = subIds.length > 0
      ? await Grade.find({ submissionId: { $in: subIds } }).select('submissionId marksObtained').lean()
      : [];

    const analytics = buildClusterWorkloadAnalyticsReport({
      batches: scopedBatches,
      enrollments,
      publications,
      allocations,
      tasks,
      submissions,
      grades,
      mockDriveScores,
      quizAttempts,
      memberships,
      startDateStr,
      endDateStr,
      clusterFilter
    });

    res.json({
      success: true,
      batches: accessibleBatches.map(b => ({ _id: b._id, batchName: b.batchName, mentorName: b.mentorId?.name || '' })),
      clusters,
      ...analytics
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// @desc    Get approved student list for sequential one-by-one report generation
// @route   GET /api/reports/batch/:batchId/students
// @access  Private (Mentor/Admin)
const getBatchReportStudents = async (req, res) => {
  try {
    const { batchId } = req.params;
    const { clusterId } = req.query;
    const auth = await verifyBatchAuthorization(req.user, batchId);
    if (!auth.ok) {
      return res.status(auth.status).json({ message: auth.message });
    }

    const Enrollment = require('../models/Enrollment');
    const filter = { batchId, status: 'approved' };
    if (clusterId && clusterId !== 'all') {
      filter.clusterId = clusterId === 'unassigned' ? null : clusterId;
    }

    const enrollments = await Enrollment.find(filter)
      .populate('studentId', 'name rollNumber email')
      .lean();

    const students = enrollments
      .filter(e => e.studentId && e.studentId._id)
      .map(e => ({
        _id: e.studentId._id,
        name: e.studentId.name || 'Student',
        rollNumber: e.studentId.rollNumber || '',
        clusterId: e.clusterId || null
      }))
      .sort((a, b) => (a.rollNumber || a.name).localeCompare(b.rollNumber || b.name));

    res.json({ success: true, total: students.length, students });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

module.exports = {
  getMyReports,
  getReportById,
  generateReports,
  getBatchReportStudents,
  getBatchReports,
  getStudentReportHistory,
  updateReportFeedback,
  releaseReports,
  revokeReport,
  deleteReport,
  deleteReportsBulk,
  getReportJobStatus,
  getReportConfig,
  updateReportConfig,
  getAdminReportsOverview,
  getClusterWorkloadAnalytics
};
