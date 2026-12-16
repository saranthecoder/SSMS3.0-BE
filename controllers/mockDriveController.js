const MockDrive = require('../models/MockDrive');
const MockDriveScore = require('../models/MockDriveScore');
const Enrollment = require('../models/Enrollment');
const User = require('../models/User');
const xlsx = require('xlsx');
const { matchMockDriveRows, parseMockDriveRow, normalizeMockDrivePercentage } = require('../utils/mockDriveParser');

const https = require('https');
const http = require('http');

// Helper to convert any Google Sheet link format into CSV export URL
const convertGoogleSheetUrlToCsvUrl = (inputUrl) => {
  if (!inputUrl) return '';
  let url = inputUrl.trim();

  if (url.includes('output=csv') || url.includes('format=csv')) {
    return url;
  }

  // Case 1: Published Google Sheet: https://docs.google.com/spreadsheets/d/e/2PACX-.../pubhtml
  if (url.includes('/spreadsheets/d/e/')) {
    const match = url.match(/\/spreadsheets\/d\/e\/([a-zA-Z0-9-_]+)/);
    if (match && match[1]) {
      const pubId = match[1];
      let csvUrl = `https://docs.google.com/spreadsheets/d/e/${pubId}/pub?output=csv`;
      const gidMatch = url.match(/[?&]gid=(\d+)/) || url.match(/#gid=(\d+)/);
      if (gidMatch && gidMatch[1]) {
        csvUrl += `&gid=${gidMatch[1]}`;
      }
      return csvUrl;
    }
  }

  // Case 2: Standard Google Sheet: https://docs.google.com/spreadsheets/d/SPREADSHEET_ID/...
  const match = url.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (match && match[1]) {
    const sheetId = match[1];
    let csvUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv`;
    const gidMatch = url.match(/[?&]gid=(\d+)/) || url.match(/#gid=(\d+)/);
    if (gidMatch && gidMatch[1]) {
      csvUrl += `&gid=${gidMatch[1]}`;
    }
    return csvUrl;
  }

  return url;
};

// Helper to fetch CSV data from a URL with redirect following
const fetchCsvFromUrl = (url, maxRedirects = 5) => {
  return new Promise((resolve, reject) => {
    if (maxRedirects <= 0) return reject(new Error('Too many redirects fetching Google Sheet'));

    const client = url.startsWith('https') ? https : http;
    client.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return resolve(fetchCsvFromUrl(res.headers.location, maxRedirects - 1));
      }

      if (res.statusCode !== 200) {
        return reject(new Error(`Failed to fetch Google Sheet (HTTP ${res.statusCode}). Please ensure the sheet sharing permission is set to "Anyone with the link can view".`));
      }

      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', (err) => reject(err));
    }).on('error', (err) => reject(err));
  });
};

// @desc    Parse uploaded Excel sheet and match students in the batch
// @route   POST /api/mock-drives/parse-excel
// @access  Private/Admin/Mentor
const parseMockDriveExcel = async (req, res) => {
  try {
    const { batchId } = req.body;
    if (!batchId) return res.status(400).json({ message: 'Batch ID is required' });
    if (!req.file) return res.status(400).json({ message: 'No file uploaded' });

    const enrollments = await Enrollment.find({ batchId, status: 'approved' }).populate('studentId', 'name email rollNumber').lean();
    const students = enrollments.map(e => e.studentId).filter(s => s !== null);

    const wb = xlsx.read(req.file.buffer, { type: 'buffer' });
    // Release uploaded file buffer promptly so GC can reclaim it while rows are processed
    req.file.buffer = null;
    let ws = null;
    let rawData = [];

    for (const sheetName of wb.SheetNames) {
      if (sheetName.toLowerCase().includes('guide')) continue;
      const tempWs = wb.Sheets[sheetName];
      const tempRawData = xlsx.utils.sheet_to_json(tempWs);
      if (tempRawData.length > 0) {
        const headers = Object.keys(tempRawData[0] || {}).map(h => h.toLowerCase().trim());
        const hasEmail = headers.some(h => h.includes('email'));
        const hasName = headers.some(h => h.includes('name'));
        const hasRoll = headers.some(h => h.includes('roll') || h.includes('usn') || h.includes('reg'));
        const sampleParsed = tempRawData.slice(0, 5).map(parseMockDriveRow);
        const hasScoreFields =
          headers.some(h => h.includes('apt') || h.includes('mcq') || h.includes('coding') || h.includes('total') || h.includes('round') || h.includes('mark') || h.includes('hr') || h.includes('score')) ||
          sampleParsed.some(p => (p.roundScores && p.roundScores.length > 0) || p.totalMarks > 0);

        if ((hasEmail || hasName || hasRoll) && hasScoreFields) {
          ws = tempWs;
          rawData = tempRawData;
          break;
        }
      }
    }

    if (!ws) {
      ws = wb.Sheets[wb.SheetNames[0]];
      rawData = xlsx.utils.sheet_to_json(ws);
    }

    if (rawData.length === 0) return res.status(400).json({ message: 'Excel file is empty' });

    const { parsedRows, unmatchedStudents, maxMarks, roundHeaders } = matchMockDriveRows(rawData, students);

    res.json({
      message: 'Excel parsed successfully',
      rows: parsedRows,
      unmatchedStudents,
      maxMarks,
      roundHeaders
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Parse Google Sheet link and match students in the batch
// @route   POST /api/mock-drives/parse-google-sheet
// @access  Private/Admin/Mentor
const parseMockDriveGoogleSheet = async (req, res) => {
  try {
    const { batchId, googleSheetUrl } = req.body;
    if (!batchId) return res.status(400).json({ message: 'Batch ID is required' });
    if (!googleSheetUrl) return res.status(400).json({ message: 'Google Sheet link is required' });

    const csvUrl = convertGoogleSheetUrlToCsvUrl(googleSheetUrl);
    if (!csvUrl) return res.status(400).json({ message: 'Invalid Google Sheet link' });

    const csvBuffer = await fetchCsvFromUrl(csvUrl);
    const wb = xlsx.read(csvBuffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rawData = xlsx.utils.sheet_to_json(ws);

    if (!rawData || rawData.length === 0) {
      return res.status(400).json({ message: 'Google Sheet appears to be empty or unreadable' });
    }

    const enrollments = await Enrollment.find({ batchId, status: 'approved' }).populate('studentId', 'name email rollNumber');
    const students = enrollments.map(e => e.studentId).filter(s => s !== null);

    const { parsedRows, unmatchedStudents, maxMarks, roundHeaders } = matchMockDriveRows(rawData, students);

    res.json({
      message: 'Google Sheet parsed successfully',
      rows: parsedRows,
      unmatchedStudents,
      maxMarks,
      roundHeaders
    });
  } catch (error) {
    console.error('Error parsing Google Sheet:', error);
    res.status(500).json({ message: error.message });
  }
};

const invalidateMockDriveCaches = (batchId = null, studentId = null) => {
  try {
    const { invalidateStudentAnalyticsCache, invalidateLeaderboardCache } = require('./analyticsController');
    const { invalidateMonitorCache } = require('./publicController');
    invalidateStudentAnalyticsCache(studentId || null);
    invalidateLeaderboardCache(batchId || null);
    if (typeof invalidateMonitorCache === 'function') invalidateMonitorCache();
  } catch {}
};

// @desc    Confirm and save mock drive scores (auto-grading unmatched students to 0)
// @route   POST /api/mock-drives
// @access  Private/Admin
const saveMockDrive = async (req, res) => {
  try {
    const { title, testType = 'Mock Drive', batchId, maxMarks = 749, roundHeaders = [], scores, hideFromLeaderboard = false } = req.body;
    if (!title) return res.status(400).json({ message: 'Title is required' });
    if (!batchId) return res.status(400).json({ message: 'Batch ID is required' });
    if (!scores || !Array.isArray(scores)) return res.status(400).json({ message: 'Scores list is required' });

    // 1. Create Mock Drive entry
    const mockDrive = await MockDrive.create({
      title,
      testType,
      batchId,
      maxMarks,
      roundHeaders: Array.isArray(roundHeaders) ? roundHeaders : [],
      hideFromLeaderboard: Boolean(hideFromLeaderboard),
      createdBy: req.user._id
    });

    // 2. Fetch all approved students in the batch
    const enrollments = await Enrollment.find({ batchId, status: 'approved' });
    const batchStudentIds = enrollments.map(e => e.studentId.toString());

    // 3. Map student scores
    const savedScores = [];
    const matchedStudentIds = new Set();

    // First, save students present in the uploaded sheet
    for (const item of scores) {
      if (item.studentId) {
        const studentIdStr = item.studentId.toString();
        matchedStudentIds.add(studentIdStr);

        const totalMarksNum = Number(item.rowData.totalMarks) || 0;
        const calcPct = normalizeMockDrivePercentage({
          rawPercentage: item.rowData.percentage,
          totalMarks: totalMarksNum,
          maxMarks
        });
        const isAttended = item.rowData.attended !== undefined ? Boolean(item.rowData.attended) : true;

        const scoreRecord = await MockDriveScore.create({
          mockDriveId: mockDrive._id,
          studentId: item.studentId,
          aptitude: item.rowData.aptitude,
          mcq: item.rowData.mcq,
          coding: item.rowData.coding || 0,
          techHr: item.rowData.techHr || 0,
          hr: item.rowData.hr || 0,
          roundScores: item.rowData.roundScores || [],
          totalMarks: totalMarksNum,
          percentage: calcPct,
          grade: item.rowData.grade || (isAttended ? (totalMarksNum > 0 ? 'Pass' : 'Fail') : 'Absent'),
          attended: isAttended
        });
        savedScores.push(scoreRecord);

        // Gamification rewards for attended test results (scaled by percentage so any maxMarks test scores fairly)
        if (isAttended) {
          try {
            const User = require('../models/User');
            const studentUser = await User.findById(item.studentId);
            if (studentUser) {
              let letterGrade = (item.rowData.grade || '').toString().trim().toUpperCase();
              const knownGrades = ['S+', 'S', 'A+', 'A', 'B', 'C', 'D'];

              if (!knownGrades.includes(letterGrade) && calcPct > 0) {
                if (calcPct >= 95) letterGrade = 'S+';
                else if (calcPct >= 90) letterGrade = 'S';
                else if (calcPct >= 85) letterGrade = 'A+';
                else if (calcPct >= 80) letterGrade = 'A';
                else if (calcPct >= 70) letterGrade = 'B';
                else if (calcPct >= 60) letterGrade = 'C';
                else if (calcPct >= 50) letterGrade = 'D';
                else letterGrade = 'PARTICIPATION';
              } else if (!letterGrade) {
                letterGrade = 'PARTICIPATION';
              }

            let coinsReward = 100;
            let pointsReward = 300;

            if (letterGrade === 'S+') {
              coinsReward = 1200;
              pointsReward = 2500;
            } else if (letterGrade === 'S') {
              coinsReward = 1000;
              pointsReward = 2200;
            } else if (letterGrade === 'A+') {
              coinsReward = 850;
              pointsReward = 1900;
            } else if (letterGrade === 'A') {
              coinsReward = 700;
              pointsReward = 1700;
            } else if (letterGrade === 'B') {
              coinsReward = 500;
              pointsReward = 1300;
            } else if (letterGrade === 'C') {
              coinsReward = 350;
              pointsReward = 900;
            } else if (letterGrade === 'D') {
              coinsReward = 200;
              pointsReward = 600;
            }
            
            const { awardCoinsWithCap, awardXPWithCap, checkAndAwardBadges } = require('../utils/gamification');
            const actualCoins = awardCoinsWithCap(studentUser, coinsReward, `Mock drive grade: ${letterGrade}`, true);
            const actualXP = awardXPWithCap(studentUser, pointsReward, `Mock drive grade: ${letterGrade}`, true);
            checkAndAwardBadges(studentUser);

            await studentUser.save();

            // Create GamificationEvent record for user reward history
            const GamificationEvent = require('../models/GamificationEvent');
            await GamificationEvent.create({
              userId: studentUser._id,
              eventType: 'coins_earned',
              coinsChange: actualCoins,
              xpChange: actualXP.actual || 0,
              reason: `Mock drive grade: ${letterGrade}`
            });
            }
          } catch (rewErr) {
            console.error('Error awarding mock drive coins:', rewErr);
          }
        }
      }
    }

    // Second, grade any absent students (not matched in the sheet) to 0 marks
    for (const studentId of batchStudentIds) {
      if (!matchedStudentIds.has(studentId)) {
        const scoreRecord = await MockDriveScore.create({
          mockDriveId: mockDrive._id,
          studentId: studentId,
          aptitude: null,
          mcq: null,
          coding: 0,
          techHr: 0,
          hr: 0,
          totalMarks: 0,
          percentage: 0,
          grade: 'Fail',
          attended: false // absent
        });
        savedScores.push(scoreRecord);
      }
    }

    try {
      const { invalidateStudentAnalyticsCache, invalidateLeaderboardCache } = require('./analyticsController');
      const { invalidateMonitorCache } = require('./publicController');
      invalidateStudentAnalyticsCache();
      invalidateLeaderboardCache(batchId);
      if (typeof invalidateMonitorCache === 'function') invalidateMonitorCache();
    } catch {}

    res.status(201).json({
      message: 'Mock drive and score reports saved successfully',
      mockDrive,
      totalStudentsGraded: savedScores.length
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get all mock drives for a batch (or all batches if batchId is 'all')
// @route   GET /api/mock-drives/batch/:batchId
// @access  Private
const getMockDrivesByBatch = async (req, res) => {
  try {
    const filter = req.params.batchId && req.params.batchId !== 'all' ? { batchId: req.params.batchId } : {};
    const mockDrives = await MockDrive.find(filter)
      .populate('createdBy', 'name')
      .sort('-date');
    res.json(mockDrives);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get student's mock drive scores
// @route   GET /api/mock-drives/student/:studentId
// @access  Private
const getStudentMockDriveScores = async (req, res) => {
  try {
    const studentId = req.params.studentId;
    if (req.user.role === 'student' && req.user._id.toString() !== studentId) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    const scores = await MockDriveScore.find({ studentId })
      .populate('mockDriveId', 'title maxMarks date')
      .sort('-createdAt');
      
    const formattedScores = scores.map(s => {
      const doc = s.toObject();
      const maxMarks = doc.mockDriveId?.maxMarks || 0;
      doc.percentage = normalizeMockDrivePercentage({
        rawPercentage: doc.percentage,
        totalMarks: doc.totalMarks,
        maxMarks
      });
      return doc;
    });

    res.json(formattedScores);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Delete mock drive and its score reports
// @route   DELETE /api/mock-drives/:id
// @access  Private/Admin
const deleteMockDrive = async (req, res) => {
  try {
    const mockDrive = await MockDrive.findById(req.params.id);
    if (!mockDrive) return res.status(404).json({ message: 'Mock drive not found' });

    // Remove score records
    await MockDriveScore.deleteMany({ mockDriveId: req.params.id });
    
    // Remove the mock drive itself
    await mockDrive.deleteOne();

    try {
      const { invalidateStudentAnalyticsCache, invalidateLeaderboardCache } = require('./analyticsController');
      const { invalidateMonitorCache } = require('./publicController');
      invalidateStudentAnalyticsCache();
      invalidateLeaderboardCache(mockDrive.batchId);
      if (typeof invalidateMonitorCache === 'function') invalidateMonitorCache();
    } catch {}

    res.json({ message: 'Mock drive and score reports deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Manually update score for a student
// @route   PUT /api/mock-drives/:id/score
// @access  Private/Admin
const updateStudentScoreManually = async (req, res) => {
  try {
    const { studentId, aptitude, mcq, coding, techHr, hr, roundScores, totalMarks, percentage, grade, attended } = req.body;
    const mockDriveId = req.params.id;

    let scoreRecord = await MockDriveScore.findOne({ mockDriveId, studentId });
    if (!scoreRecord) {
      scoreRecord = new MockDriveScore({ mockDriveId, studentId });
    }

    if (roundScores !== undefined && Array.isArray(roundScores)) {
      scoreRecord.roundScores = roundScores;
    }
    scoreRecord.aptitude = aptitude !== undefined ? aptitude : scoreRecord.aptitude;
    scoreRecord.mcq = mcq !== undefined ? mcq : scoreRecord.mcq;
    scoreRecord.coding = coding !== undefined ? coding : scoreRecord.coding;
    scoreRecord.techHr = techHr !== undefined ? techHr : scoreRecord.techHr;
    scoreRecord.hr = hr !== undefined ? hr : scoreRecord.hr;
    const mockDriveMeta = await MockDrive.findById(mockDriveId).select('maxMarks').lean();
    scoreRecord.totalMarks = totalMarks !== undefined ? totalMarks : scoreRecord.totalMarks;
    const rawPctInput = percentage !== undefined ? percentage : scoreRecord.percentage;
    scoreRecord.percentage = normalizeMockDrivePercentage({
      rawPercentage: rawPctInput,
      totalMarks: scoreRecord.totalMarks,
      maxMarks: mockDriveMeta?.maxMarks || 0
    });
    scoreRecord.grade = grade !== undefined ? grade : scoreRecord.grade;
    scoreRecord.attended = attended !== undefined ? attended : scoreRecord.attended;

    await scoreRecord.save();
    try {
      const { invalidateStudentAnalyticsCache, invalidateLeaderboardCache } = require('./analyticsController');
      const { invalidateMonitorCache } = require('./publicController');
      invalidateStudentAnalyticsCache(studentId);
      invalidateLeaderboardCache();
      if (typeof invalidateMonitorCache === 'function') invalidateMonitorCache();
    } catch {}
    res.json({ message: 'Score record updated successfully', scoreRecord });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get all scores for a mock drive (admin details)
// @route   GET /api/mock-drives/:id/scores
// @access  Private/Admin
const getMockDriveScores = async (req, res) => {
  try {
    const scores = await MockDriveScore.find({ mockDriveId: req.params.id })
      .populate('studentId', 'name email rollNumber')
      .sort('studentId');
    res.json(scores);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update mock drive metadata (title, testType, maxMarks, date, hideFromLeaderboard)
// @route   PUT /api/mock-drives/:id
// @access  Private/Admin
const updateMockDrive = async (req, res) => {
  try {
    const { title, testType, maxMarks, date, hideFromLeaderboard } = req.body;
    const mockDrive = await MockDrive.findById(req.params.id);
    if (!mockDrive) return res.status(404).json({ message: 'Mock drive not found' });

    mockDrive.title = title !== undefined ? title : mockDrive.title;
    if (testType !== undefined) mockDrive.testType = testType;
    mockDrive.maxMarks = maxMarks !== undefined ? Number(maxMarks) : mockDrive.maxMarks;
    mockDrive.date = date !== undefined ? date : mockDrive.date;
    if (hideFromLeaderboard !== undefined) {
      mockDrive.hideFromLeaderboard = Boolean(hideFromLeaderboard === true || String(hideFromLeaderboard).toLowerCase() === 'true');
    }

    await mockDrive.save();
    invalidateMockDriveCaches(mockDrive.batchId);
    res.json({ message: 'Mock drive updated successfully', mockDrive });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

module.exports = {
  parseMockDriveExcel,
  parseMockDriveGoogleSheet,
  saveMockDrive,
  getMockDrivesByBatch,
  getStudentMockDriveScores,
  deleteMockDrive,
  updateStudentScoreManually,
  getMockDriveScores,
  updateMockDrive
};
