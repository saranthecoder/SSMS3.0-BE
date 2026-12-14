const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildGoogleSheetCsvUrls,
  resolveAnswerIndex,
  parseQuizQuestionsFromRows
} = require('./quizSheetParser');

test('buildGoogleSheetCsvUrls supports standard and published Google Sheet links with gid', () => {
  const stdUrls = buildGoogleSheetCsvUrls('https://docs.google.com/spreadsheets/d/1AbCdEfGhI/edit?gid=42#gid=42');
  assert.ok(stdUrls.some(u => u.includes('/spreadsheets/d/1AbCdEfGhI/export?format=csv&gid=42')));
  assert.ok(stdUrls.some(u => u.includes('/spreadsheets/d/1AbCdEfGhI/gviz/tq?tqx=out:csv&gid=42')));

  const pubUrls = buildGoogleSheetCsvUrls('https://docs.google.com/spreadsheets/d/e/2PACX-123/pubhtml?gid=9');
  assert.ok(pubUrls.some(u => u.includes('/spreadsheets/d/e/2PACX-123/pub?gid=9&single=true&output=csv')));
});

test('resolveAnswerIndex matches letters, option prefixes, numbers, and option text', () => {
  const opts = ['O(1)', 'O(log n)', 'O(n)', 'O(n^2)'];
  assert.equal(resolveAnswerIndex('B', opts), 1);
  assert.equal(resolveAnswerIndex('option c', opts), 2);
  assert.equal(resolveAnswerIndex('1', opts), 0);
  assert.equal(resolveAnswerIndex('O(n^2)', opts), 3);
  assert.equal(resolveAnswerIndex('invalid', opts), -1);
});

test('parseQuizQuestionsFromRows applies admin default mark (1) and flags invalid rows cleanly', () => {
  const rows = [
    {
      Question: 'Time complexity of binary search?',
      'Option A': 'O(1)',
      'Option B': 'O(log n)',
      'Option C': 'O(n)',
      'Option D': 'O(n log n)',
      Answer: 'B'
    },
    {
      Question: 'Custom marked question?',
      A: 'True',
      B: 'False',
      'Correct Answer': 'True',
      Marks: 2,
      Explanation: 'Explicit override'
    },
    {
      Question: 'Bad question missing answer',
      'Option A': 'Yes',
      'Option B': 'No',
      Answer: ''
    },
    {
      Question: '',
      'Option A': '',
      'Option B': '',
      Answer: ''
    }
  ];

  const result = parseQuizQuestionsFromRows(rows, 1);
  assert.equal(result.questions.length, 2);
  assert.equal(result.questions[0].marks, 1);
  assert.equal(result.questions[0].correctOptionIndex, 1);
  assert.equal(result.questions[1].marks, 2);
  assert.equal(result.questions[1].options.length, 2);
  assert.equal(result.skippedRows.length, 1);
  assert.equal(result.skippedRows[0].rowNumber, 4);
});
