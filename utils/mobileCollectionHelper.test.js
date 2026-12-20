const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  MOBILE_STATUS,
  normalizeRollNumber,
  generateNonce,
  extractTokenFromQrInput,
  signDynamicQrToken,
  verifyDynamicQrToken,
  rotateSessionNonceIfDue,
  canStudentScanQr,
  evaluateMobileCheckInRestriction,
  computeMobileCollectionCounts,
  applyCheckInHoldToAttendance,
  resumeHeldAttendanceTimer
} = require('./mobileCollectionHelper');
const {
  confirmPhysicalDeposit,
  reviewNotBroughtRequest,
  scanQrByRollNumber,
  appSubmitMobile
} = require('../controllers/mobileCollectionController');

describe('Daily Mobile Collection Helper & Security Suite', () => {
  it('extracts tokens cleanly from full URLs, JSON strings, and raw token payloads', () => {
    const raw = 'eyJ2IjoxfQ.abcdef123456';
    assert.equal(extractTokenFromQrInput(raw), raw);
    assert.equal(extractTokenFromQrInput(`https://ssms.saranv.in/student/mobile-scan?t=${encodeURIComponent(raw)}`), raw);
    assert.equal(extractTokenFromQrInput(`/student/mobile-scan?token=${encodeURIComponent(raw)}`), raw);
    assert.equal(extractTokenFromQrInput(JSON.stringify({ t: raw })), raw);
  });

  it('signs and verifies dynamic QR tokens while rejecting tampered, expired, wrong-date, and wrong-batch tokens', () => {
    const batchId = '650000000000000000000001';
    const otherBatchId = '650000000000000000000002';
    const dateStr = '2026-12-15';
    const nonce = generateNonce(16);
    const nowMs = Date.now();

    const { token } = signDynamicQrToken({
      batchId,
      dateStr,
      nonce,
      issuedAtMs: nowMs,
      ttlMs: 60000
    });

    const session = {
      batchId,
      dateStr,
      currentTokenNonce: nonce,
      previousTokenNonce: '',
      isActive: true
    };

    const valid = verifyDynamicQrToken({ rawInput: token, session, todayDateStr: dateStr, nowMs: nowMs + 1000 });
    assert.equal(valid.valid, true);
    assert.equal(valid.payload.n, nonce);

    // Tampered signature
    const tampered = `${token.slice(0, -4)}XXXX`;
    assert.equal(verifyDynamicQrToken({ rawInput: tampered, session, todayDateStr: dateStr, nowMs }).valid, false);

    // Expired token
    assert.equal(verifyDynamicQrToken({ rawInput: token, session, todayDateStr: dateStr, nowMs: nowMs + 70000 }).valid, false);

    // Wrong day (e.g. yesterday's screenshot)
    assert.equal(verifyDynamicQrToken({ rawInput: token, session, todayDateStr: '2026-12-16', nowMs }).valid, false);

    // Wrong batch session
    assert.equal(
      verifyDynamicQrToken({
        rawInput: token,
        session: { ...session, batchId: otherBatchId },
        todayDateStr: dateStr,
        nowMs
      }).valid,
      false
    );

    // Paused/inactive session
    assert.equal(
      verifyDynamicQrToken({
        rawInput: token,
        session: { ...session, isActive: false },
        todayDateStr: dateStr,
        nowMs
      }).valid,
      false
    );
  });

  it('rotates nonces cleanly with single-step grace window and blocks older nonces', () => {
    const batchId = '650000000000000000000010';
    const dateStr = '2026-12-15';
    const t0 = 1_797_300_000_000;
    const n1 = generateNonce(8);

    const session = {
      batchId,
      dateStr,
      currentTokenNonce: n1,
      previousTokenNonce: '',
      qrRotatedAt: new Date(t0),
      rotationIntervalSeconds: 30,
      isActive: true
    };

    const tok1 = signDynamicQrToken({ batchId, dateStr, nonce: n1, issuedAtMs: t0, ttlMs: 90000 }).token;

    // Before 30s elapsed -> should not rotate unless forced
    assert.equal(rotateSessionNonceIfDue(session, t0 + 10000, false), false);

    // After 31s -> rotates to n2, keeping n1 in previousTokenNonce grace
    assert.equal(rotateSessionNonceIfDue(session, t0 + 31000, false), true);
    const n2 = session.currentTokenNonce;
    assert.equal(session.previousTokenNonce, n1);
    assert.notEqual(n2, n1);
    assert.equal(verifyDynamicQrToken({ rawInput: tok1, session, todayDateStr: dateStr, nowMs: t0 + 35000 }).valid, true);

    // After another 31s -> rotates to n3, so n1 is evicted and rejected
    assert.equal(rotateSessionNonceIfDue(session, t0 + 62000, false), true);
    assert.equal(verifyDynamicQrToken({ rawInput: tok1, session, todayDateStr: dateStr, nowMs: t0 + 63000 }).valid, false);
  });

  it('prevents duplicate scans and conflicting state transitions', () => {
    assert.equal(canStudentScanQr(null).allowed, true);
    assert.equal(canStudentScanQr({ status: MOBILE_STATUS.NOT_BROUGHT_REJECTED }).allowed, true);

    for (const st of [
      MOBILE_STATUS.AWAITING_DEPOSIT,
      MOBILE_STATUS.DEPOSITED,
      MOBILE_STATUS.NOT_BROUGHT_APPROVED,
      MOBILE_STATUS.NOT_BROUGHT_PENDING
    ]) {
      const check = canStudentScanQr({ status: st });
      assert.equal(check.allowed, false, `Expected scan to be blocked for status=${st}`);
    }
  });

  it('enforces backend check-in restrictions so QR scan alone NEVER unlocks check-in', () => {
    const activeSession = { isActive: true, isEnforced: true };

    // 1. Not scanned -> blocked
    const noScan = evaluateMobileCheckInRestriction({
      session: activeSession,
      record: null,
      accessType: 'on-site'
    });
    assert.equal(noScan.allowed, false);
    assert.equal(noScan.code, 'MOBILE_DEPOSIT_REQUIRED');

    // 2. QR scanned (Awaiting Deposit) -> STILL BLOCKED
    const awaiting = evaluateMobileCheckInRestriction({
      session: activeSession,
      record: { status: MOBILE_STATUS.AWAITING_DEPOSIT },
      accessType: 'on-site'
    });
    assert.equal(awaiting.allowed, false);
    assert.equal(awaiting.code, 'MOBILE_AWAITING_DEPOSIT');

    // 3. Mobile Not Brought pending -> BLOCKED until Admin approves
    const nbPending = evaluateMobileCheckInRestriction({
      session: activeSession,
      record: { status: MOBILE_STATUS.NOT_BROUGHT_PENDING },
      accessType: 'on-site'
    });
    assert.equal(nbPending.allowed, false);
    assert.equal(nbPending.code, 'MOBILE_NOT_BROUGHT_PENDING');

    // 4. Mobile Not Brought rejected -> BLOCKED
    const nbRejected = evaluateMobileCheckInRestriction({
      session: activeSession,
      record: { status: MOBILE_STATUS.NOT_BROUGHT_REJECTED },
      accessType: 'on-site'
    });
    assert.equal(nbRejected.allowed, false);
    assert.equal(nbRejected.code, 'MOBILE_NOT_BROUGHT_REJECTED');

    // 5. Confirmed physical deposit -> ALLOWED
    const deposited = evaluateMobileCheckInRestriction({
      session: activeSession,
      record: { status: MOBILE_STATUS.DEPOSITED },
      accessType: 'on-site'
    });
    assert.equal(deposited.allowed, true);

    // 6. Admin approved Mobile Not Brought -> ALLOWED
    const nbApproved = evaluateMobileCheckInRestriction({
      session: activeSession,
      record: { status: MOBILE_STATUS.NOT_BROUGHT_APPROVED },
      accessType: 'on-site'
    });
    assert.equal(nbApproved.allowed, true);

    // 7. WFH check-in does NOT require physical front-bench deposit
    const wfhCheck = evaluateMobileCheckInRestriction({
      session: activeSession,
      record: { status: MOBILE_STATUS.AWAITING_DEPOSIT },
      accessType: 'wfh'
    });
    assert.equal(wfhCheck.allowed, true);

    // 8. Legacy batch without MobileCollectionSession stays backward-compatible
    const legacyCheck = evaluateMobileCheckInRestriction({
      batch: { requireMobileCollection: false },
      session: null,
      record: null,
      accessType: 'on-site'
    });
    assert.equal(legacyCheck.allowed, true);
  });

  it('computes accurate live dashboard counts without double-counting', () => {
    const counts = computeMobileCollectionCounts({
      totalStudents: 10,
      records: [
        { status: MOBILE_STATUS.DEPOSITED, returnedAt: null },
        { status: MOBILE_STATUS.DEPOSITED, confirmedAt: new Date(1000), returnedAt: new Date(2000) },
        { status: MOBILE_STATUS.DEPOSITED, confirmedAt: new Date(3000), returnedAt: new Date(2000) },
        { status: MOBILE_STATUS.AWAITING_DEPOSIT },
        { status: MOBILE_STATUS.AWAITING_DEPOSIT },
        { status: MOBILE_STATUS.AWAITING_DEPOSIT },
        { status: MOBILE_STATUS.NOT_BROUGHT_PENDING },
        { status: MOBILE_STATUS.NOT_BROUGHT_APPROVED },
        { status: MOBILE_STATUS.NOT_BROUGHT_REJECTED }
      ]
    });

    assert.equal(counts.totalStudents, 10);
    assert.equal(counts.deposited, 3);
    assert.equal(counts.returned, 1);
    assert.equal(counts.awaitingDeposit, 3);
    assert.equal(counts.notBrought, 3);
    assert.equal(counts.notBroughtPending, 1);
    assert.equal(counts.notBroughtApproved, 1);
    assert.equal(counts.notBroughtRejected, 1);
    assert.equal(counts.notScanned, 1);
  });

  it('rejects unauthorized student-side deposit confirmation and non-admin Not Brought approvals', async () => {
    const makeRes = () => {
      const state = { statusCode: 200, body: null };
      return {
        status(code) {
          state.statusCode = code;
          return this;
        },
        json(payload) {
          state.body = payload;
          return this;
        },
        state
      };
    };

    // Student attempting confirmPhysicalDeposit -> 403
    const resStudentConfirm = makeRes();
    await confirmPhysicalDeposit({ user: { role: 'student' }, body: {} }, resStudentConfirm);
    assert.equal(resStudentConfirm.state.statusCode, 403);

    // Mentor attempting Admin-only reviewNotBroughtRequest -> 403
    const resMentorReview = makeRes();
    await reviewNotBroughtRequest({ user: { role: 'mentor' }, params: { id: 'x' }, body: { decision: 'approve' } }, resMentorReview);
    assert.equal(resMentorReview.state.statusCode, 403);

    // Student attempting reviewNotBroughtRequest -> 403
    const resStudentReview = makeRes();
    await reviewNotBroughtRequest({ user: { role: 'student' }, params: { id: 'x' }, body: { decision: 'approve' } }, resStudentReview);
    assert.equal(resStudentReview.state.statusCode, 403);
  });

  it('normalizes roll numbers and validates Google Lens roll-number scan inputs', async () => {
    assert.equal(normalizeRollNumber('  24hr1a0528 '), '24HR1A0528');
    assert.equal(normalizeRollNumber(''), '');

    const makeRes = () => {
      const state = { statusCode: 200, body: null };
      return {
        status(code) {
          state.statusCode = code;
          return this;
        },
        json(payload) {
          state.body = payload;
          return this;
        },
        state
      };
    };

    const resMissingToken = makeRes();
    await scanQrByRollNumber({ body: { rollNumber: '24HR1A0528' } }, resMissingToken);
    assert.equal(resMissingToken.state.statusCode, 400);

    const resMissingRoll = makeRes();
    await scanQrByRollNumber({ body: { token: 'abc.def', rollNumber: ' ' } }, resMissingRoll);
    assert.equal(resMissingRoll.state.statusCode, 400);
  });

  it('supports lunch release, Cycle 2+ re-scan/re-deposit continuation, and WFH bypass cleanly', () => {
    const activeSession = { isActive: true, isEnforced: true };

    // Released for lunch allows re-scanning QR while continuing morning On-Site workload
    const releasedRec = {
      status: MOBILE_STATUS.RELEASED_FOR_BREAK,
      depositCount: 1,
      initialCheckInGranted: true
    };
    assert.equal(canStudentScanQr(releasedRec).allowed, true);
    const gateDuringLunch = evaluateMobileCheckInRestriction({
      session: activeSession,
      record: releasedRec,
      accessType: 'on-site'
    });
    assert.equal(gateDuringLunch.allowed, true);
    assert.equal(gateDuringLunch.initialCleared, true);

    // Cycle 2 awaiting deposit continues existing morning On-Site workload, but blocks duplicate QR scan
    const cycle2Awaiting = {
      status: MOBILE_STATUS.AWAITING_DEPOSIT,
      depositCount: 1,
      initialCheckInGranted: true
    };
    assert.equal(canStudentScanQr(cycle2Awaiting).allowed, false);
    const gateCycle2Awaiting = evaluateMobileCheckInRestriction({
      session: activeSession,
      record: cycle2Awaiting,
      accessType: 'on-site'
    });
    assert.equal(gateCycle2Awaiting.allowed, true);

    // Cycle 1 awaiting deposit STILL strictly blocks check-in
    const cycle1Awaiting = {
      status: MOBILE_STATUS.AWAITING_DEPOSIT,
      depositCount: 0,
      initialCheckInGranted: false
    };
    assert.equal(
      evaluateMobileCheckInRestriction({ session: activeSession, record: cycle1Awaiting, accessType: 'on-site' }).allowed,
      false
    );

    // WFH never requires mobile collection
    const wfhGate = evaluateMobileCheckInRestriction({
      session: activeSession,
      record: null,
      accessType: 'wfh'
    });
    assert.equal(wfhGate.allowed, true);
    assert.equal(wfhGate.enforced, false);

    // Dashboard counts track releasedForBreak cleanly without inflating notScanned
    const counts = computeMobileCollectionCounts({
      totalStudents: 5,
      records: [
        { status: MOBILE_STATUS.DEPOSITED },
        { status: MOBILE_STATUS.RELEASED_FOR_BREAK, returnedAt: new Date() },
        { status: MOBILE_STATUS.AWAITING_DEPOSIT }
      ]
    });
    assert.equal(counts.deposited, 1);
    assert.equal(counts.releasedForBreak, 1);
    assert.equal(counts.awaitingDeposit, 1);
    assert.equal(counts.notScanned, 2);

    // Batch-level morning enforcement locks check-in BEFORE QR session is created
    const preQrLocked = evaluateMobileCheckInRestriction({
      batch: { requireMobileCollection: true },
      session: null,
      record: null,
      accessType: 'on-site',
      dateStr: '2026-12-21' // Monday IST
    });
    assert.equal(preQrLocked.enforced, true);
    assert.equal(preQrLocked.allowed, false);
    assert.equal(preQrLocked.code, 'MOBILE_DEPOSIT_REQUIRED');

    // Sundays have no On-Site session (WFH only) — mobile collection is exempted
    const sundayExemptCheck = evaluateMobileCheckInRestriction({
      batch: { requireMobileCollection: true },
      session: activeSession,
      record: null,
      accessType: 'on-site',
      dateStr: '2026-12-20' // Sunday IST
    });
    assert.equal(sundayExemptCheck.allowed, true);
    assert.equal(sundayExemptCheck.enforced, false);
    assert.equal(sundayExemptCheck.sundayExempt, true);
  });

  it('rejects non-student callers in appSubmitMobile and enforces physical confirmation gate', async () => {
    const makeRes = () => {
      const state = { statusCode: 200, body: null };
      return {
        status(code) {
          state.statusCode = code;
          return this;
        },
        json(payload) {
          state.body = payload;
          return this;
        },
        state
      };
    };

    const resMentor = makeRes();
    await appSubmitMobile({ user: { role: 'mentor' }, body: {} }, resMentor);
    assert.equal(resMentor.state.statusCode, 403);

    const resAdmin = makeRes();
    await appSubmitMobile({ user: { role: 'admin' }, body: {} }, resAdmin);
    assert.equal(resAdmin.state.statusCode, 403);
  });

  it('puts On-Site Check-In & Attendance timer on Hold during mobile release and resumes cleanly on re-deposit', () => {
    const startAt = new Date('2026-12-18T03:30:00.000Z'); // 09:00 IST
    const holdAt = new Date('2026-12-18T07:00:00.000Z'); // 12:30 IST (+3.5h = 12600s)
    const resumeAt = new Date('2026-12-18T08:00:00.000Z'); // 13:30 IST

    const attDoc = {
      accessType: 'on-site',
      isActive: true,
      isOnHold: false,
      lastCheckInTime: startAt,
      onsiteDurationSeconds: 0,
      wfhDurationSeconds: 0,
      sessionDurationSeconds: 0,
      status: 'In Progress'
    };

    // 1. Release with Hold -> saves exact 12600s, pauses active timer, keeps 'In Progress'
    const holdRes = applyCheckInHoldToAttendance(attDoc, { reason: 'Lunch Break Hold', now: holdAt });
    assert.equal(holdRes.pausedActiveTimer, true);
    assert.equal(holdRes.elapsedSec, 12600);
    assert.equal(attDoc.onsiteDurationSeconds, 12600);
    assert.equal(attDoc.sessionDurationSeconds, 12600);
    assert.equal(attDoc.isActive, false);
    assert.equal(attDoc.isOnHold, true);
    assert.equal(attDoc.status, 'In Progress');

    // 2. While held, On-Site Check-In gate must block manual check-in even though morning clearance was granted
    const heldGate = evaluateMobileCheckInRestriction({
      session: { isActive: true, isEnforced: true },
      record: {
        status: MOBILE_STATUS.RELEASED_FOR_BREAK,
        initialCheckInGranted: true,
        depositCount: 1,
        checkInOnHold: true
      },
      accessType: 'on-site'
    });
    assert.equal(heldGate.allowed, false);
    assert.equal(heldGate.onHold, true);
    assert.equal(heldGate.code, 'MOBILE_CHECKIN_ON_HOLD');

    // WFH remains unaffected
    const wfhDuringHold = evaluateMobileCheckInRestriction({
      session: { isActive: true, isEnforced: true },
      record: { status: MOBILE_STATUS.RELEASED_FOR_BREAK, checkInOnHold: true },
      accessType: 'wfh'
    });
    assert.equal(wfhDuringHold.allowed, true);

    // 3. Student submits mobile again -> confirm re-deposit resumes timer from exact 12600s
    const resumeRes = resumeHeldAttendanceTimer(attDoc, { now: resumeAt });
    assert.equal(resumeRes.resumed, true);
    assert.equal(resumeRes.onsiteDurationSeconds, 12600);
    assert.equal(attDoc.isActive, true);
    assert.equal(attDoc.isOnHold, false);
    assert.equal(new Date(attDoc.lastCheckInTime).getTime(), resumeAt.getTime());

    // 4. Dashboard counts track onHold cleanly
    const counts = computeMobileCollectionCounts({
      totalStudents: 3,
      records: [
        { status: MOBILE_STATUS.DEPOSITED, checkInOnHold: false },
        { status: MOBILE_STATUS.RELEASED_FOR_BREAK, returnedAt: holdAt, checkInOnHold: true }
      ]
    });
    assert.equal(counts.onHold, 1);
  });
});
