const {
  fetchGoogleSheetRows,
  readDelimitedTextToRows
} = require('./quizSheetParser');

const ALLOWED_LANGUAGES = ['python', 'cpp', 'java', 'c', 'javascript'];
const VALID_CATEGORIES = ['CW', 'HW', 'General', 'Project'];
const VALID_DIFFICULTIES = ['Easy', 'Medium', 'Hard'];

const normalizeHeaderKey = (key = '') =>
  String(key)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

const buildRowLookup = (row) => {
  const lookup = new Map();
  for (const [k, v] of Object.entries(row || {})) {
    const nk = normalizeHeaderKey(k);
    if (nk) lookup.set(nk, v);
  }
  return lookup;
};

const pickFirst = (lookup, aliases = []) => {
  for (const alias of aliases) {
    const val = lookup.get(normalizeHeaderKey(alias));
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      return String(val).trim();
    }
  }
  return '';
};

const stripWrappingQuotes = (val = '') => {
  const s = String(val ?? '').trim();
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    const q = s[0];
    const inner = s.slice(1, -1);
    if (!inner.includes(q)) return inner;
  }
  return val;
};

// Converts CSV-mangled multi-string inputs like `listen,"silent"` or `"hello","world"` into clean `listen\nsilent`
const normalizeQuotedMultiStringInput = (val = '') => {
  const s = String(val ?? '').trim();
  if (!s || s.includes('[') || s.includes(']') || s.includes('\n')) return val;
  const m = s.match(/^("[^"]*"|[^",]+),("[^"]*"|[^",]+)$/);
  if (m && (m[1].startsWith('"') || m[2].startsWith('"'))) {
    return `${stripWrappingQuotes(m[1])}\n${stripWrappingQuotes(m[2])}`;
  }
  return val;
};

const unescapeNewlines = (val = '') =>
  stripWrappingQuotes(
    String(val)
      .replace(/\\r\\n/g, '\n')
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t')
      .replace(/\r\n/g, '\n')
      .trimEnd()
  );

const cleanImportedInput = (val = '') => normalizeQuotedMultiStringInput(unescapeNewlines(val));

/**
 * Parse test case strings from either JSON array or delimited `input => expected ;; input2 => expected2`.
 */
const parseTestCaseString = (raw, { defaultSample = true } = {}) => {
  const text = String(raw || '').trim();
  if (!text) return [];

  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item) => item && typeof item === 'object')
          .map((item) => ({
            input: cleanImportedInput(item.input ?? item.stdin ?? ''),
            expectedOutput: unescapeNewlines(item.expectedOutput ?? item.output ?? item.expected ?? ''),
            isSample: item.isSample !== undefined ? Boolean(item.isSample) : defaultSample,
            explanation: String(item.explanation || '').trim(),
            weight: Math.max(1, Number(item.weight) || 1)
          }))
          .filter((tc) => tc.expectedOutput !== '' || tc.input !== '');
      }
    } catch {
      // Fall through to delimited parser
    }
  }

  const blocks = text.split(/\s*(?:;;|\|\|)\s*|\n-{3,}\n/).map((b) => b.trim()).filter(Boolean);
  const cases = [];
  for (const block of blocks) {
    let sepIdx = -1;
    let sepLen = 0;
    for (const sep of ['=>', '->', '|']) {
      const idx = block.indexOf(sep);
      if (idx !== -1) {
        sepIdx = idx;
        sepLen = sep.length;
        break;
      }
    }
    if (sepIdx === -1) continue;
    const input = cleanImportedInput(block.slice(0, sepIdx).trim());
    const expectedOutput = unescapeNewlines(block.slice(sepIdx + sepLen).trim());
    if (expectedOutput === '' && input === '') continue;
    cases.push({
      input,
      expectedOutput,
      isSample: defaultSample,
      explanation: '',
      weight: 1
    });
  }
  return cases;
};

const parseAllowedLanguages = (raw) => {
  const txt = String(raw || '').trim().toLowerCase();
  if (!txt) return ['java'];
  if (txt === 'all') return [...ALLOWED_LANGUAGES];
  const mapped = txt
    .split(/[\s,;|]+/)
    .map((tok) => {
      if (tok === 'py' || tok === 'python3' || tok === 'python') return 'python';
      if (tok === 'c++' || tok === 'cpp') return 'cpp';
      if (tok === 'js' || tok === 'node' || tok === 'nodejs' || tok === 'javascript') return 'javascript';
      if (tok === 'java') return 'java';
      if (tok === 'c') return 'c';
      return '';
    })
    .filter(Boolean);
  return mapped.length > 0 ? [...new Set(mapped)] : ['java'];
};

const buildDefaultStarterCode = (lang = 'java') => {
  const map = {
    python: {
      filename: 'main.py',
      language: 'python',
      content: 'import sys\n\ndef solve():\n    data = sys.stdin.read().strip().split()\n    # Write your solution here\n    \nif __name__ == "__main__":\n    solve()\n'
    },
    cpp: {
      filename: 'main.cpp',
      language: 'cpp',
      content: '#include <bits/stdc++.h>\nusing namespace std;\n\nint main() {\n    ios::sync_with_stdio(false);\n    cin.tie(nullptr);\n    // Write your solution here\n    return 0;\n}\n'
    },
    c: {
      filename: 'main.c',
      language: 'c',
      content: '#include <stdio.h>\n#include <stdlib.h>\n#include <string.h>\n\nint main() {\n    // Write your solution here\n    return 0;\n}\n'
    },
    java: {
      filename: 'Main.java',
      language: 'java',
      content:
        'import java.util.*;\n\npublic class Main {\n    public static void main(String[] args) {\n        Scanner sc = new Scanner(System.in);\n        \n    }\n}\n'
    },
    javascript: {
      filename: 'main.js',
      language: 'javascript',
      content: 'const fs = require("fs");\n\nfunction solve() {\n  const input = fs.readFileSync(0, "utf8").trim();\n  // Write your solution here\n}\n\nsolve();\n'
    }
  };
  return map[lang] || map.java;
};

/**
 * Parse raw rows from a Google Sheet into structured coding tasks ready for bulk allocation.
 */
const parseCodingQuestionsFromRows = (rawRows = []) => {
  if (!Array.isArray(rawRows) || rawRows.length === 0) {
    throw new Error('The Google Sheet has no coding question rows.');
  }

  const tasks = [];
  const warnings = [];

  rawRows.forEach((rawRow, idx) => {
    const rowNum = idx + 2; // Header is row 1
    const lookup = buildRowLookup(rawRow);

    const title = pickFirst(lookup, ['title', 'problemtitle', 'questiontitle', 'name', 'tasktitle']);
    const description = pickFirst(lookup, ['description', 'problem', 'problemstatement', 'question', 'prompt', 'statement']);
    if (!title && !description) return;

    const finalTitle = (title || `Coding Problem ${tasks.length + 1}`).slice(0, 100);
    const constraints = pickFirst(lookup, ['constraints', 'constraint', 'bounds', 'limits']);
    const rawDiff = pickFirst(lookup, ['difficulty', 'level']);
    const difficulty = VALID_DIFFICULTIES.find((d) => d.toLowerCase() === rawDiff.toLowerCase()) || 'Medium';

    const rawCat = pickFirst(lookup, ['category', 'type', 'taskcategory']);
    const category = VALID_CATEGORIES.find((c) => c.toLowerCase() === rawCat.toLowerCase()) || 'CW';

    const maxMarks = Math.max(1, Number(pickFirst(lookup, ['maxmarks', 'marks', 'points', 'score'])) || 10);
    const allowedLanguages = parseAllowedLanguages(pickFirst(lookup, ['allowedlanguages', 'languages', 'language', 'lang']));
    const defaultLanguage = allowedLanguages[0] || 'java';

    const expectedTimeComplexity = pickFirst(lookup, [
      'expectedtimecomplexity',
      'timecomplexity',
      'timecomplexitytc',
      'expectedtc',
      'tcexpected',
      'expectedtime',
      'optimaltc',
      'besttc',
      'tc',
      'targettimecomplexity'
    ]) || 'O(N)';
    const expectedSpaceComplexity = pickFirst(lookup, [
      'expectedspacecomplexity',
      'spacecomplexity',
      'spacecomplexitysc',
      'expectedsc',
      'scexpected',
      'expectedspace',
      'optimalsc',
      'bestsc',
      'sc',
      'targetspacecomplexity'
    ]) || 'O(1)';
    const optimalApproach = pickFirst(lookup, [
      'optimalapproach',
      'bestapproach',
      'approach',
      'hint',
      'solutionapproach',
      'optimalstrategy',
      'bestsolution'
    ]);

    const testCases = [];
    const sampleRaw = preprocessInputOutputBlocks(
      pickFirst(lookup, ['sampletestcases', 'samples', 'samplecases', 'visibletestcases'])
    );
    const hiddenRaw = preprocessInputOutputBlocks(
      pickFirst(lookup, ['hiddentestcases', 'testcases', 'cases', 'evaluationcases'])
    );
    testCases.push(...parseTestCaseString(sampleRaw, { defaultSample: true }));
    testCases.push(...parseTestCaseString(hiddenRaw, { defaultSample: false }));

    // Support numbered columns: SampleInput1/SampleOutput1 ... Input1/Output1 ... HiddenInput1/HiddenOutput1
    for (let i = 1; i <= 10; i++) {
      const sIn = pickFirst(lookup, [`sampleinput${i}`, `samplein${i}`, `input${i}`, `in${i}`]);
      const sOut = pickFirst(lookup, [`sampleoutput${i}`, `sampleout${i}`, `output${i}`, `out${i}`]);
      if (sOut !== '' || sIn !== '') {
        const isGeneric = !pickFirst(lookup, [`sampleoutput${i}`, `sampleout${i}`]);
        testCases.push({
          input: cleanImportedInput(sIn),
          expectedOutput: unescapeNewlines(sOut),
          isSample: isGeneric ? i <= 2 : true,
          explanation: '',
          weight: 1
        });
      }
      const hIn = pickFirst(lookup, [`hiddeninput${i}`, `hiddenin${i}`]);
      const hOut = pickFirst(lookup, [`hiddenoutput${i}`, `hiddenout${i}`]);
      if (hOut !== '' || hIn !== '') {
        testCases.push({
          input: cleanImportedInput(hIn),
          expectedOutput: unescapeNewlines(hOut),
          isSample: false,
          explanation: '',
          weight: 1
        });
      }
    }

    if (testCases.length === 0) {
      warnings.push(`Row ${rowNum} ("${finalTitle}"): No test cases found — add test cases before assigning.`);
    }

    const customStarter = pickFirst(lookup, ['startercode', 'boilerplate', 'template']);
    const defaultFile = buildDefaultStarterCode(defaultLanguage);
    const starterFiles = customStarter
      ? [{ filename: defaultFile.filename, language: defaultLanguage, content: unescapeNewlines(customStarter) }]
      : [defaultFile];

    const scheduledAt = pickFirst(lookup, ['scheduledat', 'starttime', 'releaseat', 'releasetime']);
    const dueDate = pickFirst(lookup, ['duedate', 'deadline', 'endtime']);
    const timeLimitMs = Math.min(8000, Math.max(1000, Number(pickFirst(lookup, ['timelimitms', 'timelimit'])) || 5000));

    tasks.push({
      title: finalTitle,
      description: description || `<p>${finalTitle}</p>`,
      taskType: 'coding',
      category,
      maxMarks,
      scheduledAt,
      dueDate,
      codingSpec: {
        difficulty,
        allowedLanguages,
        defaultLanguage,
        starterFiles,
        expectedTimeComplexity,
        expectedSpaceComplexity,
        optimalApproach,
        constraints,
        timeLimitMs,
        memoryLimitKb: 262144,
        testCases
      }
    });
  });

  if (tasks.length === 0) {
    throw new Error('Could not extract any valid coding questions. Include "Title" and "Description" (or "Question") columns.');
  }

  return { tasks, warnings, totalParsed: tasks.length };
};

const CODING_SHEET_TEMPLATE = {
  headers: [
    'Title',
    'Description',
    'Constraints',
    'Difficulty',
    'Category',
    'MaxMarks',
    'Languages',
    'ExpectedTimeComplexity',
    'ExpectedSpaceComplexity',
    'OptimalApproach',
    'SampleTestCases',
    'HiddenTestCases'
  ],
  testCaseSyntax: [
    'Single case: input => expectedOutput (use \\n for multi-line input/output)',
    'Multiple cases separated by ;; or || or ---: case1_in => case1_out ;; case2_in => case2_out',
    'Multi-line Input:/Output: blocks: Input:\\n4\\n2 7 11 15\\n9\\nOutput:\\n0 1',
    'JSON array: [{"input":"5","expectedOutput":"120","isSample":true}]',
    'Numbered columns also supported: SampleInput1, SampleOutput1, HiddenInput1, HiddenOutput1 ... up to 10'
  ]
};

function preprocessInputOutputBlocks(raw) {
  if (raw === undefined || raw === null) return '';
  const text = unescapeNewlines(String(raw)).trim();
  if (!text || text.includes('=>') || text.includes('->')) {
    return raw;
  }
  if (text.startsWith('[')) {
    try {
      const parsedJson = JSON.parse(text);
      if (Array.isArray(parsedJson)) return raw;
    } catch {}
  }
  if (!/(?:^|\n)\s*input\s*:/i.test(text) || !/(?:^|\n)\s*(?:expected\s*)?output\s*:/i.test(text)) {
    return raw;
  }
  const chunks = text
    .split(/\n\s*(?:---+|;;|\|\|)\s*\n|(?=(?:^|\n)\s*input\s*:)/gi)
    .map(c => c.trim())
    .filter(Boolean);
  const pairs = [];
  for (const chunk of chunks) {
    const match = chunk.match(/^\s*input\s*:\s*([\s\S]*?)\n\s*(?:expected\s*)?output\s*:\s*([\s\S]*)$/i);
    if (match) {
      pairs.push(`${match[1].trim()} => ${match[2].trim()}`);
    }
  }
  return pairs.length > 0 ? pairs.join(' ;; ') : raw;
}

const CODING_REQUIRED_HEADER_ALIASES = [
  'title',
  'problemtitle',
  'questiontitle',
  'name',
  'tasktitle',
  'description',
  'problem',
  'problemstatement',
  'question',
  'prompt',
  'statement'
];

const parseCodingFromText = (rawText) => {
  if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
    throw new Error('Pasted sheet or CSV/TSV content is empty.');
  }
  const rows = readDelimitedTextToRows(rawText, CODING_REQUIRED_HEADER_ALIASES);
  if (!rows || rows.length === 0) {
    throw new Error('Could not read any rows from the pasted coding table.');
  }
  return parseCodingQuestionsFromRows(rows);
};

const parseCodingGoogleSheet = async (sheetUrl) => {
  const rawRows = await fetchGoogleSheetRows(sheetUrl, {
    requiredAliases: CODING_REQUIRED_HEADER_ALIASES
  });
  return parseCodingQuestionsFromRows(rawRows);
};

module.exports = {
  ALLOWED_LANGUAGES,
  CODING_SHEET_TEMPLATE,
  parseTestCaseString,
  parseAllowedLanguages,
  buildDefaultStarterCode,
  parseCodingQuestionsFromRows,
  parseCodingFromText,
  parseCodingGoogleSheet
};
