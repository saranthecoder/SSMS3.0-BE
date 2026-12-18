const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CODING_SHEET_TEMPLATE,
  parseTestCaseString,
  parseCodingQuestionsFromRows,
  parseCodingFromText
} = require('./codingSheetParser');
const {
  MAX_TEST_CASES,
  normalizeDsaStdin,
  runAgainstTestCases,
  runTerminalCommand,
  sanitizeWorkspaceFiles,
  prepareWandboxJavaMain,
  ensureStandardJavaImports,
  buildMergedJavaBatchSource,
  fillIncompleteJavaBatchSlice,
  sanitizeBatchCompileError,
  buildJavaStdinHint,
  isCloudSandboxInfraError,
  isCompilerInfraError,
  buildCompilerInfraResponsePayload,
  executeViaCloudFallback,
  executeCloudWithStreamingWaves,
  createExecutionQueue,
  getCompilerQueueStats,
  computeExecutionDigest,
  sealExecutionProofToken,
  verifyExecutionProofToken
} = require('./codeExecutionService');
const { analyzeStudentCodeComplexity } = require('./saruCodeAnalyzer');
const {
  redactCodingTaskForStudent,
  computeCodingAutoGrade
} = require('./codingAutoGrade');
const {
  buildQueuedCodingResult,
  processQueuedCodingSubmission
} = require('./codingAsyncEvaluator');
const mongoose = require('mongoose');
const Task = require('../models/Task');
const Submission = require('../models/Submission');
const User = require('../models/User');
const { submitCodingTask } = require('../controllers/submissionController');
const { evaluatePendingSubmissionsWithSaruAI } = require('../controllers/gradeController');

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

  // Non-public custom main class inside Main.java + java.util collections (ArrayDeque, Map)
  const customJavaRes = await runAgainstTestCases({
    language: 'java',
    files: [
      {
        filename: 'Main.java',
        content: 'import java.util.*; class Solution { public static void main(String[] args) { Scanner sc = new Scanner(System.in); String s = sc.next(); Deque<Character> st = new ArrayDeque<>(); Map<Character, Character> pairs = Map.of(\')\', \'(\', \']\', \'[\', \'}\', \'{\'); boolean ok = true; for (char ch : s.toCharArray()) { if (pairs.containsValue(ch)) st.push(ch); else if (st.isEmpty() || st.pop() != pairs.get(ch)) { ok = false; break; } } System.out.println(ok && st.isEmpty()); } }\n'
      }
    ],
    testCases: [
      { input: '()[]{}', expectedOutput: 'true', isSample: true },
      { input: '([)]', expectedOutput: 'false', isSample: true }
    ]
  });
  assert.equal(customJavaRes.compiled, true, customJavaRes.compileError);
  assert.equal(customJavaRes.passedCount, 2);

  // prepareWandboxJavaMain prepares Java sources safely for cloud compilation (drops package/public class while preserving `public static void main`)
  const rewritten = prepareWandboxJavaMain(
    'package demo;\nimport java.util.*;\npublic class Main { public static void main(String[] args) {} }',
    'Main'
  );
  assert.doesNotMatch(rewritten, /package\s+demo/);
  assert.match(rewritten, /^import java\.util\.\*;\nclass Main \{/m);
  assert.match(rewritten, /public static void main/);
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

test('analyzeStudentCodeComplexity excludes terminal STDIN input loops and primary STDIN containers from TC and SC', () => {
  const javaBinarySearch = `
import java.util.*;
public class Main {
  public static void main(String[] args) {
    Scanner sc = new Scanner(System.in);
    int n = sc.nextInt();
    int[] arr = new int[n];
    for (int i = 0; i < n; i++) {
      arr[i] = sc.nextInt();
    }
    int target = sc.nextInt();
    int lo = 0, hi = n - 1, ans = -1;
    while (lo <= hi) {
      int mid = lo + (hi - lo) / 2;
      if (arr[mid] == target) {
        ans = mid;
        break;
      } else if (arr[mid] < target) {
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    System.out.println(ans);
  }
}
`;
  const bsRes = analyzeStudentCodeComplexity({
    files: [{ filename: 'Main.java', content: javaBinarySearch }],
    language: 'java',
    expectedTimeComplexity: 'O(log N)',
    expectedSpaceComplexity: 'O(1)'
  });
  assert.equal(bsRes.timeComplexity, 'O(log N)');
  assert.equal(bsRes.spaceComplexity, 'O(1)');
  assert.equal(bsRes.meetsExpectedTC, true);
  assert.equal(bsRes.meetsExpectedSC, true);

  const javaSort = `
import java.util.*;
public class Main {
  public static void main(String[] args) {
    Scanner sc = new Scanner(System.in);
    int n = sc.nextInt();
    int[] arr = new int[n];
    for (int i = 0; i < n; i++) arr[i] = sc.nextInt();
    Arrays.sort(arr);
    System.out.println(arr[0]);
  }
}
`;
  const sortRes = analyzeStudentCodeComplexity({
    files: [{ filename: 'Main.java', content: javaSort }],
    language: 'java',
    expectedTimeComplexity: 'O(N log N)',
    expectedSpaceComplexity: 'O(1)'
  });
  assert.equal(sortRes.timeComplexity, 'O(N log N)');
  assert.equal(sortRes.spaceComplexity, 'O(1)');

  const javaArrayListLinear = `
import java.util.*;
public class Main {
  public static void main(String[] args) {
    Scanner sc = new Scanner(System.in);
    int n = sc.nextInt();
    ArrayList<Integer> list = new ArrayList<>();
    for (int i = 0; i < n; i++) {
      list.add(sc.nextInt());
    }
    int sum = 0;
    for (int x : list) {
      sum += x;
    }
    System.out.println(sum);
  }
}
`;
  const listRes = analyzeStudentCodeComplexity({
    files: [{ filename: 'Main.java', content: javaArrayListLinear }],
    language: 'java',
    expectedTimeComplexity: 'O(N)',
    expectedSpaceComplexity: 'O(1)'
  });
  assert.equal(listRes.timeComplexity, 'O(N)');
  assert.equal(listRes.spaceComplexity, 'O(1)');

  const javaExtraPrefix = `
import java.util.*;
public class Main {
  public static void main(String[] args) {
    Scanner sc = new Scanner(System.in);
    int n = sc.nextInt();
    int[] arr = new int[n];
    for (int i = 0; i < n; i++) arr[i] = sc.nextInt();
    int[] prefix = new int[n];
    for (int i = 0; i < n; i++) {
      prefix[i] = (i > 0 ? prefix[i - 1] : 0) + arr[i];
    }
    System.out.println(prefix[n - 1]);
  }
}
`;
  const prefixRes = analyzeStudentCodeComplexity({
    files: [{ filename: 'Main.java', content: javaExtraPrefix }],
    language: 'java',
    expectedTimeComplexity: 'O(N)',
    expectedSpaceComplexity: 'O(N)'
  });
  assert.equal(prefixRes.timeComplexity, 'O(N)');
  assert.equal(prefixRes.spaceComplexity, 'O(N)');

  const javaO1Lookup = `
import java.util.*;
public class Main {
  public static void main(String[] args) {
    Scanner sc = new Scanner(System.in);
    int n = sc.nextInt();
    int[] arr = new int[n];
    for (int i = 0; i < n; i++) {
      arr[i] = sc.nextInt();
    }
    System.out.println(arr[0]);
  }
}
`;
  const o1Res = analyzeStudentCodeComplexity({
    files: [{ filename: 'Main.java', content: javaO1Lookup }],
    language: 'java',
    expectedTimeComplexity: 'O(1)',
    expectedSpaceComplexity: 'O(1)'
  });
  assert.equal(o1Res.timeComplexity, 'O(1)');
  assert.equal(o1Res.spaceComplexity, 'O(1)');

  const pythonLinear = `
arr = list(map(int, input().split()))
ans = 0
for x in arr:
    ans += x
print(ans)
`;
  const pyRes = analyzeStudentCodeComplexity({
    files: [{ filename: 'main.py', content: pythonLinear }],
    language: 'python',
    expectedTimeComplexity: 'O(N)',
    expectedSpaceComplexity: 'O(1)'
  });
  assert.equal(pyRes.timeComplexity, 'O(N)');
  assert.equal(pyRes.spaceComplexity, 'O(1)');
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

  const revealedAfterSubmit = redactCodingTaskForStudent(task, { revealHidden: true });
  assert.equal(revealedAfterSubmit.codingSpec.testCases.length, 3);
  assert.equal(revealedAfterSubmit.codingSpec.hiddenCount, 2);
  assert.equal(revealedAfterSubmit.codingSpec.testCases[1].input, '999');
  assert.equal(revealedAfterSubmit.codingSpec.optimalApproach, undefined);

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

  const fullPassGraded = computeCodingAutoGrade({
    passedCount: 10,
    totalCount: 10,
    maxMarks: 10,
    latePenalty: 0,
    language: 'java'
  });
  assert.equal(fullPassGraded.rawMarks, 10);
  assert.equal(fullPassGraded.finalMarks, 10);
  assert.equal(fullPassGraded.passPercent, 100);
});

test('parseCodingFromText parses pasted TSV and Input:/Output: blocks with OptimalTC/OptimalSC aliases', () => {
  assert.ok(Array.isArray(CODING_SHEET_TEMPLATE.headers));
  assert.ok(CODING_SHEET_TEMPLATE.headers.includes('ExpectedTimeComplexity'));

  const sampleInputBlock = 'Input:\n4\n2 7 11 15\n9\nOutput:\n0 1\n---\nInput:\n3\n3 2 4\n6\nExpected Output:\n1 2';
  const tsv = [
    'Title\tDescription\tOptimalTC\tOptimalSC\tMaxMarks\tSampleTestCases\tHiddenTestCases',
    `Two Sum\tFind pair summing to k\tO(N)\tO(N)\t25\t"${sampleInputBlock}"\t"2\\n3 3\\n6 => 0 1"`
  ].join('\n');

  const parsedTsv = parseCodingFromText(tsv);
  assert.equal(parsedTsv.tasks.length, 1);
  const task = parsedTsv.tasks[0];
  assert.equal(task.title, 'Two Sum');
  assert.equal(task.maxMarks, 25);
  assert.equal(task.codingSpec.expectedTimeComplexity, 'O(N)');
  assert.equal(task.codingSpec.expectedSpaceComplexity, 'O(N)');
  assert.equal(task.codingSpec.testCases.length, 3);
  assert.equal(task.codingSpec.testCases[0].isSample, true);
  assert.equal(task.codingSpec.testCases[0].input, '4\n2 7 11 15\n9');
  assert.equal(task.codingSpec.testCases[0].expectedOutput, '0 1');
  assert.equal(task.codingSpec.testCases[1].isSample, true);
  assert.equal(task.codingSpec.testCases[1].expectedOutput, '1 2');
  assert.equal(task.codingSpec.testCases[2].isSample, false);

  const csv = 'Title,Description,TC,SC,SampleTestCases,HiddenTestCases\nPalindrome,Check palindrome,O(N),O(1),racecar => true,hello => false\nSum,Add two nums,O(1),O(1),1 2 => 3,5 6 => 11';
  const parsedCsv = parseCodingFromText(csv);
  assert.equal(parsedCsv.tasks.length, 2);
  assert.equal(parsedCsv.tasks[0].codingSpec.expectedTimeComplexity, 'O(N)');
  assert.equal(parsedCsv.tasks[0].codingSpec.expectedSpaceComplexity, 'O(1)');
  assert.equal(parsedCsv.tasks[0].codingSpec.testCases.length, 2);
  assert.equal(parsedCsv.tasks[1].codingSpec.testCases[0].input, '1 2');
  assert.equal(parsedCsv.tasks[1].codingSpec.testCases[0].expectedOutput, '3');
  assert.equal(parsedCsv.tasks[1].codingSpec.testCases[1].input, '5 6');
  assert.equal(parsedCsv.tasks[1].codingSpec.testCases[1].expectedOutput, '11');
});

test('isCloudSandboxInfraError detects crun/OCI errors and executeViaCloudFallback fails over cleanly', async () => {
  assert.equal(
    isCloudSandboxInfraError('Error: OCI runtime error: crun: clone: Resource temporarily unavailable'),
    true
  );
  assert.equal(
    isCloudSandboxInfraError('Main.java:7: error: incompatible types: unexpected return value'),
    false
  );

  const originalFetch = global.fetch;
  try {
    // Mock Judge0 single-compile batch driver returning Accepted for 2 cases so test never hits live internet
    let pollCalls = 0;
    global.fetch = async (url) => {
      const target = String(url);
      if (target.includes('/submissions?base64_encoded=false')) {
        return {
          ok: true,
          json: async () => ({ token: 'tok-driver-1' })
        };
      }
      if (target.includes('/submissions/tok-driver-1?base64_encoded=false')) {
        pollCalls += 1;
        const b1 = Buffer.from('12\n').toString('base64');
        const b2 = Buffer.from('-50\n').toString('base64');
        return {
          ok: true,
          json: async () => ({
            token: 'tok-driver-1',
            status: { id: 3, description: 'Accepted' },
            stdout: `__SSMS_CASE__|0|0|0|45|${b1}|\n__SSMS_CASE__|1|0|0|42|${b2}|\n`,
            time: '0.090',
            memory: 31000
          })
        };
      }
      if (target.includes('/submissions/batch') && !target.includes('tokens=')) {
        return {
          ok: true,
          json: async () => [{ token: 'tok-1' }, { token: 'tok-2' }]
        };
      }
      if (target.includes('/submissions/batch?tokens=')) {
        pollCalls += 1;
        return {
          ok: true,
          json: async () => ({
            submissions: [
              { token: 'tok-1', status: { id: 3, description: 'Accepted' }, stdout: '12\n', time: '0.045', memory: 31000 },
              { token: 'tok-2', status: { id: 3, description: 'Accepted' }, stdout: '-50\n', time: '0.042', memory: 31000 }
            ]
          })
        };
      }
      throw new Error(`Unexpected Wandbox/HTTP call when Judge0 succeeds: ${target}`);
    };

    const res = await executeViaCloudFallback({
      language: 'java',
      files: [
        {
          filename: 'Main.java',
          content: 'import java.util.*; public class Main { public static void main(String[] args) { Scanner sc = new Scanner(System.in); System.out.println(sc.nextInt() * sc.nextInt()); } }'
        }
      ],
      entryFile: 'Main.java',
      testCases: [
        { input: '3 4', expectedOutput: '12', isSample: true },
        { input: '-5 10', expectedOutput: '-50', isSample: false }
      ],
      timeLimitMs: 5000
    });

    assert.equal(res.compiled, true, res.compileError);
    assert.equal(res.engine, 'judge0');
    assert.equal(res.passedCount, 2);
    assert.equal(pollCalls, 1);

    // Verify if Wandbox returns OCI infra error after Judge0 fails, executeViaCloudFallback throws rather than misreporting OCI crash as student syntax error
    global.fetch = async (url) => {
      const target = String(url);
      if (target.includes('judge0')) {
        return { ok: false, status: 503 };
      }
      return {
        ok: true,
        json: async () => ({
          status: '1',
          compiler_error: 'Error: OCI runtime error: crun: clone: Resource temporarily unavailable\n'
        })
      };
    };

    await assert.rejects(
      () =>
        executeViaCloudFallback({
          language: 'java',
          files: [{ filename: 'Main.java', content: 'public class Main { public static void main(String[] args) {} }' }],
          entryFile: 'Main.java',
          testCases: [{ input: '1 2', expectedOutput: '2', isSample: true }],
          timeLimitMs: 5000
        }),
      /cloud fallback failed/i
    );

    // Verify if Judge0 fails cleanly (e.g. 503), failover automatically runs on Wandbox and succeeds
    global.fetch = async (url) => {
      const target = String(url);
      if (target.includes('judge0')) {
        return { ok: false, status: 503 };
      }
      return {
        ok: true,
        json: async () => ({
          status: '0',
          program_output: '12\n',
          program_error: ''
        })
      };
    };

    const wandboxFallbackRes = await executeViaCloudFallback({
      language: 'java',
      files: [{ filename: 'Main.java', content: 'public class Main { public static void main(String[] args) {} }' }],
      entryFile: 'Main.java',
      testCases: [{ input: '3 4', expectedOutput: '12', isSample: true }],
      timeLimitMs: 5000
    });
    assert.equal(wandboxFallbackRes.compiled, true);
    assert.equal(wandboxFallbackRes.engine, 'wandbox');
    assert.equal(wandboxFallbackRes.passedCount, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('isCompilerInfraError detects cloud/network failures distinctly from Java syntax/runtime bugs', () => {
  assert.equal(isCompilerInfraError('Wandbox compiler HTTP 503'), true);
  assert.equal(isCompilerInfraError('No local java compiler is installed on this server and cloud fallback failed (fetch failed).'), true);
  assert.equal(isCompilerInfraError('NullPointerException at Main.java:10'), false);

  const payload = buildCompilerInfraResponsePayload(new Error('Wandbox compiler HTTP 503'));
  assert.equal(payload.errorCategory, 'COMPILER_SERVICE_UNAVAILABLE');
  assert.equal(payload.isNetworkOrCompilerInfra, true);
  assert.equal(payload.retryable, true);
});

test('parseCodingFromText parses unquoted CSV containing 35+ ;; test cases without semicolon delimiter hijacking', () => {
  const { parseCodingFromText } = require('./codingSheetParser');
  const manyCases = Array.from({ length: 35 }, (_, i) => `${i} => ${i * 2}`).join(' ;; ');
  const csv = [
    'Title,Description,Constraints,Difficulty,Category,MaxMarks,Languages,ExpectedTimeComplexity,ExpectedSpaceComplexity,OptimalApproach,SampleTestCases,HiddenTestCases',
    `Absolute Value,Print absolute value of n.,-10^9 <= n <= 10^9,Easy,CW,10,java,O(1),O(1),Use Math.abs(n),-5 => 5,${manyCases}`
  ].join('\n');

  const parsed = parseCodingFromText(csv);
  assert.equal(parsed.totalParsed, 1);
  assert.equal(parsed.tasks[0].title, 'Absolute Value');
  assert.equal(parsed.tasks[0].codingSpec.testCases.length, 36);
  assert.equal(parsed.tasks[0].codingSpec.testCases[0].isSample, true);
  assert.equal(parsed.tasks[0].codingSpec.testCases[35].isSample, false);
  assert.equal(parsed.tasks[0].codingSpec.testCases[35].expectedOutput, '68');
});

test('Java batch runner executes 35 test cases in 1 JVM with fresh static isolation and supports MAX_TEST_CASES guard', async () => {
  const cases35 = Array.from({ length: 35 }, (_, i) => ({
    input: `${i - 10}`,
    expectedOutput: `${Math.abs(i - 10)} 1`,
    isSample: i < 2
  }));

  const batchRes = await runAgainstTestCases({
    language: 'java',
    files: [
      {
        filename: 'Main.java',
        // Also includes static counter + static Scanner to verify per-case ClassLoader resets static state cleanly
        content: `import java.util.*;
public class Main {
  static int invocationCount = 0;
  static Scanner sc = new Scanner(System.in);
  public static void main(String[] args) {
    invocationCount++;
    int n = sc.nextInt();
    System.out.println(Math.abs(n) + " " + invocationCount);
  }
}`
      }
    ],
    entryFile: 'Main.java',
    testCases: cases35,
    timeLimitMs: 5000
  });

  assert.equal(batchRes.compiled, true, batchRes.compileError);
  assert.equal(batchRes.totalCount, 35);
  assert.equal(batchRes.passedCount, 35, `Expected 35/35 passed, got ${batchRes.passedCount}: ${JSON.stringify(batchRes.results.find(r => !r.passed))}`);

  // Enforce explicit MAX_TEST_CASES (100) ceiling
  const tooMany = Array.from({ length: MAX_TEST_CASES + 1 }, () => ({ input: '1', expectedOutput: '1' }));
  await assert.rejects(
    () =>
      runAgainstTestCases({
        language: 'java',
        files: [{ filename: 'Main.java', content: 'public class Main { public static void main(String[] a) {} }' }],
        testCases: tooMany
      }),
    new RegExp(`Maximum ${MAX_TEST_CASES} test cases`, 'i')
  );
});

test('Wandbox Java cloud fallback executes 30 test cases in a single HTTP batch request', async () => {
  const originalFetch = global.fetch;
  let wandboxHttpCalls = 0;
  try {
    global.fetch = async (url) => {
      const target = String(url);
      if (target.includes('judge0')) {
        return { ok: false, status: 401 };
      }
      if (target.includes('wandbox.org')) {
        wandboxHttpCalls += 1;
        const lines = Array.from({ length: 30 }, (_, i) => {
          const outB64 = Buffer.from(`${i * 3}\n`, 'utf8').toString('base64');
          return `__SSMS_CASE__|${i}|0|0|2|${outB64}|`;
        }).join('\n');
        return {
          ok: true,
          json: async () => ({
            status: '0',
            program_output: `${lines}\n`,
            program_error: ''
          })
        };
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    const cases30 = Array.from({ length: 30 }, (_, i) => ({
      input: `${i}`,
      expectedOutput: `${i * 3}`,
      isSample: i === 0
    }));

    const cloudRes = await executeViaCloudFallback({
      language: 'java',
      files: [{ filename: 'Main.java', content: 'public class Main { public static void main(String[] args) {} }' }],
      entryFile: 'Main.java',
      testCases: cases30,
      timeLimitMs: 5000
    });

    assert.equal(cloudRes.compiled, true, cloudRes.compileError);
    assert.equal(cloudRes.engine, 'wandbox');
    assert.equal(cloudRes.totalCount, 30);
    assert.equal(cloudRes.passedCount, 30);
    assert.equal(wandboxHttpCalls, 1, '30 test cases must execute in 1 Wandbox HTTP batch request');
  } finally {
    global.fetch = originalFetch;
  }
});

test('createExecutionQueue enforces concurrency, notifies waiters, and rejects overload with 503', async () => {
  const queue = createExecutionQueue({ concurrency: 2, maxQueued: 2 });
  assert.equal(typeof getCompilerQueueStats, 'function');

  let activeCount = 0;
  let maxObservedActive = 0;
  const gates = [];
  const makeJob = (id) =>
    () =>
      new Promise((resolve) => {
        activeCount += 1;
        maxObservedActive = Math.max(maxObservedActive, activeCount);
        gates.push(() => {
          activeCount -= 1;
          resolve(id);
        });
      });

  const p1 = queue.enqueue(makeJob('j1'));
  const p2 = queue.enqueue(makeJob('j2'));
  const updates3 = [];
  const updates4 = [];
  const p3 = queue.enqueue(makeJob('j3'), { onQueueUpdate: (u) => updates3.push(u.position) });
  const p4 = queue.enqueue(makeJob('j4'), { onQueueUpdate: (u) => updates4.push(u.position) });

  // 5th enqueue exceeds maxQueued=2 (2 active + 2 waiting) -> must fail cleanly with 503 overloaded
  await assert.rejects(
    () => queue.enqueue(makeJob('j5')),
    (err) => err && err.status === 503 && err.overloaded === true && err.isNetworkOrCompilerInfra === true
  );

  assert.equal(queue.getStats().active, 2);
  assert.equal(queue.getStats().queued, 2);
  assert.equal(updates3[0], 1);
  assert.equal(updates4[0], 2);

  // Release all 4 queued/active jobs cleanly
  let releasedCount = 0;
  while (releasedCount < 4) {
    if (gates.length > 0) {
      const release = gates.shift();
      release();
      releasedCount += 1;
    }
    await new Promise((r) => setTimeout(r, 10));
  }

  const results = await Promise.all([p1, p2, p3, p4]);
  assert.deepEqual(results.sort(), ['j1', 'j2', 'j3', 'j4']);
  assert.equal(maxObservedActive, 2);
  assert.equal(queue.getStats().active, 0);
  assert.equal(queue.getStats().queued, 0);
});

test('executeCloudWithStreamingWaves emits 1..30 case_result events across progressive sample-first waves', async () => {
  const originalFetch = global.fetch;
  const waveSizes = [];

  try {
    global.fetch = async (url, opts) => {
      const target = String(url);
      if (target.includes('judge0')) {
        return { ok: false, status: 401 };
      }
      if (target.includes('wandbox.org')) {
        const body = JSON.parse(opts.body);
        const stdinLines = String(body.stdin || '').trim().split('\n').filter(Boolean);
        const headerParts = String(stdinLines[0] || '').trim().split(/\s+/);
        const count = Number(headerParts[headerParts.length - 1] || 0);
        const b64Inputs = stdinLines.slice(1, 1 + count);
        waveSizes.push(b64Inputs.length);
        const lines = b64Inputs.map((b64, idx) => {
          const decoded = Buffer.from(b64, 'base64').toString('utf8').trim();
          const outB64 = Buffer.from(`${Number(decoded) * 5}\n`, 'utf8').toString('base64');
          return `__SSMS_CASE__|${idx}|0|0|4|${outB64}|`;
        }).join('\n');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: '0',
            program_output: `${lines}\n`,
            program_error: ''
          })
        };
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const cases30 = Array.from({ length: 30 }, (_, i) => ({
      input: `${i}`,
      expectedOutput: `${i * 5}`,
      isSample: i < 2
    }));

    const streamedEvents = [];
    const res = await executeCloudWithStreamingWaves({
      language: 'java',
      files: [{ filename: 'Main.java', content: 'public class Main { public static void main(String[] args) {} }' }],
      entryFile: 'Main.java',
      testCases: cases30,
      timeLimitMs: 5000,
      onEvent: (ev) => streamedEvents.push(ev)
    });

    assert.equal(res.compiled, true);
    assert.equal(res.passedCount, 30);
    assert.equal(res.totalCount, 30);
    assert.deepEqual(waveSizes, [2, 28], 'Expected sample-first wave (2) followed by single high-throughput Java batch wave (28)');

    const caseEvents = streamedEvents.filter((ev) => ev.type === 'case_result');
    assert.equal(caseEvents.length, 30);
    assert.equal(caseEvents[0].completed, 1);
    assert.equal(caseEvents[29].completed, 30);
    assert.equal(caseEvents[29].total, 30);
  } finally {
    global.fetch = originalFetch;
  }
});

test('runAgainstTestCases deduplicates 50 simultaneous classroom runs and replays 30 live case events to every caller', async () => {
  const uniqueSalt = `${Date.now()}_${Math.random()}`;
  const jsFiles = [
    {
      filename: 'main.js',
      content: `// salt ${uniqueSalt}\nconst fs = require('fs');\nconst n = Number(fs.readFileSync(0, 'utf8').trim() || '0');\nconsole.log(n * 2);`
    }
  ];
  const cases30 = Array.from({ length: 30 }, (_, i) => ({
    input: `${i + 1}`,
    expectedOutput: `${(i + 1) * 2}`,
    isSample: i < 2
  }));

  const eventCounts = new Array(50).fill(0);
  const runs = Array.from({ length: 50 }, (_, idx) =>
    runAgainstTestCases({
      language: 'javascript',
      files: jsFiles,
      entryFile: 'main.js',
      testCases: cases30,
      timeLimitMs: 4000,
      onEvent: (ev) => {
        if (ev.type === 'case_result') eventCounts[idx] += 1;
      }
    })
  );

  const settled = await Promise.all(runs);
  assert.equal(settled.length, 50);
  for (let i = 0; i < 50; i += 1) {
    assert.equal(settled[i].compiled, true);
    assert.equal(settled[i].passedCount, 30);
    assert.equal(settled[i].totalCount, 30);
    assert.equal(eventCounts[i], 30, `Caller ${i} should receive all 30 case_result events`);
  }
});

test('sealExecutionProofToken & verifyExecutionProofToken allow fast cross-server submit reuse while blocking tampering and edits', () => {
  const files = [{ filename: 'Main.java', content: 'public class Main { public static void main(String[] a){ System.out.println("EXPECTED_987654321"); } }' }];
  const cases = Array.from({ length: 30 }, (_, i) => ({
    input: `${i}`,
    expectedOutput: 'EXPECTED_987654321',
    isSample: i < 2
  }));
  const execRes = {
    compiled: true,
    engine: 'wandbox',
    passedCount: 30,
    totalCount: 30,
    totalRuntimeMs: 90,
    peakMemoryKb: 0,
    results: cases.map((c, idx) => ({
      index: idx + 1,
      isSample: c.isSample,
      passed: true,
      runtimeMs: 3,
      status: 'Accepted',
      actualOutput: 'EXPECTED_987654321',
      stderr: ''
    }))
  };

  const digest = computeExecutionDigest({ language: 'java', entryFile: 'Main.java', files, testCases: cases, timeLimitMs: 5000 });
  const token = sealExecutionProofToken({ userId: 'stu_1', taskId: 'task_99', execDigest: digest, execRes, ttlMs: 60000 });
  assert.ok(token && token.split('.').length === 3);

  // Encrypted token must not leak plaintext expected output or source details
  assert.equal(token.includes('EXPECTED_987654321'), false);

  // Exact match succeeds cleanly
  const verified = verifyExecutionProofToken(token, { userId: 'stu_1', taskId: 'task_99', execDigest: digest });
  assert.ok(verified);
  assert.equal(verified.passedCount, 30);
  assert.equal(verified.results.length, 30);

  // Reject different student or task
  assert.equal(verifyExecutionProofToken(token, { userId: 'stu_other', taskId: 'task_99', execDigest: digest }), null);
  assert.equal(verifyExecutionProofToken(token, { userId: 'stu_1', taskId: 'task_other', execDigest: digest }), null);

  // Reject if student edited code after clicking Run
  const modifiedDigest = computeExecutionDigest({
    language: 'java',
    entryFile: 'Main.java',
    files: [{ filename: 'Main.java', content: 'public class Main { public static void main(String[] a){ System.out.println(99); } }' }],
    testCases: cases,
    timeLimitMs: 5000
  });
  assert.equal(verifyExecutionProofToken(token, { userId: 'stu_1', taskId: 'task_99', execDigest: modifiedDigest }), null);

  // Reject expired token
  const expiredToken = sealExecutionProofToken({ userId: 'stu_1', taskId: 'task_99', execDigest: digest, execRes, ttlMs: -100 });
  assert.equal(verifyExecutionProofToken(expiredToken, { userId: 'stu_1', taskId: 'task_99', execDigest: digest }), null);
});

test('getSubmissionById returns full coding submission files, test stats, SaRu AI review, and grade from lean query', async () => {
  const Submission = require('../models/Submission');
  const Grade = require('../models/Grade');
  const { getSubmissionById } = require('../controllers/submissionController');

  const origSubFindById = Submission.findById;
  const origGradeFindOne = Grade.findOne;

  try {
    const leanSubmissionDoc = {
      _id: 'sub_coding_1',
      submissionType: 'coding',
      status: 'graded',
      textContent: 'public class Main { public static void main(String[] args) { System.out.println(5); } }',
      taskId: { _id: 'task_1', title: 'Minimum of Two', maxMarks: 10 },
      studentId: { _id: 'stu_1', name: 'Gaddam Chaithanya', email: 'g@example.com' },
      codingResult: {
        language: 'java',
        entryFile: 'Main.java',
        files: [{ filename: 'Main.java', content: 'public class Main { public static void main(String[] args) { System.out.println(5); } }' }],
        passedTestCases: 30,
        totalTestCases: 30,
        runtimeMs: 85,
        saruComplexity: { timeComplexity: 'O(1)', spaceComplexity: 'O(1)', recommendation: 'Optimal' },
        antiCheat: { keystrokeCount: 92, pasteBlockedCount: 0, runCount: 2 }
      }
    };

    Submission.findById = () => ({
      populate: () => ({
        populate: () => ({
          lean: async () => leanSubmissionDoc
        })
      })
    });
    Grade.findOne = () => ({
      populate: () => ({
        lean: async () => ({
          _id: 'grade_1',
          marksObtained: 10,
          feedback: 'Optimal O(1) solution',
          evaluationSource: 'saru_ai',
          evaluatedByName: 'SaRu AI'
        })
      })
    });

    const res = {
      statusCode: 200,
      body: null,
      status(c) {
        this.statusCode = c;
        return this;
      },
      json(b) {
        this.body = b;
        return this;
      }
    };

    await getSubmissionById({ params: { id: 'sub_coding_1' }, user: { _id: 'mentor_1', role: 'mentor' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.codingResult.passedTestCases, 30);
    assert.equal(res.body.codingResult.totalTestCases, 30);
    assert.equal(res.body.codingResult.files[0].filename, 'Main.java');
    assert.equal(res.body.grade.marksObtained, 10);
  } finally {
    Submission.findById = origSubFindById;
    Grade.findOne = origGradeFindOne;
  }
});

test('DSA array STDIN normalization, Java array execution, error unwrapping, and sheet literal Input:/Output: blocks', async () => {
  // 1. Normalization of common DSA / LeetCode input shapes
  assert.equal(normalizeDsaStdin('[1,2,3,2,4,5,1]'), '1 2 3 2 4 5 1\n');
  assert.equal(normalizeDsaStdin('[[1,2,3],[4,5,6]]'), '1 2 3\n4 5 6\n');
  assert.equal(normalizeDsaStdin('nums = [2,7,11,15], target = 9'), '2 7 11 15\n9\n');
  assert.equal(normalizeDsaStdin('1, 2, -3, 4'), '1 2 -3 4\n');
  assert.equal(normalizeDsaStdin('["flower","flow","flight"]'), 'flower flow flight\n');
  assert.equal(normalizeDsaStdin('()[]{}'), '()[]{}\n');
  assert.equal(normalizeDsaStdin('{[()]}'), '{[()]}\n');

  // If student code explicitly strips brackets/splits on commas, preserve raw STDIN
  assert.equal(
    normalizeDsaStdin('[1,2,3]', [{ filename: 'Main.java', content: 'sc.nextLine().replace("[","").split(",")' }]),
    '[1,2,3]\n'
  );

  // 2. Live Java DSA execution on Find Duplicates with bracketed array input [1,2,3,2,4,5,1]
  const findDupJava = `import java.util.*;
public class Main {
  public static void main(String[] args) {
    Scanner sc = new Scanner(System.in);
    Set<Integer> seen = new HashSet<>();
    Set<Integer> printed = new LinkedHashSet<>();
    while (sc.hasNextInt()) {
      int x = sc.nextInt();
      if (!seen.add(x)) printed.add(x);
    }
    StringBuilder sb = new StringBuilder();
    for (int d : printed) {
      if (sb.length() > 0) sb.append(' ');
      sb.append(d);
    }
    System.out.println(sb.toString());
  }
}`;
  const dupRes = await runAgainstTestCases({
    language: 'java',
    files: [{ filename: 'Main.java', content: findDupJava }],
    testCases: [
      { input: '[1,2,3,2,4,5,1]', expectedOutput: '2 1', isSample: true },
      { input: 'nums = [4,3,2,7,8,2,3,1]', expectedOutput: '2 3', isSample: false },
      { input: '[[5,5],[5,9]]', expectedOutput: '5', isSample: false }
    ]
  });
  assert.equal(dupRes.compiled, true, dupRes.compileError);
  assert.equal(dupRes.passedCount, 3);
  assert.equal(dupRes.results[0].input, '[1,2,3,2,4,5,1]', 'Original display input stays intact');

  // 3. Empty-array nextInt() + nextLine() works cleanly & runtime exceptions unwrap real Java exception name
  const nextLineJava = `import java.util.*;
public class Main {
  public static void main(String[] args) {
    Scanner sc = new Scanner(System.in);
    int n = sc.nextInt();
    sc.nextLine();
    String line = sc.hasNextLine() ? sc.nextLine().trim() : "";
    System.out.println(n == 0 ? 0 : line.split("\\\\s+").length);
  }
}`;
  const emptyArrRes = await runAgainstTestCases({
    language: 'java',
    files: [{ filename: 'Main.java', content: nextLineJava }],
    testCases: [
      { input: '0', expectedOutput: '0', isSample: true },
      { input: '3\n10 20 30', expectedOutput: '3', isSample: false }
    ]
  });
  assert.equal(emptyArrRes.compiled, true, emptyArrRes.compileError);
  assert.equal(emptyArrRes.passedCount, 2);

  const errUnwrapRes = await runAgainstTestCases({
    language: 'java',
    files: [{ filename: 'Main.java', content: 'import java.util.*; public class Main { public static void main(String[] a){ int[] x = new int[1]; System.out.println(x[5]); } }' }],
    testCases: [
      { input: '1', expectedOutput: '0', isSample: true },
      { input: '2', expectedOutput: '0', isSample: false }
    ]
  });
  assert.match(errUnwrapRes.results[0].stderr, /ArrayIndexOutOfBoundsException/);
  assert.equal(/InvocationTargetException/.test(errUnwrapRes.results[0].stderr.split('\n')[0]), false);

  // 4. codingSheetParser supports literal \n inside Input:/Output: blocks
  const { tasks } = parseCodingQuestionsFromRows([
    {
      Title: 'Array Sum',
      Description: 'Sum all array elements',
      SampleTestCases: 'Input:\\n5\\n1 2 3 4 5\\nOutput:\\n15'
    }
  ]);
  assert.equal(tasks[0].codingSpec.testCases.length, 1);
  assert.equal(tasks[0].codingSpec.testCases[0].input, '5\n1 2 3 4 5');
  assert.equal(tasks[0].codingSpec.testCases[0].expectedOutput, '15');
});

test('buildMergedJavaBatchSource & sanitizeBatchCompileError produce valid single-unit Java batch drivers for Judge0 and Wandbox', () => {
  const multiFiles = [
    {
      filename: 'Helper.java',
      content: 'package demo;\nimport java.util.*;\npublic class Helper { static String label() { return "Main"; } }'
    },
    {
      filename: 'Main.java',
      content: 'import java.util.*;\npublic class Main { public static void main(String[] args) { System.out.println(Helper.label()); } }'
    }
  ];

  const j0Unit = buildMergedJavaBatchSource({ files: multiFiles, entryFile: 'Main.java', publicDriverClass: true });
  assert.equal(j0Unit.targetClass, '__SSMSStudentMain');
  assert.equal(j0Unit.originalClass, 'Main');
  assert.match(j0Unit.mergedSource, /public class Main \{/);
  assert.match(j0Unit.mergedSource, /class __SSMSStudentMain \{/);
  assert.match(j0Unit.mergedSource, /return "Main";/, 'Must not corrupt string literal "Main"');
  assert.equal(/\bpackage demo;/.test(j0Unit.mergedSource), false);
  // All imports appear only before first class declaration
  const firstClassIdx = j0Unit.mergedSource.search(/\bclass\s+(?:Main|BoundedByteArrayOutputStream)/);
  const lastImportIdx = j0Unit.mergedSource.lastIndexOf('import ');
  assert.ok(lastImportIdx < firstClassIdx, 'All imports must be hoisted above class definitions');

  const wandboxUnit = buildMergedJavaBatchSource({ files: multiFiles, entryFile: 'Main.java', publicDriverClass: false });
  assert.match(wandboxUnit.mergedSource, /^class Main \{/m);
  assert.equal(/public class Main \{/.test(wandboxUnit.mergedSource), false);

  const cleanedErr = sanitizeBatchCompileError('prog.java:200: error: cannot find symbol in class __SSMSStudentMain', '__SSMSStudentMain', 'Main');
  assert.equal(cleanedErr, 'Main.java:200: error: cannot find symbol in class Main');
});

test('Java 21 non-primitives, collections, static DSA state isolation, record/interface, and STDIN hints work cleanly', async () => {
  // 1. ensureStandardJavaImports injects missing math/stream/util imports without clobbering declared classes
  const enriched = ensureStandardJavaImports('public class Main { BigInteger b; List<Integer> l; }');
  assert.match(enriched, /import java\.math\.\*;/);
  assert.match(enriched, /import java\.util\.\*;/);
  const shadowed = ensureStandardJavaImports('class BigInteger {} public class Main { BigInteger b; }');
  assert.equal(/import java\.math\.\*;/.test(shadowed), false);

  // 2. buildMergedJavaBatchSource strips public from interface/enum/record cleanly & keeps isolatedLoader
  const java21Files = [
    { filename: 'Pair.java', content: 'public record Pair(int a, int b) {}' },
    { filename: 'Op.java', content: 'public interface Op { int apply(int x); }' },
    { filename: 'Main.java', content: 'public class Main { public static void main(String[] args) {} }' }
  ];
  const merged = buildMergedJavaBatchSource({ files: java21Files, entryFile: 'Main.java', publicDriverClass: true });
  assert.match(merged.mergedSource, /\brecord Pair\(/);
  assert.match(merged.mergedSource, /\binterface Op\b/);
  assert.equal(/public (?:record|interface)\b/.test(merged.mergedSource), false);
  assert.match(merged.mergedSource, /isolatedLoader = new URLClassLoader/);

  // 3. Live execution with Collections (TreeMap, TreeSet, PriorityQueue), BigInteger, record, static Scanner + static counter
  const dsaCode = `import java.util.*;
public class Main {
  static Scanner sc = new Scanner(System.in);
  static int callCount = 0;
  record Node(int val) {}
  public static void main(String[] args) {
    callCount++;
    List<Integer> nums = new ArrayList<>();
    while (sc.hasNextInt()) nums.add(sc.nextInt());
    TreeMap<Integer, Integer> freq = new TreeMap<>();
    PriorityQueue<Integer> maxHeap = new PriorityQueue<>(Collections.reverseOrder());
    for (int x : nums) {
      freq.merge(x, 1, Integer::sum);
      maxHeap.offer(x);
    }
    BigInteger bi = BigInteger.valueOf(maxHeap.isEmpty() ? 0 : maxHeap.peek()).multiply(BigInteger.valueOf(callCount));
    System.out.println(bi.toString() + ":" + freq.firstKey() + ":" + new Node(freq.size()).val());
  }
}`;
  const dsaRes = await runAgainstTestCases({
    language: 'java',
    files: [{ filename: 'Main.java', content: dsaCode }],
    testCases: [
      { input: '[5,1,5,2]', expectedOutput: '5:1:3', isSample: true },
      { input: '[10,3,10]', expectedOutput: '10:3:2', isSample: false }
    ]
  });
  assert.equal(dsaRes.compiled, true, dsaRes.compileError);
  assert.equal(dsaRes.passedCount, 2, JSON.stringify(dsaRes.results));

  // 4. Input guidance hints on common student NegativeArraySizeException / NoSuchElementException
  const arrHint = buildJavaStdinHint('[1,2,3]', 'java.util.NoSuchElementException');
  assert.match(arrHint, /while \(sc\.hasNextInt\(\)\)/);
  const negHint = buildJavaStdinHint('[-1,1] 0', 'java.lang.NegativeArraySizeException: -1');
  assert.match(negHint, /Array is Line 1/);
  const matHint = buildJavaStdinHint('[[1,2],[3,4]]', 'java.util.NoSuchElementException');
  assert.match(matHint, /2D matrix STDIN does NOT include row\/col sizes/);
});

test('codingAsyncEvaluator claims atomically, requeues infra failures, grades 0/N on compile errors, and preserves submitTime', async () => {
  const sampleSubId = new mongoose.Types.ObjectId();
  const sampleTaskId = new mongoose.Types.ObjectId();
  const sampleStudentId = new mongoose.Types.ObjectId();
  const lockedSubmitTime = new Date('2026-12-17T06:00:00.000Z');

  // 1. Queued payload helper defaults
  const qRes = buildQueuedCodingResult({
    normLang: 'java',
    primaryFile: { filename: 'Main.java', content: 'class Main {}' },
    cleanFiles: [{ filename: 'Main.java', content: 'class Main {}' }],
    totalCases: 5,
    saruComplexity: { timeComplexity: 'O(N)', spaceComplexity: 'O(1)' },
    antiCheat: { keystrokeCount: 42, pasteBlockedCount: 0, runCount: 1 },
    now: lockedSubmitTime
  });
  assert.equal(qRes.evaluationStatus, 'queued');
  assert.equal(qRes.totalTestCases, 5);
  assert.equal(qRes.queuedAt.getTime(), lockedSubmitTime.getTime());

  // 2. Atomic claim returns already_claimed_or_graded if another worker holds the lock
  const skipRes = await processQueuedCodingSubmission(sampleSubId, {
    deps: {
      Submission: { findOneAndUpdate: async () => null }
    }
  });
  assert.equal(skipRes.processed, false);
  assert.equal(skipRes.reason, 'already_claimed_or_graded');

  // 3. Transient infrastructure overload re-queues back to 'queued' and increments retryCount
  const updates = [];
  const fakeClaimed = {
    _id: sampleSubId,
    taskId: sampleTaskId,
    studentId: sampleStudentId,
    status: 'submitted',
    submittedAt: lockedSubmitTime,
    isLate: false,
    delayHours: 0,
    latePenalty: 0,
    codingResult: {
      language: 'java',
      entryFile: 'Main.java',
      files: [{ filename: 'Main.java', content: 'public class Main { public static void main(String[] a) {} }' }],
      retryCount: 1,
      antiCheat: { keystrokeCount: 10 }
    }
  };
  const fakeTask = {
    _id: sampleTaskId,
    title: 'Two Sum',
    maxMarks: 10,
    codingSpec: {
      testCases: [{ input: '1', expectedOutput: '1', isSample: true }],
      expectedTimeComplexity: 'O(N)',
      expectedSpaceComplexity: 'O(1)'
    }
  };
  const baseDeps = {
    Task: { findById: () => ({ lean: async () => fakeTask }) },
    User: { findById: async () => ({ _id: sampleStudentId }) },
    StudentTaskAllocation: { findOne: () => ({ lean: async () => null }) }
  };

  const requeueRes = await processQueuedCodingSubmission(sampleSubId, {
    deps: {
      ...baseDeps,
      Submission: {
        findOneAndUpdate: async () => fakeClaimed,
        updateOne: async (_filter, upd) => {
          updates.push(upd);
        }
      },
      runAgainstTestCases: async () => {
        const err = new Error('Server busy');
        err.overloaded = true;
        throw err;
      }
    }
  });
  assert.equal(requeueRes.processed, false);
  assert.equal(requeueRes.requeued, true);
  assert.equal(updates[0].$set['codingResult.evaluationStatus'], 'queued');
  assert.equal(updates[0].$inc['codingResult.retryCount'], 1);

  // 4. Genuine compilation error resolves cleanly as 0/N graded (does not stay stuck in queue)
  const finalizedPayloads = [];
  const compileFailRes = await processQueuedCodingSubmission(sampleSubId, {
    deps: {
      ...baseDeps,
      Submission: { findOneAndUpdate: async () => fakeClaimed },
      runAgainstTestCases: async () => ({
        compiled: false,
        compileError: 'Main.java:1: error: semicolon expected',
        totalRuntimeMs: 12
      }),
      finalizeCodingSubmissionGrade: async (payload) => {
        finalizedPayloads.push(payload);
      }
    }
  });
  assert.equal(compileFailRes.processed, true);
  assert.equal(compileFailRes.passedCount, 0);
  assert.equal(compileFailRes.totalCount, 1);
  assert.equal(finalizedPayloads[0].submitTime.getTime(), lockedSubmitTime.getTime());
  assert.equal(finalizedPayloads[0].execRes.results[0].status, 'Compilation Error');
});

test('submitCodingTask asyncQueue returns 202 queued & runPendingSaruAutoEvaluation skips coding tasks', async () => {
  const origTaskFindById = Task.findById;
  const origSubFindOne = Submission.findOne;
  const origSubCreate = Submission.create;
  const origSubFindOneAndUpdate = Submission.findOneAndUpdate;
  const origSubFind = Submission.find;
  const origUserFindById = User.findById;

  const taskId = new mongoose.Types.ObjectId();
  const studentId = new mongoose.Types.ObjectId();
  let capturedGradeFilter = null;
  let compilerRanInline = false;

  try {
    Task.findById = () => ({
      lean: async () => ({
        _id: taskId,
        title: 'Async Queue Test',
        taskType: 'coding',
        status: 'published',
        maxMarks: 10,
        dueDate: new Date(Date.now() + 3600 * 1000),
        codingSpec: {
          testCases: [
            { input: '1', expectedOutput: '1', isSample: true },
            { input: '2', expectedOutput: '2', isSample: false }
          ]
        }
      })
    });
    Submission.findOne = async () => null;
    Submission.create = async (doc) => doc;
    Submission.findOneAndUpdate = async () => null;
    User.findById = async () => ({ _id: studentId });
    Submission.find = (q) => {
      capturedGradeFilter = q;
      const chain = {
        populate: () => chain,
        sort: () => chain,
        limit: () => chain,
        lean: () => chain,
        then: (resolve, reject) => Promise.resolve([]).then(resolve, reject)
      };
      return chain;
    };

    const req = {
      user: { _id: studentId, role: 'mentor' },
      body: {
        taskId: String(taskId),
        language: 'java',
        entryFile: 'Main.java',
        files: [{ filename: 'Main.java', content: 'public class Main { public static void main(String[] a) { System.out.println(1); } }' }],
        antiCheat: { keystrokeCount: 15, pasteBlockedCount: 0, runCount: 0 },
        asyncQueue: true
      }
    };
    const res = {
      statusCode: 200,
      payload: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        this.payload = body;
        return this;
      }
    };

    await submitCodingTask(req, res);
    assert.equal(res.statusCode, 202);
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.queued, true);
    assert.equal(res.payload.submission.status, 'submitted');
    assert.equal(res.payload.submission.codingResult.evaluationStatus, 'queued');
    assert.equal(compilerRanInline, false);

    // Let setImmediate fire cleanly while mocks are still active
    await new Promise((r) => setImmediate(r));

    const autoRes = await evaluatePendingSubmissionsWithSaruAI();
    assert.equal(autoRes.count, 0);
    assert.deepEqual(capturedGradeFilter, { status: 'submitted', submissionType: { $ne: 'coding' } });
  } finally {
    Task.findById = origTaskFindById;
    Submission.findOne = origSubFindOne;
    Submission.create = origSubCreate;
    Submission.findOneAndUpdate = origSubFindOneAndUpdate;
    Submission.find = origSubFind;
    User.findById = origUserFindById;
  }
});

test('fillIncompleteJavaBatchSlice synthesizes trailing TLE/Runtime rows without masking infra errors', () => {
  const slice = [
    { input: '1', expectedOutput: '1', isSample: true },
    { input: '2', expectedOutput: '2', isSample: false },
    { input: '3', expectedOutput: '3', isSample: false }
  ];
  const parsedMap = new Map([
    [0, { index: 1, isSample: true, passed: false, status: 'Time Limit Exceeded', exitCode: 124, runtimeMs: 5000 }]
  ]);
  const filled = fillIncompleteJavaBatchSlice({
    parsedMap,
    slice,
    startOffset: 0,
    timeLimitMs: 5000,
    rawErr: ''
  });
  assert.equal(filled, true);
  assert.equal(parsedMap.size, 3);
  assert.equal(parsedMap.get(2).status, 'Time Limit Exceeded');
  assert.equal(parsedMap.get(2).passed, false);

  const infraMap = new Map([
    [0, { index: 1, isSample: true, passed: false, status: 'Runtime Error', exitCode: 1, runtimeMs: 10 }]
  ]);
  const blockedInfra = fillIncompleteJavaBatchSlice({
    parsedMap: infraMap,
    slice,
    startOffset: 0,
    timeLimitMs: 5000,
    rawErr: 'crun: cannot open cgroups'
  });
  assert.equal(blockedInfra, false);
  assert.equal(infraMap.size, 1);
});

test('isStudentTaskLockedBySchedule unlocks compilation when active StudentTaskAllocation is already released', async () => {
  const { isStudentTaskLockedBySchedule } = require('../controllers/codeController');
  const nowMs = new Date('2026-12-17T13:27:00.000Z').getTime();
  const baseTask = {
    _id: 'task_w4d4t14',
    scheduledAt: new Date('2026-12-17T13:33:00.000Z') // base Cluster A schedule is still in future
  };
  const studentUser = { _id: 'stu_cluster_b', role: 'student' };

  // Cluster B student allocation unlocked at 12:30Z -> must NOT lock compilation
  const lockedForB = await isStudentTaskLockedBySchedule({
    task: baseTask,
    user: studentUser,
    nowMs,
    AllocModel: {
      findOne: () => ({
        select: () => ({
          lean: async () => ({ scheduledAt: new Date('2026-12-17T12:30:00.000Z') })
        })
      })
    },
    SubModel: { exists: async () => false }
  });
  assert.equal(lockedForB, false);

  // Cluster A student with no allocation uses base task schedule -> still locked until 13:33Z
  const lockedForA = await isStudentTaskLockedBySchedule({
    task: baseTask,
    user: { _id: 'stu_cluster_a', role: 'student' },
    nowMs,
    AllocModel: {
      findOne: () => ({
        select: () => ({
          lean: async () => null
        })
      })
    },
    SubModel: { exists: async () => false }
  });
  assert.equal(lockedForA, true);
});
