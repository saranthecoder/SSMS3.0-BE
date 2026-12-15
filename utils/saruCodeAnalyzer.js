const COMPLEXITY_RANK = {
  'O(1)': 1,
  'O(log N)': 2,
  'O(sqrt(N))': 3,
  'O(N)': 4,
  'O(N + M)': 4,
  'O(V + E)': 4,
  'O(N log N)': 5,
  'O(N^2)': 6,
  'O(N * M)': 6,
  'O(N^3)': 7,
  'O(2^N)': 8,
  'O(N!)': 9
};

const normalizeBigO = (raw = '') => {
  const s = String(raw || '').trim().replace(/\s+/g, '');
  if (!s) return 'O(N)';
  const lower = s.toLowerCase();
  if (/^o\(1\)$/.test(lower)) return 'O(1)';
  if (/logn|log\(n\)/.test(lower) && !/nlogn|n\*log/.test(lower)) return 'O(log N)';
  if (/n\*?logn|nlog\(n\)/.test(lower)) return 'O(N log N)';
  if (/sqrt/.test(lower)) return 'O(sqrt(N))';
  if (/n\^?3|n\*n\*n/.test(lower)) return 'O(N^3)';
  if (/n\^?2|n\*n/.test(lower)) return 'O(N^2)';
  if (/n\*m|m\*n/.test(lower)) return 'O(N * M)';
  if (/2\^n/.test(lower)) return 'O(2^N)';
  if (/n!/.test(lower)) return 'O(N!)';
  if (/v\+e|e\+v/.test(lower)) return 'O(V + E)';
  if (/n\+m/.test(lower)) return 'O(N + M)';
  if (/^o\(n\)$/.test(lower)) return 'O(N)';
  return s;
};

const rankComplexity = (bigO) => COMPLEXITY_RANK[normalizeBigO(bigO)] || 4;

const stripCommentsAndStrings = (code = '', language = 'python') => {
  let out = String(code || '');
  if (language === 'python') {
    out = out.replace(/#.*$/gm, '');
    out = out.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, '""');
    out = out.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  } else {
    out = out.replace(/\/\*[\s\S]*?\*\//g, '');
    out = out.replace(/\/\/.*$/gm, '');
    out = out.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""');
  }
  return out;
};

/**
 * Compute maximum loop nesting depth across Python (indentation) or C/C++/Java/JS (braces).
 */
const estimateMaxLoopDepth = (cleanedCode, language) => {
  const lines = cleanedCode.split('\n');
  let maxDepth = 0;

  if (language === 'python') {
    const loopIndents = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      const indent = line.search(/\S|$/);
      while (loopIndents.length > 0 && indent <= loopIndents[loopIndents.length - 1]) {
        loopIndents.pop();
      }
      if (/^\s*(for|while)\b/.test(line)) {
        loopIndents.push(indent);
        maxDepth = Math.max(maxDepth, loopIndents.length);
      }
    }
    return maxDepth;
  }

  // Brace-based AST approximation for C / C++ / Java / JS
  let braceDepth = 0;
  const loopOpenBraces = [];
  let pendingLoopBrace = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const isLoopHeader = /^(for|while)\s*\(/.test(line) || /\bfor\s*\(/.test(line) || /\bwhile\s*\(/.test(line);

    if (isLoopHeader) {
      // Single-line loop without '{'
      if (!line.includes('{')) {
        maxDepth = Math.max(maxDepth, loopOpenBraces.length + 1);
        pendingLoopBrace = true;
      } else {
        loopOpenBraces.push(braceDepth + 1);
        maxDepth = Math.max(maxDepth, loopOpenBraces.length);
      }
    } else if (pendingLoopBrace && line.startsWith('{')) {
      loopOpenBraces.push(braceDepth + 1);
      maxDepth = Math.max(maxDepth, loopOpenBraces.length);
      pendingLoopBrace = false;
    } else if (pendingLoopBrace) {
      pendingLoopBrace = false;
    }

    for (const ch of line) {
      if (ch === '{') braceDepth += 1;
      else if (ch === '}') {
        while (loopOpenBraces.length > 0 && loopOpenBraces[loopOpenBraces.length - 1] >= braceDepth) {
          loopOpenBraces.pop();
        }
        braceDepth = Math.max(0, braceDepth - 1);
      }
    }
  }
  return maxDepth;
};

/**
 * Estimate Time & Space Complexity from student's multi-file workspace and compare against
 * the Mentor's expected complexity & optimal approach.
 */
const analyzeStudentCodeComplexity = ({
  files = [],
  language = 'python',
  expectedTimeComplexity = 'O(N)',
  expectedSpaceComplexity = 'O(1)',
  optimalApproach = ''
}) => {
  const combinedSource = (Array.isArray(files) ? files : [])
    .filter((f) => !/\.(txt|md|json)$/i.test(f.filename || ''))
    .map((f) => f.content || '')
    .join('\n');

  const cleaned = stripCommentsAndStrings(combinedSource, language);
  const maxLoopDepth = estimateMaxLoopDepth(cleaned, language);

  const hasSort = /\b(sort|sorted|Arrays\.sort|Collections\.sort|\.sort)\s*\(/.test(cleaned);
  const hasHalvingLoop = /\b(while|for)\b[\s\S]{0,180}(\/=\s*2|\/\/=\s*2|>>=\s*1|\*=\s*2|<<=\s*1|\(\s*\w+\s*\+\s*\w+\s*\)\s*(?:\/\/|\/|>>)\s*1|\w+\s*=\s*\w+\s*\+\s*\(\s*\w+\s*-\s*\w+\s*\)\s*(?:\/\/|\/|>>)\s*1)/.test(cleaned)
    || /\bbisect_left\b|\bbisect_right\b|\blower_bound\b|\bupper_bound\b|\bbinary_search\b/.test(cleaned);
  const hasHeap = /\b(heapq|priority_queue|PriorityQueue)\b/.test(cleaned);

  // Detect recursion calls inside named functions/methods
  let hasBinaryBranchRecursion = false;
  let hasSingleRecursion = false;
  const fnNames = [];
  const fnRegex = /(?:def|function|int|long|void|double|boolean|bool|string|String|auto)\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g;
  let m;
  while ((m = fnRegex.exec(cleaned)) !== null) {
    if (!['main', 'if', 'for', 'while', 'switch', 'solve'].includes(m[1])) {
      fnNames.push({ name: m[1], idx: m.index });
    }
  }
  for (let i = 0; i < fnNames.length; i++) {
    const start = fnNames[i].idx;
    const end = i + 1 < fnNames.length ? fnNames[i + 1].idx : cleaned.length;
    const body = cleaned.slice(start + fnNames[i].name.length + 4, end);
    const callMatches = body.match(new RegExp(`\\b${fnNames[i].name}\\s*\\(`, 'g')) || [];
    if (callMatches.length >= 2) hasBinaryBranchRecursion = true;
    else if (callMatches.length === 1) hasSingleRecursion = true;
  }

  const hasMemoization = /\b(memo|dp|lru_cache|@cache)\b/.test(cleaned);
  const has2DTable = /\[\s*\]\s*\[\s*\]|\bvector\s*<\s*vector\b|\[\[.*\]\s*for\b|\bnew\s+\w+\[[^\]]+\]\[[^\]]+\]/.test(cleaned);
  const hasLinearAuxDS = /\b(dict|set|defaultdict|Counter|deque|list|vector|unordered_map|unordered_set|map|HashMap|HashSet|ArrayList|LinkedList|Stack|Queue)\b|new\s+\w+\[|new\s+Array\(|new\s+Map\(|new\s+Set\(|\[\s*0\s*\]\s*\*|=\s*\{\s*\}|=\s*\[\s*\]|\.(append|push|add|put|insert)\s*\(/.test(cleaned);

  // Determine Time Complexity
  let timeComplexity = 'O(1)';
  let timeExplanation = 'No loops or recursive calls detected; constant-time operations.';

  if (maxLoopDepth >= 3) {
    timeComplexity = 'O(N^3)';
    timeExplanation = `Detected ${maxLoopDepth}-level nested loops over input data.`;
  } else if (maxLoopDepth === 2) {
    if (hasHalvingLoop) {
      timeComplexity = 'O(N log N)';
      timeExplanation = 'Detected nested loop combining linear iteration with logarithmic binary halving.';
    } else {
      timeComplexity = 'O(N^2)';
      timeExplanation = 'Detected 2-level nested loops traversing input elements quadratically.';
    }
  } else if (hasBinaryBranchRecursion && !hasMemoization) {
    timeComplexity = 'O(2^N)';
    timeExplanation = 'Detected un-memoized multi-branch recursive calls leading to exponential branching.';
  } else if (hasSort || (maxLoopDepth === 1 && hasHeap)) {
    timeComplexity = 'O(N log N)';
    timeExplanation = hasSort
      ? 'Uses sorting over the input collection combined with linear traversal.'
      : 'Uses logarithmic heap/priority-queue operations inside a linear pass.';
  } else if (maxLoopDepth === 1 || (hasSingleRecursion && !hasHalvingLoop) || (hasBinaryBranchRecursion && hasMemoization)) {
    timeComplexity = has2DTable && hasMemoization ? 'O(N^2)' : 'O(N)';
    timeExplanation = hasBinaryBranchRecursion && hasMemoization
      ? 'Uses memoized/DP recursion across state space.'
      : maxLoopDepth === 1
        ? 'Single-level loop iterating linearly across input elements.'
        : 'Linear recursive traversal.';
  } else if (hasHalvingLoop || (hasSingleRecursion && hasHalvingLoop)) {
    timeComplexity = 'O(log N)';
    timeExplanation = 'Halves the search space on each iteration/step (logarithmic).';
  }

  // Determine Space Complexity
  let spaceComplexity = 'O(1)';
  let spaceExplanation = 'Uses constant extra variables regardless of input size.';
  if (has2DTable) {
    spaceComplexity = 'O(N^2)';
    spaceExplanation = 'Allocates a 2D matrix/table scaling quadratically with input dimensions.';
  } else if (hasLinearAuxDS || hasSingleRecursion || hasBinaryBranchRecursion) {
    spaceComplexity = 'O(N)';
    spaceExplanation = hasLinearAuxDS
      ? 'Allocates auxiliary linear storage (array, vector, map, set, or recursion stack).'
      : 'Call stack grows with recursion depth up to O(N).';
  }

  const normExpectedTC = normalizeBigO(expectedTimeComplexity);
  const normExpectedSC = normalizeBigO(expectedSpaceComplexity);
  const meetsExpectedTC = rankComplexity(timeComplexity) <= rankComplexity(normExpectedTC);
  const meetsExpectedSC = rankComplexity(spaceComplexity) <= rankComplexity(normExpectedSC);

  let recommendation = '';
  if (meetsExpectedTC && meetsExpectedSC) {
    recommendation = `Optimal efficiency achieved! Your ${timeComplexity} time and ${spaceComplexity} space meet the Mentor's target (${normExpectedTC} / ${normExpectedSC}).`;
  } else if (!meetsExpectedTC && optimalApproach) {
    recommendation = `Current time complexity is ${timeComplexity} (Target: ${normExpectedTC}). SaRu AI Recommendation from Mentor's Best Approach: ${optimalApproach}`;
  } else if (!meetsExpectedTC) {
    recommendation = `Your solution runs in ${timeComplexity}, which is slower than the Mentor's expected ${normExpectedTC}. Consider eliminating nested scans using hashing, sorting, two pointers, or binary search.`;
  } else if (!meetsExpectedSC && optimalApproach) {
    recommendation = `Time complexity (${timeComplexity}) meets target, but space is ${spaceComplexity} (Target: ${normExpectedSC}). Mentor Optimal Approach: ${optimalApproach}`;
  } else {
    recommendation = `Time complexity (${timeComplexity}) meets target, but space can be reduced from ${spaceComplexity} toward ${normExpectedSC} (e.g., in-place state or rolling variables).`;
  }

  return {
    timeComplexity,
    spaceComplexity,
    timeExplanation,
    spaceExplanation,
    expectedTimeComplexity: normExpectedTC,
    expectedSpaceComplexity: normExpectedSC,
    meetsExpectedTC,
    meetsExpectedSC,
    recommendation,
    reviewedBy: 'SaRu AI'
  };
};

module.exports = {
  normalizeBigO,
  rankComplexity,
  estimateMaxLoopDepth,
  analyzeStudentCodeComplexity
};
