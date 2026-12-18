const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  ENROLLMENT_STATUS,
  LOCK_MODE,
  DEPOSIT_STATUS,
  COMMAND_TYPE,
  COMMAND_STATUS,
  DEFAULT_OFFLINE_EMERGENCY_PIN,
  generateDailyOfflineUnlockPin,
  computeOfflineUnlockDigest,
  generateOfflinePinDigestWindow,
  verifyOfflineUnlockPin,
  getNextISTMidnightDate,
  verifyMobileDepositCommandSignature,
  createSignedMobileCommandSpec,
  validateStudentDepositRequest,
  validateCommandAcknowledgement,
  dispatchFcmRemoteCommand,
  isDeviceOnline,
  computeMobileDepositSummary
} = require('./mobileDepositHelper');
const {
  depositMobile,
  getStudentDepositStatus,
  releaseAllDevices,
  issueCommandForStudent,
  bulkLockBatchDevices,
  bulkReleaseBatchDevices
} = require('../controllers/mobileDepositController');
const MobileDeposit = require('../models/MobileDeposit');
const MobileDepositCommand = require('../models/MobileDepositCommand');
const MobileDepositLogs = require('../models/MobileDepositLogs');
const Batch = require('../models/Batch');
const Attendance = require('../models/Attendance');
const CheckInAccess = require('../models/CheckInAccess');
const MobileCollectionRecord = require('../models/MobileCollectionRecord');
const MobileCollectionSession = require('../models/MobileCollectionSession');

const makeMockRes = () => {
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

describe('Phase 1: Mobile Deposit & Remote Release Backend', () => {
  it('enforces genuine Device Owner enrollment, active Lock Task Mode, and registered device binding', () => {
    // Personal / non-Device-Owner phone must never claim kiosk deposit lock
    const personal = validateStudentDepositRequest({
      existingDeposit: null,
      requestedDeviceId: 'dev-123',
      deviceEnrollmentStatus: ENROLLMENT_STATUS.PERSONAL_UNSUPPORTED,
      lockTaskActive: false
    });
    assert.equal(personal.allowed, false);
    assert.equal(personal.statusCode, 403);
    assert.equal(personal.code, 'DEVICE_NOT_ENROLLED_DEVICE_OWNER');

    // Device Owner enrolled but OS Lock Task Mode not active -> rejected
    const notLocked = validateStudentDepositRequest({
      existingDeposit: null,
      requestedDeviceId: 'dev-123',
      deviceEnrollmentStatus: ENROLLMENT_STATUS.DEVICE_OWNER_ENROLLED,
      lockTaskActive: false
    });
    assert.equal(notLocked.allowed, false);
    assert.equal(notLocked.statusCode, 409);
    assert.equal(notLocked.code, 'KIOSK_LOCK_NOT_ACTIVE');

    // Different deviceId than registered device -> rejected
    const wrongDevice = validateStudentDepositRequest({
      existingDeposit: { deviceId: 'dev-registered-1' },
      requestedDeviceId: 'dev-other-2',
      deviceEnrollmentStatus: ENROLLMENT_STATUS.DEVICE_OWNER_ENROLLED,
      lockTaskActive: true
    });
    assert.equal(wrongDevice.allowed, false);
    assert.equal(wrongDevice.statusCode, 403);
    assert.equal(wrongDevice.code, 'UNREGISTERED_DEVICE_MISMATCH');

    // Enrolled Device Owner + active Lock Task Mode + matching device -> allowed
    const valid = validateStudentDepositRequest({
      existingDeposit: { deviceId: 'dev-registered-1' },
      requestedDeviceId: 'dev-registered-1',
      deviceEnrollmentStatus: ENROLLMENT_STATUS.DEVICE_OWNER_ENROLLED,
      lockTaskActive: true
    });
    assert.equal(valid.allowed, true);
  });

  it('signs remote commands with HMAC, blocks replays & tampering, and validates OS release state', () => {
    const spec = createSignedMobileCommandSpec({
      studentId: '65f0a1b2c3d4e5f60718293a',
      deviceId: 'android-do-001',
      commandType: COMMAND_TYPE.RELEASE,
      requestedBy: '65f0a1b2c3d4e5f607182999',
      now: new Date('2026-12-16T03:00:00.000Z')
    });

    assert.equal(verifyMobileDepositCommandSignature(spec, spec.signature), true);
    assert.equal(verifyMobileDepositCommandSignature(spec, 'forged-signature'), false);

    // Reject RELEASE ACK if OS Lock Task Mode is still active
    const stillLocked = validateCommandAcknowledgement({
      command: spec,
      studentId: spec.studentId,
      deviceId: spec.deviceId,
      signature: spec.signature,
      executionStatus: 'SUCCESS',
      lockTaskActive: true,
      now: new Date('2026-12-16T03:01:00.000Z')
    });
    assert.equal(stillLocked.valid, false);
    assert.equal(stillLocked.code, 'KIOSK_STILL_LOCKED');

    // Valid RELEASE ACK after exiting Lock Task Mode
    const okAck = validateCommandAcknowledgement({
      command: spec,
      studentId: spec.studentId,
      deviceId: spec.deviceId,
      signature: spec.signature,
      executionStatus: 'SUCCESS',
      lockTaskActive: false,
      now: new Date('2026-12-16T03:01:00.000Z')
    });
    assert.equal(okAck.valid, true);
    assert.equal(okAck.succeeded, true);
    assert.equal(okAck.nextCommandStatus, COMMAND_STATUS.ACKNOWLEDGED);

    // Replay / duplicate ACK blocked once status is ACKNOWLEDGED
    const replayAck = validateCommandAcknowledgement({
      command: { ...spec, commandStatus: COMMAND_STATUS.ACKNOWLEDGED },
      studentId: spec.studentId,
      deviceId: spec.deviceId,
      signature: spec.signature,
      executionStatus: 'SUCCESS',
      lockTaskActive: false,
      now: new Date('2026-12-16T03:02:00.000Z')
    });
    assert.equal(replayAck.valid, false);
    assert.equal(replayAck.statusCode, 409);
    assert.equal(replayAck.code, 'DUPLICATE_OR_REPLAY_COMMAND');

    // Expired command blocked
    const expiredAck = validateCommandAcknowledgement({
      command: spec,
      studentId: spec.studentId,
      deviceId: spec.deviceId,
      signature: spec.signature,
      executionStatus: 'SUCCESS',
      lockTaskActive: false,
      now: new Date('2026-12-16T04:00:00.000Z')
    });
    assert.equal(expiredAck.valid, false);
    assert.equal(expiredAck.statusCode, 410);
  });

  it('handles offline/missing FCM token gracefully and delegates via transport when available', async () => {
    const noToken = await dispatchFcmRemoteCommand({
      fcmToken: '',
      commandPayload: { commandId: 'c1' }
    });
    assert.equal(noToken.delivered, false);
    assert.equal(noToken.offlineOrDeferred, true);
    assert.equal(noToken.reason, 'NO_FCM_TOKEN');

    const mockedSend = await dispatchFcmRemoteCommand({
      fcmToken: 'fcm-token-xyz',
      commandPayload: { commandId: 'c1', commandType: 'RELEASE' },
      transportFn: async ({ fcmToken, commandPayload }) => ({
        delivered: true,
        offlineOrDeferred: false,
        messageId: `projects/ssms/messages/${fcmToken}-${commandPayload.commandId}`
      })
    });
    assert.equal(mockedSend.delivered, true);
    assert.match(mockedSend.messageId, /fcm-token-xyz-c1/);
  });

  it('enforces strict role permissions on deposit, status visibility, and Admin-only bulk release', async () => {
    // Mentor/Admin cannot call student /deposit
    const resNonStudentDeposit = makeMockRes();
    await depositMobile({ user: { _id: '65f0a1b2c3d4e5f607182999', role: 'mentor' }, body: {} }, resNonStudentDeposit);
    assert.equal(resNonStudentDeposit.state.statusCode, 403);

    // Mentor cannot call Admin-only /release-all
    const resMentorBulk = makeMockRes();
    await releaseAllDevices({ user: { _id: '65f0a1b2c3d4e5f607182999', role: 'mentor' }, body: {} }, resMentorBulk);
    assert.equal(resMentorBulk.state.statusCode, 403);

    // Student cannot read another student's /status/:studentId
    const resOtherStudent = makeMockRes();
    await getStudentDepositStatus(
      {
        user: { _id: '65f0a1b2c3d4e5f60718293a', role: 'student' },
        params: { studentId: '65f0a1b2c3d4e5f60718293b' }
      },
      resOtherStudent
    );
    assert.equal(resOtherStudent.state.statusCode, 403);
  });

  it('computes accurate summary counts and online/offline connectivity indicators', () => {
    const now = Date.now();
    assert.equal(isDeviceOnline(new Date(now - 30000), now), true);
    assert.equal(isDeviceOnline(new Date(now - 5 * 60000), now), false);
    assert.equal(isDeviceOnline(null, now), false);

    const summary = computeMobileDepositSummary([
      { depositStatus: DEPOSIT_STATUS.DEPOSITED, isKioskLocked: true },
      { depositStatus: DEPOSIT_STATUS.PENDING_RELEASE, isKioskLocked: true },
      { depositStatus: DEPOSIT_STATUS.RELEASED, isKioskLocked: false },
      { depositStatus: DEPOSIT_STATUS.NOT_DEPOSITED, isKioskLocked: false },
      { depositStatus: DEPOSIT_STATUS.EMERGENCY_UNLOCKED, isKioskLocked: false }
    ]);
    assert.deepEqual(summary, {
      totalStudents: 5,
      deposited: 1,
      currentlyLocked: 2,
      released: 1,
      notDeposited: 1,
      pendingRelease: 1,
      emergencyUnlocked: 1
    });
  });

  it('supports HYBRID_OVERLAY_ENROLLED personal phones, offline 6-digit unlock PIN crypto, and IST midnight cutoff', () => {
    const hybridValid = validateStudentDepositRequest({
      existingDeposit: null,
      requestedDeviceId: 'android-personal-01',
      deviceEnrollmentStatus: ENROLLMENT_STATUS.HYBRID_OVERLAY_ENROLLED,
      lockTaskActive: true
    });
    assert.equal(hybridValid.allowed, true);
    assert.equal(hybridValid.lockMode, LOCK_MODE.HYBRID_OVERLAY);

    const pin = generateDailyOfflineUnlockPin({
      studentId: '65f0a1b2c3d4e5f60718293a',
      deviceId: 'android-personal-01',
      dateStr: '2026-12-18'
    });
    assert.match(pin, /^\d{6}$/);
    const digest = computeOfflineUnlockDigest({
      pin,
      deviceId: 'android-personal-01',
      dateStr: '2026-12-18'
    });
    assert.equal(digest.length, 64);
    assert.equal(digest.includes(pin), false);

    assert.equal(
      verifyOfflineUnlockPin({
        studentId: '65f0a1b2c3d4e5f60718293a',
        deviceId: 'android-personal-01',
        dateStr: '2026-12-18',
        enteredPin: pin
      }),
      true
    );
    assert.equal(
      verifyOfflineUnlockPin({
        studentId: '65f0a1b2c3d4e5f60718293a',
        deviceId: 'android-personal-01',
        dateStr: '2026-12-19',
        enteredPin: pin
      }),
      false
    );

    const cutoff = getNextISTMidnightDate(new Date('2026-12-18T10:00:00.000Z'));
    // 2026-12-19 00:00:00 IST == 2026-12-18 18:30:00.000Z
    assert.equal(cutoff.toISOString(), '2026-12-18T18:30:00.000Z');

    // Epoch rotation makes each Emergency PIN single-use
    const pinEpoch1 = generateDailyOfflineUnlockPin({
      studentId: '65f0a1b2c3d4e5f60718293a',
      deviceId: 'android-personal-01',
      dateStr: '2026-12-18',
      pinEpoch: 1
    });
    assert.match(pinEpoch1, /^\d{6}$/);
    assert.notEqual(pinEpoch1, pin);
    assert.equal(
      verifyOfflineUnlockPin({
        studentId: '65f0a1b2c3d4e5f60718293a',
        deviceId: 'android-personal-01',
        dateStr: '2026-12-18',
        enteredPin: pin,
        pinEpoch: 1
      }),
      false
    );
    assert.equal(
      verifyOfflineUnlockPin({
        studentId: '65f0a1b2c3d4e5f60718293a',
        deviceId: 'android-personal-01',
        dateStr: '2026-12-18',
        enteredPin: pinEpoch1,
        pinEpoch: 1
      }),
      true
    );

    const windowList = generateOfflinePinDigestWindow({
      studentId: '65f0a1b2c3d4e5f60718293a',
      deviceId: 'android-personal-01',
      dateStr: '2026-12-18',
      startEpoch: 0,
      count: 4
    });
    assert.equal(windowList.length, 4);
    assert.deepEqual(windowList.map(x => x.epoch), [0, 1, 2, 3]);
    assert.equal(windowList[0].digest, digest);

    // Default 1-hour offline emergency PIN (06102003) always validates cleanly
    assert.equal(DEFAULT_OFFLINE_EMERGENCY_PIN, '06102003');
    assert.equal(
      verifyOfflineUnlockPin({
        studentId: '65f0a1b2c3d4e5f60718293a',
        deviceId: 'android-personal-01',
        dateStr: '2026-12-18',
        enteredPin: '06102003'
      }),
      true
    );
  });

  it('allows RELEASE/Unlock when depositStatus is PENDING_LOCK and cancels opposite queued LOCK commands', async () => {
    const origFindDeposit = MobileDeposit.findOne;
    const origUpdateCmds = MobileDepositCommand.updateMany;
    const origFindCmd = MobileDepositCommand.findOne;
    const origCreateCmd = MobileDepositCommand.create;
    const origCreateLog = MobileDepositLogs.create;

    let cancelledFilter = null;
    const fakeDeposit = {
      studentId: '65f0a1b2c3d4e5f60718293a',
      mentorId: '65f0a1b2c3d4e5f607182999',
      deviceId: 'android-pending-lock-01',
      deviceEnrollmentStatus: ENROLLMENT_STATUS.HYBRID_OVERLAY_ENROLLED,
      depositStatus: DEPOSIT_STATUS.PENDING_LOCK,
      isKioskLocked: false,
      fcmToken: '',
      async save() { return this; }
    };

    try {
      MobileDeposit.findOne = async () => fakeDeposit;
      MobileDepositCommand.updateMany = async (filter) => {
        cancelledFilter = filter;
        return { modifiedCount: 1 };
      };
      MobileDepositCommand.findOne = async () => null;
      MobileDepositCommand.create = async (spec) => ({
        ...spec,
        commandStatus: COMMAND_STATUS.PENDING,
        async save() { return this; }
      });
      MobileDepositLogs.create = async () => ({});

      const outcome = await issueCommandForStudent({
        targetStudentId: fakeDeposit.studentId,
        commandType: COMMAND_TYPE.RELEASE,
        actorUser: { _id: '65f0a1b2c3d4e5f607182999', role: 'admin', name: 'Admin' }
      });

      assert.equal(outcome.ok, true);
      assert.equal(cancelledFilter?.commandType, COMMAND_TYPE.LOCK);
      assert.equal(outcome.command.commandType, COMMAND_TYPE.RELEASE);
      assert.equal(fakeDeposit.depositStatus, DEPOSIT_STATUS.RELEASED);
      assert.equal(fakeDeposit.isKioskLocked, false);
    } finally {
      MobileDeposit.findOne = origFindDeposit;
      MobileDepositCommand.updateMany = origUpdateCmds;
      MobileDepositCommand.findOne = origFindCmd;
      MobileDepositCommand.create = origCreateCmd;
      MobileDepositLogs.create = origCreateLog;
    }
  });

  it('supports bulk Lock & Unlock with automatic initial Check-In grant, Hold pause, and Hold continuation', async () => {
    const origBatchFindById = Batch.findById;
    const origFindDeposit = MobileDeposit.findOne;
    const origUpdateCmds = MobileDepositCommand.updateMany;
    const origFindCmd = MobileDepositCommand.findOne;
    const origCreateCmd = MobileDepositCommand.create;
    const origCreateLog = MobileDepositLogs.create;
    const origAttFindOne = Attendance.findOne;
    const origAccessFindOne = CheckInAccess.findOne;
    const origRecFindOne = MobileCollectionRecord.findOne;
    const origRecCreate = MobileCollectionRecord.create;
    const origSessFindOne = MobileCollectionSession.findOne;

    const batchId = '65f0a1b2c3d4e5f607182900';
    const studentId = '65f0a1b2c3d4e5f60718293a';
    const mentorId = '65f0a1b2c3d4e5f607182999';

    let createdRecordDoc = null;
    const fakeDeposit = {
      studentId,
      mentorId,
      batchId,
      deviceId: 'android-bulk-01',
      deviceEnrollmentStatus: ENROLLMENT_STATUS.HYBRID_OVERLAY_ENROLLED,
      depositStatus: DEPOSIT_STATUS.DEPOSITED,
      isKioskLocked: true,
      fcmToken: '',
      async save() { return this; }
    };
    const fakeAtt = {
      studentId,
      batchId,
      accessType: 'on-site',
      isActive: false,
      isOnHold: true,
      checkInTime: new Date('2026-12-18T03:30:00.000Z'),
      lastCheckInTime: new Date('2026-12-18T03:30:00.000Z'),
      onsiteDurationSeconds: 3600,
      sessionDurationSeconds: 3600,
      status: 'In Progress',
      async save() { return this; }
    };

    try {
      Batch.findById = () => ({ select: () => ({ lean: async () => ({ _id: batchId, mentorId, mentors: [mentorId] }) }) });
      MobileDeposit.findOne = async () => fakeDeposit;
      MobileDepositCommand.updateMany = async () => ({ modifiedCount: 0 });
      MobileDepositCommand.findOne = async () => null;
      MobileDepositCommand.create = async (spec) => ({
        ...spec,
        commandStatus: COMMAND_STATUS.PENDING,
        async save() { return this; }
      });
      MobileDepositLogs.create = async () => ({});
      Attendance.findOne = async () => fakeAtt;
      CheckInAccess.findOne = () => ({ select: () => ({ lean: async () => ({ accessType: 'on-site' }) }) });
      MobileCollectionSession.findOne = () => ({ lean: async () => null });
      MobileCollectionRecord.findOne = async () => createdRecordDoc;
      MobileCollectionRecord.create = async (doc) => {
        createdRecordDoc = {
          ...doc,
          depositCycles: doc.depositCycles || [],
          auditLogs: doc.auditLogs || [],
          async save() { return this; }
        };
        return createdRecordDoc;
      };

      const lockRes = makeMockRes();
      await bulkLockBatchDevices(
        {
          user: { _id: mentorId, role: 'mentor', name: 'Mentor' },
          body: { batchId, studentIds: [studentId] }
        },
        lockRes
      );
      assert.equal(lockRes.state.statusCode, 200);
      assert.equal(lockRes.state.body.lockedCount, 1);
      assert.equal(lockRes.state.body.kioskSentCount, 1);
      assert.equal(lockRes.state.body.resumedTimerCount, 1);
      assert.equal(fakeAtt.isActive, true);
      assert.equal(fakeAtt.isOnHold, false);
      assert.equal(fakeDeposit.depositStatus, DEPOSIT_STATUS.PENDING_LOCK);

      const unlockRes = makeMockRes();
      await bulkReleaseBatchDevices(
        {
          user: { _id: mentorId, role: 'mentor', name: 'Mentor' },
          body: { batchId, studentIds: [studentId] }
        },
        unlockRes
      );
      assert.equal(unlockRes.state.statusCode, 200);
      assert.equal(unlockRes.state.body.unlockedCount, 1);
      assert.equal(unlockRes.state.body.kioskReleasedCount, 1);
      assert.equal(unlockRes.state.body.pausedTimerCount, 1);
      assert.equal(fakeAtt.isOnHold, true);
      assert.equal(fakeAtt.isActive, false);
    } finally {
      Batch.findById = origBatchFindById;
      MobileDeposit.findOne = origFindDeposit;
      MobileDepositCommand.updateMany = origUpdateCmds;
      MobileDepositCommand.findOne = origFindCmd;
      MobileDepositCommand.create = origCreateCmd;
      MobileDepositLogs.create = origCreateLog;
      Attendance.findOne = origAttFindOne;
      CheckInAccess.findOne = origAccessFindOne;
      MobileCollectionRecord.findOne = origRecFindOne;
      MobileCollectionRecord.create = origRecCreate;
      MobileCollectionSession.findOne = origSessFindOne;
    }
  });
});
