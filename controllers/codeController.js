const Task = require('../models/Task');
const Submission = require('../models/Submission');
const {
  runAgainstTestCases,
  runTerminalCommand,
  normalizeLanguage,
  sanitizeWorkspaceFiles,
  isCompilerInfraError,
  buildCompilerInfraResponsePayload
} = require('../utils/codeExecutionService');
const { analyzeStudentCodeComplexity } = require('../utils/saruCodeAnalyzer');

// @desc    Compile & run multi-file workspace against sample/custom test cases + return SaRu AI Complexity
// @route   POST /api/code/run
// @access  Private
const runCodingWorkspace = async (req, res) => {
  req.setTimeout?.(90000);
  res.setTimeout?.(90000);
  try {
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
      return res.status(400).json({ message: fileErr.message });
    }

    let task = null;
    if (taskId) {
      task = await Task.findById(taskId).lean();
      if (!task) {
        return res.status(404).json({ message: 'Coding task not found.' });
      }
      if (req.user?.role === 'student' && task.scheduledAt && new Date(task.scheduledAt).getTime() > Date.now()) {
        return res.status(403).json({ message: 'Task is locked until scheduled release time.' });
      }
    }

    const codingSpec = task?.codingSpec || {};
    const normLang = normalizeLanguage(language);
    let casesToRun = [];

    if (mode === 'custom') {
      casesToRun = [{ input: String(customStdin || ''), expectedOutput: '', isSample: true }];
    } else {
      const allCases = Array.isArray(codingSpec.testCases) ? codingSpec.testCases : [];
      if (allCases.length > 0) {
        // Evaluate all sample + hidden test cases while running; hidden case inputs/outputs stay redacted before final submission
        casesToRun = allCases;
      } else {
        casesToRun = [{ input: String(customStdin || ''), expectedOutput: '', isSample: true }];
      }
    }

    const [execRes, saruComplexity, hasLockedSubmission] = await Promise.all([
      runAgainstTestCases({
        files: cleanFiles,
        language: normLang,
        entryFile,
        testCases: casesToRun,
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
      ),
      task && req.user?.role === 'student'
        ? Submission.exists({ taskId: task._id, studentId: req.user._id, status: { $ne: 'resubmit' } })
        : Promise.resolve(false)
    ]);

    const redactHidden = req.user?.role === 'student' && !hasLockedSubmission;
    const safeResults = Array.isArray(execRes.results)
      ? execRes.results.map((r) =>
          redactHidden && r.isSample === false
            ? {
                index: r.index,
                isSample: false,
                passed: r.passed,
                status: r.status,
                runtimeMs: r.runtimeMs,
                stderr: r.stderr || ''
              }
            : r
        )
      : [];

    res.json({
      ...execRes,
      results: safeResults,
      language: normLang,
      mode,
      saruComplexity
    });
  } catch (error) {
    if (isCompilerInfraError(error?.message)) {
      return res.status(503).json(buildCompilerInfraResponsePayload(error));
    }
    res.status(500).json({ message: error.message || 'Code execution failed.' });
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
      if (task && req.user?.role === 'student' && task.scheduledAt && new Date(task.scheduledAt).getTime() > Date.now()) {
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
  runCodingWorkspace,
  executeIdeTerminal
};
