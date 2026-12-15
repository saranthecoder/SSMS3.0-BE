const test = require('node:test');
const assert = require('node:assert/strict');
const { extractSheetMaxMarks, normalizeMockDrivePercentage, parseMockDriveRow, matchMockDriveRows } = require('./mockDriveParser');

test('extractSheetMaxMarks sums dynamic round max marks or explicit total column max marks', () => {
  assert.equal(
    extractSheetMaxMarks(['S.No.', 'Roll Number', 'Student Name', 'Aptitude (25)', 'MCQ (25)', 'Coding (50)', 'Total']),
    100
  );
  assert.equal(
    extractSheetMaxMarks(['Roll Number', 'Aptitude (20)', 'Total (150 Marks)']),
    150
  );
});

test('parseMockDriveRow extracts student identifiers, ignores serial/meta cols, and computes total/percentage', () => {
  const row = {
    'S. No.': 1,
    'Batch Name': 'Placement 3',
    'Semester': 6,
    'Year': 3,
    'Roll Number': '24HR1A0501',
    'Student Name': 'Alice',
    'Email': 'alice@example.com',
    'Phone': '9876543210',
    'Aptitude (25)': 20,
    'MCQ (25)': 18,
    'Coding (50)': 42,
    'Tech HR (25)': 22,
    'HR (25)': 23,
    'Percentage': '83.33%'
  };

  const parsed = parseMockDriveRow(row);
  assert.equal(parsed.rollNumber, '24HR1A0501');
  assert.equal(parsed.studentName, 'Alice');
  assert.equal(parsed.studentEmail, 'alice@example.com');
  assert.equal(parsed.aptitude, 20);
  assert.equal(parsed.mcq, 18);
  assert.equal(parsed.coding, 42);
  assert.equal(parsed.techHr, 22);
  assert.equal(parsed.hr, 23);
  assert.equal(parsed.totalMarks, 125);
  assert.equal(parsed.percentage, 83.33);
  assert.equal(parsed.grade, 'Pass');
  assert.equal(parsed.attended, true);
  assert.equal(parsed.roundScores.length, 5);
});

test('parseMockDriveRow supports arbitrary test headings, fraction cells (42/50), and absent markers', () => {
  const dynamicRow = {
    'Roll Number': '24HR1A0502',
    'Student Name': 'Bob',
    'Java OOP Test': '42/50',
    'SQL Query Lab (30)': 27,
    'System Design Viva': '18/20'
  };

  const parsed = parseMockDriveRow(dynamicRow);
  assert.equal(parsed.roundScores.length, 3);
  assert.equal(parsed.roundScores[0].name, 'Java OOP Test');
  assert.equal(parsed.roundScores[0].score, 42);
  assert.equal(parsed.roundScores[0].maxMarks, 50);
  assert.equal(parsed.totalMarks, 87);
  assert.equal(parsed.percentage, 87);
  assert.equal(parsed.attended, true);

  const absentRow = {
    'Roll Number': '24HR1A0503',
    'Student Name': 'Charlie',
    'Status': 'Absent'
  };
  const parsedAbsent = parseMockDriveRow(absentRow);
  assert.equal(parsedAbsent.attended, false);
  assert.equal(parsedAbsent.grade, 'Absent');
});

test('matchMockDriveRows matches by roll, email, name and returns detected dynamic roundHeaders', () => {
  const students = [
    { _id: '1', name: 'Alice', email: 'alice@college.edu', rollNumber: '24HR1A0501' },
    { _id: '2', name: 'Bob', email: 'bob@college.edu', rollNumber: '24HR1A0502' },
    { _id: '3', name: 'Charlie', email: 'charlie@college.edu', rollNumber: '24HR1A0503' }
  ];
  const rawData = [
    { 'Roll Number': '24HR-1A-0501', 'Student Name': 'Alice', 'Problem 1 (50)': 45, 'Problem 2 (50)': 40 },
    { 'Student Name': 'Bob', 'Email': 'BOB@college.edu', 'Problem 1 (50)': 30, 'Problem 2 (50)': 35 }
  ];

  const { parsedRows, unmatchedStudents, maxMarks, roundHeaders } = matchMockDriveRows(rawData, students);
  assert.equal(maxMarks, 100);
  assert.deepEqual(roundHeaders, [
    { name: 'Problem 1 (50)', maxMarks: 50 },
    { name: 'Problem 2 (50)', maxMarks: 50 }
  ]);
  assert.equal(parsedRows.length, 2);
  assert.equal(parsedRows[0].matchedStudent._id, '1');
  assert.equal(parsedRows[1].matchedStudent._id, '2');
  assert.equal(unmatchedStudents.length, 1);
  assert.equal(unmatchedStudents[0]._id, '3');
});

test('normalizeMockDrivePercentage converts Excel decimal fractions and falls back to totalMarks/maxMarks', () => {
  assert.equal(normalizeMockDrivePercentage({ rawPercentage: 0.9142, totalMarks: 365.67, maxMarks: 400 }), 91.42);
  assert.equal(normalizeMockDrivePercentage({ rawPercentage: 0.5125, totalMarks: 204.99, maxMarks: 400 }), 51.25);
  assert.equal(normalizeMockDrivePercentage({ rawPercentage: 0, totalMarks: 325.5, maxMarks: 600 }), 54.25);
  assert.equal(normalizeMockDrivePercentage({ rawPercentage: null, totalMarks: 28, maxMarks: 30 }), 93.33);
  assert.equal(normalizeMockDrivePercentage({ rawPercentage: 0.5, totalMarks: 2, maxMarks: 400 }), 0.5);

  const excelSheetRow = {
    'Roll Number': '24HR1A0528',
    'Student Name': 'Lohith',
    'Coding (400)': 365.67,
    'Percentage': 0.9142
  };
  const parsed = parseMockDriveRow(excelSheetRow);
  assert.equal(parsed.percentage, 91.42);
});
