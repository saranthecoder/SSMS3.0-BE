const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { coalesceCached } = require('./responseCache');

const MAX_FILES = 20;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 256 * 1024;
const BATCH_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_TEST_CASES = Number(process.env.MAX_TEST_CASES) || 100;
const MAX_CASES_PER_CLOUD_BATCH = Number(process.env.MAX_CASES_PER_CLOUD_BATCH) || 50;
const MAX_CASES_PER_STREAM_WAVE = Number(process.env.MAX_CASES_PER_STREAM_WAVE) || 10;
const MAX_TIMEOUT_MS = 8000;
const CLOUD_TIMEOUT_MS = 18000;
const MAX_CONCURRENT_LOCAL_RUNS = Number(process.env.MAX_CONCURRENT_LOCAL_RUNS) || 2;
const MAX_CONCURRENT_CLOUD_RUNS = Number(process.env.MAX_CONCURRENT_CLOUD_RUNS) || 3;
const MAX_QUEUED_EXEC_JOBS = Number(process.env.MAX_QUEUED_EXEC_JOBS) || 18;
const MAX_LOCAL_EXEC_RSS_MB = Number(process.env.MAX_LOCAL_EXEC_RSS_MB) || 325;
const localCompilerCache = new Map();
let activeLocalRuns = 0;

const createExecutionQueue = ({ concurrency = 3, maxQueued = 18 } = {}) => {
  let active = 0;
  const waiting = [];

  const notifyQueue = () => {
    waiting.forEach((entry, idx) => {
      if (typeof entry.onQueueUpdate === 'function') {
        try {
          entry.onQueueUpdate({ position: idx + 1, totalWaiting: waiting.length });
        } catch {}
      }
    });
  };

  const runNext = () => {
    while (active < concurrency && waiting.length > 0) {
      const next = waiting.shift();
      active += 1;
      notifyQueue();
      Promise.resolve()
        .then(next.fn)
        .then(next.resolve, next.reject)
        .finally(() => {
          active = Math.max(0, active - 1);
          runNext();
        });
    }
  };

  const enqueue = (fn, { onQueueUpdate = null } = {}) =>
    new Promise((resolve, reject) => {
      if (active < concurrency && waiting.length === 0) {
        active += 1;
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => {
            active = Math.max(0, active - 1);
            runNext();
          });
        return;
      }

      if (waiting.length >= maxQueued) {
        const err = new Error('Compiler queue busy on this node. Routing to another healthy server...');
        err.status = 503;
        err.overloaded = true;
        err.retryable = true;
        err.isNetworkOrCompilerInfra = true;
        reject(err);
        return;
      }

      waiting.push({ fn, resolve, reject, onQueueUpdate });
      notifyQueue();
    });

  const getStats = () => ({ active, queued: waiting.length, concurrency, maxQueued });

  return { enqueue, getStats };
};

const compilerDispatchQueue = createExecutionQueue({
  concurrency: MAX_CONCURRENT_CLOUD_RUNS,
  maxQueued: MAX_QUEUED_EXEC_JOBS
});

const localExecQueue = createExecutionQueue({
  concurrency: MAX_CONCURRENT_LOCAL_RUNS,
  maxQueued: Number(process.env.MAX_QUEUED_LOCAL_RUNS) || 6
});

const getLocalExecutionCapacity = (rssMbOverride = null) => {
  const rssMb = rssMbOverride !== null ? Number(rssMbOverride) : Math.round(process.memoryUsage().rss / (1024 * 1024));
  const memoryTight = rssMb >= MAX_LOCAL_EXEC_RSS_MB;
  const slotsFull = activeLocalRuns >= MAX_CONCURRENT_LOCAL_RUNS;
  return {
    allowed: !memoryTight && !slotsFull,
    activeLocalRuns,
    maxConcurrentLocalRuns: MAX_CONCURRENT_LOCAL_RUNS,
    rssMb,
    maxLocalExecRssMb: MAX_LOCAL_EXEC_RSS_MB,
    reason: memoryTight ? 'memory_pressure' : (slotsFull ? 'concurrency_saturated' : 'ok')
  };
};

const LANGUAGE_ALIASES = {
  py: 'python',
  python3: 'python',
  python: 'python',
  cpp: 'cpp',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  c: 'c',
  java: 'java',
  js: 'javascript',
  node: 'javascript',
  nodejs: 'javascript',
  javascript: 'javascript'
};

const BITS_STDC_SHIM = `#pragma once
#include <iostream>
#include <iomanip>
#include <sstream>
#include <string>
#include <vector>
#include <array>
#include <deque>
#include <list>
#include <stack>
#include <queue>
#include <set>
#include <unordered_set>
#include <map>
#include <unordered_map>
#include <algorithm>
#include <numeric>
#include <functional>
#include <utility>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <climits>
#include <cfloat>
#include <limits>
#include <bitset>
#include <tuple>
`;

const normalizeLanguage = (lang = 'java') =>
  LANGUAGE_ALIASES[String(lang || '').trim().toLowerCase()] || 'java';

const hasLocalRuntime = async (language) => {
  const norm = normalizeLanguage(language);
  if (localCompilerCache.has(norm)) return localCompilerCache.get(norm);
  const probeMap = {
    java: ['javac', ['-version']],
    python: ['python3', ['--version']],
    javascript: ['node', ['--version']],
    cpp: ['g++', ['--version']],
    c: ['gcc', ['--version']]
  };
  const probe = probeMap[norm];
  if (!probe) return false;
  const res = await runSpawnCommand(probe[0], probe[1], { cwd: os.tmpdir(), timeoutMs: 3000 });
  const available = !/is not installed on this server/i.test(res.stderr || '') && res.exitCode === 0;
  localCompilerCache.set(norm, available);
  return available;
};

const codeUsesRawBracketOrCommaParsing = (files = []) => {
  const codeText = (Array.isArray(files) ? files : [])
    .map((f) => String(f?.content || ''))
    .join('\n');
  return /\.split\s*\(\s*["'][^"']*[,[\]]|replace(?:All|First)?\s*\(\s*["'][^"']*[\[\]]|new\s+StringTokenizer\s*\([^)]*[,[\]]/.test(codeText);
};

const stripVariablePrefix = (text = '') =>
  String(text || '').replace(/\b[a-zA-Z_][a-zA-Z0-9_]*\s*=\s*(?=\[|-?\d|["'])/g, '');

const flattenBracketArrayExpr = (expr = '') => {
  const trimmed = String(expr || '').trim();
  // Pure bracket strings like ()[]{}, {[]}, [] with no commas/numbers/quotes belong to string/stack problems
  if (/^[()[\]{}\s]+$/.test(trimmed)) return trimmed;

  // 2D matrix syntax e.g. [[1,2,3],[4,5,6]] -> one row per line: "1 2 3\n4 5 6"
  if (/^\[\s*\[[\s\S]*\]\s*\]$/.test(trimmed)) {
    const inner = trimmed.slice(1, -1).trim();
    const rowMatches = inner.match(/\[[^\[\]]*\]/g);
    if (rowMatches && rowMatches.length > 0) {
      return rowMatches
        .map((row) =>
          row
            .slice(1, -1)
            .replace(/["']/g, ' ')
            .replace(/\s*,\s*/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
        )
        .filter((row) => row.length > 0)
        .join('\n');
    }
  }

  // 1D array syntax e.g. [1,2,3,2,4,5,1], [-5, 0, 10], [42], ["ab","cd"]
  if (/^\[[\s\S]*\]$/.test(trimmed)) {
    const inner = trimmed.slice(1, -1).trim();
    const isArrayPayload =
      inner.includes(',') ||
      /^-?\d+(?:\.\d+)?$/.test(inner) ||
      /^["'][^"']*["']$/.test(inner);
    if (isArrayPayload) {
      return inner
        .replace(/["']/g, ' ')
        .replace(/\s*,\s*/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
  }

  // Comma-separated numbers without brackets e.g. "1,2,3,4,5" or "1, 2, -3"
  if (/^-?\d+(?:\.\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?)+$/.test(trimmed)) {
    return trimmed.replace(/\s*,\s*/g, ' ').replace(/\s+/g, ' ').trim();
  }

  return trimmed;
};

/**
 * Normalizes LeetCode/DSA array & matrix STDIN (e.g. `[1,2,3]`, `[[1,2],[3,4]]`, `nums = [1,2], k = 3`)
 * into clean whitespace/newline-separated tokens readable by Java Scanner/BufferedReader, C++ cin, C scanf, and Python.
 * Preserves pure bracket strings (`()[]{}`), raw inputs when code parses commas/brackets directly, and original display `tc.input`.
 */
const normalizeDsaStdin = (rawInput = '', files = []) => {
  const base = String(rawInput ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (base.length === 0) return '';
  if (codeUsesRawBracketOrCommaParsing(files)) {
    return base.endsWith('\n') ? base : `${base}\n`;
  }

  const lines = base.split('\n');
  const outLines = [];
  for (const rawLine of lines) {
    const strippedLine = stripVariablePrefix(rawLine).trim();
    if (!strippedLine) {
      outLines.push('');
      continue;
    }

    // Pure bracket/parenthesis sequences like "()[]{}" or "{[()]}" must stay intact on one line
    if (/^[()[\]{}\s]+$/.test(strippedLine)) {
      outLines.push(strippedLine);
      continue;
    }

    // Handle multi-parameter single line e.g. "[2,7,11,15], 9" or "[1,2] [3,4]"
    const topSegments = [];
    let cur = '';
    let depth = 0;
    let inQuote = null;
    for (let i = 0; i < strippedLine.length; i += 1) {
      const ch = strippedLine[i];
      if (inQuote) {
        cur += ch;
        if (ch === inQuote && strippedLine[i - 1] !== '\\') inQuote = null;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
        cur += ch;
      } else if (ch === '[') {
        depth += 1;
        cur += ch;
      } else if (ch === ']') {
        depth = Math.max(0, depth - 1);
        cur += ch;
        if (depth === 0) {
          topSegments.push(cur.trim());
          cur = '';
        }
      } else if (ch === ',' && depth === 0 && /\]/.test(strippedLine)) {
        if (cur.trim()) topSegments.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) topSegments.push(cur.trim());

    if (topSegments.length > 1) {
      for (const seg of topSegments) {
        const cleanSeg = flattenBracketArrayExpr(seg);
        if (cleanSeg) outLines.push(cleanSeg);
      }
    } else {
      outLines.push(flattenBracketArrayExpr(strippedLine));
    }
  }

  const joined = outLines.join('\n');
  return joined.endsWith('\n') ? joined : `${joined}\n`;
};

const prepareNormalizedTestCases = (testCases = [], files = []) =>
  (Array.isArray(testCases) ? testCases : []).map((tc) => ({
    ...tc,
    _execStdin: normalizeDsaStdin(tc?.input ?? '', files)
  }));

const stripWrappingQuotes = (text = '') => {
  const s = String(text ?? '').trim();
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    const q = s[0];
    const inner = s.slice(1, -1);
    // Only unwrap standalone quoted strings (leaves JSON arrays/multi-arg strings untouched)
    if (!inner.includes(q)) return inner;
  }
  return s;
};

const normalizeOutput = (text = '') =>
  stripWrappingQuotes(
    String(text || '')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => line.replace(/\s+$/g, ''))
      .join('\n')
      .trim()
  );

const sanitizeWorkspaceFiles = (files = []) => {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('At least one source file is required.');
  }
  if (files.length > MAX_FILES) {
    throw new Error(`Workspace cannot exceed ${MAX_FILES} files.`);
  }

  const seen = new Set();
  const clean = [];
  for (const f of files) {
    if (!f || typeof f !== 'object') continue;
    const rawName = String(f.filename || '').trim();
    if (!rawName || rawName.includes('..') || rawName.includes('/') || rawName.includes('\\')) {
      throw new Error(`Invalid filename "${f.filename}". Path traversal or directories are not allowed.`);
    }
    const base = path.basename(rawName);
    if (!base || !/^[a-zA-Z0-9._-]{1,64}$/.test(base)) {
      throw new Error(`Invalid filename "${f.filename}". Use letters, numbers, ".", "_" or "-".`);
    }
    if (seen.has(base)) continue;
    seen.add(base);

    const content = String(f.content ?? '');
    if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
      throw new Error(`File "${base}" exceeds 64KB limit.`);
    }
    clean.push({ filename: base, content });
  }
  if (clean.length === 0) {
    throw new Error('No valid workspace files found.');
  }
  return clean;
};

const runSpawnCommand = (cmd, args = [], { cwd, stdin = '', timeoutMs = 5000, maxOutputBytes = MAX_OUTPUT_BYTES, maxTimeoutCapMs = MAX_TIMEOUT_MS, onStdoutLine = null } = {}) =>
  new Promise((resolve) => {
    const start = Date.now();
    const safeEnv = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: cwd,
      TMPDIR: cwd,
      LANG: 'C.UTF-8'
    };

    let proc;
    try {
      proc = spawn(cmd, args, { cwd, env: safeEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      return resolve({
        exitCode: 1,
        stdout: '',
        stderr: err.message || `Failed to launch ${cmd}`,
        runtimeMs: Date.now() - start,
        timedOut: false
      });
    }

    let stdoutBuf = Buffer.alloc(0);
    let stderrBuf = Buffer.alloc(0);
    let timedOut = false;
    let lineCarry = '';

    const effectiveTimeout = Math.min(maxTimeoutCapMs, Math.max(500, Number(timeoutMs) || 5000));
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill('SIGKILL');
      } catch {}
    }, effectiveTimeout);

    proc.stdout.on('data', (chunk) => {
      if (stdoutBuf.length < maxOutputBytes) {
        stdoutBuf = Buffer.concat([stdoutBuf, chunk]).subarray(0, maxOutputBytes);
      }
      if (typeof onStdoutLine === 'function') {
        lineCarry += chunk.toString('utf8');
        let nlIdx;
        while ((nlIdx = lineCarry.indexOf('\n')) !== -1) {
          const line = lineCarry.slice(0, nlIdx).replace(/\r$/, '');
          lineCarry = lineCarry.slice(nlIdx + 1);
          if (line) {
            try { onStdoutLine(line); } catch {}
          }
        }
      }
    });
    proc.stderr.on('data', (chunk) => {
      if (stderrBuf.length < MAX_OUTPUT_BYTES) {
        stderrBuf = Buffer.concat([stderrBuf, chunk]).subarray(0, MAX_OUTPUT_BYTES);
      }
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: 1,
        stdout: stdoutBuf.toString('utf8'),
        stderr: err.code === 'ENOENT' ? `Runtime "${cmd}" is not installed on this server.` : (err.message || 'Execution error'),
        runtimeMs: Date.now() - start,
        timedOut: false
      });
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (typeof onStdoutLine === 'function' && lineCarry.trim()) {
        try { onStdoutLine(lineCarry.replace(/\r$/, '')); } catch {}
      }
      const runtimeMs = Date.now() - start;
      let stderrText = stderrBuf.toString('utf8');
      if (timedOut) {
        stderrText = `${stderrText ? `${stderrText}\n` : ''}Time Limit Exceeded (${timeoutMs}ms)`;
      }
      resolve({
        exitCode: timedOut ? 124 : (typeof code === 'number' ? code : 1),
        stdout: stdoutBuf.toString('utf8'),
        stderr: stderrText,
        runtimeMs,
        timedOut
      });
    });

    if (proc.stdin) {
      proc.stdin.on('error', () => {});
      if (stdin !== undefined && stdin !== null) {
        try {
          proc.stdin.write(String(stdin));
        } catch {}
      }
      try {
        proc.stdin.end();
      } catch {}
    }
  });

/**
 * Optional remote Piston execution engine for cloud deployments without local compilers.
 */
const executeViaRemotePiston = async ({ language, files, stdin = '', timeoutMs = 5000 }) => {
  const pistonUrl = String(process.env.PISTON_API_URL || '').trim().replace(/\/$/, '');
  if (!pistonUrl) return null;

  const langMap = {
    python: { language: 'python', version: '*' },
    cpp: { language: 'c++', version: '*' },
    c: { language: 'c', version: '*' },
    java: { language: 'java', version: '*' },
    javascript: { language: 'javascript', version: '*' }
  };
  const cfg = langMap[language] || langMap.python;

  const start = Date.now();
  const resp = await fetch(`${pistonUrl}/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      language: cfg.language,
      version: cfg.version,
      files: files.map((f) => ({ name: f.filename, content: f.content })),
      stdin: String(stdin || ''),
      run_timeout: Math.min(MAX_TIMEOUT_MS, Math.max(1000, timeoutMs))
    })
  });

  if (!resp.ok) {
    throw new Error(`Remote compiler error (HTTP ${resp.status})`);
  }
  const data = await resp.json();
  if (data.compile && data.compile.code !== 0) {
    return {
      compiled: false,
      compileError: data.compile.stderr || data.compile.output || 'Compilation failed',
      exitCode: data.compile.code || 1,
      stdout: data.compile.stdout || '',
      stderr: data.compile.stderr || '',
      runtimeMs: Date.now() - start,
      timedOut: false,
      engine: 'piston'
    };
  }
  const run = data.run || {};
  return {
    compiled: true,
    compileError: '',
    exitCode: typeof run.code === 'number' ? run.code : 0,
    stdout: run.stdout || '',
    stderr: run.stderr || '',
    runtimeMs: Date.now() - start,
    timedOut: run.signal === 'SIGKILL',
    engine: 'piston'
  };
};

const prepareWandboxJavaMain = (code = '', classNameHint = 'Main') => {
  // Wandbox compiles main file as prog.java, so top-level `public class Main` fails unless `public` is dropped on the main class
  let cleaned = String(code || '').replace(/^\s*package\s+[a-zA-Z0-9_.]+\s*;\s*/gm, '');
  const escaped = classNameHint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  cleaned = cleaned.replace(
    new RegExp(`\\bpublic\\s+((?:(?:final|abstract)\\s+)?class\\s+${escaped}\\b)`),
    '$1'
  );
  // Fallback if any other top-level public class exists in main buffer
  cleaned = cleaned.replace(/\bpublic\s+((?:final\s+|abstract\s+)?class\s+)/, '$1');
  return cleaned;
};

const isCloudSandboxInfraError = (msg = '') =>
  /oci runtime error|crun:|runc:|clone:|resource temporarily unavailable|cannot allocate memory|unable to create|box failed|internal error/i.test(String(msg || ''));

const executeSingleCaseViaWandbox = async ({ language, files, entryFile, stdin = '', timeoutMs = 5000 }) => {
  const compilerMap = {
    java: 'openjdk-jdk-21+35',
    python: 'cpython-3.12.7',
    javascript: 'nodejs-20.17.0',
    cpp: 'gcc-head',
    c: 'gcc-head-c'
  };
  const compiler = compilerMap[language];
  if (!compiler) return null;

  const entry = pickEntryFile(files, language, entryFile);
  const entryObj = files.find((f) => f.filename === entry) || files[0];
  const extras = files.filter((f) => f.filename !== entryObj.filename);
  const mainClassHint = entryObj.filename.replace(/\.java$/i, '');

  const payload = {
    compiler,
    code: language === 'java' ? prepareWandboxJavaMain(entryObj.content, mainClassHint) : entryObj.content,
    stdin: String(stdin || ''),
    'compiler-option-raw': language === 'cpp' ? '-std=c++17\n-O2' : '',
    codes: extras.map((f) => ({ file: f.filename, code: f.content }))
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const start = Date.now();
    const resp = await fetch('https://wandbox.org/api/compile.json', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(Math.max(CLOUD_TIMEOUT_MS, timeoutMs + 5000))
    });
    if (!resp.ok) {
      throw new Error(`Wandbox compiler HTTP ${resp.status}`);
    }
    const data = await resp.json();
    const rawCompilerErr = String(data.compiler_error || data.compiler_message || '').trim();
    const compilerErr = rawCompilerErr.replace(/\bprog\.java\b/g, entryObj.filename);
    const progErr = String(data.program_error || '').trim();

    // OCI/crun sandbox failures are transient server issues, NOT student compilation errors
    if (isCloudSandboxInfraError(compilerErr) || isCloudSandboxInfraError(progErr)) {
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 450));
        continue;
      }
      throw new Error(compilerErr || progErr || 'Wandbox OCI sandbox temporarily unavailable');
    }

    const exitStatus = Number(data.status ?? 0);
    const hasOutputOrRuntime = Boolean(data.program_output || data.program_error || data.program_message);

    if (compilerErr && !hasOutputOrRuntime && exitStatus !== 0) {
      return {
        compiled: false,
        compileError: compilerErr,
        exitCode: exitStatus || 1,
        stdout: '',
        stderr: '',
        runtimeMs: Date.now() - start,
        timedOut: false,
        engine: 'wandbox'
      };
    }

    return {
      compiled: true,
      compileError: '',
      exitCode: exitStatus,
      stdout: String(data.program_output || ''),
      stderr: String(data.program_error || ''),
      runtimeMs: Date.now() - start,
      timedOut: String(data.signal || '').toUpperCase().includes('KILL'),
      engine: 'wandbox'
    };
  }
  throw new Error('Wandbox compiler unavailable');
};

/**
 * Replaces an identifier outside string/char literals and comments so renaming `Main`
 * in merged Java compilation units never corrupts string output like "Main".
 */
const replaceIdentifierOutsideLiterals = (source = '', targetIdent = 'Main', replacement = '__SSMSStudentMain') =>
  String(source || '').replace(
    new RegExp(`"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|//[^\\n]*|/\\*[\\s\\S]*?\\*/|\\b${targetIdent}\\b`, 'g'),
    (token) => (token === targetIdent ? replacement : token)
  );

const JAVA_STDLIB_IMPORT_RULES = [
  { pkg: 'java.util.*', importedRe: /\bimport\s+java\.util\.\*/, symbolRe: /\b(?:Scanner|List|ArrayList|LinkedList|Map|HashMap|TreeMap|LinkedHashMap|Set|HashSet|TreeSet|LinkedHashSet|Queue|Deque|ArrayDeque|PriorityQueue|Stack|Arrays|Collections|StringTokenizer|Comparator|Objects|Optional|Iterator|BitSet|Random)\b/ },
  { pkg: 'java.io.*', importedRe: /\bimport\s+java\.io\.\*/, symbolRe: /\b(?:BufferedReader|InputStreamReader|PrintWriter|IOException|StringReader)\b/ },
  { pkg: 'java.math.*', importedRe: /\bimport\s+java\.math\.\*/, symbolRe: /\b(?:BigInteger|BigDecimal|RoundingMode)\b/ },
  { pkg: 'java.util.stream.*', importedRe: /\bimport\s+java\.util\.stream\.\*/, symbolRe: /\b(?:Collectors|IntStream|LongStream|DoubleStream|Stream)\b/ },
  { pkg: 'java.util.regex.*', importedRe: /\bimport\s+java\.util\.regex\.\*/, symbolRe: /\b(?:Pattern|Matcher)\b/ }
];

/**
 * Adds missing standard-library wildcard imports (e.g. `java.util.*`, `java.math.*`, `java.util.stream.*`)
 * when student code uses inbuilt collections, non-primitives (`BigInteger`), or streams without importing them.
 */
const ensureStandardJavaImports = (source = '') => {
  const code = String(source || '');
  const declaredNames = new Set(
    [...code.matchAll(/\b(?:class|interface|enum|record)\s+([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1])
  );
  const missingImports = [];
  for (const rule of JAVA_STDLIB_IMPORT_RULES) {
    if (rule.importedRe.test(code)) continue;
    const match = code.match(rule.symbolRe);
    if (match && !declaredNames.has(match[0])) {
      missingImports.push(`import ${rule.pkg};`);
    }
  }
  if (missingImports.length === 0) return code;
  const pkgMatch = code.match(/^(\s*package\s+[a-zA-Z0-9_.]+\s*;\s*\r?\n?)/);
  if (pkgMatch) {
    return `${pkgMatch[1]}${missingImports.join('\n')}\n${code.slice(pkgMatch[1].length)}`;
  }
  return `${missingImports.join('\n')}\n${code}`;
};

/**
 * Merges the Java batch driver and all workspace `.java` files into one single-unit Java source
 * so cloud sandboxes (Judge0 & Wandbox) compile student code + driver together in one pass.
 */
const buildMergedJavaBatchSource = ({ files = [], entryFile = '', publicDriverClass = true } = {}) => {
  const originalClass = resolveJavaMainClassName(files, entryFile);
  const rewritesMain = originalClass === 'Main' || files.some((f) => /\bclass\s+Main\b/.test(String(f?.content || '')));
  const targetClass = originalClass === 'Main' ? '__SSMSStudentMain' : originalClass;

  const driverSource = JAVA_BATCH_DRIVER_SOURCE
    .replace('class __SSMSBatchDriver {', publicDriverClass ? 'public class Main {' : 'class Main {')
    .replace(/__SSMSBatchDriver\.class/g, 'Main.class');

  const importSet = new Set();
  const extractImports = (srcText) => {
    const kept = [];
    const lines = String(srcText || '').split(/\r?\n/);
    for (const line of lines) {
      const importMatches = line.match(/\bimport\s+(?:static\s+)?[a-zA-Z0-9_.*]+\s*;/g);
      if (importMatches && /^\s*(?:import\s+(?:static\s+)?[a-zA-Z0-9_.*]+\s*;\s*)+$/.test(line)) {
        importMatches.forEach((imp) => importSet.add(imp.trim()));
      } else {
        kept.push(line);
      }
    }
    return kept.join('\n');
  };

  const driverBody = extractImports(driverSource);

  const studentBodyBlocks = [];
  for (const f of files) {
    if (!/\.java$/i.test(String(f?.filename || ''))) continue;
    let body = ensureStandardJavaImports(String(f.content || ''))
      .replace(/^\s*package\s+[a-zA-Z0-9_.]+\s*;\s*/gm, '');
    body = extractImports(body);
    body = body.replace(
      /\bpublic\s+((?:(?:final|abstract|sealed|non-sealed)\s+)?(?:class|interface|enum|record)\s+)/g,
      '$1'
    );
    if (rewritesMain) {
      body = replaceIdentifierOutsideLiterals(body, 'Main', '__SSMSStudentMain');
    }
    studentBodyBlocks.push(body);
  }

  const mergedSource = [
    Array.from(importSet).join('\n'),
    driverBody,
    ...studentBodyBlocks
  ]
    .filter(Boolean)
    .join('\n');

  return { mergedSource, targetClass, originalClass };
};

const sanitizeBatchCompileError = (rawErr = '', targetClass = 'Main', originalClass = 'Main') => {
  let cleaned = String(rawErr || '')
    .replace(/\bprog\.java\b/g, 'Main.java')
    .replace(/Main\.java:.*__SSMSBatchDriver[^\n]*\n?/g, '')
    .replace(/\b__SSMSBatchDriver\b/g, originalClass);
  if (targetClass && originalClass && targetClass !== originalClass) {
    cleaned = cleaned.replace(new RegExp(`\\b${targetClass}\\b`, 'g'), originalClass);
  }
  return cleaned.trim();
};

const executeBatchViaJudge0JavaDriver = async ({
  files,
  entryFile,
  testCases = [],
  timeLimitMs = 5000,
  baseUrl
}) => {
  const { mergedSource, targetClass, originalClass } = buildMergedJavaBatchSource({
    files,
    entryFile,
    publicDriverClass: true
  });
  const chunkSize = Math.min(40, MAX_CASES_PER_CLOUD_BATCH);
  const results = [];
  let passedCount = 0;
  let totalRuntimeMs = 0;

  for (let startOffset = 0; startOffset < testCases.length; startOffset += chunkSize) {
    const slice = testCases.slice(startOffset, startOffset + chunkSize);
    const stdinPayload = buildJavaBatchStdinPayload(targetClass, timeLimitMs, slice);
    const cpuLimit = Math.min(15, Math.max(5, Math.ceil(slice.length * 0.25 + 4)));
    const t0 = Date.now();

    const createResp = await fetch(`${baseUrl}/submissions?base64_encoded=false`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_code: mergedSource,
        language_id: 91,
        stdin: stdinPayload,
        cpu_time_limit: cpuLimit,
        wall_time_limit: Math.min(20, cpuLimit + 5)
      }),
      signal: AbortSignal.timeout(Math.max(CLOUD_TIMEOUT_MS, timeLimitMs + 10000))
    });
    if (!createResp.ok) {
      throw new Error(`Judge0 driver create HTTP ${createResp.status}`);
    }
    const created = await createResp.json();
    const token = created?.token;
    if (!token) {
      throw new Error('Judge0 did not return submission token.');
    }

    let data = null;
    for (let poll = 0; poll < 36; poll += 1) {
      await new Promise((r) => setTimeout(r, poll === 0 ? 700 : 550));
      const pollResp = await fetch(
        `${baseUrl}/submissions/${encodeURIComponent(token)}?base64_encoded=false`,
        { signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS) }
      );
      if (!pollResp.ok) {
        throw new Error(`Judge0 driver poll HTTP ${pollResp.status}`);
      }
      const item = await pollResp.json();
      if (Number(item?.status?.id || 0) > 2) {
        data = item;
        break;
      }
    }

    if (!data) {
      throw new Error('Judge0 batch execution timed out.');
    }

    const statusId = Number(data?.status?.id || 0);
    const compileOut = String(data.compile_output || data.message || '');
    if (statusId >= 13 || isCloudSandboxInfraError(compileOut) || isCloudSandboxInfraError(data.stderr)) {
      throw new Error(compileOut || data?.status?.description || 'Judge0 internal sandbox error');
    }

    if (statusId === 6) {
      return {
        compiled: false,
        compileError: sanitizeBatchCompileError(compileOut, targetClass, originalClass) || 'Compilation failed',
        engine: 'judge0',
        passedCount: 0,
        totalCount: testCases.length,
        totalRuntimeMs: Date.now() - t0,
        peakMemoryKb: 0,
        results: []
      };
    }

    const parsedMap = parseJavaBatchOutput(data.stdout || '', slice, startOffset, timeLimitMs);
    if (parsedMap.size < slice.length) {
      const filled = fillIncompleteJavaBatchSlice({
        parsedMap,
        slice,
        startOffset,
        timeLimitMs,
        rawErr: data.stderr || data?.status?.description || ''
      });
      if (!filled) {
        throw new Error('Judge0 driver returned partial output; falling back.');
      }
    }
    for (let i = 0; i < slice.length; i += 1) {
      const row = parsedMap.get(i);
      if (row.passed) passedCount += 1;
      totalRuntimeMs += row.runtimeMs || 0;
      results.push(row);
    }
  }

  return {
    compiled: true,
    compileError: '',
    engine: 'judge0',
    passedCount,
    totalCount: testCases.length,
    totalRuntimeMs,
    peakMemoryKb: 0,
    results
  };
};

const executeBatchViaJudge0 = async ({ language, files, entryFile, testCases = [], timeLimitMs = 5000 }) => {
  if (!Array.isArray(files) || files.length === 0) return null;
  const baseUrl = String(process.env.JUDGE0_API_URL || 'https://ce.judge0.com').trim().replace(/\/$/, '');

  // Compile & execute multi-case Java in ONE Judge0 submission instead of N separate compiles
  if (language === 'java' && testCases.length > 1) {
    return executeBatchViaJudge0JavaDriver({ files, entryFile, testCases, timeLimitMs, baseUrl });
  }

  if (files.length !== 1) return null;
  const langIdMap = {
    java: 91,       // Java (JDK 17.0.6)
    python: 71,     // Python (3.8.1)
    javascript: 93, // JavaScript (Node.js 18.15.0)
    cpp: 54,        // C++ (GCC 9.2.0)
    c: 50           // C (GCC 9.2.0)
  };
  const languageId = langIdMap[language];
  if (!languageId) return null;

  const entryObj = files.find((f) => f.filename === entryFile) || files[0];
  const cpuLimit = Math.min(10, Math.max(2, Math.ceil((Number(timeoutMsOrDefault(timeLimitMs)) || 5000) / 1000)));

  const results = [];
  let passedCount = 0;
  let totalRuntimeMs = 0;

  // Chunk into batches of up to 20 submissions so even 10-20 test cases finish in 1 round-trip
  const chunkSize = 20;
  for (let startIdx = 0; startIdx < testCases.length; startIdx += chunkSize) {
    const slice = testCases.slice(startIdx, startIdx + chunkSize);
    const submissionsPayload = slice.map((tc) => ({
      source_code: entryObj.content,
      language_id: languageId,
      stdin: tc._execStdin !== undefined ? tc._execStdin : String(tc.input || ''),
      cpu_time_limit: cpuLimit
    }));

    const t0 = Date.now();
    const createResp = await fetch(`${baseUrl}/submissions/batch?base64_encoded=false`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ submissions: submissionsPayload }),
      signal: AbortSignal.timeout(Math.max(CLOUD_TIMEOUT_MS, timeLimitMs + 7000))
    });
    if (!createResp.ok) {
      throw new Error(`Judge0 batch create HTTP ${createResp.status}`);
    }
    const created = await createResp.json();
    const tokens = Array.isArray(created) ? created.map((c) => c?.token).filter(Boolean) : [];
    if (tokens.length !== slice.length) {
      throw new Error('Judge0 batch did not return expected tokens.');
    }

    let finalItems = null;
    for (let poll = 0; poll < 34; poll += 1) {
      await new Promise((r) => setTimeout(r, poll === 0 ? 600 : 550));
      const pollResp = await fetch(
        `${baseUrl}/submissions/batch?tokens=${encodeURIComponent(tokens.join(','))}&base64_encoded=false`,
        { signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS) }
      );
      if (!pollResp.ok) {
        throw new Error(`Judge0 batch poll HTTP ${pollResp.status}`);
      }
      const pollData = await pollResp.json();
      const items = Array.isArray(pollData?.submissions) ? pollData.submissions : [];
      if (items.length === slice.length && items.every((it) => Number(it?.status?.id || 0) > 2)) {
        finalItems = items;
        break;
      }
    }

    if (!finalItems) {
      throw new Error('Judge0 batch execution timed out.');
    }

    for (let j = 0; j < slice.length; j += 1) {
      const tc = slice[j];
      const data = finalItems[j] || {};
      const statusId = Number(data?.status?.id || 0);
      const compileOut = String(data.compile_output || data.message || '');

      if (statusId >= 13 || isCloudSandboxInfraError(compileOut) || isCloudSandboxInfraError(data.stderr)) {
        throw new Error(compileOut || data?.status?.description || 'Judge0 internal sandbox error');
      }

      if (statusId === 6) {
        return {
          compiled: false,
          compileError: compileOut || 'Compilation failed',
          engine: 'judge0',
          passedCount: 0,
          totalCount: testCases.length,
          totalRuntimeMs: Date.now() - t0,
          peakMemoryKb: 0,
          results: []
        };
      }

      const timedOut = statusId === 5;
      const isSuccess = statusId === 3;
      const stdout = String(data.stdout || '');
      const stderr = timedOut ? `Time Limit Exceeded (${timeLimitMs}ms)` : String(data.stderr || data.message || '');
      const runtimeMs = data.time ? Math.round(Number(data.time) * 1000) : Math.round((Date.now() - t0) / slice.length);
      const actualNorm = normalizeOutput(stdout);
      const expectedNorm = normalizeOutput(tc.expectedOutput);
      const passed = isSuccess && actualNorm === expectedNorm;
      if (passed) passedCount += 1;
      totalRuntimeMs += runtimeMs;

      results.push({
        index: startIdx + j + 1,
        isSample: tc.isSample !== false,
        input: tc.input || '',
        expectedOutput: tc.expectedOutput || '',
        actualOutput: stdout,
        stderr,
        exitCode: isSuccess ? 0 : (statusId || 1),
        runtimeMs,
        passed,
        status: timedOut
          ? 'Time Limit Exceeded'
          : !isSuccess
            ? 'Runtime Error'
            : passed
              ? 'Accepted'
              : 'Wrong Answer'
      });
    }
  }

  return {
    compiled: true,
    compileError: '',
    engine: 'judge0',
    passedCount,
    totalCount: testCases.length,
    totalRuntimeMs,
    peakMemoryKb: 0,
    results
  };
};

function timeoutMsOrDefault(val) {
  return Number(val) > 0 ? Number(val) : 5000;
}

const resolveJavaMainClassName = (files = [], entryFile = '') => {
  const entry = pickEntryFile(files, 'java', entryFile);
  const mainFile = files.find((f) => /public\s+static\s+void\s+main\s*\(/.test(f.content) && /\.java$/i.test(f.filename));
  const targetFile = mainFile || files.find((f) => f.filename === entry) || files[0];
  let mainClass = (targetFile?.filename || 'Main.java').replace(/\.java$/i, '');
  if (targetFile?.content) {
    const beforeMain = targetFile.content.split(/public\s+static\s+void\s+main\s*\(/)[0] || '';
    const classMatches = [...beforeMain.matchAll(/(?:public\s+|final\s+|abstract\s+)*class\s+([A-Za-z_][A-Za-z0-9_]*)/g)];
    if (classMatches.length > 0) {
      mainClass = classMatches[classMatches.length - 1][1];
    }
  }
  return mainClass;
};

const JAVA_BATCH_DRIVER_SOURCE = `import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Paths;
import java.util.Base64;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

class __SSMSBatchDriver {
  static final class BoundedByteArrayOutputStream extends ByteArrayOutputStream {
    private final int maxBytes;
    BoundedByteArrayOutputStream(int maxBytes) { this.maxBytes = maxBytes; }
    @Override
    public synchronized void write(int b) {
      if (count < maxBytes) super.write(b);
    }
    @Override
    public synchronized void write(byte[] b, int off, int len) {
      int allowed = Math.min(len, maxBytes - count);
      if (allowed > 0) super.write(b, off, allowed);
    }
  }

  public static void main(String[] args) throws Exception {
    InputStream origIn = System.in;
    PrintStream origOut = System.out;
    PrintStream origErr = System.err;
    BufferedReader br = new BufferedReader(new InputStreamReader(origIn, StandardCharsets.UTF_8));
    String header = br.readLine();
    if (header == null || header.trim().isEmpty()) return;
    String[] parts = header.trim().split("\\\\s+");
    String entryClass = parts[0];
    long timeoutMs = parts.length > 1 ? Math.max(500L, Long.parseLong(parts[1])) : 5000L;
    int total = parts.length > 2 ? Integer.parseInt(parts[2]) : 0;

    int stuckTimeouts = 0;
    URL cpUrl = Paths.get(".").toAbsolutePath().normalize().toUri().toURL();
    try {
      java.security.CodeSource cs = __SSMSBatchDriver.class.getProtectionDomain().getCodeSource();
      if (cs != null && cs.getLocation() != null && "file".equalsIgnoreCase(cs.getLocation().getProtocol())) {
        cpUrl = cs.getLocation();
      }
    } catch (Throwable ignored) {}

    for (int i = 0; i < total; i++) {
      String b64In = br.readLine();
      if (b64In == null) break;
      byte[] inBytes = "-".equals(b64In.trim())
        ? new byte[0]
        : Base64.getDecoder().decode(b64In.trim());

      BoundedByteArrayOutputStream outBuf = new BoundedByteArrayOutputStream(65536);
      BoundedByteArrayOutputStream errBuf = new BoundedByteArrayOutputStream(32768);
      int exitCode = 0;
      boolean timedOut = false;
      long t0 = System.nanoTime();

      URLClassLoader isolatedLoader = null;
      ExecutorService exec = null;
      try {
        System.setIn(new ByteArrayInputStream(inBytes));
        System.setOut(new PrintStream(outBuf, true, "UTF-8"));
        System.setErr(new PrintStream(errBuf, true, "UTF-8"));

        Class<?> cls;
        try {
          isolatedLoader = new URLClassLoader(new URL[] { cpUrl }, ClassLoader.getPlatformClassLoader());
          cls = Class.forName(entryClass, true, isolatedLoader);
        } catch (Throwable loaderErr) {
          cls = Class.forName(entryClass);
        }
        final Method mainMethod = cls.getMethod("main", String[].class);
        mainMethod.setAccessible(true);

        exec = Executors.newSingleThreadExecutor(r -> {
          Thread th = new Thread(r, "ssms-case-" + total);
          th.setDaemon(true);
          return th;
        });

        Future<Void> fut = exec.submit(new Callable<Void>() {
          @Override
          public Void call() throws Exception {
            mainMethod.invoke(null, (Object) new String[0]);
            return null;
          }
        });

        fut.get(timeoutMs, TimeUnit.MILLISECONDS);
      } catch (TimeoutException te) {
        timedOut = true;
        exitCode = 124;
        if (exec != null) exec.shutdownNow();
        stuckTimeouts++;
      } catch (Throwable t) {
        exitCode = 1;
        Throwable cause = t;
        while ((cause instanceof java.util.concurrent.ExecutionException || cause instanceof InvocationTargetException) && cause.getCause() != null) {
          cause = cause.getCause();
        }
        if (cause != null) {
          PrintStream ps = new PrintStream(errBuf, true, "UTF-8");
          cause.printStackTrace(ps);
          ps.flush();
        }
      } finally {
        System.setIn(origIn);
        System.setOut(origOut);
        System.setErr(origErr);
        if (exec != null) {
          exec.shutdownNow();
          try { exec.awaitTermination(50, TimeUnit.MILLISECONDS); } catch (InterruptedException ignored) {}
        }
        if (isolatedLoader != null) {
          try { isolatedLoader.close(); } catch (Exception ignored) {}
        }
      }

      long elapsedMs = Math.max(0L, (System.nanoTime() - t0) / 1000000L);
      String b64Out = Base64.getEncoder().encodeToString(outBuf.toByteArray());
      String b64Err = Base64.getEncoder().encodeToString(errBuf.toByteArray());
      origOut.println("__SSMS_CASE__|" + i + "|" + exitCode + "|" + (timedOut ? 1 : 0) + "|" + elapsedMs + "|" + b64Out + "|" + b64Err);
      origOut.flush();
      if (stuckTimeouts >= 2) {
        String b64Tle = Base64.getEncoder().encodeToString(("Time Limit Exceeded (" + timeoutMs + "ms)").getBytes(StandardCharsets.UTF_8));
        for (int rem = i + 1; rem < total; rem++) {
          origOut.println("__SSMS_CASE__|" + rem + "|124|1|" + timeoutMs + "||" + b64Tle);
        }
        origOut.flush();
        break;
      }
    }
    System.exit(0);
  }
}
`;

const buildJavaBatchStdinPayload = (entryClass, timeLimitMs, testCases = []) => {
  const safeTimeout = Math.min(MAX_TIMEOUT_MS, Math.max(500, Number(timeLimitMs) || 5000));
  const lines = [`${entryClass} ${safeTimeout} ${testCases.length}`];
  for (const tc of testCases) {
    const raw = String(tc?._execStdin !== undefined ? tc._execStdin : (tc?.input ?? ''));
    lines.push(raw.length === 0 ? '-' : Buffer.from(raw, 'utf8').toString('base64'));
  }
  return `${lines.join('\n')}\n`;
};

const parseJavaBatchLine = (line = '', testCases = [], startOffset = 0, timeLimitMs = 5000) => {
  if (!line || !line.startsWith('__SSMS_CASE__|')) return null;
  const parts = line.split('|');
  if (parts.length < 7) return null;
  const idx = Number(parts[1]);
  if (!Number.isInteger(idx) || idx < 0 || idx >= testCases.length) return null;
  const exitCode = Number(parts[2]) || 0;
  const timedOut = parts[3] === '1';
  const runtimeMs = Number(parts[4]) || 0;
  const actualOutput = parts[5] ? Buffer.from(parts[5], 'base64').toString('utf8') : '';
  let stderr = parts[6] ? Buffer.from(parts[6], 'base64').toString('utf8') : '';
  if (timedOut && !stderr) {
    stderr = `Time Limit Exceeded (${timeLimitMs}ms)`;
  }
  const tc = testCases[idx];
  const actualNorm = normalizeOutput(actualOutput);
  const expectedNorm = normalizeOutput(tc.expectedOutput);
  const passed = !timedOut && exitCode === 0 && actualNorm === expectedNorm;

  return {
    localIdx: idx,
    row: {
      index: startOffset + idx + 1,
      isSample: tc.isSample !== false,
      input: tc.input || '',
      expectedOutput: tc.expectedOutput || '',
      actualOutput,
      stderr,
      exitCode,
      runtimeMs,
      passed,
      status: timedOut
        ? 'Time Limit Exceeded'
        : exitCode !== 0
          ? 'Runtime Error'
          : passed
            ? 'Accepted'
            : 'Wrong Answer'
    }
  };
};

const parseJavaBatchOutput = (stdoutText = '', testCases = [], startOffset = 0, timeLimitMs = 5000) => {
  const parsedMap = new Map();
  const lines = String(stdoutText || '').split(/\r?\n/);
  for (const line of lines) {
    const parsed = parseJavaBatchLine(line, testCases, startOffset, timeLimitMs);
    if (parsed) {
      parsedMap.set(parsed.localIdx, parsed.row);
    }
  }
  return parsedMap;
};

/**
 * When a Java batch run terminates mid-slice because student code looped infinitely,
 * called System.exit(), or overflowed heap/stack, synthesize the remaining unreached rows
 * cleanly as Time Limit Exceeded / Runtime Error instead of failing as a server error.
 */
const fillIncompleteJavaBatchSlice = ({
  parsedMap,
  slice = [],
  startOffset = 0,
  timeLimitMs = 5000,
  rawErr = ''
}) => {
  if (!parsedMap || parsedMap.size === 0) return false;
  if (isCloudSandboxInfraError(rawErr)) return false;

  const parsedRows = Array.from(parsedMap.values());
  const hasTimedOutRow = parsedRows.some((r) => r && r.status === 'Time Limit Exceeded');
  const hasRuntimeErrRow = parsedRows.some((r) => r && (r.status === 'Runtime Error' || Number(r.exitCode) !== 0));
  const studentCrashHint = /OutOfMemoryError|StackOverflowError|Exception in thread/i.test(String(rawErr || ''));

  if (!hasTimedOutRow && !hasRuntimeErrRow && !studentCrashHint && parsedMap.size < slice.length) {
    return false;
  }

  const fallbackStatus = hasTimedOutRow ? 'Time Limit Exceeded' : 'Runtime Error';
  const fallbackErr = hasTimedOutRow
    ? `Time Limit Exceeded (${timeLimitMs}ms)`
    : (String(rawErr || '').trim() || 'Execution stopped early due to runtime error or infinite loop');

  for (let i = 0; i < slice.length; i += 1) {
    if (!parsedMap.has(i)) {
      const tc = slice[i] || {};
      parsedMap.set(i, {
        index: startOffset + i + 1,
        isSample: tc.isSample !== false,
        input: tc.input || '',
        expectedOutput: tc.expectedOutput || '',
        actualOutput: '',
        stderr: fallbackErr,
        exitCode: hasTimedOutRow ? 124 : 1,
        runtimeMs: hasTimedOutRow ? Number(timeLimitMs) || 5000 : 0,
        passed: false,
        status: fallbackStatus
      });
    }
  }
  return true;
};

const executeBatchViaWandboxJava = async ({ files, entryFile, testCases = [], timeLimitMs = 5000 }) => {
  const { mergedSource, targetClass, originalClass } = buildMergedJavaBatchSource({
    files,
    entryFile,
    publicDriverClass: false
  });

  const results = [];
  let passedCount = 0;
  let totalRuntimeMs = 0;
  const chunkSize = Math.min(40, MAX_CASES_PER_CLOUD_BATCH);

  for (let startOffset = 0; startOffset < testCases.length; startOffset += chunkSize) {
    const slice = testCases.slice(startOffset, startOffset + chunkSize);
    const payload = {
      compiler: 'openjdk-jdk-21+35',
      code: mergedSource,
      stdin: buildJavaBatchStdinPayload(targetClass, timeLimitMs, slice)
    };

    let data = null;
    const maxAttempts = 4;
    let lastAttemptErr = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const batchTimeout = Math.min(45000, Math.max(CLOUD_TIMEOUT_MS, slice.length * 1000 + 10000));
        const resp = await fetch('https://wandbox.org/api/compile.json', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(batchTimeout)
        });
        if (!resp.ok) {
          const isRetryableHttp = resp.status === 429 || resp.status === 502 || resp.status === 503 || resp.status === 504;
          const httpErr = new Error(`Wandbox compiler HTTP ${resp.status}`);
          if (isRetryableHttp && attempt < maxAttempts - 1) {
            lastAttemptErr = httpErr;
            const retryAfterHeader = Number(resp.headers?.get?.('retry-after'));
            const waitMs = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
              ? Math.min(6000, retryAfterHeader * 1000)
              : (900 * (attempt + 1) + Math.floor(Math.random() * 400));
            await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }
          throw httpErr;
        }
        data = await resp.json();
        const rawCompilerErr = String(data.compiler_error || data.compiler_message || '').trim();
        const progErr = String(data.program_error || '').trim();
        if (isCloudSandboxInfraError(rawCompilerErr) || isCloudSandboxInfraError(progErr)) {
          const ociErr = new Error(rawCompilerErr || progErr || 'Wandbox OCI sandbox temporarily unavailable');
          if (attempt < maxAttempts - 1) {
            lastAttemptErr = ociErr;
            await new Promise((r) => setTimeout(r, 900 * (attempt + 1) + Math.floor(Math.random() * 450)));
            continue;
          }
          throw ociErr;
        }
        lastAttemptErr = null;
        break;
      } catch (reqErr) {
        const msg = String(reqErr?.message || '');
        const isTransient =
          /timeout|aborted|429|502|503|504|ECONNRESET|fetch failed|OCI runtime|Resource temporarily unavailable/i.test(msg);
        lastAttemptErr = reqErr;
        if (isTransient && attempt < maxAttempts - 1) {
          await new Promise((r) => setTimeout(r, 900 * (attempt + 1) + Math.floor(Math.random() * 450)));
          continue;
        }
        throw reqErr;
      }
    }
    if (!data && lastAttemptErr) throw lastAttemptErr;

    const rawCompilerErr = String(data?.compiler_error || data?.compiler_message || '').trim();
    const cleanedErr = sanitizeBatchCompileError(rawCompilerErr, targetClass, originalClass);
    const parsedMap = parseJavaBatchOutput(data?.program_output || '', slice, startOffset, timeLimitMs);

    if (cleanedErr && parsedMap.size === 0 && Number(data?.status ?? 0) !== 0) {
      return {
        compiled: false,
        compileError: cleanedErr,
        engine: 'wandbox',
        passedCount: 0,
        totalCount: testCases.length,
        totalRuntimeMs: 0,
        peakMemoryKb: 0,
        results: []
      };
    }

    if (parsedMap.size < slice.length) {
      const filled = fillIncompleteJavaBatchSlice({
        parsedMap,
        slice,
        startOffset,
        timeLimitMs,
        rawErr: String(data?.program_error || data?.compiler_error || '')
      });
      if (!filled) {
        throw new Error('Batch runner returned partial cloud output; falling back to isolated runner.');
      }
    }

    for (let i = 0; i < slice.length; i += 1) {
      const row = parsedMap.get(i);
      if (row.passed) passedCount += 1;
      totalRuntimeMs += row.runtimeMs || 0;
      results.push(row);
    }
  }

  return {
    compiled: true,
    compileError: '',
    engine: 'wandbox',
    passedCount,
    totalCount: testCases.length,
    totalRuntimeMs,
    peakMemoryKb: 0,
    results
  };
};

const executeViaCloudFallback = async ({ language, files, entryFile, testCases = [], timeLimitMs = 5000 }) => {
  let lastErr = null;

  // 1. Primary cloud engine: Judge0 CE Batch (supports single-file all langs + multi-file merged Java batch)
  if (Array.isArray(files) && (files.length === 1 || language === 'java')) {
    try {
      const j0Res = await executeBatchViaJudge0({ language, files, entryFile, testCases, timeLimitMs });
      if (j0Res) return j0Res;
    } catch (err) {
      lastErr = err;
    }
  }

  // 2. High-capacity Wandbox Java single-compile batch mode (runs up to 50 cases per HTTP call in ~2s)
  if (testCases.length === 0) {
    return {
      compiled: true,
      compileError: '',
      engine: 'wandbox',
      passedCount: 0,
      totalCount: 0,
      totalRuntimeMs: 0,
      peakMemoryKb: 0,
      results: []
    };
  }

  if (language === 'java' && testCases.length > 1) {
    try {
      return await executeBatchViaWandboxJava({ files, entryFile, testCases, timeLimitMs });
    } catch (batchErr) {
      lastErr = batchErr;
      // For >6 cases, failing back to 30+ individual Wandbox calls triggers 429/timeouts; propagate cloud infra error cleanly
      if (testCases.length > 6 || isCloudSandboxInfraError(batchErr?.message)) {
        throw new Error(
          `No local ${language} compiler is installed on this server and cloud fallback failed (${batchErr?.message || 'network unavailable'}).`
        );
      }
    }
  }

  try {
    const first = await executeSingleCaseViaWandbox({
      language,
      files,
      entryFile,
      stdin: testCases[0]._execStdin !== undefined ? testCases[0]._execStdin : (testCases[0].input || ''),
      timeoutMs: timeLimitMs
    });
    if (!first.compiled) {
      return {
        compiled: false,
        compileError: first.compileError,
        engine: 'wandbox',
        passedCount: 0,
        totalCount: testCases.length,
        totalRuntimeMs: first.runtimeMs || 0,
        peakMemoryKb: 0,
        results: []
      };
    }

    const rawOutputs = new Array(testCases.length);
    rawOutputs[0] = first;
    for (let idx = 1; idx < testCases.length; idx += 2) {
      const pair = testCases.slice(idx, idx + 2);
      const settled = await Promise.all(
        pair.map((tc) =>
          executeSingleCaseViaWandbox({
            language,
            files,
            entryFile,
            stdin: tc._execStdin !== undefined ? tc._execStdin : (tc.input || ''),
            timeoutMs: timeLimitMs
          })
        )
      );
      settled.forEach((resItem, offset) => {
        rawOutputs[idx + offset] = resItem;
      });
    }

    let passedCount = 0;
    let totalRuntimeMs = 0;
    const results = testCases.map((tc, i) => {
      const r = rawOutputs[i];
      const actualNorm = normalizeOutput(r.stdout);
      const expectedNorm = normalizeOutput(tc.expectedOutput);
      const passed = r.exitCode === 0 && actualNorm === expectedNorm;
      if (passed) passedCount += 1;
      totalRuntimeMs += r.runtimeMs || 0;
      return {
        index: i + 1,
        isSample: tc.isSample !== false,
        input: tc.input || '',
        expectedOutput: tc.expectedOutput || '',
        actualOutput: r.stdout || '',
        stderr: r.stderr || '',
        exitCode: r.exitCode,
        runtimeMs: r.runtimeMs || 0,
        passed,
        status: r.timedOut
          ? 'Time Limit Exceeded'
          : r.exitCode !== 0
            ? 'Runtime Error'
            : passed
              ? 'Accepted'
              : 'Wrong Answer'
      };
    });

    return {
      compiled: true,
      compileError: '',
      engine: 'wandbox',
      passedCount,
      totalCount: testCases.length,
      totalRuntimeMs,
      peakMemoryKb: 0,
      results
    };
  } catch (err) {
    lastErr = err;
  }

  throw new Error(
    `No local ${language} compiler is installed on this server and cloud fallback failed (${lastErr?.message || 'network unavailable'}).`
  );
};

const writeWorkspaceToTempDir = async (files) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'srsms-ide-'));
  for (const f of files) {
    const outContent = /\.java$/i.test(String(f?.filename || ''))
      ? ensureStandardJavaImports(f.content)
      : f.content;
    await fs.writeFile(path.join(tmpDir, f.filename), outContent, 'utf8');
  }
  // Ensure competitive programming #include <bits/stdc++.h> works reliably everywhere (macOS clang & Linux g++)
  const bitsDir = path.join(tmpDir, 'bits');
  await fs.mkdir(bitsDir, { recursive: true });
  await fs.writeFile(path.join(bitsDir, 'stdc++.h'), BITS_STDC_SHIM, 'utf8');
  return tmpDir;
};

const pickEntryFile = (files, language, explicitEntry) => {
  if (explicitEntry) {
    const found = files.find((f) => f.filename === path.basename(explicitEntry));
    if (found) return found.filename;
  }
  const extMap = {
    python: '.py',
    cpp: '.cpp',
    c: '.c',
    java: '.java',
    javascript: '.js'
  };
  const ext = extMap[language] || '.py';
  return (files.find((f) => f.filename.endsWith(ext)) || files[0]).filename;
};

const prepareLocalExecution = async ({ tmpDir, files, language, entryFile, timeoutMs }) => {
  const entry = pickEntryFile(files, language, entryFile);

  if (language === 'python') {
    return { compiled: true, compileError: '', cmd: 'python3', args: [entry] };
  }
  if (language === 'javascript') {
    return { compiled: true, compileError: '', cmd: 'node', args: [entry] };
  }
  if (language === 'cpp') {
    const cppFiles = files.filter((f) => /\.(cpp|cc|cxx)$/i.test(f.filename)).map((f) => f.filename);
    const targets = cppFiles.length > 0 ? cppFiles : [entry];
    const comp = await runSpawnCommand(
      'g++',
      ['-std=c++17', '-O2', '-I.', ...targets, '-o', 'main.out'],
      { cwd: tmpDir, timeoutMs: Math.max(timeoutMs, 7000) }
    );
    if (comp.exitCode !== 0) {
      return { compiled: false, compileError: comp.stderr || comp.stdout || 'C++ compilation failed' };
    }
    return { compiled: true, compileError: '', cmd: path.join(tmpDir, 'main.out'), args: [] };
  }
  if (language === 'c') {
    const cFiles = files.filter((f) => /\.c$/i.test(f.filename)).map((f) => f.filename);
    const targets = cFiles.length > 0 ? cFiles : [entry];
    const comp = await runSpawnCommand(
      'gcc',
      ['-std=c11', '-O2', '-I.', ...targets, '-o', 'main.out', '-lm'],
      { cwd: tmpDir, timeoutMs: Math.max(timeoutMs, 7000) }
    );
    if (comp.exitCode !== 0) {
      return { compiled: false, compileError: comp.stderr || comp.stdout || 'C compilation failed' };
    }
    return { compiled: true, compileError: '', cmd: path.join(tmpDir, 'main.out'), args: [] };
  }
  if (language === 'java') {
    const javaFiles = files.filter((f) => /\.java$/i.test(f.filename)).map((f) => f.filename);
    const targets = javaFiles.length > 0 ? javaFiles : [entry];
    const comp = await runSpawnCommand(
      'javac',
      ['-encoding', 'UTF-8', ...targets],
      { cwd: tmpDir, timeoutMs: Math.max(timeoutMs, 7000) }
    );
    if (comp.exitCode !== 0) {
      return { compiled: false, compileError: comp.stderr || comp.stdout || 'Java compilation failed' };
    }
    const mainFile = files.find((f) => /public\s+static\s+void\s+main\s*\(/.test(f.content) && /\.java$/i.test(f.filename));
    let mainClass = (mainFile ? mainFile.filename : entry).replace(/\.java$/i, '');
    if (mainFile) {
      // Handle cases where a student declares non-public `class Solution { public static void main... }` inside Main.java
      const beforeMain = mainFile.content.split(/public\s+static\s+void\s+main\s*\(/)[0] || '';
      const classMatches = [...beforeMain.matchAll(/(?:public\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)/g)];
      if (classMatches.length > 0) {
        const declared = classMatches[classMatches.length - 1][1];
        const declaredExists = await fs.access(path.join(tmpDir, `${declared}.class`)).then(() => true).catch(() => false);
        if (declaredExists) mainClass = declared;
      }
    }
    return { compiled: true, compileError: '', cmd: 'java', args: ['-Xms16m', '-Xmx96m', '-XX:+UseSerialGC', '-cp', '.', mainClass] };
  }

  return { compiled: false, compileError: `Unsupported language "${language}"` };
};

/**
 * Runs cloud fallback execution cleanly in progressive waves when `onEvent` streaming is requested
 * (sample cases first -> small waves of ~10 cases = max ~3-4 HTTP calls for 30 cases),
 * emitting each test case result sequentially so the UI shows live 1-by-1 progress cleanly.
 */
const executeCloudWithStreamingWaves = async ({
  language,
  files,
  entryFile,
  testCases = [],
  timeLimitMs = 5000,
  onEvent = null
}) => {
  if (typeof onEvent !== 'function' || testCases.length <= 6) {
    const res = await executeViaCloudFallback({ language, files, entryFile, testCases, timeLimitMs });
    if (typeof onEvent === 'function' && res.compiled && Array.isArray(res.results)) {
      res.results.forEach((row, idx) => {
        onEvent({ type: 'case_result', completed: idx + 1, total: testCases.length, result: row });
      });
    }
    return res;
  }

  onEvent({ type: 'compiling', engine: 'cloud-sandbox', totalCount: testCases.length });

  const sampleIndices = [];
  const otherIndices = [];
  testCases.forEach((tc, i) => {
    if (tc?.isSample !== false && sampleIndices.length < 6) sampleIndices.push(i);
    else otherIndices.push(i);
  });

  const waveSlices = [];
  if (sampleIndices.length > 0) waveSlices.push(sampleIndices);
  const waveSize = language === 'java'
    ? Math.min(40, Math.max(10, MAX_CASES_PER_CLOUD_BATCH))
    : Math.max(6, MAX_CASES_PER_STREAM_WAVE);
  for (let i = 0; i < otherIndices.length; i += waveSize) {
    waveSlices.push(otherIndices.slice(i, i + waveSize));
  }

  const orderedResults = new Array(testCases.length);
  let completedCount = 0;
  let passedCount = 0;
  let totalRuntimeMs = 0;
  let finalEngine = 'wandbox';

  for (const idxList of waveSlices) {
    const sliceCases = idxList.map((origIdx) => testCases[origIdx]);
    const waveRes = await executeViaCloudFallback({
      language,
      files,
      entryFile,
      testCases: sliceCases,
      timeLimitMs
    });
    finalEngine = waveRes.engine || finalEngine;
    if (!waveRes.compiled) {
      return {
        compiled: false,
        compileError: waveRes.compileError,
        engine: finalEngine,
        passedCount: 0,
        totalCount: testCases.length,
        totalRuntimeMs: waveRes.totalRuntimeMs || 0,
        peakMemoryKb: 0,
        results: []
      };
    }

    const waveRows = Array.isArray(waveRes.results) ? waveRes.results : [];
    for (let j = 0; j < idxList.length; j += 1) {
      const origIdx = idxList[j];
      const baseRow = waveRows[j];
      if (!baseRow) continue;
      const mappedRow = { ...baseRow, index: origIdx + 1 };
      orderedResults[origIdx] = mappedRow;
      completedCount += 1;
      if (mappedRow.passed) passedCount += 1;
      totalRuntimeMs += mappedRow.runtimeMs || 0;
      onEvent({
        type: 'case_result',
        completed: completedCount,
        total: testCases.length,
        result: mappedRow
      });
    }
  }

  return {
    compiled: true,
    compileError: '',
    engine: finalEngine,
    passedCount,
    totalCount: testCases.length,
    totalRuntimeMs,
    peakMemoryKb: 0,
    results: orderedResults.filter(Boolean)
  };
};

const runAgainstTestCasesCore = async ({
  orderedFiles,
  normLang,
  entryFile = '',
  testCases: rawTestCases = [],
  timeLimitMs = 5000,
  onEvent = null
}) => {
  const testCases = prepareNormalizedTestCases(rawTestCases, orderedFiles);
  const emit = (ev) => {
    if (typeof onEvent === 'function') {
      try { onEvent(ev); } catch {}
    }
  };

  // Remote Piston mode when configured
  if (process.env.PISTON_API_URL) {
    emit({ type: 'compiling', engine: 'piston', totalCount: testCases.length });
    const results = [];
    let passedCount = 0;
    let totalRuntimeMs = 0;

    for (let i = 0; i < testCases.length; i++) {
      const tc = testCases[i];
      emit({ type: 'case_start', index: i + 1, total: testCases.length });
      const res = await executeViaRemotePiston({
        language: normLang,
        files: orderedFiles,
        stdin: tc._execStdin !== undefined ? tc._execStdin : (tc.input || ''),
        timeoutMs: timeLimitMs
      });
      if (!res.compiled) {
        return {
          compiled: false,
          compileError: res.compileError,
          engine: 'piston',
          passedCount: 0,
          totalCount: testCases.length,
          totalRuntimeMs: res.runtimeMs,
          peakMemoryKb: 0,
          results: []
        };
      }
      const actualNorm = normalizeOutput(res.stdout);
      const expectedNorm = normalizeOutput(tc.expectedOutput);
      const passed = res.exitCode === 0 && actualNorm === expectedNorm;
      if (passed) passedCount += 1;
      totalRuntimeMs += res.runtimeMs || 0;
      const row = {
        index: i + 1,
        isSample: tc.isSample !== false,
        input: tc.input || '',
        expectedOutput: tc.expectedOutput || '',
        actualOutput: res.stdout || '',
        stderr: res.stderr || '',
        exitCode: res.exitCode,
        runtimeMs: res.runtimeMs || 0,
        passed,
        status: res.timedOut ? 'Time Limit Exceeded' : res.exitCode !== 0 ? 'Runtime Error' : passed ? 'Accepted' : 'Wrong Answer'
      };
      results.push(row);
      emit({ type: 'case_result', completed: i + 1, total: testCases.length, result: row });
    }

    return {
      compiled: true,
      compileError: '',
      engine: 'piston',
      passedCount,
      totalCount: testCases.length,
      totalRuntimeMs,
      peakMemoryKb: 0,
      results
    };
  }

  // Prefer local sandbox queue when runtime exists & RSS headroom allows (avoids external rate limits);
  // offload cleanly to cloud only when runtime is absent, RSS is tight, or local queue is saturated.
  const localAvailable = await hasLocalRuntime(normLang);
  const localCapacity = getLocalExecutionCapacity();
  const localStats = localExecQueue.getStats();
  const canQueueLocally = localAvailable && localCapacity.rssMb < MAX_LOCAL_EXEC_RSS_MB && localStats.queued < localStats.maxQueued;

  if (!canQueueLocally) {
    return compilerDispatchQueue.enqueue(
      () => executeCloudWithStreamingWaves({
        language: normLang,
        files: orderedFiles,
        entryFile,
        testCases,
        timeLimitMs,
        onEvent
      }),
      {
        onQueueUpdate: ({ position, totalWaiting }) =>
          emit({ type: 'queued', position, totalWaiting })
      }
    );
  }

  return localExecQueue.enqueue(
    async () => {
      emit({ type: 'compiling', engine: 'local-sandbox', totalCount: testCases.length });
      activeLocalRuns += 1;
      let tmpDir = null;
      try {
        tmpDir = await writeWorkspaceToTempDir(orderedFiles);
        const prep = await prepareLocalExecution({
          tmpDir,
          files: orderedFiles,
          language: normLang,
          entryFile,
          timeoutMs: timeLimitMs
        });
        if (!prep.compiled) {
          if (/is not installed on this server/i.test(prep.compileError || '') || isCloudSandboxInfraError(prep.compileError)) {
            localCompilerCache.set(normLang, false);
            return compilerDispatchQueue.enqueue(
              () => executeCloudWithStreamingWaves({
                language: normLang,
                files: orderedFiles,
                entryFile,
                testCases,
                timeLimitMs,
                onEvent
              }),
              {
                onQueueUpdate: ({ position, totalWaiting }) =>
                  emit({ type: 'queued', position, totalWaiting })
              }
            );
          }
          return {
            compiled: false,
            compileError: prep.compileError,
            engine: 'local-sandbox',
            passedCount: 0,
            totalCount: testCases.length,
            totalRuntimeMs: 0,
            peakMemoryKb: 0,
            results: []
          };
        }

        const results = [];
        let passedCount = 0;
        let totalRuntimeMs = 0;

        // Fast path for Java multi-case suites: compile batch driver once and stream stdout line-by-line from 1 JVM
        if (normLang === 'java' && testCases.length > 1) {
          try {
            const entryClass = resolveJavaMainClassName(orderedFiles, entryFile);
            await fs.writeFile(path.join(tmpDir, '__SSMSBatchDriver.java'), JAVA_BATCH_DRIVER_SOURCE, 'utf8');
            const driverComp = await runSpawnCommand(
              'javac',
              ['-encoding', 'UTF-8', '__SSMSBatchDriver.java'],
              { cwd: tmpDir, timeoutMs: 7000 }
            );
            if (driverComp.exitCode === 0) {
              const streamedMap = new Map();
              const batchRun = await runSpawnCommand(
                'java',
                ['-Xms16m', '-Xmx96m', '-XX:+UseSerialGC', '-cp', '.', '__SSMSBatchDriver'],
                {
                  cwd: tmpDir,
                  stdin: buildJavaBatchStdinPayload(entryClass, timeLimitMs, testCases),
                  timeoutMs: Math.min(60000, Math.max(8000, testCases.length * 1500)),
                  maxTimeoutCapMs: 60000,
                  maxOutputBytes: BATCH_OUTPUT_BYTES,
                  onStdoutLine: (line) => {
                    const parsed = parseJavaBatchLine(line, testCases, 0, timeLimitMs);
                    if (parsed && !streamedMap.has(parsed.localIdx)) {
                      streamedMap.set(parsed.localIdx, parsed.row);
                      emit({
                        type: 'case_result',
                        completed: streamedMap.size,
                        total: testCases.length,
                        result: parsed.row
                      });
                    }
                  }
                }
              );
              const parsedMap = streamedMap.size > 0 ? streamedMap : parseJavaBatchOutput(batchRun.stdout, testCases, 0, timeLimitMs);
              if (parsedMap.size > 0) {
                for (let i = 0; i < testCases.length; i += 1) {
                  let row = parsedMap.get(i);
                  if (!row) {
                    const tc = testCases[i];
                    const singleExec = await runSpawnCommand(prep.cmd, prep.args, {
                      cwd: tmpDir,
                      stdin: tc._execStdin !== undefined ? tc._execStdin : (tc.input || ''),
                      timeoutMs: timeLimitMs
                    });
                    const actualNorm = normalizeOutput(singleExec.stdout);
                    const expectedNorm = normalizeOutput(tc.expectedOutput);
                    const passed = singleExec.exitCode === 0 && actualNorm === expectedNorm;
                    row = {
                      index: i + 1,
                      isSample: tc.isSample !== false,
                      input: tc.input || '',
                      expectedOutput: tc.expectedOutput || '',
                      actualOutput: singleExec.stdout || '',
                      stderr: singleExec.stderr || '',
                      exitCode: singleExec.exitCode,
                      runtimeMs: singleExec.runtimeMs || 0,
                      passed,
                      status: singleExec.timedOut ? 'Time Limit Exceeded' : singleExec.exitCode !== 0 ? 'Runtime Error' : passed ? 'Accepted' : 'Wrong Answer'
                    };
                    emit({
                      type: 'case_result',
                      completed: i + 1,
                      total: testCases.length,
                      result: row
                    });
                  }
                  if (row.passed) passedCount += 1;
                  totalRuntimeMs += row.runtimeMs || 0;
                  results.push(row);
                }
                return {
                  compiled: true,
                  compileError: '',
                  engine: 'local-sandbox',
                  passedCount,
                  totalCount: testCases.length,
                  totalRuntimeMs,
                  peakMemoryKb: 0,
                  results
                };
              }
            }
          } catch {
            // Fall back safely to sequential case execution below
          }
        }

        for (let i = 0; i < testCases.length; i++) {
          emit({ type: 'case_start', index: i + 1, total: testCases.length });
          const tc = testCases[i];
          const execRes = await runSpawnCommand(prep.cmd, prep.args, {
            cwd: tmpDir,
            stdin: tc._execStdin !== undefined ? tc._execStdin : (tc.input || ''),
            timeoutMs: timeLimitMs
          });
          const actualNorm = normalizeOutput(execRes.stdout);
          const expectedNorm = normalizeOutput(tc.expectedOutput);
          const passed = execRes.exitCode === 0 && actualNorm === expectedNorm;
          if (passed) passedCount += 1;
          totalRuntimeMs += execRes.runtimeMs || 0;

          const row = {
            index: i + 1,
            isSample: tc.isSample !== false,
            input: tc.input || '',
            expectedOutput: tc.expectedOutput || '',
            actualOutput: execRes.stdout || '',
            stderr: execRes.stderr || '',
            exitCode: execRes.exitCode,
            runtimeMs: execRes.runtimeMs || 0,
            passed,
            status: execRes.timedOut
              ? 'Time Limit Exceeded'
              : execRes.exitCode !== 0
                ? 'Runtime Error'
                : passed
                  ? 'Accepted'
                  : 'Wrong Answer'
          };
          results.push(row);
          emit({ type: 'case_result', completed: i + 1, total: testCases.length, result: row });
        }

        return {
          compiled: true,
          compileError: '',
          engine: 'local-sandbox',
          passedCount,
          totalCount: testCases.length,
          totalRuntimeMs,
          peakMemoryKb: 0,
          results
        };
      } finally {
        activeLocalRuns = Math.max(0, activeLocalRuns - 1);
        if (tmpDir) {
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    },
    {
      onQueueUpdate: ({ position, totalWaiting }) =>
        emit({ type: 'queued', position, totalWaiting })
    }
  );
};

const buildJavaStdinHint = (rawInput = '', stderr = '') => {
  const errStr = String(stderr || '');
  if (!/NoSuchElementException|InputMismatchException|NegativeArraySizeException/i.test(errStr)) {
    return '';
  }
  const clean = String(rawInput ?? '').trim();
  if (!clean) {
    return '[How to Read Input] Input is empty for this test case. Guard reads with if (sc.hasNextInt()) / while (sc.hasNext()) instead of calling sc.nextInt() directly.';
  }
  if (/^\[\s*\[[\s\S]*\]\s*\]$/.test(clean)) {
    return '[How to Read Input] 2D matrix STDIN does NOT include row/col sizes (r, c) first — do NOT write int r = sc.nextInt(). Read row-by-row:\nwhile (sc.hasNextLine()) {\n  String ln = sc.nextLine().trim();\n  if (ln.isEmpty()) continue;\n  Scanner ls = new Scanner(ln);\n  while (ls.hasNextInt()) { int val = ls.nextInt(); ... }\n}';
  }
  if (/\[[^\[\]]+\]\s*,?\s*\[[^\[\]]+\]/.test(clean)) {
    return '[How to Read Input] Array 1 is on Line 1 and Array 2 is on Line 2 (NO size n in STDIN). Do NOT read size n first:\nScanner s1 = new Scanner(sc.nextLine());\nList<Integer> a = new ArrayList<>(); while (s1.hasNextInt()) a.add(s1.nextInt());\nScanner s2 = new Scanner(sc.nextLine());\nList<Integer> b = new ArrayList<>(); while (s2.hasNextInt()) b.add(s2.nextInt());';
  }
  if (/\[[^\[\]]+\]\s*,?\s*-?\d+/.test(clean)) {
    return '[How to Read Input] Brackets are auto-cleaned so Array is Line 1 (NO size n) and target/k is Line 2. Read Line 1 with a separate Scanner, then read target:\nScanner ls = new Scanner(sc.nextLine());\nList<Integer> list = new ArrayList<>(); while (ls.hasNextInt()) list.add(ls.nextInt());\nint target = sc.nextInt();';
  }
  if (/^\[[\s\S]*\]$/.test(clean) || /\b[a-zA-Z_]\w*\s*=\s*\[/.test(clean)) {
    return '[How to Read Input] Array STDIN contains ONLY the elements (NO array size n first!). Do NOT write int n = sc.nextInt(); int[] arr = new int[n]; — use:\nList<Integer> list = new ArrayList<>();\nwhile (sc.hasNextInt()) list.add(sc.nextInt());';
  }
  return '[How to Read Input] STDIN count or data type did not match your Scanner calls. Verify you are reading ints/longs/Strings in exact input order and guard reads with hasNextInt() / hasNext().';
};

const enrichResultRowWithInputHint = (row) => {
  if (!row || row.passed || !row.stderr) return row;
  if (/\[How to Read Input\]/i.test(row.stderr)) return row;
  const hint = buildJavaStdinHint(row.input, row.stderr);
  if (!hint) return row;
  return { ...row, stderr: `${row.stderr.trimEnd()}\n\n${hint}` };
};

/**
 * Compile workspace once and evaluate against an array of test cases.
 * Supports deduplication across identical concurrent classroom runs + live streaming events via `onEvent`.
 */
const runAgainstTestCases = async ({
  files,
  language = 'python',
  entryFile = '',
  testCases = [],
  timeLimitMs = 5000,
  onEvent = null,
  skipCache = false
}) => {
  if (Array.isArray(testCases) && testCases.length > MAX_TEST_CASES) {
    throw new Error(`Maximum ${MAX_TEST_CASES} test cases supported per run (received ${testCases.length}). Please reduce test cases to ${MAX_TEST_CASES} or fewer.`);
  }
  const normLang = normalizeLanguage(language);
  const cleanFiles = sanitizeWorkspaceFiles(files);
  const orderedFiles = entryFile
    ? [...cleanFiles.filter((f) => f.filename === entryFile), ...cleanFiles.filter((f) => f.filename !== entryFile)]
    : cleanFiles;

  const forwardedEvent = typeof onEvent === 'function'
    ? (ev) => {
        if (ev?.type === 'case_result' && ev.result && normLang === 'java') {
          onEvent({ ...ev, result: enrichResultRowWithInputHint(ev.result) });
        } else {
          onEvent(ev);
        }
      }
    : null;

  const finalizeResultHints = (resObj) => {
    if (!resObj || normLang !== 'java' || !Array.isArray(resObj.results)) return resObj;
    return {
      ...resObj,
      results: resObj.results.map(enrichResultRowWithInputHint)
    };
  };

  if (skipCache || testCases.length === 0) {
    return finalizeResultHints(
      await runAgainstTestCasesCore({ orderedFiles, normLang, entryFile, testCases, timeLimitMs, onEvent: forwardedEvent })
    );
  }

  const execSignature = crypto
    .createHash('sha256')
    .update(JSON.stringify({ normLang, entryFile, orderedFiles, testCases, timeLimitMs }))
    .digest('hex');

  let computedInline = false;
  const result = finalizeResultHints(
    await coalesceCached(`code_exec:${execSignature}`, 60000, async () => {
      computedInline = true;
      return runAgainstTestCasesCore({
        orderedFiles,
        normLang,
        entryFile,
        testCases,
        timeLimitMs,
        onEvent: forwardedEvent
      });
    }, { maxEntries: 60, maxBytes: 8 * 1024 * 1024 })
  );

  // If served from warm/coalesced cache, replay streaming progress cleanly so UI updates 1..N
  if (!computedInline && typeof onEvent === 'function' && result) {
    if (!result.compiled) {
      onEvent({ type: 'compile_error', compileError: result.compileError });
    } else if (Array.isArray(result.results)) {
      result.results.forEach((row, idx) => {
        onEvent({
          type: 'case_result',
          completed: idx + 1,
          total: result.results.length,
          result: row
        });
      });
    }
  }

  return result;
};

/**
 * Safe command dispatcher for the inbuilt VS Code bottom terminal inside the student sandboxed workspace.
 */
const runTerminalCommand = async ({
  files,
  language = 'python',
  entryFile = '',
  command = '',
  stdin = '',
  timeLimitMs = 5000
}) => {
  const cleanFiles = sanitizeWorkspaceFiles(files);
  const rawCmd = String(command || '').trim();
  const normLang = normalizeLanguage(language);

  if (!rawCmd || rawCmd === 'run') {
    const res = await runAgainstTestCases({
      files: cleanFiles,
      language: normLang,
      entryFile,
      testCases: [{ input: stdin || '', expectedOutput: '', isSample: true }],
      timeLimitMs
    });
    if (!res.compiled) {
      return { exitCode: 1, stdout: '', stderr: res.compileError, runtimeMs: res.totalRuntimeMs, command: rawCmd || 'run' };
    }
    const first = res.results[0] || {};
    return {
      exitCode: first.exitCode ?? 0,
      stdout: first.actualOutput || '',
      stderr: first.stderr || '',
      runtimeMs: first.runtimeMs || 0,
      command: rawCmd || 'run'
    };
  }

  if (/(\.\.|\/etc|\/usr\/bin\/curl|curl\s|wget\s|sudo\s|rm\s+-rf|chmod\s|chown\s|kill\s|env\b|printenv|nc\s|ssh\s|`|\$\()/.test(rawCmd)) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: 'Command blocked by workspace sandbox policy. Supported: ls, cat <file>, python3 <file>, node <file>, g++ <file> && ./a.out, gcc <file>, javac <file>, java <Class>, run.',
      runtimeMs: 0,
      command: rawCmd
    };
  }

  if (rawCmd === 'help') {
    return {
      exitCode: 0,
      stdout: 'SaRu IDE Sandboxed Terminal Commands:\n  ls                  List workspace files\n  pwd                 Show sandbox workspace path\n  cat <file>          Print file contents\n  run                 Compile & run active language entry file with STDIN\n  python3 <file>      Execute a Python file in workspace\n  node <file>         Execute a Node.js file in workspace\n  g++ <file> [-o out] Compile & run C++17 file\n  gcc <file> [-o out] Compile & run C file\n  javac *.java / java <Class>  Compile & run Java class\n  clear               Clear terminal output\n',
      stderr: '',
      runtimeMs: 0,
      command: rawCmd
    };
  }

  if (rawCmd === 'pwd') {
    return { exitCode: 0, stdout: '/home/student/workspace\n', stderr: '', runtimeMs: 0, command: rawCmd };
  }

  if (rawCmd === 'ls' || rawCmd === 'ls -la' || rawCmd === 'ls -l') {
    const out = cleanFiles.map((f) => `${f.filename}`).join('\n') + '\n';
    return { exitCode: 0, stdout: out, stderr: '', runtimeMs: 0, command: rawCmd };
  }

  const catMatch = rawCmd.match(/^cat\s+([a-zA-Z0-9._-]+)$/);
  if (catMatch) {
    const target = cleanFiles.find((f) => f.filename === catMatch[1]);
    if (!target) {
      return { exitCode: 1, stdout: '', stderr: `cat: ${catMatch[1]}: No such file in workspace`, runtimeMs: 0, command: rawCmd };
    }
    return { exitCode: 0, stdout: target.content, stderr: '', runtimeMs: 0, command: rawCmd };
  }

  const tokens = rawCmd.split(/\s+/).filter(Boolean);
  const head = tokens[0];

  let inferredLang = normLang;
  let targetEntry = entryFile;

  if (head === 'python' || head === 'python3') {
    inferredLang = 'python';
    if (tokens[1] && cleanFiles.some((f) => f.filename === tokens[1])) targetEntry = tokens[1];
  } else if (head === 'node') {
    inferredLang = 'javascript';
    if (tokens[1] && cleanFiles.some((f) => f.filename === tokens[1])) targetEntry = tokens[1];
  } else if (head === 'g++' || head === 'clang++') {
    inferredLang = 'cpp';
    const srcArg = tokens.find((t) => /\.(cpp|cc|cxx)$/i.test(t));
    if (srcArg && cleanFiles.some((f) => f.filename === srcArg)) targetEntry = srcArg;
  } else if (head === 'gcc' || head === 'clang') {
    inferredLang = 'c';
    const srcArg = tokens.find((t) => /\.c$/i.test(t));
    if (srcArg && cleanFiles.some((f) => f.filename === srcArg)) targetEntry = srcArg;
  } else if (head === 'javac' || head === 'java') {
    inferredLang = 'java';
    const javaArg = tokens.find((t) => /\.java$/i.test(t));
    if (javaArg && cleanFiles.some((f) => f.filename === javaArg)) {
      targetEntry = javaArg;
    } else if (head === 'java' && tokens[1]) {
      const candidate = `${tokens[1].replace(/\.class$/i, '')}.java`;
      if (cleanFiles.some((f) => f.filename === candidate)) targetEntry = candidate;
    }
  } else {
    return {
      exitCode: 127,
      stdout: '',
      stderr: `Unknown or unsupported command "${head}". Type "help" to see supported IDE terminal commands.`,
      runtimeMs: 0,
      command: rawCmd
    };
  }

  const res = await runAgainstTestCases({
    files: cleanFiles,
    language: inferredLang,
    entryFile: targetEntry,
    testCases: [{ input: stdin || '', expectedOutput: '', isSample: true }],
    timeLimitMs
  });
  if (!res.compiled) {
    return { exitCode: 1, stdout: '', stderr: res.compileError, runtimeMs: res.totalRuntimeMs, command: rawCmd };
  }
  const first = res.results[0] || {};
  let stderr = first.stderr || '';
  if (Number(first.exitCode ?? 0) !== 0 && stderr) {
    if (!String(stdin || '').trim() && /NoSuchElementException/i.test(stderr)) {
      stderr += '\n[Tip] Your program expected STDIN input, but Custom STDIN was empty. Click "Custom STDIN" above the terminal, enter your sample input, and click Run.';
    } else if (/InputMismatchException|NoSuchElementException/i.test(stderr)) {
      stderr += '\n[Tip] STDIN count or token format mismatched your Scanner calls. If the array size n is not given in input, read dynamically using: while (sc.hasNextInt()) list.add(sc.nextInt());';
    }
  }
  return {
    exitCode: first.exitCode ?? 0,
    stdout: first.actualOutput || '',
    stderr,
    runtimeMs: first.runtimeMs || 0,
    command: rawCmd
  };
};

const isCompilerInfraError = (rawMessage = '') => {
  const text = String(rawMessage || '');
  if (!text) return false;
  if (isCloudSandboxInfraError(text)) return true;
  return /wandbox|judge0|piston|cloud fallback failed|network unavailable|compiler unavailable|temporarily unavailable|fetch failed|econnreset|econnrefused|etimedout|enotfound|epipe|abort|timed out|http\s*(429|502|503|504)/i.test(text);
};

const getExecutionProofKey = () =>
  crypto
    .createHash('sha256')
    .update(`${process.env.JWT_SECRET || 'ssms_local_exec_secret'}:coding_exec_proof_v1`)
    .digest();

const computeExecutionDigest = ({ language = 'java', entryFile = '', files = [], testCases = [], timeLimitMs = 5000 }) => {
  const normLang = normalizeLanguage(language);
  const cleanFiles = sanitizeWorkspaceFiles(files);
  const orderedFiles = entryFile
    ? [...cleanFiles.filter((f) => f.filename === entryFile), ...cleanFiles.filter((f) => f.filename !== entryFile)]
    : cleanFiles;
  const compactCases = (Array.isArray(testCases) ? testCases : []).map((tc) => [
    String(tc?.input ?? ''),
    String(tc?.expectedOutput ?? ''),
    tc?.isSample !== false
  ]);
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ normLang, entryFile: String(entryFile || ''), orderedFiles, compactCases, timeLimitMs: Number(timeLimitMs) || 5000 }))
    .digest('hex');
};

/**
 * Seals an authenticated, AES-256-GCM encrypted verification receipt so a subsequent Submit
 * request landing on ANY backend server in the cluster can reuse verified Run results instantly.
 */
const sealExecutionProofToken = ({ userId, taskId, execDigest, execRes, ttlMs = 180000 }) => {
  if (!userId || !taskId || !execDigest || !execRes?.compiled || !Array.isArray(execRes.results) || execRes.results.length === 0) {
    return null;
  }
  try {
    const payload = {
      u: String(userId),
      t: String(taskId),
      d: String(execDigest),
      exp: Date.now() + ttlMs,
      r: {
        compiled: true,
        engine: execRes.engine || 'wandbox',
        passedCount: Number(execRes.passedCount) || 0,
        totalCount: Number(execRes.totalCount) || execRes.results.length,
        totalRuntimeMs: Number(execRes.totalRuntimeMs) || 0,
        peakMemoryKb: Number(execRes.peakMemoryKb) || 0,
        results: execRes.results.map((r, i) => ({
          index: Number(r?.index) || i + 1,
          isSample: r?.isSample !== false,
          passed: Boolean(r?.passed),
          runtimeMs: Number(r?.runtimeMs) || 0,
          status: String(r?.status || (r?.passed ? 'Accepted' : 'Wrong Answer')),
          actualOutput: String(r?.actualOutput || '').slice(0, 1024),
          stderr: String(r?.stderr || '').slice(0, 512)
        }))
      }
    };
    const compressed = zlib.deflateRawSync(Buffer.from(JSON.stringify(payload), 'utf8'));
    if (compressed.length > 24 * 1024) return null;
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getExecutionProofKey(), iv);
    const enc = Buffer.concat([cipher.update(compressed), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('base64url')}.${tag.toString('base64url')}.${enc.toString('base64url')}`;
  } catch {
    return null;
  }
};

const verifyExecutionProofToken = (token, { userId, taskId, execDigest }) => {
  if (!token || typeof token !== 'string' || !userId || !taskId || !execDigest) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const iv = Buffer.from(parts[0], 'base64url');
    const tag = Buffer.from(parts[1], 'base64url');
    const enc = Buffer.from(parts[2], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getExecutionProofKey(), iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(enc), decipher.final()]);
    const parsed = JSON.parse(zlib.inflateRawSync(decrypted).toString('utf8'));
    if (!parsed || Number(parsed.exp) < Date.now()) return null;
    if (String(parsed.u) !== String(userId) || String(parsed.t) !== String(taskId) || String(parsed.d) !== String(execDigest)) {
      return null;
    }
    return parsed.r || null;
  } catch {
    return null;
  }
};

const buildCompilerInfraResponsePayload = (err) => ({
  errorCategory: 'COMPILER_SERVICE_UNAVAILABLE',
  isNetworkOrCompilerInfra: true,
  retryable: true,
  message:
    'The remote code execution server is temporarily busy or unreachable due to a network/server hiccup. Your code did NOT fail compilation and is safe — wait 5–10 seconds and click Retry.',
  technicalDetail: String(err?.message || '').slice(0, 220)
});

module.exports = {
  MAX_TEST_CASES,
  MAX_CASES_PER_CLOUD_BATCH,
  MAX_FILES,
  MAX_FILE_BYTES,
  MAX_TIMEOUT_MS,
  normalizeLanguage,
  normalizeDsaStdin,
  normalizeOutput,
  sanitizeWorkspaceFiles,
  hasLocalRuntime,
  getLocalExecutionCapacity,
  createExecutionQueue,
  getCompilerQueueStats: () => compilerDispatchQueue.getStats(),
  computeExecutionDigest,
  sealExecutionProofToken,
  verifyExecutionProofToken,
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
  runAgainstTestCases,
  runTerminalCommand
};
