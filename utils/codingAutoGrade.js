const { buildDefaultStarterCode } = require('./codingSheetParser');

/**
 * Strip hidden test case raw input/expectedOutput before returning coding tasks to students
 * prior to submission, while preserving sample cases and summary counts (or revealing all after submit).
 */
const redactCodingTaskForStudent = (taskObj, { revealHidden = false } = {}) => {
  if (!taskObj || taskObj.taskType !== 'coding' || !taskObj.codingSpec) return taskObj;
  const spec = taskObj.codingSpec;
  const allCases = Array.isArray(spec.testCases) ? spec.testCases : [];
  const sampleCases = allCases.filter((tc) => tc && tc.isSample !== false);
  const hiddenCount = Math.max(0, allCases.length - sampleCases.length);
  const defLang = spec.defaultLanguage || (Array.isArray(spec.allowedLanguages) && spec.allowedLanguages[0]) || 'java';
  const starterFiles = Array.isArray(spec.starterFiles) && spec.starterFiles.length > 0
    ? spec.starterFiles
    : [buildDefaultStarterCode(defLang)];

  return {
    ...taskObj,
    codingSpec: {
      ...spec,
      starterFiles,
      optimalApproach: undefined, // Revealed selectively by SaRu AI coaching feedback
      testCases: revealHidden ? allCases : sampleCases,
      sampleCount: sampleCases.length,
      hiddenCount,
      totalTestCases: allCases.length
    }
  };
};

/**
 * Compute authoritative marks and structured SaRu AI grading feedback from test case results.
 */
const computeCodingAutoGrade = ({
  passedCount = 0,
  totalCount = 0,
  maxMarks = 10,
  latePenalty = 0,
  language = 'java',
  saruComplexity = null
}) => {
  const safeMax = Number(maxMarks) > 0 ? Number(maxMarks) : 10;
  const safeTotal = Math.max(0, Number(totalCount) || 0);
  const safePassed = Math.min(safeTotal, Math.max(0, Number(passedCount) || 0));

  const ratio = safeTotal > 0 ? safePassed / safeTotal : 1;
  const rawMarks = Math.round((ratio * safeMax) * 100) / 100;
  const effectivePenalty = Math.max(0, Number(latePenalty) || 0);
  const finalMarks = Math.max(0, Math.round((rawMarks - effectivePenalty) * 100) / 100);
  const passPercent = safeTotal > 0 ? Math.round(ratio * 1000) / 10 : 100;

  const tcSummary = saruComplexity
    ? `TC: ${saruComplexity.timeComplexity} (Target: ${saruComplexity.expectedTimeComplexity || '—'}) | SC: ${saruComplexity.spaceComplexity} (Target: ${saruComplexity.expectedSpaceComplexity || '—'})`
    : '';
  const advice = saruComplexity?.recommendation ? `\nSaRu AI Review: ${saruComplexity.recommendation}` : '';
  const penaltyNote = effectivePenalty > 0
    ? `\n[SaRu AI Grading Late Penalty: -${effectivePenalty} mark(s). Original: ${rawMarks}, Final: ${finalMarks}]`
    : '';

  const feedback = `Evaluated by SaRu AI Coding Auto-Grader — Passed ${safePassed}/${safeTotal} Test Cases (${passPercent}%) in ${String(language).toUpperCase()}.${tcSummary ? `\n${tcSummary}` : ''}${advice}${penaltyNote}`;

  return {
    passedCount: safePassed,
    totalCount: safeTotal,
    passPercent,
    rawMarks,
    latePenalty: effectivePenalty,
    finalMarks,
    maxMarks: safeMax,
    feedback
  };
};

module.exports = {
  redactCodingTaskForStudent,
  computeCodingAutoGrade
};
