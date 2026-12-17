const MAX_ARRAY_ITEMS = 60;
const MAX_PATH_LEN = 120;
const MAX_LABEL_LEN = 50;
const MAX_SECTION_LEN = 40;

const normalizePathList = (arr, limit = MAX_ARRAY_ITEMS) => {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, MAX_PATH_LEN);
    if (!trimmed.startsWith('/')) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= limit) break;
  }
  return out;
};

/**
 * Normalizes persisted sidebar button customizations for Student and Mentor panels.
 * Drops invalid types, excess lengths, and conflicting pinned/hidden entries cleanly.
 */
const sanitizeSidebarPreferences = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const pinnedPaths = normalizePathList(raw.pinnedPaths, 40);
  const pinnedSet = new Set(pinnedPaths);
  const hiddenPaths = normalizePathList(raw.hiddenPaths, MAX_ARRAY_ITEMS).filter(p => !pinnedSet.has(p));

  const customLabels = {};
  if (raw.customLabels && typeof raw.customLabels === 'object' && !Array.isArray(raw.customLabels)) {
    let labelCount = 0;
    for (const [key, val] of Object.entries(raw.customLabels)) {
      if (labelCount >= MAX_ARRAY_ITEMS) break;
      if (typeof key !== 'string' || typeof val !== 'string') continue;
      const cleanPath = key.trim().slice(0, MAX_PATH_LEN);
      const cleanLabel = val.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_LEN);
      if (!cleanPath.startsWith('/') || !cleanLabel) continue;
      customLabels[cleanPath] = cleanLabel;
      labelCount += 1;
    }
  }

  const orderedPathsBySection = {};
  if (raw.orderedPathsBySection && typeof raw.orderedPathsBySection === 'object' && !Array.isArray(raw.orderedPathsBySection)) {
    let secCount = 0;
    for (const [secKey, list] of Object.entries(raw.orderedPathsBySection)) {
      if (secCount >= 15) break;
      if (typeof secKey !== 'string') continue;
      const cleanSec = secKey.trim().slice(0, MAX_SECTION_LEN);
      if (!cleanSec) continue;
      const normalized = normalizePathList(list, MAX_ARRAY_ITEMS);
      if (normalized.length > 0) {
        orderedPathsBySection[cleanSec] = normalized;
        secCount += 1;
      }
    }
  }

  const sectionOrder = [];
  if (Array.isArray(raw.sectionOrder)) {
    const seenSec = new Set();
    for (const sec of raw.sectionOrder) {
      if (typeof sec !== 'string') continue;
      const cleanSec = sec.trim().slice(0, MAX_SECTION_LEN);
      if (!cleanSec || seenSec.has(cleanSec)) continue;
      seenSec.add(cleanSec);
      sectionOrder.push(cleanSec);
      if (sectionOrder.length >= 15) break;
    }
  }

  const isEmpty =
    pinnedPaths.length === 0 &&
    hiddenPaths.length === 0 &&
    Object.keys(customLabels).length === 0 &&
    Object.keys(orderedPathsBySection).length === 0 &&
    sectionOrder.length === 0;

  if (isEmpty) return null;

  return {
    pinnedPaths,
    hiddenPaths,
    customLabels,
    orderedPathsBySection,
    sectionOrder
  };
};

module.exports = {
  sanitizeSidebarPreferences
};
