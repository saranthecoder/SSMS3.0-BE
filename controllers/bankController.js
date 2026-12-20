const mongoose = require('mongoose');
const User = require('../models/User');
const Batch = require('../models/Batch');
const Cluster = require('../models/Cluster');
const Enrollment = require('../models/Enrollment');
const BankTransaction = require('../models/BankTransaction');
const GamificationEvent = require('../models/GamificationEvent');
const DisciplinaryPanelSession = require('../models/DisciplinaryPanelSession');
const { invalidateUserCache } = require('../middleware/authMiddleware');
const socketHandlers = require('../sockets/socketHandlers');
const {
  BANK_IFSC,
  SRST_TAX_LABEL,
  AUTO_DISCIPLINARY_FREEZE_REASON,
  DISCIPLINARY_LEASE_TTL_MS,
  computeStudentTransferSrstBreakdown,
  buildVirtualCardDetails,
  resolveRecipientByBankAccount,
  verifySenderCardCvv,
  recordBankTransaction,
  depositCoinsToMentorAccount,
  buildBankFrozenMessage,
  assertStudentBankSpendAllowed,
  isAutoDisciplinaryFreeze,
  buildBankFreezeUpdate
} = require('../utils/bankHelper');

const mapLegacyEventToBankRow = (ev) => {
  const amt = Math.abs(Number(ev.coinsChange) || 0);
  const isCredit = (Number(ev.coinsChange) || 0) >= 0;
  let category = isCredit ? 'daily_reward' : 'shop_purchase';
  if (ev.eventType === 'item_purchased') category = 'shop_purchase';
  else if (ev.eventType === 'chest_opened') category = 'chest_reward';
  else if (ev.eventType === 'daily_spin') category = 'spin_reward';
  else if (ev.eventType === 'mission_completed') category = 'mission_reward';
  else if (ev.eventType === 'coins_spent' && /chest/i.test(ev.reason || '')) category = 'chest_purchase';
  else if (ev.eventType === 'coins_spent' && /shared coins/i.test(ev.reason || '')) category = 'peer_transfer';

  return {
    _id: ev._id,
    direction: isCredit ? 'credit' : 'debit',
    category,
    amount: amt,
    balanceAfter: null,
    counterpartyName: '',
    description: ev.reason || ev.eventType,
    createdAt: ev.createdAt,
    isLegacyEvent: true
  };
};

const emitBankFreezeUpdates = (targetIds, { isFreeze, reason = '', frozenAt = null }) => {
  if (!Array.isArray(targetIds) || targetIds.length === 0) return;
  try {
    const payload = {
      isBankFrozen: Boolean(isFreeze),
      bankFrozenReason: reason,
      bankFrozenAt: frozenAt
    };
    if (typeof socketHandlers.emitToUsers === 'function') {
      socketHandlers.emitToUsers(targetIds, 'bank-freeze-updated', payload);
    } else {
      for (const sid of targetIds) {
        socketHandlers.emitToUser(sid, 'bank-freeze-updated', payload);
      }
    }
  } catch {}
};

const clearAllAutoDisciplinaryFreezes = async () => {
  const autoFilter = {
    role: 'student',
    isBankFrozen: true,
    bankFrozenReason: AUTO_DISCIPLINARY_FREEZE_REASON
  };
  const staleDocs = await User.find(autoFilter).select('_id').lean();
  const staleIds = staleDocs.map((d) => String(d._id));
  if (staleIds.length === 0) return 0;

  const updateDoc = buildBankFreezeUpdate({ action: 'unfreeze' });
  const result = await User.updateMany(autoFilter, { $set: updateDoc });
  for (const sid of staleIds) {
    invalidateUserCache(sid);
  }
  emitBankFreezeUpdates(staleIds, { isFreeze: false, reason: '', frozenAt: null });
  return result.modifiedCount ?? staleIds.length;
};

/**
 * Self-healing guard: if a student (or list query) sees an "Auto-frozen on Disciplinary Panel entry"
 * lock while no Mentor/Admin currently holds an active Disciplinary Panel session, unfreeze immediately.
 * Never alters manual freezes set individually by a Mentor or Admin.
 */
const reconcileStaleDisciplinaryFreezes = async ({ userDoc = null, force = false } = {}) => {
  if (!force && userDoc && !isAutoDisciplinaryFreeze(userDoc)) {
    return userDoc;
  }

  const now = new Date();
  await DisciplinaryPanelSession.deleteMany({ expiresAt: { $lte: now } }).catch(() => {});
  const hasActiveSession = await DisciplinaryPanelSession.exists({ expiresAt: { $gt: now } });
  if (hasActiveSession) {
    return userDoc;
  }

  await clearAllAutoDisciplinaryFreezes();
  if (userDoc && isAutoDisciplinaryFreeze(userDoc)) {
    userDoc.isBankFrozen = false;
    userDoc.bankFrozenReason = '';
    userDoc.bankFrozenAt = null;
  }
  return userDoc;
};

const fetchStudentBankLedgerData = async ({ userId, limit = 100 }) => {
  const user = await User.findById(userId)
    .select('name rollNumber email role coins bankVaultBalance points level league equippedAvatar isBankFrozen bankFrozenReason bankFrozenAt')
    .lean();
  if (!user) return null;
  await reconcileStaleDisciplinaryFreezes({ userDoc: user });

  const safeLimit = Math.min(200, Math.max(10, parseInt(limit, 10) || 60));

  const [bankTxns, recentEvents, aggRows] = await Promise.all([
    BankTransaction.find({ userId: user._id }).sort({ createdAt: -1 }).limit(safeLimit).lean(),
    GamificationEvent.find({ userId: user._id, coinsChange: { $ne: 0 } }).sort({ createdAt: -1 }).limit(30).lean(),
    BankTransaction.aggregate([
      { $match: { userId: new mongoose.Types.ObjectId(user._id) } },
      {
        $group: {
          _id: { direction: '$direction', category: '$category' },
          total: { $sum: '$amount' },
          count: { $sum: 1 }
        }
      }
    ])
  ]);

  let totalCredited = 0;
  let totalDebited = 0;
  let totalGamificationSpent = 0;
  let totalPenalties = 0;
  let totalMentorCollections = 0;
  let totalMentorPenalties = 0;
  let totalBankTxnCount = 0;

  for (const row of aggRows) {
    const dir = row._id?.direction;
    const cat = row._id?.category;
    const val = Number(row.total) || 0;
    const cnt = Number(row.count) || 0;
    totalBankTxnCount += cnt;
    if (dir === 'credit') {
      totalCredited += val;
      if (cat === 'gamification_collection') totalMentorCollections += val;
      if (cat === 'warning_penalty') totalMentorPenalties += val;
    } else if (dir === 'debit') {
      totalDebited += val;
      if (['shop_purchase', 'chest_purchase', 'spin_purchase'].includes(cat)) totalGamificationSpent += val;
      if (cat === 'warning_penalty') totalPenalties += val;
    }
  }

  const legacyRows = bankTxns.length === 0
    ? recentEvents.filter(e => Math.abs(Number(e.coinsChange) || 0) > 0).map(mapLegacyEventToBankRow)
    : [];

  const transactions = [...bankTxns, ...legacyRows].slice(0, safeLimit);
  const walletBalance = Number(user.coins) || 0;
  const vaultBalance = Number(user.bankVaultBalance) || 0;

  return {
    user,
    card: buildVirtualCardDetails(user),
    freezeStatus: {
      isFrozen: Boolean(user.isBankFrozen),
      reason: user.bankFrozenReason || '',
      frozenAt: user.bankFrozenAt || null
    },
    balances: {
      wallet: walletBalance,
      vault: vaultBalance,
      total: walletBalance + vaultBalance
    },
    summary: {
      totalCredited,
      totalDebited,
      totalGamificationSpent,
      totalPenalties,
      totalMentorCollections,
      totalMentorPenalties,
      totalTransactions: totalBankTxnCount || transactions.length
    },
    transactions
  };
};

// @desc    Get SR Bank of India Virtual Card, Vault, and Transactions for logged-in user
// @route   GET /api/gamification/bank
// @access  Private
const getBankAccount = async (req, res) => {
  try {
    const ledger = await fetchStudentBankLedgerData({
      userId: req.user._id,
      limit: req.query.limit
    });
    if (!ledger) return res.status(404).json({ message: 'Account not found' });

    res.json({
      card: ledger.card,
      freezeStatus: ledger.freezeStatus,
      balances: ledger.balances,
      summary: ledger.summary,
      transactions: ledger.transactions,
      transferRecipients: []
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get a specific student's SR Bank statement & summary for Mentor/Admin inspection
// @route   GET /api/gamification/bank/student-transactions/:studentId
// @access  Private (Mentor/Admin)
const getStudentBankTransactions = async (req, res) => {
  try {
    const { studentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(studentId)) {
      return res.status(400).json({ message: 'Valid studentId is required.' });
    }

    if (req.user?.role !== 'admin') {
      const mentorBatches = await Batch.find({
        $or: [{ mentorId: req.user._id }, { mentors: req.user._id }]
      }).select('_id').lean();
      const mentorBatchIds = mentorBatches.map(b => b._id);
      const enrolledInMentorBatch = mentorBatchIds.length > 0
        ? await Enrollment.exists({
            studentId,
            batchId: { $in: mentorBatchIds },
            status: { $regex: /^approved$/i }
          })
        : null;
      if (!enrolledInMentorBatch) {
        return res.status(403).json({ message: 'Not authorized to view transactions for this student.' });
      }
    }

    const ledger = await fetchStudentBankLedgerData({
      userId: studentId,
      limit: req.query.limit || 150
    });
    if (!ledger || ledger.user?.role !== 'student') {
      return res.status(404).json({ message: 'Student SR Bank account not found.' });
    }

    res.json({
      student: {
        _id: ledger.user._id,
        name: ledger.user.name,
        rollNumber: ledger.user.rollNumber || '',
        email: ledger.user.email || '',
        equippedAvatar: ledger.user.equippedAvatar || '/logo.png'
      },
      card: ledger.card,
      freezeStatus: ledger.freezeStatus,
      balances: ledger.balances,
      summary: ledger.summary,
      transactions: ledger.transactions
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Move coins between SR Bank Wallet and Savings Vault
// @route   POST /api/gamification/bank/vault
// @access  Private
const manageVaultBalance = async (req, res) => {
  try {
    const { action, amount } = req.body || {};
    const numAmount = Math.floor(Number(amount));
    if (!['deposit', 'withdraw'].includes(action)) {
      return res.status(400).json({ message: 'Action must be "deposit" or "withdraw".' });
    }
    if (!Number.isFinite(numAmount) || numAmount <= 0) {
      return res.status(400).json({ message: 'Please enter a valid positive coin amount.' });
    }

    const actor = await User.findById(req.user._id).select('role isBankFrozen bankFrozenReason').lean();
    if (!actor) return res.status(404).json({ message: 'Account not found.' });
    await reconcileStaleDisciplinaryFreezes({ userDoc: actor });
    const freezeCheck = assertStudentBankSpendAllowed(actor);
    if (!freezeCheck.allowed) {
      return res.status(403).json({ message: freezeCheck.message, bankFrozen: true });
    }

    let updatedUser;
    if (action === 'deposit') {
      updatedUser = await User.findOneAndUpdate(
        { _id: req.user._id, coins: { $gte: numAmount }, ...(actor.role === 'student' ? { isBankFrozen: { $ne: true } } : {}) },
        { $inc: { coins: -numAmount, bankVaultBalance: numAmount } },
        { returnDocument: 'after' }
      ).select('name rollNumber role coins bankVaultBalance').lean();

      if (!updatedUser) {
        return res.status(400).json({ message: `Insufficient Wallet balance to deposit ${numAmount.toLocaleString()} coins into Vault.` });
      }
    } else {
      updatedUser = await User.findOneAndUpdate(
        { _id: req.user._id, bankVaultBalance: { $gte: numAmount }, ...(actor.role === 'student' ? { isBankFrozen: { $ne: true } } : {}) },
        { $inc: { coins: numAmount, bankVaultBalance: -numAmount } },
        { returnDocument: 'after' }
      ).select('name rollNumber role coins bankVaultBalance').lean();

      if (!updatedUser) {
        return res.status(400).json({ message: `Insufficient Savings Vault balance to withdraw ${numAmount.toLocaleString()} coins.` });
      }
    }

    const accountType = (updatedUser.role === 'mentor' || updatedUser.role === 'admin') ? 'mentor' : 'student';
    await recordBankTransaction({
      userId: updatedUser._id,
      accountType,
      direction: action === 'deposit' ? 'debit' : 'credit',
      category: action === 'deposit' ? 'vault_deposit' : 'vault_withdraw',
      amount: numAmount,
      balanceAfter: updatedUser.coins || 0,
      counterpartyName: 'SR Bank Savings Vault',
      description: action === 'deposit'
        ? `Transferred ${numAmount.toLocaleString()} Coins from Wallet to SR Savings Vault`
        : `Withdrew ${numAmount.toLocaleString()} Coins from SR Savings Vault to Wallet`
    });

    res.json({
      success: true,
      message: action === 'deposit'
        ? `Deposited ${numAmount.toLocaleString()} Coins into your SR Savings Vault.`
        : `Withdrew ${numAmount.toLocaleString()} Coins back into your Wallet.`,
      balances: {
        wallet: updatedUser.coins || 0,
        vault: updatedUser.bankVaultBalance || 0,
        total: (updatedUser.coins || 0) + (updatedUser.bankVaultBalance || 0)
      }
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Search students by Roll Number ONLY for SR Bank transfer
// @route   GET /api/gamification/bank/search-roll
// @access  Private
const searchStudentByRollNumber = async (req, res) => {
  try {
    const raw = String(req.query.rollNumber || req.query.q || '').trim();
    if (raw.length < 2) {
      return res.json([]);
    }
    const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const matches = await User.find({
      _id: { $ne: req.user._id },
      role: 'student',
      rollNumber: new RegExp(escaped, 'i')
    })
      .select('_id name rollNumber equippedAvatar league level')
      .sort({ rollNumber: 1 })
      .limit(8)
      .lean();

    res.json(matches.map(m => ({
      _id: m._id,
      name: m.name,
      rollNumber: m.rollNumber || '',
      avatar: m.equippedAvatar || '/logo.png',
      league: m.league || 'Bronze',
      level: m.level || 1
    })));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Verify a beneficiary SR Bank Account Number + IFSC Code before transferring coins
// @route   GET /api/gamification/bank/lookup-account
// @access  Private
const lookupBankAccount = async (req, res) => {
  try {
    const accountNumber = req.query.accountNumber || '';
    const ifscCode = req.query.ifscCode || req.query.ifsc || '';

    const resolved = await resolveRecipientByBankAccount({ accountNumber, ifscCode });
    if (!resolved.valid) {
      return res.status(resolved.status || 400).json({ message: resolved.message });
    }
    if (String(resolved.recipient._id) === String(req.user._id)) {
      return res.status(400).json({ message: 'You cannot transfer coins to your own SR Bank account.' });
    }

    const r = resolved.recipient;
    res.json({
      _id: r._id,
      name: r.name,
      rollNumber: r.rollNumber || '',
      avatar: r.equippedAvatar || '/logo.png',
      league: r.league || 'Bronze',
      level: r.level || 1,
      accountNumber: resolved.card.accountNumber,
      ifsc: resolved.card.ifsc,
      branch: resolved.card.branch
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Transfer coins from student SR Bank account to another student via Account No., IFSC Code & Card CVV
// @route   POST /api/gamification/bank/transfer
// @access  Private
const transferBankCoins = async (req, res) => {
  try {
    const { accountNumber, ifscCode, ifsc, cvv, amount, note } = req.body || {};
    const numAmount = Math.floor(Number(amount));
    if (!Number.isFinite(numAmount) || numAmount <= 0) {
      return res.status(400).json({ message: 'Please enter a valid positive coin amount.' });
    }

    const resolved = await resolveRecipientByBankAccount({
      accountNumber,
      ifscCode: ifscCode || ifsc
    });
    if (!resolved.valid) {
      return res.status(resolved.status || 400).json({ message: resolved.message });
    }

    const recipient = resolved.recipient;
    if (String(recipient._id) === String(req.user._id)) {
      return res.status(400).json({ message: 'You cannot transfer coins to your own account.' });
    }

    const senderDoc = await User.findById(req.user._id)
      .select('name rollNumber role league isBankFrozen bankFrozenReason coins')
      .lean();
    if (!senderDoc) {
      return res.status(404).json({ message: 'Sender account not found.' });
    }
    await reconcileStaleDisciplinaryFreezes({ userDoc: senderDoc });
    const freezeCheck = assertStudentBankSpendAllowed(senderDoc);
    if (!freezeCheck.allowed) {
      return res.status(403).json({ message: freezeCheck.message, bankFrozen: true });
    }

    const applySrst = senderDoc.role === 'student' && recipient.role === 'student';
    if (applySrst && numAmount < 2) {
      return res.status(400).json({ message: 'Minimum transfer amount is 2 Coins (after 50% SRST Service Tax, at least 1 Coin must reach the recipient).' });
    }

    const { netRecipientAmount, srstTaxAmount, taxRatePercent } = applySrst
      ? computeStudentTransferSrstBreakdown(numAmount)
      : { netRecipientAmount: numAmount, srstTaxAmount: 0, taxRatePercent: 0 };

    const cvvCheck = verifySenderCardCvv(senderDoc, cvv);
    if (!cvvCheck.valid) {
      return res.status(400).json({ message: cvvCheck.message });
    }

    // Atomic deduction on sender to prevent negative balance / double spend / race with account freeze
    const senderUpdated = await User.findOneAndUpdate(
      { _id: req.user._id, coins: { $gte: numAmount }, ...(senderDoc.role === 'student' ? { isBankFrozen: { $ne: true } } : {}) },
      { $inc: { coins: -numAmount } },
      { returnDocument: 'after' }
    ).select('name rollNumber role league coins bankVaultBalance');

    if (!senderUpdated) {
      const freshSender = await User.findById(req.user._id).select('role isBankFrozen bankFrozenReason').lean();
      if (freshSender?.role === 'student' && freshSender?.isBankFrozen) {
        return res.status(403).json({ message: buildBankFrozenMessage(freshSender), bankFrozen: true });
      }
      return res.status(400).json({ message: `Insufficient Account balance to transfer ${numAmount.toLocaleString()} coins.` });
    }

    const recipientUpdated = await User.findByIdAndUpdate(
      recipient._id,
      { $inc: { coins: netRecipientAmount } },
      { returnDocument: 'after' }
    ).select('name rollNumber role league coins');

    const senderCard = buildVirtualCardDetails(senderUpdated);
    const recCard = resolved.card;
    const cleanNote = String(note || '').trim();
    const refId = `neft-${Date.now().toString(36).toUpperCase()}`;
    const senderDesc = applySrst
      ? `NEFT Transfer to ${recipient.name} (A/C ${recCard.accountNumber} • ${BANK_IFSC}) — ${netRecipientAmount.toLocaleString()} net of ${numAmount.toLocaleString()} after 50% SRST${cleanNote ? ` — ${cleanNote}` : ''}`
      : `NEFT Transfer to ${recipient.name} (A/C ${recCard.accountNumber} • ${BANK_IFSC})${cleanNote ? ` — ${cleanNote}` : ''}`;
    const recDesc = applySrst
      ? `NEFT Credit from ${senderUpdated.name} (A/C ${senderCard.accountNumber} • ${BANK_IFSC}) — Net after 50% SRST on ${numAmount.toLocaleString()} Coins${cleanNote ? ` — ${cleanNote}` : ''}`
      : `NEFT Credit from ${senderUpdated.name} (A/C ${senderCard.accountNumber} • ${BANK_IFSC})${cleanNote ? ` — ${cleanNote}` : ''}`;

    const ledgerPromises = [
      recordBankTransaction({
        userId: senderUpdated._id,
        accountType: (senderUpdated.role === 'mentor' || senderUpdated.role === 'admin') ? 'mentor' : 'student',
        direction: 'debit',
        category: 'peer_transfer',
        amount: netRecipientAmount,
        balanceAfter: senderUpdated.coins || 0,
        counterpartyUserId: recipient._id,
        counterpartyName: `${recipient.name} (${recCard.accountNumber})`,
        referenceId: refId,
        description: senderDesc
      }),
      recordBankTransaction({
        userId: recipient._id,
        accountType: (recipient.role === 'mentor' || recipient.role === 'admin') ? 'mentor' : 'student',
        direction: 'credit',
        category: 'peer_transfer',
        amount: netRecipientAmount,
        balanceAfter: recipientUpdated?.coins || 0,
        counterpartyUserId: senderUpdated._id,
        counterpartyName: `${senderUpdated.name} (${senderCard.accountNumber})`,
        referenceId: refId,
        description: recDesc
      }),
      GamificationEvent.create([
        {
          userId: senderUpdated._id,
          eventType: 'coins_spent',
          coinsChange: -numAmount,
          reason: applySrst
            ? `${senderDesc} | ${SRST_TAX_LABEL}: -${srstTaxAmount.toLocaleString()} Coins to Mentor Bank`
            : senderDesc,
          metadata: {
            recipientId: recipient._id,
            accountNumber: recCard.accountNumber,
            ifscCode: BANK_IFSC,
            grossAmount: numAmount,
            netRecipientAmount,
            srstTaxAmount,
            srstRatePercent: taxRatePercent
          }
        },
        {
          userId: recipient._id,
          eventType: 'coins_gained',
          coinsChange: netRecipientAmount,
          reason: recDesc,
          metadata: {
            senderId: senderUpdated._id,
            accountNumber: senderCard.accountNumber,
            ifscCode: BANK_IFSC,
            grossAmount: numAmount,
            srstTaxAmount
          }
        }
      ])
    ];

    if (srstTaxAmount > 0) {
      ledgerPromises.push(
        depositCoinsToMentorAccount({
          studentUser: senderUpdated,
          amount: srstTaxAmount,
          studentCategory: 'service_tax',
          mentorCategory: 'service_tax',
          studentDescription: `${SRST_TAX_LABEL} on transfer of ${numAmount.toLocaleString()} Coins to ${recipient.name} (A/C ${recCard.accountNumber})`,
          mentorDescription: `${SRST_TAX_LABEL} from ${senderUpdated.name} (${senderUpdated.rollNumber || senderCard.accountNumber}) → ${recipient.name} (${numAmount.toLocaleString()} Coins transfer)`,
          referenceId: refId,
          recordStudentDebit: true
        })
      );
    }

    await Promise.all(ledgerPromises);

    try {
      socketHandlers.emitToUser(String(recipient._id), 'coins-received', {
        sender: {
          _id: senderUpdated._id,
          name: senderUpdated.name,
          rollNumber: senderUpdated.rollNumber || '',
          accountNumber: senderCard.accountNumber
        },
        amount: netRecipientAmount,
        grossAmount: numAmount,
        srstTaxAmount,
        newCoins: recipientUpdated?.coins || 0
      });
    } catch {}

    res.json({
      success: true,
      message: applySrst
        ? `Transferred ${netRecipientAmount.toLocaleString()} Coins to ${recipient.name} (A/C ${recCard.accountNumber}). ${srstTaxAmount.toLocaleString()} Coins deducted as 50% SRST (SR Service Tax) and deposited to Mentor Bank.`
        : `Transferred ${numAmount.toLocaleString()} Coins to ${recipient.name} (A/C ${recCard.accountNumber}).`,
      referenceId: refId,
      transferSummary: {
        grossAmount: numAmount,
        netRecipientAmount,
        srstTaxAmount,
        srstRatePercent: taxRatePercent
      },
      balances: {
        wallet: senderUpdated.coins || 0,
        vault: senderUpdated.bankVaultBalance || 0,
        total: (senderUpdated.coins || 0) + (senderUpdated.bankVaultBalance || 0)
      }
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get Mentor/Admin Treasury Account in SR Bank of India (Gamification collections + Warning Card penalties)
// @route   GET /api/gamification/bank/mentor-treasury
// @access  Private (Mentor/Admin)
const getMentorTreasury = async (req, res) => {
  try {
    const user = await User.findById(req.user._id)
      .select('name rollNumber email role coins bankVaultBalance points level league')
      .lean();
    if (!user) return res.status(404).json({ message: 'User not found' });

    const limit = Math.min(200, Math.max(10, parseInt(req.query.limit, 10) || 120));

    const isAdmin = user.role === 'admin';
    const scope = req.query.scope || (isAdmin ? 'all' : 'mine');

    const adminAccount = await User.findOne({ role: 'admin' })
      .sort({ createdAt: 1 })
      .select('_id name coins')
      .lean();

    let txnFilter;
    if (isAdmin && scope === 'all') {
      txnFilter = { accountType: { $in: ['mentor', 'admin'] } };
    } else if (scope === 'admin_bank' && adminAccount?._id) {
      txnFilter = { userId: adminAccount._id, accountType: 'admin' };
    } else {
      txnFilter = { userId: user._id };
    }

    const aggMatch =
      isAdmin && scope === 'all'
        ? { accountType: { $in: ['mentor', 'admin'] } }
        : scope === 'admin_bank' && adminAccount?._id
          ? { userId: new mongoose.Types.ObjectId(adminAccount._id), accountType: 'admin' }
          : { userId: new mongoose.Types.ObjectId(user._id) };

    const [transactions, breakdownAgg, adminShopAgg, managedBatches] = await Promise.all([
      BankTransaction.find(txnFilter)
        .populate('counterpartyUserId', 'name rollNumber equippedAvatar')
        .populate('batchId', 'batchName')
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean(),
      BankTransaction.aggregate([
        { $match: aggMatch },
        {
          $group: {
            _id: { direction: '$direction', category: '$category' },
            total: { $sum: '$amount' },
            count: { $sum: 1 }
          }
        }
      ]),
      BankTransaction.aggregate([
        { $match: { accountType: 'admin', category: 'gamification_collection', direction: 'credit' } },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }
      ]),
      Batch.find(
        isAdmin ? {} : { $or: [{ mentorId: user._id }, { mentors: user._id }] }
      ).select('batchName').lean()
    ]);

    let gamificationCollected = 0;
    let gamificationCount = 0;
    let penaltyCollected = 0;
    let penaltyCount = 0;
    let serviceTaxCollected = 0;
    let serviceTaxCount = 0;
    let rewardsDistributed = 0;
    let distributionCount = 0;
    let otherCredits = 0;
    let totalDebited = 0;

    for (const row of breakdownAgg) {
      const dir = row._id?.direction;
      const cat = row._id?.category;
      const val = Number(row.total) || 0;
      const cnt = Number(row.count) || 0;
      if (dir === 'credit') {
        if (cat === 'gamification_collection') {
          gamificationCollected += val;
          gamificationCount += cnt;
        } else if (cat === 'warning_penalty') {
          penaltyCollected += val;
          penaltyCount += cnt;
        } else if (cat === 'service_tax') {
          serviceTaxCollected += val;
          serviceTaxCount += cnt;
        } else {
          otherCredits += val;
        }
      } else {
        totalDebited += val;
        if (cat === 'pool_distribution') {
          rewardsDistributed += val;
          distributionCount += cnt;
        }
      }
    }

    const adminGamificationTotal = Number(adminShopAgg?.[0]?.total) || 0;
    const adminGamificationCount = Number(adminShopAgg?.[0]?.count) || 0;

    const activeAccountCoins =
      scope === 'admin_bank' && adminAccount
        ? Number(adminAccount.coins) || 0
        : Number(user.coins) || 0;

    res.json({
      card: buildVirtualCardDetails(scope === 'admin_bank' && adminAccount ? { ...user, ...adminAccount, role: 'admin' } : user),
      balances: {
        wallet: activeAccountCoins,
        vault: 0,
        total: activeAccountCoins
      },
      treasurySummary: {
        gamificationCollected: scope === 'mine' && !isAdmin ? adminGamificationTotal : gamificationCollected,
        gamificationCount: scope === 'mine' && !isAdmin ? adminGamificationCount : gamificationCount,
        adminBankBalance: Number(adminAccount?.coins) || 0,
        adminGamificationTotal,
        adminGamificationCount,
        penaltyCollected,
        penaltyCount,
        serviceTaxCollected,
        serviceTaxCount,
        rewardsDistributed,
        distributionCount,
        otherCredits,
        totalCollected: gamificationCollected + penaltyCollected + serviceTaxCollected + otherCredits,
        totalDebited
      },
      managedBatches,
      transactions
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    List students available for Mentor/Admin Treasury rewards transfer
// @route   GET /api/gamification/bank/treasury-students
// @access  Private (Mentor/Admin)
const getTreasuryStudents = async (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin';
    const { batchId } = req.query;

    await reconcileStaleDisciplinaryFreezes({ force: true });

    const batchQuery = isAdmin
      ? {}
      : { $or: [{ mentorId: req.user._id }, { mentors: req.user._id }] };
    const batches = await Batch.find(batchQuery).select('_id batchName').lean();
    const allowedIds = batches.map(b => String(b._id));

    let targetBatchIds = batches.map(b => b._id);
    if (batchId && batchId !== 'all') {
      if (!isAdmin && !allowedIds.includes(String(batchId))) {
        return res.status(403).json({ message: 'Not authorized to access this batch.' });
      }
      targetBatchIds = [batchId];
    }

    const enrollments = targetBatchIds.length > 0
      ? await Enrollment.find({ batchId: { $in: targetBatchIds }, status: { $regex: /^approved$/i } })
          .populate('studentId', 'name rollNumber equippedAvatar coins level league isBankFrozen bankFrozenReason bankFrozenAt')
          .populate('batchId', 'batchName')
          .populate('clusterId', 'name isDeleted')
          .lean()
      : [];

    const byStudent = new Map();
    for (const enr of enrollments) {
      const stu = enr.studentId;
      if (!stu || !stu._id) continue;
      const key = String(stu._id);
      if (byStudent.has(key)) continue;
      const cDoc = enr.clusterId && typeof enr.clusterId === 'object' && !enr.clusterId.isDeleted ? enr.clusterId : null;
      byStudent.set(key, {
        _id: stu._id,
        name: stu.name,
        rollNumber: stu.rollNumber || '',
        accountNumber: buildVirtualCardDetails(stu).accountNumber,
        avatar: stu.equippedAvatar || '/logo.png',
        coins: Number(stu.coins) || 0,
        level: stu.level || 1,
        league: stu.league || 'Bronze',
        isBankFrozen: Boolean(stu.isBankFrozen),
        bankFrozenReason: stu.bankFrozenReason || '',
        bankFrozenAt: stu.bankFrozenAt || null,
        batchId: enr.batchId?._id || null,
        batchName: enr.batchId?.batchName || '',
        clusterName: cDoc ? cDoc.name : (enr.clusterNameSnapshot || '')
      });
    }

    const students = Array.from(byStudent.values()).sort((a, b) =>
      String(a.name || '').localeCompare(String(b.name || ''))
    );
    res.json({ batches, students });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Send Reward Coins directly from Admin/Mentor SR Bank Treasury to selected students
// @route   POST /api/gamification/bank/send-rewards
// @access  Private (Mentor/Admin)
const sendTreasuryRewards = async (req, res) => {
  try {
    const { studentIds = [], amountPerStudent, reason = '', isSystemReward = false } = req.body || {};
    const uniqueIds = [...new Set((Array.isArray(studentIds) ? studentIds : []).map(String).filter(id => mongoose.Types.ObjectId.isValid(id)))];
    const perStudent = Math.floor(Number(amountPerStudent));

    if (uniqueIds.length === 0) {
      return res.status(400).json({ message: 'Please select at least one student to reward.' });
    }
    if (!Number.isFinite(perStudent) || perStudent <= 0) {
      return res.status(400).json({ message: 'Please enter a valid positive reward coin amount.' });
    }

    const totalRequired = uniqueIds.length * perStudent;
    let senderUpdated = null;
    let finalSenderCoins = 0;

    if (isSystemReward) {
      // Official Leaderboard / System Rewards: never deduct from Mentor/Admin balance
      senderUpdated = await User.findById(req.user._id).select('name role coins').lean();
      finalSenderCoins = senderUpdated?.coins ?? 0;
    } else {
      senderUpdated = await User.findOneAndUpdate(
        { _id: req.user._id, coins: { $gte: totalRequired } },
        { $inc: { coins: -totalRequired } },
        { returnDocument: 'after' }
      ).select('name role coins').lean();

      if (!senderUpdated) {
        return res.status(400).json({
          message: `Insufficient SR Bank Treasury balance. Need ${totalRequired.toLocaleString()} Coins for ${uniqueIds.length} student(s).`
        });
      }
      finalSenderCoins = senderUpdated.coins || 0;
    }

    const students = await User.find({ _id: { $in: uniqueIds }, role: 'student' })
      .select('_id name rollNumber coins')
      .lean();

    if (students.length === 0) {
      if (!isSystemReward) {
        await User.findByIdAndUpdate(req.user._id, { $inc: { coins: totalRequired } });
      }
      return res.status(404).json({ message: 'No matching student accounts found.' });
    }

    const actualTotalCost = students.length * perStudent;
    const unusedRefund = totalRequired - actualTotalCost;
    if (!isSystemReward && unusedRefund > 0) {
      const refunded = await User.findByIdAndUpdate(
        req.user._id,
        { $inc: { coins: unusedRefund } },
        { returnDocument: 'after' }
      ).select('coins').lean();
      finalSenderCoins = refunded?.coins ?? finalSenderCoins;
    }

    const cleanReason = String(reason || '').trim() || (isSystemReward ? 'Official Leaderboard Reward' : 'SR Bank Treasury Reward');
    const refId = isSystemReward ? `leaderboard-reward:${Date.now()}` : `treasury-reward:${Date.now()}`;
    const senderName = senderUpdated?.name || (senderUpdated?.role === 'admin' ? 'Admin' : 'Mentor');
    const accountType = senderUpdated?.role === 'admin' ? 'admin' : 'mentor';

    if (!isSystemReward) {
      const namesPreview = students.slice(0, 3).map(s => s.name).join(', ')
        + (students.length > 3 ? ` +${students.length - 3} more` : '');

      await recordBankTransaction({
        userId: req.user._id,
        accountType,
        direction: 'debit',
        category: 'pool_distribution',
        amount: actualTotalCost,
        balanceAfter: finalSenderCoins,
        referenceId: refId,
        counterpartyName: namesPreview,
        description: `Sent Treasury Reward (${perStudent.toLocaleString()} x ${students.length} students): ${cleanReason}`
      });
    }

    await Promise.all(
      students.map(async (stu) => {
        const updatedStu = await User.findByIdAndUpdate(
          stu._id,
          {
            $inc: { coins: perStudent },
            $push: {
              rewardHistory: {
                $each: [{
                  type: 'treasury_reward',
                  amount: perStudent,
                  reason: cleanReason,
                  date: new Date()
                }],
                $position: 0,
                $slice: 100
              }
            }
          },
          { returnDocument: 'after' }
        ).select('coins').lean();

        const nextBal = updatedStu?.coins ?? ((stu.coins || 0) + perStudent);

        await Promise.all([
          recordBankTransaction({
            userId: stu._id,
            accountType: 'student',
            direction: 'credit',
            category: isSystemReward ? 'leaderboard_dist' : 'pool_distribution',
            amount: perStudent,
            balanceAfter: nextBal,
            counterpartyUserId: req.user._id,
            counterpartyName: isSystemReward ? 'SRMS Official Leaderboard Reward' : `${senderName} (SR Bank Treasury)`,
            referenceId: `${refId}:${stu._id}`,
            description: isSystemReward ? cleanReason : `SR Bank Treasury Reward: ${cleanReason}`
          }),
          GamificationEvent.create({
            userId: stu._id,
            eventType: 'coins_earned',
            coinsChange: perStudent,
            reason: isSystemReward ? cleanReason : `SR Bank Treasury Reward: ${cleanReason}`,
            metadata: { awardedBy: req.user._id, awardedByName: senderName, isSystemReward: Boolean(isSystemReward) }
          })
        ]);

        try {
          socketHandlers.emitToUser(String(stu._id), 'coins-received', {
            sender: { _id: req.user._id, name: isSystemReward ? 'SRMS Rewards' : senderName },
            amount: perStudent,
            newCoins: nextBal,
            reason: isSystemReward ? cleanReason : `SR Bank Treasury Reward: ${cleanReason}`
          });
        } catch {}
      })
    );

    res.status(201).json({
      success: true,
      message: `Sent ${perStudent.toLocaleString()} Coins each to ${students.length} student(s) (Total: ${actualTotalCost.toLocaleString()} Coins).`,
      totalSent: actualTotalCost,
      recipientCount: students.length,
      senderBalance: finalSenderCoins
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Resolve student IDs authorized for bulk/explicit bank freeze actions.
 * When `isAllScope` is true, targets only accounts needing the freeze/unfreeze transition
 * so existing freeze reasons and timestamps on already-frozen students stay intact.
 */
const resolveAuthorizedFreezeTargets = async ({ reqUser, studentIds, isAllScope, batchId, isFreeze }) => {
  const isMentor = reqUser.role === 'mentor';
  let mentorBatchIds = [];

  if (isMentor) {
    const mentorBatches = await Batch.find({
      $or: [{ mentorId: reqUser._id }, { mentors: reqUser._id }]
    }).select('_id').lean();
    mentorBatchIds = mentorBatches.map(b => b._id);
  }

  if (!isAllScope) {
    const validIds = [...new Set(
      (Array.isArray(studentIds) ? studentIds : [])
        .map(String)
        .filter(id => mongoose.Types.ObjectId.isValid(id))
    )];
    if (validIds.length === 0) {
      return { status: 400, message: 'Please select at least one student.' };
    }
    if (!isMentor) {
      return { targetIds: validIds };
    }
    const enrolled = await Enrollment.find({
      batchId: { $in: mentorBatchIds },
      studentId: { $in: validIds },
      status: { $regex: /^approved$/i }
    }).select('studentId').lean();
    const enrolledSet = new Set(enrolled.map(e => String(e.studentId)));
    const allowedIds = validIds.filter(id => enrolledSet.has(id));
    if (allowedIds.length === 0) {
      return { status: 403, message: 'Not authorized to freeze/unfreeze accounts outside your assigned batches.' };
    }
    return { targetIds: allowedIds };
  }

  const hasValidBatchFilter = Boolean(batchId && batchId !== 'all' && mongoose.Types.ObjectId.isValid(String(batchId)));
  const studentFilter = {
    role: 'student',
    ...(isFreeze ? { isBankFrozen: { $ne: true } } : { isBankFrozen: true })
  };

  if (isMentor) {
    let targetBatchIds = mentorBatchIds;
    if (hasValidBatchFilter) {
      const requestedBatchStr = String(batchId);
      if (!mentorBatchIds.some(b => String(b) === requestedBatchStr)) {
        return { status: 403, message: 'Not authorized to freeze/unfreeze accounts outside your assigned batches.' };
      }
      targetBatchIds = [requestedBatchStr];
    }
    if (targetBatchIds.length === 0) {
      return { targetIds: [] };
    }
    const enrolledIds = await Enrollment.distinct('studentId', {
      batchId: { $in: targetBatchIds },
      status: { $regex: /^approved$/i }
    });
    if (!enrolledIds.length) return { targetIds: [] };
    studentFilter._id = { $in: enrolledIds };
  } else if (hasValidBatchFilter) {
    const enrolledIds = await Enrollment.distinct('studentId', {
      batchId: String(batchId),
      status: { $regex: /^approved$/i }
    });
    if (!enrolledIds.length) return { targetIds: [] };
    studentFilter._id = { $in: enrolledIds };
  }

  const studentsToUpdate = await User.find(studentFilter).select('_id').lean();
  return { targetIds: studentsToUpdate.map(s => String(s._id)) };
};

// @desc    Freeze or Unfreeze student SR Bank accounts (blocks spending/transfers until unfrozen)
// @route   POST /api/gamification/bank/freeze
// @access  Private (Mentor/Admin)
const freezeStudentBankAccounts = async (req, res) => {
  try {
    const { studentIds = [], action = 'freeze', reason = '', scope = '', freezeAll = false, batchId = '' } = req.body || {};
    if (!['freeze', 'unfreeze'].includes(action)) {
      return res.status(400).json({ message: 'Action must be "freeze" or "unfreeze".' });
    }

    const isFreeze = action === 'freeze';
    const isAllScope = scope === 'all' || freezeAll === true;

    const { status, message, targetIds } = await resolveAuthorizedFreezeTargets({
      reqUser: req.user,
      studentIds,
      isAllScope,
      batchId,
      isFreeze
    });

    if (status) {
      return res.status(status).json({ message });
    }

    const updateDoc = buildBankFreezeUpdate({
      action,
      reason,
      actorId: req.user._id,
      now: new Date()
    });

    if (targetIds.length === 0) {
      return res.json({
        success: true,
        action,
        scope: isAllScope ? 'all' : 'selected',
        updatedCount: 0,
        message: isFreeze
          ? 'All eligible student SR Bank accounts are already frozen.'
          : 'No frozen student SR Bank accounts found to unfreeze.'
      });
    }

    const result = await User.updateMany(
      { _id: { $in: targetIds }, role: 'student' },
      { $set: updateDoc }
    );

    for (const sid of targetIds) {
      invalidateUserCache(sid);
    }
    emitBankFreezeUpdates(targetIds, {
      isFreeze,
      reason: updateDoc.bankFrozenReason,
      frozenAt: updateDoc.bankFrozenAt
    });

    const updatedCount = result.modifiedCount ?? result.matchedCount ?? targetIds.length;
    res.json({
      success: true,
      action,
      scope: isAllScope ? 'all' : 'selected',
      updatedCount,
      message: isFreeze
        ? `Froze ${updatedCount} student SR Bank account(s). Spending & transfers are blocked until unfrozen.`
        : `Unfroze ${updatedCount} student SR Bank account(s). Students can now use their balance again.`
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Track Admin/Mentor presence in Disciplinary Panel so auto-freeze ONLY applies while panel is open
// @route   POST /api/gamification/bank/disciplinary-presence
// @access  Private (Mentor/Admin)
const handleDisciplinaryPanelPresence = async (req, res) => {
  try {
    const { action = 'enter', sessionId = '', batchId = '' } = req.body || {};
    if (!['enter', 'heartbeat', 'leave'].includes(action)) {
      return res.status(400).json({ message: 'Action must be "enter", "heartbeat", or "leave".' });
    }
    const sessionKey = String(sessionId || '').trim().slice(0, 120);
    if (!sessionKey) {
      return res.status(400).json({ message: 'sessionId is required.' });
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + DISCIPLINARY_LEASE_TTL_MS);
    await DisciplinaryPanelSession.deleteMany({ expiresAt: { $lte: now } }).catch(() => {});

    if (action === 'leave') {
      await DisciplinaryPanelSession.deleteOne({ sessionKey });
      const remainingActive = await DisciplinaryPanelSession.countDocuments({ expiresAt: { $gt: now } });
      let unfrozenCount = 0;
      if (remainingActive === 0) {
        unfrozenCount = await clearAllAutoDisciplinaryFreezes();
      }
      return res.json({
        success: true,
        action: 'leave',
        remainingActive,
        unfrozenCount
      });
    }

    await DisciplinaryPanelSession.findOneAndUpdate(
      { sessionKey },
      { $set: { sessionKey, staffId: req.user._id, expiresAt } },
      { upsert: true }
    );

    if (action === 'heartbeat') {
      return res.json({ success: true, action: 'heartbeat', expiresAt });
    }

    // action === 'enter': auto-freeze eligible unfrozen student accounts while Disciplinary Panel is open
    const { status, message, targetIds } = await resolveAuthorizedFreezeTargets({
      reqUser: req.user,
      studentIds: [],
      isAllScope: true,
      batchId,
      isFreeze: true
    });
    if (status) {
      return res.status(status).json({ message });
    }

    if (targetIds.length === 0) {
      return res.json({
        success: true,
        action: 'enter',
        updatedCount: 0,
        expiresAt
      });
    }

    const updateDoc = buildBankFreezeUpdate({
      action: 'freeze',
      reason: AUTO_DISCIPLINARY_FREEZE_REASON,
      actorId: req.user._id,
      now
    });
    const result = await User.updateMany(
      { _id: { $in: targetIds }, role: 'student' },
      { $set: updateDoc }
    );
    for (const sid of targetIds) {
      invalidateUserCache(sid);
    }
    emitBankFreezeUpdates(targetIds, {
      isFreeze: true,
      reason: updateDoc.bankFrozenReason,
      frozenAt: updateDoc.bankFrozenAt
    });

    return res.json({
      success: true,
      action: 'enter',
      updatedCount: result.modifiedCount ?? result.matchedCount ?? targetIds.length,
      expiresAt
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

module.exports = {
  getBankAccount,
  getStudentBankTransactions,
  manageVaultBalance,
  searchStudentByRollNumber,
  lookupBankAccount,
  transferBankCoins,
  getMentorTreasury,
  getTreasuryStudents,
  sendTreasuryRewards,
  freezeStudentBankAccounts,
  handleDisciplinaryPanelPresence,
  reconcileStaleDisciplinaryFreezes
};
