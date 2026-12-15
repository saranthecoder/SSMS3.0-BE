require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const User = require('../models/User');
const Batch = require('../models/Batch');
const Enrollment = require('../models/Enrollment');
const WarningCard = require('../models/WarningCard');
const WarningPoolDistribution = require('../models/WarningPoolDistribution');
const GamificationEvent = require('../models/GamificationEvent');
const BankTransaction = require('../models/BankTransaction');

/**
 * Idempotent ledger sync & coin reconciliation script:
 * 1. Sends all historical student Gamification Shop / Mystery Box purchases to the Admin Bank account.
 * 2. Records all historical Warning Card deductions (credits to issuing mentor) and
 *    Warning Pool Leaderboard distributions (debits from mentor + credits to Top 3 students).
 */
async function backfillBankLedger() {
  await connectDB();

  const adminUser = await User.findOne({ role: 'admin' }).sort({ createdAt: 1 });
  if (!adminUser) {
    throw new Error('No admin user found to receive Admin Bank shop revenue.');
  }

  const [batches, enrollments, existingRefs] = await Promise.all([
    Batch.find({}).select('_id batchName mentorId').lean(),
    Enrollment.find({ status: 'approved' }).select('studentId batchId').lean(),
    BankTransaction.distinct('referenceId', { referenceId: { $ne: '' } })
  ]);

  const refSet = new Set(existingRefs);
  const batchById = new Map(batches.map(b => [String(b._id), b]));
  const studentBatchMap = new Map();
  for (const enr of enrollments) {
    if (!studentBatchMap.has(String(enr.studentId))) {
      studentBatchMap.set(String(enr.studentId), enr.batchId);
    }
  }

  const mentorCoinDeltas = new Map();
  const docsToInsert = [];

  // ── 1. Backfill Warning Card Deductions ──
  const warnCards = await WarningCard.find({ coinsDeducted: { $gt: 0 } }).sort({ createdAt: 1 }).lean();
  const studentUsers = await User.find({ role: 'student' }).select('_id name rollNumber').lean();
  const userById = new Map(studentUsers.map(u => [String(u._id), u]));

  const oid = (v) => {
    if (!v) return null;
    if (v instanceof mongoose.Types.ObjectId) return v;
    return mongoose.Types.ObjectId.isValid(String(v)) ? new mongoose.Types.ObjectId(String(v)) : null;
  };

  // Repair any existing BankTransaction rows whose userId/counterpartyUserId/batchId were stored as plain strings
  const rawStringDocs = await BankTransaction.collection
    .find({ $or: [{ userId: { $type: 'string' } }, { counterpartyUserId: { $type: 'string' } }, { batchId: { $type: 'string' } }] })
    .toArray();
  if (rawStringDocs.length > 0) {
    const repairOps = rawStringDocs
      .map((doc) => {
        const setFields = {};
        if (typeof doc.userId === 'string' && oid(doc.userId)) setFields.userId = oid(doc.userId);
        if (typeof doc.counterpartyUserId === 'string' && oid(doc.counterpartyUserId)) setFields.counterpartyUserId = oid(doc.counterpartyUserId);
        if (typeof doc.batchId === 'string' && oid(doc.batchId)) setFields.batchId = oid(doc.batchId);
        return Object.keys(setFields).length > 0
          ? { updateOne: { filter: { _id: doc._id }, update: { $set: setFields } } }
          : null;
      })
      .filter(Boolean);
    if (repairOps.length > 0) {
      await BankTransaction.collection.bulkWrite(repairOps);
    }
  }

  for (const wc of warnCards) {
    const refMentor = `legacy-warn-mentor:${wc._id}`;
    const refStudent = `legacy-warn-student:${wc._id}`;
    const batch = batchById.get(String(wc.batchId));
    const targetMentorId = String(wc.issuedBy || batch?.mentorId || adminUser._id);
    const amount = Number(wc.coinsDeducted) || 0;
    if (amount <= 0) continue;

    if (!refSet.has(refMentor)) {
      mentorCoinDeltas.set(targetMentorId, (mentorCoinDeltas.get(targetMentorId) || 0) + amount);
      docsToInsert.push({
        userId: oid(targetMentorId),
        accountType: targetMentorId === String(adminUser._id) ? 'admin' : 'mentor',
        direction: 'credit',
        category: 'warning_penalty',
        amount,
        balanceAfter: null,
        counterpartyUserId: oid(wc.studentId),
        counterpartyName: `${wc.studentName}${wc.studentRollNumber ? ` (${wc.studentRollNumber})` : ''}`,
        batchId: oid(wc.batchId),
        referenceId: refMentor,
        description: `Warning Card #${wc.warningNumber || 1} penalty collected from ${wc.studentName}${wc.studentRollNumber ? ` (${wc.studentRollNumber})` : ''}`,
        createdAt: wc.createdAt,
        updatedAt: wc.createdAt
      });
    }

    if (!refSet.has(refStudent) && wc.studentId) {
      docsToInsert.push({
        userId: oid(wc.studentId),
        accountType: 'student',
        direction: 'debit',
        category: 'warning_penalty',
        amount,
        balanceAfter: wc.coinsAfter !== undefined ? Number(wc.coinsAfter) : null,
        counterpartyUserId: oid(targetMentorId),
        counterpartyName: `${wc.issuedByName || 'Mentor'} (Disciplinary Pool)`,
        batchId: oid(wc.batchId),
        referenceId: refStudent,
        description: `Warning Card #${wc.warningNumber || 1}: ${wc.reason || 'Disciplinary penalty'}`,
        createdAt: wc.createdAt,
        updatedAt: wc.createdAt
      });
    }
  }

  // ── 2. Backfill Warning Pool Distributions (Rewards Sent to Top 3 Students) ──
  const dists = await WarningPoolDistribution.find({}).sort({ createdAt: 1 }).lean();
  for (const dist of dists) {
    const batch = batchById.get(String(dist.batchId));
    const poolOwnerId = String(batch?.mentorId || dist.distributedBy || adminUser._id);
    const refPoolDebit = `legacy-dist-debit:${dist._id}`;
    const distTotal = Number(dist.totalDistributedCoins) || 0;

    if (!refSet.has(refPoolDebit) && distTotal > 0) {
      mentorCoinDeltas.set(poolOwnerId, (mentorCoinDeltas.get(poolOwnerId) || 0) - distTotal);
      docsToInsert.push({
        userId: oid(poolOwnerId),
        accountType: poolOwnerId === String(adminUser._id) ? 'admin' : 'mentor',
        direction: 'debit',
        category: 'pool_distribution',
        amount: distTotal,
        balanceAfter: null,
        counterpartyName: (dist.recipients || []).map(r => `${r.studentName} (#${r.rank})`).join(', '),
        batchId: oid(dist.batchId),
        referenceId: refPoolDebit,
        description: `Sent Disciplinary Pool Reward (${distTotal.toLocaleString()} Coins) to Top 3: ${(dist.recipients || []).map(r => `${r.studentName} +${r.coinsAwarded}`).join(', ')}`,
        createdAt: dist.createdAt,
        updatedAt: dist.createdAt
      });
    }

    for (const r of (dist.recipients || [])) {
      const refWin = `legacy-dist-win:${dist._id}:${r.studentId}`;
      const amt = Number(r.coinsAwarded) || 0;
      if (!refSet.has(refWin) && amt > 0 && r.studentId) {
        docsToInsert.push({
          userId: oid(r.studentId),
          accountType: 'student',
          direction: 'credit',
          category: 'pool_distribution',
          amount: amt,
          balanceAfter: r.coinsAfter !== undefined ? Number(r.coinsAfter) : null,
          counterpartyUserId: oid(dist.distributedBy || poolOwnerId),
          counterpartyName: `${dist.distributedByName || 'Mentor'} (Disciplinary Reward Pool)`,
          batchId: oid(dist.batchId),
          referenceId: refWin,
          description: `Leaderboard Rank #${r.rank} (${r.sharePercent}% of ${dist.batchName || 'Batch'} Warning Card Pool)`,
          createdAt: dist.createdAt,
          updatedAt: dist.createdAt
        });
      }
    }
  }

  // ── 3. Backfill Historical Gamification Shop / Chest / Spin Purchases -> Admin Bank ──
  const negEvents = await GamificationEvent.find({ coinsChange: { $lt: 0 } }).sort({ createdAt: 1 }).lean();
  let adminShopDelta = 0;

  for (const ev of negEvents) {
    const reason = String(ev.reason || '');
    // Skip peer-to-peer gifts and warning penalties (handled separately)
    if (/shared coins/i.test(reason) || ev.eventType === 'penalty') continue;

    const amt = Math.round(Math.abs(Number(ev.coinsChange) || 0));
    if (amt <= 0) continue;

    const st = userById.get(String(ev.userId));
    const sName = st?.name || 'Student';
    const sRoll = st?.rollNumber ? ` (${st.rollNumber})` : '';
    const bId = studentBatchMap.get(String(ev.userId)) || null;

    const refAdmin = `legacy-shop-admin:${ev._id}`;
    const refStudent = `legacy-shop-student:${ev._id}`;

    const studentCat = ev.eventType === 'item_purchased'
      ? 'shop_purchase'
      : /chest|box/i.test(reason)
        ? 'chest_purchase'
        : /spin/i.test(reason)
          ? 'spin_purchase'
          : 'shop_purchase';

    if (!refSet.has(refAdmin)) {
      adminShopDelta += amt;
      docsToInsert.push({
        userId: adminUser._id,
        accountType: 'admin',
        direction: 'credit',
        category: 'gamification_collection',
        amount: amt,
        balanceAfter: 0,
        counterpartyUserId: ev.userId,
        counterpartyName: `${sName}${sRoll}`,
        batchId: bId,
        referenceId: refAdmin,
        description: `Gamification Store: ${reason} — ${sName}${sRoll}`,
        createdAt: ev.createdAt,
        updatedAt: ev.createdAt
      });
    }

    if (!refSet.has(refStudent) && ev.userId) {
      docsToInsert.push({
        userId: oid(ev.userId),
        accountType: 'student',
        direction: 'debit',
        category: studentCat,
        amount: amt,
        balanceAfter: null,
        counterpartyUserId: oid(adminUser._id),
        counterpartyName: 'SR Bank Admin Treasury',
        batchId: oid(bId),
        referenceId: refStudent,
        description: reason || 'Gamification Purchase',
        createdAt: ev.createdAt,
        updatedAt: ev.createdAt
      });
    }
  }

  // ── 4. Backfill Historical Student Coin Credits (Ledger-only, zero balance mutation) ──
  const posEvents = await GamificationEvent.find({ coinsChange: { $gt: 0 } }).sort({ createdAt: 1 }).lean();
  for (const ev of posEvents) {
    const reason = String(ev.reason || '');
    const amt = Math.round(Number(ev.coinsChange) || 0);
    if (!ev.userId || amt <= 0) continue;
    // Skip Warning Pool distributions already handled by step 2 & treasury rewards already recorded directly
    if (/Warning Card Pool|SR Bank Treasury Reward/i.test(reason)) continue;

    const refCredit = `legacy-credit:${ev._id}`;
    if (refSet.has(refCredit)) continue;

    let creditCat = 'daily_reward';
    if (ev.eventType === 'chest_opened') creditCat = 'chest_reward';
    else if (ev.eventType === 'daily_spin') creditCat = 'spin_reward';
    else if (ev.eventType === 'mission_completed') creditCat = 'mission_reward';
    else if (/quiz/i.test(reason)) creditCat = 'quiz_reward';
    else if (/leetcode/i.test(reason)) creditCat = 'leetcode_reward';
    else if (/task|grade/i.test(reason)) creditCat = 'task_reward';

    const bId = studentBatchMap.get(String(ev.userId)) || null;
    docsToInsert.push({
      userId: oid(ev.userId),
      accountType: 'student',
      direction: 'credit',
      category: creditCat,
      amount: amt,
      balanceAfter: null,
      counterpartyName: 'SRSMS Academic & Rewards Credit',
      batchId: oid(bId),
      referenceId: refCredit,
      description: reason || 'Coin Reward Credit',
      createdAt: ev.createdAt,
      updatedAt: ev.createdAt
    });
  }

  if (docsToInsert.length > 0) {
    await BankTransaction.collection.insertMany(docsToInsert, { ordered: false });
  }

  // Reconcile Mentor net disciplinary balances & Admin Bank gamification balance
  if (adminShopDelta > 0) {
    const adminCurrent = await User.findByIdAndUpdate(
      adminUser._id,
      { $inc: { coins: adminShopDelta } },
      { returnDocument: 'after' }
    ).select('coins').lean();
    console.log(`✅ Credited Admin Bank (${adminUser.email}) with +${adminShopDelta.toLocaleString()} coins (Balance: ${(adminCurrent?.coins || 0).toLocaleString()})`);
  }

  for (const [mId, delta] of mentorCoinDeltas.entries()) {
    if (delta === 0) continue;
    const mDoc = await User.findById(mId).select('name email coins').lean();
    if (!mDoc) continue;
    const nextBal = Math.max(0, (Number(mDoc.coins) || 0) + delta);
    await User.findByIdAndUpdate(mId, { $set: { coins: nextBal } });
    console.log(`✅ Updated Mentor ${mDoc.name} (${mDoc.email}) disciplinary treasury by ${delta >= 0 ? '+' : ''}${delta.toLocaleString()} coins -> ${nextBal.toLocaleString()}`);
  }

  console.log(`✅ Backfilled ${docsToInsert.length} SR Bank ledger transactions.`);
  return { inserted: docsToInsert.length, adminShopDelta };
}

if (require.main === module) {
  backfillBankLedger()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ Backfill failed:', err);
      process.exit(1);
    });
}

module.exports = { backfillBankLedger };
