const Task = require('../models/Task');
const User = require('../models/User');
const Submission = require('../models/Submission');
const Enrollment = require('../models/Enrollment');
const Cluster = require('../models/Cluster');
const ClusterMembership = require('../models/ClusterMembership');
const socketHandlers = require('../sockets/socketHandlers');
const { invalidateStudentAnalyticsCache } = require('./analyticsController');
const { filterTasksForStudentClusters, normalizeIdStr } = require('../utils/clusterHelper');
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

// @desc    Create a task
// @route   POST /api/tasks
// @access  Private/Admin
const createTask = async (req, res) => {
  try {
    const { title, description, dueDate, maxMarks, batchId, clusterId, taskType, fileUrl, linkUrl, category, scheduledAt, requiredLinks } = req.body;

    let resolvedClusterId = null;
    let clusterNameSnapshot = '';
    if (clusterId && !['all', 'batch', 'common'].includes(String(clusterId).toLowerCase())) {
      const cluster = await Cluster.findOne({ _id: clusterId, batchId, isDeleted: false }).select('name').lean();
      if (!cluster) {
        return res.status(400).json({ message: 'Selected cluster does not exist in this batch.' });
      }
      resolvedClusterId = cluster._id;
      clusterNameSnapshot = cluster.name;
    }

    const task = await Task.create({
      title,
      description,
      taskType: taskType || 'text',
      fileUrl,
      linkUrl,
      category: category || 'General',
      dueDate: parseToUTC(dueDate),
      maxMarks,
      batchId,
      clusterId: resolvedClusterId,
      clusterNameSnapshot,
      createdBy: req.user._id,
      scheduledAt: parseToUTC(scheduledAt),
      requiredLinks: requiredLinks || []
    });

    // Invalidate student analytics cache immediately
    invalidateStudentAnalyticsCache();

    // Instant real-time task assignment notification to matching enrolled students
    try {
      const taskPayload = {
        taskId: task._id,
        title: task.title,
        dueDate: task.dueDate,
        maxMarks: task.maxMarks,
        category: task.category,
        batchId: task.batchId,
        clusterId: resolvedClusterId,
        clusterName: clusterNameSnapshot,
        createdBy: req.user?.name || 'Administrator',
        createdAt: task.createdAt
      };

      const enrollQuery = { status: 'approved' };
      if (task.batchId) enrollQuery.batchId = task.batchId;
      if (resolvedClusterId) enrollQuery.clusterId = resolvedClusterId;

      if (!resolvedClusterId) {
        if (task.batchId) {
          socketHandlers.emitToBatch(task.batchId.toString(), 'new-task-assigned', taskPayload);
        } else {
          socketHandlers.emitToAll('new-task-assigned', taskPayload);
        }
      }

      const enrollments = await Enrollment.find(enrollQuery).select('studentId').lean();
      enrollments.forEach(e => {
        if (e.studentId) {
          socketHandlers.emitToUser(e.studentId.toString(), 'new-task-assigned', taskPayload);
        }
      });
    } catch (notifErr) {
      console.warn('Real-time task notification error:', notifErr.message);
    }

    const populatedTask = await Task.findById(task._id)
      .populate('batchId', 'batchName')
      .populate('clusterId', 'name color isDeleted')
      .lean();
    res.status(201).json(populatedTask || task);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    Get all tasks (optionally filter by batchId & clusterId)
// @route   GET /api/tasks
// @access  Private
const getTasks = async (req, res) => {
  try {
    const { batchId, clusterId } = req.query;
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
        .select('batchId clusterId clusterNameSnapshot clusterAssignedAt')
        .lean();
      const myBatchIds = studentEnrollments.map(e => e.batchId);
      query.batchId = { $in: myBatchIds };
    }

    if (req.user.role !== 'student' && clusterId && clusterId !== 'all') {
      if (clusterId === 'batch' || clusterId === 'unassigned') {
        query.clusterId = null;
      } else {
        query.clusterId = clusterId;
      }
    }

    let tasks = await Task.find(query)
      .populate('batchId', 'batchName')
      .populate('clusterId', 'name color isDeleted')
      .sort({ createdAt: -1 })
      .lean();

    if (req.user.role === 'student') {
      const [memberships, submissions] = await Promise.all([
        ClusterMembership.find({ studentId: req.user._id }).select('batchId clusterId joinedAt leftAt shiftReason').lean(),
        Submission.find({ studentId: req.user._id }).select('taskId').lean()
      ]);

      const submittedTaskIds = submissions.map(s => s.taskId);
      tasks = filterTasksForStudentClusters({
        tasks,
        enrollments: studentEnrollments,
        memberships,
        submittedTaskIds
      });

      const currentClusterMap = new Map();
      studentEnrollments.forEach(e => {
        if (e.batchId) currentClusterMap.set(normalizeIdStr(e.batchId), normalizeIdStr(e.clusterId));
      });

      const processedTasks = tasks.map(task => {
        const isLocked = task.scheduledAt && new Date(task.scheduledAt) > new Date();
        const taskClusterIdStr = normalizeIdStr(task.clusterId);
        const curClusterIdStr = currentClusterMap.get(normalizeIdStr(task.batchId)) || '';
        const savedFromPreviousCluster = Boolean(taskClusterIdStr && taskClusterIdStr !== curClusterIdStr);

        if (isLocked) {
          return {
            _id: task._id,
            title: task.title,
            dueDate: task.dueDate,
            maxMarks: task.maxMarks,
            batchId: task.batchId,
            clusterId: task.clusterId || null,
            clusterNameSnapshot: task.clusterNameSnapshot || '',
            savedFromPreviousCluster,
            taskType: task.taskType,
            scheduledAt: task.scheduledAt,
            isLocked: true,
            description: 'Locked until scheduled release',
            category: task.category,
            fileUrl: null,
            linkUrl: null,
            requiredLinks: []
          };
        }
        return { ...task, isLocked: false, savedFromPreviousCluster };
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
          isLocked: true,
          description: "Locked until scheduled release",
          category: task.category,
          fileUrl: null,
          linkUrl: null,
          requiredLinks: []
        });
      }
      res.json(task);
    } else {
      res.status(404).json({ message: 'Task not found' });
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update a task
// @route   PUT /api/tasks/:id
// @access  Private/Admin
const updateTask = async (req, res) => {
  try {
    const updateData = { ...req.body };
    if (typeof updateData.description === 'string') {
      const strippedDesc = updateData.description.replace(/<[^>]*>/g, '').trim().toLowerCase();
      if (strippedDesc === 'locked until scheduled release') {
        delete updateData.description;
      }
    }
    if (updateData.dueDate !== undefined) {
      updateData.dueDate = parseToUTC(updateData.dueDate);
    }
    if (updateData.scheduledAt !== undefined) {
      updateData.scheduledAt = parseToUTC(updateData.scheduledAt);
    }
    if (updateData.clusterId !== undefined) {
      if (!updateData.clusterId || updateData.clusterId === 'all' || updateData.clusterId === 'batch') {
        updateData.clusterId = null;
        updateData.clusterNameSnapshot = '';
      } else {
        const cl = await Cluster.findById(updateData.clusterId).select('name').lean();
        if (!cl) {
          return res.status(400).json({ message: 'Target cluster not found.' });
        }
        updateData.clusterNameSnapshot = cl.name;
      }
    }

    const task = await Task.findByIdAndUpdate(req.params.id, updateData, {
      new: true,
      runValidators: true
    });

    if (task) {
      invalidateStudentAnalyticsCache();
      res.json(task);
    } else {
      res.status(404).json({ message: 'Task not found' });
    }
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    Delete a task
// @route   DELETE /api/tasks/:id
// @access  Private/Admin
const deleteTask = async (req, res) => {
  try {
    const task = await Task.findById(req.params.id);

    if (task) {
      await task.deleteOne();
      invalidateStudentAnalyticsCache();
      res.json({ message: 'Task removed' });
    } else {
      res.status(404).json({ message: 'Task not found' });
    }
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

    let taskQuery = { batchId };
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
    if (req.user.role !== 'student' && clusterId && clusterId !== 'all' && clusterId !== 'batch') {
      enrollFilter.clusterId = clusterId === 'unassigned' ? null : clusterId;
    }

    const [enrollments, rawTasks, rawLeetcodeProblems, batchClusters] = await Promise.all([
      Enrollment.find(enrollFilter)
        .populate('studentId', 'name rollNumber email')
        .populate('clusterId', 'name color isDeleted')
        .select('studentId clusterId clusterNameSnapshot')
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
      const memberships = await ClusterMembership.find({ studentId: req.user._id, batchId }).lean();
      const mySubs = submissions.filter(s => s.studentId.toString() === req.user._id.toString()).map(s => s.taskId);
      const myLcSubs = leetcodeSubmissions.filter(s => s.studentId.toString() === req.user._id.toString()).map(s => s.problemId);
      tasks = filterTasksForStudentClusters({
        tasks,
        enrollments,
        memberships,
        submittedTaskIds: mySubs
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

// @desc    Bulk create and schedule multiple tasks for a batch
// @route   POST /api/tasks/bulk
// @access  Private (Mentor/Admin)
const bulkCreateTasks = async (req, res) => {
  try {
    const { batchId, clusterId: defaultClusterId, tasks: taskItems } = req.body;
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
    const batch = await Batch.findById(batchId).select('mentorId mentors batchName').lean();
    if (!batch) {
      return res.status(404).json({ message: 'Batch not found.' });
    }

    if (req.user.role === 'mentor') {
      const uid = req.user._id.toString();
      const isLead = batch.mentorId && batch.mentorId.toString() === uid;
      const isCo = Array.isArray(batch.mentors) && batch.mentors.some(m => m && m.toString() === uid);
      if (!isLead && !isCo) {
        return res.status(403).json({ message: 'Not authorized to allocate tasks to this batch.' });
      }
    }

    const validCategories = ['CW', 'HW', 'General', 'Project'];
    const validTypes = ['text', 'file', 'link'];

    const batchClusters = await Cluster.find({ batchId, isDeleted: false }).select('_id name').lean();
    const clusterById = new Map(batchClusters.map(c => [c._id.toString(), c]));
    const clusterByName = new Map(batchClusters.map(c => [c.name.trim().toLowerCase(), c]));

    const resolvedDefaultCluster = (defaultClusterId && defaultClusterId !== 'all' && defaultClusterId !== 'batch')
      ? clusterById.get(defaultClusterId.toString()) || null
      : null;

    const docs = [];
    const errors = [];

    taskItems.forEach((item, index) => {
      const title = (item.title || '').toString().trim().slice(0, 100);
      if (!title) {
        errors.push(`Row ${index + 1}: Title is required.`);
        return;
      }

      const parsedDue = parseToUTC(item.dueDate);
      if (!parsedDue || isNaN(parsedDue.getTime())) {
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
          rowCluster = null;
        } else {
          rowCluster = clusterById.get(item.clusterId.toString()) || rowCluster;
        }
      } else if (item.clusterName && String(item.clusterName).trim()) {
        const key = String(item.clusterName).trim().toLowerCase();
        if (key === 'all' || key === 'batch' || key === 'all clusters' || key === 'common') {
          rowCluster = null;
        } else {
          rowCluster = clusterByName.get(key) || rowCluster;
        }
      }

      docs.push({
        title,
        description: (item.description || '').toString().trim(),
        taskType: matchedType,
        category: matchedCat,
        fileUrl: item.fileUrl || '',
        linkUrl: item.linkUrl || '',
        dueDate: parsedDue,
        maxMarks: Number(item.maxMarks) > 0 ? Number(item.maxMarks) : 100,
        batchId,
        clusterId: rowCluster ? rowCluster._id : null,
        clusterNameSnapshot: rowCluster ? rowCluster.name : '',
        createdBy: req.user._id,
        scheduledAt: parsedSched,
        requiredLinks: reqLinks
      });
    });

    if (errors.length > 0 && docs.length === 0) {
      return res.status(400).json({ message: errors[0], errors });
    }

    const createdTasks = await Task.insertMany(docs);
    invalidateStudentAnalyticsCache();

    // Notify students immediately ONLY for tasks that are already unlocked (not future-scheduled), scoped per cluster
    const now = new Date();
    const immediateTasks = createdTasks.filter(t => !t.scheduledAt || new Date(t.scheduledAt) <= now);
    if (immediateTasks.length > 0) {
      try {
        const enrollments = await Enrollment.find({ batchId, status: 'approved' }).select('studentId clusterId').lean();
        const batchWide = immediateTasks.some(t => !t.clusterId);
        const targetClusterSet = new Set(immediateTasks.map(t => normalizeIdStr(t.clusterId)).filter(Boolean));
        const firstTask = immediateTasks[0];
        const taskPayload = {
          taskId: firstTask._id,
          title: immediateTasks.length > 1 ? `${immediateTasks.length} New Tasks Assigned` : firstTask.title,
          dueDate: firstTask.dueDate,
          maxMarks: firstTask.maxMarks,
          category: firstTask.category,
          batchId,
          clusterId: firstTask.clusterId || null,
          createdBy: req.user?.name || 'Mentor',
          createdAt: firstTask.createdAt
        };
        if (batchWide) {
          socketHandlers.emitToBatch(batchId.toString(), 'new-task-assigned', taskPayload);
        }
        enrollments.forEach(e => {
          if (!e.studentId) return;
          if (batchWide || targetClusterSet.has(normalizeIdStr(e.clusterId))) {
            socketHandlers.emitToUser(e.studentId.toString(), 'new-task-assigned', taskPayload);
          }
        });
      } catch (sockErr) {}
    }

    res.status(201).json({
      success: true,
      createdCount: createdTasks.length,
      skippedCount: errors.length,
      errors,
      tasks: createdTasks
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

module.exports = {
  createTask,
  getTasks,
  getTaskById,
  updateTask,
  deleteTask,
  getBatchTrackerData,
  toggleTaskSubmission,
  parseGoogleSheet,
  bulkCreateTasks,
  getTaskSequenceInfo
};
