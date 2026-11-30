/**
 * Utilities for Auto-Schedule WFH Access and Auto-Checkout IST timing & cohort resolution.
 */

/**
 * Normalize a time string (e.g., "19:00", "7:00 PM", "07:05 pm", "9:5") to zero-padded 24h "HH:mm".
 */
const normalizeHHmm = (timeStr, fallback = '19:00') => {
  if (!timeStr || typeof timeStr !== 'string') return fallback;
  const trimmed = timeStr.trim().toUpperCase();

  const match12 = trimmed.match(/^(\d{1,2}):(\d{1,2})\s*(AM|PM)$/);
  if (match12) {
    let hour = parseInt(match12[1], 10);
    const minute = parseInt(match12[2], 10);
    const period = match12[3];
    if (Number.isNaN(hour) || Number.isNaN(minute) || hour < 1 || hour > 12 || minute < 0 || minute > 59) {
      return fallback;
    }
    if (period === 'PM' && hour !== 12) hour += 12;
    if (period === 'AM' && hour === 12) hour = 0;
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  }

  const match24 = trimmed.match(/^(\d{1,2}):(\d{1,2})$/);
  if (match24) {
    const hour = parseInt(match24[1], 10);
    const minute = parseInt(match24[2], 10);
    if (Number.isNaN(hour) || Number.isNaN(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      return fallback;
    }
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  }

  return fallback;
};

/**
 * Locale-independent IST "HH:mm" clock string.
 */
const getISTTimeStr = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(date);
  let hour = parts.find(p => p.type === 'hour')?.value || '00';
  const minute = parts.find(p => p.type === 'minute')?.value || '00';
  if (hour === '24') hour = '00';
  return `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
};

/**
 * Resolve which students should be affected by Auto-WFH Grant or Auto-Onsite-Checkout.
 * When `restrictedToGranted` is true, combines preserved `activatedStudentIds` (which survive
 * 5 PM On-Site CheckInAccess deletion) with any active `currentGrantedIds`.
 * When `restrictedToGranted` is false, targets all approved students in the batch (plus current grants).
 */
const resolveAutoScheduleTargetIds = ({
  restrictedToGranted = false,
  activatedStudentIds = [],
  currentGrantedIds = [],
  approvedStudentIds = []
}) => {
  const seen = new Set();
  const result = [];

  const pushUnique = (list) => {
    for (const id of list || []) {
      if (!id) continue;
      const key = id.toString();
      if (!seen.has(key)) {
        seen.add(key);
        result.push(id);
      }
    }
  };

  if (restrictedToGranted) {
    pushUnique(activatedStudentIds);
    pushUnique(currentGrantedIds);
  } else {
    pushUnique(approvedStudentIds);
    pushUnique(currentGrantedIds);
  }

  return result;
};

module.exports = {
  normalizeHHmm,
  getISTTimeStr,
  resolveAutoScheduleTargetIds
};
