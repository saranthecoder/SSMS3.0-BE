const { getISTDateStr, resolveSpecialDayContext } = require('./workloadBonusHelper');

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'have', 'are', 'was',
  'were', 'will', 'what', 'when', 'where', 'which', 'about', 'task', 'write', 'create', 'make',
  'using', 'use', 'submit', 'please', 'given', 'find', 'print', 'show', 'explain', 'note',
  'notes', 'code', 'program', 'java', 'problem', 'solution', 'batch', 'cluster'
]);

const LOW_EFFORT_VALUES = new Set([
  'ok', 'okay', 'done', 'completed', 'complete', 'finished', 'yes', 'no', 'na', 'n/a',
  'none', 'nil', 'test', 'testing', 'asdf', 'qwerty', 'hello', 'hi', 'idk', 'submitted'
]);

const stripHtmlText = (raw = '') => String(raw || '')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<\/(p|div|li|h[1-6]|tr|pre|blockquote)>/gi, '\n')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/gi, ' ')
  .replace(/&amp;/gi, '&')
  .replace(/&lt;/gi, '<')
  .replace(/&gt;/gi, '>')
  .replace(/&quot;/gi, '"')
  .replace(/&#39;/gi, "'")
  .replace(/[ \t]+/g, ' ')
  .replace(/\n{3,}/g, '\n\n')
  .trim();

const extractTopicKeywords = (title = '', description = '') => {
  // Remove sequential stream prefixes like W4D2T16C_A
  const cleanedTitle = String(title || '').replace(/\bW\d+D\d+T\d+(?:C[_ -]?[AB])?\b/gi, ' ');
  const combined = `${cleanedTitle} ${stripHtmlText(description).slice(0, 600)}`.toLowerCase();
  const tokens = combined.match(/[a-z][a-z0-9+#.-]{2,}/g) || [];
  const seen = new Set();
  const keywords = [];
  for (const tok of tokens) {
    if (STOP_WORDS.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    keywords.push(tok);
    if (keywords.length >= 14) break;
  }
  return keywords;
};

const isValidHttpUrl = (val = '') => {
  try {
    const u = new URL(String(val || '').trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
};

const classifyUrlHost = (rawUrl = '') => {
  try {
    const host = new URL(String(rawUrl).trim()).hostname.toLowerCase();
    if (host.includes('github.com') || host.includes('gitlab.com')) return 'Git repository';
    if (host.includes('vercel.app') || host.includes('netlify.app') || host.includes('onrender.com') || host.includes('github.io')) {
      return 'live deployment';
    }
    if (host.includes('docs.google.com') || host.includes('drive.google.com')) return 'Google Workspace document';
    if (host.includes('figma.com')) return 'Figma design';
    if (host.includes('colab.research.google.com') || host.includes('kaggle.com')) return 'notebook';
    return host;
  } catch {
    return 'external link';
  }
};

const roundMarks = (val) => Math.round(Number(val || 0) * 100) / 100;

/**
 * Evaluates a regular (text, link, multi-link, or file) task submission deterministically
 * and produces a structured SaRu AI review and grade respecting late-submission penalties.
 */
const evaluateTaskSubmissionWithSaruAI = ({
  task = {},
  submission = {},
  effectiveTaskTitle = '',
  latePenalty = 0,
  delayHours = 0
} = {}) => {
  const maxMarks = Number(task?.maxMarks) > 0 ? Number(task.maxMarks) : 10;
  const titleLabel = effectiveTaskTitle || task?.title || 'Task';
  const taskKeywords = extractTopicKeywords(titleLabel, task?.description || '');
  const remarksText = String(submission?.remarks || '').trim();
  const penalty = Math.max(0, Number(latePenalty) || 0);
  const effectiveDelayHours = Math.max(0, Number(delayHours) || penalty);

  const reqLinks = Array.isArray(task?.requiredLinks) ? task.requiredLinks : [];
  const submittedLinks = Array.isArray(submission?.submittedLinks) ? submission.submittedLinks : [];
  const plainText = stripHtmlText(submission?.textContent || '');
  const singleLink = String(submission?.linkUrl || submission?.githubLink || submission?.liveLink || '').trim();
  const fileUrl = String(submission?.fileUrl || '').trim();

  let qualityRatio = 0.85;
  const highlights = [];
  let advice = 'Clean submission meeting task requirements.';

  if (reqLinks.length > 0 || submittedLinks.length > 0) {
    const mandatoryLabels = reqLinks.filter(r => r && r.isMandatory !== false).map(r => String(r.label || '').trim()).filter(Boolean);
    const providedValid = submittedLinks.filter(sl => sl && isValidHttpUrl(sl.url));
    const missingMandatory = mandatoryLabels.filter(lbl => !providedValid.some(p => String(p.label || '').trim() === lbl));

    if (providedValid.length === 0) {
      qualityRatio = 0.35;
      highlights.push('Deliverables: No valid submission URLs were detected.');
      advice = 'Attach accessible https:// links matching each requested deliverable.';
    } else if (missingMandatory.length > 0) {
      const presentRatio = Math.max(0.5, (reqLinks.length - missingMandatory.length) / Math.max(1, reqLinks.length));
      qualityRatio = Math.min(0.85, presentRatio);
      highlights.push(`Deliverables: Received ${providedValid.length} valid link(s); missing mandatory item(s): ${missingMandatory.join(', ')}.`);
      advice = `Add the remaining required link(s) (${missingMandatory.join(', ')}) for full credit.`;
    } else {
      const hostDescriptions = providedValid.slice(0, 3).map(l => `${l.label || 'Link'} (${classifyUrlHost(l.url)})`);
      qualityRatio = remarksText.length >= 10 || providedValid.length >= reqLinks.length ? 1.0 : 0.95;
      highlights.push(`Deliverables: All mandatory links verified (${hostDescriptions.join(', ')}).`);
      if (remarksText) {
        highlights.push(`Notes: Student summary included (${remarksText.slice(0, 80)}${remarksText.length > 80 ? '...' : ''}).`);
      }
      advice = `Complete submission for "${titleLabel}". Great job providing all requested deliverables.`;
    }
  } else if (submission?.submissionType === 'link' || (!plainText && singleLink)) {
    if (!isValidHttpUrl(singleLink)) {
      qualityRatio = 0.35;
      highlights.push('Link Review: Submitted reference is missing a valid http/https URL.');
      advice = 'Submit a valid, accessible project or document URL.';
    } else {
      const hostKind = classifyUrlHost(singleLink);
      qualityRatio = remarksText.length >= 12 ? 1.0 : 0.95;
      highlights.push(`Link Review: Valid ${hostKind} link submitted (${singleLink.slice(0, 70)}${singleLink.length > 70 ? '...' : ''}).`);
      if (remarksText) {
        highlights.push(`Student Summary: "${remarksText.slice(0, 90)}${remarksText.length > 90 ? '...' : ''}".`);
      } else {
        advice = 'Verified link received. Adding short implementation notes in remarks can make future reviews even clearer.';
      }
    }
  } else if (submission?.submissionType === 'file' || fileUrl) {
    if (!fileUrl) {
      qualityRatio = 0.35;
      highlights.push('Attachment Review: Expected file upload URL was empty.');
      advice = 'Verify your file finished uploading before submitting.';
    } else {
      const extMatch = fileUrl.split('?')[0].match(/\.([a-z0-9]{1,8})$/i);
      const ext = extMatch ? extMatch[1].toUpperCase() : 'FILE';
      qualityRatio = remarksText.length >= 10 ? 1.0 : 0.95;
      highlights.push(`Attachment Review: Uploaded ${ext} deliverable received cleanly.`);
      if (remarksText) {
        highlights.push(`Student Remarks: "${remarksText.slice(0, 90)}${remarksText.length > 90 ? '...' : ''}".`);
      }
      advice = `Attachment reviewed and recorded for "${titleLabel}".`;
    }
  } else {
    // Text / written / code response evaluation
    const words = plainText.match(/\S+/g) || [];
    const wordCount = words.length;
    const lines = plainText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const lowerText = plainText.toLowerCase();
    const compactLower = lowerText.replace(/[^a-z0-9]/g, '');
    const isLowEffort = wordCount < 3 || LOW_EFFORT_VALUES.has(lowerText) || /^(.)\1{3,}$/.test(compactLower);

    const matchedKeywords = taskKeywords.filter(kw => lowerText.includes(kw));
    const hasCodeOrStructuredWork = /```|<pre|public\s+class|function\s+|const\s+|let\s+|def\s+|import\s+|return\s+|SELECT\s+|System\.out/i.test(String(submission?.textContent || '')) || lines.length >= 3;

    if (isLowEffort) {
      qualityRatio = 0.3;
      highlights.push(`Content Review: Very brief or placeholder response (${wordCount} word${wordCount === 1 ? '' : 's'}).`);
      advice = 'Provide a complete explanation, steps, or working output aligned with the task instructions.';
    } else if (wordCount < 10 && !hasCodeOrStructuredWork) {
      qualityRatio = matchedKeywords.length > 0 ? 0.65 : 0.55;
      highlights.push(`Content Review: Concise response (${wordCount} words${matchedKeywords.length > 0 ? `, covers ${matchedKeywords.slice(0, 3).join(', ')}` : ''}).`);
      advice = 'Consider elaborating with key reasoning, examples, or verification details for top marks.';
    } else {
      let score = 0.85;
      if (wordCount >= 25 || hasCodeOrStructuredWork) score += 0.05;
      if (matchedKeywords.length >= 2 || (taskKeywords.length === 0 && wordCount >= 18)) score += 0.05;
      if (wordCount >= 45 || (lines.length >= 4 && matchedKeywords.length >= 1)) score += 0.05;
      qualityRatio = Math.min(1.0, score);

      const topicNote = matchedKeywords.length > 0
        ? `Addresses relevant topic concepts (${matchedKeywords.slice(0, 4).join(', ')}).`
        : 'Well-formed submission covering prompt expectations.';
      highlights.push(`Content Review: Clear response (${wordCount} word${wordCount === 1 ? '' : 's'}, ${lines.length} line${lines.length === 1 ? '' : 's'}). ${topicNote}`);
      if (qualityRatio >= 0.98) {
        advice = `Strong, well-structured work for "${titleLabel}". Keep up this level of detail!`;
      } else {
        advice = `Solid answer for "${titleLabel}". Adding concrete edge cases or examples can elevate it further.`;
      }
    }
  }

  const rawMarks = Math.min(
    maxMarks,
    Math.max(0, roundMarks(Math.round(qualityRatio * maxMarks * 2) / 2))
  );
  const finalMarks = penalty > 0 ? Math.max(0, roundMarks(rawMarks - penalty)) : rawMarks;
  const scorePct = maxMarks > 0 ? Math.round((finalMarks / maxMarks) * 100) : 0;
  const timelinessLabel = penalty > 0
    ? `Submitted Late (-${penalty} mark${penalty === 1 ? '' : 's'} for ${effectiveDelayHours}h delay)`
    : 'Submitted On Time';

  const penaltyLine = penalty > 0
    ? `\n[SaRu AI Grading Late Penalty: -${penalty} mark(s) for ${effectiveDelayHours} hr(s) delay. Original: ${rawMarks}, Final: ${finalMarks}]`
    : '';

  const feedback = [
    `[SaRu AI Auto-Review] Score: ${finalMarks} / ${maxMarks} (${scorePct}%) — ${timelinessLabel}`,
    ...highlights.map(h => `• ${h}`),
    `• Feedback: ${advice}`
  ].join('\n') + penaltyLine;

  return {
    rawMarks,
    finalMarks,
    maxMarks,
    scorePct,
    latePenalty: penalty,
    delayHours: effectiveDelayHours,
    feedback,
    evaluationSource: 'saru_ai',
    evaluatedByName: 'SaRu AI'
  };
};

/**
 * Resolve Special Day coin multiplier for a task completion timestamp in IST.
 * Priority: Festival Special (3x, Purple Gold) > Sunday Special (2x, Gold) > Normal (1x).
 */
const resolveTaskCoinMultiplier = (rewardDate = null, festivalDates = []) => {
  if (!rewardDate) {
    return { multiplier: 1, isSundaySpecial: false, isFestivalSpecial: false, festivalName: null, specialTheme: null };
  }
  const parsed = new Date(rewardDate);
  if (Number.isNaN(parsed.getTime())) {
    return { multiplier: 1, isSundaySpecial: false, isFestivalSpecial: false, festivalName: null, specialTheme: null };
  }
  const special = resolveSpecialDayContext({ dateStr: getISTDateStr(parsed), festivalDates });
  return {
    multiplier: special.multiplier,
    isSundaySpecial: special.isSundaySpecial,
    isFestivalSpecial: special.isFestivalSpecial,
    festivalName: special.festivalName,
    specialTheme: special.theme
  };
};

/**
 * Shared Coin & XP calculation for graded task submissions (single source of truth across
 * auto-review on submit, batch SaRu AI evaluation, and manual mentor grading).
 */
const computeTaskRewardTargets = ({
  task = {},
  rawMarks = 0,
  finalMarks = 0,
  rewardDate = null,
  coinMultiplier = null,
  festivalDates = []
} = {}) => {
  const maxMarks = Number(task?.maxMarks) > 0 ? Number(task.maxMarks) : 100;
  const percentage = maxMarks > 0 ? (Number(rawMarks) / maxMarks) * 100 : 0;
  const isProject = task?.category === 'Project';
  const coinMeta = coinMultiplier != null
    ? {
      multiplier: Math.max(1, Number(coinMultiplier) || 1),
      isSundaySpecial: Number(coinMultiplier) === 2,
      isFestivalSpecial: Number(coinMultiplier) >= 3,
      festivalName: null,
      specialTheme: Number(coinMultiplier) >= 3 ? 'purple-gold' : Number(coinMultiplier) === 2 ? 'gold' : null
    }
    : resolveTaskCoinMultiplier(rewardDate, festivalDates);

  if (!isProject) {
    return {
      maxMarks,
      percentage,
      coinMultiplier: coinMeta.multiplier,
      isSundaySpecial: coinMeta.isSundaySpecial,
      isFestivalSpecial: coinMeta.isFestivalSpecial,
      festivalName: coinMeta.festivalName,
      specialTheme: coinMeta.specialTheme,
      targetCoins: Math.max(0, Math.round(Number(finalMarks) * 10 * coinMeta.multiplier)),
      targetXP: Math.max(0, Math.round(Number(finalMarks) * 15))
    };
  }

  let baseXP = Math.round(maxMarks * 15);
  let baseCoins = maxMarks * 10;
  const titleLower = String(task?.title || '').toLowerCase();
  if (titleLower.includes('final') || titleLower.includes('capstone')) {
    baseXP = Math.max(5000, maxMarks * 15);
    baseCoins = Math.max(2500, maxMarks * 10);
  } else if (titleLower.includes('large') || maxMarks >= 100) {
    baseXP = Math.max(1500, maxMarks * 15);
    baseCoins = Math.max(700, maxMarks * 10);
  } else {
    baseXP = Math.max(500, maxMarks * 15);
    baseCoins = Math.max(250, maxMarks * 10);
  }

  let multiplier = 0.10;
  if (percentage >= 90) multiplier = 1.0;
  else if (percentage >= 70) multiplier = 0.70;
  else if (percentage >= 50) multiplier = 0.50;

  return {
    maxMarks,
    percentage,
    coinMultiplier: coinMeta.multiplier,
    isSundaySpecial: coinMeta.isSundaySpecial,
    isFestivalSpecial: coinMeta.isFestivalSpecial,
    festivalName: coinMeta.festivalName,
    specialTheme: coinMeta.specialTheme,
    targetCoins: Math.max(0, Math.round(baseCoins * multiplier * coinMeta.multiplier)),
    targetXP: Math.max(0, Math.round(baseXP * multiplier))
  };
};

const toValidMs = (value) => {
  if (!value) return 0;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : 0;
};

/**
 * Return the latest submission or grading timestamp in milliseconds for descending sort.
 */
const getGradeSortTimestampMs = (grade) => Math.max(
  toValidMs(grade?.submissionId?.submittedAt),
  toValidMs(grade?.reviewedAt),
  toValidMs(grade?.updatedAt),
  toValidMs(grade?.createdAt)
);

/**
 * Sort student task grades so the most recently submitted/graded entry appears first.
 */
const sortGradesLatestFirst = (grades = []) => {
  if (!Array.isArray(grades)) return [];
  return [...grades].sort((a, b) => {
    const diff = getGradeSortTimestampMs(b) - getGradeSortTimestampMs(a);
    if (diff !== 0) return diff;
    return String(b?._id || '').localeCompare(String(a?._id || ''));
  });
};

/**
 * Exclude orphaned grades whose submission or underlying Task document was deleted.
 */
const filterGradesWithExistingTasks = (grades = []) => {
  if (!Array.isArray(grades)) return [];
  return grades.filter((grade) => Boolean(grade?.submissionId && grade.submissionId.taskId));
};

module.exports = {
  stripHtmlText,
  extractTopicKeywords,
  evaluateTaskSubmissionWithSaruAI,
  computeTaskRewardTargets,
  resolveTaskCoinMultiplier,
  getGradeSortTimestampMs,
  sortGradesLatestFirst,
  filterGradesWithExistingTasks
};
