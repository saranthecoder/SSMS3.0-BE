const { normalizeIdStr } = require('./clusterHelper');

/**
 * Resolve quiz availability window ('draft' | 'closed' | 'upcoming' | 'live' | 'ended').
 */
const resolveQuizWindowState = (quiz, nowInput = new Date()) => {
  if (!quiz) return { state: 'ended', startsInMs: 0, endsInMs: 0 };
  if (quiz.status === 'draft') return { state: 'draft', startsInMs: 0, endsInMs: 0 };
  if (quiz.status === 'closed') return { state: 'closed', startsInMs: 0, endsInMs: 0 };

  const nowMs = nowInput instanceof Date ? nowInput.getTime() : new Date(nowInput).getTime();
  const startMs = quiz.startTime ? new Date(quiz.startTime).getTime() : NaN;
  const endMs = quiz.endTime ? new Date(quiz.endTime).getTime() : NaN;

  if (Number.isFinite(startMs) && nowMs < startMs) {
    return {
      state: 'upcoming',
      startsInMs: startMs - nowMs,
      endsInMs: Number.isFinite(endMs) ? Math.max(0, endMs - nowMs) : null
    };
  }
  if (Number.isFinite(endMs) && nowMs > endMs) {
    return { state: 'ended', startsInMs: 0, endsInMs: 0 };
  }
  return {
    state: 'live',
    startsInMs: 0,
    endsInMs: Number.isFinite(endMs) ? Math.max(0, endMs - nowMs) : null
  };
};

/**
 * Compute authoritative attempt expiration timestamp, capped by quiz closing time if present.
 */
const computeAttemptDeadline = (startedAt, durationMinutes, quizEndTime = null) => {
  const startMs = startedAt instanceof Date ? startedAt.getTime() : new Date(startedAt).getTime();
  const durationMs = Math.max(1, Number(durationMinutes) || 30) * 60 * 1000;
  const endMs = quizEndTime ? new Date(quizEndTime).getTime() : NaN;
  const candidate = startMs + durationMs;
  const deadlineMs = Number.isFinite(endMs) ? Math.min(candidate, endMs) : candidate;
  return new Date(Math.max(startMs, deadlineMs));
};

/**
 * Check if an active attempt has passed its server deadline (with optional grace window).
 */
const isAttemptExpired = (attempt, nowInput = new Date(), graceMs = 5000) => {
  if (!attempt?.expiresAt) return false;
  const nowMs = nowInput instanceof Date ? nowInput.getTime() : new Date(nowInput).getTime();
  const expMs = new Date(attempt.expiresAt).getTime();
  return Number.isFinite(expMs) && nowMs > expMs + Math.max(0, Number(graceMs) || 0);
};

/**
 * Order questions according to attempt.questionOrder and strip answer keys during active exam.
 */
const prepareQuestionsForStudent = (questions = [], questionOrder = [], { includeAnswers = false } = {}) => {
  const byId = new Map();
  (Array.isArray(questions) ? questions : []).forEach((q) => {
    const idStr = normalizeIdStr(q?._id);
    if (idStr) byId.set(idStr, q);
  });

  let ordered = [];
  if (Array.isArray(questionOrder) && questionOrder.length > 0) {
    for (const qId of questionOrder) {
      const match = byId.get(normalizeIdStr(qId));
      if (match) ordered.push(match);
    }
  }
  if (ordered.length === 0) {
    ordered = [...(Array.isArray(questions) ? questions : [])];
  }

  return ordered.map((q) => {
    const base = {
      _id: q._id,
      questionText: q.questionText,
      options: Array.isArray(q.options) ? q.options : [],
      marks: Number(q.marks) > 0 ? Number(q.marks) : 1
    };
    if (includeAnswers) {
      base.correctOptionIndex = q.correctOptionIndex;
      base.explanation = q.explanation || '';
    }
    return base;
  });
};

/**
 * Grade submitted answers against authoritative Quiz questions on the server.
 */
const gradeQuizAttempt = ({ questions = [], answers = [], negativeMarking = 0 } = {}) => {
  const answerMap = new Map();
  for (const ans of Array.isArray(answers) ? answers : []) {
    const qId = normalizeIdStr(ans?.questionId);
    if (qId) answerMap.set(qId, ans);
  }

  const negPenalty = Math.max(0, Number(negativeMarking) || 0);
  let totalMarks = 0;
  let rawScore = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let unansweredCount = 0;

  for (const q of Array.isArray(questions) ? questions : []) {
    const qMark = Number(q?.marks) > 0 ? Number(q.marks) : 1;
    totalMarks += qMark;

    const qId = normalizeIdStr(q?._id);
    const ans = qId ? answerMap.get(qId) : null;
    const selected = ans?.selectedOptionIndex;

    if (selected === undefined || selected === null || Number(selected) < 0) {
      unansweredCount += 1;
      continue;
    }

    if (Number(selected) === Number(q.correctOptionIndex)) {
      correctCount += 1;
      rawScore += qMark;
    } else {
      wrongCount += 1;
      rawScore -= negPenalty;
    }
  }

  const obtainedMarks = Math.max(0, Math.round(rawScore * 100) / 100);
  const percentage = totalMarks > 0
    ? Math.round((obtainedMarks / totalMarks) * 1000) / 10
    : 0;

  return {
    obtainedMarks,
    totalMarks,
    correctCount,
    wrongCount,
    unansweredCount,
    percentage
  };
};

/**
 * Determine whether the student answered every question in the quiz correctly (100% cleared).
 */
const hasClearedAllQuizQuestions = (graded = {}, totalQuestions = 0) => {
  const total = Number(totalQuestions) || 0;
  if (total <= 0) return false;
  return (
    Number(graded?.correctCount) === total &&
    Number(graded?.wrongCount || 0) === 0 &&
    Number(graded?.unansweredCount || 0) === 0
  );
};

/**
 * Compute updated violation state. When `warningOnly` is true, records the warning without
 * ever terminating, locking, or auto-submitting the student's exam attempt.
 */
const evaluateViolationOutcome = ({
  currentViolationCount = 0,
  maxViolationsAllowed = 3,
  autoSubmitOnMaxViolations = true,
  warningOnly = false
} = {}) => {
  const nextCount = Math.max(0, Number(currentViolationCount) || 0) + 1;
  if (warningOnly) {
    return {
      violationCount: nextCount,
      reachedLimit: false,
      nextStatus: 'in_progress',
      shouldAutoSubmit: false,
      shouldLock: false
    };
  }
  const maxAllowed = Math.max(1, Number(maxViolationsAllowed) || 3);
  const reachedLimit = nextCount >= maxAllowed;

  if (!reachedLimit) {
    return {
      violationCount: nextCount,
      reachedLimit: false,
      nextStatus: 'in_progress',
      shouldAutoSubmit: false,
      shouldLock: false
    };
  }

  return {
    violationCount: nextCount,
    reachedLimit: true,
    nextStatus: autoSubmitOnMaxViolations ? 'auto_submitted' : 'locked',
    shouldAutoSubmit: Boolean(autoSubmitOnMaxViolations),
    shouldLock: !autoSubmitOnMaxViolations
  };
};

/**
 * Summarize a student's attempts for a quiz (active attempt, latest, best score, unlimited or capped tries).
 */
const summarizeStudentQuizAttempts = (attempts = [], maxAttempts = null) => {
  const isUnlimited = maxAttempts === null || maxAttempts === undefined || Number(maxAttempts) <= 0;
  const safeMax = isUnlimited ? null : Math.max(1, Number(maxAttempts));
  const sorted = [...(Array.isArray(attempts) ? attempts : [])].sort(
    (a, b) => (Number(a.attemptNumber) || 1) - (Number(b.attemptNumber) || 1)
  );

  const activeAttempt = sorted.find(a => a.status === 'in_progress') || null;
  const latestAttempt = sorted.length > 0 ? sorted[sorted.length - 1] : null;
  const finishedAttempts = sorted.filter(a => a.status === 'submitted' || a.status === 'auto_submitted');

  let bestAttempt = null;
  for (const att of finishedAttempts) {
    if (!bestAttempt || Number(att.obtainedMarks || 0) > Number(bestAttempt.obtainedMarks || 0)) {
      bestAttempt = att;
    }
  }

  const attemptsUsed = sorted.length;
  const isLocked = latestAttempt?.status === 'locked';
  const remainingAttempts = isUnlimited
    ? null
    : isLocked
    ? 0
    : Math.max(0, safeMax - attemptsUsed);

  const attemptHistory = sorted.map((a) => ({
    _id: a._id,
    attemptNumber: a.attemptNumber || 1,
    status: a.status,
    obtainedMarks: a.obtainedMarks || 0,
    totalMarks: a.totalMarks || 0,
    percentage: a.percentage || 0,
    correctCount: a.correctCount || 0,
    wrongCount: a.wrongCount || 0,
    unansweredCount: a.unansweredCount || 0,
    violationCount: a.violationCount || 0,
    coinsAwarded: a.coinsAwarded || 0,
    xpAwarded: a.xpAwarded || 0,
    startedAt: a.startedAt || null,
    submittedAt: a.submittedAt || null
  }));

  return {
    attemptsUsed,
    maxAttempts: safeMax,
    isUnlimited,
    remainingAttempts,
    canReattempt: !activeAttempt && !isLocked && (isUnlimited || attemptsUsed < safeMax),
    activeAttempt,
    latestAttempt,
    bestAttempt,
    attemptHistory,
    totalCoinsAwarded: sorted.reduce((sum, a) => sum + (Number(a.coinsAwarded) || 0), 0),
    totalXpAwarded: sorted.reduce((sum, a) => sum + (Number(a.xpAwarded) || 0), 0)
  };
};

const summarizeQuestionConcept = (text = '', maxLen = 44) => {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'Concept question';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
};

const SUBTOPIC_RULES = [
  { topic: 'Tables & Lists', regex: /\b(table|caption|thead|tbody|tfoot|tr|td|th|dl|dt|dd|ol|ul|li|list)\b/i },
  { topic: 'Forms & Inputs', regex: /\b(form|input|select|option|optgroup|textarea|readonly|disabled|placeholder|date|checkbox|radio|fieldset)\b/i },
  { topic: 'Media & Embeds', regex: /\b(img|image|map|area|audio|video|autoplay|controls|iframe|src|canvas|svg|track|source|embed|poster)\b/i },
  { topic: 'Semantic & Links', regex: /\b(link|href|anchor|dialog|details|summary|template|blockquote|quote|abbr|mark|semantic|attribute|tag|id|class|alt)\b/i },
  { topic: 'CSS & Styling', regex: /\b(css|flex|grid|margin|padding|display|position|z-index|selector|specificity|box model|responsive)\b/i },
  { topic: 'JS & DOM', regex: /\b(javascript|promise|async|await|closure|hoisting|event|dom|callback|prototype|es6|arrow|spread)\b/i },
  { topic: 'React & UI', regex: /\b(react|hook|usestate|useeffect|props|jsx|component|context|redux|virtual dom)\b/i },
  { topic: 'HTTP & APIs', regex: /\b(http|rest|idempotent|status code|header|cors|cookie|jwt|endpoint|get|post|put|patch|delete)\b/i },
  { topic: 'Databases & SQL', regex: /\b(sql|nosql|mongo|query|index|join|primary key|foreign key|schema|transaction|acid)\b/i },
  { topic: 'DSA & Complexity', regex: /\b(complexity|big-o|o\(|binary search|sort|recursion|dynamic programming|greedy|array|linked list|stack|queue|tree|graph|heap|hash)\b/i },
  { topic: 'OOP & Core CS', regex: /\b(inheritance|polymorphism|encapsulation|abstraction|class|object|thread|process|deadlock)\b/i }
];

const classifyQuestionSubtopic = (question = {}, idx = 0, totalQuestions = 1, fallbackTopic = 'Core Concepts') => {
  const combined = `${question?.questionText || ''} ${question?.explanation || ''}`;
  for (const rule of SUBTOPIC_RULES) {
    if (rule.regex.test(combined)) {
      return rule.topic;
    }
  }
  if (totalQuestions > 12) {
    const bucketSize = Math.ceil(totalQuestions / 4);
    const bucketIdx = Math.floor(idx / bucketSize);
    const startQ = bucketIdx * bucketSize + 1;
    const endQ = Math.min(totalQuestions, (bucketIdx + 1) * bucketSize);
    return `Part ${bucketIdx + 1} (Q${startQ}-Q${endQ})`;
  }
  return fallbackTopic || 'General Concepts';
};

/**
 * Generate concise Strength & Weakness overall topic analysis + chart series tagged `Review by "SaRu AI"`.
 */
const generateSaRuAiTopicReview = ({ quiz = {}, attempt = {}, attemptHistory = [], questions = [] } = {}) => {
  const topicLabel = String(quiz?.title || 'Daily Topic Self-Assessment').trim();
  const pct = Number(attempt?.percentage) || 0;
  const correctCount = Number(attempt?.correctCount) || 0;
  const wrongCount = Number(attempt?.wrongCount) || 0;
  const unansweredCount = Number(attempt?.unansweredCount) || 0;
  const qList = Array.isArray(questions) ? questions : [];
  const totalQuestions = qList.length > 0 ? qList.length : correctCount + wrongCount + unansweredCount;

  let masteryLevel = 'Developing';
  let verdict = `You scored ${pct}% (${correctCount}/${totalQuestions} correct) on "${topicLabel}".`;
  if (pct >= 85) {
    masteryLevel = 'Strong Mastery';
    verdict = `Strong command of "${topicLabel}" with ${pct}% overall accuracy (${correctCount}/${totalQuestions} correct).`;
  } else if (pct >= 65) {
    masteryLevel = 'Good Foundation';
    verdict = `Solid overall performance on "${topicLabel}" (${pct}%), with ${wrongCount + unansweredCount} question(s) left to master.`;
  } else if (pct >= 40) {
    masteryLevel = 'Moderate / Mixed';
    verdict = `Moderate clarity on "${topicLabel}" (${pct}%). Focusing on the weakest topic clusters below will boost your score quickly.`;
  } else {
    masteryLevel = 'Needs Revision';
    verdict = `"${topicLabel}" requires focused revision (${pct}%, ${correctCount}/${totalQuestions} correct). Prioritize high-miss topics first and reattempt.`;
  }

  const answerMap = new Map();
  (attempt?.answers || []).forEach((a) => {
    answerMap.set(normalizeIdStr(a.questionId), a);
  });

  // Group outcomes by sub-topic + collect at most 3 concrete examples for revision hint
  const topicStatsMap = new Map();
  const sampleMissed = [];
  const sampleMastered = [];

  qList.forEach((q, idx) => {
    const ans = answerMap.get(normalizeIdStr(q._id)) || {};
    const selected = ans.selectedOptionIndex;
    const isAnswered = selected !== null && selected !== undefined && Number(selected) >= 0;
    const isCorrect = isAnswered && Number(selected) === Number(q.correctOptionIndex);

    const subtopic = classifyQuestionSubtopic(q, idx, totalQuestions, topicLabel);
    if (!topicStatsMap.has(subtopic)) {
      topicStatsMap.set(subtopic, { topic: subtopic, total: 0, correct: 0, wrong: 0, skipped: 0 });
    }
    const bucket = topicStatsMap.get(subtopic);
    bucket.total += 1;

    const correctOpt = Array.isArray(q.options) ? q.options[q.correctOptionIndex] : '';
    if (isCorrect) {
      bucket.correct += 1;
      if (sampleMastered.length < 3) {
        sampleMastered.push(`Q${idx + 1} (${summarizeQuestionConcept(q.questionText, 36)})`);
      }
    } else if (isAnswered) {
      bucket.wrong += 1;
      if (sampleMissed.length < 3) {
        sampleMissed.push(`Q${idx + 1}: "${correctOpt}"`);
      }
    } else {
      bucket.skipped += 1;
      if (sampleMissed.length < 3) {
        sampleMissed.push(`Q${idx + 1}: "${correctOpt}"`);
      }
    }
  });

  // If everything fell into a single bucket on a large quiz, split into clean Q-range sections for chart depth
  let topicBreakdown = Array.from(topicStatsMap.values()).map(b => ({
    ...b,
    accuracyPct: b.total > 0 ? Math.round((b.correct / b.total) * 100) : 0
  }));

  if (topicBreakdown.length === 1 && totalQuestions >= 10) {
    const chunkCount = Math.min(5, Math.ceil(totalQuestions / 10));
    const chunkSize = Math.ceil(totalQuestions / chunkCount);
    topicBreakdown = [];
    for (let c = 0; c < chunkCount; c += 1) {
      const start = c * chunkSize;
      const slice = qList.slice(start, start + chunkSize);
      if (!slice.length) continue;
      let cor = 0;
      let wrg = 0;
      let skp = 0;
      slice.forEach((q) => {
        const ans = answerMap.get(normalizeIdStr(q._id)) || {};
        const sel = ans.selectedOptionIndex;
        if (sel === null || sel === undefined || Number(sel) < 0) skp += 1;
        else if (Number(sel) === Number(q.correctOptionIndex)) cor += 1;
        else wrg += 1;
      });
      topicBreakdown.push({
        topic: `Q${start + 1}–Q${start + slice.length}`,
        total: slice.length,
        correct: cor,
        wrong: wrg,
        skipped: skp,
        accuracyPct: Math.round((cor / slice.length) * 100)
      });
    }
  } else {
    topicBreakdown.sort((a, b) => b.total - a.total);
    topicBreakdown = topicBreakdown.slice(0, 6);
  }

  // Synthesize max 4 concise Strengths (NO per-question dumps)
  const strengths = [];
  const strongTopics = [...topicBreakdown]
    .filter(t => t.correct > 0 && t.accuracyPct >= 60)
    .sort((a, b) => b.accuracyPct - a.accuracyPct || b.correct - a.correct);

  if (strongTopics.length > 0) {
    const topLabel = strongTopics.slice(0, 2).map(t => `${t.topic} (${t.correct}/${t.total} • ${t.accuracyPct}%)`).join(' & ');
    strengths.push(`Strongest areas: ${topLabel}.`);
  }

  const attemptedCount = correctCount + wrongCount;
  if (totalQuestions > 0 && attemptedCount === totalQuestions) {
    strengths.push(`Full engagement: attempted all ${totalQuestions} questions with zero skips.`);
  } else if (totalQuestions > 0 && attemptedCount >= totalQuestions * 0.7) {
    strengths.push(`Good test coverage: attempted ${attemptedCount} of ${totalQuestions} questions (${Math.round((attemptedCount / totalQuestions) * 100)}%).`);
  }

  if (wrongCount === 0 && correctCount > 0) {
    strengths.push('High precision: zero wrong answers and zero negative-mark penalties.');
  }

  const finishedHistory = (Array.isArray(attemptHistory) ? attemptHistory : [])
    .filter(a => a.status === 'submitted' || a.status === 'auto_submitted')
    .sort((a, b) => (Number(a.attemptNumber) || 1) - (Number(b.attemptNumber) || 1));
  const currentNo = Number(attempt?.attemptNumber) || 1;
  const currentIdxInHist = finishedHistory.findIndex(a => Number(a.attemptNumber) === currentNo);
  if (currentIdxInHist > 0) {
    const prevAttempt = finishedHistory[currentIdxInHist - 1];
    const delta = Math.round((pct - Number(prevAttempt.percentage || 0)) * 10) / 10;
    if (delta > 0) {
      strengths.push(`Strong growth: improved +${delta}% over Attempt #${prevAttempt.attemptNumber} (${prevAttempt.percentage}% -> ${pct}%).`);
    }
  }

  if (attempt?.startedAt && attempt?.submittedAt) {
    const spentSec = Math.max(0, Math.floor((new Date(attempt.submittedAt).getTime() - new Date(attempt.startedAt).getTime()) / 1000));
    const allowedSec = Math.max(1, Number(quiz?.durationMinutes) || 30) * 60;
    if (spentSec <= allowedSec * 0.65 && pct >= 60) {
      strengths.push(`Efficient pacing: finished in ${Math.floor(spentSec / 60)}m ${spentSec % 60}s of ${quiz?.durationMinutes || 30} min.`);
    }
  }

  if (sampleMastered.length > 0 && strengths.length < 2) {
    strengths.push(`Demonstrated recall on ${sampleMastered.join(', ')}.`);
  }
  if (strengths.length === 0) {
    strengths.push(`Baseline established on Attempt #${currentNo} (${totalQuestions} questions assessed) — ready for targeted revision.`);
  }

  // Synthesize max 4 concise Weaknesses (NO per-question dumps)
  const weaknesses = [];
  const weakTopics = [...topicBreakdown]
    .filter(t => t.wrong + t.skipped > 0 && t.accuracyPct < 70)
    .sort((a, b) => a.accuracyPct - b.accuracyPct || (b.wrong + b.skipped) - (a.wrong + a.skipped));

  if (weakTopics.length > 0) {
    const weakList = weakTopics.slice(0, 2).map(t => `${t.topic} (${t.accuracyPct}% acc, ${t.wrong + t.skipped} missed)`).join('; ');
    weaknesses.push(`Priority weak areas: ${weakList}.`);
  }

  if (unansweredCount > 0 && totalQuestions > 0) {
    const skipPct = Math.round((unansweredCount / totalQuestions) * 100);
    weaknesses.push(`Skipped ${unansweredCount}/${totalQuestions} questions (${skipPct}% unattempted), missing potential marks.`);
  }

  if (wrongCount > 0) {
    const errRate = attemptedCount > 0 ? Math.round((wrongCount / attemptedCount) * 100) : 0;
    weaknesses.push(`${wrongCount} incorrect response(s) (${errRate}% error rate across attempted questions).`);
  }

  if (sampleMissed.length > 0) {
    weaknesses.push(`Sample concepts to revise first: ${sampleMissed.join(', ')}.`);
  }

  if (Number(attempt?.violationCount) > 0 && weaknesses.length < 4) {
    weaknesses.push(`${attempt.violationCount} proctoring warning(s) logged — keep single face & quiet focus.`);
  }

  if (weaknesses.length === 0) {
    weaknesses.push(`No weak areas detected in Attempt #${currentNo} for "${topicLabel}".`);
  }

  const actionPlan = [];
  if (wrongCount > 0 || unansweredCount > 0) {
    actionPlan.push(`Focus revision on ${weakTopics[0]?.topic || topicLabel} first, then reattempt to lift overall accuracy above 85%.`);
    actionPlan.push(`Use the Wrong/Skipped filter below to verify explanations for the ${wrongCount + unansweredCount} missed question(s).`);
  } else {
    actionPlan.push(`Full mastery achieved on "${topicLabel}" — proceed to coding challenges or mock drives.`);
  }

  const attemptTrend = finishedHistory.map(a => ({
    name: `#${a.attemptNumber}`,
    percentage: Number(a.percentage) || 0,
    obtainedMarks: Number(a.obtainedMarks) || 0,
    totalMarks: Number(a.totalMarks) || 0
  }));

  return {
    reviewerTag: 'Review by "SaRu AI"',
    topicLabel,
    masteryLevel,
    verdict,
    accuracyPct: pct,
    strengths: strengths.slice(0, 4),
    weaknesses: weaknesses.slice(0, 4),
    actionPlan: actionPlan.slice(0, 2),
    charts: {
      topicBreakdown,
      attemptTrend,
      responseSummary: [
        { name: 'Correct', value: correctCount },
        { name: 'Wrong', value: wrongCount },
        { name: 'Skipped', value: unansweredCount }
      ]
    }
  };
};

module.exports = {
  resolveQuizWindowState,
  computeAttemptDeadline,
  isAttemptExpired,
  prepareQuestionsForStudent,
  gradeQuizAttempt,
  hasClearedAllQuizQuestions,
  evaluateViolationOutcome,
  summarizeStudentQuizAttempts,
  generateSaRuAiTopicReview
};
