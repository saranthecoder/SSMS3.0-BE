const mongoose = require('mongoose');
const Batch = require('../models/Batch');
const Enrollment = require('../models/Enrollment');
const Task = require('../models/Task');
const Submission = require('../models/Submission');
const Grade = require('../models/Grade');
const Attendance = require('../models/Attendance');
const User = require('../models/User');
const { ensureBatchCommonGroup } = require('../utils/batchCommonGroup');
const { ensureSaruTestStudentForBatch } = require('../utils/saruTestStudent');
const { isBatchMentorOrAdmin } = require('../utils/clusterHelper');
const {
  processFocusModeViolation,
  buildBatchFocusMonitorRoster,
  hasActiveStudentCheckIn,
  resolveEffectiveFocusForStudent,
  refundStudentFocusPenaltiesForDate,
  FOCUS_EXIT_VIOLATION_TYPES
} = require('../utils/focusModeHelper');
const { getISTDateStr } = require('../utils/checkinEligibility');
const FocusModePenaltyLog = require('../models/FocusModePenaltyLog');
const socketHandlers = require('../sockets/socketHandlers');

// Auto-close expired batches by deadline
const autoCloseExpiredBatches = async () => {
  try {
    const now = new Date();
    await Batch.updateMany(
      {
        status: { $ne: 'Completed' },
        endDate: { $lte: now }
      },
      {
        $set: { status: 'Completed' }
      }
    );
  } catch (err) {
    console.error('Error auto-closing expired batches:', err.message);
  }
};

// @desc    Create a batch
// @route   POST /api/batches
// @access  Private/Admin
const createBatch = async (req, res) => {
  try {
    const { 
      batchName, panelName, panelSubheading, description, startDate, endDate, status, mentorId, 
      requiredPresentHours, maxValidHours, onsiteMinHours, onsiteMaxHours, wfhMinHours, wfhMaxHours,
      checkInTime, checkOutTime, autoCheckOutTime, autoCheckOutEnabled 
    } = req.body;

    const assignedMentorId = mentorId || (req.user && req.user.role === 'mentor' ? req.user._id : null);
    const effOnsiteMin = onsiteMinHours !== undefined ? Number(onsiteMinHours) : (requiredPresentHours !== undefined ? Number(requiredPresentHours) : 4);
    const effOnsiteMax = onsiteMaxHours !== undefined ? Number(onsiteMaxHours) : (maxValidHours !== undefined ? Number(maxValidHours) : 10);
    const effWfhMin = wfhMinHours !== undefined ? Number(wfhMinHours) : effOnsiteMin;
    const effWfhMax = wfhMaxHours !== undefined ? Number(wfhMaxHours) : effOnsiteMax;

    const batch = await Batch.create({
      batchName,
      panelName: panelName ? panelName.trim() : '',
      panelSubheading: panelSubheading ? panelSubheading.trim() : '',
      description,
      startDate: startDate || new Date(),
      endDate: endDate || new Date(Date.now() + 90 * 24 * 60 * 60 * 1000),
      status: status || 'Active',
      mentorId: assignedMentorId,
      requiredPresentHours: effOnsiteMin,
      maxValidHours: effOnsiteMax,
      onsiteMinHours: effOnsiteMin,
      onsiteMaxHours: effOnsiteMax,
      wfhMinHours: effWfhMin,
      wfhMaxHours: effWfhMax,
      checkInTime: checkInTime || '09:00',
      checkOutTime: checkOutTime || '23:59',
      autoCheckOutTime: autoCheckOutTime || '23:59',
      autoCheckOutEnabled: autoCheckOutEnabled !== undefined ? Boolean(autoCheckOutEnabled) : true
    });

    const populatedBatch = await Batch.findById(batch._id).populate('mentorId', 'name email phone profileImage equippedAvatar').lean();

    // Provision isolated "SaRu AI - student" test account and sync official batch classroom group
    try {
      await ensureSaruTestStudentForBatch(batch);
    } catch (testSeedErr) {
      console.warn('Auto SaRu AI test student batch seed warning:', testSeedErr.message);
    }
    ensureBatchCommonGroup(batch._id).catch(err => console.warn('Auto batch group create error:', err.message));

    res.status(201).json(populatedBatch);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    Get all batches
// @route   GET /api/batches
// @access  Private
const getBatches = async (req, res) => {
  try {
    let query = {};
    if (req.user && req.user.role === 'mentor') {
      const uId = req.user._id;
      const uIdStr = uId ? uId.toString() : '';
      const uObjId = mongoose.Types.ObjectId.isValid(uId) ? new mongoose.Types.ObjectId(uId) : null;
      
      const orConditions = [];
      if (uObjId) {
        orConditions.push({ mentorId: uObjId }, { mentors: uObjId });
      }
      if (uIdStr) {
        orConditions.push({ mentorId: uIdStr }, { mentors: uIdStr });
      }
      query.$or = orConditions.length > 0 ? orConditions : [{ mentorId: uId }];
    }

    const batches = await Batch.find(query).populate('mentorId', 'name email phone profileImage equippedAvatar').lean();
    res.json(batches);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get single batch
// @route   GET /api/batches/:id
// @access  Private
const getBatchById = async (req, res) => {
  try {
    await autoCloseExpiredBatches();

    const batch = await Batch.findById(req.params.id).populate('mentorId', 'name email phone profileImage equippedAvatar').lean();

    if (batch) {
      res.json(batch);
    } else {
      res.status(404).json({ message: 'Batch not found' });
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update a batch
// @route   PUT /api/batches/:id
// @access  Private/Admin
const updateBatch = async (req, res) => {
  try {
    const updateData = { ...req.body };
    
    // If updating endDate to the past, auto-mark completed; if explicitly active with future date, update
    if (updateData.endDate && new Date(updateData.endDate) <= new Date() && updateData.status !== 'Upcoming') {
      updateData.status = 'Completed';
    }

    // Sync attendance hour limits
    if (updateData.onsiteMinHours !== undefined) {
      updateData.requiredPresentHours = Number(updateData.onsiteMinHours);
    } else if (updateData.requiredPresentHours !== undefined) {
      updateData.onsiteMinHours = Number(updateData.requiredPresentHours);
    }
    if (updateData.onsiteMaxHours !== undefined) {
      updateData.maxValidHours = Number(updateData.onsiteMaxHours);
    } else if (updateData.maxValidHours !== undefined) {
      updateData.onsiteMaxHours = Number(updateData.maxValidHours);
    }

    const batch = await Batch.findByIdAndUpdate(req.params.id, updateData, {
      new: true,
      runValidators: true
    }).populate('mentorId', 'name email phone');

    if (batch) {
      res.json(batch);
    } else {
      res.status(404).json({ message: 'Batch not found' });
    }
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    Close a batch or update close batch date
// @route   PUT /api/batches/:id/close
// @access  Private/Admin
const closeBatch = async (req, res) => {
  try {
    const { closeDate, status = 'Completed' } = req.body;
    const updateData = { status };
    if (closeDate) {
      updateData.endDate = new Date(closeDate);
    } else if (status === 'Completed') {
      updateData.endDate = new Date();
    }

    const batch = await Batch.findByIdAndUpdate(
      req.params.id,
      { $set: updateData },
      { new: true, runValidators: true }
    ).populate('mentorId', 'name email phone profileImage equippedAvatar');

    if (!batch) {
      return res.status(404).json({ message: 'Batch not found' });
    }

    res.json(batch);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    Delete a batch
// @route   DELETE /api/batches/:id
// @access  Private/Admin
const deleteBatch = async (req, res) => {
  try {
    const batch = await Batch.findById(req.params.id);

    if (batch) {
      await batch.deleteOne();
      await Promise.all([
        Enrollment.deleteMany({ batchId: batch._id }),
        User.deleteMany({ isTestStudent: true, testBatchId: batch._id })
      ]).catch(err => console.warn('Cleanup deleted batch test student notice:', err.message));
      res.json({ message: 'Batch removed' });
    } else {
      res.status(404).json({ message: 'Batch not found' });
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get batch report data
// @route   GET /api/batches/:id/report
// @access  Private/Admin
const getBatchReport = async (req, res) => {
  try {
    const batchId = req.params.id;

    const roundToTwo = (val) => typeof val === 'number' ? Math.round((val + Number.EPSILON) * 100) / 100 : val;

    // 1. Get all students enrolled in this batch
    const enrollments = await Enrollment.find({ batchId, status: 'approved' })
      .populate('studentId', 'name email rollNumber')
      .lean();
    if (!enrollments.length) {
      return res.json([]);
    }

    const students = enrollments.map(e => e.studentId).filter(s => s !== null);
    const studentIds = students.map(s => s._id);

    // 2. Get all tasks for this batch
    const tasks = await Task.find({ batchId, status: { $ne: 'draft' } })
      .select('_id maxMarks category isOptional')
      .sort({ createdAt: 1 })
      .lean();
    const taskIds = tasks.map(t => t._id);

    // 4. Get all mock drives for this batch
    const MockDrive = require('../models/MockDrive');
    const mockDrives = await MockDrive.find({ batchId })
      .select('_id title maxMarks date')
      .sort({ date: 1 })
      .lean();
    const mockDriveIds = mockDrives.map(md => md._id);

    // 5. Get all submissions, mock drive scores and attendance records in parallel
    const MockDriveScore = require('../models/MockDriveScore');
    const batch = await Batch.findById(batchId).select('startDate').lean();

    const attQuery = { studentId: { $in: studentIds } };
    if (batch && batch.startDate) {
      const batchStartStr = new Date(batch.startDate).toISOString().split('T')[0];
      attQuery.dateStr = { $gte: batchStartStr };
    }

    const [submissions, mockDriveScores, attendanceRecords] = await Promise.all([
      Submission.find({ studentId: { $in: studentIds }, taskId: { $in: taskIds } })
        .select('_id studentId taskId status')
        .lean(),
      MockDriveScore.find({ studentId: { $in: studentIds }, mockDriveId: { $in: mockDriveIds } })
        .select('studentId mockDriveId totalMarksObtained isAbsent')
        .lean(),
      Attendance.find(attQuery)
        .select('studentId dateStr workHours sessionDurationSeconds onsiteDurationSeconds wfhDurationSeconds isLeave status')
        .sort({ dateStr: 1 })
        .lean()
    ]);

    const submissionIds = submissions.map(s => s._id);
    const grades = await Grade.find({ submissionId: { $in: submissionIds } })
      .select('submissionId marksObtained')
      .lean();

    // Optimize aggregation using Hash Maps for O(1) lookups
    const gradeMap = {};
    grades.forEach(g => {
      if (g.submissionId) {
        gradeMap[g.submissionId.toString()] = g.marksObtained || 0;
      }
    });

    const studentTaskScores = {};
    submissions.forEach(sub => {
      if (sub.studentId) {
        const sId = sub.studentId.toString();
        const marks = gradeMap[sub._id.toString()] || 0;
        studentTaskScores[sId] = (studentTaskScores[sId] || 0) + marks;
      }
    });

    const studentMockScoresMap = {};
    mockDriveScores.forEach(score => {
      if (score.studentId) {
        const sId = score.studentId.toString();
        studentMockScoresMap[sId] = (studentMockScoresMap[sId] || 0) + (score.totalMarks || 0);
      }
    });

    // 6. Calculate ranks
    const studentScores = students.map(student => {
      const sId = student._id.toString();
      const totalTaskScore = roundToTwo(studentTaskScores[sId] || 0);
      const totalMockDriveScore = roundToTwo(studentMockScoresMap[sId] || 0);
      const streakScore = (student.leetcodeStreak || 0) * 10;
      const overallScore = roundToTwo(totalTaskScore + totalMockDriveScore + streakScore);

      return {
        studentId: sId,
        totalTaskScore,
        totalMockDriveScore,
        overallScore
      };
    });

    studentScores.sort((a, b) => b.overallScore - a.overallScore);
    const studentRanks = {};
    studentScores.forEach((s, idx) => {
      studentRanks[s.studentId] = idx + 1;
    });

    // 7. Determine all unique attendance dateStr values for the batch
    const uniqueDates = Array.from(new Set(attendanceRecords.map(r => r.dateStr))).sort();
    const totalSessions = uniqueDates.length;

    // ─── Build O(1) Fast Lookup Maps to eliminate quadratic nested iterations ───
    const studentSubmissionsMap = new Map();
    const submissionByStudentTaskMap = new Map();
    for (let i = 0; i < submissions.length; i++) {
      const s = submissions[i];
      if (!s.studentId) continue;
      const sId = s.studentId.toString();
      let list = studentSubmissionsMap.get(sId);
      if (!list) {
        list = [];
        studentSubmissionsMap.set(sId, list);
      }
      list.push(s);
      if (s.taskId) {
        submissionByStudentTaskMap.set(`${sId}_${s.taskId.toString()}`, s);
      }
    }

    const attendanceByStudentDateMap = new Map();
    for (let i = 0; i < attendanceRecords.length; i++) {
      const r = attendanceRecords[i];
      if (!r.studentId || !r.dateStr) continue;
      attendanceByStudentDateMap.set(`${r.studentId.toString()}_${r.dateStr}`, r);
    }

    const studentMockScoresMapById = new Map();
    const mockScoreByStudentDriveMap = new Map();
    for (let i = 0; i < mockDriveScores.length; i++) {
      const mds = mockDriveScores[i];
      if (!mds.studentId) continue;
      const sId = mds.studentId.toString();
      let list = studentMockScoresMapById.get(sId);
      if (!list) {
        list = [];
        studentMockScoresMapById.set(sId, list);
      }
      list.push(mds);
      if (mds.mockDriveId) {
        mockScoreByStudentDriveMap.set(`${sId}_${mds.mockDriveId.toString()}`, mds);
      }
    }

    const reqHours = batch && batch.requiredPresentHours !== undefined ? batch.requiredPresentHours : 8;
    const maxHours = batch && batch.maxValidHours !== undefined ? batch.maxValidHours : 10;

    // 8. Aggregate data per student using O(1) lookups
    const reportData = students.map(student => {
      const sId = student._id.toString();
      const totalTaskScore = roundToTwo(studentTaskScores[sId] || 0);
      const totalMockDriveScore = roundToTwo(studentMockScoresMap[sId] || 0);
      const streakScore = (student.leetcodeStreak || 0) * 10;
      const overallScore = roundToTwo(totalTaskScore + totalMockDriveScore + streakScore);

      const studentSubmissions = studentSubmissionsMap.get(sId) || [];
      const studentMockScores = studentMockScoresMapById.get(sId) || [];

      // Calculate attendance statistics with O(1) Map lookups
      let presentCount = 0;
      let absentCount = 0;
      let leaveCount = 0;
      let invalidCount = 0;
      let inProgressCount = 0;

      for (let i = 0; i < uniqueDates.length; i++) {
        const date = uniqueDates[i];
        const record = attendanceByStudentDateMap.get(`${sId}_${date}`);
        if (record) {
          const hours = (record.sessionDurationSeconds || 0) / 3600;
          const minRequired = (record.isLeave && record.leaveHours > 0)
            ? Math.max(1, reqHours - record.leaveHours)
            : reqHours;
          if (record.status === 'Present' || (hours >= minRequired && hours <= maxHours)) {
            presentCount++;
          } else if (record.status === 'Invalid' || hours > maxHours) {
            invalidCount++;
          } else if (record.isActive) {
            inProgressCount++;
          } else if (record.isLeave || record.status === 'Leave') {
            leaveCount++;
          } else {
            absentCount++;
          }
        } else {
          absentCount++;
        }
      }

      const denominator = totalSessions - leaveCount;
      const attendancePercentage = denominator > 0 ? Math.round((presentCount / denominator) * 100) : (totalSessions > 0 ? Math.round((presentCount / totalSessions) * 100) : 0);

      // Build basic flat report row
      const row = {
        'Student Name': student.name,
        'Roll Number': student.rollNumber || 'N/A',
        'Email': student.email,
        'Phone': student.phone || 'N/A',
        'Leetcode URL': student.leetcodeUrl || 'N/A',
        'Hackerrank URL': student.hackerrankUrl || 'N/A',
        'Leetcode Streak (Days)': student.leetcodeStreak || 0,
        'Leetcode Score': streakScore,
        
        // Attendance
        'Total Sessions': totalSessions,
        'Present Count': presentCount,
        'Absent Count': absentCount,
        'Leave Count': leaveCount,
        'Invalid Count': invalidCount,
        'In Progress Count': inProgressCount,
        'Attendance %': attendancePercentage,

        // Academic Summary
        'Completed Tasks': `${studentSubmissions.length} / ${tasks.length}`,
        'Attended Mock Drives': `${studentMockScores.length} / ${mockDrives.length}`,
        'Total Task Score': totalTaskScore,
        'Total Mock Drive Score': totalMockDriveScore,
        'Overall Score': overallScore,
        'Batch Rank': studentRanks[student._id.toString()] || 'N/A'
      };

      // Add individual Task Scores with O(1) lookup
      tasks.forEach(t => {
        const sub = submissionByStudentTaskMap.get(`${sId}_${t._id.toString()}`);
        if (sub) {
          const marks = gradeMap[sub._id.toString()];
          row[`Task: ${t.title} (Score)`] = (marks !== undefined) ? roundToTwo(marks) : 'Submitted (Not Graded)';
        } else {
          row[`Task: ${t.title} (Score)`] = 'Not Submitted';
        }
      });

      // Add individual Mock Drive details with O(1) lookup
      mockDrives.forEach(md => {
        const score = mockScoreByStudentDriveMap.get(`${sId}_${md._id.toString()}`);
        if (score) {
          row[`Mock Drive: ${md.title} (MCQ)`] = roundToTwo(score.mcq || 0);
          row[`Mock Drive: ${md.title} (Coding)`] = roundToTwo(score.coding || 0);
          row[`Mock Drive: ${md.title} (Tech HR)`] = roundToTwo(score.techHr || 0);
          row[`Mock Drive: ${md.title} (HR)`] = roundToTwo(score.hr || 0);
          row[`Mock Drive: ${md.title} (Total)`] = roundToTwo(score.totalMarks || 0);
          row[`Mock Drive: ${md.title} (Grade)`] = score.grade || 'Fail';
          row[`Mock Drive: ${md.title} (Status)`] = score.attended ? 'Present' : 'Absent';
        } else {
          row[`Mock Drive: ${md.title} (Total)`] = 'Absent';
        }
      });

      // Add individual Attendance Sessions with O(1) lookup
      uniqueDates.forEach((dateStr, index) => {
        const record = attendanceByStudentDateMap.get(`${sId}_${dateStr}`);
        let status = 'Absent';
        if (record) {
          const hours = (record.sessionDurationSeconds || 0) / 3600;
          const minRequired = (record.isLeave && record.leaveHours > 0)
            ? Math.max(1, reqHours - record.leaveHours)
            : reqHours;
          if (record.status === 'Present' || (hours >= minRequired && hours <= maxHours)) {
            status = 'Present';
          } else if (record.status === 'Invalid' || hours > maxHours) {
            status = 'Invalid';
          } else if (record.isActive) {
            status = 'In Progress';
          } else if (record.isLeave || record.status === 'Leave') {
            status = 'Leave';
          } else {
            status = 'Absent';
          }
        }

        let formattedDate = dateStr;
        try {
          const parts = dateStr.split('-');
          if (parts.length === 3) {
            formattedDate = `${parts[2]}/${parts[1]}/${parts[0]}`;
          }
        } catch (e) {}

        row[`Attendance Session ${index + 1} (${formattedDate})`] = status;
      });

      return row;
    });

    res.json(reportData);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Download Excel template for student bulk import
// @route   GET /api/batches/template/excel
// @access  Private/Admin
const downloadStudentTemplate = async (req, res) => {
  try {
    const XLSX = require('xlsx');
    const sampleData = [
      { 'Name': 'ADHITHYA V', 'Register Number': '4MH23CB001', 'Password': 'Password@123' },
      { 'Name': 'AISHWARYA N K', 'Register Number': '4MH23CB002', 'Password': 'Password@124' },
      { 'Name': 'ANUSHA S K', 'Register Number': '4MH23CB003', 'Password': 'Password@125' }
    ];

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(sampleData);
    XLSX.utils.book_append_sheet(wb, ws, 'Student Template');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="students_import_template.xlsx"');
    res.send(buffer);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Fetch and parse data from a Google Sheet URL
// @route   POST /api/batches/fetch-google-sheet
// @access  Private/Admin
const fetchGoogleSheetData = async (req, res) => {
  try {
    const { url } = req.body;
    if (!url) {
      return res.status(400).json({ message: 'Google Sheet URL is required' });
    }

    let candidateUrls = [];
    
    // Always include the user-provided URL directly first
    candidateUrls.push(url.trim());

    let pubId = null;
    let stdId = null;

    const pubMatch = url.match(/\/spreadsheets\/d\/e\/([a-zA-Z0-9-_]+)/);
    if (pubMatch) {
      pubId = pubMatch[1];
    } else {
      const stdMatch = url.match(/\/spreadsheets\/d\/(?!e\/)([a-zA-Z0-9-_]+)/);
      if (stdMatch) {
        stdId = stdMatch[1];
      }
    }

    const gidMatch = url.match(/[?&]gid=([0-9]+)/) || url.match(/#gid=([0-9]+)/);
    const gid = gidMatch ? gidMatch[1] : '0';

    if (pubId) {
      candidateUrls.push(`https://docs.google.com/spreadsheets/d/e/${pubId}/pub?gid=${gid}&single=true&output=csv`);
    }
    if (stdId) {
      candidateUrls.push(`https://docs.google.com/spreadsheets/d/${stdId}/export?format=csv&gid=${gid}`);
      candidateUrls.push(`https://docs.google.com/spreadsheets/d/${stdId}/pub?output=csv&gid=${gid}`);
      candidateUrls.push(`https://docs.google.com/spreadsheets/d/${stdId}/gviz/tq?tqx=out:csv&gid=${gid}`);
    }

    const XLSX = require('xlsx');
    let csvBuffer = null;

    for (const targetUrl of candidateUrls) {
      try {
        const response = await fetch(targetUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': 'text/csv,text/plain,application/json,*/*'
          },
          redirect: 'follow'
        });

        if (response.ok) {
          const contentType = response.headers.get('content-type') || '';
          const buffer = Buffer.from(await response.arrayBuffer());
          const textPreview = buffer.toString('utf8', 0, 300).trim().toLowerCase();

          if (!textPreview.startsWith('<!doctype') && !textPreview.startsWith('<html') && !contentType.includes('text/html')) {
            csvBuffer = buffer;
            break;
          }
        }
      } catch (err) {
        // Continue checking candidate URLs
      }
    }

    if (!csvBuffer) {
      return res.status(400).json({
        message: 'Google Sheets requires this sheet to be published. In Google Sheets, click File -> Share -> Publish to web, choose CSV, click Publish, and paste that link here. Or click File -> Download -> Microsoft Excel (.xlsx) and upload the file.'
      });
    }

    const wb = XLSX.read(csvBuffer, { type: 'buffer' });
    const wsName = wb.SheetNames[0];
    const ws = wb.Sheets[wsName];
    const rawData = XLSX.utils.sheet_to_json(ws, { defval: '' });

    if (!Array.isArray(rawData) || rawData.length === 0) {
      return res.status(400).json({ message: 'No student records found in the Google Sheet' });
    }

    res.json({ success: true, count: rawData.length, data: rawData });
  } catch (error) {
    console.error('Google Sheet fetch error:', error.message);
    res.status(500).json({
      message: 'Failed to fetch Google Sheet. Please download as Excel (.xlsx) and use Choose Excel File.'
    });
  }
};

// @desc    Bulk upload students to batch
// @route   POST /api/batches/:id/bulk-upload-students
// @access  Private/Admin
const bulkUploadStudents = async (req, res) => {
  try {
    const batchId = req.params.id;
    const { students } = req.body;

    if (!Array.isArray(students) || students.length === 0) {
      return res.status(400).json({ message: 'No student data provided' });
    }

    const batch = await Batch.findById(batchId);
    if (!batch) {
      return res.status(404).json({ message: 'Batch not found' });
    }

    let createdCount = 0;
    let enrolledCount = 0;
    const errors = [];

    // Pre-validate and gather search keys for batch querying
    const parsedRows = [];
    const rollNumbers = [];
    const emails = [];

    for (let i = 0; i < students.length; i++) {
      const s = students[i];
      const name = (s.name || s.Name || '').trim();
      const rollNumber = (s.rollNumber || s.registerNumber || s['Register Number'] || s['Roll Number'] || '').toString().trim();
      let email = (s.email || s.Email || '').toString().trim().toLowerCase();
      let password = (s.password || s.Password || '').toString().trim();

      if (!name || !rollNumber) {
        errors.push(`Row ${i + 1}: Missing Name or Register Number`);
        continue;
      }

      if (!password) {
        password = `${rollNumber}@123`;
      }

      if (!email) {
        email = `${rollNumber.toLowerCase().replace(/[^a-z0-9]/g, '')}@student.ssms.edu`;
      }

      parsedRows.push({ rowIndex: i + 1, name, rollNumber, email, password });
      rollNumbers.push(rollNumber);
      emails.push(email);
    }

    // 1 single batch query to find all matching users across rollNumbers and emails
    const existingUsers = await User.find({
      $or: [
        { rollNumber: { $in: rollNumbers } },
        { email: { $in: emails } }
      ]
    });

    const userByRoll = new Map();
    const userByEmail = new Map();
    existingUsers.forEach(u => {
      if (u.rollNumber) userByRoll.set(u.rollNumber.trim().toLowerCase(), u);
      if (u.email) userByEmail.set(u.email.trim().toLowerCase(), u);
    });

    // 1 single batch query to find all existing enrollments in this batch for the existing users
    const existingUserIds = existingUsers.map(u => u._id);
    const existingEnrollments = await Enrollment.find({
      batchId,
      studentId: { $in: existingUserIds }
    }).select('studentId').lean();
    const enrolledUserIds = new Set(existingEnrollments.map(e => e.studentId.toString()));

    // Process each student record
    for (const row of parsedRows) {
      try {
        let user = userByRoll.get(row.rollNumber.toLowerCase()) || userByEmail.get(row.email.toLowerCase());

        if (!user) {
          user = await User.create({
            name: row.name,
            rollNumber: row.rollNumber,
            email: row.email,
            password: row.password,
            role: 'student',
            isProfileComplete: false
          });
          userByRoll.set(row.rollNumber.toLowerCase(), user);
          userByEmail.set(row.email.toLowerCase(), user);
          createdCount++;
        } else {
          let updated = false;
          if (user.role !== 'student') {
            user.role = 'student';
            updated = true;
          }
          if (row.name && user.name !== row.name) {
            user.name = row.name;
            updated = true;
          }
          if (row.rollNumber && user.rollNumber !== row.rollNumber) {
            user.rollNumber = row.rollNumber;
            updated = true;
          }
          if (updated) {
            await user.save();
          }
        }

        // Enroll student if not already enrolled
        const sIdStr = user._id.toString();
        if (!enrolledUserIds.has(sIdStr)) {
          await Enrollment.create({
            studentId: user._id,
            batchId,
            status: 'approved'
          });
          enrolledUserIds.add(sIdStr);
          enrolledCount++;
        }
      } catch (err) {
        errors.push(`Row ${row.rowIndex} (${row.rollNumber}): ${err.message}`);
      }
    }

    // Sync batch common group with newly enrolled students
    ensureBatchCommonGroup(batchId).catch(err => console.warn('Auto batch group sync error:', err.message));

    res.json({
      message: 'Bulk student upload completed successfully',
      total: students.length,
      createdCount,
      enrolledCount,
      errors
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Enable or disable Focus Mode for all students in a batch
// @route   PUT /api/batches/:id/focus-mode
// @access  Private (Mentor / Admin)
const toggleBatchFocusMode = async (req, res) => {
  try {
    const batch = await Batch.findById(req.params.id);
    if (!batch) {
      return res.status(404).json({ message: 'Batch not found' });
    }
    if (req.user?.role !== 'admin' && !isBatchMentorOrAdmin(req.user, batch)) {
      return res.status(403).json({ message: 'Not authorized to manage Focus Mode for this batch' });
    }

    const enabled = req.body?.enabled !== undefined ? Boolean(req.body.enabled) : !Boolean(batch.focusModeEnabled);
    batch.focusModeEnabled = enabled;
    batch.focusModeStartedAt = enabled ? new Date() : null;
    batch.focusModeUpdatedBy = req.user?._id || null;
    await batch.save();

    // Reset per-student Focus Mode overrides when toggling batch-wide Focus Mode
    await Enrollment.updateMany(
      { batchId: batch._id, status: 'approved' },
      {
        $set: {
          focusModeOverride: '',
          focusModeOverrideAt: new Date(),
          focusModeOverrideBy: req.user?._id || null
        }
      }
    );

    const eventPayload = {
      batchId: batch._id,
      batchName: batch.batchName,
      focusModeEnabled: batch.focusModeEnabled,
      focusModeStartedAt: batch.focusModeStartedAt,
      clearStudentOverrides: true,
      updatedByName: req.user?.name || 'Mentor',
      updatedByRole: req.user?.role || 'mentor'
    };

    try {
      const enrolledStudents = await Enrollment.find({ batchId: batch._id, status: 'approved' })
        .select('studentId')
        .lean();
      const studentObjectIds = enrolledStudents
        .map((e) => e.studentId)
        .filter(Boolean);

      if (studentObjectIds.length > 0) {
        if (enabled) {
          const todayStr = getISTDateStr();
          const activeAttendances = await Attendance.find({
            studentId: { $in: studentObjectIds },
            dateStr: todayStr,
            isActive: true
          })
            .select('studentId')
            .lean();
          const checkedInIdSet = new Set(activeAttendances.map((a) => String(a.studentId)));
          const checkedInIds = studentObjectIds.filter((id) => checkedInIdSet.has(String(id)));
          const notCheckedInIds = studentObjectIds.filter((id) => !checkedInIdSet.has(String(id)));

          if (checkedInIds.length > 0) {
            await User.updateMany(
              { _id: { $in: checkedInIds }, role: 'student' },
              {
                $set: {
                  focusState: 'awaiting_entry',
                  focusBatchId: batch._id,
                  focusStateUpdatedAt: new Date(),
                  focusLastViolationType: ''
                }
              }
            );
          }
          if (notCheckedInIds.length > 0) {
            await User.updateMany(
              { _id: { $in: notCheckedInIds }, role: 'student' },
              {
                $set: {
                  focusState: '',
                  focusBatchId: null,
                  focusStateUpdatedAt: null,
                  focusLastViolationType: ''
                }
              }
            );
          }
        } else {
          await User.updateMany(
            { _id: { $in: studentObjectIds }, role: 'student' },
            {
              $set: {
                focusState: '',
                focusBatchId: null,
                focusStateUpdatedAt: null,
                focusLastViolationType: ''
              }
            }
          );
        }
      }

      const targetUserIds = enrolledStudents
        .map((e) => e.studentId?.toString())
        .filter(Boolean);
      if (batch.mentorId) targetUserIds.push(batch.mentorId.toString());
      if (Array.isArray(batch.mentors)) {
        batch.mentors.forEach((m) => {
          if (m) targetUserIds.push(m.toString());
        });
      }
      if (req.user?._id) targetUserIds.push(req.user._id.toString());
      if (targetUserIds.length > 0) {
        socketHandlers.emitToUsers(targetUserIds, 'focus-mode-updated', eventPayload);
      }
      socketHandlers.emitToBatch(batch._id, 'focus-mode-updated', eventPayload);
    } catch {}

    res.json({
      success: true,
      focusModeEnabled: batch.focusModeEnabled,
      focusModeStartedAt: batch.focusModeStartedAt,
      batch
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Fetch Focus Mode status, live student roster & today's SaRu AI penalty logs for a batch
// @route   GET /api/batches/:id/focus-mode/logs
// @access  Private (Mentor / Admin)
const getBatchFocusModeLogs = async (req, res) => {
  try {
    const batch = await Batch.findById(req.params.id).select('_id batchName mentorId mentors focusModeEnabled focusModeStartedAt').lean();
    if (!batch) {
      return res.status(404).json({ message: 'Batch not found' });
    }
    if (req.user?.role !== 'admin' && !isBatchMentorOrAdmin(req.user, batch)) {
      return res.status(403).json({ message: 'Not authorized to view Focus Mode logs for this batch' });
    }

    const dateStr = String(req.query?.dateStr || getISTDateStr()).slice(0, 10);
    const [logs, enrollments] = await Promise.all([
      FocusModePenaltyLog.find({ batchId: batch._id, dateStr })
        .sort({ createdAt: -1 })
        .limit(400)
        .lean(),
      Enrollment.find({ batchId: batch._id, status: 'approved' })
        .select('studentId clusterNameSnapshot focusModeOverride')
        .populate('studentId', 'name rollNumber email role coins activeWarningCount isBlocked isTestStudent focusState focusBatchId focusStateUpdatedAt focusLastViolationType')
        .lean()
    ]);

    const enrolledStudentIds = enrollments
      .map((e) => e.studentId?._id || e.studentId)
      .filter(Boolean);
    const activeAttendances = enrolledStudentIds.length > 0
      ? await Attendance.find({
          studentId: { $in: enrolledStudentIds },
          dateStr,
          isActive: true
        })
          .select('studentId')
          .lean()
      : [];
    const activeCheckInStudentIds = new Set(activeAttendances.map((a) => String(a.studentId)));

    const logSummary = logs.reduce(
      (acc, row) => {
        const deducted = Math.max(0, Number(row.coinsDeducted) || 0);
        acc.totalPenalties += 1;
        if (FOCUS_EXIT_VIOLATION_TYPES.includes(row.violationType)) acc.totalExits += 1;
        acc.totalCoinsDeducted += deducted;
        if (row.refunded) {
          acc.totalRefundedCoins += deducted;
        } else {
          acc.totalUnrefundedCoins += deducted;
        }
        if (row.warningCardTriggered) acc.warningCardsTriggered += 1;
        return acc;
      },
      {
        totalPenalties: 0,
        totalExits: 0,
        totalCoinsDeducted: 0,
        totalRefundedCoins: 0,
        totalUnrefundedCoins: 0,
        warningCardsTriggered: 0
      }
    );

    const roster = buildBatchFocusMonitorRoster({
      batchId: batch._id,
      enrollments,
      logs,
      activeCheckInStudentIds,
      focusModeEnabled: Boolean(batch.focusModeEnabled)
    });

    res.json({
      batchId: batch._id,
      batchName: batch.batchName,
      focusModeEnabled: Boolean(batch.focusModeEnabled),
      focusModeStartedAt: batch.focusModeStartedAt || null,
      dateStr,
      summary: {
        ...logSummary,
        ...roster.counts
      },
      students: roster.students,
      logs: logs.slice(0, 150)
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Apply automatic SaRu AI Focus Mode full-screen/app-switch violation penalty for current student
// @route   POST /api/batches/:id/focus-mode/penalty
// @access  Private (Student)
const recordFocusModePenalty = async (req, res) => {
  try {
    if (req.user?.role !== 'student') {
      return res.status(403).json({ message: 'Focus Mode penalties apply to student sessions only.' });
    }
    const result = await processFocusModeViolation({
      studentId: req.user._id,
      batchId: req.params.id,
      violationType: req.body?.violationType || 'exit',
      evidence: req.body?.evidence || null
    });
    res.json(result);
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Update live student Focus Mode presence state (in_focus / awaiting_entry / violated)
// @route   POST /api/batches/:id/focus-mode/heartbeat
// @access  Private (Student)
const updateFocusModeHeartbeat = async (req, res) => {
  try {
    if (req.user?.role !== 'student') {
      return res.status(200).json({ ignored: true });
    }
    const [batch, enrollment] = await Promise.all([
      Batch.findById(req.params.id).select('_id mentorId focusModeEnabled').lean(),
      Enrollment.findOne({ batchId: req.params.id, studentId: req.user._id, status: 'approved' })
        .select('_id focusModeOverride')
        .lean()
    ]);
    if (!batch || !enrollment) {
      return res.status(200).json({ focusModeEnabled: false });
    }
    const checkedIn = await hasActiveStudentCheckIn({
      studentId: req.user._id,
      dateStr: getISTDateStr(),
      AttendanceModel: Attendance
    });
    const effective = resolveEffectiveFocusForStudent({
      batchFocusEnabled: Boolean(batch.focusModeEnabled),
      enrollmentFocusOverride: enrollment.focusModeOverride || '',
      isCheckedIn: checkedIn
    });
    if (!effective.active) {
      await User.updateOne(
        { _id: req.user._id },
        { $set: { focusState: '', focusBatchId: null, focusStateUpdatedAt: null, focusLastViolationType: '' } }
      );
      return res.status(200).json({
        focusModeEnabled: false,
        checkedIn,
        reason: effective.reason,
        ignored: true
      });
    }
    const safeState = ['awaiting_entry', 'in_focus', 'violated'].includes(req.body?.state)
      ? req.body.state
      : 'in_focus';
    const now = new Date();
    const updateDoc = {
      focusState: safeState,
      focusBatchId: batch._id,
      focusStateUpdatedAt: now,
      lastActive: now
    };
    if (req.body?.violationType) {
      updateDoc.focusLastViolationType = String(req.body.violationType).slice(0, 40);
    } else if (safeState === 'in_focus') {
      updateDoc.focusLastViolationType = '';
    }
    await User.updateOne({ _id: req.user._id }, { $set: updateDoc });

    if (req.body?.notifyStaff) {
      try {
        const staffRecipients = [batch.mentorId?.toString()].filter(Boolean);
        const presencePayload = {
          batchId: batch._id,
          studentId: req.user._id,
          liveStatus: safeState,
          timestamp: now
        };
        if (staffRecipients.length > 0) {
          socketHandlers.emitToUsers(staffRecipients, 'focus-mode-presence-updated', presencePayload);
        }
        socketHandlers.emitToBatch(batch._id, 'focus-mode-presence-updated', presencePayload);
      } catch {}
    }

    res.json({ success: true, focusState: safeState, focusModeEnabled: true });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Individually release students from Focus Mode OR selectively add specific students into Focus Mode
// @route   PUT /api/batches/:id/focus-mode/students
// @access  Private (Mentor / Admin)
const updateStudentFocusModeOverrides = async (req, res) => {
  try {
    const batch = await Batch.findById(req.params.id);
    if (!batch) {
      return res.status(404).json({ message: 'Batch not found' });
    }
    if (req.user?.role !== 'admin' && !isBatchMentorOrAdmin(req.user, batch)) {
      return res.status(403).json({ message: 'Not authorized to manage Focus Mode for this batch' });
    }

    const rawIds = Array.isArray(req.body?.studentIds) ? req.body.studentIds : [];
    const validIds = Array.from(
      new Set(rawIds.map((id) => String(id || '').trim()).filter((id) => mongoose.Types.ObjectId.isValid(id)))
    );
    if (validIds.length === 0) {
      return res.status(400).json({ message: 'Select at least one valid student.' });
    }

    const action = String(req.body?.action || '').trim().toLowerCase();
    if (!['release', 'include', 'default'].includes(action)) {
      return res.status(400).json({ message: 'Invalid Focus Mode action. Use release, include, or default.' });
    }

    const nextOverride = action === 'release' ? 'released' : action === 'include' ? 'included' : '';
    const now = new Date();

    const enrollments = await Enrollment.find({
      batchId: batch._id,
      studentId: { $in: validIds },
      status: 'approved'
    })
      .select('_id studentId')
      .lean();

    const targetIds = enrollments.map((e) => e.studentId);
    if (targetIds.length === 0) {
      return res.status(404).json({ message: 'No approved enrollments found for the selected student(s).' });
    }

    await Enrollment.updateMany(
      { _id: { $in: enrollments.map((e) => e._id) } },
      {
        $set: {
          focusModeOverride: nextOverride,
          focusModeOverrideAt: now,
          focusModeOverrideBy: req.user?._id || null
        }
      }
    );

    if (action === 'release' || (action === 'default' && !batch.focusModeEnabled)) {
      await User.updateMany(
        { _id: { $in: targetIds }, role: 'student' },
        {
          $set: {
            focusState: '',
            focusBatchId: null,
            focusStateUpdatedAt: null,
            focusLastViolationType: ''
          }
        }
      );
    } else if (action === 'include' || (action === 'default' && batch.focusModeEnabled)) {
      const todayStr = getISTDateStr(now);
      const activeAttendances = await Attendance.find({
        studentId: { $in: targetIds },
        dateStr: todayStr,
        isActive: true
      })
        .select('studentId')
        .lean();
      const checkedInIds = activeAttendances.map((a) => a.studentId);
      if (checkedInIds.length > 0) {
        await User.updateMany(
          { _id: { $in: checkedInIds }, role: 'student', focusState: { $ne: 'in_focus' } },
          {
            $set: {
              focusState: 'awaiting_entry',
              focusBatchId: batch._id,
              focusStateUpdatedAt: now,
              focusLastViolationType: ''
            }
          }
        );
      }
    }

    try {
      const targetUserIdStrs = targetIds.map((id) => String(id));
      socketHandlers.emitToUsers(targetUserIdStrs, 'focus-mode-updated', {
        batchId: batch._id,
        batchName: batch.batchName,
        focusModeEnabled: Boolean(batch.focusModeEnabled),
        focusModeStartedAt: batch.focusModeStartedAt || null,
        studentOverride: nextOverride,
        updatedByName: req.user?.name || 'Mentor',
        updatedByRole: req.user?.role || 'mentor'
      });
      socketHandlers.emitToBatch(batch._id, 'focus-mode-presence-updated', {
        batchId: batch._id,
        action,
        studentIds: targetUserIdStrs,
        timestamp: now
      });
    } catch {}

    res.json({
      success: true,
      batchId: batch._id,
      action,
      overrideValue: nextOverride,
      updatedCount: targetIds.length
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Resend/refund Focus Mode penalty coins taken from a specific student on a specific dateStr (IST)
// @route   POST /api/batches/:id/focus-mode/refund
// @access  Private (Mentor / Admin)
const refundStudentFocusModePenalty = async (req, res) => {
  try {
    const batch = await Batch.findById(req.params.id).select('_id batchName mentorId mentors').lean();
    if (!batch) {
      return res.status(404).json({ message: 'Batch not found' });
    }
    if (req.user?.role !== 'admin' && !isBatchMentorOrAdmin(req.user, batch)) {
      return res.status(403).json({ message: 'Not authorized to resend Focus Mode coins for this batch' });
    }

    const { studentId, dateStr } = req.body || {};
    if (!studentId || !mongoose.Types.ObjectId.isValid(studentId)) {
      return res.status(400).json({ message: 'Valid studentId is required.' });
    }

    const enrollment = await Enrollment.findOne({
      batchId: batch._id,
      studentId,
      status: 'approved'
    })
      .select('_id')
      .lean();
    if (!enrollment) {
      return res.status(404).json({ message: 'Student is not enrolled in this batch.' });
    }

    const targetDateStr = String(dateStr || getISTDateStr()).slice(0, 10);
    const result = await refundStudentFocusPenaltiesForDate({
      studentId,
      batchId: batch._id,
      dateStr: targetDateStr,
      refundedById: req.user?._id || null,
      refundedByName: req.user?.name || (req.user?.role === 'admin' ? 'Admin' : 'Mentor')
    });

    res.json(result);
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

module.exports = {
  createBatch,
  getBatches,
  getBatchById,
  updateBatch,
  closeBatch,
  autoCloseExpiredBatches,
  deleteBatch,
  getBatchReport,
  downloadStudentTemplate,
  fetchGoogleSheetData,
  bulkUploadStudents,
  toggleBatchFocusMode,
  getBatchFocusModeLogs,
  recordFocusModePenalty,
  updateFocusModeHeartbeat,
  updateStudentFocusModeOverrides,
  refundStudentFocusModePenalty
};
