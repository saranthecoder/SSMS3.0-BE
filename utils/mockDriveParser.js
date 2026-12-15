/**
 * Shared spreadsheet row parser and student matcher for Mock Drive / Dynamic Test uploads (Excel / CSV / Google Sheets).
 */

const IGNORED_NUMERIC_COL_PATTERNS = [
  'sl', 's.no', 's. no', 'sno', 'serial', 'phone', 'mobile', 'contact',
  'year', 'semester', 'sem', 'age', 'batch', 'cluster', 'section', 'branch'
];

const isIgnoredNumericHeader = (lowerKey) => {
  if (lowerKey === 'id' || lowerKey.endsWith(' id') || lowerKey.endsWith('_id')) return true;
  return IGNORED_NUMERIC_COL_PATTERNS.some(pat => lowerKey === pat || lowerKey.includes(pat));
};

const isStudentNameHeader = (lowerKey) => {
  if (
    lowerKey === 'name' ||
    lowerKey.includes('student name') ||
    lowerKey.includes('candidate name') ||
    lowerKey.includes('full name')
  ) {
    return true;
  }
  return (
    lowerKey.includes('name') &&
    !lowerKey.includes('batch') &&
    !lowerKey.includes('college') &&
    !lowerKey.includes('drive') &&
    !lowerKey.includes('test')
  );
};

const parseHeaderMaxMarks = (header) => {
  const maxMatch = String(header || '').match(/\((\d+(?:\.\d+)?)\s*marks?\)/i) || String(header || '').match(/\((\d+(?:\.\d+)?)\)/);
  return maxMatch && maxMatch[1] ? Number(maxMatch[1]) : 0;
};

const parseScoreCell = (value) => {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;

  // Support "42/50" or "42 / 50"
  const fracMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
  if (fracMatch) {
    return { score: Number(fracMatch[1]), cellMaxMarks: Number(fracMatch[2]) };
  }

  const numVal = Number(trimmed);
  if (!isNaN(numVal)) {
    return { score: numVal, cellMaxMarks: 0 };
  }

  return null;
};

const extractSheetMaxMarks = (headers = []) => {
  let parsedMaxMarks = 749;
  let roundMaxMarksSum = 0;

  for (const header of headers) {
    const hLower = String(header || '').toLowerCase();
    if (hLower.includes('total') || hLower.includes('aggregate')) {
      const match =
        header.match(/for\s+(\d+(?:\.\d+)?)/i) ||
        header.match(/\((\d+(?:\.\d+)?)\s*marks?\)/i) ||
        header.match(/\((\d+(?:\.\d+)?)\)/);
      if (match && match[1]) {
        parsedMaxMarks = Number(match[1]);
        return parsedMaxMarks;
      }
    }
    const roundMax = parseHeaderMaxMarks(header);
    if (roundMax > 0) {
      roundMaxMarksSum += roundMax;
    }
  }

  if (roundMaxMarksSum > 0) {
    parsedMaxMarks = roundMaxMarksSum;
  }

  return parsedMaxMarks;
};

/**
 * Normalizes a Mock Drive percentage to a 0-100 scale, converting Excel/Sheets
 * decimal fractions (e.g. 0.9142 -> 91.42) and falling back to totalMarks/maxMarks.
 */
const normalizeMockDrivePercentage = ({ rawPercentage, totalMarks = 0, maxMarks = 0 } = {}) => {
  const tot = Number(totalMarks) || 0;
  const maxM = Number(maxMarks) || 0;
  const computedPct = maxM > 0 ? Math.round(((tot / maxM) * 100) * 100) / 100 : null;

  if (rawPercentage === undefined || rawPercentage === null || rawPercentage === '') {
    return computedPct !== null ? computedPct : 0;
  }

  const rawNum = Number(String(rawPercentage).replace('%', '').trim());
  if (isNaN(rawNum) || rawNum <= 0) {
    return computedPct !== null ? computedPct : 0;
  }

  if (rawNum <= 1) {
    if (computedPct !== null && computedPct > 2) {
      const scaled = Math.round((rawNum * 100) * 100) / 100;
      return Math.abs(scaled - computedPct) <= Math.abs(rawNum - computedPct) ? scaled : computedPct;
    }
    if (maxM === 0 && tot > 1) {
      return Math.round((rawNum * 100) * 100) / 100;
    }
  }

  return Math.round(rawNum * 100) / 100;
};

const parseMockDriveRow = (row) => {
  let studentName = '';
  let studentEmail = '';
  let rollNumber = '';
  let mcq = null;
  let aptitude = null;
  let coding = 0;
  let techHr = 0;
  let hr = 0;
  let totalMarks = null;
  let percentage = null;
  let grade = '';
  let explicitAttended = null;
  const roundScores = [];

  Object.keys(row || {}).forEach(key => {
    const k = key.toLowerCase().trim();
    const value = row[key];
    if (value === undefined || value === null || String(value).trim() === '') return;

    if (k.includes('roll') || k.includes('usn') || k.includes('reg') || k.includes('student id')) {
      rollNumber = String(value).trim();
    } else if (k.includes('email')) {
      studentEmail = String(value).trim();
    } else if (isStudentNameHeader(k)) {
      if (!studentName) studentName = String(value).trim();
    } else if (k.includes('attended') || k === 'attendance') {
      const vLower = String(value).trim().toLowerCase();
      if (['absent', 'ab', 'no', 'false', '0'].includes(vLower)) explicitAttended = false;
      else if (['present', 'yes', 'true', '1', 'p'].includes(vLower)) explicitAttended = true;
    } else if (k.includes('total') || k.includes('aggregate')) {
      const parsedTotal = parseScoreCell(value);
      if (parsedTotal) totalMarks = parsedTotal.score;
    } else if (k.includes('percent') || k.includes('%')) {
      const hasPercentSign = String(value).includes('%');
      const cleanedPct = String(value).replace('%', '').trim();
      const numPct = Number(cleanedPct);
      if (!isNaN(numPct)) {
        // Store numeric percentage; post-row check converts raw <= 1 decimals using round maxMarks or controller maxMarks
        percentage = (!hasPercentSign && numPct > 0 && numPct <= 1) ? numPct : numPct;
      }
    } else if (k.includes('grade') || k.includes('status') || k.includes('result')) {
      const trimmedGrade = String(value).trim();
      grade = trimmedGrade;
      const gLower = trimmedGrade.toLowerCase();
      if (['absent', 'ab'].includes(gLower)) explicitAttended = false;
    } else if (!isIgnoredNumericHeader(k)) {
      const parsedCell = parseScoreCell(value);
      if (parsedCell) {
        const headerMax = parseHeaderMaxMarks(key);
        const roundMaxMarks = headerMax > 0 ? headerMax : parsedCell.cellMaxMarks;

        roundScores.push({
          name: key.trim(),
          score: parsedCell.score,
          maxMarks: roundMaxMarks
        });

        if (k.includes('apt')) aptitude = parsedCell.score;
        else if (k.includes('mcq')) mcq = parsedCell.score;
        else if (k.includes('coding') || k.includes('code')) coding = parsedCell.score;
        else if (k.includes('tech hr') || k.includes('techhr') || k.includes('technical')) techHr = parsedCell.score;
        else if (k.includes('hr') && !k.includes('tech')) hr = parsedCell.score;
      }
    }
  });

  if (totalMarks === null) {
    if (roundScores.length > 0) {
      totalMarks = roundScores.reduce((sum, r) => sum + (Number(r.score) || 0), 0);
    } else {
      totalMarks = (aptitude || 0) + (mcq || 0) + coding + techHr + hr;
    }
  }

  const maxFromRounds = roundScores.reduce((sum, r) => sum + (Number(r.maxMarks) || 0), 0);
  percentage = normalizeMockDrivePercentage({
    rawPercentage: percentage,
    totalMarks,
    maxMarks: maxFromRounds
  });

  const attended = explicitAttended !== null
    ? explicitAttended
    : (roundScores.length > 0 || (totalMarks !== null && totalMarks > 0));

  if (!grade) {
    if (!attended) {
      grade = 'Absent';
    } else {
      grade = totalMarks > 0 ? 'Pass' : 'Fail';
    }
  }

  return {
    studentName,
    studentEmail,
    rollNumber,
    mcq,
    aptitude,
    coding,
    techHr,
    hr,
    roundScores,
    totalMarks,
    percentage,
    grade,
    attended
  };
};

const matchMockDriveRows = (rawData = [], students = []) => {
  const headers = Object.keys(rawData[0] || {});
  let parsedMaxMarks = extractSheetMaxMarks(headers);

  // Collect ordered dynamic round headings across rows (including maxMarks inferred from cell values like "42/50")
  const roundHeaderMap = new Map();

  // Build O(1) lookup maps for fast batch student matching
  const byCleanRoll = new Map();
  const byEmail = new Map();
  const byNormName = new Map();
  const normalizeName = (val) => (val ? val.toLowerCase().replace(/\s+/g, ' ').trim() : '');

  for (const s of students) {
    if (s.rollNumber) {
      byCleanRoll.set(s.rollNumber.toLowerCase().replace(/[^a-z0-9]/g, ''), s);
    }
    if (s.email) {
      byEmail.set(s.email.toLowerCase().trim(), s);
    }
    if (s.name) {
      byNormName.set(normalizeName(s.name), s);
    }
  }

  const parsedRows = [];
  const matchedStudentIds = new Set();

  rawData.forEach((row, index) => {
    const parsedData = parseMockDriveRow(row);
    if (!parsedData.studentEmail && !parsedData.studentName && !parsedData.rollNumber) return;

    (parsedData.roundScores || []).forEach(r => {
      if (!roundHeaderMap.has(r.name)) {
        roundHeaderMap.set(r.name, r.maxMarks || 0);
      } else if ((r.maxMarks || 0) > roundHeaderMap.get(r.name)) {
        roundHeaderMap.set(r.name, r.maxMarks || 0);
      }
    });

    if (parsedMaxMarks > 0) {
      parsedData.percentage = normalizeMockDrivePercentage({
        rawPercentage: parsedData.percentage,
        totalMarks: parsedData.totalMarks,
        maxMarks: parsedMaxMarks
      });
    }

    let matchedStudent = null;
    const cleanRoll = (parsedData.rollNumber || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const normalizedEmail = (parsedData.studentEmail || '').toLowerCase().trim();
    const rollFromEmail = normalizedEmail.split('@')[0].replace(/[^a-z0-9]/g, '');

    if (cleanRoll) matchedStudent = byCleanRoll.get(cleanRoll) || null;
    if (!matchedStudent && rollFromEmail) matchedStudent = byCleanRoll.get(rollFromEmail) || null;
    if (!matchedStudent && normalizedEmail) matchedStudent = byEmail.get(normalizedEmail) || null;
    if (!matchedStudent && parsedData.studentName) {
      matchedStudent = byNormName.get(normalizeName(parsedData.studentName)) || null;
    }

    if (matchedStudent) {
      matchedStudentIds.add(matchedStudent._id.toString());
    }

    parsedRows.push({
      id: index,
      rowData: parsedData,
      matchedStudent: matchedStudent ? {
        _id: matchedStudent._id,
        name: matchedStudent.name,
        email: matchedStudent.email,
        rollNumber: matchedStudent.rollNumber
      } : null
    });
  });

  const roundHeaders = Array.from(roundHeaderMap.entries()).map(([name, maxMarks]) => ({ name, maxMarks }));
  if (parsedMaxMarks === 749 && roundHeaders.length > 0) {
    const summed = roundHeaders.reduce((acc, h) => acc + (Number(h.maxMarks) || 0), 0);
    if (summed > 0) parsedMaxMarks = summed;
  }

  const unmatchedStudents = students
    .filter(s => !matchedStudentIds.has(s._id.toString()))
    .map(s => ({
      _id: s._id,
      name: s.name,
      email: s.email,
      rollNumber: s.rollNumber
    }));

  return { parsedRows, unmatchedStudents, maxMarks: parsedMaxMarks, roundHeaders };
};

module.exports = {
  extractSheetMaxMarks,
  normalizeMockDrivePercentage,
  parseMockDriveRow,
  matchMockDriveRows
};
