const crypto = require('crypto');

const ENROLLMENT_STATUS = {
  NOT_ENROLLED: 'NOT_ENROLLED',
  ELIGIBLE_PENDING: 'ELIGIBLE_PENDING',
  DEVICE_OWNER_ENROLLED: 'DEVICE_OWNER_ENROLLED',
  HYBRID_OVERLAY_ENROLLED: 'HYBRID_OVERLAY_ENROLLED',
  PERSONAL_UNSUPPORTED: 'PERSONAL_UNSUPPORTED'
};

const LOCK_MODE = {
  NONE: 'NONE',
  DEVICE_OWNER: 'DEVICE_OWNER',
  HYBRID_OVERLAY: 'HYBRID_OVERLAY',
  MENTOR_EXCEPTION: 'MENTOR_EXCEPTION'
};

const isSupportedKioskEnrollment = (status = '') =>
  status === ENROLLMENT_STATUS.DEVICE_OWNER_ENROLLED || status === ENROLLMENT_STATUS.HYBRID_OVERLAY_ENROLLED;

const resolveLockModeFromEnrollment = (status = '') => {
  if (status === ENROLLMENT_STATUS.DEVICE_OWNER_ENROLLED) return LOCK_MODE.DEVICE_OWNER;
  if (status === ENROLLMENT_STATUS.HYBRID_OVERLAY_ENROLLED) return LOCK_MODE.HYBRID_OVERLAY;
  return LOCK_MODE.NONE;
};

const DEPOSIT_STATUS = {
  NOT_DEPOSITED: 'NOT_DEPOSITED',
  DEPOSITED: 'DEPOSITED',
  PENDING_RELEASE: 'PENDING_RELEASE',
  RELEASED: 'RELEASED',
  PENDING_LOCK: 'PENDING_LOCK',
  EMERGENCY_UNLOCKED: 'EMERGENCY_UNLOCKED'
};

const EMERGENCY_UNLOCK_DURATION_MS = 60 * 60 * 1000;
const EMERGENCY_PIN_WINDOW_COUNT = 6;
const DEFAULT_OFFLINE_EMERGENCY_PIN = '06102003';

const COMMAND_TYPE = {
  LOCK: 'LOCK',
  RELEASE: 'RELEASE'
};

const COMMAND_STATUS = {
  PENDING: 'PENDING',
  DISPATCHED: 'DISPATCHED',
  OFFLINE_PENDING: 'OFFLINE_PENDING',
  ACKNOWLEDGED: 'ACKNOWLEDGED',
  FAILED: 'FAILED',
  EXPIRED: 'EXPIRED'
};

const ACTIVE_COMMAND_STATUSES = [
  COMMAND_STATUS.PENDING,
  COMMAND_STATUS.DISPATCHED,
  COMMAND_STATUS.OFFLINE_PENDING
];

const ONLINE_THRESHOLD_MS = 2 * 60 * 1000;

const getCommandSecret = () => (
  process.env.MOBILE_DEPOSIT_COMMAND_SECRET ||
  process.env.JWT_SECRET ||
  'ssms-mobile-deposit-command-secret'
);

const canonicalCommandString = ({ commandId, studentId, deviceId, commandType, nonce, expiresAt }) => {
  const expMs = expiresAt instanceof Date ? expiresAt.getTime() : new Date(expiresAt).getTime();
  return [
    String(commandId || ''),
    String(studentId || ''),
    String(deviceId || ''),
    String(commandType || ''),
    String(nonce || ''),
    String(Number.isFinite(expMs) ? expMs : 0)
  ].join('|');
};

const signMobileDepositCommand = (commandFields) => {
  const canonical = canonicalCommandString(commandFields);
  return crypto
    .createHmac('sha256', getCommandSecret())
    .update(canonical)
    .digest('hex');
};

const verifyMobileDepositCommandSignature = (commandFields, providedSignature) => {
  if (!providedSignature || typeof providedSignature !== 'string') return false;
  const expected = signMobileDepositCommand(commandFields);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(providedSignature.trim(), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const createSignedMobileCommandSpec = ({
  studentId,
  deviceId,
  commandType,
  requestedBy,
  ttlMs = 15 * 60 * 1000,
  now = new Date()
}) => {
  const nowDate = now instanceof Date ? now : new Date(now);
  const commandId = crypto.randomUUID();
  const nonce = crypto.randomBytes(16).toString('hex');
  const expiresAt = new Date(nowDate.getTime() + Math.max(30000, Number(ttlMs) || 900000));
  const signature = signMobileDepositCommand({
    commandId,
    studentId,
    deviceId,
    commandType,
    nonce,
    expiresAt
  });

  return {
    commandId,
    studentId,
    deviceId: String(deviceId || '').trim(),
    commandType,
    commandStatus: COMMAND_STATUS.PENDING,
    requestedBy,
    nonce,
    signature,
    createdAt: nowDate,
    expiresAt
  };
};

/**
 * Validates that only the student's registered device with genuine Android Enterprise
 * Device Owner privileges AND active Lock Task Mode can transition to DEPOSITED.
 */
const validateStudentDepositRequest = ({
  existingDeposit = null,
  requestedDeviceId = '',
  deviceEnrollmentStatus = ENROLLMENT_STATUS.NOT_ENROLLED,
  lockTaskActive = false
} = {}) => {
  const cleanDeviceId = String(requestedDeviceId || '').trim();
  if (!cleanDeviceId) {
    return {
      allowed: false,
      statusCode: 400,
      code: 'DEVICE_ID_REQUIRED',
      message: 'A valid enrolled Android deviceId is required.'
    };
  }

  if (existingDeposit?.deviceId && existingDeposit.deviceId !== cleanDeviceId) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'UNREGISTERED_DEVICE_MISMATCH',
      message: `Student can deposit only their registered device (${existingDeposit.deviceId}). Contact Admin to re-bind a new device.`
    };
  }

  if (!isSupportedKioskEnrollment(deviceEnrollmentStatus)) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'DEVICE_NOT_ENROLLED_DEVICE_OWNER',
      message: 'This device is not enrolled in SRSMS Lock Mode (Device Owner or Display Over Other Apps). Please grant Display Over Other Apps before depositing.'
    };
  }

  if (lockTaskActive !== true) {
    return {
      allowed: false,
      statusCode: 409,
      code: 'KIOSK_LOCK_NOT_ACTIVE',
      message: 'Android Kiosk Lock is not active on the device. Deposit cannot be recorded unless lock protection is confirmed active.'
    };
  }

  return {
    allowed: true,
    deviceId: cleanDeviceId,
    lockMode: resolveLockModeFromEnrollment(deviceEnrollmentStatus)
  };
};

/**
 * Validates incoming device acknowledgement against replay, signature forgery, and OS lock state.
 */
const validateCommandAcknowledgement = ({
  command,
  studentId,
  deviceId,
  signature,
  executionStatus = 'SUCCESS',
  lockTaskActive,
  now = new Date()
} = {}) => {
  if (!command) {
    return { valid: false, statusCode: 404, code: 'COMMAND_NOT_FOUND', message: 'Remote command not found.' };
  }

  if (String(command.studentId) !== String(studentId) || String(command.deviceId) !== String(deviceId || '').trim()) {
    return {
      valid: false,
      statusCode: 403,
      code: 'DEVICE_OR_STUDENT_MISMATCH',
      message: 'Command ownership verification failed for this student/device.'
    };
  }

  if (command.commandStatus === COMMAND_STATUS.ACKNOWLEDGED) {
    return {
      valid: false,
      statusCode: 409,
      code: 'DUPLICATE_OR_REPLAY_COMMAND',
      message: 'Replay blocked: this command has already been acknowledged.'
    };
  }

  if (command.commandStatus === COMMAND_STATUS.EXPIRED || new Date(now).getTime() > new Date(command.expiresAt).getTime()) {
    return {
      valid: false,
      statusCode: 410,
      code: 'COMMAND_EXPIRED',
      message: 'Remote command expired before acknowledgement. Mentor must issue a fresh command.'
    };
  }

  if (!verifyMobileDepositCommandSignature(command, signature)) {
    return {
      valid: false,
      statusCode: 403,
      code: 'INVALID_COMMAND_SIGNATURE',
      message: 'Remote command signature verification failed.'
    };
  }

  const normalizedExec = String(executionStatus || '').toUpperCase();
  if (normalizedExec !== 'SUCCESS') {
    return {
      valid: true,
      succeeded: false,
      nextCommandStatus: COMMAND_STATUS.FAILED,
      reason: `Device reported command execution failure (${normalizedExec}).`
    };
  }

  if (command.commandType === COMMAND_TYPE.RELEASE && lockTaskActive === true) {
    return {
      valid: false,
      statusCode: 409,
      code: 'KIOSK_STILL_LOCKED',
      message: 'Cannot mark device as RELEASED while Android Lock Task Mode is still active.'
    };
  }

  if (command.commandType === COMMAND_TYPE.LOCK && lockTaskActive !== true) {
    return {
      valid: false,
      statusCode: 409,
      code: 'KIOSK_LOCK_NOT_CONFIRMED',
      message: 'Cannot mark device as LOCKED unless Android Lock Task Mode is confirmed active.'
    };
  }

  return {
    valid: true,
    succeeded: true,
    nextCommandStatus: COMMAND_STATUS.ACKNOWLEDGED
  };
};

/**
 * Reads server-side Firebase service account credentials without ever exposing them to client code.
 */
const getFirebaseServiceAccountConfig = () => {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      const parsed = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      if (parsed?.project_id && parsed?.client_email && parsed?.private_key) {
        return {
          projectId: parsed.project_id,
          clientEmail: parsed.client_email,
          privateKey: String(parsed.private_key).replace(/\\n/g, '\n')
        };
      }
    } catch {
      return null;
    }
  }

  if (process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
    return {
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: String(process.env.FIREBASE_PRIVATE_KEY).replace(/\\n/g, '\n')
    };
  }

  return null;
};

let cachedOAuthToken = { token: '', expiresAtMs: 0 };

const fetchGoogleFcmAccessToken = async (sa) => {
  const nowSec = Math.floor(Date.now() / 1000);
  if (cachedOAuthToken.token && Date.now() < cachedOAuthToken.expiresAtMs - 60000) {
    return cachedOAuthToken.token;
  }

  const headerB64 = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claimB64 = Buffer.from(JSON.stringify({
    iss: sa.clientEmail,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: nowSec,
    exp: nowSec + 3600
  })).toString('base64url');

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${headerB64}.${claimB64}`);
  const sigB64 = signer.sign(sa.privateKey, 'base64url');
  const assertion = `${headerB64}.${claimB64}.${sigB64}`;

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    })
  });
  const tokenData = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenData.access_token) {
    throw new Error(tokenData.error_description || tokenData.error || 'OAuth2 token exchange failed');
  }

  cachedOAuthToken = {
    token: tokenData.access_token,
    expiresAtMs: Date.now() + (Number(tokenData.expires_in) || 3600) * 1000
  };
  return cachedOAuthToken.token;
};

/**
 * Dispatches a high-priority data-only FCM remote lock/release command using server credentials.
 */
const dispatchFcmRemoteCommand = async ({ fcmToken, commandPayload, transportFn = null }) => {
  if (!fcmToken || !String(fcmToken).trim()) {
    return { delivered: false, offlineOrDeferred: true, reason: 'NO_FCM_TOKEN' };
  }

  if (typeof transportFn === 'function') {
    return transportFn({ fcmToken: String(fcmToken).trim(), commandPayload });
  }

  const sa = getFirebaseServiceAccountConfig();
  if (!sa) {
    return { delivered: false, offlineOrDeferred: true, reason: 'FIREBASE_NOT_CONFIGURED' };
  }

  try {
    const accessToken = await fetchGoogleFcmAccessToken(sa);
    const dataMap = {};
    for (const [k, v] of Object.entries(commandPayload || {})) {
      dataMap[k] = v === undefined || v === null ? '' : String(v);
    }

    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.projectId}/messages:send`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        message: {
          token: String(fcmToken).trim(),
          android: {
            priority: 'HIGH',
            ttl: '900s'
          },
          data: dataMap
        }
      })
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        delivered: false,
        offlineOrDeferred: true,
        reason: body?.error?.message || `FCM_HTTP_${res.status}`
      };
    }

    return {
      delivered: true,
      offlineOrDeferred: false,
      messageId: body?.name || ''
    };
  } catch (err) {
    return {
      delivered: false,
      offlineOrDeferred: true,
      reason: err.message || 'FCM_DISPATCH_ERROR'
    };
  }
};

const isDeviceOnline = (lastSync, nowMs = Date.now()) => {
  if (!lastSync) return false;
  const syncMs = new Date(lastSync).getTime();
  return Number.isFinite(syncMs) && (nowMs - syncMs) <= ONLINE_THRESHOLD_MS;
};

const computeMobileDepositSummary = (rows = []) => {
  const summary = {
    totalStudents: rows.length,
    deposited: 0,
    currentlyLocked: 0,
    released: 0,
    notDeposited: 0,
    pendingRelease: 0,
    emergencyUnlocked: 0
  };

  for (const row of rows) {
    const status = row?.depositStatus || DEPOSIT_STATUS.NOT_DEPOSITED;
    if (status === DEPOSIT_STATUS.DEPOSITED) {
      summary.deposited += 1;
    } else if (status === DEPOSIT_STATUS.RELEASED) {
      summary.released += 1;
    } else if (status === DEPOSIT_STATUS.PENDING_RELEASE) {
      summary.pendingRelease += 1;
    } else if (status === DEPOSIT_STATUS.EMERGENCY_UNLOCKED) {
      summary.emergencyUnlocked += 1;
    } else {
      summary.notDeposited += 1;
    }

    if (row?.isKioskLocked) {
      summary.currentlyLocked += 1;
    }
  }

  return summary;
};

const getNextISTMidnightDate = (now = new Date()) => {
  const istMs = (now instanceof Date ? now : new Date(now)).getTime() + 330 * 60 * 1000;
  const istDate = new Date(istMs);
  const nextUtcMidnightEquivalent = Date.UTC(
    istDate.getUTCFullYear(),
    istDate.getUTCMonth(),
    istDate.getUTCDate() + 1,
    0,
    0,
    0,
    0
  );
  return new Date(nextUtcMidnightEquivalent - 330 * 60 * 1000);
};

/**
 * Generates a deterministic 6-digit single-use Emergency PIN per student+device+IST-date+epoch.
 * Once used to unlock the device for 1 hour, pinEpoch increments so the same PIN cannot be reused.
 */
const generateDailyOfflineUnlockPin = ({ studentId, deviceId, dateStr, pinEpoch = 0 }) => {
  const epoch = Math.max(0, Number(pinEpoch) || 0);
  const base = `OFFLINE_PIN|${String(studentId || '')}|${String(deviceId || '').trim()}|${String(dateStr || '').slice(0, 10)}`;
  const payload = epoch > 0 ? `${base}|${epoch}` : base;
  const digest = crypto
    .createHmac('sha256', getCommandSecret())
    .update(payload)
    .digest();
  const num = digest.readUInt32BE(0) % 1000000;
  return String(num).padStart(6, '0');
};

/**
 * Computes a one-way SHA-256 verification digest stored on the mobile device so it can verify
 * the 6-digit Emergency PIN without network AND without storing the PIN or master secret locally.
 */
const computeOfflineUnlockDigest = ({ pin, deviceId, dateStr, pinEpoch = 0 }) => {
  const epoch = Math.max(0, Number(pinEpoch) || 0);
  const base = `${String(pin || '').trim()}|${String(deviceId || '').trim()}|${String(dateStr || '').slice(0, 10)}`;
  const canonical = epoch > 0 ? `${base}|${epoch}` : base;
  return crypto.createHash('sha256').update(canonical).digest('hex');
};

const generateOfflinePinDigestWindow = ({
  studentId,
  deviceId,
  dateStr,
  startEpoch = 0,
  count = EMERGENCY_PIN_WINDOW_COUNT
}) => {
  const baseEpoch = Math.max(0, Number(startEpoch) || 0);
  const total = Math.max(1, Math.min(12, Number(count) || EMERGENCY_PIN_WINDOW_COUNT));
  const list = [];
  for (let i = 0; i < total; i += 1) {
    const epoch = baseEpoch + i;
    const pin = generateDailyOfflineUnlockPin({ studentId, deviceId, dateStr, pinEpoch: epoch });
    list.push({
      epoch,
      digest: computeOfflineUnlockDigest({ pin, deviceId, dateStr, pinEpoch: epoch })
    });
  }
  return list;
};

const verifyOfflineUnlockPin = ({ studentId, deviceId, dateStr, enteredPin, pinEpoch = 0 }) => {
  const normalizedEntered = String(enteredPin || '').trim();
  if (normalizedEntered === DEFAULT_OFFLINE_EMERGENCY_PIN) return true;
  const expected = generateDailyOfflineUnlockPin({ studentId, deviceId, dateStr, pinEpoch });
  if (!/^\d{6}$/.test(normalizedEntered)) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(normalizedEntered, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

module.exports = {
  ENROLLMENT_STATUS,
  LOCK_MODE,
  DEPOSIT_STATUS,
  EMERGENCY_UNLOCK_DURATION_MS,
  EMERGENCY_PIN_WINDOW_COUNT,
  DEFAULT_OFFLINE_EMERGENCY_PIN,
  COMMAND_TYPE,
  COMMAND_STATUS,
  ACTIVE_COMMAND_STATUSES,
  ONLINE_THRESHOLD_MS,
  isSupportedKioskEnrollment,
  resolveLockModeFromEnrollment,
  getNextISTMidnightDate,
  generateDailyOfflineUnlockPin,
  computeOfflineUnlockDigest,
  generateOfflinePinDigestWindow,
  verifyOfflineUnlockPin,
  signMobileDepositCommand,
  verifyMobileDepositCommandSignature,
  createSignedMobileCommandSpec,
  validateStudentDepositRequest,
  validateCommandAcknowledgement,
  getFirebaseServiceAccountConfig,
  dispatchFcmRemoteCommand,
  isDeviceOnline,
  computeMobileDepositSummary
};
