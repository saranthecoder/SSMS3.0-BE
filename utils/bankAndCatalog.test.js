const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildVirtualCardDetails,
  BANK_NAME,
  BANK_IFSC,
  assertStudentBankSpendAllowed,
  verifySenderCardCvv,
  normalizeAccountNumber,
  normalizeIfscCode,
  computeStudentTransferSrstBreakdown,
  buildBankFreezeUpdate,
  AUTO_DISCIPLINARY_FREEZE_REASON
} = require('./bankHelper');
const User = require('../models/User');
const Batch = require('../models/Batch');
const Enrollment = require('../models/Enrollment');
const DisciplinaryPanelSession = require('../models/DisciplinaryPanelSession');
const {
  getStudentBankTransactions,
  freezeStudentBankAccounts,
  handleDisciplinaryPanelPresence,
  reconcileStaleDisciplinaryFreezes
} = require('../controllers/bankController');
const { SHOP_ITEMS, MYSTERY_BOX_PRICES, SPIN_TICKET_PRICE } = require('./gamificationCatalog');
const { CHEST_TYPES, SPIN_WHEEL_SEGMENTS, openChest } = require('./gamification');

test('SR Bank of India virtual card generation is deterministic and well-formed', () => {
  const card = buildVirtualCardDetails({
    _id: '65f0a1b2c3d4e5f60718293a',
    name: 'K. Dinesh',
    rollNumber: '24HR1A3121',
    role: 'student',
    league: 'Diamond'
  });

  assert.equal(card.bankName, 'SR Bank of India');
  assert.equal(BANK_NAME, 'SR Bank of India');
  assert.match(card.accountNumber, /^SRBI\d{10}$/);
  assert.match(card.fullCardNumber, /^4539 \d{4} \d{4} \d{4}$/);
  assert.match(card.maskedCardNumber, /^4539 •••• •••• \d{4}$/);
  assert.match(card.cvv, /^\d{3}$/);
  assert.equal(card.tier, 'DIAMOND REWARDS');

  const mentorCard = buildVirtualCardDetails({
    _id: '65f0a1b2c3d4e5f60718293b',
    name: 'Saran Velmurugan',
    role: 'mentor'
  });
  assert.equal(mentorCard.accountType, 'Mentor Treasury Account');
  assert.equal(mentorCard.tier, 'TREASURY PLATINUM');
});

test('Gamification catalog has unique category+value entries, elevated prices, and all new item categories', () => {
  const seenNames = new Set();
  const seenPurchasable = new Set();
  const seenThemes = new Set();
  for (const item of SHOP_ITEMS) {
    assert.equal(seenNames.has(item.name), false, `Duplicate item name: ${item.name}`);
    seenNames.add(item.name);
    if (item.category === 'theme') {
      assert.equal(seenThemes.has(item.value), false, `Duplicate theme value: ${item.value} (${item.name})`);
      seenThemes.add(item.value);
    }
    if (item.isPurchasable !== false) {
      const key = `${item.category}:${item.value}`;
      assert.equal(seenPurchasable.has(key), false, `Duplicate purchasable key: ${key}`);
      seenPurchasable.add(key);
      assert.ok(Number.isFinite(item.cost) && item.cost >= 1000, `Item ${item.name} cost too low: ${item.cost}`);
      if (item.category === 'theme') {
        assert.ok(item.cost >= 35000, `Theme ${item.name} cost should be elevated (>=35000), got ${item.cost}`);
      }
    }
  }

  assert.equal(SHOP_ITEMS.length, 165);
  assert.equal(seenThemes.size, 16);
  const goku = SHOP_ITEMS.find(i => i.name === 'Son Goku');
  const gojo = SHOP_ITEMS.find(i => i.name === 'Satoru Gojo');
  const muzan = SHOP_ITEMS.find(i => i.name === 'Muzan Kibutsuji');
  assert.equal(goku?.value, '/avatars/goku.png');
  assert.equal(gojo?.value, '/avatars/gojo.png');
  assert.equal(muzan?.value, '/avatars/muzan.png');
  assert.ok((muzan?.cost || 0) >= 500000);
  assert.equal(MYSTERY_BOX_PRICES.Bronze, 600);
  assert.equal(MYSTERY_BOX_PRICES.Diamond, 15000);
  assert.equal(MYSTERY_BOX_PRICES.Legendary, 30000);
  assert.equal(SPIN_TICKET_PRICE, 1500);
});

test('Spin wheel and all 5 Mystery Box tiers produce valid positive rewards', () => {
  assert.equal(SPIN_WHEEL_SEGMENTS.length, 8);
  assert.ok(SPIN_WHEEL_SEGMENTS.some(s => Boolean(s.reward?.chest)));

  for (const tier of ['Bronze', 'Silver', 'Gold', 'Diamond', 'Legendary']) {
    assert.ok(CHEST_TYPES[tier], `Missing CHEST_TYPES.${tier}`);
    const reward = openChest(tier);
    assert.ok(reward.coins > 0, `${tier} chest should reward >0 coins`);
    assert.ok(reward.xp > 0, `${tier} chest should reward >0 xp`);
  }
});

test('assertStudentBankSpendAllowed blocks frozen students and allows unfrozen students & staff', () => {
  const frozenNoReason = assertStudentBankSpendAllowed({ role: 'student', isBankFrozen: true, bankFrozenReason: '' });
  assert.equal(frozenNoReason.allowed, false);
  assert.match(frozenNoReason.message, /frozen/i);

  const frozenWithReason = assertStudentBankSpendAllowed({
    role: 'student',
    isBankFrozen: true,
    bankFrozenReason: 'Pending disciplinary review'
  });
  assert.equal(frozenWithReason.allowed, false);
  assert.match(frozenWithReason.message, /Pending disciplinary review/);

  const unfrozenStudent = assertStudentBankSpendAllowed({ role: 'student', isBankFrozen: false });
  assert.equal(unfrozenStudent.allowed, true);

  const mentorAccount = assertStudentBankSpendAllowed({ role: 'mentor', isBankFrozen: true });
  assert.equal(mentorAccount.allowed, true);
});

test('SR Bank CVV verification and Account/IFSC normalization enforce valid credentials', () => {
  const sender = { _id: '65f0a1b2c3d4e5f60718293a', name: 'K. Dinesh', rollNumber: '24HR1A3121', role: 'student' };
  const card = buildVirtualCardDetails(sender);
  assert.equal(card.ifsc, BANK_IFSC);
  assert.equal(normalizeAccountNumber(` ${card.accountNumber.toLowerCase()} `), card.accountNumber);
  assert.equal(normalizeIfscCode(' srbi0000108 '), BANK_IFSC);

  const okCvv = verifySenderCardCvv(sender, card.cvv);
  assert.equal(okCvv.valid, true);

  const wrongCvv = verifySenderCardCvv(sender, card.cvv === '999' ? '100' : '999');
  assert.equal(wrongCvv.valid, false);

  const malformedCvv = verifySenderCardCvv(sender, '12');
  assert.equal(malformedCvv.valid, false);
});

test('computeStudentTransferSrstBreakdown deducts 50% SRST tax for Mentor Bank and sends 50% net to recipient', () => {
  const even = computeStudentTransferSrstBreakdown(100);
  assert.equal(even.totalAmount, 100);
  assert.equal(even.netRecipientAmount, 50);
  assert.equal(even.srstTaxAmount, 50);
  assert.equal(even.taxRatePercent, 50);

  const odd = computeStudentTransferSrstBreakdown(101);
  assert.equal(odd.totalAmount, 101);
  assert.equal(odd.netRecipientAmount, 50);
  assert.equal(odd.srstTaxAmount, 51);
  assert.equal(odd.netRecipientAmount + odd.srstTaxAmount, 101);
});

test('buildBankFreezeUpdate builds freeze and unfreeze update docs consistently', () => {
  const fixedDate = new Date('2026-12-16T09:00:00.000Z');
  const frozenDoc = buildBankFreezeUpdate({
    action: 'freeze',
    reason: '  Auto-frozen on Disciplinary Panel entry  ',
    actorId: 'admin_1',
    now: fixedDate
  });
  assert.equal(frozenDoc.isBankFrozen, true);
  assert.equal(frozenDoc.bankFrozenReason, 'Auto-frozen on Disciplinary Panel entry');
  assert.equal(frozenDoc.bankFrozenAt, fixedDate);
  assert.equal(frozenDoc.bankFrozenBy, 'admin_1');

  const unfrozenDoc = buildBankFreezeUpdate({ action: 'unfreeze', actorId: 'admin_1', now: fixedDate });
  assert.equal(unfrozenDoc.isBankFrozen, false);
  assert.equal(unfrozenDoc.bankFrozenReason, '');
  assert.equal(unfrozenDoc.bankFrozenAt, null);
  assert.equal(unfrozenDoc.bankFrozenBy, null);
});

test('freezeStudentBankAccounts supports scope="all" for admin and mentor', async (t) => {
  const origUserFind = User.find;
  const origUserUpdateMany = User.updateMany;
  const origBatchFind = Batch.find;
  const origEnrollDistinct = Enrollment.distinct;
  t.after(() => {
    User.find = origUserFind;
    User.updateMany = origUserUpdateMany;
    Batch.find = origBatchFind;
    Enrollment.distinct = origEnrollDistinct;
  });

  const capturedFilters = [];
  const capturedUpdates = [];
  User.find = (filter) => {
    capturedFilters.push(filter);
    return {
      select: () => ({
        lean: async () => [{ _id: '65f0a1b2c3d4e5f60718293a' }, { _id: '65f0a1b2c3d4e5f60718293b' }]
      })
    };
  };
  User.updateMany = async (filter, update) => {
    capturedUpdates.push({ filter, update });
    return { modifiedCount: 2, matchedCount: 2 };
  };

  const makeRes = () => {
    const out = { statusCode: 200, body: null };
    out.status = (c) => {
      out.statusCode = c;
      return out;
    };
    out.json = (b) => {
      out.body = b;
      return out;
    };
    return out;
  };

  // Admin scope="all" targets all unfrozen students globally
  const adminRes = makeRes();
  await freezeStudentBankAccounts(
    {
      user: { _id: '65f0a1b2c3d4e5f607182999', role: 'admin' },
      body: { scope: 'all', action: 'freeze', reason: 'Auto-frozen on Disciplinary Panel entry' }
    },
    adminRes
  );
  assert.equal(adminRes.statusCode, 200);
  assert.equal(adminRes.body.updatedCount, 2);
  assert.deepEqual(capturedFilters[0], { role: 'student', isBankFrozen: { $ne: true } });

  // Mentor scope="all" restricts to mentor's assigned batches
  Batch.find = () => ({ select: () => ({ lean: async () => [{ _id: '65f0a1b2c3d4e5f607182888' }] }) });
  Enrollment.distinct = async () => ['65f0a1b2c3d4e5f60718293a'];

  const mentorRes = makeRes();
  await freezeStudentBankAccounts(
    {
      user: { _id: '65f0a1b2c3d4e5f607182777', role: 'mentor' },
      body: { scope: 'all', action: 'freeze', reason: 'Auto-frozen on Disciplinary Panel entry' }
    },
    mentorRes
  );
  assert.equal(mentorRes.statusCode, 200);
  assert.equal(capturedFilters[1].role, 'student');
  assert.deepEqual(capturedFilters[1]._id, { $in: ['65f0a1b2c3d4e5f60718293a'] });
});

test('disciplinary panel presence auto-freezes on enter and auto-unfreezes on leave or expired lease without touching manual freezes', async () => {
  const origUserFind = User.find;
  const origUserUpdateMany = User.updateMany;
  const origSessionDeleteMany = DisciplinaryPanelSession.deleteMany;
  const origSessionFindOneAndUpdate = DisciplinaryPanelSession.findOneAndUpdate;
  const origSessionDeleteOne = DisciplinaryPanelSession.deleteOne;
  const origSessionCountDocuments = DisciplinaryPanelSession.countDocuments;
  const origSessionExists = DisciplinaryPanelSession.exists;

  try {
    const activeSessions = new Set();
    let lastUnfreezeFilter = null;
    let freezeUpdatesCount = 0;

    DisciplinaryPanelSession.deleteMany = async () => ({ deletedCount: 0 });
    DisciplinaryPanelSession.findOneAndUpdate = async (filter) => {
      activeSessions.add(filter.sessionKey);
      return { sessionKey: filter.sessionKey };
    };
    DisciplinaryPanelSession.deleteOne = async (filter) => {
      activeSessions.delete(filter.sessionKey);
      return { deletedCount: 1 };
    };
    DisciplinaryPanelSession.countDocuments = async () => activeSessions.size;
    DisciplinaryPanelSession.exists = async () => (activeSessions.size > 0 ? { _id: 's1' } : null);

    let mockStudents = [
      { _id: 'stu1', role: 'student', isBankFrozen: false, bankFrozenReason: '' },
      { _id: 'stu2', role: 'student', isBankFrozen: true, bankFrozenReason: 'Manual hold' }
    ];

    User.find = (filter) => ({
      select: () => ({
        lean: async () => {
          if (filter.bankFrozenReason === AUTO_DISCIPLINARY_FREEZE_REASON) {
            return mockStudents.filter((s) => s.isBankFrozen && s.bankFrozenReason === AUTO_DISCIPLINARY_FREEZE_REASON);
          }
          return mockStudents.filter((s) => !s.isBankFrozen);
        }
      })
    });
    User.updateMany = async (filter, update) => {
      if (filter.bankFrozenReason === AUTO_DISCIPLINARY_FREEZE_REASON) {
        lastUnfreezeFilter = filter;
        let mod = 0;
        mockStudents = mockStudents.map((s) => {
          if (s.isBankFrozen && s.bankFrozenReason === AUTO_DISCIPLINARY_FREEZE_REASON) {
            mod += 1;
            return { ...s, ...update.$set };
          }
          return s;
        });
        return { modifiedCount: mod };
      }
      freezeUpdatesCount += 1;
      mockStudents = mockStudents.map((s) => (filter._id.$in.includes(s._id) ? { ...s, ...update.$set } : s));
      return { modifiedCount: filter._id.$in.length };
    };

    const makeRes = () => {
      const out = { statusCode: 200, body: null };
      out.status = (c) => {
        out.statusCode = c;
        return out;
      };
      out.json = (b) => {
        out.body = b;
        return out;
      };
      return out;
    };

    // 1. Admin enters Disciplinary -> auto-freezes stu1, keeps manual stu2 intact
    const enterRes = makeRes();
    await handleDisciplinaryPanelPresence(
      { user: { _id: 'adm1', role: 'admin' }, body: { action: 'enter', sessionId: 'sess_1' } },
      enterRes
    );
    assert.equal(enterRes.statusCode, 200);
    assert.equal(enterRes.body.updatedCount, 1);
    assert.equal(mockStudents[0].isBankFrozen, true);
    assert.equal(mockStudents[0].bankFrozenReason, AUTO_DISCIPLINARY_FREEZE_REASON);

    // 2. While session is active, reconcile keeps stu1 frozen
    await reconcileStaleDisciplinaryFreezes({ userDoc: mockStudents[0] });
    assert.equal(mockStudents[0].isBankFrozen, true);

    // 3. Heartbeat refreshes lease without redundant freeze update
    const hbRes = makeRes();
    await handleDisciplinaryPanelPresence(
      { user: { _id: 'adm1', role: 'admin' }, body: { action: 'heartbeat', sessionId: 'sess_1' } },
      hbRes
    );
    assert.equal(hbRes.statusCode, 200);
    assert.equal(freezeUpdatesCount, 1);

    // 4. Admin leaves Disciplinary -> auto-unfreezes stu1, preserves manual hold on stu2
    const leaveRes = makeRes();
    await handleDisciplinaryPanelPresence(
      { user: { _id: 'adm1', role: 'admin' }, body: { action: 'leave', sessionId: 'sess_1' } },
      leaveRes
    );
    assert.equal(leaveRes.statusCode, 200);
    assert.equal(leaveRes.body.unfrozenCount, 1);
    assert.equal(lastUnfreezeFilter.bankFrozenReason, AUTO_DISCIPLINARY_FREEZE_REASON);
    assert.equal(mockStudents[0].isBankFrozen, false);
    assert.equal(mockStudents[1].isBankFrozen, true);
    assert.equal(mockStudents[1].bankFrozenReason, 'Manual hold');

    // 5. Simulate abrupt crash (stale auto-frozen student while 0 active leases) -> reconcile clears it automatically
    const staleStudent = { _id: 'stu1', role: 'student', isBankFrozen: true, bankFrozenReason: AUTO_DISCIPLINARY_FREEZE_REASON };
    mockStudents[0] = staleStudent;
    await reconcileStaleDisciplinaryFreezes({ userDoc: staleStudent });
    assert.equal(staleStudent.isBankFrozen, false);
    assert.equal(staleStudent.bankFrozenReason, '');
  } finally {
    User.find = origUserFind;
    User.updateMany = origUserUpdateMany;
    DisciplinaryPanelSession.deleteMany = origSessionDeleteMany;
    DisciplinaryPanelSession.findOneAndUpdate = origSessionFindOneAndUpdate;
    DisciplinaryPanelSession.deleteOne = origSessionDeleteOne;
    DisciplinaryPanelSession.countDocuments = origSessionCountDocuments;
    DisciplinaryPanelSession.exists = origSessionExists;
  }
});

test('getStudentBankTransactions enforces studentId validation and mentor batch authorization', async () => {
  const mongoose = require('mongoose');
  const BankTransaction = require('../models/BankTransaction');
  const GamificationEvent = require('../models/GamificationEvent');

  const makeRes = () => {
    const out = { statusCode: 200, body: null };
    out.status = (c) => {
      out.statusCode = c;
      return out;
    };
    out.json = (b) => {
      out.body = b;
      return out;
    };
    return out;
  };

  // Invalid ObjectId -> 400
  const badRes = makeRes();
  await getStudentBankTransactions(
    { user: { _id: '65f0a1b2c3d4e5f607182999', role: 'admin' }, params: { studentId: 'invalid-id' }, query: {} },
    badRes
  );
  assert.equal(badRes.statusCode, 400);

  const origBatchFind = Batch.find;
  const origEnrollmentExists = Enrollment.exists;
  const origUserFindById = User.findById;
  const origBankTxFind = BankTransaction.find;
  const origBankTxAggregate = BankTransaction.aggregate;
  const origEventFind = GamificationEvent.find;
  const origSessionExists = DisciplinaryPanelSession.exists;

  try {
    const studentId = new mongoose.Types.ObjectId();
    const mentorId = new mongoose.Types.ObjectId();
    const batchId = new mongoose.Types.ObjectId();

    Batch.find = () => ({ select: () => ({ lean: async () => [{ _id: batchId }] }) });
    Enrollment.exists = async () => null; // Not in mentor's batch

    const unauthRes = makeRes();
    await getStudentBankTransactions(
      { user: { _id: mentorId, role: 'mentor' }, params: { studentId: String(studentId) }, query: {} },
      unauthRes
    );
    assert.equal(unauthRes.statusCode, 403);

    // Authorized mentor for batch -> returns student statement & virtual card
    Enrollment.exists = async () => ({ _id: new mongoose.Types.ObjectId() });
    DisciplinaryPanelSession.exists = async () => null;
    User.findById = () => ({
      select: () => ({
        lean: async () => ({
          _id: studentId,
          name: 'K. Dinesh',
          rollNumber: '24HR1A3121',
          role: 'student',
          coins: 500,
          bankVaultBalance: 100,
          league: 'Gold'
        })
      })
    });
    BankTransaction.find = () => ({
      sort: () => ({
        limit: () => ({
          lean: async () => [
            {
              _id: 'tx1',
              direction: 'credit',
              category: 'task_reward',
              amount: 300,
              balanceAfter: 500,
              description: 'Task graded bonus',
              createdAt: new Date('2026-12-18T00:10:00.000Z')
            }
          ]
        })
      })
    });
    BankTransaction.aggregate = async () => [
      { _id: { direction: 'credit', category: 'task_reward' }, total: 300, count: 1 }
    ];
    GamificationEvent.find = () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) });

    const okRes = makeRes();
    await getStudentBankTransactions(
      { user: { _id: mentorId, role: 'mentor' }, params: { studentId: String(studentId) }, query: {} },
      okRes
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.student.name, 'K. Dinesh');
    assert.equal(okRes.body.balances.wallet, 500);
    assert.equal(okRes.body.summary.totalCredited, 300);
    assert.equal(okRes.body.transactions.length, 1);
    assert.equal(okRes.body.transactions[0].description, 'Task graded bonus');
  } finally {
    Batch.find = origBatchFind;
    Enrollment.exists = origEnrollmentExists;
    User.findById = origUserFindById;
    BankTransaction.find = origBankTxFind;
    BankTransaction.aggregate = origBankTxAggregate;
    GamificationEvent.find = origEventFind;
    DisciplinaryPanelSession.exists = origSessionExists;
  }
});
