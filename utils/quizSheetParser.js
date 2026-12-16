const xlsx = require('xlsx');

const DEFAULT_MARK = 1;

/**
 * Convert a Google Sheet link (standard /d/<ID> or published /d/e/2PACX-...)
 * into ordered CSV export candidate URLs.
 */
const buildGoogleSheetCsvUrls = (inputUrl) => {
  if (!inputUrl || typeof inputUrl !== 'string') return [];
  const trimmed = inputUrl.trim();
  if (!trimmed) return [];

  const candidateUrls = [];
  if (trimmed.includes('output=csv') || trimmed.includes('format=csv')) {
    candidateUrls.push(trimmed);
  }

  let pubId = null;
  let stdId = null;

  const pubMatch = trimmed.match(/\/spreadsheets\/d\/e\/([a-zA-Z0-9-_]+)/);
  if (pubMatch?.[1]) {
    pubId = pubMatch[1];
  } else {
    const stdMatch = trimmed.match(/\/spreadsheets\/d\/(?!e\/)([a-zA-Z0-9-_]+)/);
    if (stdMatch?.[1]) {
      stdId = stdMatch[1];
    }
  }

  const gidMatch = trimmed.match(/[?&]gid=(\d+)/) || trimmed.match(/#gid=(\d+)/);
  const gid = gidMatch?.[1] || '0';

  if (pubId) {
    candidateUrls.push(`https://docs.google.com/spreadsheets/d/e/${pubId}/pub?gid=${gid}&single=true&output=csv`);
    candidateUrls.push(`https://docs.google.com/spreadsheets/d/e/${pubId}/pub?output=csv`);
  }
  if (stdId) {
    candidateUrls.push(`https://docs.google.com/spreadsheets/d/${stdId}/export?format=csv&gid=${gid}`);
    candidateUrls.push(`https://docs.google.com/spreadsheets/d/${stdId}/pub?output=csv&gid=${gid}`);
    candidateUrls.push(`https://docs.google.com/spreadsheets/d/${stdId}/gviz/tq?tqx=out:csv&gid=${gid}`);
  }

  if (candidateUrls.length === 0) {
    candidateUrls.push(trimmed);
  }

  return [...new Set(candidateUrls)];
};

const buildGoogleSheetWorkbookUrls = (inputUrl) => {
  if (!inputUrl || typeof inputUrl !== 'string') return [];
  const trimmed = inputUrl.trim();
  const urls = [];
  const pubMatch = trimmed.match(/\/spreadsheets\/d\/e\/([a-zA-Z0-9-_]+)/);
  if (pubMatch?.[1]) {
    urls.push(`https://docs.google.com/spreadsheets/d/e/${pubMatch[1]}/pub?output=xlsx`);
  } else {
    const stdMatch = trimmed.match(/\/spreadsheets\/d\/(?!e\/)([a-zA-Z0-9-_]+)/);
    if (stdMatch?.[1]) {
      urls.push(`https://docs.google.com/spreadsheets/d/${stdMatch[1]}/export?format=xlsx`);
    }
  }
  return [...new Set(urls)];
};

const normalizeHeaderKey = (key = '') =>
  String(key)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

/**
 * Inspect only the header line (first non-empty row) so many `;;` in body cells
 * (such as 30+ test cases) never trick SheetJS into picking `;` over `,` as the CSV separator.
 */
const detectHeaderSeparator = (text = '') => {
  const firstLine = String(text || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .find((l) => l.trim().length > 0) || '';
  if (firstLine.includes('\t')) return '\t';
  if (firstLine.includes(',')) return ',';
  if (firstLine.includes(';')) return ';';
  return ',';
};

const rowsMatchAnyHeader = (rows = [], normalizedAliases = []) => {
  if (!Array.isArray(rows) || rows.length === 0) return false;
  if (!Array.isArray(normalizedAliases) || normalizedAliases.length === 0) return true;
  const aliasSet = new Set(normalizedAliases.map(normalizeHeaderKey));
  return rows.some((row) =>
    Object.keys(row || {}).some((k) => aliasSet.has(normalizeHeaderKey(k)))
  );
};

const extractRowsFromWorksheet = (ws, requiredAliases = []) => {
  if (!ws) return [];
  const directRows = xlsx.utils.sheet_to_json(ws, { defval: '' });
  if (rowsMatchAnyHeader(directRows, requiredAliases)) {
    return directRows;
  }

  // Fallback: if row 1 is a blank/banner row, scan up to 15 rows to locate the real header row
  if (Array.isArray(requiredAliases) && requiredAliases.length > 0) {
    const aliasSet = new Set(requiredAliases.map(normalizeHeaderKey));
    const matrix = xlsx.utils.sheet_to_json(ws, { header: 1, defval: '' });
    const maxScan = Math.min(15, matrix.length);
    for (let r = 1; r < maxScan; r += 1) {
      const candidateHeaders = (matrix[r] || []).map((cell) => String(cell ?? '').trim());
      if (candidateHeaders.some((h) => aliasSet.has(normalizeHeaderKey(h)))) {
        const mapped = [];
        for (let i = r + 1; i < matrix.length; i += 1) {
          const vals = matrix[i] || [];
          const obj = {};
          let hasContent = false;
          candidateHeaders.forEach((hdr, colIdx) => {
            if (!hdr) return;
            const v = vals[colIdx] ?? '';
            if (String(v).trim() !== '') hasContent = true;
            obj[hdr] = v;
          });
          if (hasContent) mapped.push(obj);
        }
        if (mapped.length > 0) return mapped;
      }
    }
  }

  return directRows;
};

const readDelimitedTextToRows = (rawText, requiredAliases = []) => {
  const normalized = String(rawText || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!normalized) return [];

  const FS = detectHeaderSeparator(normalized);
  const workbook = xlsx.read(normalized, { type: 'string', FS, raw: true });
  const sheetName = workbook.SheetNames?.[0];
  if (!sheetName) return [];
  return extractRowsFromWorksheet(workbook.Sheets[sheetName], requiredAliases);
};

/**
 * Fetch CSV or multi-tab XLSX from Google Sheet export URLs and parse worksheet rows.
 */
const fetchGoogleSheetRows = async (sheetUrl, { requiredAliases = [] } = {}) => {
  const candidates = buildGoogleSheetCsvUrls(sheetUrl);
  if (candidates.length === 0) {
    throw new Error('Please provide a valid Google Sheet URL.');
  }

  const fetchHeaders = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
    Accept: 'text/csv,text/plain,application/json,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,*/*'
  };

  let lastErrorStatus = null;
  let fallbackRows = null;

  for (const targetUrl of candidates) {
    try {
      const response = await fetch(targetUrl, {
        headers: fetchHeaders,
        redirect: 'follow'
      });
      if (!response.ok) {
        lastErrorStatus = response.status;
        continue;
      }
      const contentType = String(response.headers.get('content-type') || '').toLowerCase();
      const buffer = Buffer.from(await response.arrayBuffer());
      const preview = buffer.toString('utf8', 0, 300).trim().toLowerCase();
      if (preview.startsWith('<!doctype') || preview.startsWith('<html') || contentType.includes('text/html')) {
        continue;
      }

      const rows = readDelimitedTextToRows(buffer.toString('utf8'), requiredAliases);
      if (rowsMatchAnyHeader(rows, requiredAliases)) {
        return rows;
      }
      if (!fallbackRows && rows.length > 0) {
        fallbackRows = rows;
      }
    } catch {
      // Try next export candidate URL
    }
  }

  // If the first/default tab lacked expected headers (e.g. Sheet3 holds the coding tasks), inspect full multi-tab XLSX export
  if (requiredAliases.length > 0) {
    const workbookUrls = buildGoogleSheetWorkbookUrls(sheetUrl);
    for (const wbUrl of workbookUrls) {
      try {
        const response = await fetch(wbUrl, { headers: fetchHeaders, redirect: 'follow' });
        if (!response.ok) {
          lastErrorStatus = response.status;
          continue;
        }
        const contentType = String(response.headers.get('content-type') || '').toLowerCase();
        const buffer = Buffer.from(await response.arrayBuffer());
        const preview = buffer.toString('utf8', 0, 300).trim().toLowerCase();
        if (preview.startsWith('<!doctype') || preview.startsWith('<html') || contentType.includes('text/html')) {
          continue;
        }
        const wb = xlsx.read(buffer, { type: 'buffer' });
        for (const name of wb.SheetNames || []) {
          const sheetRows = extractRowsFromWorksheet(wb.Sheets[name], requiredAliases);
          if (rowsMatchAnyHeader(sheetRows, requiredAliases)) {
            return sheetRows;
          }
          if (!fallbackRows && sheetRows.length > 0) {
            fallbackRows = sheetRows;
          }
        }
      } catch {
        // Ignore and fall back cleanly
      }
    }

    // Fallback for /d/e/2PACX-... published pages: scrape all sheet tab gids from /pubhtml and probe CSV per tab
    const pubIdMatch = String(sheetUrl || '').match(/\/spreadsheets\/d\/e\/([a-zA-Z0-9-_]+)/);
    if (pubIdMatch?.[1]) {
      try {
        const htmlRes = await fetch(`https://docs.google.com/spreadsheets/d/e/${pubIdMatch[1]}/pubhtml`, {
          headers: fetchHeaders,
          redirect: 'follow'
        });
        if (htmlRes.ok) {
          const html = await htmlRes.text();
          const gidMatches = [...html.matchAll(/(?:gid[=:"'\s]+)([0-9]+)/gi)].map((m) => m[1]);
          const tabGids = [...new Set(gidMatches)].slice(0, 10);
          for (const tabGid of tabGids) {
            const tabCsvUrl = `https://docs.google.com/spreadsheets/d/e/${pubIdMatch[1]}/pub?gid=${tabGid}&single=true&output=csv`;
            if (candidates.includes(tabCsvUrl)) continue;
            const tabRes = await fetch(tabCsvUrl, { headers: fetchHeaders, redirect: 'follow' });
            if (!tabRes.ok) continue;
            const buf = Buffer.from(await tabRes.arrayBuffer());
            const prev = buf.toString('utf8', 0, 200).trim().toLowerCase();
            if (prev.startsWith('<!doctype') || prev.startsWith('<html')) continue;
            const tabRows = readDelimitedTextToRows(buf.toString('utf8'), requiredAliases);
            if (rowsMatchAnyHeader(tabRows, requiredAliases)) {
              return tabRows;
            }
            if (!fallbackRows && tabRows.length > 0) {
              fallbackRows = tabRows;
            }
          }
        }
      } catch {
        // Ignore pubhtml tab scan fallback error
      }
    }
  }

  if (fallbackRows) {
    return fallbackRows;
  }

  const statusHint = lastErrorStatus ? ` (HTTP ${lastErrorStatus})` : '';
  throw new Error(
    `Could not read Google Sheet${statusHint}. Set sharing to "Anyone with the link can view" or use File -> Share -> Publish to web (CSV).`
  );
};

const buildRowLookup = (row) => {
  const lookup = new Map();
  for (const [k, v] of Object.entries(row || {})) {
    const nk = normalizeHeaderKey(k);
    if (nk) lookup.set(nk, v);
  }
  return lookup;
};

const pickField = (lookup, aliases = []) => {
  for (const alias of aliases) {
    const val = lookup.get(alias);
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      return String(val).trim();
    }
  }
  return '';
};

const parseDefaultMark = (val, fallback = DEFAULT_MARK) => {
  const parsed = Number(val);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  return fallback;
};

/**
 * Resolve answer token ("A", "Option B", "2", or exact option text) to 0-based index.
 */
const resolveAnswerIndex = (rawAnswer, options = []) => {
  const token = String(rawAnswer || '').trim();
  if (!token || options.length === 0) return -1;

  const upper = token.toUpperCase();
  const letterMatch = upper.match(/^(?:OPTION\s*)?([A-D])$/);
  if (letterMatch?.[1]) {
    const idx = letterMatch[1].charCodeAt(0) - 65;
    if (idx >= 0 && idx < options.length) return idx;
  }

  const numMatch = upper.match(/^(?:OPTION\s*)?([1-4])$/);
  if (numMatch?.[1]) {
    const idx = Number(numMatch[1]) - 1;
    if (idx >= 0 && idx < options.length) return idx;
  }

  const normalizedToken = token.toLowerCase().replace(/\s+/g, ' ');
  return options.findIndex(opt => opt.toLowerCase().replace(/\s+/g, ' ') === normalizedToken);
};

/**
 * Parse spreadsheet rows into validated quiz questions applying defaultMarks when per-row marks are absent.
 */
const parseQuizQuestionsFromRows = (rawRows = [], defaultMarks = DEFAULT_MARK) => {
  const safeDefaultMark = parseDefaultMark(defaultMarks, DEFAULT_MARK);
  const questions = [];
  const skippedRows = [];

  (Array.isArray(rawRows) ? rawRows : []).forEach((row, index) => {
    const rowNumber = index + 2; // 1-indexed spreadsheet row assuming header on row 1
    const lookup = buildRowLookup(row);

    const questionText = pickField(lookup, ['question', 'questiontext', 'q', 'prompt', 'title']);
    const optA = pickField(lookup, ['optiona', 'a', 'opt1', 'option1', 'choicea', 'choice1']);
    const optB = pickField(lookup, ['optionb', 'b', 'opt2', 'option2', 'choiceb', 'choice2']);
    const optC = pickField(lookup, ['optionc', 'c', 'opt3', 'option3', 'choicec', 'choice3']);
    const optD = pickField(lookup, ['optiond', 'd', 'opt4', 'option4', 'choiced', 'choice4']);
    const rawAns = pickField(lookup, ['answer', 'correctanswer', 'correctoption', 'ans', 'key', 'correct']);
    const rawMarks = pickField(lookup, ['marks', 'mark', 'score', 'points', 'weight']);
    const explanation = pickField(lookup, ['explanation', 'solution', 'hint', 'note']);

    const rawOptions = [optA, optB, optC, optD];
    const hasAnyValue = Boolean(questionText || rawAns || rawOptions.some(Boolean));
    if (!hasAnyValue) return;

    if (!questionText) {
      skippedRows.push({ rowNumber, reason: 'Missing question text' });
      return;
    }

    const options = rawOptions.filter(Boolean);
    if (options.length < 2) {
      skippedRows.push({ rowNumber, questionText, reason: 'At least 2 options (Option A & Option B) are required' });
      return;
    }

    const correctOptionIndex = resolveAnswerIndex(rawAns, options);
    if (correctOptionIndex < 0) {
      skippedRows.push({
        rowNumber,
        questionText,
        reason: rawAns
          ? `Answer "${rawAns}" did not match A-D or any option value`
          : 'Missing Answer / Correct Option'
      });
      return;
    }

    const marks = rawMarks !== '' ? parseDefaultMark(rawMarks, safeDefaultMark) : safeDefaultMark;

    questions.push({
      questionText,
      options,
      correctOptionIndex,
      marks,
      explanation
    });
  });

  return {
    questions,
    skippedRows,
    totalRowsRead: Array.isArray(rawRows) ? rawRows.length : 0,
    defaultMarksPerQuestion: safeDefaultMark
  };
};

module.exports = {
  buildGoogleSheetCsvUrls,
  buildGoogleSheetWorkbookUrls,
  detectHeaderSeparator,
  readDelimitedTextToRows,
  extractRowsFromWorksheet,
  fetchGoogleSheetRows,
  resolveAnswerIndex,
  parseQuizQuestionsFromRows,
  parseDefaultMark
};
