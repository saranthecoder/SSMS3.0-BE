const User = require('../models/User');
const GamificationEvent = require('../models/GamificationEvent');
const { depositCoinsToAdminBank } = require('./bankHelper');

const SRST_SLAB_AMOUNT = 500000; // 5 lakh
const SRST_TAX_RATE = 0.1; // 10%
const SRST_TAX_PER_SLAB = Math.round(SRST_SLAB_AMOUNT * SRST_TAX_RATE); // 50,000 per 5 lakh slab

const getISTDateKey = (date = new Date()) => (
  date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
);

const getISTHourMinute = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return { hour, minute };
};

/**
 * Computes 10% SRST (SaRu Service Tax) for every full 5 lakh slab in a student's balance.
 * Example: 5,00,000 -> 1 slab -> 50,000 tax; 10,00,000 -> 2 slabs -> 1,00,000 tax; 8,50,000 -> 1 slab -> 50,000 tax.
 */
const computeDailySrst = (balance = 0) => {
  const previousBalance = Math.max(0, Math.floor(Number(balance) || 0));
  const slabs = Math.floor(previousBalance / SRST_SLAB_AMOUNT);
  const taxAmount = slabs * SRST_TAX_PER_SLAB;
  const newBalance = Math.max(0, previousBalance - taxAmount);
  return { previousBalance, slabs, taxAmount, newBalance };
};

/**
 * Runs daily at 10:00 AM IST (with idempotent catch-up via lastDailySrstDateKey).
 * Atomically deducts SRST from each eligible student (>= 5,00,000 Coins),
 * credits Mentor/Admin SR Bank Treasury, stores a pending popup, and notifies online students.
 */
const processDailySrstCollection = async ({ now = new Date(), force = false } = {}) => {
  const { hour } = getISTHourMinute(now);
  if (!force && hour < 10) {
    return { skipped: true, reason: 'before_10am_ist', dateKey: getISTDateKey(now), processedCount: 0, totalCollected: 0 };
  }

  const dateKey = getISTDateKey(now);
  const candidates = await User.find({
    role: 'student',
    coins: { $gte: SRST_SLAB_AMOUNT },
    lastDailySrstDateKey: { $ne: dateKey }
  })
    .select('_id name rollNumber coins lastDailySrstDateKey')
    .lean();

  if (candidates.length === 0) {
    return { skipped: false, dateKey, processedCount: 0, totalCollected: 0, results: [] };
  }

  let socketHandlers = null;
  try {
    socketHandlers = require('../sockets/socketHandlers');
  } catch {
    socketHandlers = null;
  }

  let processedCount = 0;
  let totalCollected = 0;
  const results = [];

  for (const stu of candidates) {
    const calc = computeDailySrst(stu.coins);
    if (calc.taxAmount <= 0 || calc.slabs <= 0) continue;

    const popupPayload = {
      dateKey,
      previousBalance: calc.previousBalance,
      slabs: calc.slabs,
      taxAmount: calc.taxAmount,
      newBalance: calc.newBalance,
      chargedAt: now,
      seen: false
    };

    const updated = await User.findOneAndUpdate(
      {
        _id: stu._id,
        role: 'student',
        coins: { $gte: calc.taxAmount },
        lastDailySrstDateKey: { $ne: dateKey }
      },
      {
        $inc: { coins: -calc.taxAmount },
        $set: {
          lastDailySrstDateKey: dateKey,
          pendingSrstPopup: popupPayload
        },
        $push: {
          rewardHistory: {
            $each: [{
              type: 'srst_tax',
              amount: -calc.taxAmount,
              reason: `Daily 10 AM SRST (${calc.slabs} × 5L slab @ 10%) auto-paid to Mentor`,
              date: now
            }],
            $position: 0,
            $slice: 100
          }
        }
      },
      { returnDocument: 'after' }
    ).select('_id name rollNumber coins').lean();

    if (!updated) continue;

    const actualNewBalance = Number(updated.coins || 0);
    const actualPopup = { ...popupPayload, newBalance: actualNewBalance };

    await Promise.all([
      depositCoinsToAdminBank({
        studentUser: { ...stu, coins: actualNewBalance },
        amount: calc.taxAmount,
        studentCategory: 'srst_tax',
        studentDescription: `Daily 10 AM SRST — SaRu Service Tax (${calc.slabs} × 5L slab @ 10%) auto-paid to Mentor`,
        adminDescription: `Daily SRST (10% × ${calc.slabs} slab) collected from ${stu.name}${stu.rollNumber ? ` (${stu.rollNumber})` : ''}`,
        referenceId: `SRST-${dateKey}-${stu._id}`,
        recordStudentDebit: true
      }),
      GamificationEvent.create({
        userId: stu._id,
        eventType: 'coins_spent',
        coinsChange: -calc.taxAmount,
        reason: `Daily 10 AM SRST (${calc.slabs} × 5L slab @ 10%)`,
        metadata: { dateKey, slabs: calc.slabs, previousBalance: calc.previousBalance, newBalance: actualNewBalance }
      })
    ]);

    if (socketHandlers?.emitToUser) {
      socketHandlers.emitToUser(String(stu._id), 'daily-srst-deducted', actualPopup);
    }

    processedCount += 1;
    totalCollected += calc.taxAmount;
    results.push({
      studentId: String(stu._id),
      name: stu.name,
      slabs: calc.slabs,
      taxAmount: calc.taxAmount,
      newBalance: actualNewBalance
    });
  }

  return { skipped: false, dateKey, processedCount, totalCollected, results };
};

module.exports = {
  SRST_SLAB_AMOUNT,
  SRST_TAX_RATE,
  SRST_TAX_PER_SLAB,
  getISTDateKey,
  getISTHourMinute,
  computeDailySrst,
  processDailySrstCollection
};
