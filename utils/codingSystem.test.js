const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseTestCaseString,
  parseCodingQuestionsFromRows
} = require('./codingSheetParser');
const {
  runAgainstTestCases,
  runTerminalCommand,
  sanitizeWorkspaceFiles
} = require('./codeExecutionService');
const { analyzeStudentCodeComplexity } = require('./saruCodeAnalyzer');
const {
  redactCodingTaskForStudent,
  computeCodingAutoGrade
} = require('./codingAutoGrade');

test('codingSheetParser parses Google Sheet coding rows, test cases, TC/SC, and optimal approach', () => {
  const { tasks } = parseCodingQuestionsFromRows([
    {
      Title: 'Two Sum',
      Description: 'Find two indices summing to target',
      Constraints: '2 <= n <= 10^5',
      Difficulty: 'Easy',
      Category: 'CW',
      MaxMarks: 20,
      Languages: 'python, cpp, java',
      ExpectedTimeComplexity: 'O(N)',
      ExpectedSpaceComplexity: 'O(N)',
      OptimalApproach: 'Use a single-pass HashMap storing value -> index.',
      SampleTestCases: '4\\n2 7 11 15\\n9 => 0 1',
      HiddenTestCases: '3\\n3 2 4\\n6 => 1 2 ;; 2\\n3 3\\n6 => 0 1'
    }
  ]);

  assert.equal(tasks.length, 1);
  const t = tasks[0];
  assert.equal(t.taskType, 'coding');
  assert.equal(t.maxMarks, 20);
  assert.deepEqual(t.codingSpec.allowedLanguages, ['python', 'cpp', 'java']);
  assert.equal(t.codingSpec.expectedTimeComplexity, 'O(N)');
  assert.equal(t.codingSpec.expectedSpaceComplexity, 'O(N)');
  assert.match(t.codingSpec.optimalApproach, /HashMap/);
  assert.equal(t.codingSpec.testCases.length, 3);
  assert.equal(t.codingSpec.testCases[0].isSample, true);
  assert.equal(t.codingSpec.testCases[0].input, '4\n2 7 11 15\n9');
  assert.equal(t.codingSpec.testCases[0].expectedOutput, '0 1');
  assert.equal(t.codingSpec.testCases[1].isSample, false);
  assert.equal(t.codingSpec.testCases[2].isSample, false);

  const jsonCases = parseTestCaseString('[{"input":"5","expectedOutput":"120","isSample":false}]');
  assert.equal(jsonCases.length, 1);
  assert.equal(jsonCases[0].isSample, false);
});

test('codeExecutionService runs Python stdlib & multi-file Node.js workspaces cleanly', async () => {
  const pyRes = await runAgainstTestCases({
    language: 'python',
    files: [
      {
        filename: 'main.py',
        content: 'import sys\nfrom collections import Counter\nnums = list(map(int, sys.stdin.read().split()))\nc = Counter(nums)\nprint(c.most_common(1)[0][0])\n'
      }
    ],
    testCases: [
      { input: '1 2 2 3', expectedOutput: '2', isSample: true },
      { input: '5 5 5', expectedOutput: '99', isSample: false }
    ]
  });
  assert.equal(pyRes.compiled, true);
  assert.equal(pyRes.passedCount, 1);
  assert.equal(pyRes.totalCount, 2);
  assert.equal(pyRes.results[0].passed, true);
  assert.equal(pyRes.results[1].passed, false);

  // Multi-file Node.js workspace import
  const jsRes = await runAgainstTestCases({
    language: 'javascript',
    entryFile: 'main.js',
    files: [
      { filename: 'helper.js', content: 'module.exports.double = (x) => x * 2;\n' },
      { filename: 'main.js', content: 'const fs = require("fs"); const { double } = require("./helper"); console.log(double(Number(fs.readFileSync(0,"utf8").trim())));\n' }
    ],
    testCases: [{ input: '21', expectedOutput: '42', isSample: true }]
  });
  assert.equal(jsRes.compiled, true);
  assert.equal(jsRes.passedCount, 1);
});

test('codeExecutionService compiles & executes C++17 STL (#include <bits/stdc++.h>) and Java cleanly', async () => {
  const cppRes = await runAgainstTestCases({
    language: 'cpp',
    files: [
      {
        filename: 'main.cpp',
        content: '#include <bits/stdc++.h>\nusing namespace std;\nint main(){ vector<int> v={3,1,2}; sort(v.begin(), v.end()); cout << v[0] << " " << v[2] << "\\n"; return 0; }\n'
      }
    ],
    testCases: [{ input: '', expectedOutput: '1 3', isSample: true }]
  });
  assert.equal(cppRes.compiled, true, cppRes.compileError);
  assert.equal(cppRes.passedCount, 1);

  const javaRes = await runAgainstTestCases({
    language: 'java',
    files: [
      {
        filename: 'Main.java',
        content: 'import java.util.*; public class Main { public static void main(String[] args) { Scanner sc = new Scanner(System.in); int a = sc.nextInt(), b = sc.nextInt(); System.out.println(a + b); } }\n'
      }
    ],
    testCases: [{ input: '14 28', expectedOutput: '42', isSample: true }]
  });
  assert.equal(javaRes.compiled, true, javaRes.compileError);
  assert.equal(javaRes.passedCount, 1);
});

test('codeExecutionService terminal enforces sandbox rules and blocks path traversal', async () => {
  assert.throws(() => sanitizeWorkspaceFiles([{ filename: '../evil.py', content: 'x=1' }]), /Invalid filename/);

  const lsRes = await runTerminalCommand({
    files: [{ filename: 'main.py', content: 'print("hello")' }],
    language: 'python',
    command: 'ls'
  });
  assert.equal(lsRes.exitCode, 0);
  assert.match(lsRes.stdout, /main\.py/);

  const blocked = await runTerminalCommand({
    files: [{ filename: 'main.py', content: 'print("hello")' }],
    language: 'python',
    command: 'curl https://example.com'
  });
  assert.equal(blocked.exitCode, 1);
  assert.match(blocked.stderr, /blocked by workspace sandbox/i);
});

test('saruCodeAnalyzer detects complexity accurately and recommends Mentor optimal approach', () => {
  const quadraticPy = `
def two_sum(arr, target):
    for i in range(len(arr)):
        for j in range(i + 1, len(arr)):
            if arr[i] + arr[j] == target:
                return [i, j]
`;
  const subOpt = analyzeStudentCodeComplexity({
    files: [{ filename: 'main.py', content: quadraticPy }],
    language: 'python',
    expectedTimeComplexity: 'O(N)',
    expectedSpaceComplexity: 'O(N)',
    optimalApproach: 'Store seen values in a dict to achieve single-pass O(N).'
  });
  assert.equal(subOpt.timeComplexity, 'O(N^2)');
  assert.equal(subOpt.meetsExpectedTC, false);
  assert.match(subOpt.recommendation, /dict/i);

  const optimalPy = `
def two_sum(arr, target):
    seen = {}
    for i, x in enumerate(arr):
        if target - x in seen:
            return [seen[target - x], i]
        seen[x] = i
`;
  const optRes = analyzeStudentCodeComplexity({
    files: [{ filename: 'main.py', content: optimalPy }],
    language: 'python',
    expectedTimeComplexity: 'O(N)',
    expectedSpaceComplexity: 'O(N)',
    optimalApproach: 'Use a HashMap.'
  });
  assert.equal(optRes.timeComplexity, 'O(N)');
  assert.equal(optRes.spaceComplexity, 'O(N)');
  assert.equal(optRes.meetsExpectedTC, true);
  assert.equal(optRes.meetsExpectedSC, true);
});

test('codingAutoGrade redacts hidden test cases for students and computes proportional auto-marks', () => {
  const task = {
    _id: 't1',
    taskType: 'coding',
    maxMarks: 20,
    codingSpec: {
      expectedTimeComplexity: 'O(N)',
      expectedSpaceComplexity: 'O(1)',
      optimalApproach: 'Secret hint',
      testCases: [
        { input: '1', expectedOutput: '1', isSample: true },
        { input: '999', expectedOutput: '999', isSample: false },
        { input: '1000', expectedOutput: '1000', isSample: false }
      ]
    }
  };

  const redacted = redactCodingTaskForStudent(task);
  assert.equal(redacted.codingSpec.testCases.length, 1);
  assert.equal(redacted.codingSpec.hiddenCount, 2);
  assert.equal(redacted.codingSpec.totalTestCases, 3);
  assert.equal(redacted.codingSpec.optimalApproach, undefined);

  const graded = computeCodingAutoGrade({
    passedCount: 2,
    totalCount: 3,
    maxMarks: 15,
    latePenalty: 1,
    language: 'cpp',
    saruComplexity: {
      timeComplexity: 'O(N)',
      spaceComplexity: 'O(1)',
      expectedTimeComplexity: 'O(N)',
      expectedSpaceComplexity: 'O(1)',
      recommendation: 'Optimal!'
    }
  });
  assert.equal(graded.rawMarks, 10);
  assert.equal(graded.finalMarks, 9);
  assert.match(graded.feedback, /SaRu AI Coding Auto-Grader/);
  assert.match(graded.feedback, /2\/3 Test Cases/);
});
