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

/**
 * Fetch CSV buffer from candidate Google Sheet export URLs and parse worksheet rows.
 */
const fetchGoogleSheetRows = async (sheetUrl) => {
  const candidates = buildGoogleSheetCsvUrls(sheetUrl);
  if (candidates.length === 0) {
    throw new Error('Please provide a valid Google Sheet URL.');
  }

  let csvBuffer = null;
  let lastErrorStatus = null;

  for (const targetUrl of candidates) {
    try {
      const response = await fetch(targetUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
          Accept: 'text/csv,text/plain,application/json,*/*'
        },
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
      csvBuffer = buffer;
      break;
    } catch {
      // Try next export candidate URL
    }
  }

  if (!csvBuffer) {
    const statusHint = lastErrorStatus ? ` (HTTP ${lastErrorStatus})` : '';
    throw new Error(
      `Could not read Google Sheet${statusHint}. Set sharing to "Anyone with the link can view" or use File -> Share -> Publish to web (CSV).`
    );
  }

  const wb = xlsx.read(csvBuffer, { type: 'buffer' });
  const sheetName = wb.SheetNames[0];
  if (!sheetName) {
    throw new Error('The Google Sheet has no readable tabs.');
  }
  const ws = wb.Sheets[sheetName];
  return xlsx.utils.sheet_to_json(ws, { defval: '' });
};

const normalizeHeaderKey = (key = '') =>
  String(key)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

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
  fetchGoogleSheetRows,
  resolveAnswerIndex,
  parseQuizQuestionsFromRows,
  parseDefaultMark
};
