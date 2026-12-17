const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const {
  FOCUS_MODE_COIN_PERCENT,
  FOCUS_MODE_WARNING_THRESHOLD,
  calculateFocusModeCoinPenalty,
  shouldCooldownSkipFocusPenalty,
  resolveEffectiveFocusForStudent,
  processFocusModeViolation,
  buildBatchFocusMonitorRoster,
  refundStudentFocusPenaltiesForDate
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
    Attendance: {
      findOne: () => ({
        select: () => ({
          lean: async () => ({ _id: new mongoose.Types.ObjectId(), isActive: true, accessType: 'on-site' })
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

test('processFocusModeViolation penalizes app_switch / tab_switch and marks student focusState violated', async () => {
  const studentId = new mongoose.Types.ObjectId();
  const batchId = new mongoose.Types.ObjectId();
  const mentorId = new mongoose.Types.ObjectId();

  const studentDoc = {
    _id: studentId,
    name: 'App Switcher',
    rollNumber: '24HR1A0099',
    role: 'student',
    coins: 500,
    activeWarningCount: 0,
    rewardHistory: [],
    lastFocusPenaltyAt: null,
    lastFocusPenaltyType: '',
    focusState: 'in_focus',
    async save() {
      return this;
    }
  };

  const createdLogs = [];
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
    Attendance: {
      findOne: () => ({
        select: () => ({
          lean: async () => ({ _id: new mongoose.Types.ObjectId(), isActive: true, accessType: 'on-site' })
        })
      })
    },
    FocusModePenaltyLog: {
      countDocuments: async () => 1,
      create: async (doc) => {
        createdLogs.push(doc);
        return doc;
      }
    },
    depositCoinsToMentorAccount: async () => {},
    applyWarningCardToStudent: async () => {
      throw new Error('should not issue warning card before 5 violations');
    },
    invalidateUserCache: () => {},
    invalidateAnalyticsFn: () => {},
    socketHandlers: {
      emitToUser: () => {},
      emitToUsers: () => {},
      emitToBatch: () => {}
    }
  };

  const res = await processFocusModeViolation({
    studentId,
    batchId,
    violationType: 'app_switch',
    now: new Date('2026-12-17T09:20:00.000Z'),
    deps
  });

  assert.equal(res.applied, true);
  assert.equal(res.violationType, 'app_switch');
  assert.equal(res.dailyExitCount, 2);
  assert.equal(res.totalDeductedCoins, 50);
  assert.equal(res.remainingCoins, 450);
  assert.match(res.reason, /Switched app \/ pressed Windows key/i);
  assert.equal(studentDoc.focusState, 'violated');
  assert.equal(studentDoc.focusLastViolationType, 'app_switch');
  assert.equal(createdLogs[0].violationType, 'app_switch');
});

test('buildBatchFocusMonitorRoster classifies live student Focus Mode states and aggregates penalties', () => {
  const batchId = new mongoose.Types.ObjectId();
  const now = new Date('2026-12-17T10:00:00.000Z');
  const s1 = new mongoose.Types.ObjectId();
  const s2 = new mongoose.Types.ObjectId();
  const s3 = new mongoose.Types.ObjectId();
  const s4 = new mongoose.Types.ObjectId();

  const enrollments = [
    {
      clusterNameSnapshot: 'Cluster A',
      studentId: {
        _id: s1,
        name: 'Alice',
        rollNumber: '01',
        role: 'student',
        coins: 900,
        focusState: 'in_focus',
        focusBatchId: batchId,
        focusStateUpdatedAt: new Date('2026-12-17T09:59:00.000Z')
      }
    },
    {
      clusterNameSnapshot: 'Cluster B',
      studentId: {
        _id: s2,
        name: 'Bob',
        rollNumber: '02',
        role: 'student',
        coins: 810,
        focusState: 'violated',
        focusBatchId: batchId,
        focusStateUpdatedAt: new Date('2026-12-17T09:58:00.000Z'),
        focusLastViolationType: 'app_switch'
      }
    },
    {
      clusterNameSnapshot: 'Cluster A',
      studentId: {
        _id: s3,
        name: 'Charlie',
        rollNumber: '03',
        role: 'student',
        coins: 1000,
        focusState: 'awaiting_entry',
        focusBatchId: batchId,
        focusStateUpdatedAt: new Date('2026-12-17T09:59:30.000Z')
      }
    },
    {
      clusterNameSnapshot: 'Cluster A',
      studentId: {
        _id: s4,
        name: 'Daisy',
        rollNumber: '04',
        role: 'student',
        coins: 1000,
        focusState: 'in_focus',
        focusBatchId: batchId,
        focusStateUpdatedAt: new Date('2026-12-17T09:40:00.000Z') // stale heartbeat -> offline
      }
    }
  ];

  const logs = [
    {
      studentId: s2,
      violationType: 'app_switch',
      coinsDeducted: 90,
      warningCardTriggered: false,
      reason: 'Switched app',
      createdAt: new Date('2026-12-17T09:58:00.000Z')
    },
    {
      studentId: s2,
      violationType: 'interval_10s',
      coinsDeducted: 81,
      warningCardTriggered: false,
      reason: '>10s outside',
      createdAt: new Date('2026-12-17T09:58:10.000Z')
    }
  ];

  const roster = buildBatchFocusMonitorRoster({
    batchId,
    enrollments,
    logs,
    focusModeEnabled: true,
    now
  });

  assert.equal(roster.counts.totalEnrolled, 4);
  assert.equal(roster.counts.violatedCount, 1);
  assert.equal(roster.counts.awaitingCount, 1);
  assert.equal(roster.counts.inFocusCount, 1);
  assert.equal(roster.counts.offlineCount, 1);
  assert.equal(roster.students[0].name, 'Bob'); // violated sorted first
  assert.equal(roster.students[0].todayViolations, 1);
  assert.equal(roster.students[0].todayIntervals, 1);
  assert.equal(roster.students[0].todayCoinsDeducted, 171);

  // Students without an active check-in must be classified as not_checked_in (exempt)
  const scopedRoster = buildBatchFocusMonitorRoster({
    batchId,
    enrollments,
    logs,
    activeCheckInStudentIds: [String(s1), String(s2)],
    focusModeEnabled: true,
    now
  });
  assert.equal(scopedRoster.counts.checkedInCount, 2);
  assert.equal(scopedRoster.counts.notCheckedInCount, 2);
  const charlieRow = scopedRoster.students.find((s) => s.name === 'Charlie');
  assert.equal(charlieRow.isCheckedIn, false);
  assert.equal(charlieRow.liveStatus, 'not_checked_in');
});

test('processFocusModeViolation refuses penalty when student is not checked in', async () => {
  const studentId = new mongoose.Types.ObjectId();
  const batchId = new mongoose.Types.ObjectId();
  const mentorId = new mongoose.Types.ObjectId();

  const studentDoc = {
    _id: studentId,
    name: 'Absent Student',
    role: 'student',
    coins: 500,
    async save() {
      throw new Error('must not mutate coins for unchecked-in student');
    }
  };

  const res = await processFocusModeViolation({
    studentId,
    batchId,
    violationType: 'exit',
    now: new Date('2026-12-17T09:30:00.000Z'),
    deps: {
      User: { findById: async () => studentDoc },
      Batch: {
        findById: () => ({
          select: () => ({
            lean: async () => ({ _id: batchId, batchName: 'Batch', mentorId, focusModeEnabled: true })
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
      Attendance: {
        findOne: () => ({
          select: () => ({
            lean: async () => null
          })
        })
      },
      FocusModePenaltyLog: {
        countDocuments: async () => 0,
        create: async () => {
          throw new Error('must not create FocusModePenaltyLog when not checked in');
        }
      }
    }
  });

  assert.equal(res.applied, false);
  assert.equal(res.reason, 'student_not_checked_in');
  assert.equal(res.checkedIn, false);
  assert.equal(res.remainingCoins, 500);
});

test('resolveEffectiveFocusForStudent & processFocusModeViolation honor individual release and selective include', async () => {
  assert.deepEqual(
    resolveEffectiveFocusForStudent({ batchFocusEnabled: true, enrollmentFocusOverride: 'released', isCheckedIn: true }),
    { active: false, reason: 'individually_released', override: 'released' }
  );
  assert.deepEqual(
    resolveEffectiveFocusForStudent({ batchFocusEnabled: false, enrollmentFocusOverride: 'included', isCheckedIn: true }),
    { active: true, reason: 'individually_included', override: 'included' }
  );
  assert.deepEqual(
    resolveEffectiveFocusForStudent({ batchFocusEnabled: false, enrollmentFocusOverride: 'included', isCheckedIn: false }),
    { active: false, reason: 'not_checked_in', override: 'included' }
  );

  const studentId = new mongoose.Types.ObjectId();
  const batchId = new mongoose.Types.ObjectId();
  const mentorId = new mongoose.Types.ObjectId();

  // Case A: Batch Focus ON, student individually released -> NO penalty
  const releasedRes = await processFocusModeViolation({
    studentId,
    batchId,
    violationType: 'exit',
    deps: {
      User: { findById: async () => ({ _id: studentId, role: 'student', coins: 300 }) },
      Batch: {
        findById: () => ({
          select: () => ({
            lean: async () => ({ _id: batchId, batchName: 'B', mentorId, focusModeEnabled: true })
          })
        })
      },
      Enrollment: {
        findOne: () => ({
          select: () => ({
            lean: async () => ({ _id: new mongoose.Types.ObjectId(), focusModeOverride: 'released' })
          })
        })
      },
      Attendance: {
        findOne: () => ({
          select: () => ({
            lean: async () => ({ _id: new mongoose.Types.ObjectId(), isActive: true })
          })
        })
      }
    }
  });
  assert.equal(releasedRes.applied, false);
  assert.equal(releasedRes.reason, 'individually_released');
  assert.equal(releasedRes.individuallyReleased, true);

  // Case B: Batch Focus OFF, student selectively included -> penalty applies
  const incStudent = {
    _id: studentId,
    name: 'Selected Student',
    rollNumber: '01',
    role: 'student',
    coins: 200,
    rewardHistory: [],
    lastFocusPenaltyAt: null,
    async save() {
      return this;
    }
  };
  const includedRes = await processFocusModeViolation({
    studentId,
    batchId,
    violationType: 'exit',
    now: new Date('2026-12-17T10:30:00.000Z'),
    deps: {
      User: { findById: async () => incStudent },
      Batch: {
        findById: () => ({
          select: () => ({
            lean: async () => ({ _id: batchId, batchName: 'B', mentorId, focusModeEnabled: false })
          })
        })
      },
      Enrollment: {
        findOne: () => ({
          select: () => ({
            lean: async () => ({ _id: new mongoose.Types.ObjectId(), focusModeOverride: 'included' })
          })
        })
      },
      Attendance: {
        findOne: () => ({
          select: () => ({
            lean: async () => ({ _id: new mongoose.Types.ObjectId(), isActive: true })
          })
        })
      },
      FocusModePenaltyLog: {
        countDocuments: async () => 0,
        create: async (doc) => doc
      },
      depositCoinsToMentorAccount: async () => {},
      invalidateUserCache: () => {},
      invalidateAnalyticsFn: () => {},
      socketHandlers: { emitToUser: () => {}, emitToUsers: () => {}, emitToBatch: () => {} }
    }
  });
  assert.equal(includedRes.applied, true);
  assert.equal(includedRes.totalDeductedCoins, 20);
  assert.equal(includedRes.remainingCoins, 180);
});

test('refundStudentFocusPenaltiesForDate refunds unrefunded daily penalties once and supports later penalties on same day', async () => {
  const studentId = new mongoose.Types.ObjectId();
  const batchId = new mongoose.Types.ObjectId();
  const mentorId = new mongoose.Types.ObjectId();
  const targetDateStr = '2026-12-17';

  const logsStore = [
    {
      _id: new mongoose.Types.ObjectId(),
      batchId,
      studentId,
      dateStr: targetDateStr,
      violationType: 'exit',
      coinsDeducted: 30,
      refunded: false,
      createdAt: new Date('2026-12-17T06:00:00.000Z')
    },
    {
      _id: new mongoose.Types.ObjectId(),
      batchId,
      studentId,
      dateStr: targetDateStr,
      violationType: 'interval_10s',
      coinsDeducted: 27,
      refunded: false,
      createdAt: new Date('2026-12-17T06:00:10.000Z')
    },
    {
      _id: new mongoose.Types.ObjectId(),
      batchId,
      studentId,
      dateStr: '2026-12-16',
      violationType: 'exit',
      coinsDeducted: 50,
      refunded: false,
      createdAt: new Date('2026-12-16T06:00:00.000Z')
    }
  ];

  const studentDoc = {
    _id: studentId,
    name: 'K. Dinesh',
    role: 'student',
    coins: 243,
    rewardHistory: [],
    async save() {
      return this;
    }
  };

  const bankTxCalls = [];
  const emittedUserEvents = [];
  const emittedBatchEvents = [];

  const mockDeps = {
    User: { findById: async () => studentDoc },
    Batch: {
      findById: () => ({
        select: () => ({
          lean: async () => ({ _id: batchId, batchName: 'Placement Batch', mentorId })
        })
      })
    },
    FocusModePenaltyLog: {
      find: (query) => ({
        select: () => ({
          lean: async () =>
            logsStore.filter(
              (l) =>
                String(l.batchId) === String(query.batchId) &&
                String(l.studentId) === String(query.studentId) &&
                l.dateStr === query.dateStr &&
                l.refunded !== true &&
                l.coinsDeducted > 0
            )
        })
      }),
      updateMany: async (query, update) => {
        const idSet = new Set((query._id?.$in || []).map(String));
        let modifiedCount = 0;
        for (const row of logsStore) {
          if (idSet.has(String(row._id)) && row.refunded !== true) {
            row.refunded = true;
            row.refundedAt = update.$set.refundedAt;
            row.refundedByName = update.$set.refundedByName;
            modifiedCount += 1;
          }
        }
        return { modifiedCount };
      }
    },
    recordBankTransaction: async (tx) => {
      bankTxCalls.push(tx);
    },
    invalidateUserCache: () => {},
    invalidateAnalyticsFn: () => {},
    socketHandlers: {
      emitToUser: (uid, evt, payload) => emittedUserEvents.push({ uid, evt, payload }),
      emitToBatch: (bid, evt, payload) => emittedBatchEvents.push({ bid, evt, payload })
    }
  };

  // First refund for 2026-12-17 -> returns 30 + 27 = 57 coins
  const res1 = await refundStudentFocusPenaltiesForDate({
    studentId,
    batchId,
    dateStr: targetDateStr,
    refundedById: mentorId,
    refundedByName: 'Prof. Kumar',
    now: new Date('2026-12-17T08:00:00.000Z'),
    deps: mockDeps
  });
  assert.equal(res1.refunded, true);
  assert.equal(res1.refundedCoins, 57);
  assert.equal(res1.refundedCount, 2);
  assert.equal(res1.remainingCoins, 300);
  assert.equal(studentDoc.coins, 300);
  assert.equal(studentDoc.rewardHistory.length, 1);
  assert.equal(studentDoc.rewardHistory[0].type, 'focus_refund');
  assert.equal(bankTxCalls.length, 1);
  assert.equal(bankTxCalls[0].category, 'admin_adjustment');
  assert.equal(emittedUserEvents[0].evt, 'focus-mode-refund-applied');
  assert.equal(emittedBatchEvents[0].evt, 'focus-mode-log-added');

  // Repeat refund immediately -> prevents duplicate refund
  const res2 = await refundStudentFocusPenaltiesForDate({
    studentId,
    batchId,
    dateStr: targetDateStr,
    refundedById: mentorId,
    refundedByName: 'Prof. Kumar',
    deps: mockDeps
  });
  assert.equal(res2.refunded, false);
  assert.equal(res2.reason, 'nothing_to_refund');
  assert.equal(studentDoc.coins, 300);

  // Subsequent penalty later the same day -> roster splits refunded (57) vs unrefunded (15), second refund returns only +15
  logsStore.push({
    _id: new mongoose.Types.ObjectId(),
    batchId,
    studentId,
    dateStr: targetDateStr,
    violationType: 'exit',
    coinsDeducted: 15,
    refunded: false,
    createdAt: new Date('2026-12-17T09:00:00.000Z')
  });

  const roster = buildBatchFocusMonitorRoster({
    batchId,
    enrollments: [{ studentId: { ...studentDoc, coins: 285 }, clusterNameSnapshot: 'A', focusModeOverride: '' }],
    logs: logsStore.filter((l) => l.dateStr === targetDateStr),
    activeCheckInStudentIds: new Set([String(studentId)]),
    focusModeEnabled: true
  });
  assert.equal(roster.students[0].todayCoinsDeducted, 72);
  assert.equal(roster.students[0].todayRefundedCoins, 57);
  assert.equal(roster.students[0].unrefundedTodayCoins, 15);

  studentDoc.coins = 285;
  const res3 = await refundStudentFocusPenaltiesForDate({
    studentId,
    batchId,
    dateStr: targetDateStr,
    refundedById: mentorId,
    refundedByName: 'Prof. Kumar',
    deps: mockDeps
  });
  assert.equal(res3.refunded, true);
  assert.equal(res3.refundedCoins, 15);
  assert.equal(res3.remainingCoins, 300);
});
