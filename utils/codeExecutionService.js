const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const MAX_FILES = 20;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_TIMEOUT_MS = 8000;
const CLOUD_TIMEOUT_MS = 12000;
const localCompilerCache = new Map();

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

const normalizeOutput = (text = '') =>
  String(text || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+$/g, ''))
    .join('\n')
    .trim();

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

const runSpawnCommand = (cmd, args = [], { cwd, stdin = '', timeoutMs = 5000 } = {}) =>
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

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill('SIGKILL');
      } catch {}
    }, Math.min(MAX_TIMEOUT_MS, Math.max(500, Number(timeoutMs) || 5000)));

    proc.stdout.on('data', (chunk) => {
      if (stdoutBuf.length < MAX_OUTPUT_BYTES) {
        stdoutBuf = Buffer.concat([stdoutBuf, chunk]).subarray(0, MAX_OUTPUT_BYTES);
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

    if (stdin !== undefined && stdin !== null) {
      try {
        proc.stdin.write(String(stdin));
      } catch {}
    }
    try {
      proc.stdin.end();
    } catch {}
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
  const exitStatus = Number(data.status ?? 0);
  const hasOutputOrRuntime = Boolean(data.program_output || data.program_error || data.program_message);

  // If compiler_error is populated and no program ran, treat as compilation error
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
};

const executeSingleCaseViaJudge0 = async ({ language, files, entryFile, stdin = '', timeoutMs = 5000 }) => {
  // Judge0 single-file public CE endpoint (used when 1 source file and compiler supports single-buffer)
  if (!Array.isArray(files) || files.length !== 1) return null;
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
  const cpuLimit = Math.min(10, Math.max(2, Math.ceil((Number(timeoutMs) || 5000) / 1000)));
  const baseUrl = String(process.env.JUDGE0_API_URL || 'https://ce.judge0.com').trim().replace(/\/$/, '');

  const start = Date.now();
  const resp = await fetch(`${baseUrl}/submissions?base64_encoded=false&wait=true`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      source_code: entryObj.content,
      language_id: languageId,
      stdin: String(stdin || ''),
      cpu_time_limit: cpuLimit
    }),
    signal: AbortSignal.timeout(Math.max(CLOUD_TIMEOUT_MS, timeoutMs + 5000))
  });
  if (!resp.ok) {
    throw new Error(`Judge0 compiler HTTP ${resp.status}`);
  }
  const data = await resp.json();
  const statusId = Number(data?.status?.id || 0);
  if (statusId === 6) {
    return {
      compiled: false,
      compileError: String(data.compile_output || data.message || 'Compilation failed'),
      exitCode: 1,
      stdout: '',
      stderr: '',
      runtimeMs: Date.now() - start,
      timedOut: false,
      engine: 'judge0'
    };
  }
  const timedOut = statusId === 5;
  const isSuccess = statusId === 3;
  return {
    compiled: true,
    compileError: '',
    exitCode: isSuccess ? 0 : (statusId || 1),
    stdout: String(data.stdout || ''),
    stderr: timedOut ? `Time Limit Exceeded (${timeoutMs}ms)` : String(data.stderr || data.message || ''),
    runtimeMs: data.time ? Math.round(Number(data.time) * 1000) : (Date.now() - start),
    timedOut,
    engine: 'judge0'
  };
};

const executeViaCloudFallback = async ({ language, files, entryFile, testCases = [], timeLimitMs = 5000 }) => {
  const results = [];
  let passedCount = 0;
  let totalRuntimeMs = 0;
  let engineUsed = 'cloud-sandbox';

  for (let i = 0; i < testCases.length; i += 1) {
    const tc = testCases[i];
    let res = null;
    let lastErr = null;

    // Try Wandbox first for multi-file or Java 21 (matches JDK 21), then Judge0 CE as resilient backup
    const providers = files.length === 1 && language !== 'java'
      ? [executeSingleCaseViaJudge0, executeSingleCaseViaWandbox]
      : [executeSingleCaseViaWandbox, executeSingleCaseViaJudge0];

    for (const runProvider of providers) {
      try {
        res = await runProvider({
          language,
          files,
          entryFile,
          stdin: tc.input || '',
          timeoutMs: timeLimitMs
        });
        if (res) {
          engineUsed = res.engine || engineUsed;
          break;
        }
      } catch (err) {
        lastErr = err;
      }
    }

    if (!res) {
      throw new Error(
        `No local ${language} compiler is installed on this server and cloud fallback failed (${lastErr?.message || 'network unavailable'}).`
      );
    }

    if (!res.compiled) {
      return {
        compiled: false,
        compileError: res.compileError,
        engine: engineUsed,
        passedCount: 0,
        totalCount: testCases.length,
        totalRuntimeMs: res.runtimeMs || 0,
        peakMemoryKb: 0,
        results: []
      };
    }

    const actualNorm = normalizeOutput(res.stdout);
    const expectedNorm = normalizeOutput(tc.expectedOutput);
    const passed = res.exitCode === 0 && actualNorm === expectedNorm;
    if (passed) passedCount += 1;
    totalRuntimeMs += res.runtimeMs || 0;

    results.push({
      index: i + 1,
      isSample: tc.isSample !== false,
      input: tc.input || '',
      expectedOutput: tc.expectedOutput || '',
      actualOutput: res.stdout || '',
      stderr: res.stderr || '',
      exitCode: res.exitCode,
      runtimeMs: res.runtimeMs || 0,
      passed,
      status: res.timedOut
        ? 'Time Limit Exceeded'
        : res.exitCode !== 0
          ? 'Runtime Error'
          : passed
            ? 'Accepted'
            : 'Wrong Answer'
    });
  }

  return {
    compiled: true,
    compileError: '',
    engine: engineUsed,
    passedCount,
    totalCount: testCases.length,
    totalRuntimeMs,
    peakMemoryKb: 0,
    results
  };
};

const writeWorkspaceToTempDir = async (files) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'srsms-ide-'));
  for (const f of files) {
    await fs.writeFile(path.join(tmpDir, f.filename), f.content, 'utf8');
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
    return { compiled: true, compileError: '', cmd: 'java', args: ['-Xmx256m', '-cp', '.', mainClass] };
  }

  return { compiled: false, compileError: `Unsupported language "${language}"` };
};

/**
 * Compile workspace once and evaluate against an array of test cases.
 */
const runAgainstTestCases = async ({
  files,
  language = 'python',
  entryFile = '',
  testCases = [],
  timeLimitMs = 5000
}) => {
  const normLang = normalizeLanguage(language);
  const cleanFiles = sanitizeWorkspaceFiles(files);
  const orderedFiles = entryFile
    ? [...cleanFiles.filter((f) => f.filename === entryFile), ...cleanFiles.filter((f) => f.filename !== entryFile)]
    : cleanFiles;

  // Remote Piston mode when configured
  if (process.env.PISTON_API_URL) {
    const results = [];
    let passedCount = 0;
    let totalRuntimeMs = 0;

    for (let i = 0; i < testCases.length; i++) {
      const tc = testCases[i];
      const res = await executeViaRemotePiston({
        language: normLang,
        files: orderedFiles,
        stdin: tc.input || '',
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
      results.push({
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
      });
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

  // If local compiler binary is missing (common on Render/Vercel/cloud Node deployments), automatically run via cloud compiler fallback
  const localAvailable = await hasLocalRuntime(normLang);
  if (!localAvailable) {
    return executeViaCloudFallback({
      language: normLang,
      files: orderedFiles,
      entryFile,
      testCases,
      timeLimitMs
    });
  }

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
      if (/is not installed on this server/i.test(prep.compileError || '')) {
        localCompilerCache.set(normLang, false);
        return executeViaCloudFallback({
          language: normLang,
          files: orderedFiles,
          entryFile,
          testCases,
          timeLimitMs
        });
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

    for (let i = 0; i < testCases.length; i++) {
      const tc = testCases[i];
      const execRes = await runSpawnCommand(prep.cmd, prep.args, {
        cwd: tmpDir,
        stdin: tc.input || '',
        timeoutMs: timeLimitMs
      });
      const actualNorm = normalizeOutput(execRes.stdout);
      const expectedNorm = normalizeOutput(tc.expectedOutput);
      const passed = execRes.exitCode === 0 && actualNorm === expectedNorm;
      if (passed) passedCount += 1;
      totalRuntimeMs += execRes.runtimeMs || 0;

      results.push({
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
      });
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
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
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
      stdout: 'SRSMS Sandboxed Terminal Commands:\n  ls                  List workspace files\n  pwd                 Show sandbox workspace path\n  cat <file>          Print file contents\n  run                 Compile & run active language entry file with STDIN\n  python3 <file>      Execute a Python file in workspace\n  node <file>         Execute a Node.js file in workspace\n  g++ <file> [-o out] Compile & run C++17 file\n  gcc <file> [-o out] Compile & run C file\n  javac *.java / java <Class>  Compile & run Java class\n  clear               Clear terminal output\n',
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
  return {
    exitCode: first.exitCode ?? 0,
    stdout: first.actualOutput || '',
    stderr: first.stderr || '',
    runtimeMs: first.runtimeMs || 0,
    command: rawCmd
  };
};

module.exports = {
  normalizeLanguage,
  normalizeOutput,
  sanitizeWorkspaceFiles,
  hasLocalRuntime,
  prepareWandboxJavaMain,
  executeViaCloudFallback,
  runAgainstTestCases,
  runTerminalCommand
};
