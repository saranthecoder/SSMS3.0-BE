const Task = require('../models/Task');
const User = require('../models/User');
const Submission = require('../models/Submission');
const Grade = require('../models/Grade');
const Enrollment = require('../models/Enrollment');
const Cluster = require('../models/Cluster');
const ClusterMembership = require('../models/ClusterMembership');
const WorkloadBonusClaim = require('../models/WorkloadBonusClaim');
const socketHandlers = require('../sockets/socketHandlers');
const { invalidateStudentAnalyticsCache, invalidateLeaderboardCache } = require('./analyticsController');
const { invalidateCacheKey } = require('../utils/responseCache');
const { invalidateUserCache } = require('../middleware/authMiddleware');
const { inferTaskWorkloadCategory, WORKLOAD_CATEGORIES } = require('../utils/weeklyWorkloadPublication');
const { buildFestivalDateSet } = require('../utils/workloadPayload');
const { filterTasksForStudentClusters, normalizeIdStr, resolveClusterTier } = require('../utils/clusterHelper');
const { loadStudentAllocationVisibilityContext } = require('../utils/allocationQueryHelper');
const { formatClusterBTaskTitle, CLUSTER_B_TITLE_SUFFIX_BY_PERCENT } = require('../utils/saruWorkloadEngine');
const {
  getISTDateStr,
  isSundayIST,
  resolveSpecialDayContext,
  getPreviousISTDateStr,
  getTodayBonusExpiryIST,
  isSubmissionCompletedBeforeExpiry,
  isTaskScheduledForTodayIST,
  buildDailyWorkloadBonusSummary,
  WORKLOAD_BONUS_TRACKS
} = require('../utils/workloadBonusHelper');
const {
  CODING_SHEET_TEMPLATE,
  parseCodingFromText,
  parseCodingGoogleSheet,
  buildDefaultStarterCode
} = require('../utils/codingSheetParser');
const { redactCodingTaskForStudent } = require('../utils/codingAutoGrade');

const sanitizeCodingSpecInput = (spec) => {
  if (!spec || typeof spec !== 'object') return undefined;
  const allowedLangs = Array.isArray(spec.allowedLanguages) && spec.allowedLanguages.length > 0
    ? spec.allowedLanguages
    : ['java'];
  const defaultLanguage = allowedLangs.includes(spec.defaultLanguage) ? spec.defaultLanguage : allowedLangs[0];
  const starterFiles = Array.isArray(spec.starterFiles) && spec.starterFiles.length > 0
    ? spec.starterFiles.map((f) => ({
        filename: String(f.filename || '').trim() || buildDefaultStarterCode(defaultLanguage).filename,
        content: String(f.content ?? ''),
        language: String(f.language || defaultLanguage)
      }))
    : [buildDefaultStarterCode(defaultLanguage)];
  const testCases = Array.isArray(spec.testCases)
    ? spec.testCases
        .filter((tc) => tc && (String(tc.input ?? '').trim() !== '' || String(tc.expectedOutput ?? '').trim() !== ''))
        .map((tc) => ({
          input: String(tc.input ?? ''),
          expectedOutput: String(tc.expectedOutput ?? ''),
          isSample: tc.isSample !== false,
          explanation: String(tc.explanation || '').trim(),
          weight: Math.max(1, Number(tc.weight) || 1)
        }))
    : [];
  return {
    difficulty: ['Easy', 'Medium', 'Hard'].includes(spec.difficulty) ? spec.difficulty : 'Medium',
    allowedLanguages: allowedLangs,
    defaultLanguage,
    starterFiles,
    expectedTimeComplexity: String(spec.expectedTimeComplexity || 'O(N)').trim(),
    expectedSpaceComplexity: String(spec.expectedSpaceComplexity || 'O(1)').trim(),
    optimalApproach: String(spec.optimalApproach || '').trim(),
    constraints: String(spec.constraints || '').trim(),
    timeLimitMs: Math.min(8000, Math.max(1000, Number(spec.timeLimitMs) || 5000)),
    memoryLimitKb: Math.max(65536, Number(spec.memoryLimitKb) || 262144),
    testCases
  };
};
const {
  resolveEffectiveWeekAndDay,
  formatClusterCodeSuffix,
  buildSequentialTaskTitle,
  computeNextTaskNumbers
} = require('../utils/taskSequence');

const parseToUTC = (dateInput) => {
  if (!dateInput) return null;
  if (dateInput instanceof Date) return dateInput;
  if (typeof dateInput === 'string') {
    // If it already has Z or timezone offset (+HH:MM / -HH:MM), parse directly
    if (dateInput.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(dateInput)) {
      return new Date(dateInput);
    }
    // If it's a naive local datetime string from Indian clients (e.g. YYYY-MM-DDTHH:mm or YYYY-MM-DDTHH:mm:ss), treat as IST (+05:30)
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(dateInput)) {
      return new Date(`${dateInput}+05:30`);
    }
    // If it's just a date (YYYY-MM-DD), default to end of day in IST (23:59:59 IST = 18:29:59 UTC)
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateInput)) {
      return new Date(`${dateInput}T23:59:59+05:30`);
    }
  }
  return new Date(dateInput);
};

const emitPublishedTaskNotifications = async ({ tasks = [], batchId, userName = 'Mentor' }) => {
  const now = new Date();
  const immediateTasks = (tasks || []).filter(
    t => t && t.status !== 'draft' && (!t.scheduledAt || new Date(t.scheduledAt) <= now)
  );
  if (immediateTasks.length === 0) return;

  try {
    const bId = batchId || immediateTasks[0].batchId;
    const enrollQuery = { status: 'approved' };
    if (bId) enrollQuery.batchId = bId;

    const enrollments = await Enrollment.find(enrollQuery).select('studentId clusterId').lean();
    const batchWide = immediateTasks.some(t => !t.clusterId);
    const targetClusterSet = new Set(immediateTasks.map(t => normalizeIdStr(t.clusterId)).filter(Boolean));
    const firstTask = immediateTasks[0];
    const taskPayload = {
      taskId: firstTask._id,
      title: immediateTasks.length > 1 ? `${immediateTasks.length} New Tasks Assigned` : firstTask.title,
      dueDate: firstTask.dueDate,
      maxMarks: firstTask.maxMarks,
      category: firstTask.category,
      batchId: bId,
      clusterId: firstTask.clusterId || null,
      clusterName: firstTask.clusterNameSnapshot || '',
      createdBy: userName,
      createdAt: firstTask.createdAt
    };

    if (batchWide) {
      if (bId) {
        socketHandlers.emitToBatch(bId.toString(), 'new-task-assigned', taskPayload);
      } else {
        socketHandlers.emitToAll('new-task-assigned', taskPayload);
      }
    }
    enrollments.forEach(e => {
      if (!e.studentId) return;
      if (batchWide || targetClusterSet.has(normalizeIdStr(e.clusterId))) {
        socketHandlers.emitToUser(e.studentId.toString(), 'new-task-assigned', taskPayload);
      }
    });
  } catch (notifErr) {
    console.warn('Real-time task notification error:', notifErr.message);
  }
};

const toBoolFlag = (val) => val === true || String(val).toLowerCase() === 'true';

// @desc    Create a task (published, scheduled, or saved as draft)
// @route   POST /api/tasks
// @access  Private (Mentor/Admin)
const createTask = async (req, res) => {
  try {
    const {
      title,
      description,
      dueDate,
      maxMarks,
      batchId,
      clusterId,
      taskType,
      fileUrl,
      linkUrl,
      category,
      scheduledAt,
      requiredLinks,
      status,
      isOptional,
      workloadCategory,
      codingSpec
    } = req.body;

    const normalizedStatus = status === 'draft' ? 'draft' : 'published';
    const parsedDue = dueDate ? parseToUTC(dueDate) : null;
    if (normalizedStatus !== 'draft' && (!parsedDue || isNaN(parsedDue.getTime()))) {
      return res.status(400).json({ message: 'Please provide a valid deadline / due date.' });
    }

    let resolvedClusterId = null;
    let clusterNameSnapshot = '';
    const mongoose = require('mongoose');
    const canQueryClusters = mongoose.connection.readyState === 1 || Cluster.find !== mongoose.Model.find;
    if (canQueryClusters) {
      const batchClusters = await Cluster.find({ batchId, isDeleted: false }).select('_id name workloadType').lean();
      const clusterA = batchClusters.find(c => resolveClusterTier(c) === 'A') || null;
      if (clusterA) {
        if (clusterId && !['all', 'batch', 'common'].includes(String(clusterId).toLowerCase())) {
          const picked = batchClusters.find(c => c._id.toString() === String(clusterId));
          if (!picked) {
            return res.status(400).json({ message: 'Selected cluster does not exist in this batch.' });
          }
          if (resolveClusterTier(picked) !== 'A') {
            return res.status(400).json({
              message: 'Tasks can only be allocated to Cluster A. SaRu AI automatically splits & schedules tasks for Cluster B.'
            });
          }
        }
        resolvedClusterId = clusterA._id;
        clusterNameSnapshot = clusterA.name;
      } else if (clusterId && !['all', 'batch', 'common'].includes(String(clusterId).toLowerCase())) {
        const picked = batchClusters.find(c => c._id.toString() === String(clusterId));
        if (!picked) {
          return res.status(400).json({ message: 'Selected cluster does not exist in this batch.' });
        }
        resolvedClusterId = picked._id;
        clusterNameSnapshot = picked.name;
      }
    } else if (clusterId && !['all', 'batch', 'common'].includes(String(clusterId).toLowerCase())) {
      const cluster = await Cluster.findOne({ _id: clusterId, batchId, isDeleted: false }).select('name').lean();
      if (!cluster) {
        return res.status(400).json({ message: 'Selected cluster does not exist in this batch.' });
      }
      resolvedClusterId = cluster._id;
      clusterNameSnapshot = cluster.name;
    }

    let festivalDateSet = new Set();
    if (batchId && (!workloadCategory || workloadCategory === 'auto')) {
      const Batch = require('../models/Batch');
      const mongoose = require('mongoose');
      if (mongoose.connection.readyState === 1 || Batch.findById !== mongoose.Model.findById) {
        const batchDoc = await Batch.findById(batchId).select('festivalDates').lean();
        festivalDateSet = buildFestivalDateSet(batchDoc?.festivalDates);
      }
    }

    const parsedMarks = Number(maxMarks);
    const parsedSched = parseToUTC(scheduledAt);
    const resolvedWorkloadCategory = (workloadCategory && workloadCategory !== 'auto' && WORKLOAD_CATEGORIES.includes(workloadCategory))
      ? workloadCategory
      : inferTaskWorkloadCategory({
          title,
          category: category || 'General',
          scheduledAt: parsedSched,
          dueDate: (parsedDue && !isNaN(parsedDue.getTime())) ? parsedDue : null
        }, festivalDateSet);

    const task = await Task.create({
      title,
      description,
      taskType: taskType || 'text',
      codingSpec: taskType === 'coding' ? sanitizeCodingSpecInput(codingSpec) : undefined,
      fileUrl,
      linkUrl,
      category: category || 'General',
      workloadCategory: resolvedWorkloadCategory,
      dueDate: (parsedDue && !isNaN(parsedDue.getTime())) ? parsedDue : null,
      maxMarks: parsedMarks > 0 ? parsedMarks : 10,
      status: normalizedStatus,
      batchId,
      clusterId: resolvedClusterId,
      clusterNameSnapshot,
      createdBy: req.user._id,
      scheduledAt: parsedSched,
      isOptional: toBoolFlag(isOptional),
      requiredLinks: requiredLinks || []
    });

    const saruAutoAllocation = null;
    if (normalizedStatus !== 'draft') {
      invalidateStudentAnalyticsCache();
      await emitPublishedTaskNotifications({
        tasks: [task],
        batchId: task.batchId,
        userName: req.user?.name || 'Administrator'
      });
    }

    const populatedTask = await Task.findById(task._id)
      .populate('batchId', 'batchName')
      .populate('clusterId', 'name color isDeleted')
      .lean();
    res.status(201).json({
      ...(populatedTask || task.toObject()),
      saruAutoAllocation
    });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    Get all tasks (optionally filter by batchId, clusterId, & status)
// @route   GET /api/tasks
// @access  Private
const getTasks = async (req, res) => {
  try {
    const { batchId, clusterId, status } = req.query;
    let query = {};
    let studentEnrollments = [];

    if (batchId && batchId !== 'all') {
      query.batchId = batchId;
    } else if (req.user.role === 'mentor') {
      const Batch = require('../models/Batch');
      const mentorBatches = await Batch.find({
        $or: [{ mentorId: req.user._id }, { mentors: req.user._id }]
      }).select('_id').lean();
      const mentorBatchIds = mentorBatches.map(b => b._id);
      query.$or = [
        { batchId: { $in: mentorBatchIds } },
        { createdBy: req.user._id }
      ];
    } else if (req.user.role === 'student') {
      studentEnrollments = await Enrollment.find({ studentId: req.user._id, status: 'approved' })
        .populate('clusterId', 'name color workloadType isDeleted')
        .select('batchId clusterId clusterNameSnapshot clusterAssignedAt')
        .lean();
      const myBatchIds = studentEnrollments.map(e => e.batchId);
      query.batchId = { $in: myBatchIds };
      query.status = { $ne: 'draft' };
    }

    if (req.user.role !== 'student') {
      if (status === 'draft') {
        query.status = 'draft';
      } else if (status === 'published') {
        query.status = { $ne: 'draft' };
      }
      if (clusterId && clusterId !== 'all') {
        if (clusterId === 'batch' || clusterId === 'unassigned') {
          query.clusterId = null;
        } else {
          query.clusterId = clusterId;
        }
      }
    }

    let tasks = await Task.find(query)
      .populate('batchId', 'batchName')
      .populate('clusterId', 'name color isDeleted')
      .sort({ createdAt: -1 })
      .lean();

    if (req.user.role === 'student') {
      const myBatchIds = studentEnrollments.map(e => e.batchId).filter(Boolean);
      const [memberships, submissions, allocationCtx] = await Promise.all([
        ClusterMembership.find({ studentId: req.user._id }).select('batchId clusterId joinedAt leftAt shiftReason').lean(),
        Submission.find({ studentId: req.user._id }).select('taskId').lean(),
        loadStudentAllocationVisibilityContext({ studentId: req.user._id, batchIds: myBatchIds })
      ]);

      const submittedTaskIds = submissions.map(s => s.taskId);
      tasks = filterTasksForStudentClusters({
        tasks,
        enrollments: studentEnrollments,
        memberships,
        submittedTaskIds,
        studentTaskAllocations: allocationCtx.studentTaskAllocations,
        managedTaskIdsByBatch: allocationCtx.managedTaskIdsByBatch
      });

      const currentClusterMap = new Map();
      studentEnrollments.forEach(e => {
        if (e.batchId) currentClusterMap.set(normalizeIdStr(e.batchId), normalizeIdStr(e.clusterId));
      });

      const processedTasks = tasks.map(task => {
        const taskClusterIdStr = normalizeIdStr(task.clusterId);
        const curClusterIdStr = currentClusterMap.get(normalizeIdStr(task.batchId)) || '';
        const allocRecord = allocationCtx.allocationByTaskIdMap.get(normalizeIdStr(task._id)) || null;
        const effectiveTitle = allocRecord
          ? (allocRecord.taskTitleSnapshot || formatClusterBTaskTitle(task.title, allocRecord.approvedWorkloadPercent))
          : task.title;
        const effectiveScheduledAt = (allocRecord && allocRecord.scheduledAt) ? allocRecord.scheduledAt : task.scheduledAt;
        const effectiveDueDate = (allocRecord && allocRecord.dueDate) ? allocRecord.dueDate : task.dueDate;
        const isLocked = effectiveScheduledAt && new Date(effectiveScheduledAt) > new Date();
        const savedFromPreviousCluster = Boolean(!allocRecord && taskClusterIdStr && taskClusterIdStr !== curClusterIdStr);
        const allocationMeta = allocRecord
          ? {
              allocationId: allocRecord._id,
              publicationId: allocRecord.publicationId,
              publicationVersion: allocRecord.publicationVersion,
              weekKey: allocRecord.weekKey,
              weekStartDate: allocRecord.weekStartDate || '',
              weekEndDate: allocRecord.weekEndDate || '',
              workloadCategory: allocRecord.workloadCategory,
              taskCategorySnapshot: allocRecord.taskCategorySnapshot,
              allocatedTitle: effectiveTitle,
              allocationSource: allocRecord.allocationSource,
              approvedWorkloadPercent: allocRecord.approvedWorkloadPercent,
              scheduledAt: effectiveScheduledAt || null,
              dueDate: effectiveDueDate || null,
              isManualOverride: Boolean(allocRecord.isManualOverride),
              overrideReason: allocRecord.overrideReason || ''
            }
          : null;

        if (isLocked) {
          return {
            _id: task._id,
            title: effectiveTitle,
            baseTitle: task.title,
            dueDate: effectiveDueDate,
            maxMarks: task.maxMarks,
            batchId: task.batchId,
            clusterId: task.clusterId || null,
            clusterNameSnapshot: task.clusterNameSnapshot || '',
            savedFromPreviousCluster,
            allocationMeta,
            taskType: task.taskType,
            scheduledAt: effectiveScheduledAt,
            isOptional: Boolean(task.isOptional),
            isLocked: true,
            description: 'Locked until scheduled release',
            category: task.category,
            workloadCategory: task.workloadCategory || 'regular_classroom',
            fileUrl: null,
            linkUrl: null,
            codingSpec: undefined,
            requiredLinks: []
          };
        }
        const visibleTask = redactCodingTaskForStudent(task);
        return {
          ...visibleTask,
          title: effectiveTitle,
          baseTitle: task.title,
          scheduledAt: effectiveScheduledAt,
          dueDate: effectiveDueDate,
          isLocked: false,
          savedFromPreviousCluster,
          allocationMeta
        };
      });
      return res.json(processedTasks);
    }

    res.json(tasks);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get task by ID
// @route   GET /api/tasks/:id
// @access  Private
const getTaskById = async (req, res) => {
  try {
    const task = await Task.findById(req.params.id).populate('batchId', 'batchName').lean();

    if (task) {
      if (req.user.role === 'student') {
        if (task.status === 'draft') {
          return res.status(404).json({ message: 'Task not found' });
        }
        const [studentEnr, members, subs, allocCtx] = await Promise.all([
          Enrollment.find({ studentId: req.user._id, status: 'approved' })
            .populate('clusterId', 'name color workloadType isDeleted')
            .select('batchId clusterId clusterNameSnapshot')
            .lean(),
          ClusterMembership.find({ studentId: req.user._id, batchId: task.batchId?._id || task.batchId }).lean(),
          Submission.find({ studentId: req.user._id, taskId: task._id }).select('taskId').lean(),
          loadStudentAllocationVisibilityContext({ studentId: req.user._id, batchIds: [task.batchId?._id || task.batchId] })
        ]);
        const visibleList = filterTasksForStudentClusters({
          tasks: [task],
          enrollments: studentEnr,
          memberships: members,
          submittedTaskIds: subs.map(s => s.taskId),
          studentTaskAllocations: allocCtx.studentTaskAllocations,
          managedTaskIdsByBatch: allocCtx.managedTaskIdsByBatch
        });
        if (visibleList.length === 0) {
          return res.status(403).json({ message: 'This task is not allocated to your cluster workload.' });
        }
        const allocRecord = allocCtx.allocationByTaskIdMap.get(normalizeIdStr(task._id)) || null;
        if (allocRecord) {
          task.baseTitle = task.title;
          task.title = allocRecord.taskTitleSnapshot || formatClusterBTaskTitle(task.title, allocRecord.approvedWorkloadPercent);
          if (allocRecord.scheduledAt) task.scheduledAt = allocRecord.scheduledAt;
          if (allocRecord.dueDate) task.dueDate = allocRecord.dueDate;
          task.allocationMeta = {
            allocationId: allocRecord._id,
            publicationId: allocRecord.publicationId,
            publicationVersion: allocRecord.publicationVersion,
            weekKey: allocRecord.weekKey,
            weekStartDate: allocRecord.weekStartDate || '',
            weekEndDate: allocRecord.weekEndDate || '',
            workloadCategory: allocRecord.workloadCategory,
            taskCategorySnapshot: allocRecord.taskCategorySnapshot,
            allocatedTitle: task.title,
            allocationSource: allocRecord.allocationSource,
            approvedWorkloadPercent: allocRecord.approvedWorkloadPercent,
            scheduledAt: task.scheduledAt || null,
            dueDate: task.dueDate || null,
            isManualOverride: Boolean(allocRecord.isManualOverride),
            overrideReason: allocRecord.overrideReason || ''
          };
        }
      }
      const isLocked = req.user.role === 'student' && task.scheduledAt && new Date(task.scheduledAt) > new Date();
      if (isLocked) {
        return res.json({
          _id: task._id,
          title: task.title,
          dueDate: task.dueDate,
          maxMarks: task.maxMarks,
          batchId: task.batchId,
          taskType: task.taskType,
          scheduledAt: task.scheduledAt,
          isOptional: Boolean(task.isOptional),
          isLocked: true,
          description: "Locked until scheduled release",
          category: task.category,
          fileUrl: null,
          linkUrl: null,
          codingSpec: undefined,
          requiredLinks: []
        });
      }
      if (req.user.role === 'student') {
        let revealHidden = false;
        if (task.taskType === 'coding') {
          revealHidden = Boolean(
            await Submission.exists({
              taskId: task._id,
              studentId: req.user._id,
              status: { $ne: 'resubmit' }
            })
          );
        }
        return res.json(redactCodingTaskForStudent(task, { revealHidden }));
      }
      res.json(task);
    } else {
      res.status(404).json({ message: 'Task not found' });
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update a task (including publishing a draft)
// @route   PUT /api/tasks/:id
// @access  Private (Mentor/Admin)
const updateTask = async (req, res) => {
  try {
    const existing = await Task.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ message: 'Task not found' });
    }

    const wasDraft = existing.status === 'draft';
    const updateData = { ...req.body };
    if (typeof updateData.description === 'string') {
      const strippedDesc = updateData.description.replace(/<[^>]*>/g, '').trim().toLowerCase();
      if (strippedDesc === 'locked until scheduled release') {
        delete updateData.description;
      }
    }
    if (updateData.status !== undefined) {
      updateData.status = updateData.status === 'draft' ? 'draft' : 'published';
    }
    if (updateData.dueDate !== undefined) {
      updateData.dueDate = updateData.dueDate ? parseToUTC(updateData.dueDate) : null;
    }
    if (updateData.scheduledAt !== undefined) {
      updateData.scheduledAt = updateData.scheduledAt ? parseToUTC(updateData.scheduledAt) : null;
    }
    if (updateData.isOptional !== undefined) {
      updateData.isOptional = toBoolFlag(updateData.isOptional);
    }
    if (updateData.taskType === 'coding' && updateData.codingSpec !== undefined) {
      updateData.codingSpec = sanitizeCodingSpecInput(updateData.codingSpec);
    }
    if (updateData.clusterId !== undefined) {
      const mongoose = require('mongoose');
      const canQueryClusters = mongoose.connection.readyState === 1 || Cluster.find !== mongoose.Model.find;
      const batchClusters = canQueryClusters
        ? await Cluster.find({ batchId: existing.batchId, isDeleted: false }).select('_id name workloadType').lean()
        : [];
      const clusterA = batchClusters.find(c => resolveClusterTier(c) === 'A') || null;

      if (!updateData.clusterId || ['all', 'batch', 'common'].includes(String(updateData.clusterId).toLowerCase())) {
        if (clusterA) {
          updateData.clusterId = clusterA._id;
          updateData.clusterNameSnapshot = clusterA.name;
        } else {
          updateData.clusterId = null;
          updateData.clusterNameSnapshot = '';
        }
      } else {
        const cl = (batchClusters.length > 0
          ? batchClusters.find(c => c._id.toString() === String(updateData.clusterId))
          : await Cluster.findById(updateData.clusterId).select('name workloadType').lean());
        if (!cl) {
          return res.status(400).json({ message: 'Target cluster not found.' });
        }
        if (clusterA && resolveClusterTier(cl) !== 'A') {
          return res.status(400).json({
            message: 'Tasks can only be allocated to Cluster A. SaRu AI automatically splits & schedules tasks for Cluster B.'
          });
        }
        updateData.clusterId = cl._id;
        updateData.clusterNameSnapshot = cl.name;
      }
    }

    if (updateData.workloadCategory !== undefined) {
      if (!['regular_classroom', 'daily_wfh', 'sunday_workload', 'festival_holiday'].includes(updateData.workloadCategory)) {
        delete updateData.workloadCategory;
      }
    }

    const effectiveStatus = updateData.status || existing.status || 'published';
    const effectiveDue = updateData.dueDate !== undefined ? updateData.dueDate : existing.dueDate;
    if (effectiveStatus !== 'draft' && (!effectiveDue || isNaN(new Date(effectiveDue).getTime()))) {
      return res.status(400).json({ message: 'Deadline / due date is required to publish a task.' });
    }

    const task = await Task.findByIdAndUpdate(req.params.id, updateData, {
      new: true,
      runValidators: true
    });

    if (task) {
      invalidateCacheKey(`task_spec:${req.params.id}`);
      const saruAutoAllocation = null;
      if (effectiveStatus !== 'draft') {
        invalidateStudentAnalyticsCache();
        if (wasDraft) {
          await emitPublishedTaskNotifications({
            tasks: [task],
            batchId: task.batchId,
            userName: req.user?.name || 'Mentor'
          });
        }
      }
      const taskObj = typeof task.toObject === 'function' ? task.toObject() : task;
      res.json({ ...taskObj, saruAutoAllocation });
    } else {
      res.status(404).json({ message: 'Task not found' });
    }
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    Clone an existing task (optionally into a target batch/cluster or saved as draft)
// @route   POST /api/tasks/:id/clone
// @access  Private (Mentor/Admin)
const cloneTask = async (req, res) => {
  try {
    const source = await Task.findById(req.params.id).lean();
    if (!source) {
      return res.status(404).json({ message: 'Source task not found.' });
    }

    const {
      batchId: rawBatchId,
      clusterId: rawClusterId,
      title: rawTitle,
      status: rawStatus,
      dueDate: rawDueDate,
      scheduledAt: rawScheduledAt,
      maxMarks: rawMaxMarks,
      category: rawCategory,
      isOptional: rawIsOptional
    } = req.body || {};

    const targetBatchId = rawBatchId || source.batchId;
    let resolvedClusterId = null;
    let clusterNameSnapshot = '';

    const candidateClusterId = rawClusterId !== undefined ? rawClusterId : source.clusterId;
    if (candidateClusterId && !['all', 'batch', 'common'].includes(String(candidateClusterId).toLowerCase())) {
      const cl = await Cluster.findOne({ _id: candidateClusterId, batchId: targetBatchId, isDeleted: false })
        .select('name')
        .lean();
      if (cl) {
        resolvedClusterId = cl._id;
        clusterNameSnapshot = cl.name;
      }
    }

    const normalizedStatus = rawStatus === 'published' ? 'published' : 'draft';
    const parsedDue = rawDueDate !== undefined
      ? (rawDueDate ? parseToUTC(rawDueDate) : null)
      : (source.dueDate ? new Date(source.dueDate) : null);

    if (normalizedStatus !== 'draft' && (!parsedDue || isNaN(parsedDue.getTime()))) {
      return res.status(400).json({ message: 'Deadline / due date is required when publishing cloned task.' });
    }

    let finalTitle = String(rawTitle || '').trim();
    if (!finalTitle) {
      const Batch = require('../models/Batch');
      let effectiveCfg = req.user?.taskSequenceConfig;
      if (!effectiveCfg?.anchorDateStr && targetBatchId) {
        const b = await Batch.findById(targetBatchId).populate('mentorId', 'taskSequenceConfig').lean();
        if (b?.mentorId?.taskSequenceConfig?.anchorDateStr) {
          effectiveCfg = b.mentorId.taskSequenceConfig;
        }
      }
      const resolved = resolveEffectiveWeekAndDay(effectiveCfg || {});
      const [clusters, dayTasks] = await Promise.all([
        Cluster.find({ batchId: targetBatchId, isDeleted: false }).select('_id name').lean(),
        Task.find({
          batchId: targetBatchId,
          title: new RegExp(`^W${resolved.week}D${resolved.day}T\\d+`, 'i')
        }).select('title clusterId clusterNameSnapshot').lean()
      ]);
      const { nextNumbers } = computeNextTaskNumbers({
        tasks: dayTasks,
        clusters,
        week: resolved.week,
        day: resolved.day
      });
      const streamKey = resolvedClusterId ? String(resolvedClusterId) : 'common';
      finalTitle = buildSequentialTaskTitle({
        week: resolved.week,
        day: resolved.day,
        taskNumber: nextNumbers[streamKey] || 1,
        clusterName: clusterNameSnapshot
      });
    }

    const effectiveWorkloadCat = (req.body?.workloadCategory && ['regular_classroom', 'daily_wfh', 'sunday_workload', 'festival_holiday'].includes(req.body.workloadCategory))
      ? req.body.workloadCategory
      : (source.workloadCategory || undefined);

    const cloned = await Task.create({
      title: finalTitle.slice(0, 100),
      description: source.description || '',
      taskType: source.taskType || 'text',
      fileUrl: source.fileUrl || '',
      linkUrl: source.linkUrl || '',
      category: rawCategory || source.category || 'General',
      ...(effectiveWorkloadCat ? { workloadCategory: effectiveWorkloadCat } : {}),
      dueDate: parsedDue,
      maxMarks: Number(rawMaxMarks) > 0 ? Number(rawMaxMarks) : (source.maxMarks || 10),
      status: normalizedStatus,
      batchId: targetBatchId,
      clusterId: resolvedClusterId,
      clusterNameSnapshot,
      createdBy: req.user._id,
      scheduledAt: rawScheduledAt !== undefined ? parseToUTC(rawScheduledAt) : (source.scheduledAt || null),
      isOptional: rawIsOptional !== undefined ? toBoolFlag(rawIsOptional) : Boolean(source.isOptional),
      requiredLinks: Array.isArray(source.requiredLinks) ? source.requiredLinks : []
    });

    const saruAutoAllocation = null;
    if (normalizedStatus !== 'draft') {
      invalidateStudentAnalyticsCache();
      await emitPublishedTaskNotifications({
        tasks: [cloned],
        batchId: cloned.batchId,
        userName: req.user?.name || 'Mentor'
      });
    }

    const populated = await Task.findById(cloned._id)
      .populate('batchId', 'batchName')
      .populate('clusterId', 'name color isDeleted')
      .lean();
    res.status(201).json({
      ...(populated || cloned.toObject()),
      saruAutoAllocation
    });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

/**
 * Clean up StudentTaskAllocations, Submissions, and Grades for deleted tasks so students never see orphaned Unknown Task grades.
 */
const cleanupRecordsForDeletedTasks = async (taskIds, removedBy = null, reason = 'Source task deleted') => {
  if (!Array.isArray(taskIds) || taskIds.length === 0) return;
  const StudentTaskAllocation = require('../models/StudentTaskAllocation');
  const matchingSubs = await Submission.find({ taskId: { $in: taskIds } }).select('_id').lean();
  const subIds = matchingSubs.map((s) => s._id);

  await Promise.all([
    StudentTaskAllocation.updateMany(
      { taskId: { $in: taskIds }, status: 'active' },
      {
        $set: {
          status: 'removed',
          removedAt: new Date(),
          removedBy,
          overrideReason: reason
        }
      }
    ),
    subIds.length > 0 ? Grade.deleteMany({ submissionId: { $in: subIds } }) : Promise.resolve(),
    subIds.length > 0 ? Submission.deleteMany({ _id: { $in: subIds } }) : Promise.resolve()
  ]);

  invalidateStudentAnalyticsCache();
  invalidateLeaderboardCache();
};

// @desc    Delete a task
// @route   DELETE /api/tasks/:id
// @access  Private/Admin
const deleteTask = async (req, res) => {
  try {
    const task = await Task.findById(req.params.id);

    if (task) {
      await task.deleteOne();
      await cleanupRecordsForDeletedTasks([task._id], req.user?._id || null, 'Source task deleted');
      res.json({ message: 'Task removed' });
    } else {
      res.status(404).json({ message: 'Task not found' });
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Bulk delete normal tasks and/or Cluster B % load allocations
// @route   POST /api/tasks/bulk-delete
// @access  Private (Mentor/Admin)
const bulkDeleteTasks = async (req, res) => {
  try {
    const mongoose = require('mongoose');
    const Batch = require('../models/Batch');
    const StudentTaskAllocation = require('../models/StudentTaskAllocation');

    const rawTaskIds = Array.isArray(req.body?.taskIds) ? req.body.taskIds : [];
    const rawClusterBItems = Array.isArray(req.body?.clusterBLoadItems) ? req.body.clusterBLoadItems : [];

    const validTaskIds = Array.from(
      new Set(rawTaskIds.map(id => String(id || '').trim()).filter(id => mongoose.Types.ObjectId.isValid(id)))
    );

    const validClusterBItems = rawClusterBItems
      .map(item => ({
        sourceTaskId: String(item?.sourceTaskId || '').trim(),
        approvedWorkloadPercent: Number(item?.approvedWorkloadPercent),
        batchId: item?.batchId ? String(item.batchId).trim() : null
      }))
      .filter(
        item =>
          mongoose.Types.ObjectId.isValid(item.sourceTaskId) &&
          [100, 75, 50, 25].includes(item.approvedWorkloadPercent)
      );

    if (validTaskIds.length === 0 && validClusterBItems.length === 0) {
      return res.status(400).json({ message: 'Select at least one task or Cluster B load to delete.' });
    }

    let allowedBatchIdStrings = null;
    if (req.user.role === 'mentor') {
      const mentorBatches = await Batch.find({
        $or: [{ mentorId: req.user._id }, { mentors: req.user._id }]
      })
        .select('_id')
        .lean();
      allowedBatchIdStrings = new Set(mentorBatches.map(b => b._id.toString()));
    }

    let deletedTasksCount = 0;
    if (validTaskIds.length > 0) {
      const taskQuery = { _id: { $in: validTaskIds } };
      if (allowedBatchIdStrings) {
        taskQuery.batchId = { $in: Array.from(allowedBatchIdStrings) };
      }
      const targetTasks = await Task.find(taskQuery).select('_id').lean();
      const targetIds = targetTasks.map(t => t._id);
      if (targetIds.length > 0) {
        const delRes = await Task.deleteMany({ _id: { $in: targetIds } });
        deletedTasksCount = delRes.deletedCount || 0;
        await cleanupRecordsForDeletedTasks(targetIds, req.user._id, 'Bulk task deletion');
      }
    }

    let removedClusterBAllocationsCount = 0;
    let removedClusterBGroupsCount = 0;
    const now = new Date();
    for (const item of validClusterBItems) {
      if (allowedBatchIdStrings && item.batchId && !allowedBatchIdStrings.has(item.batchId)) {
        continue;
      }
      const allocFilter = {
        taskId: item.sourceTaskId,
        approvedWorkloadPercent: item.approvedWorkloadPercent,
        status: 'active'
      };
      if (item.batchId && mongoose.Types.ObjectId.isValid(item.batchId)) {
        allocFilter.batchId = item.batchId;
      } else if (allowedBatchIdStrings) {
        allocFilter.batchId = { $in: Array.from(allowedBatchIdStrings) };
      }
      const updRes = await StudentTaskAllocation.updateMany(allocFilter, {
        $set: {
          status: 'removed',
          removedAt: now,
          removedBy: req.user._id,
          overrideReason: 'Deleted Cluster B load from Task Management'
        },
        $push: {
          history: {
            action: 'manual_removed',
            source: 'manual_mentor',
            actorId: req.user._id,
            actorName: req.user.name || 'Mentor',
            reason: 'Deleted Cluster B load from Task Management',
            at: now
          }
        }
      });
      if ((updRes.modifiedCount || 0) > 0) {
        removedClusterBGroupsCount += 1;
        removedClusterBAllocationsCount += updRes.modifiedCount || 0;
      }
    }

    invalidateStudentAnalyticsCache();
    res.json({
      success: true,
      deletedTasksCount,
      removedClusterBGroupsCount,
      removedClusterBAllocationsCount,
      message: `Deleted ${deletedTasksCount} task(s) and cleared ${removedClusterBGroupsCount} Cluster B load group(s).`
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get batch tracker data
// @route   GET /api/tasks/tracker/:batchId
// @access  Private/Admin
const getBatchTrackerData = async (req, res) => {
  try {
    const { batchId } = req.params;
    const { clusterId } = req.query;

    const Enrollment = require('../models/Enrollment');

    if (req.user.role === 'student') {
      const isEnrolled = await Enrollment.findOne({ studentId: req.user._id, batchId, status: 'approved' });
      if (!isEnrolled) {
        return res.status(403).json({ message: 'Not authorized to view tracker for this batch.' });
      }
    } else if (req.user.role === 'mentor') {
      const Batch = require('../models/Batch');
      const isMentorBatch = await Batch.findOne({
        _id: batchId,
        $or: [{ mentorId: req.user._id }, { mentors: req.user._id }]
      });
      if (!isMentorBatch) {
        return res.status(403).json({ message: 'Not authorized to view tracker for this batch.' });
      }
    }

    const Leetcode = require('../models/Leetcode');

    let taskQuery = { batchId, status: { $ne: 'draft' } };
    let leetcodeQuery = { batchId };
    if (req.user.role === 'student') {
      const scheduleFilter = [
        { scheduledAt: { $exists: false } },
        { scheduledAt: null },
        { scheduledAt: { $lte: new Date() } }
      ];
      taskQuery.$or = scheduleFilter;
      leetcodeQuery.$or = scheduleFilter;
    } else if (clusterId && clusterId !== 'all') {
      const targetCId = clusterId === 'batch' ? null : clusterId;
      taskQuery.clusterId = targetCId;
      leetcodeQuery.clusterId = targetCId;
    }

    const enrollFilter = { batchId, status: 'approved' };
    if (req.user.role === 'student') {
      enrollFilter.studentId = req.user._id;
    } else if (clusterId && clusterId !== 'all' && clusterId !== 'batch') {
      enrollFilter.clusterId = clusterId === 'unassigned' ? null : clusterId;
    }

    const [enrollments, rawTasks, rawLeetcodeProblems, batchClusters] = await Promise.all([
      Enrollment.find(enrollFilter)
        .populate('studentId', 'name rollNumber email')
        .populate('clusterId', 'name color workloadType isDeleted')
        .select('studentId batchId clusterId clusterNameSnapshot')
        .lean(),
      Task.find(taskQuery)
        .populate('clusterId', 'name color isDeleted')
        .sort({ dueDate: 1 })
        .select('title category dueDate clusterId clusterNameSnapshot scheduledAt createdAt batchId')
        .lean(),
      Leetcode.find(leetcodeQuery)
        .populate('clusterId', 'name color isDeleted')
        .sort({ deadline: 1 })
        .select('title deadline createdAt scheduledAt batchId clusterId clusterNameSnapshot')
        .lean(),
      Cluster.find({ batchId, isDeleted: false }).sort({ createdAt: 1 }).select('name color').lean()
    ]);

    const students = enrollments
      .filter(e => e.studentId !== null)
      .map(e => {
        const cDoc = e.clusterId && typeof e.clusterId === 'object' && !e.clusterId.isDeleted ? e.clusterId : null;
        return {
          ...e.studentId,
          clusterId: cDoc ? cDoc._id.toString() : (normalizeIdStr(e.clusterId) || null),
          clusterName: cDoc ? cDoc.name : (e.clusterNameSnapshot || ''),
          clusterColor: cDoc ? cDoc.color : 'indigo'
        };
      });

    let tasks = rawTasks;
    let leetcodeProblems = rawLeetcodeProblems;
    const studentIds = students.map(s => s._id);
    const taskIds = tasks.map(t => t._id);
    const problemIds = leetcodeProblems.map(p => p._id);

    const LeetcodeSubmission = require('../models/LeetcodeSubmission');

    const [submissions, leetcodeSubmissions] = await Promise.all([
      Submission.find({
        taskId: { $in: taskIds },
        studentId: { $in: studentIds }
      }).select('taskId studentId status').lean(),
      LeetcodeSubmission.find({
        problemId: { $in: problemIds },
        studentId: { $in: studentIds }
      }).select('problemId studentId').lean()
    ]);

    if (req.user.role === 'student') {
      const [memberships, allocationCtx] = await Promise.all([
        ClusterMembership.find({ studentId: req.user._id, batchId }).lean(),
        loadStudentAllocationVisibilityContext({ studentId: req.user._id, batchIds: [batchId] })
      ]);
      const mySubs = submissions.filter(s => s.studentId.toString() === req.user._id.toString()).map(s => s.taskId);
      const myLcSubs = leetcodeSubmissions.filter(s => s.studentId.toString() === req.user._id.toString()).map(s => s.problemId);
      tasks = filterTasksForStudentClusters({
        tasks,
        enrollments,
        memberships,
        submittedTaskIds: mySubs,
        studentTaskAllocations: allocationCtx.studentTaskAllocations,
        managedTaskIdsByBatch: allocationCtx.managedTaskIdsByBatch
      });
      leetcodeProblems = filterTasksForStudentClusters({
        tasks: leetcodeProblems,
        enrollments,
        memberships,
        submittedTaskIds: myLcSubs
      });
    }

    res.json({ students, tasks, submissions, leetcodeProblems, leetcodeSubmissions, clusters: batchClusters });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Toggle task submission
// @route   POST /api/tasks/tracker/toggle
// @access  Private/Admin
const toggleTaskSubmission = async (req, res) => {
  try {
    const { taskId, studentId, completed } = req.body;
    
    if (completed) {
      const existing = await Submission.findOne({ taskId, studentId });
      if (!existing) {
        await Submission.create({
          taskId,
          studentId,
          submissionType: 'text',
          textContent: 'Marked completed by Admin',
          status: 'graded'
        });
      }
    } else {
      await Submission.findOneAndDelete({ taskId, studentId });
    }
    
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// Helper: RFC-4180 style CSV parser handling quoted commas and newlines
const parseCSVText = (csvText) => {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    const next = csvText[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field.trim());
        field = '';
      } else if (ch === '\r' && next === '\n') {
        row.push(field.trim());
        if (row.some(c => c !== '')) rows.push(row);
        row = [];
        field = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        row.push(field.trim());
        if (row.some(c => c !== '')) rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some(c => c !== '')) rows.push(row);
  }
  return rows;
};

// @desc    Fetch and parse a public/shared Google Sheet CSV for bulk task allocation
// @route   POST /api/tasks/parse-gsheet
// @access  Private (Mentor/Admin)
const parseGoogleSheet = async (req, res) => {
  try {
    const { sheetUrl } = req.body;
    if (!sheetUrl || typeof sheetUrl !== 'string') {
      return res.status(400).json({ message: 'Google Sheet URL is required.' });
    }

    const match = sheetUrl.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    if (!match || !match[1]) {
      return res.status(400).json({ message: 'Invalid Google Sheet URL. Expected format: https://docs.google.com/spreadsheets/d/<ID>/...' });
    }

    const sheetId = match[1];
    const gidMatch = sheetUrl.match(/[?&#]gid=(\d+)/);
    const gidParam = gidMatch ? `&gid=${gidMatch[1]}` : '';
    const exportUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv${gidParam}`;

    const response = await fetch(exportUrl, { redirect: 'follow' });
    if (!response.ok) {
      return res.status(400).json({
        message: 'Could not fetch Google Sheet. Make sure link sharing is set to "Anyone with the link can view".'
      });
    }

    const contentType = response.headers.get('content-type') || '';
    const text = await response.text();
    if (contentType.includes('text/html') || text.trim().startsWith('<!DOCTYPE') || text.trim().startsWith('<html')) {
      return res.status(400).json({
        message: 'Google Sheet returned a login/HTML page. Please set sharing to "Anyone with the link can view".'
      });
    }

    const matrix = parseCSVText(text);
    if (matrix.length < 2) {
      return res.status(400).json({ message: 'The Google Sheet appears empty or has no data rows.' });
    }

    const headers = matrix[0];
    const rows = matrix.slice(1).map(cols => {
      const obj = {};
      headers.forEach((h, idx) => {
        if (h) obj[h] = cols[idx] !== undefined ? cols[idx] : '';
      });
      return obj;
    });

    res.json({ headers, rows, totalRows: rows.length });
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to parse Google Sheet.' });
  }
};

// @desc    Parse Google Sheet of bulk Coding Questions, Test Cases & Expected TC/SC
// @route   POST /api/tasks/parse-coding-gsheet
// @access  Private (Mentor/Admin)
const parseCodingGoogleSheetEndpoint = async (req, res) => {
  try {
    const { sheetUrl, rawText } = req.body || {};
    const hasRawText = typeof rawText === 'string' && rawText.trim().length > 0;
    const hasSheetUrl = typeof sheetUrl === 'string' && sheetUrl.trim().length > 0;
    if (!hasRawText && !hasSheetUrl) {
      return res.status(400).json({
        message: 'Provide a Google Sheet URL, pasted CSV/TSV coding table data, or upload a sheet file.'
      });
    }
    const parsed = hasRawText
      ? parseCodingFromText(rawText)
      : await parseCodingGoogleSheet(sheetUrl.trim());
    res.json({
      ...parsed,
      source: hasRawText ? 'pasted_or_file' : 'google_sheet',
      templateFormat: CODING_SHEET_TEMPLATE
    });
  } catch (error) {
    res.status(400).json({ message: error.message || 'Failed to parse Coding Google Sheet.' });
  }
};

// @desc    Bulk create and schedule multiple tasks for a batch
// @route   POST /api/tasks/bulk
// @access  Private (Mentor/Admin)
const bulkCreateTasks = async (req, res) => {
  try {
    const { batchId, clusterId: defaultClusterId, tasks: taskItems, status: batchStatus } = req.body;
    if (!batchId) {
      return res.status(400).json({ message: 'batchId is required.' });
    }
    if (!Array.isArray(taskItems) || taskItems.length === 0) {
      return res.status(400).json({ message: 'At least one task is required for bulk scheduling.' });
    }
    if (taskItems.length > 500) {
      return res.status(400).json({ message: 'Maximum 500 tasks can be scheduled in a single batch.' });
    }

    const Batch = require('../models/Batch');
    const batch = await Batch.findById(batchId).select('mentorId mentors batchName festivalDates').lean();
    if (!batch) {
      return res.status(404).json({ message: 'Batch not found.' });
    }
    const festivalDateSet = buildFestivalDateSet(batch.festivalDates);

    if (req.user.role === 'mentor') {
      const uid = req.user._id.toString();
      const isLead = batch.mentorId && batch.mentorId.toString() === uid;
      const isCo = Array.isArray(batch.mentors) && batch.mentors.some(m => m && m.toString() === uid);
      if (!isLead && !isCo) {
        return res.status(403).json({ message: 'Not authorized to allocate tasks to this batch.' });
      }
    }

    const validCategories = ['CW', 'HW', 'General', 'Project'];
    const validTypes = ['text', 'file', 'link', 'coding'];

    const batchClusters = await Cluster.find({ batchId, isDeleted: false }).select('_id name workloadType').lean();
    const clusterById = new Map(batchClusters.map(c => [c._id.toString(), c]));
    const clusterByName = new Map(batchClusters.map(c => [c.name.trim().toLowerCase(), c]));
    const clusterA = batchClusters.find(c => resolveClusterTier(c) === 'A') || null;

    const resolvedDefaultCluster = clusterA
      || ((defaultClusterId && defaultClusterId !== 'all' && defaultClusterId !== 'batch')
        ? clusterById.get(defaultClusterId.toString()) || null
        : null);

    const defaultStatus = batchStatus === 'draft' ? 'draft' : 'published';
    const docsToInsert = [];
    const docsToUpdate = [];
    const errors = [];

    taskItems.forEach((item, index) => {
      const title = (item.title || '').toString().trim().slice(0, 100);
      if (!title) {
        errors.push(`Row ${index + 1}: Title is required.`);
        return;
      }

      const rowStatus = item.status === 'draft'
        ? 'draft'
        : (item.status === 'published' ? 'published' : defaultStatus);

      const parsedDue = item.dueDate ? parseToUTC(item.dueDate) : null;
      if (rowStatus !== 'draft' && (!parsedDue || isNaN(parsedDue.getTime()))) {
        errors.push(`Row ${index + 1} ("${title}"): Invalid deadline / dueDate.`);
        return;
      }
      if (item.dueDate && (!parsedDue || isNaN(parsedDue.getTime()))) {
        errors.push(`Row ${index + 1} ("${title}"): Invalid deadline / dueDate.`);
        return;
      }

      const parsedSched = item.scheduledAt ? parseToUTC(item.scheduledAt) : null;
      if (item.scheduledAt && (!parsedSched || isNaN(parsedSched.getTime()))) {
        errors.push(`Row ${index + 1} ("${title}"): Invalid scheduledAt date.`);
        return;
      }

      const rawCat = (item.category || 'General').toString().trim();
      const matchedCat = validCategories.find(c => c.toLowerCase() === rawCat.toLowerCase()) || 'General';

      const rawType = (item.taskType || 'text').toString().trim().toLowerCase();
      const matchedType = validTypes.includes(rawType) ? rawType : (item.linkUrl ? 'link' : 'text');

      let reqLinks = [];
      if (Array.isArray(item.requiredLinks)) {
        reqLinks = item.requiredLinks
          .filter(rl => rl && (rl.label || typeof rl === 'string'))
          .map(rl => typeof rl === 'string'
            ? { label: rl.trim(), isMandatory: true }
            : { label: String(rl.label).trim(), isMandatory: rl.isMandatory !== false }
          );
      } else if (typeof item.requiredLinks === 'string' && item.requiredLinks.trim()) {
        reqLinks = item.requiredLinks
          .split(/[,;|]/)
          .map(s => s.trim())
          .filter(Boolean)
          .map(label => ({ label, isMandatory: true }));
      }

      let rowCluster = resolvedDefaultCluster;
      if (item.clusterId !== undefined && item.clusterId !== null && String(item.clusterId).trim() !== '') {
        const cid = String(item.clusterId).trim().toLowerCase();
        if (cid === 'all' || cid === 'batch' || cid === 'common') {
          rowCluster = clusterA || null;
        } else {
          rowCluster = clusterById.get(item.clusterId.toString()) || rowCluster;
        }
      } else if (item.clusterName && String(item.clusterName).trim()) {
        const key = String(item.clusterName).trim().toLowerCase();
        if (key === 'all' || key === 'batch' || key === 'all clusters' || key === 'common') {
          rowCluster = clusterA || null;
        } else {
          rowCluster = clusterByName.get(key) || rowCluster;
        }
      }
      if (clusterA) {
        if (rowCluster && resolveClusterTier(rowCluster) !== 'A') {
          errors.push(`Row ${index + 1} ("${title}"): Tasks can only be allocated to Cluster A. SaRu AI automatically splits to Cluster B.`);
          return;
        }
        rowCluster = clusterA;
      }

      const rawWorkloadCat = (item.workloadCategory || '').toString().trim();
      const matchedWorkloadCat = (rawWorkloadCat && rawWorkloadCat !== 'auto' && WORKLOAD_CATEGORIES.includes(rawWorkloadCat))
        ? rawWorkloadCat
        : inferTaskWorkloadCategory({
            title,
            category: matchedCat,
            scheduledAt: parsedSched,
            dueDate: (parsedDue && !isNaN(parsedDue.getTime())) ? parsedDue : null
          }, festivalDateSet);

      const payload = {
        title,
        description: (item.description || '').toString().trim(),
        taskType: matchedType,
        ...(matchedType === 'coding' ? { codingSpec: sanitizeCodingSpecInput(item.codingSpec) } : {}),
        category: matchedCat,
        workloadCategory: matchedWorkloadCat,
        fileUrl: item.fileUrl || '',
        linkUrl: item.linkUrl || '',
        dueDate: (parsedDue && !isNaN(parsedDue.getTime())) ? parsedDue : null,
        maxMarks: Number(item.maxMarks) > 0 ? Number(item.maxMarks) : 10,
        status: rowStatus,
        batchId,
        clusterId: rowCluster ? rowCluster._id : null,
        clusterNameSnapshot: rowCluster ? rowCluster.name : '',
        createdBy: req.user._id,
        scheduledAt: parsedSched,
        isOptional: item.isOptional !== undefined ? toBoolFlag(item.isOptional) : toBoolFlag(req.body?.defaultIsOptional),
        requiredLinks: reqLinks
      };

      if (item.existingTaskId) {
        docsToUpdate.push({ existingTaskId: item.existingTaskId, payload });
      } else {
        docsToInsert.push(payload);
      }
    });

    if (errors.length > 0 && docsToInsert.length === 0 && docsToUpdate.length === 0) {
      return res.status(400).json({ message: errors[0], errors });
    }

    const updatedTasks = [];
    for (const { existingTaskId, payload } of docsToUpdate) {
      const { createdBy: _ignoreCreator, ...mutableFields } = payload;
      const upd = await Task.findOneAndUpdate(
        { _id: existingTaskId, batchId },
        { $set: mutableFields },
        { new: true, runValidators: true }
      );
      if (upd) updatedTasks.push(upd);
    }

    const insertedTasks = docsToInsert.length > 0 ? await Task.insertMany(docsToInsert) : [];
    const allSavedTasks = [...insertedTasks, ...updatedTasks];
    const publishedTasks = allSavedTasks.filter(t => t.status !== 'draft');

    const saruAutoAllocation = null;
    if (publishedTasks.length > 0) {
      invalidateStudentAnalyticsCache();
      await emitPublishedTaskNotifications({
        tasks: publishedTasks,
        batchId,
        userName: req.user?.name || 'Mentor'
      });
    }

    res.status(201).json({
      success: true,
      createdCount: allSavedTasks.length,
      insertedCount: insertedTasks.length,
      updatedCount: updatedTasks.length,
      draftCount: allSavedTasks.filter(t => t.status === 'draft').length,
      publishedCount: publishedTasks.length,
      skippedCount: errors.length,
      errors,
      tasks: allSavedTasks,
      saruAutoAllocation
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get next sequential task titles & profile-derived Week/Day for a batch
// @route   GET /api/tasks/sequence-info
// @access  Private (Mentor/Admin)
const getTaskSequenceInfo = async (req, res) => {
  try {
    const { batchId, week: weekQuery, day: dayQuery, targetDate } = req.query;
    const Batch = require('../models/Batch');

    let effectiveCfg = req.user?.taskSequenceConfig;
    let configSource = 'profile';

    if ((!effectiveCfg || !effectiveCfg.anchorDateStr) && batchId) {
      const batch = await Batch.findById(batchId)
        .populate('mentorId', 'taskSequenceConfig name')
        .lean();
      if (batch?.mentorId?.taskSequenceConfig?.anchorDateStr) {
        effectiveCfg = batch.mentorId.taskSequenceConfig;
        configSource = 'batch_mentor';
      }
    }

    if (!effectiveCfg || !effectiveCfg.anchorDateStr) {
      configSource = 'default';
    }

    const parsedDate = targetDate ? parseToUTC(targetDate) : new Date();
    const validTargetDate = (parsedDate && !isNaN(parsedDate.getTime())) ? parsedDate : new Date();
    const resolved = resolveEffectiveWeekAndDay(effectiveCfg || {}, validTargetDate);

    const reqW = parseInt(weekQuery, 10);
    const reqD = parseInt(dayQuery, 10);
    const week = (!isNaN(reqW) && reqW >= 1) ? reqW : resolved.week;
    const day = (!isNaN(reqD) && reqD >= 1) ? reqD : resolved.day;

    let clusters = [];
    let dayTasks = [];
    if (batchId) {
      [clusters, dayTasks] = await Promise.all([
        Cluster.find({ batchId, isDeleted: false }).select('_id name color').sort({ createdAt: 1 }).lean(),
        Task.find({
          batchId,
          title: new RegExp(`^W${week}D${day}T\\d+`, 'i')
        }).select('title clusterId clusterNameSnapshot').lean()
      ]);
    }

    const { maxByStream, nextNumbers } = computeNextTaskNumbers({
      tasks: dayTasks,
      clusters,
      week,
      day
    });

    const clusterSuffixes = { common: '' };
    const nextTitles = {
      common: buildSequentialTaskTitle({ week, day, taskNumber: nextNumbers.common || 1, clusterName: '' })
    };

    for (const c of clusters) {
      const cid = String(c._id);
      const suffix = formatClusterCodeSuffix(c.name || '');
      clusterSuffixes[cid] = suffix;
      nextTitles[cid] = buildSequentialTaskTitle({
        week,
        day,
        taskNumber: nextNumbers[cid] || 1,
        clusterName: c.name || ''
      });
    }

    res.json({
      week,
      day,
      prefix: `W${week}D${day}`,
      autoWeek: resolved.week,
      autoDay: resolved.day,
      autoPrefix: resolved.prefix,
      configSource,
      config: {
        anchorWeek: resolved.anchorWeek,
        anchorDay: resolved.anchorDay,
        anchorDateStr: resolved.anchorDateStr,
        daysPerWeek: resolved.daysPerWeek,
        autoAdvanceDaily: resolved.autoAdvanceDaily,
        dateStr: resolved.dateStr
      },
      nextNumbers,
      maxByStream,
      clusterSuffixes,
      nextTitles
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get active Cluster B % workload tasks grouped by (task, approvedWorkloadPercent)
// @route   GET /api/tasks/cluster-b-loads
// @access  Private (Mentor/Admin)
const getClusterBScheduledLoads = async (req, res) => {
  try {
    const StudentTaskAllocation = require('../models/StudentTaskAllocation');
    const Batch = require('../models/Batch');
    const { batchId } = req.query;

    const allocQuery = {
      status: 'active',
      approvedWorkloadPercent: { $in: [100, 75, 50, 25] }
    };

    if (batchId && batchId !== 'all') {
      allocQuery.batchId = batchId;
    } else if (req.user.role === 'mentor') {
      const mentorBatches = await Batch.find({
        $or: [{ mentorId: req.user._id }, { mentors: req.user._id }]
      }).select('_id').lean();
      allocQuery.batchId = { $in: mentorBatches.map(b => b._id) };
    }

    const allocations = await StudentTaskAllocation.find(allocQuery)
      .populate(
        'taskId',
        'title description taskType category workloadCategory fileUrl linkUrl dueDate scheduledAt maxMarks status batchId clusterId clusterNameSnapshot isOptional requiredLinks createdAt'
      )
      .populate('batchId', 'batchName')
      .populate('clusterId', 'name color isDeleted')
      .populate('studentId', 'name rollNumber')
      .lean();

    const groupedMap = new Map();

    for (const alloc of allocations) {
      const srcTask = alloc.taskId && typeof alloc.taskId === 'object' ? alloc.taskId : null;
      if (!srcTask || !srcTask._id || srcTask.status === 'draft') continue;

      const pct = [100, 75, 50, 25].includes(Number(alloc.approvedWorkloadPercent))
        ? Number(alloc.approvedWorkloadPercent)
        : 100;
      const bIdStr = normalizeIdStr(alloc.batchId);
      const tIdStr = normalizeIdStr(srcTask._id);
      const key = `${bIdStr}:${tIdStr}:${pct}`;

      const effSched = alloc.scheduledAt || srcTask.scheduledAt || null;
      const effDue = alloc.dueDate || srcTask.dueDate || null;
      const uniqueTitle = alloc.taskTitleSnapshot || formatClusterBTaskTitle(srcTask.title, pct);

      let entry = groupedMap.get(key);
      if (!entry) {
        const suffixDigit = CLUSTER_B_TITLE_SUFFIX_BY_PERCENT[pct] || '';
        const clusterObj = (alloc.clusterId && typeof alloc.clusterId === 'object' && !alloc.clusterId.isDeleted)
          ? alloc.clusterId
          : null;
        entry = {
          _id: `cb_${tIdStr}_${pct}`,
          sourceTaskId: tIdStr,
          isClusterBLoad: true,
          approvedWorkloadPercent: pct,
          tierSuffixDigit: suffixDigit,
          title: uniqueTitle,
          baseTitle: srcTask.title,
          description: srcTask.description || '',
          taskType: srcTask.taskType || 'text',
          category: srcTask.category || alloc.taskCategorySnapshot || 'General',
          workloadCategory: alloc.workloadCategory || srcTask.workloadCategory || 'regular_classroom',
          fileUrl: srcTask.fileUrl || '',
          linkUrl: srcTask.linkUrl || '',
          maxMarks: Number(srcTask.maxMarks ?? 10) || 10,
          status: 'published',
          isOptional: Boolean(srcTask.isOptional),
          requiredLinks: Array.isArray(srcTask.requiredLinks) ? srcTask.requiredLinks : [],
          batchId: (alloc.batchId && typeof alloc.batchId === 'object') ? alloc.batchId : { _id: alloc.batchId, batchName: 'Batch' },
          clusterId: clusterObj || null,
          clusterNameSnapshot: clusterObj?.name || alloc.clusterNameSnapshot || 'Cluster B',
          scheduledAt: effSched,
          dueDate: effDue,
          createdAt: alloc.allocatedAt || srcTask.createdAt,
          allocationSource: alloc.allocationSource || 'saru_ai',
          assignedStudents: [],
          studentCount: 0
        };
        groupedMap.set(key, entry);
      } else {
        if (effSched) {
          const effMs = new Date(effSched).getTime();
          const curMs = entry.scheduledAt ? new Date(entry.scheduledAt).getTime() : NaN;
          if (!Number.isFinite(curMs) || effMs < curMs) {
            entry.scheduledAt = effSched;
          }
        }
        if (effDue) {
          const dueMs = new Date(effDue).getTime();
          const curDueMs = entry.dueDate ? new Date(entry.dueDate).getTime() : NaN;
          if (!Number.isFinite(curDueMs) || dueMs > curDueMs) {
            entry.dueDate = effDue;
          }
        }
      }

      if (alloc.studentId) {
        entry.assignedStudents.push({
          _id: normalizeIdStr(alloc.studentId),
          name: alloc.studentId?.name || 'Student',
          rollNumber: alloc.studentId?.rollNumber || '',
          scheduledAt: effSched,
          dueDate: effDue
        });
        entry.studentCount = entry.assignedStudents.length;
      }
    }

    const loads = Array.from(groupedMap.values()).sort((a, b) => {
      const aMs = new Date(a.scheduledAt || a.createdAt || 0).getTime() || 0;
      const bMs = new Date(b.scheduledAt || b.createdAt || 0).getTime() || 0;
      if (aMs !== bMs) return bMs - aMs;
      return b.approvedWorkloadPercent - a.approvedWorkloadPercent;
    });

    res.json({ loads });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const computeStudentWorkloadBonusStateForDate = async (studentId, dateStr, now = new Date()) => {
  const enrollments = await Enrollment.find({ studentId, status: 'approved' })
    .populate('clusterId', 'name color workloadType isDeleted')
    .lean();

  const myBatchIds = enrollments.map(e => e.batchId).filter(Boolean);
  if (myBatchIds.length === 0) {
    return buildDailyWorkloadBonusSummary({ onsiteTasks: [], wfhTasks: [], now, dateStr });
  }

  const BatchModel = require('../models/Batch');
  const [rawTasks, memberships, submissions, allocationCtx, claims, batches] = await Promise.all([
    Task.find({ batchId: { $in: myBatchIds }, status: { $ne: 'draft' } })
      .populate('clusterId', 'name color isDeleted')
      .select('title workloadCategory category scheduledAt createdAt dueDate batchId clusterId clusterNameSnapshot isOptional')
      .lean(),
    ClusterMembership.find({ studentId }).select('batchId clusterId joinedAt leftAt shiftReason').lean(),
    Submission.find({ studentId }).select('taskId status submittedAt createdAt').lean(),
    loadStudentAllocationVisibilityContext({ studentId, batchIds: myBatchIds }),
    WorkloadBonusClaim.find({ studentId, dateStr }).lean(),
    BatchModel.find({ _id: { $in: myBatchIds } }).select('festivalDates').lean()
  ]);

  const allFestivalDates = [];
  for (const b of batches || []) {
    if (Array.isArray(b?.festivalDates)) {
      allFestivalDates.push(...b.festivalDates);
    }
  }

  const submittedTaskIds = submissions.map(s => s.taskId);
  const visibleTasks = filterTasksForStudentClusters({
    tasks: rawTasks,
    enrollments,
    memberships,
    submittedTaskIds,
    studentTaskAllocations: allocationCtx.studentTaskAllocations,
    managedTaskIdsByBatch: allocationCtx.managedTaskIdsByBatch
  });

  const completedTaskIdSet = new Set();
  for (const sub of submissions) {
    if (sub && sub.taskId && isSubmissionCompletedBeforeExpiry(sub, dateStr)) {
      completedTaskIdSet.add(normalizeIdStr(sub.taskId));
    }
  }

  const special = resolveSpecialDayContext({ dateStr, festivalDates: allFestivalDates });
  const sundaySpecial = special.isSundaySpecial;
  const onsiteTasks = [];
  const wfhTasks = [];
  for (const task of visibleTasks) {
    const alloc = allocationCtx.allocationByTaskIdMap.get(normalizeIdStr(task._id)) || null;
    const effectiveSched = (alloc && alloc.scheduledAt) ? alloc.scheduledAt : task.scheduledAt;
    if (!isTaskScheduledForTodayIST(task, dateStr, effectiveSched)) continue;
    const wCat = alloc?.workloadCategory || task.workloadCategory || 'regular_classroom';
    if (special.isFestivalSpecial) {
      // Festival Special has no Onsite; all scheduled tasks feed the Festival 3x WFH track
      wfhTasks.push(task);
    } else if (sundaySpecial) {
      // Sunday has no Onsite; WFH/Sunday/Sunday-scheduled tasks feed the Sunday Special 2x WFH bonus track
      if (wCat !== 'festival_holiday') {
        wfhTasks.push(task);
      }
    } else if (wCat === 'daily_wfh') {
      wfhTasks.push(task);
    } else if (wCat === 'regular_classroom') {
      onsiteTasks.push(task);
    }
  }

  return buildDailyWorkloadBonusSummary({
    onsiteTasks,
    wfhTasks,
    completedTaskIdSet,
    claims,
    now,
    dateStr,
    festivalDates: allFestivalDates
  });
};

const claimStudentWorkloadBonusForDate = async ({
  studentId,
  dateStr,
  track = 'all',
  milestone = null,
  autoClaimed = false,
  allowPastDateAutoClaim = false,
  now = new Date()
}) => {
  const currentBonus = await computeStudentWorkloadBonusStateForDate(studentId, dateStr, now);
  if (!allowPastDateAutoClaim && currentBonus.isExpired) {
    const err = new Error("Today's workload bonus window expired at 11:59 PM IST.");
    err.statusCode = 400;
    throw err;
  }

  const requestedTrack = String(track || 'all').trim().toLowerCase();
  const candidateTracks = ['onsite', 'wfh'].filter(t => requestedTrack === 'all' || requestedTrack === t);
  if (candidateTracks.length === 0) {
    const err = new Error('track must be onsite, wfh, or all.');
    err.statusCode = 400;
    throw err;
  }
  if (currentBonus.isSundaySpecial && requestedTrack === 'onsite') {
    const err = new Error('No Onsite bonus on Sunday — only Sunday Special (2x WFH) bonus is active.');
    err.statusCode = 400;
    throw err;
  }

  const toClaim = [];
  for (const trackKey of candidateTracks) {
    const trackState = currentBonus.tracks[trackKey];
    if (!trackState || trackState.enabled === false) continue;
    for (const m of trackState.milestones) {
      const eligible = allowPastDateAutoClaim ? m.autoClaimEligible : m.unlocked;
      if (!eligible) continue;
      if (milestone !== null && m.milestone !== milestone) continue;
      toClaim.push({
        track: trackKey,
        trackLabel: trackState.label || WORKLOAD_BONUS_TRACKS[trackKey].label,
        milestone: m.milestone,
        coins: m.coins,
        completed: trackState.completed,
        total: trackState.total
      });
    }
  }

  if (toClaim.length === 0) {
    return {
      totalAwarded: 0,
      claimedItems: [],
      coins: null,
      bonus: currentBonus
    };
  }

  const claimedItems = [];
  let totalAwarded = 0;

  for (const item of toClaim) {
    try {
      await WorkloadBonusClaim.create({
        studentId,
        dateStr,
        track: item.track,
        milestone: item.milestone,
        coinsAwarded: item.coins,
        completedAtClaim: item.completed,
        totalAtClaim: item.total,
        autoClaimed: Boolean(autoClaimed),
        claimedAt: now
      });
      claimedItems.push(item);
      totalAwarded += item.coins;
    } catch (err) {
      if (err && err.code === 11000) {
        continue; // Already claimed safely
      }
      throw err;
    }
  }

  let updatedCoins = null;
  if (totalAwarded > 0) {
    const historyEntries = claimedItems.map(item => ({
      type: autoClaimed ? 'SaRu Workload Bonus (Auto EOD)' : 'SaRu Workload Bonus',
      amount: item.coins,
      reason: `${item.trackLabel}${currentBonus.isSundaySpecial ? ' [2x]' : ''} ${item.milestone}% Milestone (${dateStr})`,
      date: now
    }));

    const updatedUser = await User.findByIdAndUpdate(
      studentId,
      {
        $inc: { coins: totalAwarded },
        $push: { rewardHistory: { $each: historyEntries, $slice: -100 } }
      },
      { new: true }
    ).select('coins').lean();

    updatedCoins = Number(updatedUser?.coins ?? 0);
    invalidateUserCache(studentId);
    invalidateLeaderboardCache?.();
  }

  const refreshedBonus = await computeStudentWorkloadBonusStateForDate(studentId, dateStr, now);

  return {
    totalAwarded,
    claimedItems,
    coins: updatedCoins,
    bonus: refreshedBonus
  };
};

// Automatically credits unclaimed end-of-day earned workload bonuses for a given IST date
const autoClaimWorkloadBonusesForDate = async (dateStr, now = new Date()) => {
  const dayStart = new Date(`${dateStr}T00:00:00+05:30`);
  const dayEnd = getTodayBonusExpiryIST(dateStr);

  const studentIds = await Submission.distinct('studentId', {
    status: { $ne: 'resubmit' },
    createdAt: { $gte: dayStart, $lte: dayEnd }
  });

  if (studentIds.length === 0) {
    return { dateStr, scannedStudents: 0, studentsAwarded: 0, totalCoinsAwarded: 0 };
  }

  let studentsAwarded = 0;
  let totalCoinsAwarded = 0;

  for (const sid of studentIds) {
    try {
      const res = await claimStudentWorkloadBonusForDate({
        studentId: sid,
        dateStr,
        track: 'all',
        milestone: null,
        autoClaimed: true,
        allowPastDateAutoClaim: true,
        now
      });
      if (res.totalAwarded > 0) {
        studentsAwarded += 1;
        totalCoinsAwarded += res.totalAwarded;
      }
    } catch (err) {
      console.error(`[WorkloadBonusEOD] Failed for student ${sid} (${dateStr}):`, err.message);
    }
  }

  if (studentsAwarded > 0) {
    console.log(`[WorkloadBonusEOD] Auto-claimed +${totalCoinsAwarded} coins across ${studentsAwarded} student(s) for ${dateStr}.`);
  }

  return { dateStr, scannedStudents: studentIds.length, studentsAwarded, totalCoinsAwarded };
};

// @desc    Get today's SaRu Workload Bonus trackers (Daily Onsite & Daily WFH)
// @route   GET /api/tasks/workload-bonus/today
// @access  Private (Student)
const getTodayWorkloadBonus = async (req, res) => {
  try {
    const now = new Date();
    const todayStr = getISTDateStr(now);
    const yesterdayStr = getPreviousISTDateStr(todayStr);

    let autoClaimedYesterday = null;
    if (req.user?.role === 'student') {
      const yesterdayStart = new Date(`${yesterdayStr}T00:00:00+05:30`);
      const yesterdayEnd = getTodayBonusExpiryIST(yesterdayStr);
      const hadYesterdaySub = await Submission.exists({
        studentId: req.user._id,
        status: { $ne: 'resubmit' },
        createdAt: { $gte: yesterdayStart, $lte: yesterdayEnd }
      });
      if (hadYesterdaySub) {
        const yRes = await claimStudentWorkloadBonusForDate({
          studentId: req.user._id,
          dateStr: yesterdayStr,
          track: 'all',
          milestone: null,
          autoClaimed: true,
          allowPastDateAutoClaim: true,
          now
        });
        if (yRes.totalAwarded > 0) {
          autoClaimedYesterday = {
            dateStr: yesterdayStr,
            totalAwarded: yRes.totalAwarded,
            coins: yRes.coins
          };
        }
      }
    }

    const bonus = await computeStudentWorkloadBonusStateForDate(req.user._id, todayStr, now);
    res.json({
      success: true,
      bonus,
      ...(autoClaimedYesterday ? { autoClaimedYesterday } : {})
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Claim unlocked 25% / 50% / 75% / 100% today workload bonus coins (valid until 11:59 PM IST)
// @route   POST /api/tasks/workload-bonus/claim
// @access  Private (Student)
const claimWorkloadBonus = async (req, res) => {
  try {
    if (req.user?.role !== 'student') {
      return res.status(403).json({ message: 'Only student accounts can claim workload bonus coins.' });
    }

    const now = new Date();
    const todayStr = getISTDateStr(now);
    const requestedMilestone = req.body?.milestone !== undefined && req.body?.milestone !== null
      ? Number(req.body.milestone)
      : null;

    const result = await claimStudentWorkloadBonusForDate({
      studentId: req.user._id,
      dateStr: todayStr,
      track: req.body?.track || 'all',
      milestone: requestedMilestone,
      autoClaimed: false,
      allowPastDateAutoClaim: false,
      now
    });

    if (result.totalAwarded === 0) {
      return res.status(400).json({
        message: 'No unlocked bonus rewards available to claim yet.',
        bonus: result.bonus
      });
    }

    res.json({
      success: true,
      totalAwarded: result.totalAwarded,
      claimedItems: result.claimedItems,
      ...(result.coins !== null ? { coins: result.coins } : {}),
      bonus: result.bonus
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

module.exports = {
  createTask,
  getTasks,
  getTaskById,
  updateTask,
  cloneTask,
  deleteTask,
  bulkDeleteTasks,
  getBatchTrackerData,
  toggleTaskSubmission,
  parseGoogleSheet,
  parseCodingGoogleSheetEndpoint,
  bulkCreateTasks,
  getTaskSequenceInfo,
  getClusterBScheduledLoads,
  getTodayWorkloadBonus,
  claimWorkloadBonus,
  autoClaimWorkloadBonusesForDate
};
