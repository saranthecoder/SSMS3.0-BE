const { getISTDateStr } = require('./checkinEligibility');
const { normalizeIdStr, ALLOWED_CLUSTER_B_PERCENTS, resolveClusterTier } = require('./clusterHelper');
const { parseSequentialTaskTitle } = require('./taskSequence');
const { scaleClusterBHours } = require('./workloadPayload');
const { normalizeHHmm } = require('./autoWfhScheduler');

const WORKLOAD_CATEGORIES = [
  'regular_classroom',
  'daily_wfh',
  'sunday_workload',
  'festival_holiday'
];

const ROUNDING_RULES = Object.freeze({
  ceil: {
    key: 'ceil',
    label: 'Round Up (Ceiling)',
    formulaHint: 'Math.ceil(sourceCount × percent / 100)'
  },
  round: {
    key: 'round',
    label: 'Nearest Integer (Half-Up)',
    formulaHint: 'Math.round(sourceCount × percent / 100)'
  },
  floor: {
    key: 'floor',
    label: 'Round Down (Floor)',
    formulaHint: 'Math.floor(sourceCount × percent / 100)'
  }
});

const DEFAULT_ROUNDING_RULE = 'ceil';

const CLUSTER_B_TITLE_SUFFIX_BY_PERCENT = Object.freeze({
  100: '1',
  75: '2',
  50: '3',
  25: '4'
});

const getClusterBPercentTitleSuffix = (workloadPercent) => {
  return CLUSTER_B_TITLE_SUFFIX_BY_PERCENT[Number(workloadPercent)] || '';
};

/**
 * Appends the Cluster B workload tier digit (1=100%, 2=75%, 3=50%, 4=25%) to a source task title
 * so each tier's allocated task name is uniquely identifiable while keeping the base title intact.
 */
const formatClusterBTaskTitle = (baseTitle = '', workloadPercent = 100) => {
  const clean = String(baseTitle || '').trim();
  const suffix = getClusterBPercentTitleSuffix(workloadPercent);
  if (!clean || !suffix) return clean;
  return `${clean}${suffix}`;
};

const normalizeRoundingRule = (rule) => {
  const key = String(rule || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(ROUNDING_RULES, key) ? key : DEFAULT_ROUNDING_RULE;
};

const applyRounding = (rawValue, roundingRule = DEFAULT_ROUNDING_RULE) => {
  const clean = Number(Number(rawValue || 0).toFixed(6));
  if (clean <= 0) return 0;
  const rule = normalizeRoundingRule(roundingRule);
  if (rule === 'floor') return Math.floor(clean);
  if (rule === 'round') return Math.round(clean);
  return Math.ceil(clean);
};

/**
 * Deterministic backend quota and exclusion calculation for one Cluster B student.
 * Exclusions NEVER remove regular_classroom tasks.
 */
const calculateDeterministicStudentQuotas = ({
  sourceCounts = {},
  preferences = {},
  roundingRule = DEFAULT_ROUNDING_RULE
} = {}) => {
  const rawPct = preferences?.workloadPercent === undefined || preferences?.workloadPercent === null
    ? 100
    : Number(preferences.workloadPercent);

  if (!ALLOWED_CLUSTER_B_PERCENTS.includes(rawPct)) {
    throw new Error(`Invalid Cluster B workloadPercent "${preferences?.workloadPercent}". Allowed: 100, 75, 50, 25.`);
  }

  const rule = normalizeRoundingRule(roundingRule);
  const excludeSunday = Boolean(preferences?.excludeSundayWorkload);
  const excludeFestival = Boolean(preferences?.excludeFestivalWorkload);
  const excludeWfh = Boolean(preferences?.excludeDailyWfhWorkload);

  const clsSrc = Math.max(0, Number(sourceCounts.regular_classroom) || 0);
  const wfhSrc = Math.max(0, Number(sourceCounts.daily_wfh) || 0);
  const sunSrc = Math.max(0, Number(sourceCounts.sunday_workload) || 0);
  const festSrc = Math.max(0, Number(sourceCounts.festival_holiday) || 0);

  const computeBucket = (srcCount, isExcluded) => {
    const rawTarget = Number(((srcCount * rawPct) / 100).toFixed(4));
    if (isExcluded || srcCount === 0) {
      return {
        sourceCount: srcCount,
        rawTarget: isExcluded ? 0 : rawTarget,
        finalCount: 0,
        excluded: Boolean(isExcluded)
      };
    }
    return {
      sourceCount: srcCount,
      rawTarget,
      finalCount: Math.min(srcCount, applyRounding(rawTarget, rule)),
      excluded: false
    };
  };

  // Rule: Exclusions can NEVER remove regular classroom tasks
  const regular_classroom = computeBucket(clsSrc, false);
  const daily_wfh = computeBucket(wfhSrc, excludeWfh);
  const sunday_workload = computeBucket(sunSrc, excludeSunday);
  const festival_holiday = computeBucket(festSrc, excludeFestival);

  const counts = {
    classroomCount: regular_classroom.finalCount,
    wfhCount: daily_wfh.finalCount,
    sundayCount: sunday_workload.finalCount,
    festivalCount: festival_holiday.finalCount,
    totalCount:
      regular_classroom.finalCount +
      daily_wfh.finalCount +
      sunday_workload.finalCount +
      festival_holiday.finalCount
  };

  return {
    roundingRule: rule,
    roundingRuleLabel: ROUNDING_RULES[rule].label,
    workloadPercent: rawPct,
    exclusions: {
      excludeSundayWorkload: excludeSunday,
      excludeFestivalWorkload: excludeFestival,
      excludeDailyWfhWorkload: excludeWfh
    },
    counts,
    quotaBreakdown: {
      regular_classroom,
      daily_wfh,
      sunday_workload,
      festival_holiday
    }
  };
};

const TOPIC_KEYWORDS = [
  { label: 'Arrays & Strings', regex: /\b(array|arrays|string|strings|two\s*pointer|sliding\s*window)\b/i },
  { label: 'Recursion & Backtracking', regex: /\b(recursion|backtracking|subset|permutation)\b/i },
  { label: 'Trees & Graphs', regex: /\b(tree|bst|graph|bfs|dfs|trie|heap)\b/i },
  { label: 'Dynamic Programming', regex: /\b(dp|dynamic\s*programming|memoization|knapsack)\b/i },
  { label: 'Sorting & Searching', regex: /\b(sort|binary\s*search|quicksort|mergesort)\b/i },
  { label: 'Linked Lists & Stacks', regex: /\b(linked\s*list|stack|queue|deque)\b/i },
  { label: 'OOP & Java Core', regex: /\b(oop|inheritance|polymorphism|interface|java|collection|stream)\b/i },
  { label: 'Database & SQL', regex: /\b(sql|mysql|postgres|mongodb|mongoose|schema|query|join|index)\b/i },
  { label: 'React & Frontend UI', regex: /\b(react|jsx|hook|redux|tailwind|css|html|component|dom)\b/i },
  { label: 'Backend & REST APIs', regex: /\b(express|node|rest|api|controller|route|middleware|auth|jwt)\b/i },
  { label: 'System Design & Architecture', regex: /\b(system\s*design|architecture|cache|scalab|microservice|deploy)\b/i },
  { label: 'Aptitude & Reasoning', regex: /\b(aptitude|reasoning|verbal|quant|mock|assessment)\b/i }
];

const inferTaskDifficultyTier = (task = {}, medianMarks = 10) => {
  const combined = `${task.title || ''} ${task.description || ''}`;
  if (/\b(hard|advanced|complex|capstone|challenge|system\s*design|optimization)\b/i.test(combined)) {
    return 'Advanced';
  }
  if (/\b(easy|foundation|basic|basics|intro|introduction|warm[-\s]*up|starter)\b/i.test(combined)) {
    return 'Foundation';
  }
  const marks = Number(task.maxMarks) || 10;
  if (task.taskCategory === 'Project' || marks >= Math.max(20, medianMarks * 1.4)) {
    return 'Advanced';
  }
  if (marks < Math.max(8, medianMarks * 0.8)) {
    return 'Foundation';
  }
  return 'Core';
};

const inferTaskLearningObjective = (task = {}) => {
  const combined = `${task.title || ''} ${task.description || ''}`;
  for (const entry of TOPIC_KEYWORDS) {
    if (entry.regex.test(combined)) {
      return entry.label;
    }
  }
  if (task.taskCategory && task.taskCategory !== 'General') {
    return `${task.taskCategory} Application`;
  }
  return 'Core Concept Practice';
};

const extractEffectiveDateStr = (task = {}) => {
  if (task.effectiveDateStr) return String(task.effectiveDateStr);
  const dt = task.scheduledAt || task.dueDate;
  if (!dt) return '';
  return getISTDateStr(new Date(dt));
};

/**
 * Combines immutable publication task snapshots with full Task DB documents without modifying
 * descriptions or evaluation criteria, and detects difficulty, topics, and sequential prerequisites.
 */
const enrichSourceTasksForSaruAI = ({ publicationTasks = [], dbTasks = [] } = {}) => {
  const dbTaskMap = new Map((dbTasks || []).map(t => [normalizeIdStr(t._id), t]));
  const marksList = (publicationTasks || []).map(pt => Number(pt?.maxMarks) || 10).sort((a, b) => a - b);
  const medianMarks = marksList.length > 0 ? marksList[Math.floor(marksList.length / 2)] : 10;

  const baseTasks = (publicationTasks || []).map((snap, idx) => {
    const idStr = normalizeIdStr(snap.taskId || snap._id);
    const fullDoc = dbTaskMap.get(idStr) || {};
    const merged = {
      taskId: snap.taskId || fullDoc._id,
      taskIdStr: idStr,
      originalIndex: idx,
      title: fullDoc.title || snap.title || 'Untitled Task',
      description: fullDoc.description !== undefined ? String(fullDoc.description || '') : String(snap.description || ''),
      taskType: fullDoc.taskType || snap.taskType || 'text',
      taskCategory: fullDoc.category || snap.taskCategory || 'General',
      workloadCategory: snap.workloadCategory || 'regular_classroom',
      maxMarks: Number(fullDoc.maxMarks ?? snap.maxMarks ?? 10) || 10,
      dueDate: fullDoc.dueDate || snap.dueDate || null,
      scheduledAt: fullDoc.scheduledAt || snap.scheduledAt || null,
      effectiveDateStr: extractEffectiveDateStr({ ...snap, ...fullDoc }),
      isOptional: Boolean(fullDoc.isOptional !== undefined ? fullDoc.isOptional : snap.isOptional),
      requiredLinks: Array.isArray(fullDoc.requiredLinks)
        ? fullDoc.requiredLinks.map(l => ({ label: l.label, isMandatory: l.isMandatory !== false }))
        : (Array.isArray(snap.requiredLinks) ? snap.requiredLinks : []),
      fileUrl: fullDoc.fileUrl || snap.fileUrl || '',
      linkUrl: fullDoc.linkUrl || snap.linkUrl || '',
      prerequisiteTaskId: fullDoc.prerequisiteTaskId || snap.prerequisiteTaskId || null
    };

    const seq = parseSequentialTaskTitle(merged.title);
    const partMatch = merged.title.match(/\b(?:part|step|phase|level)\s*[-_#:]?\s*(\d+)\b/i);

    return {
      ...merged,
      difficultyTier: inferTaskDifficultyTier(merged, medianMarks),
      learningObjective: inferTaskLearningObjective(merged),
      seqMeta: seq,
      partNumber: partMatch ? Number(partMatch[1]) : null,
      normalizedBaseTitle: partMatch
        ? merged.title.slice(0, partMatch.index).trim().toLowerCase()
        : (seq ? `w${seq.week}d${seq.day}` : ''),
      prerequisiteTaskIdStr: normalizeIdStr(merged.prerequisiteTaskId) || '',
      prerequisiteTitle: ''
    };
  });

  // Sort copy chronologically for sequential prerequisite detection
  const taskById = new Map(baseTasks.map(t => [t.taskIdStr, t]));

  for (const task of baseTasks) {
    if (task.prerequisiteTaskIdStr && taskById.has(task.prerequisiteTaskIdStr)) {
      task.prerequisiteTitle = taskById.get(task.prerequisiteTaskIdStr).title;
      continue;
    }

    // Detect sequential task number dependency within same workload category & stream (e.g. W3D2T2 -> W3D2T1)
    if (task.seqMeta && task.seqMeta.taskNum > 1) {
      const prevSeq = baseTasks.find(cand =>
        cand.taskIdStr !== task.taskIdStr &&
        cand.workloadCategory === task.workloadCategory &&
        cand.seqMeta &&
        cand.seqMeta.week === task.seqMeta.week &&
        cand.seqMeta.day === task.seqMeta.day &&
        cand.seqMeta.clusterKey === task.seqMeta.clusterKey &&
        cand.seqMeta.taskNum === task.seqMeta.taskNum - 1
      );
      if (prevSeq) {
        task.prerequisiteTaskId = prevSeq.taskId;
        task.prerequisiteTaskIdStr = prevSeq.taskIdStr;
        task.prerequisiteTitle = prevSeq.title;
        continue;
      }
    }

    // Detect Part N -> Part (N-1) dependency within same category
    if (task.partNumber && task.partNumber > 1 && task.normalizedBaseTitle) {
      const prevPart = baseTasks.find(cand =>
        cand.taskIdStr !== task.taskIdStr &&
        cand.workloadCategory === task.workloadCategory &&
        cand.normalizedBaseTitle === task.normalizedBaseTitle &&
        cand.partNumber === task.partNumber - 1
      );
      if (prevPart) {
        task.prerequisiteTaskId = prevPart.taskId;
        task.prerequisiteTaskIdStr = prevPart.taskIdStr;
        task.prerequisiteTitle = prevPart.title;
      }
    }
  }

  return baseTasks;
};

const sortTasksChronologically = (tasks = []) => {
  return [...tasks].sort((a, b) => {
    const aMs = new Date(a.scheduledAt || a.dueDate || 0).getTime() || 0;
    const bMs = new Date(b.scheduledAt || b.dueDate || 0).getTime() || 0;
    if (aMs !== bMs) return aMs - bMs;
    const aNum = a.seqMeta ? a.seqMeta.taskNum : (a.partNumber || a.originalIndex || 0);
    const bNum = b.seqMeta ? b.seqMeta.taskNum : (b.partNumber || b.originalIndex || 0);
    if (aNum !== bNum) return aNum - bNum;
    return (a.originalIndex || 0) - (b.originalIndex || 0);
  });
};

/**
 * SaRu AI balanced selection within one workload category pool.
 * Picks exactly `targetCount` tasks maximizing:
 *  - Prerequisite integrity (prerequisite tasks before dependent tasks)
 *  - Proportional difficulty distribution (Foundation / Core / Advanced)
 *  - Learning objective & chronological day spread
 *  - Mandatory tasks ahead of optional bonus tasks
 */
const selectCategoryTasksWithSaruAI = ({
  categoryKey,
  poolTasks = [],
  targetCount = 0,
  existingAllocatedTaskIds = null
} = {}) => {
  const orderedPool = sortTasksChronologically(poolTasks);
  if (targetCount <= 0 || orderedPool.length === 0) return [];

  if (targetCount >= orderedPool.length) {
    return orderedPool.map(t => ({
      ...t,
      selectionReason: t.prerequisiteTitle
        ? `Full category allocation (continues after prerequisite "${t.prerequisiteTitle}").`
        : `Full ${categoryKey.replace('_', ' ')} allocation preserving original schedule & criteria.`
    }));
  }

  // Compute proportional difficulty targets across available tiers in this pool
  const poolDiffCounts = { Foundation: 0, Core: 0, Advanced: 0 };
  orderedPool.forEach(t => {
    poolDiffCounts[t.difficultyTier] = (poolDiffCounts[t.difficultyTier] || 0) + 1;
  });

  const targetDiffCounts = {
    Foundation: Math.round((poolDiffCounts.Foundation / orderedPool.length) * targetCount),
    Core: Math.round((poolDiffCounts.Core / orderedPool.length) * targetCount),
    Advanced: Math.round((poolDiffCounts.Advanced / orderedPool.length) * targetCount)
  };

  const poolIdSet = new Set(orderedPool.map(t => t.taskIdStr));
  const selectedIds = new Set();
  const chosenDiffCounts = { Foundation: 0, Core: 0, Advanced: 0 };
  const coveredObjectives = new Map();
  const coveredDays = new Map();
  const chosenList = [];

  // Preserve active Cluster B allocations already assigned earlier in the same week
  // so incremental single-task Cluster A allocations respect percentage budgets without thrashing.
  if (existingAllocatedTaskIds && typeof existingAllocatedTaskIds.has === 'function') {
    for (const candidate of orderedPool) {
      if (chosenList.length >= targetCount) break;
      if (!existingAllocatedTaskIds.has(candidate.taskIdStr)) continue;
      selectedIds.add(candidate.taskIdStr);
      chosenDiffCounts[candidate.difficultyTier] = (chosenDiffCounts[candidate.difficultyTier] || 0) + 1;
      coveredObjectives.set(
        candidate.learningObjective,
        (coveredObjectives.get(candidate.learningObjective) || 0) + 1
      );
      const dayKey = candidate.effectiveDateStr || 'undated';
      coveredDays.set(dayKey, (coveredDays.get(dayKey) || 0) + 1);
      chosenList.push({
        ...candidate,
        selectionReason: `Preserved existing SaRu AI allocation (${candidate.difficultyTier} • ${candidate.learningObjective}).`
      });
    }
  }

  // Count how many downstream tasks depend on each candidate so key foundational tasks are valued
  const unlockedChildrenCount = new Map();
  orderedPool.forEach(t => {
    if (t.prerequisiteTaskIdStr && poolIdSet.has(t.prerequisiteTaskIdStr)) {
      unlockedChildrenCount.set(
        t.prerequisiteTaskIdStr,
        (unlockedChildrenCount.get(t.prerequisiteTaskIdStr) || 0) + 1
      );
    }
  });

  while (chosenList.length < targetCount) {
    let bestCandidate = null;
    let bestScore = -Infinity;

    for (const candidate of orderedPool) {
      if (selectedIds.has(candidate.taskIdStr)) continue;

      // Hard prerequisite check: if prerequisite lives in this pool and is NOT yet selected,
      // defer candidate until its prerequisite is selected (unless forced by remaining budget).
      const hasInPoolPrereq = Boolean(candidate.prerequisiteTaskIdStr && poolIdSet.has(candidate.prerequisiteTaskIdStr));
      const prereqSatisfied = !hasInPoolPrereq || selectedIds.has(candidate.prerequisiteTaskIdStr);

      let score = 0;

      // 1. Prerequisite enforcement
      if (!prereqSatisfied) {
        score -= 1000;
      } else if (hasInPoolPrereq) {
        score += 18; // Continual progression bonus after prerequisite is picked
      }

      // Bonus for tasks that unlock downstream dependencies
      const unlocks = unlockedChildrenCount.get(candidate.taskIdStr) || 0;
      score += unlocks * 12;

      // 2. Learning objective diversity bonus
      const objSeen = coveredObjectives.get(candidate.learningObjective) || 0;
      score += objSeen === 0 ? 35 : Math.max(2, 16 - objSeen * 6);

      // 3. Difficulty balance relative to proportional pool target
      const diffTier = candidate.difficultyTier;
      const diffRemaining = (targetDiffCounts[diffTier] || 0) - (chosenDiffCounts[diffTier] || 0);
      if (diffRemaining > 0) {
        score += 24 + diffRemaining * 4;
      } else {
        score -= 6;
      }

      // 4. Weekly chronological day distribution bonus (spread evenly Mon-Sat/Sun)
      const dayKey = candidate.effectiveDateStr || 'undated';
      const daySeen = coveredDays.get(dayKey) || 0;
      score += daySeen === 0 ? 22 : Math.max(0, 10 - daySeen * 5);

      // 5. Mandatory vs optional task preference
      if (!candidate.isOptional) {
        score += 14;
      }

      if (score > bestScore) {
        bestScore = score;
        bestCandidate = candidate;
      }
    }

    if (!bestCandidate) break;

    selectedIds.add(bestCandidate.taskIdStr);
    chosenDiffCounts[bestCandidate.difficultyTier] = (chosenDiffCounts[bestCandidate.difficultyTier] || 0) + 1;
    coveredObjectives.set(
      bestCandidate.learningObjective,
      (coveredObjectives.get(bestCandidate.learningObjective) || 0) + 1
    );
    const dayKey = bestCandidate.effectiveDateStr || 'undated';
    coveredDays.set(dayKey, (coveredDays.get(dayKey) || 0) + 1);

    const reasonParts = [
      `Covers ${bestCandidate.learningObjective}`,
      `${bestCandidate.difficultyTier} difficulty`
    ];
    if (bestCandidate.prerequisiteTitle) {
      reasonParts.push(`follows "${bestCandidate.prerequisiteTitle}"`);
    }
    chosenList.push({
      ...bestCandidate,
      selectionReason: `Selected by SaRu AI: ${reasonParts.join(' • ')}.`
    });
  }

  return sortTasksChronologically(chosenList);
};

/**
 * Resolves effective Cluster B preferences for a given batch + week window.
 * Respects Phase 4 future cycle effective dates (`effectiveFromDateStr`).
 */
const resolveEffectivePreferencesForStudent = ({
  enrollment,
  memberships = [],
  weekEndDate = ''
} = {}) => {
  const currentPrefs = enrollment?.clusterPreferences || {};
  const effFrom = String(currentPrefs.effectiveFromDateStr || '').trim();

  // If latest approved preference change takes effect strictly AFTER this week ends,
  // check historical memberships active on or before weekEndDate for prior Cluster B settings.
  if (effFrom && weekEndDate && effFrom > weekEndDate && Array.isArray(memberships) && memberships.length > 0) {
    const priorClusterBMembership = [...memberships]
      .filter(m =>
        resolveClusterTier(m.clusterNameSnapshot || m.clusterId) === 'B' &&
        (
          (!m.effectiveFromDateStr && m.joinedDateStr && m.joinedDateStr <= weekEndDate) ||
          (m.effectiveFromDateStr && m.effectiveFromDateStr <= weekEndDate)
        )
      )
      .sort((a, b) => new Date(b.joinedAt || 0) - new Date(a.joinedAt || 0))[0];

    if (priorClusterBMembership?.preferencesSnapshot) {
      return {
        source: 'historical_cycle_membership',
        preferences: {
          workloadPercent: priorClusterBMembership.preferencesSnapshot.workloadPercent ?? 100,
          excludeSundayWorkload: Boolean(priorClusterBMembership.preferencesSnapshot.excludeSundayWorkload),
          excludeFestivalWorkload: Boolean(priorClusterBMembership.preferencesSnapshot.excludeFestivalWorkload),
          excludeDailyWfhWorkload: Boolean(priorClusterBMembership.preferencesSnapshot.excludeDailyWfhWorkload),
          effectiveFromDateStr: priorClusterBMembership.effectiveFromDateStr || priorClusterBMembership.joinedDateStr || '',
          approvedAt: priorClusterBMembership.joinedAt || null
        }
      };
    }
  }

  return {
    source: 'approved_enrollment',
    preferences: {
      workloadPercent: ALLOWED_CLUSTER_B_PERCENTS.includes(Number(currentPrefs.workloadPercent))
        ? Number(currentPrefs.workloadPercent)
        : 100,
      excludeSundayWorkload: Boolean(currentPrefs.excludeSundayWorkload),
      excludeFestivalWorkload: Boolean(currentPrefs.excludeFestivalWorkload),
      excludeDailyWfhWorkload: Boolean(currentPrefs.excludeDailyWfhWorkload),
      effectiveFromDateStr: effFrom,
      approvedAt: currentPrefs.approvedAt || enrollment?.clusterAssignedAt || null
    }
  };
};

/**
 * Deterministic verification guard ensuring AI task selection never violates:
 * - exact deterministic category & total quantities
 * - duplicate prevention
 * - source-only task references (no invented tasks)
 * - category separation & preserved original descriptions/evaluation criteria
 * - classroom immunity from exclusions
 */
const enforceDeterministicWorkloadInvariants = ({
  studentPlan,
  sourceTasksById,
  expectedQuotas
}) => {
  const seenIds = new Set();
  const countsByCat = {
    regular_classroom: 0,
    daily_wfh: 0,
    sunday_workload: 0,
    festival_holiday: 0
  };

  for (const item of studentPlan.selectedTasks || []) {
    const tid = normalizeIdStr(item.taskId);
    if (!tid || !sourceTasksById.has(tid)) {
      throw new Error(`Integrity violation: invented or unknown task reference ${tid}.`);
    }
    if (seenIds.has(tid)) {
      throw new Error(`Integrity violation: duplicate task ${tid} assigned to student ${studentPlan.studentName}.`);
    }
    seenIds.add(tid);

    const src = sourceTasksById.get(tid);
    if (item.workloadCategory !== src.workloadCategory) {
      throw new Error(`Integrity violation: category mismatch for task ${tid}.`);
    }
    if (item.title !== src.title || item.description !== src.description) {
      throw new Error(`Integrity violation: task title/description altered for task ${tid}.`);
    }

    countsByCat[item.workloadCategory] += 1;
  }

  if (
    countsByCat.regular_classroom !== expectedQuotas.counts.classroomCount ||
    countsByCat.daily_wfh !== expectedQuotas.counts.wfhCount ||
    countsByCat.sunday_workload !== expectedQuotas.counts.sundayCount ||
    countsByCat.festival_holiday !== expectedQuotas.counts.festivalCount
  ) {
    throw new Error(`Integrity violation: selected task counts do not match deterministic Cluster B quotas for ${studentPlan.studentName}.`);
  }

  return true;
};

const parseISTDateTimeMs = (dateStr, hhmm = '09:00') => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) return NaN;
  const cleanHHmm = normalizeHHmm(hhmm, '09:00');
  return new Date(`${dateStr}T${cleanHHmm}:00+05:30`).getTime();
};

const formatISTTimeShort = (dt) => {
  if (!dt) return '';
  const d = new Date(dt);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  });
};

/**
 * Splits a student's selected tasks across personalized schedule windows based on:
 *  - Cluster A's earliest release timing (or Batch Check-In / WFH start) on each date
 *  - Inverse workload % deadline scaling: higher workload % keeps tighter per-task deadlines,
 *    while lower workload % (75%, 50%, 25%) grants proportionally longer / more relaxed per-task deadlines.
 *
 * When workloadPercent === 100 without a custom override, Cluster A's original scheduledAt & dueDate are preserved verbatim.
 */
const assignPersonalizedScheduleTimings = ({
  selectedTasks = [],
  sourceTasks = [],
  workloadPercent = 100,
  workingHoursContext = {},
  scheduleOverride = null
} = {}) => {
  if (!Array.isArray(selectedTasks) || selectedTasks.length === 0) return [];

  const pct = ALLOWED_CLUSTER_B_PERCENTS.includes(Number(workloadPercent)) ? Number(workloadPercent) : 100;
  const checkInTime = normalizeHHmm(workingHoursContext?.checkInTime, '09:00');
  const autoWfhTime = normalizeHHmm(workingHoursContext?.autoWfhTime, '19:00');
  const defaultOnsiteHours = Number(workingHoursContext?.onsiteMinHours) > 0 ? Number(workingHoursContext.onsiteMinHours) : 4;
  const defaultWfhHours = Number(workingHoursContext?.wfhMinHours) > 0 ? Number(workingHoursContext.wfhMinHours) : 4;
  const dwByDate = workingHoursContext?.dailyWorkloadsByDate || null;

  const overrideMode = scheduleOverride?.mode === 'custom_window' || scheduleOverride?.mode === 'workload_hours'
    ? scheduleOverride.mode
    : null;
  const overrideDateStr = (overrideMode && /^\d{4}-\d{2}-\d{2}$/.test(String(scheduleOverride?.dateStr || '')))
    ? String(scheduleOverride.dateStr)
    : '';
  const overrideStartHHmm = overrideMode ? normalizeHHmm(scheduleOverride?.startTime, checkInTime) : '';
  const overrideEndHHmm = overrideMode === 'custom_window' ? normalizeHHmm(scheduleOverride?.endTime, '17:00') : '';

  const getDailyWl = (dateStr) => {
    if (!dwByDate || !dateStr) return null;
    return typeof dwByDate.get === 'function' ? (dwByDate.get(dateStr) || null) : (dwByDate[dateStr] || null);
  };

  // Index Cluster A earliest release start, latest due end, task count, and average task duration per (dateStr, mode)
  const sourceAnchorByGroup = new Map();
  const sourceEndByGroup = new Map();
  const sourceCountByGroup = new Map();
  const sourceDurationSumByGroup = new Map();
  const sourceDurationCountByGroup = new Map();
  for (const st of sourceTasks || []) {
    const dStr = overrideDateStr || st.effectiveDateStr || '';
    if (!dStr) continue;
    const mode = overrideMode === 'custom_window' ? 'custom' : (st.workloadCategory === 'daily_wfh' ? 'daily_wfh' : 'classroom');
    const gKey = `${dStr}:${mode}`;
    sourceCountByGroup.set(gKey, (sourceCountByGroup.get(gKey) || 0) + 1);
    const sMs = st.scheduledAt ? new Date(st.scheduledAt).getTime() : NaN;
    if (Number.isFinite(sMs)) {
      const cur = sourceAnchorByGroup.get(gKey);
      if (cur === undefined || sMs < cur) {
        sourceAnchorByGroup.set(gKey, sMs);
      }
    }
    const eMs = st.dueDate ? new Date(st.dueDate).getTime() : NaN;
    if (Number.isFinite(eMs)) {
      const curEnd = sourceEndByGroup.get(gKey);
      if (curEnd === undefined || eMs > curEnd) {
        sourceEndByGroup.set(gKey, eMs);
      }
    }
    if (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs) {
      sourceDurationSumByGroup.set(gKey, (sourceDurationSumByGroup.get(gKey) || 0) + (eMs - sMs));
      sourceDurationCountByGroup.set(gKey, (sourceDurationCountByGroup.get(gKey) || 0) + 1);
    }
  }

  // Group student's selected tasks by (effectiveDateStr, mode) preserving chronological order
  const groups = new Map();
  selectedTasks.forEach((task, idx) => {
    const dStr = overrideDateStr || task.effectiveDateStr || '';
    const mode = overrideMode === 'custom_window' ? 'custom' : (task.workloadCategory === 'daily_wfh' ? 'daily_wfh' : 'classroom');
    const gKey = `${dStr}:${mode}`;
    if (!groups.has(gKey)) groups.set(gKey, []);
    groups.get(gKey).push({ task, idx });
  });

  const result = [...selectedTasks];

  for (const [gKey, entries] of groups.entries()) {
    const [dStr, mode] = gKey.split(':');
    const dw = getDailyWl(dStr);
    const rawHours = mode === 'daily_wfh'
      ? (Number(dw?.wfhMinHours) > 0 ? Number(dw.wfhMinHours) : defaultWfhHours)
      : (Number(dw?.onsiteMinHours) > 0 ? Number(dw.onsiteMinHours) : defaultOnsiteHours);

    const sourceAnchorMs = sourceAnchorByGroup.get(gKey);
    const sourceEndMs = sourceEndByGroup.get(gKey);
    const sourceTaskSpanMs = (Number.isFinite(sourceAnchorMs) && Number.isFinite(sourceEndMs) && sourceEndMs > sourceAnchorMs)
      ? (sourceEndMs - sourceAnchorMs)
      : 0;
    const useExplicitTaskSpan = !overrideMode && sourceTaskSpanMs >= 15 * 60000;

    if (!overrideMode && (pct === 100 || !dStr)) {
      const fullHours = useExplicitTaskSpan
        ? Number((sourceTaskSpanMs / 3600000).toFixed(2))
        : scaleClusterBHours(rawHours, 100);
      for (const { task, idx } of entries) {
        const sLbl = formatISTTimeShort(task.scheduledAt);
        const dLbl = formatISTTimeShort(task.dueDate);
        result[idx] = {
          ...task,
          allocatedWorkingHours: fullHours,
          scheduleSlotLabel: (sLbl && dLbl) ? `${sLbl} → ${dLbl}` : (dLbl ? `Due ${dLbl}` : '')
        };
      }
      continue;
    }

    if (!dStr) continue;

    let anchorStartMs;
    if (overrideMode === 'custom_window') {
      anchorStartMs = parseISTDateTimeMs(dStr, overrideStartHHmm);
    } else if (overrideMode === 'workload_hours') {
      const startClock = mode === 'daily_wfh' ? normalizeHHmm(dw?.autoWfhTime, autoWfhTime) : overrideStartHHmm;
      anchorStartMs = parseISTDateTimeMs(dStr, startClock);
    } else {
      const fallbackHHmm = mode === 'daily_wfh'
        ? normalizeHHmm(dw?.autoWfhTime, autoWfhTime)
        : checkInTime;
      const fallbackAnchorMs = parseISTDateTimeMs(dStr, fallbackHHmm);
      anchorStartMs = Number.isFinite(sourceAnchorMs) ? sourceAnchorMs : fallbackAnchorMs;
    }

    if (!Number.isFinite(anchorStartMs)) {
      continue;
    }

    const endOfDayMs = parseISTDateTimeMs(dStr, '23:59');
    const kCount = entries.length;
    const minSlotMs = 5 * 60000;
    const minNeededMs = kCount * minSlotMs;
    const sourceGroupCount = Math.max(kCount, sourceCountByGroup.get(gKey) || kCount);
    const durCount = sourceDurationCountByGroup.get(gKey) || 0;
    const avgSourceDurationMs = durCount > 0
      ? Math.round((sourceDurationSumByGroup.get(gKey) || 0) / durCount)
      : 0;

    let baseWindowMs;
    if (overrideMode === 'custom_window') {
      const customEndMs = parseISTDateTimeMs(dStr, overrideEndHHmm);
      baseWindowMs = (Number.isFinite(customEndMs) && customEndMs > anchorStartMs)
        ? (customEndMs - anchorStartMs)
        : Math.round(rawHours * 3600 * 1000);
    } else if (useExplicitTaskSpan) {
      const sequentialWindowMs = sourceGroupCount * avgSourceDurationMs;
      baseWindowMs = Math.max(sourceTaskSpanMs, sequentialWindowMs);
    } else {
      baseWindowMs = Math.round(scaleClusterBHours(rawHours, 100) * 3600 * 1000);
    }

    const basePerTaskMs = Math.max(minSlotMs, Math.round(baseWindowMs / sourceGroupCount));
    const perTaskMs = Math.max(minSlotMs, Math.round((basePerTaskMs * 100) / pct));
    const scaledTaskWindowMs = kCount * perTaskMs;

    const requestedSpanMs = Math.max(minNeededMs, scaledTaskWindowMs);
    const availableDayMs = Number.isFinite(endOfDayMs) ? Math.max(minNeededMs, endOfDayMs - anchorStartMs) : requestedSpanMs;
    const totalSpanMs = Math.min(requestedSpanMs, availableDayMs);
    const studentHours = Number((totalSpanMs / 3600000).toFixed(2));
    const formatSpanLabel = (ms) => (
      ms >= 3600 * 1000
        ? `${Number((ms / 3600000).toFixed(1))}h`
        : `${Math.round(ms / 60000)}m`
    );

    const orderedEntries = [...entries].sort((a, b) => {
      const aMs = new Date(a.task.scheduledAt || a.task.dueDate || 0).getTime() || 0;
      const bMs = new Date(b.task.scheduledAt || b.task.dueDate || 0).getTime() || 0;
      return aMs - bMs || a.idx - b.idx;
    });

    orderedEntries.forEach(({ task, idx }, slotIdx) => {
      const slotStartMs = anchorStartMs + Math.round((slotIdx * totalSpanMs) / kCount);
      const slotEndMs = Math.max(
        slotStartMs + minSlotMs,
        anchorStartMs + Math.round(((slotIdx + 1) * totalSpanMs) / kCount)
      );
      const scheduledAtDate = new Date(slotStartMs);
      const dueAtDate = new Date(slotEndMs);
      const slotSpanLabel = formatSpanLabel(slotEndMs - slotStartMs);
      const slotLabel = `${formatISTTimeShort(scheduledAtDate)} → ${formatISTTimeShort(dueAtDate)} (${slotSpanLabel}/task • ${pct}%)`;

      result[idx] = {
        ...task,
        effectiveDateStr: dStr,
        scheduledAt: scheduledAtDate,
        dueDate: dueAtDate,
        allocatedWorkingHours: studentHours,
        scheduleSlotLabel: slotLabel,
        selectionReason: `${task.selectionReason || ''} Schedule (${pct}% • ${slotSpanLabel}/task): ${slotLabel}.`.trim()
      };
    });
  }

  return result;
};

/**
 * Core Phase 6 Orchestrator (Pure):
 * Computes personalized Cluster B workload preview for every approved Cluster B student
 * using a published Cluster A WeeklyWorkloadPublication.
 */
const generateClusterBWorkloadPreview = ({
  publication,
  dbTasks = [],
  clusterBEnrollments = [],
  membershipsByStudentMap = new Map(),
  existingActiveTaskIdsByStudentMap = null,
  roundingRule = DEFAULT_ROUNDING_RULE,
  generatedBy = null,
  workingHoursContext = null,
  scheduleOverride = null
} = {}) => {
  if (!publication || !publication._id) {
    throw new Error('Published Cluster A WeeklyWorkloadPublication is required.');
  }

  const rule = normalizeRoundingRule(roundingRule);
  const enrichedTasks = enrichSourceTasksForSaruAI({
    publicationTasks: publication.tasks || [],
    dbTasks
  });

  const sourceTasksById = new Map(enrichedTasks.map(t => [t.taskIdStr, t]));
  const poolsByCategory = {
    regular_classroom: [],
    daily_wfh: [],
    sunday_workload: [],
    festival_holiday: []
  };

  for (const t of enrichedTasks) {
    if (poolsByCategory[t.workloadCategory]) {
      poolsByCategory[t.workloadCategory].push(t);
    }
  }

  const sourceCounts = {
    regular_classroom: poolsByCategory.regular_classroom.length,
    daily_wfh: poolsByCategory.daily_wfh.length,
    sunday_workload: poolsByCategory.sunday_workload.length,
    festival_holiday: poolsByCategory.festival_holiday.length
  };
  const sourceTotal =
    sourceCounts.regular_classroom +
    sourceCounts.daily_wfh +
    sourceCounts.sunday_workload +
    sourceCounts.festival_holiday;

  const summaryStats = {
    totalClusterBStudents: 0,
    totalTasksAssignedAcrossStudents: 0,
    percentBreakdown: { 100: 0, 75: 0, 50: 0, 25: 0 },
    exclusionCounts: { noSunday: 0, noFestival: 0, noDailyWfh: 0 }
  };

  const studentPlans = [];

  for (const enr of clusterBEnrollments || []) {
    if (!enr || !enr.studentId) continue;
    if (enr.status && enr.status !== 'approved') continue;

    const clusterDoc = enr.clusterId && typeof enr.clusterId === 'object' ? enr.clusterId : null;
    if (resolveClusterTier(clusterDoc || enr.clusterNameSnapshot) !== 'B') continue;

    const studentObj = typeof enr.studentId === 'object' ? enr.studentId : { _id: enr.studentId };
    const studentIdStr = normalizeIdStr(studentObj._id);
    const studentMemberships = membershipsByStudentMap.get(studentIdStr) || [];

    const resolvedPref = resolveEffectivePreferencesForStudent({
      enrollment: enr,
      memberships: studentMemberships,
      weekEndDate: publication.weekEndDate || ''
    });

    const quotas = calculateDeterministicStudentQuotas({
      sourceCounts,
      preferences: resolvedPref.preferences,
      roundingRule: rule
    });

    const existingAllocatedTaskIds = existingActiveTaskIdsByStudentMap instanceof Map
      ? (existingActiveTaskIdsByStudentMap.get(studentIdStr) || null)
      : null;

    const pickedClassroom = selectCategoryTasksWithSaruAI({
      categoryKey: 'regular_classroom',
      poolTasks: poolsByCategory.regular_classroom,
      targetCount: quotas.counts.classroomCount,
      existingAllocatedTaskIds
    });
    const pickedWfh = selectCategoryTasksWithSaruAI({
      categoryKey: 'daily_wfh',
      poolTasks: poolsByCategory.daily_wfh,
      targetCount: quotas.counts.wfhCount,
      existingAllocatedTaskIds
    });
    const pickedSunday = selectCategoryTasksWithSaruAI({
      categoryKey: 'sunday_workload',
      poolTasks: poolsByCategory.sunday_workload,
      targetCount: quotas.counts.sundayCount,
      existingAllocatedTaskIds
    });
    const pickedFestival = selectCategoryTasksWithSaruAI({
      categoryKey: 'festival_holiday',
      poolTasks: poolsByCategory.festival_holiday,
      targetCount: quotas.counts.festivalCount,
      existingAllocatedTaskIds
    });

    const allPicked = [...pickedClassroom, ...pickedWfh, ...pickedSunday, ...pickedFestival];
    const timedPicked = assignPersonalizedScheduleTimings({
      selectedTasks: allPicked,
      sourceTasks: enrichedTasks,
      workloadPercent: quotas.workloadPercent,
      workingHoursContext: workingHoursContext || {},
      scheduleOverride: scheduleOverride || null
    });

    // Deduplicate guard + preserve source fields cleanly
    const selectedTasks = timedPicked.map(t => ({
      taskId: t.taskId,
      title: t.title,
      allocatedTitle: formatClusterBTaskTitle(t.title, quotas.workloadPercent),
      description: t.description,
      taskType: t.taskType,
      taskCategory: t.taskCategory,
      workloadCategory: t.workloadCategory,
      maxMarks: t.maxMarks,
      dueDate: t.dueDate,
      scheduledAt: t.scheduledAt,
      effectiveDateStr: t.effectiveDateStr,
      allocatedWorkingHours: t.allocatedWorkingHours ?? null,
      scheduleSlotLabel: t.scheduleSlotLabel || '',
      isOptional: t.isOptional,
      requiredLinks: t.requiredLinks,
      fileUrl: t.fileUrl,
      linkUrl: t.linkUrl,
      difficultyTier: t.difficultyTier,
      learningObjective: t.learningObjective,
      prerequisiteTaskId: t.prerequisiteTaskId || null,
      prerequisiteTitle: t.prerequisiteTitle || '',
      selectionReason: t.selectionReason
    }));

    const diffDist = { Foundation: 0, Core: 0, Advanced: 0 };
    const objectiveSet = new Set();
    let prereqChainCount = 0;

    selectedTasks.forEach(item => {
      diffDist[item.difficultyTier] = (diffDist[item.difficultyTier] || 0) + 1;
      objectiveSet.add(item.learningObjective);
      if (item.prerequisiteTitle) prereqChainCount += 1;
    });

    const schedulingSuggestion = quotas.counts.totalCount === 0
      ? 'No eligible tasks for this week under active category counts/exclusions.'
      : `Balanced across ${objectiveSet.size} learning objective(s) (${diffDist.Foundation} Foundation, ${diffDist.Core} Core, ${diffDist.Advanced} Advanced) at ${quotas.workloadPercent}% pace.`;

    const studentPlan = {
      studentId: studentObj._id,
      studentName: studentObj.name || 'Student',
      rollNumber: studentObj.rollNumber || '',
      email: studentObj.email || '',
      clusterId: clusterDoc?._id || enr.clusterId || null,
      clusterName: clusterDoc?.name || enr.clusterNameSnapshot || 'Cluster B',
      approvedPreferences: resolvedPref.preferences,
      preferenceSource: resolvedPref.source,
      counts: quotas.counts,
      quotaBreakdown: quotas.quotaBreakdown,
      selectedTasks,
      saruAiInsights: {
        reviewerTag: 'Calculated by "SaRu AI"',
        difficultyDistribution: diffDist,
        learningObjectivesCovered: Array.from(objectiveSet),
        schedulingSuggestion,
        prerequisiteIntegrity: prereqChainCount > 0
          ? `${prereqChainCount} prerequisite chain(s) preserved.`
          : 'No blocking task dependencies violated.'
      }
    };

    enforceDeterministicWorkloadInvariants({
      studentPlan,
      sourceTasksById,
      expectedQuotas: quotas
    });

    studentPlans.push(studentPlan);

    summaryStats.totalClusterBStudents += 1;
    summaryStats.totalTasksAssignedAcrossStudents += quotas.counts.totalCount;
    summaryStats.percentBreakdown[quotas.workloadPercent] =
      (summaryStats.percentBreakdown[quotas.workloadPercent] || 0) + 1;
    if (quotas.exclusions.excludeSundayWorkload) summaryStats.exclusionCounts.noSunday += 1;
    if (quotas.exclusions.excludeFestivalWorkload) summaryStats.exclusionCounts.noFestival += 1;
    if (quotas.exclusions.excludeDailyWfhWorkload) summaryStats.exclusionCounts.noDailyWfh += 1;
  }

  studentPlans.sort((a, b) => a.studentName.localeCompare(b.studentName));

  return {
    publicationId: publication._id,
    publicationVersion: Number(publication.version) || 1,
    batchId: publication.batchId,
    batchName: publication.batchName || '',
    weekStartDate: publication.weekStartDate,
    weekEndDate: publication.weekEndDate,
    weekKey: publication.weekKey,
    roundingRule: rule,
    roundingRuleLabel: ROUNDING_RULES[rule].label,
    engineVersion: 'saru-ai-workload-v1',
    sourceSummary: {
      ...sourceCounts,
      total: sourceTotal
    },
    studentPlans,
    summaryStats,
    generatedBy: normalizeIdStr(generatedBy) || null,
    generatedAt: new Date()
  };
};

/**
 * Aggregates a generated ClusterBWorkloadPlan into the 4 percentage tiers (100%, 75%, 50%, 25%)
 * so mentors can review each % load's student count, time window, and split tasks before assigning.
 */
const summarizePlanByPercentTier = (plan = {}) => {
  const tiers = [100, 75, 50, 25];
  const plans = Array.isArray(plan?.studentPlans) ? plan.studentPlans : [];

  return tiers.map(pct => {
    const tierStudents = plans.filter(sp => Number(sp?.approvedPreferences?.workloadPercent ?? 100) === pct);
    const taskMap = new Map();
    let minStartMs = null;
    let maxEndMs = null;
    let maxHours = 0;

    const studentRows = tierStudents.map(sp => {
      const sel = Array.isArray(sp.selectedTasks) ? sp.selectedTasks : [];
      let stMin = null;
      let stMax = null;
      let stHours = 0;

      for (const t of sel) {
        const tid = normalizeIdStr(t.taskId);
        const sMs = t.scheduledAt ? new Date(t.scheduledAt).getTime() : NaN;
        const eMs = t.dueDate ? new Date(t.dueDate).getTime() : NaN;
        if (Number.isFinite(sMs)) {
          stMin = stMin === null || sMs < stMin ? sMs : stMin;
          minStartMs = minStartMs === null || sMs < minStartMs ? sMs : minStartMs;
        }
        if (Number.isFinite(eMs)) {
          stMax = stMax === null || eMs > stMax ? eMs : stMax;
          maxEndMs = maxEndMs === null || eMs > maxEndMs ? eMs : maxEndMs;
        }
        if (Number(t.allocatedWorkingHours) > stHours) stHours = Number(t.allocatedWorkingHours);

        if (tid && !taskMap.has(tid)) {
          taskMap.set(tid, {
            taskId: tid,
            title: t.title,
            allocatedTitle: t.allocatedTitle || formatClusterBTaskTitle(t.title, pct),
            workloadCategory: t.workloadCategory,
            taskCategory: t.taskCategory || 'General',
            maxMarks: Number(t.maxMarks) || 10,
            scheduledAt: t.scheduledAt || null,
            dueDate: t.dueDate || null,
            scheduleSlotLabel: t.scheduleSlotLabel || '',
            assignedStudentCount: 0
          });
        }
        if (tid && taskMap.has(tid)) {
          taskMap.get(tid).assignedStudentCount += 1;
        }
      }

      if (stHours > maxHours) maxHours = stHours;
      const wLabel = (stMin && stMax)
        ? `${formatISTTimeShort(stMin)} → ${formatISTTimeShort(stMax)}`
        : (stMax ? `Due ${formatISTTimeShort(stMax)}` : 'No tasks');

      return {
        studentId: normalizeIdStr(sp.studentId),
        studentName: sp.studentName,
        rollNumber: sp.rollNumber || '',
        exclusions: sp.approvedPreferences || {},
        taskCount: sel.length,
        windowLabel: wLabel,
        allocatedWorkingHours: stHours
      };
    });

    const tierWindowLabel = (minStartMs && maxEndMs)
      ? `${formatISTTimeShort(minStartMs)} → ${formatISTTimeShort(maxEndMs)}`
      : (maxEndMs ? `Due ${formatISTTimeShort(maxEndMs)}` : '');

    return {
      percent: pct,
      suffixDigit: getClusterBPercentTitleSuffix(pct),
      studentCount: tierStudents.length,
      windowStart: minStartMs ? new Date(minStartMs) : null,
      windowEnd: maxEndMs ? new Date(maxEndMs) : null,
      windowLabel: tierWindowLabel,
      allocatedWorkingHours: maxHours,
      students: studentRows,
      tasks: Array.from(taskMap.values()).sort((a, b) => {
        const aMs = new Date(a.scheduledAt || a.dueDate || 0).getTime() || 0;
        const bMs = new Date(b.scheduledAt || b.dueDate || 0).getTime() || 0;
        return aMs - bMs;
      })
    };
  });
};

module.exports = {
  WORKLOAD_CATEGORIES,
  ROUNDING_RULES,
  DEFAULT_ROUNDING_RULE,
  normalizeRoundingRule,
  applyRounding,
  calculateDeterministicStudentQuotas,
  enrichSourceTasksForSaruAI,
  selectCategoryTasksWithSaruAI,
  resolveEffectivePreferencesForStudent,
  enforceDeterministicWorkloadInvariants,
  assignPersonalizedScheduleTimings,
  CLUSTER_B_TITLE_SUFFIX_BY_PERCENT,
  getClusterBPercentTitleSuffix,
  formatClusterBTaskTitle,
  summarizePlanByPercentTier,
  generateClusterBWorkloadPreview
};
