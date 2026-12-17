const Task = require('../models/Task');
const Submission = require('../models/Submission');
const StudentTaskAllocation = require('../models/StudentTaskAllocation');
const {
  runAgainstTestCases,
  runTerminalCommand,
  normalizeLanguage,
  sanitizeWorkspaceFiles,
  computeExecutionDigest,
  sealExecutionProofToken,
  isCompilerInfraError,
  buildCompilerInfraResponsePayload,
  getCompilerQueueStats
} = require('../utils/codeExecutionService');
const { analyzeStudentCodeComplexity } = require('../utils/saruCodeAnalyzer');
const { coalesceCached } = require('../utils/responseCache');

const redactTestCaseResult = (r, redactHidden) =>
  redactHidden && r && r.isSample === false
    ? {
        index: r.index,
        isSample: false,
        passed: r.passed,
        status: r.status,
        runtimeMs: r.runtimeMs,
        stderr: r.stderr || ''
      }
    : r;

/**
 * Resolves whether a student is still blocked by the task release schedule,
 * honoring personalized Cluster B `StudentTaskAllocation.scheduledAt` overrides.
 */
const isStudentTaskLockedBySchedule = async ({
  task,
  user,
  nowMs = Date.now(),
  AllocModel = StudentTaskAllocation,
  SubModel = Submission
} = {}) => {
  if (!task || user?.role !== 'student') return false;
  const allocRecord = user?._id
    ? await AllocModel.findOne({ taskId: task._id, studentId: user._id, status: 'active' })
        .select('scheduledAt')
        .lean()
    : null;
  const effectiveScheduledAt = allocRecord?.scheduledAt || task.scheduledAt;
  if (!effectiveScheduledAt) return false;
  if (new Date(effectiveScheduledAt).getTime() <= nowMs) return false;
  // Already-submitted students reviewing their locked submission are never blocked
  if (user?._id && await SubModel.exists({ taskId: task._id, studentId: user._id })) {
    return false;
  }
  return true;
};

const prepareWorkspaceRunContext = async (req) => {
  const {
    taskId,
    files,
    language = 'java',
    entryFile = '',
    mode = 'sample',
    customStdin = ''
  } = req.body || {};

  let cleanFiles;
  try {
    cleanFiles = sanitizeWorkspaceFiles(files);
  } catch (fileErr) {
    return { statusCode: 400, errorBody: { message: fileErr.message } };
  }

  let task = null;
  if (taskId) {
    task = await coalesceCached(`task_spec:${taskId}`, 30000, () => Task.findById(taskId).lean());
    if (!task) {
      return { statusCode: 404, errorBody: { message: 'Coding task not found.' } };
    }
    if (await isStudentTaskLockedBySchedule({ task, user: req.user })) {
      return { statusCode: 403, errorBody: { message: 'Task is locked until scheduled release time.' } };
    }
  }

  const codingSpec = task?.codingSpec || {};
  const normLang = normalizeLanguage(language);
  let casesToRun = [];

  if (mode === 'custom') {
    casesToRun = [{ input: String(customStdin || ''), expectedOutput: '', isSample: true }];
  } else {
    const allCases = Array.isArray(codingSpec.testCases) ? codingSpec.testCases : [];
    casesToRun = allCases.length > 0
      ? allCases
      : [{ input: String(customStdin || ''), expectedOutput: '', isSample: true }];
  }

  const [saruComplexity, hasLockedSubmission] = await Promise.all([
    Promise.resolve(
      analyzeStudentCodeComplexity({
        files: cleanFiles,
        language: normLang,
        expectedTimeComplexity: codingSpec.expectedTimeComplexity || 'O(N)',
        expectedSpaceComplexity: codingSpec.expectedSpaceComplexity || 'O(1)',
        optimalApproach: codingSpec.optimalApproach || ''
      })
    ),
    task && req.user?.role === 'student'
      ? Submission.exists({ taskId: task._id, studentId: req.user._id, status: { $ne: 'resubmit' } })
      : Promise.resolve(false)
  ]);

  const redactHidden = req.user?.role === 'student' && !hasLockedSubmission;
  return {
    cleanFiles,
    task,
    codingSpec,
    normLang,
    entryFile,
    mode,
    casesToRun,
    saruComplexity,
    redactHidden
  };
};

// @desc    Compile & run multi-file workspace against sample/custom test cases + return SaRu AI Complexity
// @route   POST /api/code/run
// @access  Private
const runCodingWorkspace = async (req, res) => {
  req.setTimeout?.(90000);
  res.setTimeout?.(90000);
  try {
    const ctx = await prepareWorkspaceRunContext(req);
    if (ctx.statusCode) {
      return res.status(ctx.statusCode).json(ctx.errorBody);
    }

    const execRes = await runAgainstTestCases({
      files: ctx.cleanFiles,
      language: ctx.normLang,
      entryFile: ctx.entryFile,
      testCases: ctx.casesToRun,
      timeLimitMs: ctx.codingSpec.timeLimitMs || 5000
    });

    const safeResults = Array.isArray(execRes.results)
      ? execRes.results.map((r) => redactTestCaseResult(r, ctx.redactHidden))
      : [];

    const execProofToken =
      ctx.mode !== 'custom' && ctx.task?._id && execRes.compiled && Array.isArray(ctx.task?.codingSpec?.testCases) && ctx.task.codingSpec.testCases.length > 0
        ? sealExecutionProofToken({
            userId: req.user?._id,
            taskId: ctx.task._id,
            execDigest: computeExecutionDigest({
              language: ctx.normLang,
              entryFile: ctx.entryFile,
              files: ctx.cleanFiles,
              testCases: ctx.casesToRun,
              timeLimitMs: ctx.codingSpec.timeLimitMs || 5000
            }),
            execRes
          })
        : null;

    res.json({
      ...execRes,
      results: safeResults,
      execProofToken,
      language: ctx.normLang,
      mode: ctx.mode,
      saruComplexity: ctx.saruComplexity
    });
  } catch (error) {
    if (error?.overloaded) {
      return res.status(503).json({
        message: error.message,
        overloaded: true,
        retryable: true,
        retryAfterSeconds: 4
      });
    }
    if (isCompilerInfraError(error?.message)) {
      return res.status(503).json(buildCompilerInfraResponsePayload(error));
    }
    res.status(500).json({ message: error.message || 'Code execution failed.' });
  }
};

// @desc    Stream test case execution progress one-by-one over a single NDJSON HTTP stream
// @route   POST /api/code/run-stream
// @access  Private
const streamCodingWorkspace = async (req, res) => {
  req.setTimeout?.(90000);
  res.setTimeout?.(90000);

  let streamOpened = false;
  let clientClosed = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientClosed = true;
    }
  });

  const emitChunk = (obj) => {
    if (clientClosed || res.writableEnded) return;
    try {
      res.write(`${JSON.stringify(obj)}\n`);
    } catch {}
  };

  try {
    const ctx = await prepareWorkspaceRunContext(req);
    if (ctx.statusCode) {
      return res.status(ctx.statusCode).json(ctx.errorBody);
    }

    const qStats = typeof getCompilerQueueStats === 'function' ? getCompilerQueueStats() : null;
    if (qStats && qStats.queued >= qStats.maxQueued) {
      return res.status(503).json({
        message: 'Compiler queue busy on this node. Routing to another healthy server...',
        overloaded: true,
        retryable: true,
        retryAfterSeconds: 4
      });
    }

    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    streamOpened = true;

    emitChunk({
      type: 'init',
      totalCount: ctx.casesToRun.length,
      cases: ctx.casesToRun.map((tc, i) => ({
        index: i + 1,
        isSample: tc?.isSample !== false
      }))
    });

    const execRes = await runAgainstTestCases({
      files: ctx.cleanFiles,
      language: ctx.normLang,
      entryFile: ctx.entryFile,
      testCases: ctx.casesToRun,
      timeLimitMs: ctx.codingSpec.timeLimitMs || 5000,
      onEvent: (ev) => {
        if (ev.type === 'case_result' && ev.result) {
          emitChunk({
            ...ev,
            result: redactTestCaseResult(ev.result, ctx.redactHidden)
          });
        } else {
          emitChunk(ev);
        }
      }
    });

    const safeResults = Array.isArray(execRes.results)
      ? execRes.results.map((r) => redactTestCaseResult(r, ctx.redactHidden))
      : [];

    const execProofToken =
      ctx.mode !== 'custom' && ctx.task?._id && execRes.compiled && Array.isArray(ctx.task?.codingSpec?.testCases) && ctx.task.codingSpec.testCases.length > 0
        ? sealExecutionProofToken({
            userId: req.user?._id,
            taskId: ctx.task._id,
            execDigest: computeExecutionDigest({
              language: ctx.normLang,
              entryFile: ctx.entryFile,
              files: ctx.cleanFiles,
              testCases: ctx.casesToRun,
              timeLimitMs: ctx.codingSpec.timeLimitMs || 5000
            }),
            execRes
          })
        : null;

    emitChunk({
      type: 'done',
      execReport: {
        ...execRes,
        results: safeResults,
        execProofToken,
        language: ctx.normLang,
        mode: ctx.mode,
        saruComplexity: ctx.saruComplexity
      },
      execProofToken,
      saruComplexity: ctx.saruComplexity
    });
    if (!res.writableEnded) res.end();
  } catch (error) {
    const isOverload = Boolean(error?.overloaded);
    const isInfra = !isOverload && isCompilerInfraError(error?.message);
    const payload = isOverload
      ? { message: error.message, overloaded: true, retryable: true }
      : isInfra
        ? buildCompilerInfraResponsePayload(error)
        : { message: error.message || 'Code execution failed.' };

    if (!streamOpened && !res.headersSent) {
      return res.status(isOverload || isInfra ? 503 : 500).json(payload);
    }
    emitChunk({
      type: 'error',
      status: isOverload || isInfra ? 503 : 500,
      ...payload
    });
    if (!res.writableEnded) res.end();
  }
};

// @desc    Execute terminal command in student's sandboxed IDE workspace + refresh SaRu AI Complexity
// @route   POST /api/code/terminal
// @access  Private
const executeIdeTerminal = async (req, res) => {
  try {
    const {
      taskId,
      files,
      language = 'java',
      entryFile = '',
      command = '',
      stdin = ''
    } = req.body || {};

    let cleanFiles;
    try {
      cleanFiles = sanitizeWorkspaceFiles(files);
    } catch (fileErr) {
      return res.status(400).json({ message: fileErr.message });
    }

    let task = null;
    if (taskId) {
      task = await Task.findById(taskId).select('codingSpec scheduledAt').lean();
      if (await isStudentTaskLockedBySchedule({ task, user: req.user })) {
        return res.status(403).json({ message: 'Task is locked until scheduled release time.' });
      }
    }

    const codingSpec = task?.codingSpec || {};
    const normLang = normalizeLanguage(language);

    const [termRes, saruComplexity] = await Promise.all([
      runTerminalCommand({
        files: cleanFiles,
        language: normLang,
        entryFile,
        command,
        stdin,
        timeLimitMs: codingSpec.timeLimitMs || 5000
      }),
      Promise.resolve(
        analyzeStudentCodeComplexity({
          files: cleanFiles,
          language: normLang,
          expectedTimeComplexity: codingSpec.expectedTimeComplexity || 'O(N)',
          expectedSpaceComplexity: codingSpec.expectedSpaceComplexity || 'O(1)',
          optimalApproach: codingSpec.optimalApproach || ''
        })
      )
    ]);

    res.json({
      ...termRes,
      saruComplexity
    });
  } catch (error) {
    if (isCompilerInfraError(error?.message)) {
      return res.status(503).json(buildCompilerInfraResponsePayload(error));
    }
    res.status(500).json({ message: error.message || 'Terminal execution failed.' });
  }
};

module.exports = {
  isStudentTaskLockedBySchedule,
  runCodingWorkspace,
  streamCodingWorkspace,
  executeIdeTerminal
};
