const mongoose = require('mongoose');
const User = require('../models/User');
const Batch = require('../models/Batch');
const Enrollment = require('../models/Enrollment');
const BankTransaction = require('../models/BankTransaction');
const socketHandlers = require('../sockets/socketHandlers');

const BANK_NAME = 'SR Bank of India';
const BANK_IFSC = 'SRBI0000108';
const BANK_BRANCH = 'SRSMS Digital Treasury Campus';
const SRST_TAX_RATE = 0.5;
const SRST_TAX_LABEL = 'SRST — SR Service Tax (50%)';

/**
 * Split a student-to-student coin transfer with 50% SRST (SR Service Tax).
 * Recipient receives 50% (floored for integers); remaining 50% (ceiled on odd amounts) goes to SRST in Mentor Bank.
 */
const computeStudentTransferSrstBreakdown = (amount) => {
  const totalAmount = Math.floor(Number(amount) || 0);
  if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
    return { totalAmount: 0, netRecipientAmount: 0, srstTaxAmount: 0, taxRatePercent: 50 };
  }
  const netRecipientAmount = Math.floor(totalAmount * (1 - SRST_TAX_RATE));
  const srstTaxAmount = totalAmount - netRecipientAmount;
  return {
    totalAmount,
    netRecipientAmount,
    srstTaxAmount,
    taxRatePercent: Math.round(SRST_TAX_RATE * 100)
  };
};

/**
 * Derive deterministic, unique SR Bank of India virtual debit card & account details
 * from a user's persistent MongoDB ID and roll number.
 * Uses the trailing 8 hex characters (MongoDB counter bytes) so same-batch users never collide.
 */
const buildVirtualCardDetails = (user = {}) => {
  const idHex = String(user._id || '000000000000000000000000').replace(/[^a-f0-9]/gi, '').padEnd(24, '0');
  const rollDigits = String(user.rollNumber || '').replace(/\D/g, '');
  const prefix4 = (rollDigits.slice(-4) || String(parseInt(idHex.slice(0, 6), 16) % 10000))
    .padStart(4, '0')
    .slice(-4);
  const tailNum = parseInt(idHex.slice(-8), 16) >>> 0;
  const tail6 = String(tailNum).padStart(6, '0').slice(-6);
  const accountNumber = `SRBI${prefix4}${tail6}`;

  const midDigits = String(parseInt(idHex.slice(8, 16), 16) >>> 0).padStart(6, '0').slice(-6);
  const raw12 = `${midDigits}${tail6}`.replace(/\D/g, '').padEnd(12, '7').slice(0, 12);
  const fullCardNumber = `4539 ${raw12.slice(0, 4)} ${raw12.slice(4, 8)} ${raw12.slice(8, 12)}`;
  const maskedCardNumber = `4539 •••• •••• ${raw12.slice(8, 12)}`;
  const cvv = String(((parseInt(idHex.slice(0, 6), 16) || 321) % 899) + 100);

  return {
    bankName: BANK_NAME,
    ifsc: BANK_IFSC,
    branch: BANK_BRANCH,
    accountNumber,
    fullCardNumber,
    maskedCardNumber,
    last4: raw12.slice(8, 12),
    validThru: '12/29',
    cvv,
    holderName: user.name || 'SRSMS Member',
    rollNumber: user.rollNumber || '',
    accountType: (user.role === 'mentor' || user.role === 'admin') ? 'Mentor Treasury Account' : 'Student Rewards Account',
    tier: (user.role === 'mentor' || user.role === 'admin') ? 'TREASURY PLATINUM' : `${String(user.league || 'Bronze').toUpperCase()} REWARDS`
  };
};

const normalizeAccountNumber = (val = '') => String(val || '').replace(/\s+/g, '').toUpperCase();
const normalizeIfscCode = (val = '') => String(val || '').replace(/\s+/g, '').toUpperCase();

/**
 * Resolve a recipient student user strictly by SR Bank Account Number & IFSC Code.
 */
const resolveRecipientByBankAccount = async ({ accountNumber, ifscCode }) => {
  const cleanAcct = normalizeAccountNumber(accountNumber);
  const cleanIfsc = normalizeIfscCode(ifscCode);

  if (!/^SRBI\d{10}$/.test(cleanAcct)) {
    return { valid: false, status: 400, message: 'Invalid Account Number. Expected format: SRBI followed by 10 digits (e.g., SRBI3121143389).' };
  }
  if (cleanIfsc !== BANK_IFSC) {
    return { valid: false, status: 400, message: `Invalid IFSC Code. Use "${BANK_IFSC}" for SR Bank of India.` };
  }

  const candidates = await User.find({ role: 'student' })
    .select('_id name rollNumber role coins equippedAvatar league level')
    .lean();

  const match = candidates.find((u) => buildVirtualCardDetails(u).accountNumber === cleanAcct);
  if (!match) {
    return { valid: false, status: 404, message: `No SR Bank student account found for Account No. ${cleanAcct}.` };
  }

  return { valid: true, recipient: match, card: buildVirtualCardDetails(match) };
};

/**
 * Validate sender Card CVV before authorizing any outgoing bank transfer.
 */
const verifySenderCardCvv = (senderUser, providedCvv) => {
  const expected = buildVirtualCardDetails(senderUser).cvv;
  const clean = String(providedCvv || '').trim();
  if (!/^\d{3}$/.test(clean)) {
    return { valid: false, message: 'Please enter your valid 3-digit Card CVV to authorize this transfer.' };
  }
  if (clean !== expected) {
    return { valid: false, message: 'Incorrect Card CVV. Reveal your CVV on your Virtual Card and try again.' };
  }
  return { valid: true };
};

const toObjectId = (val) => {
  if (!val) return null;
  if (val instanceof mongoose.Types.ObjectId) return val;
  return mongoose.Types.ObjectId.isValid(String(val)) ? new mongoose.Types.ObjectId(String(val)) : null;
};

/**
 * Best-effort transaction insert for SR Bank of India ledger.
 */
const recordBankTransaction = async ({
  userId,
  accountType = 'student',
  direction,
  category,
  amount,
  balanceAfter = 0,
  counterpartyUserId = null,
  counterpartyName = '',
  batchId = null,
  referenceId = '',
  description
}) => {
  const numAmount = Math.max(0, Number(amount) || 0);
  if (!userId || numAmount <= 0) return null;
  try {
    return await BankTransaction.create({
      userId,
      accountType,
      direction,
      category,
      amount: numAmount,
      balanceAfter: Math.max(0, Number(balanceAfter) || 0),
      counterpartyUserId: counterpartyUserId || null,
      counterpartyName: counterpartyName || '',
      batchId: batchId || null,
      referenceId: referenceId ? String(referenceId) : '',
      description: String(description || 'Bank transaction').slice(0, 300)
    });
  } catch (err) {
    console.warn('[SR Bank] Failed to record bank transaction:', err.message);
    return null;
  }
};

/**
 * Resolves the primary mentor responsible for a student's active batch.
 * Used when routing Gamification store collections or Warning Card penalties into Mentor Treasury.
 */
const resolveTargetMentorForStudent = async ({ studentId, batchId = null, preferredMentorUser = null } = {}) => {
  try {
    let targetBatchId = batchId;
    if (!targetBatchId && studentId) {
      const enr = await Enrollment.findOne({ studentId, status: 'approved' }).select('batchId').lean();
      if (enr?.batchId) targetBatchId = enr.batchId;
    }

    if (targetBatchId) {
      const batch = await Batch.findById(targetBatchId).select('mentorId mentors batchName').lean();
      if (batch?.mentorId) {
        return { mentorId: batch.mentorId, batchId: batch._id, batchName: batch.batchName || '' };
      }
      if (Array.isArray(batch?.mentors) && batch.mentors.length > 0) {
        return { mentorId: batch.mentors[0], batchId: batch._id, batchName: batch.batchName || '' };
      }
    }

    if (preferredMentorUser?._id) {
      return { mentorId: preferredMentorUser._id, batchId: targetBatchId || null, batchName: '' };
    }

    const fallbackMentor = await User.findOne({ role: { $in: ['mentor', 'admin'] } })
      .sort({ role: -1, createdAt: 1 })
      .select('_id')
      .lean();
    return {
      mentorId: fallbackMentor?._id || null,
      batchId: targetBatchId || null,
      batchName: ''
    };
  } catch (err) {
    console.warn('[SR Bank] Mentor lookup warning:', err.message);
    return { mentorId: preferredMentorUser?._id || null, batchId: batchId || null, batchName: '' };
  }
};

/**
 * Resolves the primary Admin Bank account (receives all Gamification Shop / Mystery Box / Spin Ticket revenue).
 */
const resolveAdminBankAccount = async () => {
  try {
    const admin = await User.findOne({ role: 'admin' })
      .sort({ createdAt: 1 })
      .select('_id name role coins')
      .lean();
    return admin || null;
  } catch (err) {
    console.warn('[SR Bank] Admin bank lookup warning:', err.message);
    return null;
  }
};

/**
 * Deposits student-spent Gamification Store, Mystery Box, or Spin Ticket coins directly into the Admin Bank account.
 */
const depositCoinsToAdminBank = async ({
  studentUser,
  batchId = null,
  amount,
  studentCategory = 'shop_purchase',
  studentDescription,
  adminDescription,
  referenceId = '',
  recordStudentDebit = true
}) => {
  const numAmount = Math.max(0, Number(amount) || 0);
  if (numAmount <= 0 || !studentUser?._id) return { deposited: 0, adminId: null };

  let resolvedBatchId = batchId;
  if (!resolvedBatchId) {
    const enr = await Enrollment.findOne({ studentId: studentUser._id, status: 'approved' }).select('batchId').lean();
    if (enr?.batchId) resolvedBatchId = enr.batchId;
  }

  const adminAcct = await resolveAdminBankAccount();
  let updatedAdmin = null;
  if (adminAcct && String(adminAcct._id) !== String(studentUser._id)) {
    updatedAdmin = await User.findByIdAndUpdate(
      adminAcct._id,
      {
        $inc: { coins: numAmount },
        $push: {
          rewardHistory: {
            $each: [{
              type: 'gamification_deposit',
              amount: numAmount,
              reason: adminDescription || `Shop purchase by ${studentUser.name}`,
              date: new Date()
            }],
            $position: 0,
            $slice: 100
          }
        }
      },
      { returnDocument: 'after' }
    ).select('_id name coins').lean();
  }

  const tasks = [];
  if (recordStudentDebit) {
    tasks.push(recordBankTransaction({
      userId: studentUser._id,
      accountType: 'student',
      direction: 'debit',
      category: studentCategory,
      amount: numAmount,
      balanceAfter: studentUser.coins || 0,
      counterpartyUserId: updatedAdmin?._id || adminAcct?._id || null,
      counterpartyName: 'SR Bank Admin Treasury',
      batchId: resolvedBatchId || null,
      referenceId,
      description: studentDescription
    }));
  }

  if (updatedAdmin) {
    tasks.push(recordBankTransaction({
      userId: updatedAdmin._id,
      accountType: 'admin',
      direction: 'credit',
      category: 'gamification_collection',
      amount: numAmount,
      balanceAfter: updatedAdmin.coins || 0,
      counterpartyUserId: studentUser._id,
      counterpartyName: `${studentUser.name}${studentUser.rollNumber ? ` (${studentUser.rollNumber})` : ''}`,
      batchId: resolvedBatchId || null,
      referenceId,
      description: adminDescription
    }));
  }

  await Promise.all(tasks);

  if (updatedAdmin) {
    try {
      socketHandlers.emitToUser(String(updatedAdmin._id), 'coins-received', {
        amount: numAmount,
        newCoins: updatedAdmin.coins,
        reason: adminDescription
      });
    } catch {}
  }

  return {
    deposited: updatedAdmin ? numAmount : 0,
    adminId: updatedAdmin?._id || adminAcct?._id || null,
    adminBalance: updatedAdmin?.coins ?? null
  };
};

/**
 * Deposits student-spent Gamification coins or Warning Card penalties directly into the Mentor's account
 * and writes matching Student debit + Mentor credit SR Bank of India transactions.
 */
const depositCoinsToMentorAccount = async ({
  studentUser,
  mentorId = null,
  preferredMentorUser = null,
  batchId = null,
  amount,
  studentCategory,
  mentorCategory,
  studentDescription,
  mentorDescription,
  referenceId = '',
  recordStudentDebit = true
}) => {
  const numAmount = Math.max(0, Number(amount) || 0);
  if (numAmount <= 0 || !studentUser?._id) return { deposited: 0, mentorId: null };

  let resolvedMentorId = mentorId;
  let resolvedBatchId = batchId;
  if (!resolvedMentorId) {
    const resolved = await resolveTargetMentorForStudent({
      studentId: studentUser._id,
      batchId,
      preferredMentorUser
    });
    resolvedMentorId = resolved.mentorId;
    resolvedBatchId = resolved.batchId || resolvedBatchId;
  }

  let updatedMentor = null;
  if (resolvedMentorId && String(resolvedMentorId) !== String(studentUser._id)) {
    updatedMentor = await User.findByIdAndUpdate(
      resolvedMentorId,
      {
        $inc: { coins: numAmount },
        $push: {
          rewardHistory: {
            $each: [{
              type: mentorCategory === 'warning_penalty'
                ? 'penalty_deposit'
                : mentorCategory === 'service_tax'
                  ? 'service_tax_deposit'
                  : 'gamification_deposit',
              amount: numAmount,
              reason: mentorDescription || `Deposit from ${studentUser.name}`,
              date: new Date()
            }],
            $position: 0,
            $slice: 100
          }
        }
      },
      { returnDocument: 'after' }
    ).select('_id name coins').lean();
  }

  const tasks = [];
  if (recordStudentDebit) {
    tasks.push(recordBankTransaction({
      userId: studentUser._id,
      accountType: 'student',
      direction: 'debit',
      category: studentCategory,
      amount: numAmount,
      balanceAfter: studentUser.coins || 0,
      counterpartyUserId: updatedMentor?._id || resolvedMentorId || null,
      counterpartyName: updatedMentor?.name ? `${updatedMentor.name} (Mentor Treasury)` : 'Mentor Treasury',
      batchId: resolvedBatchId || null,
      referenceId,
      description: studentDescription
    }));
  }

  if (updatedMentor) {
    tasks.push(recordBankTransaction({
      userId: updatedMentor._id,
      accountType: 'mentor',
      direction: 'credit',
      category: mentorCategory,
      amount: numAmount,
      balanceAfter: updatedMentor.coins || 0,
      counterpartyUserId: studentUser._id,
      counterpartyName: `${studentUser.name}${studentUser.rollNumber ? ` (${studentUser.rollNumber})` : ''}`,
      batchId: resolvedBatchId || null,
      referenceId,
      description: mentorDescription
    }));
  }

  await Promise.all(tasks);

  if (updatedMentor) {
    try {
      socketHandlers.emitToUser(String(updatedMentor._id), 'coins-received', {
        amount: numAmount,
        newCoins: updatedMentor.coins,
        reason: mentorDescription
      });
    } catch {}
  }

  return {
    deposited: updatedMentor ? numAmount : 0,
    mentorId: updatedMentor?._id || resolvedMentorId || null,
    mentorBalance: updatedMentor?.coins ?? null
  };
};

/**
 * Checks whether a student's SR Bank account is frozen from spending/transferring coins.
 */
const buildBankFrozenMessage = (user) => {
  const reason = String(user?.bankFrozenReason || '').trim();
  return reason
    ? `Your SR Bank account is frozen (${reason}). You cannot spend or transfer coins until your account is unfrozen by your Mentor/Admin.`
    : 'Your SR Bank account is frozen. You cannot spend or transfer coins until your account is unfrozen by your Mentor/Admin.';
};

const assertStudentBankSpendAllowed = (user) => {
  if (!user || user.role !== 'student') {
    return { allowed: true, message: '' };
  }
  if (user.isBankFrozen) {
    return { allowed: false, message: buildBankFrozenMessage(user) };
  }
  return { allowed: true, message: '' };
};

const AUTO_DISCIPLINARY_FREEZE_REASON = 'Auto-frozen on Disciplinary Panel entry';
const DISCIPLINARY_LEASE_TTL_MS = 45000;

const isAutoDisciplinaryFreeze = (user) =>
  Boolean(
    user &&
    user.role === 'student' &&
    user.isBankFrozen &&
    String(user.bankFrozenReason || '').trim() === AUTO_DISCIPLINARY_FREEZE_REASON
  );

const buildBankFreezeUpdate = ({ action = 'freeze', reason = '', actorId = null, now = new Date() } = {}) => {
  const isFreeze = action === 'freeze';
  const cleanReason = String(reason || '').trim();
  if (!isFreeze) {
    return {
      isBankFrozen: false,
      bankFrozenReason: '',
      bankFrozenAt: null,
      bankFrozenBy: null
    };
  }
  return {
    isBankFrozen: true,
    bankFrozenReason: cleanReason || 'Frozen by Mentor/Admin',
    bankFrozenAt: now,
    bankFrozenBy: actorId || null
  };
};

module.exports = {
  BANK_NAME,
  BANK_IFSC,
  BANK_BRANCH,
  SRST_TAX_RATE,
  SRST_TAX_LABEL,
  AUTO_DISCIPLINARY_FREEZE_REASON,
  DISCIPLINARY_LEASE_TTL_MS,
  computeStudentTransferSrstBreakdown,
  buildVirtualCardDetails,
  normalizeAccountNumber,
  normalizeIfscCode,
  resolveRecipientByBankAccount,
  verifySenderCardCvv,
  toObjectId,
  recordBankTransaction,
  resolveTargetMentorForStudent,
  resolveAdminBankAccount,
  depositCoinsToAdminBank,
  depositCoinsToMentorAccount,
  buildBankFrozenMessage,
  assertStudentBankSpendAllowed,
  isAutoDisciplinaryFreeze,
  buildBankFreezeUpdate
};
