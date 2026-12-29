const crypto = require('crypto');
const { normalizeIdStr } = require('./clusterHelper');
const { isSundayIST } = require('./workloadBonusHelper');

const MOBILE_STATUS = {
  AWAITING_DEPOSIT: 'awaiting_deposit',
  DEPOSITED: 'deposited',
  RELEASED_FOR_BREAK: 'released_for_break',
  NOT_BROUGHT_PENDING: 'not_brought_pending',
  NOT_BROUGHT_APPROVED: 'not_brought_approved',
  NOT_BROUGHT_REJECTED: 'not_brought_rejected'
};

const CLEARED_STATUSES = new Set([
  MOBILE_STATUS.DEPOSITED,
  MOBILE_STATUS.NOT_BROUGHT_APPROVED
]);

const hasCompletedInitialMobileClearance = (record) => {
  if (!record) return false;
  if (CLEARED_STATUSES.has(record.status)) return true;
  if (record.initialCheckInGranted || (Number(record.depositCount) || 0) >= 1) return true;
  return false;
};

const DUPLICATE_SCAN_BLOCKED_STATUSES = new Set([
  MOBILE_STATUS.AWAITING_DEPOSIT,
  MOBILE_STATUS.DEPOSITED,
  MOBILE_STATUS.NOT_BROUGHT_APPROVED
]);

const normalizeRollNumber = (val = '') => String(val || '').trim().toUpperCase();

const getSigningSecret = () => {
  return process.env.MOBILE_QR_SECRET || process.env.JWT_SECRET || 'ssms-daily-mobile-collection-secret';
};

/**
 * Generates an unpredictable random hex nonce for dynamic QR sessions.
 */
const generateNonce = (bytes = 16) => crypto.randomBytes(bytes).toString('hex');

/**
 * Generates a short readable session code (e.g. "MC-7A2F9B") for display.
 */
const generateSessionCode = () => `MC-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

/**
 * Extracts raw `<payloadB64>.<sig>` token from either a scanned URL, JSON string, or direct token string.
 */
const extractTokenFromQrInput = (rawInput) => {
  if (!rawInput) return '';
  const trimmed = String(rawInput).trim();
  if (!trimmed) return '';

  // Direct JSON payload support
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && (parsed.t || parsed.token)) {
        return String(parsed.t || parsed.token).trim();
      }
    } catch {
      // Fall through to URL/raw handling
    }
  }

  // Full URL support (e.g. https://.../student/mobile-scan?t=...)
  if (/^https?:\/\//i.test(trimmed) || trimmed.includes('?') || trimmed.startsWith('/')) {
    try {
      const urlObj = new URL(trimmed.startsWith('http') ? trimmed : `https://local.invalid${trimmed.startsWith('/') ? '' : '/'}${trimmed}`);
      const qToken = urlObj.searchParams.get('t') || urlObj.searchParams.get('token');
      if (qToken) return qToken.trim();
    } catch {
      const match = trimmed.match(/[?&](?:t|token)=([^&#]+)/i);
      if (match && match[1]) {
        try {
          return decodeURIComponent(match[1]).trim();
        } catch {
          return match[1].trim();
        }
      }
    }
  }

  return trimmed;
};

/**
 * Signs a dynamic daily QR token for a given batch, dateStr, and nonce.
 */
const signDynamicQrToken = ({
  batchId,
  dateStr,
  nonce,
  issuedAtMs = Date.now(),
  ttlMs = 90 * 1000
}) => {
  const bId = normalizeIdStr(batchId);
  if (!bId || !dateStr || !nonce) {
    throw new Error('batchId, dateStr, and nonce are required to sign dynamic QR token.');
  }

  const payloadObj = {
    v: 1,
    b: bId,
    d: String(dateStr),
    n: String(nonce),
    iat: Number(issuedAtMs),
    exp: Number(issuedAtMs) + Math.max(15000, Number(ttlMs) || 90000)
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(payloadB64)
    .digest('base64url');

  return {
    token: `${payloadB64}.${sig}`,
    payload: payloadObj
  };
};

/**
 * Cryptographically verifies a scanned QR token against an active daily MobileCollectionSession.
 */
const verifyDynamicQrToken = ({
  rawInput,
  session,
  todayDateStr,
  nowMs = Date.now()
}) => {
  const tokenStr = extractTokenFromQrInput(rawInput);
  if (!tokenStr || !tokenStr.includes('.')) {
    return { valid: false, reason: 'Invalid QR code format. Please scan the live Daily Mobile Collection QR code.' };
  }

  const parts = tokenStr.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: 'Malformed QR token.' };
  }

  const [payloadB64, providedSig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(payloadB64)
    .digest('base64url');

  const sigBufA = Buffer.from(providedSig, 'utf8');
  const sigBufB = Buffer.from(expectedSig, 'utf8');
  if (sigBufA.length !== sigBufB.length || !crypto.timingSafeEqual(sigBufA, sigBufB)) {
    return { valid: false, reason: 'Invalid QR signature. Tampered or unrecognized QR code.' };
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'Corrupted QR payload.' };
  }

  if (!payload || payload.v !== 1 || !payload.b || !payload.d || !payload.n) {
    return { valid: false, reason: 'Incomplete QR payload.' };
  }

  if (todayDateStr && payload.d !== todayDateStr) {
    return { valid: false, reason: `This QR code is for ${payload.d}, not today (${todayDateStr}). Please scan today's live QR code.` };
  }

  if (!session) {
    return { valid: false, reason: 'No mobile collection session is active for this batch today.' };
  }

  if (payload.b !== normalizeIdStr(session.batchId)) {
    return { valid: false, reason: 'This QR code belongs to a different batch.' };
  }

  if (payload.d !== session.dateStr) {
    return { valid: false, reason: 'QR date mismatch with active collection session.' };
  }

  if (!session.isActive) {
    return { valid: false, reason: 'Today\'s QR collection session is currently paused or closed by the Mentor/Admin.' };
  }

  if (Number(payload.exp || 0) < nowMs) {
    return { valid: false, reason: 'This dynamic QR code has expired. Please scan the refreshed QR code on screen.' };
  }

  const isCurrentNonce = payload.n === session.currentTokenNonce;
  const isGraceNonce = Boolean(session.previousTokenNonce && payload.n === session.previousTokenNonce);
  if (!isCurrentNonce && !isGraceNonce) {
    return { valid: false, reason: 'This dynamic QR code has rotated out. Please scan the latest QR code displayed by your Mentor/Admin.' };
  }

  return {
    valid: true,
    payload,
    token: tokenStr
  };
};

/**
 * Checks whether a session nonce should rotate based on rotationIntervalSeconds and returns mutation info.
 */
const rotateSessionNonceIfDue = (session, nowMs = Date.now(), force = false) => {
  if (!session) return false;
  const intervalMs = Math.max(15, Number(session.rotationIntervalSeconds || 300)) * 1000;
  const lastRotatedMs = session.qrRotatedAt ? new Date(session.qrRotatedAt).getTime() : 0;

  if (!force && session.currentTokenNonce && (nowMs - lastRotatedMs) < intervalMs) {
    return false;
  }

  if (session.currentTokenNonce) {
    session.previousTokenNonce = session.currentTokenNonce;
  }
  session.currentTokenNonce = generateNonce(16);
  session.qrRotatedAt = new Date(nowMs);
  return true;
};

/**
 * Prevents duplicate student QR scans or overwriting an already-cleared/pending state.
 */
const canStudentScanQr = (existingRecord) => {
  if (!existingRecord) return { allowed: true };

  if (existingRecord.status === MOBILE_STATUS.AWAITING_DEPOSIT) {
    return {
      allowed: false,
      code: 'DUPLICATE_SCAN_AWAITING',
      message: 'Duplicate scan blocked: You have already scanned today\'s QR and your status is Awaiting Deposit. Please drop your mobile at the front bench for Mentor/Admin confirmation.'
    };
  }

  if (existingRecord.status === MOBILE_STATUS.DEPOSITED) {
    return {
      allowed: false,
      code: 'DUPLICATE_SCAN_DEPOSITED',
      message: 'Duplicate scan blocked: Your mobile submission for today is already confirmed as Deposited.'
    };
  }

  if (existingRecord.status === MOBILE_STATUS.NOT_BROUGHT_APPROVED) {
    return {
      allowed: false,
      code: 'DUPLICATE_SCAN_APPROVED_EXEMPTION',
      message: 'Duplicate scan blocked: Your "Mobile Not Brought" exception is already approved by Admin for today.'
    };
  }

  if (existingRecord.status === MOBILE_STATUS.NOT_BROUGHT_PENDING) {
    return {
      allowed: false,
      code: 'NOT_BROUGHT_PENDING',
      message: 'You currently have a pending "Mobile Not Brought" request awaiting Admin approval. Cancel that request first if you have your phone and want to scan the QR.'
    };
  }

  // Allow scanning when returning from lunch/break or if a Not Brought request was rejected
  if (
    existingRecord.status === MOBILE_STATUS.RELEASED_FOR_BREAK ||
    existingRecord.status === MOBILE_STATUS.NOT_BROUGHT_REJECTED
  ) {
    return { allowed: true };
  }

  return { allowed: true };
};

/**
 * Validates backend check-in restrictions for On-Site attendance against Mobile Collection state.
 * QR scanning alone ("awaiting_deposit" on Cycle 1) NEVER unlocks initial check-in.
 * Once Cycle 1 clearance is granted in the morning, continuing workload during lunch release
 * and Cycle 2+ re-deposits does NOT require/trigger another check-in gate.
 * WFH mode never requires mobile collection.
 */
const evaluateMobileCheckInRestriction = ({
  batch = null,
  session = null,
  record = null,
  accessType = 'on-site',
  isTempAccessWithoutCheckIn = false,
  dateStr = null,
  isSunday = null
}) => {
  if (isTempAccessWithoutCheckIn) {
    return { allowed: true, bypassed: true, enforced: false, status: record?.status || 'none', message: '' };
  }

  const sundayBypass = isSunday !== null ? Boolean(isSunday) : Boolean(dateStr && isSundayIST(dateStr));
  // On Sundays there is only WFH (no On-Site session) — mobile submission is never required
  if (sundayBypass) {
    return { allowed: true, bypassed: true, enforced: false, sundayExempt: true, status: record?.status || 'none', message: '' };
  }

  // WFH mode does not require front-bench physical mobile handover
  if (accessType === 'wfh') {
    return { allowed: true, bypassed: true, enforced: false, status: record?.status || 'none', message: '' };
  }

  const enforced = Boolean(
    batch?.requireMobileCollection ||
    (session && session.isEnforced !== false) ||
    Boolean(record)
  );

  const status = record?.status || 'not_submitted';
  if (record?.checkInOnHold) {
    return {
      allowed: false,
      enforced: true,
      onHold: true,
      initialCleared: hasCompletedInitialMobileClearance(record),
      code: 'MOBILE_CHECKIN_ON_HOLD',
      status,
      message: 'On-Site check-in & timer are on HOLD because your mobile was released. Submit & confirm your mobile again to resume your timer.'
    };
  }

  if (!enforced) {
    return { allowed: true, enforced: false, status: 'not_required', message: '' };
  }

  if (hasCompletedInitialMobileClearance(record)) {
    let msg = 'Physical mobile submission confirmed.';
    if (status === MOBILE_STATUS.NOT_BROUGHT_APPROVED) {
      msg = 'Mobile Not Brought approved by Admin.';
    } else if (status === MOBILE_STATUS.RELEASED_FOR_BREAK) {
      msg = 'Mobile released for lunch/break. Scan & re-deposit at the front bench when returning (your On-Site workload continues).';
    } else if (status === MOBILE_STATUS.AWAITING_DEPOSIT) {
      msg = 'Re-deposit QR scanned. Hand over your mobile at the front bench (your morning On-Site workload continues).';
    }
    return {
      allowed: true,
      enforced: true,
      initialCleared: true,
      status,
      message: msg
    };
  }

  if (status === MOBILE_STATUS.AWAITING_DEPOSIT) {
    return {
      allowed: false,
      enforced: true,
      code: 'MOBILE_AWAITING_DEPOSIT',
      status,
      message: 'QR scanned (Status: Awaiting Deposit). Hand over your mobile physically at the front bench and wait for Mentor/Admin confirmation before checking in.'
    };
  }

  if (status === MOBILE_STATUS.NOT_BROUGHT_PENDING) {
    return {
      allowed: false,
      enforced: true,
      code: 'MOBILE_NOT_BROUGHT_PENDING',
      status,
      message: 'Check-in blocked: Your "Mobile Not Brought" request is awaiting Admin approval.'
    };
  }

  if (status === MOBILE_STATUS.NOT_BROUGHT_REJECTED) {
    return {
      allowed: false,
      enforced: true,
      code: 'MOBILE_NOT_BROUGHT_REJECTED',
      status,
      message: 'Check-in blocked: Your "Mobile Not Brought" request was rejected by Admin. Please scan today\'s QR and submit your mobile at the front bench.'
    };
  }

  return {
    allowed: false,
    enforced: true,
    code: 'MOBILE_DEPOSIT_REQUIRED',
    status: 'not_submitted',
    message: 'Check-in blocked: Daily Mobile Collection is required today. Scan today\'s dynamic QR code and deposit your mobile at the front bench (or submit a "Mobile Not Brought" request for Admin approval).'
  };
};

/**
 * Aggregates live counts for the Daily Mobile Collection dashboard.
 */
const computeMobileCollectionCounts = ({ totalStudents = 0, records = [] }) => {
  let deposited = 0;
  let awaitingDeposit = 0;
  let releasedForBreak = 0;
  let notBroughtPending = 0;
  let notBroughtApproved = 0;
  let notBroughtRejected = 0;
  let returned = 0;
  let onHold = 0;

  for (const rec of records) {
    if (!rec) continue;
    if (rec.checkInOnHold) onHold += 1;
    switch (rec.status) {
      case MOBILE_STATUS.DEPOSITED: {
        deposited += 1;
        const retMs = rec.returnedAt ? new Date(rec.returnedAt).getTime() : NaN;
        const confMs = rec.confirmedAt ? new Date(rec.confirmedAt).getTime() : NaN;
        if (Number.isFinite(retMs) && (!Number.isFinite(confMs) || retMs > confMs)) {
          returned += 1;
        }
        break;
      }
      case MOBILE_STATUS.RELEASED_FOR_BREAK:
        releasedForBreak += 1;
        returned += 1;
        break;
      case MOBILE_STATUS.AWAITING_DEPOSIT:
        awaitingDeposit += 1;
        break;
      case MOBILE_STATUS.NOT_BROUGHT_PENDING:
        notBroughtPending += 1;
        break;
      case MOBILE_STATUS.NOT_BROUGHT_APPROVED:
        notBroughtApproved += 1;
        break;
      case MOBILE_STATUS.NOT_BROUGHT_REJECTED:
        notBroughtRejected += 1;
        break;
      default:
        break;
    }
  }

  const notBrought = notBroughtPending + notBroughtApproved + notBroughtRejected;
  const accountCovered = deposited + releasedForBreak + awaitingDeposit + notBrought;
  const total = Math.max(Number(totalStudents || 0), accountCovered);
  const notScanned = Math.max(0, total - accountCovered);

  return {
    totalStudents: total,
    deposited,
    releasedForBreak,
    awaitingDeposit,
    notBrought,
    notBroughtPending,
    notBroughtApproved,
    notBroughtRejected,
    notScanned,
    returned,
    onHold
  };
};

/**
 * Pauses an actively running On-Site Attendance session cleanly when a student's mobile is released
 * with Hold enabled, saving accumulated elapsed seconds without losing progress or marking Absent.
 */
const applyCheckInHoldToAttendance = (attendanceDoc, { reason = 'Mobile released — Check-In on Hold', now = new Date() } = {}) => {
  if (!attendanceDoc || attendanceDoc.accessType === 'wfh') {
    return { pausedActiveTimer: false, elapsedSec: 0, onsiteDurationSeconds: Number(attendanceDoc?.onsiteDurationSeconds || 0) };
  }
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  let pausedActiveTimer = false;
  let elapsedSec = 0;

  if (attendanceDoc.isActive && attendanceDoc.lastCheckInTime) {
    const startMs = new Date(attendanceDoc.lastCheckInTime).getTime();
    elapsedSec = Number.isFinite(startMs) ? Math.max(0, Math.floor((nowMs - startMs) / 1000)) : 0;
    const prevOnsite = Math.max(0, Number(attendanceDoc.onsiteDurationSeconds || 0));
    attendanceDoc.onsiteDurationSeconds = prevOnsite + elapsedSec;
    attendanceDoc.sessionDurationSeconds =
      Math.max(Number(attendanceDoc.sessionDurationSeconds || 0), attendanceDoc.onsiteDurationSeconds + Math.max(0, Number(attendanceDoc.wfhDurationSeconds || 0)));
    attendanceDoc.onsiteAllocated = true;
    attendanceDoc.isActive = false;
    attendanceDoc.lastCheckInTime = new Date(nowMs);
    pausedActiveTimer = true;
  }

  attendanceDoc.isOnHold = true;
  attendanceDoc.holdReason = String(reason || 'Mobile released — Check-In on Hold').trim();
  attendanceDoc.holdStartedAt = new Date(nowMs);
  attendanceDoc.status = 'In Progress';

  return {
    pausedActiveTimer,
    elapsedSec,
    onsiteDurationSeconds: Number(attendanceDoc.onsiteDurationSeconds || 0)
  };
};

/**
 * Resumes a previously paused/held On-Site Attendance timer cleanly from its exact saved duration
 * once the student submits and re-confirms their mobile.
 * IMPORTANT: Never resets lastCheckInTime if the timer is ALREADY actively running!
 */
const resumeHeldAttendanceTimer = (attendanceDoc, { now = new Date() } = {}) => {
  if (!attendanceDoc || attendanceDoc.accessType === 'wfh') {
    return { resumed: false };
  }
  const nowDate = now instanceof Date ? now : new Date(now);
  const wasAlreadyActive = Boolean(attendanceDoc.isActive);
  attendanceDoc.isOnHold = false;
  attendanceDoc.holdReason = '';
  attendanceDoc.holdStartedAt = null;
  attendanceDoc.onsiteDurationSeconds = Math.max(0, Number(attendanceDoc.onsiteDurationSeconds || 0));
  if (!wasAlreadyActive || !attendanceDoc.lastCheckInTime) {
    attendanceDoc.lastCheckInTime = nowDate;
  }
  attendanceDoc.isActive = true;
  attendanceDoc.status = 'In Progress';
  return {
    resumed: !wasAlreadyActive,
    onsiteDurationSeconds: Number(attendanceDoc.onsiteDurationSeconds || 0),
    resumedAt: nowDate
  };
};

module.exports = {
  MOBILE_STATUS,
  CLEARED_STATUSES,
  DUPLICATE_SCAN_BLOCKED_STATUSES,
  hasCompletedInitialMobileClearance,
  normalizeRollNumber,
  generateNonce,
  generateSessionCode,
  extractTokenFromQrInput,
  signDynamicQrToken,
  verifyDynamicQrToken,
  rotateSessionNonceIfDue,
  canStudentScanQr,
  evaluateMobileCheckInRestriction,
  computeMobileCollectionCounts,
  applyCheckInHoldToAttendance,
  resumeHeldAttendanceTimer
};
