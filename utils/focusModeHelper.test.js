const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const {
  FOCUS_MODE_COIN_PERCENT,
  FOCUS_MODE_WARNING_THRESHOLD,
  calculateFocusModeCoinPenalty,
  shouldCooldownSkipFocusPenalty,
  processFocusModeViolation
} = require('./focusModeHelper');

test('calculateFocusModeCoinPenalty computes 10% coins with minimum 1 coin when balance > 0', () => {
  const std = calculateFocusModeCoinPenalty(250);
  assert.equal(std.penaltyPercent, FOCUS_MODE_COIN_PERCENT);
  assert.equal(std.coinsDeducted, 25);
  assert.equal(std.coinsAfter, 225);

  const small = calculateFocusModeCoinPenalty(5);
  assert.equal(small.coinsDeducted, 1);
  assert.equal(small.coinsAfter, 4);

  const zero = calculateFocusModeCoinPenalty(0);
  assert.equal(zero.coinsDeducted, 0);
  assert.equal(zero.coinsAfter, 0);
});

test('shouldCooldownSkipFocusPenalty prevents rapid duplicate strikes while allowing 10s intervals', () => {
  const now = new Date('2026-12-17T09:00:10.000Z');
  assert.equal(shouldCooldownSkipFocusPenalty({ lastPenaltyAt: null, violationType: 'exit', now }), false);
  assert.equal(
    shouldCooldownSkipFocusPenalty({ lastPenaltyAt: new Date('2026-12-17T09:00:09.200Z'), violationType: 'exit', now }),
    true
  );
  assert.equal(
    shouldCooldownSkipFocusPenalty({ lastPenaltyAt: new Date('2026-12-17T09:00:08.000Z'), violationType: 'exit', now }),
    false
  );
  assert.equal(
    shouldCooldownSkipFocusPenalty({ lastPenaltyAt: new Date('2026-12-17T09:00:03.000Z'), violationType: 'interval_10s', now }),
    true
  );
  assert.equal(
    shouldCooldownSkipFocusPenalty({ lastPenaltyAt: new Date('2026-12-17T09:00:00.000Z'), violationType: 'interval_10s', now }),
    false
  );
});

test('processFocusModeViolation deducts 10% immediately and raises automatic 50% SaRu AI Warning Card on 5th daily exit', async () => {
  const studentId = new mongoose.Types.ObjectId();
  const batchId = new mongoose.Types.ObjectId();
  const mentorId = new mongoose.Types.ObjectId();

  const studentDoc = {
    _id: studentId,
    name: 'Test Student',
    rollNumber: '24HR1A0001',
    role: 'student',
    coins: 1000,
    activeWarningCount: 0,
    totalWarningCount: 0,
    rewardHistory: [],
    lastFocusPenaltyAt: null,
    lastFocusPenaltyType: '',
    saveCalls: 0,
    async save() {
      this.saveCalls += 1;
      return this;
    }
  };

  const createdLogs = [];
  const emittedEvents = [];
  const warningCalls = [];
  let priorExitLogsCount = 4; // Next 'exit' will be #5 today

  const deps = {
    User: { findById: async () => studentDoc },
    Batch: {
      findById: () => ({
        select: () => ({
          lean: async () => ({
            _id: batchId,
            batchName: 'Placement Batch',
            mentorId,
            focusModeEnabled: true,
            focusModeUpdatedBy: mentorId
          })
        })
      })
    },
    Enrollment: {
      findOne: () => ({
        select: () => ({
          lean: async () => ({ _id: new mongoose.Types.ObjectId(), studentId, batchId, status: 'approved' })
        })
      })
    },
    FocusModePenaltyLog: {
      countDocuments: async () => priorExitLogsCount,
      create: async (doc) => {
        const entry = { ...doc, _id: new mongoose.Types.ObjectId() };
        createdLogs.push(entry);
        return entry;
      }
    },
    depositCoinsToMentorAccount: async () => {},
    applyWarningCardToStudent: async (payload) => {
      warningCalls.push(payload);
      // After 10% exit deduction (900 coins left), 50% warning deducts 450 -> 450 remaining
      const coinsBefore = payload.student.coins;
      const coinsDeducted = Math.floor((coinsBefore * payload.penaltyPercentOverride) / 100);
      const coinsAfter = coinsBefore - coinsDeducted;
      payload.student.coins = coinsAfter;
      return {
        warningCard: { _id: new mongoose.Types.ObjectId(), issuedByName: payload.actorName, penaltyPercent: payload.penaltyPercentOverride },
        penalty: { coinsBefore, coinsDeducted, coinsAfter, penaltyPercent: payload.penaltyPercentOverride },
        nextActiveWarnings: 1,
        triggeredBlock: false
      };
    },
    invalidateUserCache: () => {},
    invalidateAnalyticsFn: () => {},
    socketHandlers: {
      emitToUser: (uid, ev, data) => emittedEvents.push({ type: 'user', uid, ev, data }),
      emitToUsers: (uids, ev, data) => emittedEvents.push({ type: 'users', uids, ev, data }),
      emitToBatch: (bid, ev, data) => emittedEvents.push({ type: 'batch', bid, ev, data })
    }
  };

  const fifthExitRes = await processFocusModeViolation({
    studentId,
    batchId,
    violationType: 'exit',
    now: new Date('2026-12-17T09:15:00.000Z'),
    deps
  });

  assert.equal(fifthExitRes.applied, true);
  assert.equal(fifthExitRes.dailyExitCount, FOCUS_MODE_WARNING_THRESHOLD);
  assert.equal(fifthExitRes.deductedCoins, 100); // 10% of 1000
  assert.equal(fifthExitRes.warningCardIssued, true);
  assert.equal(fifthExitRes.warningCoinsDeducted, 450); // 50% of remaining 900
  assert.equal(fifthExitRes.totalDeductedCoins, 550);
  assert.equal(fifthExitRes.remainingCoins, 450);
  assert.equal(fifthExitRes.issuedByName, 'SaRu AI');
  assert.equal(warningCalls.length, 1);
  assert.equal(warningCalls[0].actorName, 'SaRu AI');
  assert.equal(warningCalls[0].penaltyPercentOverride, 50);
  assert.equal(createdLogs[0].warningCardTriggered, true);
  assert.equal(emittedEvents.some((e) => e.ev === 'focus-mode-penalty-applied'), true);
});
