const MAX_ARRAY_ITEMS = 60;
const MAX_PATH_LEN = 120;
const MAX_LABEL_LEN = 50;
const MAX_SECTION_LEN = 40;
const MAX_SECTIONS = 20;

const isValidSidebarPath = (p) =>
  typeof p === 'string' && (p.startsWith('/') || /^#[a-zA-Z0-9_-]+$/.test(p));

const normalizePathList = (arr, limit = MAX_ARRAY_ITEMS) => {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, MAX_PATH_LEN);
    if (!isValidSidebarPath(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= limit) break;
  }
  return out;
};

/**
 * Normalizes persisted sidebar button & section customizations for Student, Mentor, and Admin panels.
 * Supports pins, hidden tabs, button renames, section renames, custom sections, cross-section shifts, and ordering.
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
      if (!isValidSidebarPath(cleanPath) || !cleanLabel) continue;
      customLabels[cleanPath] = cleanLabel;
      labelCount += 1;
    }
  }

  const customSections = [];
  if (Array.isArray(raw.customSections)) {
    const seenCustom = new Set();
    for (const secKey of raw.customSections) {
      if (typeof secKey !== 'string') continue;
      const cleanSec = secKey.trim().slice(0, MAX_SECTION_LEN);
      if (!cleanSec || !cleanSec.startsWith('custom_') || seenCustom.has(cleanSec)) continue;
      seenCustom.add(cleanSec);
      customSections.push(cleanSec);
      if (customSections.length >= 10) break;
    }
  }

  const customSectionNames = {};
  if (raw.customSectionNames && typeof raw.customSectionNames === 'object' && !Array.isArray(raw.customSectionNames)) {
    let nameCount = 0;
    for (const [secKey, nameVal] of Object.entries(raw.customSectionNames)) {
      if (nameCount >= MAX_SECTIONS) break;
      if (typeof secKey !== 'string' || typeof nameVal !== 'string') continue;
      const cleanSec = secKey.trim().slice(0, MAX_SECTION_LEN);
      const cleanName = nameVal.replace(/\s+/g, ' ').trim().slice(0, MAX_SECTION_LEN);
      if (!cleanSec || !cleanName) continue;
      customSectionNames[cleanSec] = cleanName;
      nameCount += 1;
    }
  }

  const sectionAssignments = {};
  if (raw.sectionAssignments && typeof raw.sectionAssignments === 'object' && !Array.isArray(raw.sectionAssignments)) {
    let assignCount = 0;
    for (const [pathKey, secKey] of Object.entries(raw.sectionAssignments)) {
      if (assignCount >= MAX_ARRAY_ITEMS) break;
      if (typeof pathKey !== 'string' || typeof secKey !== 'string') continue;
      const cleanPath = pathKey.trim().slice(0, MAX_PATH_LEN);
      const cleanSec = secKey.trim().slice(0, MAX_SECTION_LEN);
      if (!isValidSidebarPath(cleanPath) || !cleanSec) continue;
      sectionAssignments[cleanPath] = cleanSec;
      assignCount += 1;
    }
  }

  const orderedPathsBySection = {};
  if (raw.orderedPathsBySection && typeof raw.orderedPathsBySection === 'object' && !Array.isArray(raw.orderedPathsBySection)) {
    let secCount = 0;
    for (const [secKey, list] of Object.entries(raw.orderedPathsBySection)) {
      if (secCount >= MAX_SECTIONS) break;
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
      if (sectionOrder.length >= MAX_SECTIONS) break;
    }
  }

  const isEmpty =
    pinnedPaths.length === 0 &&
    hiddenPaths.length === 0 &&
    Object.keys(customLabels).length === 0 &&
    customSections.length === 0 &&
    Object.keys(customSectionNames).length === 0 &&
    Object.keys(sectionAssignments).length === 0 &&
    Object.keys(orderedPathsBySection).length === 0 &&
    sectionOrder.length === 0;

  if (isEmpty) return null;

  return {
    pinnedPaths,
    hiddenPaths,
    customLabels,
    customSections,
    customSectionNames,
    sectionAssignments,
    orderedPathsBySection,
    sectionOrder
  };
};

module.exports = {
  sanitizeSidebarPreferences
};
