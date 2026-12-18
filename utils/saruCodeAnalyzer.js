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

const STDIN_READER_RE = /\b(?:Scanner|BufferedReader|InputStreamReader|StringTokenizer|cin|scanf|getline|fgets|input|sys\.stdin|readline|nextInt|nextLong|nextDouble|nextLine|nextToken|hasNextInt|hasNextLong|hasNextLine|hasNext)\b|System\.in/;
const PURE_INPUT_CALL_RE = /\b(?:nextInt|nextLong|nextDouble|nextFloat|nextBoolean|nextLine|next|readLine|nextToken|hasNextInt|hasNextLong|hasNextDouble|hasNextLine|hasNext|parseInt|parseLong|parseDouble|cin|scanf|getline|fgets|input|readline|int\s*\(\s*input|float\s*\(\s*input)\b/;
const ALGO_WORK_IN_LOOP_RE = /\b(?:sort|sorted|HashMap|HashSet|TreeMap|TreeSet|PriorityQueue|Stack|Queue|Deque|System\.out|printf|cout|print|return|swap|mid|dp|memo|freq|count\s*\+\+|ans\b|sum\s*\+=|max\b|min\b|Math\.|Arrays\.|Collections\.)\b/;

/**
 * Strips pure terminal STDIN-ingestion loops (e.g. reading elements into arr[] / list / mat[][] via
 * Scanner/BufferedReader/cin/scanf/input) so reading array input from terminal does not inflate
 * algorithmic Time Complexity to O(N)/O(N^2). Streaming loops that also compute results (sum/if/print)
 * are preserved as genuine algorithmic passes.
 */
const stripPureTerminalInputLoops = (cleanedCode = '', language = 'python') => {
  if (!STDIN_READER_RE.test(cleanedCode)) return { algoCode: cleanedCode, hasTerminalInput: false };

  const lines = cleanedCode.split('\n');
  if (language === 'python') {
    const out = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const trimmed = line.trim();
      if (/^(for|while)\b/.test(trimmed)) {
        const baseIndent = line.search(/\S|$/);
        const bodyLines = [];
        let j = i + 1;
        while (j < lines.length) {
          const nextTrim = lines[j].trim();
          if (!nextTrim) {
            bodyLines.push(lines[j]);
            j += 1;
            continue;
          }
          const nextIndent = lines[j].search(/\S|$/);
          if (nextIndent <= baseIndent) break;
          bodyLines.push(lines[j]);
          j += 1;
        }
        const blockText = `${trimmed}\n${bodyLines.join('\n')}`;
        const hasInputCall = PURE_INPUT_CALL_RE.test(blockText);
        const hasIfOrAlgoWork = /\bif\b/.test(bodyLines.join('\n')) || ALGO_WORK_IN_LOOP_RE.test(bodyLines.join('\n'));
        if (hasInputCall && !hasIfOrAlgoWork) {
          i = j - 1;
          continue;
        }
      }
      out.push(line);
    }
    return { algoCode: out.join('\n'), hasTerminalInput: true };
  }

  // Brace-based languages (Java / C / C++ / JS): identify top-of-loop STDIN ingestion blocks
  const kept = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    const isLoopHeader = /^(for|while)\s*\(/.test(trimmed) || (/\b(for|while)\s*\(/.test(trimmed) && !trimmed.startsWith('}'));

    if (isLoopHeader) {
      // Single-line loop without '{'
      if (!trimmed.includes('{')) {
        const nextLine = (lines[i + 1] || '').trim();
        const combined = trimmed.endsWith(';') ? trimmed : `${trimmed} ${nextLine}`;
        if (PURE_INPUT_CALL_RE.test(combined) && !/\bif\s*\(/.test(combined) && !ALGO_WORK_IN_LOOP_RE.test(combined)) {
          if (!trimmed.endsWith(';') && lines[i + 1] !== undefined) i += 2;
          else i += 1;
          continue;
        }
      } else {
        // Multi-line brace-delimited loop
        let depth = 0;
        let started = false;
        let j = i;
        const blockLines = [];
        while (j < lines.length) {
          const l = lines[j];
          blockLines.push(l);
          for (const ch of l) {
            if (ch === '{') {
              depth += 1;
              started = true;
            } else if (ch === '}') {
              depth -= 1;
            }
          }
          j += 1;
          if (started && depth <= 0) break;
        }
        const blockStr = blockLines.join('\n');
        const headerOnly = blockLines[0] || '';
        const bodyOnly = blockLines.slice(1).join('\n');
        const isInputHeader = /\bhasNext(?:Int|Long|Double|Line)?\b|\bhasMoreTokens\b|\bcin\b|\bscanf\b/.test(headerOnly);
        const isPureFill = (isInputHeader || PURE_INPUT_CALL_RE.test(bodyOnly)) &&
          !/\bif\s*\(/.test(bodyOnly) &&
          !ALGO_WORK_IN_LOOP_RE.test(bodyOnly);
        if (isPureFill) {
          i = j;
          continue;
        }
      }
    }

    kept.push(line);
    i += 1;
  }

  return { algoCode: kept.join('\n'), hasTerminalInput: true };
};

/**
 * Counts auxiliary data-structure allocations beyond the primary terminal STDIN input storage.
 */
const countAuxiliaryStorage = (cleanedCode = '', { hasTerminalInput = false } = {}) => {
  const linearAuxDsMatches = cleanedCode.match(
    /\b(?:dict|defaultdict|Counter|HashMap|HashSet|TreeMap|TreeSet|LinkedHashMap|LinkedHashSet|unordered_map|unordered_set|Stack|Queue|ArrayDeque|PriorityQueue|LinkedList)\b|(?<![.\w])(?:set\s*(?:<|\()|map\s*<|deque\b|heapq\b)|new\s+(?:HashMap|HashSet|TreeMap|TreeSet|Stack|ArrayDeque|PriorityQueue|LinkedList|Map|Set)\b/g
  ) || [];
  const hasExplicitAuxStructure = linearAuxDsMatches.length > 0;

  // Count 2D tables / matrices
  const matrixAllocMatches = cleanedCode.match(
    /\[\s*\]\s*\[\s*\]|\bvector\s*<\s*vector\b|\[\[.*\]\s*for\b|\bnew\s+\w+\[[^\]]+\]\[[^\]]+\]/g
  ) || [];
  const matrixCount = matrixAllocMatches.length;

  // Count 1D array / list / vector / split allocations
  const linearArrayMatches = cleanedCode.match(
    /\bnew\s+(?:int|long|double|float|char|boolean|byte|short|String|Integer|Long|ArrayList|Array)\s*\[|\bnew\s+ArrayList\b|\bvector\s*<|\[\s*0\s*\]\s*\*|\blist\s*\(\s*map\b[^\n]*\binput\s*\([^)]*\)\s*\.\s*split\b|\blist\s*\(\s*map\b|\binput\s*\([^)]*\)\s*\.\s*split\b|\.\s*readLine\s*\(\s*\)\s*(?:\.\s*trim\s*\(\s*\)\s*)?\.\s*split\b/g
  ) || [];
  const extraNamedEmptyBrackets = hasTerminalInput
    ? []
    : (cleanedCode.match(/=\s*\{\s*\}|=\s*\[\s*\]/g) || []);
  const totalLinearContainers = linearArrayMatches.length + extraNamedEmptyBrackets.length;

  if (!hasTerminalInput) {
    return {
      has2DTable: matrixCount > 0,
      hasLinearAuxDS: hasExplicitAuxStructure || totalLinearContainers > 0 ||
        /\b(?:list|vector)\b|new\s+\w+\[|new\s+Array\(|\.(append|push|add|put|insert)\s*\(/.test(cleanedCode)
    };
  }

  // With terminal STDIN input:
  // - 1 primary 2D input matrix alone does NOT count as O(N^2) auxiliary space (2+ does).
  // - 1 primary 1D input array/ArrayList/vector/split alone does NOT count as O(N) auxiliary space (2+ or explicit HashMap/Set/Stack/Queue/PQ does).
  const hasAux2DTable = matrixCount >= 2;
  const hasAuxLinearContainer = matrixCount >= 1
    ? totalLinearContainers >= 1
    : totalLinearContainers >= 2;

  return {
    has2DTable: hasAux2DTable,
    hasLinearAuxDS: hasExplicitAuxStructure || hasAuxLinearContainer
  };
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

const HALVING_LOOP_RE = /\b(while|for)\b[\s\S]{0,180}(?:\/=\s*2|\/\/=\s*2|>>>?=\s*1|\*=\s*2|<<=\s*1|\(\s*\w+\s*\+\s*\w+\s*\)\s*(?:\/\/\s*2|\/\s*2|>>>?\s*1)|\w+\s*=\s*\w+\s*\+\s*\(\s*\w+\s*-\s*\w+\s*\)\s*(?:\/\/\s*2|\/\s*2|>>>?\s*1))/;
const BINARY_SEARCH_FN_RE = /\bbisect_left\b|\bbisect_right\b|\blower_bound\b|\bupper_bound\b|\bbinary_search\b|\bArrays\.binarySearch\b/;

/**
 * Checks whether a single-level loop set contains a linear scan (non-halving for/while loop)
 * versus only logarithmic halving loops (such as Binary Search).
 */
const hasNonHalvingLinearLoop = (algoCode = '', language = 'python') => {
  const linearForRe = language === 'python'
    ? /^\s*for\s+\w+(?:\s*,\s*\w+)*\s+in\b/m
    : /\bfor\s*\([^;{}]*;[^;{}]*;[^){}]*(?:\+\+|--|\+=\s*1|-=\s*1)\s*\)|\bfor\s*\(\s*[\w.<>\[\]]+\s+\w+\s*:/;
  if (linearForRe.test(algoCode)) return true;

  // Check for while loops that increment/decrement linearly by 1 without halving
  const whileMatches = algoCode.match(/\bwhile\b[\s\S]{0,220}/g) || [];
  return whileMatches.some((chunk) => !HALVING_LOOP_RE.test(chunk));
};

/**
 * Estimate Time & Space Complexity from student's multi-file workspace and compare against
 * the Mentor's expected complexity & optimal approach.
 * Terminal STDIN array/matrix ingestion is excluded from auxiliary SC and algorithmic TC.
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
  const { algoCode, hasTerminalInput } = stripPureTerminalInputLoops(cleaned, language);
  const maxLoopDepth = estimateMaxLoopDepth(algoCode, language);

  const hasSort = /\b(sort|sorted|Arrays\.sort|Collections\.sort|\.sort)\s*\(/.test(algoCode);
  const hasHalvingLoop = HALVING_LOOP_RE.test(algoCode) || BINARY_SEARCH_FN_RE.test(algoCode);
  const hasHeap = /\b(heapq|priority_queue|PriorityQueue)\b/.test(algoCode);

  // Detect recursion calls inside named functions/methods
  let hasBinaryBranchRecursion = false;
  let hasSingleRecursion = false;
  const fnNames = [];
  const fnRegex = /(?:def|function|int|long|void|double|boolean|bool|string|String|auto)\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g;
  let m;
  while ((m = fnRegex.exec(algoCode)) !== null) {
    if (!['main', 'if', 'for', 'while', 'switch', 'solve'].includes(m[1])) {
      fnNames.push({ name: m[1], idx: m.index });
    }
  }
  for (let i = 0; i < fnNames.length; i++) {
    const start = fnNames[i].idx;
    const end = i + 1 < fnNames.length ? fnNames[i + 1].idx : algoCode.length;
    const body = algoCode.slice(start + fnNames[i].name.length + 4, end);
    const callMatches = body.match(new RegExp(`\\b${fnNames[i].name}\\s*\\(`, 'g')) || [];
    if (callMatches.length >= 2) hasBinaryBranchRecursion = true;
    else if (callMatches.length === 1) hasSingleRecursion = true;
  }

  const hasMemoization = /\b(memo|dp|lru_cache|@cache)\b/.test(algoCode);
  const { has2DTable, hasLinearAuxDS } = countAuxiliaryStorage(cleaned, { hasTerminalInput });

  // Determine Time Complexity (excluding pure STDIN reading loops)
  let timeComplexity = 'O(1)';
  let timeExplanation = hasTerminalInput
    ? 'Algorithmic steps run in constant O(1) time (terminal input reading excluded).'
    : 'No loops or recursive calls detected; constant-time operations.';

  if (maxLoopDepth >= 3) {
    timeComplexity = 'O(N^3)';
    timeExplanation = `Detected ${maxLoopDepth}-level nested loops over input data.`;
  } else if (maxLoopDepth === 2) {
    if (hasHalvingLoop && !/\bfor\b[\s\S]{0,120}\bfor\b/.test(algoCode)) {
      timeComplexity = 'O(N log N)';
      timeExplanation = 'Detected nested loop combining linear iteration with logarithmic binary halving.';
    } else {
      timeComplexity = 'O(N^2)';
      timeExplanation = 'Detected 2-level nested loops traversing elements quadratically.';
    }
  } else if (hasBinaryBranchRecursion && !hasMemoization) {
    timeComplexity = 'O(2^N)';
    timeExplanation = 'Detected un-memoized multi-branch recursive calls leading to exponential branching.';
  } else if (hasSort || (maxLoopDepth === 1 && hasHeap)) {
    timeComplexity = 'O(N log N)';
    timeExplanation = hasSort
      ? 'Uses sorting over the input collection (O(N log N)).'
      : 'Uses logarithmic heap/priority-queue operations inside a linear pass.';
  } else if ((maxLoopDepth === 1 && hasHalvingLoop && !hasNonHalvingLinearLoop(algoCode, language)) ||
    ((hasHalvingLoop || BINARY_SEARCH_FN_RE.test(algoCode)) && maxLoopDepth === 0)) {
    timeComplexity = 'O(log N)';
    timeExplanation = 'Halves the search space on each step (logarithmic binary search; terminal input read excluded).';
  } else if (maxLoopDepth === 1 || (hasSingleRecursion && !hasHalvingLoop) || (hasBinaryBranchRecursion && hasMemoization)) {
    timeComplexity = has2DTable && hasMemoization ? 'O(N^2)' : 'O(N)';
    timeExplanation = hasBinaryBranchRecursion && hasMemoization
      ? 'Uses memoized/DP recursion across state space.'
      : maxLoopDepth === 1
        ? 'Single-level algorithmic loop iterating linearly.'
        : 'Linear recursive traversal.';
  }

  // Determine Auxiliary Space Complexity (primary STDIN input container excluded)
  let spaceComplexity = 'O(1)';
  let spaceExplanation = hasTerminalInput
    ? 'Uses O(1) auxiliary extra space (primary terminal input array/list excluded).'
    : 'Uses constant extra variables regardless of input size.';
  if (has2DTable) {
    spaceComplexity = 'O(N^2)';
    spaceExplanation = 'Allocates a 2D auxiliary table scaling quadratically with input dimensions.';
  } else if (hasLinearAuxDS || hasSingleRecursion || hasBinaryBranchRecursion) {
    spaceComplexity = 'O(N)';
    spaceExplanation = hasLinearAuxDS
      ? 'Allocates auxiliary linear storage beyond the input array (map, set, stack, queue, or extra array).'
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
  stripPureTerminalInputLoops,
  countAuxiliaryStorage,
  analyzeStudentCodeComplexity
};
