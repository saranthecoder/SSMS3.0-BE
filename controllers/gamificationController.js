const mongoose = require('mongoose');
const User = require('../models/User');
const ShopItem = require('../models/ShopItem');
const GamificationEvent = require('../models/GamificationEvent');
const WeeklyMission = require('../models/WeeklyMission');
const {
  calculateLevel, getLeagueForLevel, LEAGUES,
  DAILY_LOGIN_REWARDS, isSameDay, isYesterday,
  awardCoinsWithCap, awardXPWithCap, addRewardHistory,
  checkAndAwardBadges, openChest, spinWheel,
  DAILY_FREE_SPINS,
  SPIN_WHEEL_SEGMENTS, ALL_TITLES, ALL_BORDERS,
  CODING_STREAK_MILESTONES, ATTENDANCE_MILESTONES,
  getAchievementReward, getBadgeProgress, buildGamificationGuideData
} = require('../utils/gamification');
const { isSundayIST, resolveSpecialDayContext, FESTIVAL_SPECIAL_BONUS_MULTIPLIER } = require('../utils/workloadBonusHelper');
const { MYSTERY_BOX_PRICES, SPIN_TICKET_PRICE } = require('../utils/gamificationCatalog');
const { recordBankTransaction, depositCoinsToAdminBank, buildBankFrozenMessage, assertStudentBankSpendAllowed } = require('../utils/bankHelper');
const { reconcileStaleDisciplinaryFreezes } = require('./bankController');

const getISTDateStr = (date = new Date()) => {
  const options = { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' };
  const dtf = new Intl.DateTimeFormat('en-IN', options);
  const [{ value: day }, , { value: month }, , { value: year }] = dtf.formatToParts(date);
  return `${year}-${month}-${day}`;
};

// ════════════════════════════════════════════════
//  STATUS & PROFILE
// ════════════════════════════════════════════════

const getStartOfTodayIST = (date = new Date()) => {
  const istKey = date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // YYYY-MM-DD
  return new Date(`${istKey}T00:00:00+05:30`);
};

// @desc    Get full gamification status
// @route   GET /api/gamification/status
const getGamificationStatus = async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    await reconcileStaleDisciplinaryFreezes({ userDoc: user });

    // Fail-safe: Award streak milestones retroactively or if skipped
    const { checkAndAwardStreakMilestones } = require('../utils/gamification');
    const milestoneResults = checkAndAwardStreakMilestones(user);

    const newBadges = checkAndAwardBadges(user);
    if (milestoneResults.coinsAwardedTotal > 0 || milestoneResults.xpAwardedTotal > 0 || newBadges.length > 0) {
      await user.save();
    }

    const levelStats = calculateLevel(user.points || 0);
    const league = getLeagueForLevel(levelStats.level);

    const isStudent = user.role === 'student';
    const { isStudentRankOne } = require('./analyticsController');
    const Attendance = require('../models/Attendance');
    const todayStr = getISTDateStr();

    const [isRankOne, todayCheckIn] = isStudent
      ? await Promise.all([
          isStudentRankOne(user._id),
          Attendance.findOne({ studentId: user._id, dateStr: todayStr }).select('_id').lean()
        ])
      : [false, null];
    const hasCheckedInToday = Boolean(todayCheckIn);

    const claimedSet = new Set(user.claimedAchievementBonuses || []);
    const allUnlockedNames = [
      ...(user.badges || []).map(b => b.name),
      ...(user.secretAchievements || []).map(s => s.name)
    ];
    const claimableAchievementCount = [...new Set(allUnlockedNames)].filter(n => !claimedSet.has(n)).length;

    res.json({
      coins: user.coins || 0,
      bankVaultBalance: user.bankVaultBalance || 0,
      isBankFrozen: Boolean(user.isBankFrozen),
      bankFrozenReason: user.bankFrozenReason || '',
      bankFrozenAt: user.bankFrozenAt || null,
      points: user.points || 0,
      diamonds: user.diamonds || 0,
      diamondPriceCoins: 1000,
      diamondPriceXP: 100,
      level: levelStats.level,
      league: league.name,
      leagueIcon: league.icon,
      leagueColor: league.color,
      equippedAvatar: user.equippedAvatar,
      currentTitle: user.currentTitle || '',
      profileBorder: user.profileBorder || '',
      currentTheme: user.currentTheme || 'Emerald',
      currentNamecolor: user.currentNamecolor || '',
      equippedPet: user.equippedPet || '',
      equippedEffect: user.equippedEffect || '',
      unlockedAvatars: user.unlockedAvatars || [],
      unlockedBorders: user.unlockedBorders || [],
      unlockedTitles: user.unlockedTitles || [],
      unlockedThemes: user.unlockedThemes?.length ? user.unlockedThemes : ['Emerald'],
      unlockedEffects: user.unlockedEffects || [],
      unlockedNamecolors: user.unlockedNamecolors || [],
      unlockedPets: user.unlockedPets || [],
      badges: user.badges || [],
      claimableAchievementCount,
      isSundaySpecial: isSundayIST(todayStr),
      dailyLoginStreak: user.dailyLoginStreak || 0,
      codingStreak: user.codingStreak || user.leetcodeStreak || 0,
      leetcodeStreak: user.leetcodeStreak || 0,
      maxCodingStreak: user.maxCodingStreak || 0,
      attendanceStreak: user.attendanceStreak || 0,
      totalProblemsSolved: user.totalProblemsSolved || user.totalLeetcodeSubmissions || 0,
      treasureChests: (user.treasureChests || []).filter(c => !c.opened),
      spinTickets: 0,
      spinTicketPrice: 0,
      dailySpinLimit: DAILY_FREE_SPINS,
      freeSpinsUsedToday: isSameDay(user.lastDailySpinDate, new Date()) ? (user.dailySpinCount || 0) : 0,
      freeSpinsLeft: (user.role === 'admin' || user.role === 'mentor')
        ? DAILY_FREE_SPINS
        : Math.max(0, DAILY_FREE_SPINS - (isSameDay(user.lastDailySpinDate, new Date()) ? (user.dailySpinCount || 0) : 0)),
      mysteryBoxPrices: MYSTERY_BOX_PRICES,
      weeklyMysteryBoxLimit: 1,
      mysteryBoxPurchasedThisWeek: (user.role === 'admin' || user.role === 'mentor')
        ? false
        : (user.lastMysteryBoxPurchaseWeek === getISTWeekKey(new Date())),
      weeklyMysteryBoxLeft: (user.role === 'admin' || user.role === 'mentor')
        ? 1
        : (user.lastMysteryBoxPurchaseWeek === getISTWeekKey(new Date()) ? 0 : 1),
      pendingSrstPopup: (
        user.role === 'student' &&
        user.pendingSrstPopup &&
        user.pendingSrstPopup.seen === false &&
        Number(user.pendingSrstPopup.taxAmount || 0) > 0
      )
        ? user.pendingSrstPopup
        : null,
      spinSegments: SPIN_WHEEL_SEGMENTS.map(s => ({ label: s.label, color: s.color })),
      canClaimDailyLogin: (user.role === 'admin' || user.role === 'mentor') ? true : !isSameDay(user.lastLoginReward, new Date()),
      dailyLoginRewards: DAILY_LOGIN_REWARDS.map(r => ({
        day: r.day,
        coins: r.coins,
        xp: r.xp,
        chest: r.chest || null,
        badge: r.badge?.name || null
      })),
      hasCheckedInToday,
      canSpin: (user.role === 'admin' || user.role === 'mentor')
        ? true
        : (
            !isSameDay(user.lastDailySpinDate, new Date()) ||
            (user.dailySpinCount || 0) < DAILY_FREE_SPINS
          ),
      weeklyXP: user.weeklyXP || 0,
      monthlyXP: user.monthlyXP || 0,
      isRankOne,
      ...levelStats,
      newBadges
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ════════════════════════════════════════════════
//  DAILY LOGIN REWARDS
// ════════════════════════════════════════════════

// @desc    Claim daily login reward
// @route   POST /api/gamification/daily-login
const claimDailyLogin = async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    await reconcileStaleDisciplinaryFreezes({ userDoc: user });

    const now = new Date();

    const Attendance = require('../models/Attendance');
    const todayStr = getISTDateStr();
    const isAdmin = user.role === 'admin' || user.role === 'mentor';
    const todayCheckIn = await Attendance.findOne({ studentId: user._id, dateStr: todayStr });
    const hasCheckedInToday = !!todayCheckIn;

    if (isSameDay(user.lastLoginReward, now) && !isAdmin) {
      return res.status(400).json({ message: 'Already claimed today', alreadyClaimed: true });
    }

    // Atomic claim guard: atomically claim today's IST slot to prevent concurrent duplicate rewards
    let previousLastReward = user.lastLoginReward;
    if (!isAdmin) {
      const startOfToday = getStartOfTodayIST(now);
      const claimLock = await User.findOneAndUpdate(
        {
          _id: user._id,
          $or: [
            { lastLoginReward: { $exists: false } },
            { lastLoginReward: null },
            { lastLoginReward: { $lt: startOfToday } }
          ]
        },
        { $set: { lastLoginReward: now } },
        { returnDocument: 'before' }
      );
      if (!claimLock) {
        return res.status(400).json({ message: 'Already claimed today', alreadyClaimed: true });
      }
      previousLastReward = claimLock.lastLoginReward;
    }

    // Check streak continuity
    if (isYesterday(previousLastReward)) {
      user.dailyLoginStreak = (user.dailyLoginStreak || 0) + 1;
    } else {
      user.dailyLoginStreak = 1; // Reset streak
    }

    const dayIndex = ((user.dailyLoginStreak - 1) % 7); // 0-6 cyclic
    const reward = DAILY_LOGIN_REWARDS[dayIndex];

    // Award base reward + bonus if student also completed physical check-in today (bypass daily cap so login reward is never 0)
    let bonusCoins = hasCheckedInToday ? 15 : 0;
    let bonusXP = hasCheckedInToday ? 30 : 0;

    const coinsAwarded = awardCoinsWithCap(user, reward.coins + bonusCoins, `Daily login reward${hasCheckedInToday ? ' (+ Attendance Bonus)' : ''}`, true);
    const xpResult = awardXPWithCap(user, reward.xp + bonusXP, `Daily login reward${hasCheckedInToday ? ' (+ Attendance Bonus)' : ''}`, true);

    user.lastLoginReward = now;

    // Day 7 bonus chest
    let chestAwarded = null;
    if (reward.chest) {
      user.treasureChests.push({ type: reward.chest, earnedAt: now, opened: false });
      chestAwarded = reward.chest;
    }

    // Day 7 badge
    let badgeAwarded = null;
    if (reward.badge) {
      const existing = (user.badges || []).find(b => b.name === reward.badge.name);
      if (!existing) {
        user.badges.push({ ...reward.badge, unlockedAt: now });
        badgeAwarded = reward.badge;
      }
    }

    // Check all badges
    const newBadges = checkAndAwardBadges(user);
    await user.save();

    // Audit log
    await Promise.all([
      GamificationEvent.create({
        userId: user._id,
        eventType: 'daily_login',
        coinsChange: coinsAwarded,
        xpChange: xpResult.actual,
        reason: `Day ${user.dailyLoginStreak} login reward`,
        metadata: { streak: user.dailyLoginStreak, dayIndex }
      }),
      recordBankTransaction({
        userId: user._id,
        accountType: isAdmin ? 'mentor' : 'student',
        direction: 'credit',
        category: 'daily_reward',
        amount: coinsAwarded,
        balanceAfter: user.coins || 0,
        counterpartyName: 'SRSMS Daily Attendance Bonus',
        description: `Daily login reward Day ${user.dailyLoginStreak}${hasCheckedInToday ? ' (+ Attendance Bonus)' : ''}`
      })
    ]);

    res.json({
      success: true,
      streak: user.dailyLoginStreak,
      dayIndex,
      coinsAwarded,
      xpAwarded: xpResult.actual,
      leveledUp: xpResult.leveledUp,
      newLevel: xpResult.newLevel,
      chestAwarded,
      badgeAwarded,
      newBadges,
      totalCoins: user.coins,
      weekRewards: DAILY_LOGIN_REWARDS
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ════════════════════════════════════════════════
//  SPIN WHEEL
// ════════════════════════════════════════════════

// @desc    Spin the daily wheel
// @route   POST /api/gamification/daily-spin
const dailySpin = async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    await reconcileStaleDisciplinaryFreezes({ userDoc: user });

    const now = new Date();
    const isStaff = user.role === 'admin' || user.role === 'mentor';
    const spunToday = isSameDay(user.lastDailySpinDate, now);
    const usedTodayBefore = spunToday ? (user.dailySpinCount || 0) : 0;
    const isFreeDailySpin = isStaff || !spunToday || usedTodayBefore < DAILY_FREE_SPINS;
    let updatedFreeSpinsUsed = isStaff ? 0 : usedTodayBefore;

    // Atomic consumption guard to enforce DAILY_FREE_SPINS (1) free spin per IST day
    if (!isStaff) {
      if (!isFreeDailySpin) {
        return res.status(400).json({
          message: `You have already used your daily free spin today! Come back tomorrow.`,
          canSpin: false,
          freeSpinsLeft: 0,
          dailySpinLimit: DAILY_FREE_SPINS
        });
      }

      const startOfToday = getStartOfTodayIST(now);
      let spinLock = null;
      if (!spunToday) {
        spinLock = await User.findOneAndUpdate(
          {
            _id: user._id,
            $or: [
              { lastDailySpinDate: { $exists: false } },
              { lastDailySpinDate: null },
              { lastDailySpinDate: { $lt: startOfToday } }
            ]
          },
          { $set: { lastDailySpinDate: now, dailySpinCount: 1 } },
          { returnDocument: 'after' }
        );
      }
      if (!spinLock) {
        spinLock = await User.findOneAndUpdate(
          {
            _id: user._id,
            lastDailySpinDate: { $gte: startOfToday },
            $or: [
              { dailySpinCount: { $exists: false } },
              { dailySpinCount: null },
              { dailySpinCount: { $lt: DAILY_FREE_SPINS } }
            ]
          },
          { $set: { lastDailySpinDate: now }, $inc: { dailySpinCount: 1 } },
          { returnDocument: 'after' }
        );
      }

      if (!spinLock) {
        return res.status(400).json({
          message: `You have already used your daily free spin today! Come back tomorrow.`,
          canSpin: false,
          freeSpinsLeft: 0,
          dailySpinLimit: DAILY_FREE_SPINS
        });
      }

      user.lastDailySpinDate = now;
      user.dailySpinCount = spinLock.dailySpinCount;
      updatedFreeSpinsUsed = spinLock.dailySpinCount;
    } else {
      user.lastDailySpinDate = now;
    }

    const freeSpinsLeftAfter = isStaff ? DAILY_FREE_SPINS : Math.max(0, DAILY_FREE_SPINS - updatedFreeSpinsUsed);

    const result = spinWheel();
    let coinsWon = 0, xpWon = 0, ticketWon = 0, chestWon = null;

    if (result.reward.coins) {
      coinsWon = awardCoinsWithCap(user, result.reward.coins, `Spin wheel: ${result.label}`, true);
    }
    if (result.reward.xp) {
      xpWon = awardXPWithCap(user, result.reward.xp, `Spin wheel: ${result.label}`, true).actual;
    }
    if (result.reward.chest) {
      user.treasureChests.push({ type: result.reward.chest, earnedAt: now, opened: false });
      chestWon = result.reward.chest;
    }

    await user.save();

    await Promise.all([
      GamificationEvent.create({
        userId: user._id,
        eventType: 'daily_spin',
        coinsChange: coinsWon,
        xpChange: xpWon,
        reason: `Spin wheel: ${result.label}`,
        metadata: { segmentIndex: result.segmentIndex, ticketWon, chestWon }
      }),
      coinsWon > 0
        ? recordBankTransaction({
            userId: user._id,
            accountType: (user.role === 'admin' || user.role === 'mentor') ? 'mentor' : 'student',
            direction: 'credit',
            category: 'spin_reward',
            amount: coinsWon,
            balanceAfter: user.coins || 0,
            counterpartyName: 'SRSMS Lucky Spin Wheel',
            description: `Spin Wheel prize: ${result.label}`
          })
        : Promise.resolve()
    ]);

    res.json({
      success: true,
      segmentIndex: result.segmentIndex,
      label: result.label,
      coinsWon,
      xpWon,
      ticketWon,
      chestWon,
      spinTickets: 0,
      freeSpinsLeft: freeSpinsLeftAfter,
      dailySpinLimit: DAILY_FREE_SPINS,
      totalCoins: user.coins,
      segments: SPIN_WHEEL_SEGMENTS.map(s => ({ label: s.label, color: s.color })),
      canSpinAgain: freeSpinsLeftAfter > 0 || isStaff
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Spin tickets disabled (1 free spin per day)
// @route   POST /api/gamification/buy-spin-ticket
const buySpinTicket = async (req, res) => {
  return res.status(410).json({
    message: 'Spin tickets have been removed. Enjoy 1 free spin every day!'
  });
};

const _legacyBuySpinTicketDisabled = async (req, res) => {
  try {
    const qty = Math.min(10, Math.max(1, parseInt(req.body?.quantity, 10) || 1));
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    await reconcileStaleDisciplinaryFreezes({ userDoc: user });

    const freezeCheck = assertStudentBankSpendAllowed(user);
    if (!freezeCheck.allowed) {
      return res.status(403).json({ message: freezeCheck.message, bankFrozen: true });
    }

    const isStaff = user.role === 'admin' || user.role === 'mentor';
    const cost = isStaff ? 0 : SPIN_TICKET_PRICE * qty;

    if (cost > 0 && (user.coins || 0) < cost) {
      return res.status(400).json({ message: `Insufficient coins. Need ${cost.toLocaleString()} coins.` });
    }

    if (cost > 0) {
      const updated = await User.findOneAndUpdate(
        { _id: user._id, coins: { $gte: cost }, isBankFrozen: { $ne: true } },
        { $inc: { coins: -cost, spinTickets: qty } },
        { returnDocument: 'after' }
      );
      if (!updated) {
        const fresh = await User.findById(user._id).select('role isBankFrozen bankFrozenReason').lean();
        if (fresh?.role === 'student' && fresh?.isBankFrozen) {
          return res.status(403).json({ message: buildBankFrozenMessage(fresh), bankFrozen: true });
        }
        return res.status(400).json({ message: `Insufficient coins. Need ${cost.toLocaleString()} coins.` });
      }
      user.coins = updated.coins;
      user.spinTickets = updated.spinTickets;

      await Promise.all([
        GamificationEvent.create({
          userId: user._id,
          eventType: 'coins_spent',
          coinsChange: -cost,
          reason: `Purchased ${qty} Spin Ticket(s)`,
          metadata: { quantity: qty }
        }),
        depositCoinsToAdminBank({
          studentUser: user,
          amount: cost,
          studentCategory: 'spin_purchase',
          studentDescription: `Purchased ${qty} Spin Wheel Ticket(s)`,
          adminDescription: `Gamification Spin Ticket purchase by ${user.name}${user.rollNumber ? ` (${user.rollNumber})` : ''}`,
          recordStudentDebit: true
        })
      ]);
    } else {
      user.spinTickets = (user.spinTickets || 0) + qty;
      await user.save();
    }

    res.json({
      success: true,
      message: `Purchased ${qty} Spin Ticket(s)!`,
      coins: user.coins,
      spinTickets: user.spinTickets
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ════════════════════════════════════════════════
//  TREASURE CHESTS
// ════════════════════════════════════════════════

// @desc    Open a treasure chest
// @route   POST /api/gamification/open-chest
const openChestEndpoint = async (req, res) => {
  try {
    const { chestIndex } = req.body;
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    await reconcileStaleDisciplinaryFreezes({ userDoc: user });

    const unopened = (user.treasureChests || []).filter(c => !c.opened);
    const idx = typeof chestIndex === 'number' ? chestIndex : 0;
    if (idx < 0 || idx >= unopened.length) {
      return res.status(400).json({ message: 'No chest available at that index' });
    }

    // Find the actual chest in the full array
    let found = 0;
    let actualIdx = -1;
    for (let i = 0; i < user.treasureChests.length; i++) {
      if (!user.treasureChests[i].opened) {
        if (found === idx) { actualIdx = i; break; }
        found++;
      }
    }

    const chestDoc = user.treasureChests[actualIdx];
    const chestType = chestDoc.type;
    const loot = openChest(chestType);

    // Atomic mark-opened guard so rapid double-clicks cannot claim twice
    const lockedChest = await User.findOneAndUpdate(
      { _id: user._id, 'treasureChests._id': chestDoc._id, 'treasureChests.opened': false },
      { $set: { 'treasureChests.$.opened': true } },
      { returnDocument: 'after' }
    );
    if (!lockedChest) {
      return res.status(409).json({ message: 'Chest already opened.' });
    }

    user.treasureChests[actualIdx].opened = true;

    const coinsAwarded = awardCoinsWithCap(user, loot.coins, `Opened ${chestType} Mystery Box`, true);
    const xpResult = awardXPWithCap(user, loot.xp, `Opened ${chestType} Mystery Box`, true);

    // Process rare item drops
    for (const item of loot.items) {
      if (item.type === 'spinTicket') {
        user.spinTickets = (user.spinTickets || 0) + 1;
      } else if (item.type === 'title') {
        const val = item.value || item.name;
        if (!user.unlockedTitles.includes(val)) user.unlockedTitles.push(val);
      } else if (item.type === 'border') {
        const val = item.value || item.name;
        if (!user.unlockedBorders.includes(val)) user.unlockedBorders.push(val);
      } else if (item.type === 'avatar') {
        const val = item.value || item.name;
        if (!user.unlockedAvatars.includes(val)) user.unlockedAvatars.push(val);
      } else if (item.type === 'pet') {
        const val = item.value || item.name;
        if (!user.unlockedPets.includes(val)) user.unlockedPets.push(val);
      } else if (item.type === 'effect') {
        const val = item.value || item.name;
        if (!user.unlockedEffects) user.unlockedEffects = [];
        if (!user.unlockedEffects.includes(val)) user.unlockedEffects.push(val);
      } else if (item.type === 'theme') {
        const val = item.value || item.name;
        if (!user.unlockedThemes.includes(val)) user.unlockedThemes.push(val);
      } else if (item.type === 'badge') {
        const existing = (user.badges || []).find(b => b.name === item.name);
        if (!existing) {
          user.badges.push({
            name: item.name,
            icon: item.icon || '🏅',
            description: item.description || 'Rare chest achievement'
          });
        }
      }
    }

    checkAndAwardBadges(user);
    await user.save();

    await Promise.all([
      GamificationEvent.create({
        userId: user._id,
        eventType: 'chest_opened',
        coinsChange: coinsAwarded,
        xpChange: xpResult.actual,
        reason: `Opened ${chestType} Mystery Box`,
        metadata: { chestType, loot }
      }),
      coinsAwarded > 0
        ? recordBankTransaction({
            userId: user._id,
            accountType: (user.role === 'admin' || user.role === 'mentor') ? 'mentor' : 'student',
            direction: 'credit',
            category: 'chest_reward',
            amount: coinsAwarded,
            balanceAfter: user.coins || 0,
            counterpartyName: `SRSMS ${chestType} Mystery Box`,
            description: `Opened ${chestType} Mystery Box (+${coinsAwarded} Coins, +${xpResult.actual} XP)`
          })
        : Promise.resolve()
    ]);

    res.json({
      success: true,
      chestType,
      isJackpot: Boolean(loot.isJackpot),
      coinsAwarded,
      xpAwarded: xpResult.actual,
      rareItems: loot.items,
      leveledUp: xpResult.leveledUp,
      totalCoins: user.coins,
      remainingChests: user.treasureChests.filter(c => !c.opened).length
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// Monday-based IST week key (e.g. "2026-W51") for weekly Mystery Box limit
const getISTWeekKey = (date = new Date()) => {
  const istStr = date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // YYYY-MM-DD
  const [y, m, d] = istStr.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d));
  const dayNum = utc.getUTCDay() || 7; // Mon=1 .. Sun=7
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum); // Thursday of current ISO week
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((utc - yearStart) / 86400000) + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
};

// @desc    Buy a treasure chest / Mystery Box (coins deposited into Mentor account; 1 per week per student)
// @route   POST /api/gamification/buy-chest
const DIAMOND_PRICE_COINS = 1000;
const DIAMOND_PRICE_XP = 100;

// @desc    Purchase Hint Diamonds (1 Diamond = 1,000 Coins + 100 XP; recalculates level/league down)
// @route   POST /api/gamification/buy-diamond
// @access  Private
const buyDiamond = async (req, res) => {
  try {
    const qty = Math.min(10, Math.max(1, parseInt(req.body?.quantity, 10) || 1));
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    await reconcileStaleDisciplinaryFreezes({ userDoc: user });

    const freezeCheck = assertStudentBankSpendAllowed(user);
    if (!freezeCheck.allowed) {
      return res.status(403).json({ message: freezeCheck.message, bankFrozen: true });
    }

    const coinCost = DIAMOND_PRICE_COINS * qty;
    const xpCost = DIAMOND_PRICE_XP * qty;
    const prevLevel = Number(user.level) || calculateLevel(user.points || 0).level;
    const prevLeague = user.league || getLeagueForLevel(prevLevel).name;

    if ((user.coins || 0) < coinCost) {
      return res.status(400).json({
        message: `Insufficient coins. Need ${coinCost.toLocaleString()} coins to buy ${qty} Diamond${qty > 1 ? 's' : ''}.`
      });
    }
    if ((user.points || 0) < xpCost) {
      return res.status(400).json({
        message: `Insufficient XP. Need ${xpCost.toLocaleString()} XP to buy ${qty} Diamond${qty > 1 ? 's' : ''}.`
      });
    }

    const updated = await User.findOneAndUpdate(
      {
        _id: user._id,
        coins: { $gte: coinCost },
        points: { $gte: xpCost },
        isBankFrozen: { $ne: true }
      },
      {
        $inc: {
          coins: -coinCost,
          points: -xpCost,
          diamonds: qty
        }
      },
      { returnDocument: 'after' }
    );

    if (!updated) {
      const fresh = await User.findById(user._id).select('role isBankFrozen bankFrozenReason coins points').lean();
      if (fresh?.role === 'student' && fresh?.isBankFrozen) {
        return res.status(403).json({ message: buildBankFrozenMessage(fresh), bankFrozen: true });
      }
      return res.status(400).json({
        message: `Insufficient balance. Need ${coinCost.toLocaleString()} coins and ${xpCost.toLocaleString()} XP.`
      });
    }

    // Recalculate level and league DOWN after XP deduction
    const nextLevelStats = calculateLevel(Math.max(0, updated.points || 0));
    const nextLeague = getLeagueForLevel(nextLevelStats.level);
    updated.level = nextLevelStats.level;
    updated.league = nextLeague.name;
    await updated.save();

    await GamificationEvent.create({
      userId: updated._id,
      eventType: 'diamond_purchased',
      coinsChange: -coinCost,
      xpChange: -xpCost,
      reason: `Purchased ${qty} Hint Diamond${qty > 1 ? 's' : ''} (${coinCost.toLocaleString()} Coins + ${xpCost.toLocaleString()} XP)`,
      metadata: {
        quantity: qty,
        diamondPriceCoins: DIAMOND_PRICE_COINS,
        diamondPriceXP: DIAMOND_PRICE_XP,
        diamondsAfter: updated.diamonds,
        prevLevel,
        newLevel: nextLevelStats.level,
        prevLeague,
        newLeague: nextLeague.name
      }
    });

    return res.json({
      ok: true,
      message: `Purchased ${qty} Diamond${qty > 1 ? 's' : ''}!`,
      diamondsPurchased: qty,
      coinsSpent: coinCost,
      xpSpent: xpCost,
      coins: updated.coins,
      points: updated.points,
      diamonds: updated.diamonds,
      level: nextLevelStats.level,
      league: nextLeague.name,
      leagueIcon: nextLeague.icon,
      leagueColor: nextLeague.color,
      levelChanged: nextLevelStats.level !== prevLevel,
      leagueChanged: nextLeague.name !== prevLeague
    });
  } catch (err) {
    return res.status(500).json({ message: err.message || 'Failed to purchase Diamond.' });
  }
};

const buyChestEndpoint = async (req, res) => {
  try {
    const { chestType } = req.body;
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    await reconcileStaleDisciplinaryFreezes({ userDoc: user });

    const freezeCheck = assertStudentBankSpendAllowed(user);
    if (!freezeCheck.allowed) {
      return res.status(403).json({ message: freezeCheck.message, bankFrozen: true });
    }

    const isStaff = user.role === 'admin' || user.role === 'mentor';
    const currentWeekKey = getISTWeekKey(new Date());
    if (!isStaff && user.lastMysteryBoxPurchaseWeek === currentWeekKey) {
      return res.status(400).json({
        message: 'Weekly limit reached! You can purchase only 1 Mystery Box per week. Resets Monday 12:00 AM IST.',
        weeklyLimitReached: true
      });
    }

    const basePrice = MYSTERY_BOX_PRICES[chestType];
    if (basePrice === undefined) {
      return res.status(400).json({ message: 'Invalid chest type' });
    }
    const cost = isStaff ? 0 : basePrice;

    if ((user.coins || 0) < cost) {
      return res.status(400).json({ message: `Insufficient coins. Need ${cost.toLocaleString()} coins.` });
    }

    const chestObj = { type: chestType, earnedAt: new Date(), opened: false };
    const filter = isStaff
      ? { _id: user._id }
      : {
          _id: user._id,
          coins: { $gte: cost },
          isBankFrozen: { $ne: true },
          lastMysteryBoxPurchaseWeek: { $ne: currentWeekKey }
        };
    const updateDoc = {
      ...(cost > 0 ? { $inc: { coins: -cost } } : {}),
      $push: { treasureChests: chestObj },
      ...(!isStaff ? { $set: { lastMysteryBoxPurchaseWeek: currentWeekKey, lastMysteryBoxPurchaseAt: new Date() } } : {})
    };
    const updatedUser = await User.findOneAndUpdate(
      filter,
      updateDoc,
      { returnDocument: 'after' }
    );
    if (!updatedUser) {
      const fresh = await User.findById(user._id).select('role isBankFrozen bankFrozenReason lastMysteryBoxPurchaseWeek').lean();
      if (fresh?.role === 'student' && fresh?.isBankFrozen) {
        return res.status(403).json({ message: buildBankFrozenMessage(fresh), bankFrozen: true });
      }
      if (fresh?.role === 'student' && fresh?.lastMysteryBoxPurchaseWeek === currentWeekKey) {
        return res.status(400).json({
          message: 'Weekly limit reached! You can purchase only 1 Mystery Box per week. Resets Monday 12:00 AM IST.',
          weeklyLimitReached: true
        });
      }
      return res.status(400).json({ message: `Insufficient coins. Need ${cost.toLocaleString()} coins.` });
    }

    user.coins = updatedUser.coins;
    user.treasureChests = updatedUser.treasureChests;
    user.lastMysteryBoxPurchaseWeek = updatedUser.lastMysteryBoxPurchaseWeek;

    const logTasks = [
      GamificationEvent.create({
        userId: user._id,
        eventType: 'coins_spent',
        coinsChange: -cost,
        reason: `Purchased ${chestType} Mystery Box`,
        metadata: { chestType }
      })
    ];
    if (cost > 0) {
      logTasks.push(
        depositCoinsToAdminBank({
          studentUser: user,
          amount: cost,
          studentCategory: 'chest_purchase',
          studentDescription: `Purchased ${chestType} Mystery Box`,
          adminDescription: `Gamification ${chestType} Mystery Box purchase by ${user.name}${user.rollNumber ? ` (${user.rollNumber})` : ''}`,
          recordStudentDebit: true
        })
      );
    }
    await Promise.all(logTasks);

    res.json({
      success: true,
      message: `Successfully purchased a ${chestType} Mystery Box!`,
      coins: user.coins,
      chestsCount: user.treasureChests.filter(c => !c.opened).length,
      mysteryBoxPurchasedThisWeek: !isStaff,
      weeklyMysteryBoxLeft: isStaff ? 1 : 0
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ════════════════════════════════════════════════
//  STREAKS
// ════════════════════════════════════════════════

// @desc    Get all streak data
// @route   GET /api/gamification/streaks
const getStreaks = async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    await reconcileStaleDisciplinaryFreezes({ userDoc: user });

    const todayStr = getISTDateStr();
    const Attendance = require('../models/Attendance');
    const todayCheckIn = user.role === 'student'
      ? await Attendance.findOne({ studentId: user._id, dateStr: todayStr }).select('_id').lean()
      : null;

    res.json({
      dailyLoginStreak: user.dailyLoginStreak || 0,
      codingStreak: user.codingStreak || user.leetcodeStreak || 0,
      maxCodingStreak: user.maxCodingStreak || 0,
      attendanceStreak: user.attendanceStreak || 0,
      lastLoginReward: user.lastLoginReward,
      lastSolvedDate: user.lastSolvedDate || user.lastLeetcodeSubmissionDate,
      lastAttendanceDate: user.lastAttendanceDate,
      claimedCodingMilestones: user.claimedCodingMilestones || [],
      claimedAttendanceMilestones: user.claimedAttendanceMilestones || [],
      dailyLoginRewards: DAILY_LOGIN_REWARDS.map(r => ({
        day: r.day,
        coins: r.coins,
        xp: r.xp,
        chest: r.chest || null
      })),
      canClaimDailyLogin: (user.role === 'admin' || user.role === 'mentor') ? true : !isSameDay(user.lastLoginReward, new Date()),
      hasCheckedInToday: Boolean(todayCheckIn),
      codingMilestones: CODING_STREAK_MILESTONES.map(m => ({
        days: m.days,
        coins: m.coins,
        xp: m.xp,
        chest: m.chest || null,
        badge: m.badge?.name || null
      })),
      attendanceMilestones: ATTENDANCE_MILESTONES.map(m => ({
        days: m.days,
        coins: m.coins,
        xp: m.xp,
        chest: m.chest || null,
        badge: m.badge?.name || null
      }))
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ════════════════════════════════════════════════
//  REWARD HISTORY
// ════════════════════════════════════════════════

// @desc    Get paginated reward history
// @route   GET /api/gamification/reward-history
const getRewardHistory = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;

    const events = await GamificationEvent.find({ userId: req.user._id })
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    const total = await GamificationEvent.countDocuments({ userId: req.user._id });

    res.json({
      events,
      page,
      totalPages: Math.ceil(total / limit),
      total
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ════════════════════════════════════════════════
//  SHOP — DATABASE-DRIVEN
// ════════════════════════════════════════════════

// @desc    Get shop catalog by category
// Promotional IST date-based pricing for limited Mythic themes:
// - Christmas Ruby Frost: FREE until Dec 25, 2026 23:59:59 IST -> 1,00,000 Coins after.
// - New Year 2027 Royal Gala: FREE until Jan 3, 2027 23:59:59 IST -> 1,00,000 Coins after.
const CHRISTMAS_FREE_END_MS = new Date('2026-12-25T23:59:59+05:30').getTime();
const NEW_YEAR_2027_FREE_END_MS = new Date('2027-01-03T23:59:59+05:30').getTime();
const NEW_YEAR_2027_VALUE = 'new-year-2027-royal-gala';

const isNewYear2027ThemeItem = (item) =>
  item?.value === NEW_YEAR_2027_VALUE ||
  /new\s*year\s*2027\s*royal\s*gala/i.test(String(item?.name || ''));

const getEffectiveShopItemCost = (item) => {
  if (!item) return 0;
  const isChristmasTheme =
    item.value === 'christmas-ruby-frost' ||
    /christmas\s*ruby\s*frost/i.test(String(item.name || ''));
  if (isChristmasTheme) {
    return Date.now() <= CHRISTMAS_FREE_END_MS ? 0 : 100000;
  }
  if (isNewYear2027ThemeItem(item)) {
    return Date.now() <= NEW_YEAR_2027_FREE_END_MS ? 0 : 100000;
  }
  return Number(item.cost) || 0;
};

let ny2027ShopSeeded = false;
const ensureNewYear2027ShopItem = async () => {
  if (ny2027ShopSeeded) return;
  try {
    await ShopItem.updateOne(
      { value: NEW_YEAR_2027_VALUE, category: 'theme' },
      {
        $setOnInsert: {
          name: 'New Year 2027 Royal Gala',
          value: NEW_YEAR_2027_VALUE,
          category: 'theme',
          rarity: 'Mythic',
          cost: 100000,
          isPurchasable: true,
          isActive: true,
          isLimited: false,
          requiredLevel: 1,
          sortOrder: 929,
          description: 'Midnight navy, royal purple, champagne fairy lights & interactive 3D 2027.',
          themeConfig: {
            primary: '#FFD700',
            accent: '#6C35B5',
            surfaceTint: '#180E38',
            glow: 'rgba(255, 215, 0, 0.45)',
            isFestivalEdition: true
          }
        }
      },
      { upsert: true }
    );
    ny2027ShopSeeded = true;
  } catch (err) {
    console.warn('Could not seed New Year 2027 shop item:', err.message);
  }
};

// @route   GET /api/gamification/shop
const getShopCatalog = async (req, res) => {
  try {
    if (!req.query.category || req.query.category === 'theme') {
      await ensureNewYear2027ShopItem();
    }
    const { category } = req.query;
    const filter = { isActive: true };
    if (category) filter.category = category;

    const items = await ShopItem.find(filter).sort({ sortOrder: 1, cost: 1 }).lean();
    const user = await User.findById(req.user._id)
      .select('role coins equippedAvatar profileBorder currentTitle currentTheme currentNamecolor equippedPet unlockedAvatars unlockedBorders unlockedTitles unlockedThemes unlockedEffects unlockedNamecolors unlockedPets unlockedEmojis badges')
      .lean();

    // Determine which items the user has unlocked
    const unlockedSets = {
      avatar: new Set(user?.unlockedAvatars || []),
      border: new Set(user?.unlockedBorders || []),
      title: new Set(user?.unlockedTitles || []),
      theme: new Set(user?.unlockedThemes || []),
      effect: new Set(user?.unlockedEffects || []),
      namecolor: new Set(user?.unlockedNamecolors || []),
      pet: new Set(user?.unlockedPets || []),
      emoji: new Set(user?.unlockedEmojis || [])
    };

    const userBadges = new Set((user?.badges || []).map(b => b.name));

    const catalog = items.map(item => {
      const effectiveCost = getEffectiveShopItemCost(item);
      let isUnlocked = (unlockedSets[item.category] || new Set()).has(item.value) || (effectiveCost === 0 && !item.achievementRequired) || user.role === 'admin' || user.role === 'mentor';
      
      if (item.achievementRequired) {
        isUnlocked = userBadges.has(item.achievementRequired) || user.role === 'admin' || user.role === 'mentor';
      }

      const cost = (user.role === 'admin' || user.role === 'mentor') ? 0 : effectiveCost;
      const isChristmasTheme =
        item.value === 'christmas-ruby-frost' ||
        /christmas\s*ruby\s*frost/i.test(String(item.name || ''));
      const isNY2027 = isNewYear2027ThemeItem(item);

      return {
        ...item,
        cost,
        ...(isChristmasTheme
          ? {
              description: Date.now() <= CHRISTMAS_FREE_END_MS
                ? 'FREE until Dec 25! (1,00,000 Coins after Dec 25) • Velvet crimson, pine emerald & snow shimmer.'
                : 'Exclusive Mythic Christmas Edition (1,00,000 Coins) • Velvet crimson, pine emerald & snow shimmer.'
            }
          : {}),
        ...(isNY2027
          ? {
              description: Date.now() <= NEW_YEAR_2027_FREE_END_MS
                ? 'FREE until Jan 3! (1,00,000 Coins after Jan 3) • Midnight navy, royal purple, champagne fairy lights & interactive 3D 2027.'
                : 'Exclusive Mythic New Year 2027 Edition (1,00,000 Coins) • Midnight navy, royal purple, champagne fairy lights & interactive 3D 2027.'
            }
          : {}),
        isUnlocked,
        isEquipped:
          (item.category === 'avatar' && user?.equippedAvatar === item.value) ||
          (item.category === 'border' && user?.profileBorder === item.value) ||
          (item.category === 'title' && user?.currentTitle === item.value) ||
          (item.category === 'theme' && user?.currentTheme === item.value) ||
          (item.category === 'namecolor' && user?.currentNamecolor === item.value) ||
          (item.category === 'pet' && user?.equippedPet === item.value) ||
          (item.category === 'effect' && user?.equippedEffect === item.value)
      };
    });

    res.json(catalog);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Unlock/buy a shop item
// @route   POST /api/gamification/shop/unlock
const unlockShopItem = async (req, res) => {
  try {
    const { itemId } = req.body;
    const item = await ShopItem.findById(itemId);
    if (!item || !item.isActive) return res.status(404).json({ message: 'Item not found' });

    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    await reconcileStaleDisciplinaryFreezes({ userDoc: user });

    const freezeCheck = assertStudentBankSpendAllowed(user);
    if (!freezeCheck.allowed) {
      return res.status(403).json({ message: freezeCheck.message, bankFrozen: true });
    }

    const isAdmin = user.role === 'admin' || user.role === 'mentor';

    // Verify achievement requirement
    if (item.achievementRequired && !isAdmin) {
      const hasBadge = (user.badges || []).some(b => b.name === item.achievementRequired);
      const hasSecret = (user.secretAchievements || []).some(s => s.name === item.achievementRequired);
      if (!hasBadge && !hasSecret) {
        return res.status(400).json({ message: `Requires "${item.achievementRequired}" achievement.` });
      }
    }

    // Check if already unlocked
    const unlockArrayMap = {
      avatar: 'unlockedAvatars',
      border: 'unlockedBorders',
      title: 'unlockedTitles',
      theme: 'unlockedThemes',
      effect: 'unlockedEffects',
      namecolor: 'unlockedNamecolors',
      pet: 'unlockedPets',
      emoji: 'unlockedEmojis'
    };
    const arrayKey = unlockArrayMap[item.category];
    if (arrayKey && (user[arrayKey] || []).includes(item.value)) {
      return res.status(400).json({ message: 'Item already unlocked' });
    }

    // Check level requirement
    if (item.requiredLevel && (user.level || 1) < item.requiredLevel && !isAdmin) {
      return res.status(400).json({ message: `Requires Level ${item.requiredLevel}` });
    }

    // Check coins and perform atomic unlock when cost > 0 to block freeze race conditions
    const cost = isAdmin ? 0 : getEffectiveShopItemCost(item);
    if ((user.coins || 0) < cost) {
      return res.status(400).json({ message: `Insufficient coins. Need ${cost}` });
    }

    if (cost > 0 && user.role === 'student') {
      const deducted = await User.findOneAndUpdate(
        { _id: user._id, coins: { $gte: cost }, isBankFrozen: { $ne: true } },
        {
          $inc: { coins: -cost },
          ...(arrayKey ? { $addToSet: { [arrayKey]: item.value } } : {})
        },
        { returnDocument: 'after' }
      );
      if (!deducted) {
        const fresh = await User.findById(user._id).select('role isBankFrozen bankFrozenReason').lean();
        if (fresh?.role === 'student' && fresh?.isBankFrozen) {
          return res.status(403).json({ message: buildBankFrozenMessage(fresh), bankFrozen: true });
        }
        return res.status(400).json({ message: `Insufficient coins. Need ${cost}` });
      }
      user.coins = deducted.coins;
      if (arrayKey) user[arrayKey] = deducted[arrayKey];
    } else {
      user.coins -= cost;
      if (arrayKey) {
        if (!user[arrayKey]) user[arrayKey] = [];
        user[arrayKey].push(item.value);
      }
    }

    addRewardHistory(user, 'purchase', -cost, `Bought ${item.name}`);
    checkAndAwardBadges(user);
    await user.save();

    const postTasks = [
      GamificationEvent.create({
        userId: user._id,
        eventType: 'item_purchased',
        coinsChange: -cost,
        reason: `Purchased ${item.name} (${item.category})`,
        metadata: { itemId: item._id, category: item.category }
      })
    ];
    if (cost > 0) {
      postTasks.push(
        depositCoinsToAdminBank({
          studentUser: user,
          amount: cost,
          studentCategory: 'shop_purchase',
          studentDescription: `Purchased ${item.name} (${item.category})`,
          adminDescription: `Gamification Shop: ${item.name} (${item.category}) bought by ${user.name}${user.rollNumber ? ` (${user.rollNumber})` : ''}`,
          referenceId: String(item._id),
          recordStudentDebit: true
        })
      );
    }
    await Promise.all(postTasks);

    res.json({
      success: true,
      message: `${item.name} unlocked!`,
      coins: user.coins
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Equip an unlocked item
// @route   POST /api/gamification/shop/equip
const equipItem = async (req, res) => {
  try {
    const { category, value } = req.body;
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    await reconcileStaleDisciplinaryFreezes({ userDoc: user });

    const equipMap = {
      avatar: { field: 'equippedAvatar', unlockArray: 'unlockedAvatars' },
      border: { field: 'profileBorder', unlockArray: 'unlockedBorders' },
      title: { field: 'currentTitle', unlockArray: 'unlockedTitles' },
      theme: { field: 'currentTheme', unlockArray: 'unlockedThemes' },
      namecolor: { field: 'currentNamecolor', unlockArray: 'unlockedNamecolors' },
      pet: { field: 'equippedPet', unlockArray: 'unlockedPets' },
      effect: { field: 'equippedEffect', unlockArray: 'unlockedEffects' }
    };

    const mapping = equipMap[category];
    if (!mapping) return res.status(400).json({ message: 'Invalid category' });

    // Allow unequipping (empty value -> revert theme to Emerald starter)
    if (!value || value === '') {
      user[mapping.field] = category === 'theme' ? 'Emerald' : '';
      await user.save();
      return res.json({
        success: true,
        message: category === 'theme' ? 'Reverted to Emerald starter theme' : `${category} unequipped`,
        equipped: user[mapping.field]
      });
    }

    // Special cases for Theme category: Emerald (default free) and Custom
    if (category === 'theme') {
      if (value === 'Emerald') {
        user.currentTheme = 'Emerald';
        await user.save();
        return res.json({ success: true, message: 'Emerald theme equipped!', equipped: 'Emerald' });
      }
      if (value === 'Custom') {
        const { isStudentRankOne } = require('./analyticsController');
        const isRankOne = await isStudentRankOne(user._id);
        const userBadges = (user.badges || []).map(b => b.name);
        const isAllowed = isRankOne || userBadges.includes('Coding Master') || userBadges.includes('Legend League') || user.role === 'admin' || user.role === 'mentor';
        if (!isAllowed) {
          return res.status(400).json({ message: 'Custom theme is locked. Requires Rank #1 or special badge.' });
        }
        user.currentTheme = 'Custom';
        await user.save();
        return res.json({ success: true, message: 'Custom theme equipped!', equipped: 'Custom' });
      }
    }

    // Find the item in the database (active items only) to verify if it is free or earned via achievements
    const mongoose = require('mongoose');
    const shopItem = await ShopItem.findOne({ 
      category,
      isActive: true,
      $or: [
        { value }, 
        { imageUrl: value },
        { name: value },
        ...(mongoose.isValidObjectId(value) ? [{ _id: value }] : [])
      ] 
    });
    const isFree = shopItem && shopItem.cost === 0 && !shopItem.achievementRequired;

    // Check if unlocked in user arrays
    const isUnlockedInArray = (user[mapping.unlockArray] || []).includes(value) ||
      (shopItem && (
        (user[mapping.unlockArray] || []).includes(shopItem.value) ||
        (user[mapping.unlockArray] || []).includes(shopItem.imageUrl) ||
        (user[mapping.unlockArray] || []).includes(shopItem._id.toString())
      ));

    let hasAchievement = false;
    if (shopItem && shopItem.achievementRequired) {
      hasAchievement = (user.badges || []).some(b => b.name === shopItem.achievementRequired);
    }

    if (!isUnlockedInArray && !isFree && !hasAchievement && user.role !== 'admin' && user.role !== 'mentor') {
      return res.status(400).json({ message: 'Item not unlocked yet' });
    }

    // Equip the resolved value (prefer imageUrl for avatar if value is blank/different)
    const equipValue = (category === 'avatar' && shopItem?.imageUrl) ? shopItem.imageUrl : value;
    user[mapping.field] = equipValue;
    await user.save();

    res.json({ success: true, message: `${category} equipped!`, equipped: equipValue });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ════════════════════════════════════════════════
//  MISSIONS
// ════════════════════════════════════════════════

// @desc    Get active missions / Daily Quests for current user (auto-seeds & tracks today's Daily Quests)
// @route   GET /api/gamification/missions  OR  GET /api/gamification/daily-quests
const ensureTodayDailyQuests = async (todayStr) => {
  const dayStart = new Date(`${todayStr}T00:00:00+05:30`);
  const dayEnd = new Date(`${todayStr}T23:59:59+05:30`);
  const templates = [
    {
      questKey: 'daily_attendance',
      title: 'Daily Check-In Hero',
      description: 'Complete attendance check-in today.',
      type: 'attend_classes',
      target: 1,
      reward: { coins: 250, xp: 100 }
    },
    {
      questKey: 'daily_task',
      title: 'Daily Task Finisher',
      description: 'Submit at least 1 assignment task today.',
      type: 'complete_tasks',
      target: 1,
      reward: { coins: 350, xp: 150 }
    },
    {
      questKey: 'daily_leetcode',
      title: 'LeetCode Grind',
      description: 'Solve at least 1 LeetCode challenge today.',
      type: 'solve_problems',
      target: 1,
      reward: { coins: 400, xp: 180 }
    },
    {
      questKey: 'daily_spin',
      title: 'Lucky Wheel Spinner',
      description: 'Spin the Daily Spin Wheel today.',
      type: 'custom',
      target: 1,
      reward: { coins: 150, xp: 80, chestType: 'Bronze' }
    },
    {
      questKey: 'daily_quiz',
      title: 'Quiz / Consistency Star',
      description: 'Complete a quiz or submit 2 tasks today.',
      type: 'custom',
      target: 1,
      reward: { coins: 300, xp: 150 }
    },
    {
      questKey: 'daily_combo',
      title: 'All-Clear Daily Combo',
      description: 'Complete all 5 daily quests today to unlock the grand chest bonus.',
      type: 'custom',
      target: 5,
      reward: { coins: 500, xp: 250, chestType: 'Silver' }
    }
  ];

  const existing = await WeeklyMission.find({ scope: 'daily', dayStr: todayStr, isActive: true }).lean();
  const existingKeys = new Set(existing.map(q => q.questKey));
  const missing = templates.filter(t => !existingKeys.has(t.questKey));

  if (missing.length > 0) {
    const inserted = await WeeklyMission.insertMany(
      missing.map(t => ({
        ...t,
        scope: 'daily',
        dayStr: todayStr,
        startDate: dayStart,
        endDate: dayEnd,
        isActive: true,
        participants: []
      }))
    );
    return [...existing, ...inserted.map(doc => doc.toObject())];
  }
  return existing;
};

const getDailyQuestProgressMap = async (userId, todayStr) => {
  const dayStart = new Date(`${todayStr}T00:00:00+05:30`);
  const dayEnd = new Date(`${todayStr}T23:59:59+05:30`);
  const Attendance = require('../models/Attendance');
  const Submission = require('../models/Submission');
  const LeetcodeSubmission = require('../models/LeetcodeSubmission');
  const QuizSubmission = require('../models/QuizSubmission');

  const [userDoc, attCount, subCount, lcCount, quizCount] = await Promise.all([
    User.findById(userId).select('lastDailySpinDate role').lean(),
    Attendance.countDocuments({ studentId: userId, dateStr: todayStr }),
    Submission.countDocuments({ studentId: userId, createdAt: { $gte: dayStart, $lte: dayEnd } }),
    LeetcodeSubmission.countDocuments({ studentId: userId, createdAt: { $gte: dayStart, $lte: dayEnd } }),
    QuizSubmission.countDocuments({ studentId: userId, submittedAt: { $gte: dayStart, $lte: dayEnd } }).catch(() => 0)
  ]);

  const spunToday = isSameDay(userDoc?.lastDailySpinDate, new Date()) ? 1 : 0;
  const dailyAttendance = attCount > 0 ? 1 : 0;
  const dailyTask = subCount > 0 ? 1 : 0;
  const dailyLeetcode = lcCount > 0 ? 1 : 0;
  const dailyQuiz = (quizCount > 0 || subCount >= 2) ? 1 : 0;
  const comboProgress = dailyAttendance + dailyTask + dailyLeetcode + spunToday + dailyQuiz;

  return {
    daily_attendance: dailyAttendance,
    daily_task: dailyTask,
    daily_leetcode: dailyLeetcode,
    daily_spin: spunToday,
    daily_quiz: dailyQuiz,
    daily_combo: comboProgress,
    isStaff: userDoc?.role === 'admin' || userDoc?.role === 'mentor'
  };
};

const getMissions = async (req, res) => {
  try {
    const now = new Date();
    const scope = req.query.scope || 'daily';

    if (scope === 'daily') {
      const todayStr = getISTDateStr(now);
      const [quests, liveProgress] = await Promise.all([
        ensureTodayDailyQuests(todayStr),
        getDailyQuestProgressMap(req.user._id, todayStr)
      ]);

      const result = quests.map(m => {
        const participant = (m.participants || []).find(p => p.userId?.toString() === req.user._id.toString());
        const key = m.questKey || (
          m.type === 'attend_classes' ? 'daily_attendance'
            : m.type === 'complete_tasks' ? 'daily_task'
              : m.type === 'solve_problems' ? 'daily_leetcode'
                : 'daily_spin'
        );
        const computedProgress = liveProgress[key] || 0;
        const effectiveProgress = Math.max(participant?.progress || 0, computedProgress);
        const isCompleted = Boolean(participant?.completed) || effectiveProgress >= (m.target || 1) || liveProgress.isStaff;
        return {
          _id: m._id,
          questKey: key,
          title: m.title,
          description: m.description,
          type: m.type,
          target: m.target,
          reward: m.reward,
          startDate: m.startDate,
          endDate: m.endDate,
          scope: m.scope,
          progress: Math.min(m.target || 1, liveProgress.isStaff ? (m.target || 1) : effectiveProgress),
          completed: isCompleted,
          claimed: Boolean(participant?.claimed)
        };
      });

      return res.json(result);
    }

    const missions = await WeeklyMission.find({
      isActive: true,
      scope,
      startDate: { $lte: now },
      endDate: { $gte: now }
    })
      .select({
        title: 1,
        description: 1,
        type: 1,
        target: 1,
        reward: 1,
        startDate: 1,
        endDate: 1,
        scope: 1,
        participants: { $elemMatch: { userId: req.user._id } }
      })
      .lean();

    const result = missions.map(m => {
      const participant = (m.participants || []).find(p => p.userId?.toString() === req.user._id.toString());
      return {
        _id: m._id,
        title: m.title,
        description: m.description,
        type: m.type,
        target: m.target,
        reward: m.reward,
        startDate: m.startDate,
        endDate: m.endDate,
        scope: m.scope,
        progress: participant?.progress || 0,
        completed: participant?.completed || false,
        claimed: participant?.claimed || false
      };
    });

    res.json(result);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Claim a completed mission or Daily Quest reward
// @route   POST /api/gamification/missions/:id/claim  OR  POST /api/gamification/daily-quests/:id/claim
const claimMissionReward = async (req, res) => {
  try {
    const mission = await WeeklyMission.findById(req.params.id);
    if (!mission) return res.status(404).json({ message: 'Quest not found' });

    const userIdStr = String(req.user._id);
    let participant = mission.participants.find(p => p.userId?.toString() === userIdStr);
    if (participant?.claimed) {
      return res.status(400).json({ message: 'Reward already claimed' });
    }

    if (mission.scope === 'daily') {
      const todayStr = mission.dayStr || getISTDateStr();
      const liveProgress = await getDailyQuestProgressMap(req.user._id, todayStr);
      const key = mission.questKey || (
        mission.type === 'attend_classes' ? 'daily_attendance'
          : mission.type === 'complete_tasks' ? 'daily_task'
            : mission.type === 'solve_problems' ? 'daily_leetcode'
              : 'daily_spin'
      );
      const progressVal = liveProgress.isStaff ? (mission.target || 1) : (liveProgress[key] || 0);
      if (progressVal < (mission.target || 1) && !participant?.completed) {
        return res.status(400).json({ message: `Complete "${mission.title}" before claiming.` });
      }
      if (!participant) {
        mission.participants.push({
          userId: req.user._id,
          progress: progressVal,
          completed: true,
          completedAt: new Date(),
          claimed: false
        });
        participant = mission.participants[mission.participants.length - 1];
      } else {
        participant.progress = Math.max(participant.progress || 0, progressVal);
        participant.completed = true;
        participant.completedAt = participant.completedAt || new Date();
      }
    } else if (!participant || !participant.completed) {
      return res.status(400).json({ message: 'Mission not completed' });
    }

    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    await reconcileStaleDisciplinaryFreezes({ userDoc: user });

    const reward = mission.reward || {};
    const coinsAwarded = awardCoinsWithCap(user, reward.coins || 0, `Quest Reward: ${mission.title}`, true);
    const xpResult = awardXPWithCap(user, reward.xp || 0, `Quest Reward: ${mission.title}`, true);

    if (reward.badge && reward.badge.name) {
      const exists = (user.badges || []).find(b => b.name === reward.badge.name);
      if (!exists) {
        user.badges.push({ ...reward.badge, unlockedAt: new Date() });
      }
    }

    let chestAwarded = null;
    if (reward.chestType) {
      user.treasureChests.push({ type: reward.chestType, earnedAt: new Date(), opened: false });
      chestAwarded = reward.chestType;
    }

    participant.claimed = true;
    checkAndAwardBadges(user);
    await user.save();
    await mission.save();

    await Promise.all([
      GamificationEvent.create({
        userId: user._id,
        eventType: 'mission_completed',
        coinsChange: coinsAwarded,
        xpChange: xpResult.actual,
        reason: `Completed quest: ${mission.title}`,
        metadata: { missionId: mission._id, chestAwarded }
      }),
      coinsAwarded > 0
        ? recordBankTransaction({
            userId: user._id,
            accountType: (user.role === 'admin' || user.role === 'mentor') ? 'mentor' : 'student',
            direction: 'credit',
            category: 'mission_reward',
            amount: coinsAwarded,
            balanceAfter: user.coins || 0,
            counterpartyName: 'SRSMS Daily Quest Board',
            description: `Claimed Daily Quest: ${mission.title} (+${coinsAwarded} Coins${chestAwarded ? `, +1 ${chestAwarded} Mystery Box` : ''})`
          })
        : Promise.resolve()
    ]);

    res.json({
      success: true,
      coinsAwarded,
      xpAwarded: xpResult.actual,
      chestAwarded,
      leveledUp: xpResult.leveledUp,
      totalCoins: user.coins
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const claimAllDailyQuests = async (req, res) => {
  try {
    const todayStr = getISTDateStr();
    const [quests, liveProgress] = await Promise.all([
      ensureTodayDailyQuests(todayStr),
      getDailyQuestProgressMap(req.user._id, todayStr)
    ]);

    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    await reconcileStaleDisciplinaryFreezes({ userDoc: user });

    const questDocs = await WeeklyMission.find({ _id: { $in: quests.map(q => q._id) } });
    const userIdStr = String(req.user._id);
    let totalCoins = 0;
    let totalXP = 0;
    const chestsAwarded = [];
    const claimedTitles = [];
    let leveledUp = false;

    for (const mission of questDocs) {
      let participant = mission.participants.find(p => p.userId?.toString() === userIdStr);
      if (participant?.claimed) continue;
      const key = mission.questKey || 'daily_spin';
      const progressVal = liveProgress.isStaff ? (mission.target || 1) : (liveProgress[key] || 0);
      if (progressVal < (mission.target || 1) && !participant?.completed) continue;

      if (!participant) {
        mission.participants.push({
          userId: req.user._id,
          progress: progressVal,
          completed: true,
          completedAt: new Date(),
          claimed: true
        });
      } else {
        participant.progress = Math.max(participant.progress || 0, progressVal);
        participant.completed = true;
        participant.completedAt = participant.completedAt || new Date();
        participant.claimed = true;
      }

      const reward = mission.reward || {};
      const coinsGiven = awardCoinsWithCap(user, reward.coins || 0, `Quest Reward: ${mission.title}`, true);
      const xpRes = awardXPWithCap(user, reward.xp || 0, `Quest Reward: ${mission.title}`, true);
      totalCoins += coinsGiven;
      totalXP += xpRes.actual || 0;
      if (xpRes.leveledUp) leveledUp = true;
      if (reward.chestType) {
        user.treasureChests.push({ type: reward.chestType, earnedAt: new Date(), opened: false });
        chestsAwarded.push(reward.chestType);
      }
      claimedTitles.push(mission.title);
      await mission.save();
    }

    if (claimedTitles.length === 0) {
      return res.status(400).json({ message: 'No completed unclaimed daily quests right now.' });
    }

    checkAndAwardBadges(user);
    await user.save();

    await Promise.all([
      GamificationEvent.create({
        userId: user._id,
        eventType: 'mission_completed',
        coinsChange: totalCoins,
        xpChange: totalXP,
        reason: `Claimed ${claimedTitles.length} Daily Quests: ${claimedTitles.join(', ')}`,
        metadata: { chestsAwarded, count: claimedTitles.length }
      }),
      totalCoins > 0
        ? recordBankTransaction({
            userId: user._id,
            accountType: (user.role === 'admin' || user.role === 'mentor') ? 'mentor' : 'student',
            direction: 'credit',
            category: 'mission_reward',
            amount: totalCoins,
            balanceAfter: user.coins || 0,
            counterpartyName: 'SRSMS Daily Quest Board',
            description: `Bulk claimed ${claimedTitles.length} Daily Quests (+${totalCoins} Coins)`
          })
        : Promise.resolve()
    ]);

    res.json({
      success: true,
      claimedCount: claimedTitles.length,
      claimedTitles,
      coinsAwarded: totalCoins,
      xpAwarded: totalXP,
      chestsAwarded,
      leveledUp,
      newCoins: user.coins
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ════════════════════════════════════════════════
//  LEADERBOARDS
// ════════════════════════════════════════════════

// @desc    Get leaderboard by type
// @route   GET /api/gamification/leaderboards/:type
const getLeaderboard = async (req, res) => {
  try {
    const { type } = req.params;
    const limit = parseInt(req.query.limit) || 50;

    let sortField;
    switch (type) {
      case 'coins':      sortField = { coins: -1 }; break;
      case 'xp':         sortField = { points: -1 }; break;
      case 'coding':     sortField = { totalLeetcodeSubmissions: -1 }; break;
      case 'attendance': sortField = { attendanceStreak: -1 }; break;
      case 'weekly':     sortField = { weeklyXP: -1 }; break;
      case 'monthly':    sortField = { monthlyXP: -1 }; break;
      default:           sortField = { points: -1 }; break;
    }

    let studentFilter = { role: 'student' };
    const { batchId } = req.query;
    if (batchId && batchId !== 'all') {
      const Enrollment = require('../models/Enrollment');
      const enrollments = await Enrollment.find({ 
        batchId, 
        status: { $regex: /^approved$/i } 
      }).select('studentId').lean();
      const studentIds = enrollments.map(e => e.studentId);
      studentFilter._id = { $in: studentIds };
    }

    const students = await User.find(studentFilter)
      .select('name equippedAvatar currentTitle profileBorder currentNamecolor equippedPet equippedEffect league level coins points totalLeetcodeSubmissions attendanceStreak weeklyXP monthlyXP badges')
      .sort(sortField)
      .limit(limit)
      .lean();

    const leaderboard = students.map((s, i) => ({
      rank: i + 1,
      _id: s._id,
      name: s.name,
      equippedAvatar: s.equippedAvatar,
      currentTitle: s.currentTitle,
      profileBorder: s.profileBorder,
      currentNamecolor: s.currentNamecolor || '',
      equippedPet: s.equippedPet || '',
      equippedEffect: s.equippedEffect || '',
      league: s.league,
      level: s.level,
      coins: s.coins || 0,
      value: type === 'coins' ? s.coins
           : type === 'coding' ? s.totalLeetcodeSubmissions
           : type === 'attendance' ? s.attendanceStreak
           : type === 'weekly' ? s.weeklyXP
           : type === 'monthly' ? s.monthlyXP
           : s.points,
      badgeCount: (s.badges || []).length
    }));

    res.json(leaderboard);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ════════════════════════════════════════════════
//  ACHIEVEMENTS
// ════════════════════════════════════════════════

// @desc    Get all achievements with progress
// @route   GET /api/gamification/achievements
const getAchievements = async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    await reconcileStaleDisciplinaryFreezes({ userDoc: user });

    const { badgesList, SECRET_ACHIEVEMENTS } = require('../utils/gamification');
    const claimedSet = new Set(user.claimedAchievementBonuses || []);

    const achievements = badgesList.map(badge => {
      const unlocked = (user.badges || []).find(b => b.name === badge.name);
      const rarity = badge.rarity || 'Common';
      const reward = getAchievementReward(rarity);
      const prog = getBadgeProgress(badge.name, user);
      const bonusClaimed = claimedSet.has(badge.name);
      const bonusClaimable = Boolean(unlocked) && !bonusClaimed;
      return {
        name: badge.name,
        icon: badge.icon,
        iconKey: prog.iconKey,
        category: prog.category,
        description: badge.description,
        rarity,
        unlocked: !!unlocked,
        unlockedAt: unlocked?.unlockedAt || null,
        isSecret: false,
        progressCurrent: unlocked ? prog.target : prog.current,
        progressTarget: prog.target,
        bonusCoins: reward.coins,
        bonusXP: reward.xp,
        bonusClaimed,
        bonusClaimable
      };
    });

    // Secret achievements — only show name/icon if unlocked
    const secretAchievements = SECRET_ACHIEVEMENTS.map(sa => {
      const unlocked = (user.secretAchievements || []).find(s => s.name === sa.name);
      const rarity = sa.rarity || 'Rare';
      const reward = getAchievementReward(rarity);
      const bonusClaimed = claimedSet.has(sa.name);
      const bonusClaimable = Boolean(unlocked) && !bonusClaimed;
      return {
        name: unlocked ? sa.name : 'Hidden Achievement',
        realName: unlocked ? sa.name : null,
        icon: unlocked ? sa.icon : '',
        iconKey: unlocked ? 'secret_unlocked' : 'secret_locked',
        category: 'secret',
        description: unlocked ? sa.description : 'Keep exploring SRSMS to reveal this achievement',
        rarity,
        unlocked: !!unlocked,
        unlockedAt: unlocked?.unlockedAt || null,
        isSecret: true,
        progressCurrent: unlocked ? 1 : 0,
        progressTarget: 1,
        bonusCoins: reward.coins,
        bonusXP: reward.xp,
        bonusClaimed,
        bonusClaimable
      };
    });

    const all = [...achievements, ...secretAchievements];
    const totalUnlocked = all.filter(a => a.unlocked).length;
    const claimableList = all.filter(a => a.bonusClaimable);
    const totalClaimableCoins = claimableList.reduce((sum, a) => sum + (a.bonusCoins || 0), 0);
    const totalClaimableXP = claimableList.reduce((sum, a) => sum + (a.bonusXP || 0), 0);
    const totalBonusEarnedCoins = all.filter(a => a.bonusClaimed).reduce((sum, a) => sum + (a.bonusCoins || 0), 0);

    res.json({
      achievements: all,
      totalUnlocked,
      totalAchievements: all.length,
      completionPct: Math.round((totalUnlocked / Math.max(1, all.length)) * 100),
      totalClaimableCount: claimableList.length,
      totalClaimableCoins,
      totalClaimableXP,
      totalBonusEarnedCoins
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Claim achievement unlock bonus coins & XP (single or claimAll)
// @route   POST /api/gamification/achievements/claim
const claimAchievementBonus = async (req, res) => {
  try {
    const { badgeName, claimAll } = req.body || {};
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    await reconcileStaleDisciplinaryFreezes({ userDoc: user });

    if (!Array.isArray(user.claimedAchievementBonuses)) {
      user.claimedAchievementBonuses = [];
    }
    const claimedSet = new Set(user.claimedAchievementBonuses);

    const unlockedRecords = [
      ...(user.badges || []).map(b => ({ name: b.name, rarity: b.rarity || 'Common' })),
      ...(user.secretAchievements || []).map(s => ({ name: s.name, rarity: s.rarity || 'Rare' }))
    ];
    const uniqueUnlocked = [];
    const seen = new Set();
    for (const rec of unlockedRecords) {
      if (!rec.name || seen.has(rec.name)) continue;
      seen.add(rec.name);
      uniqueUnlocked.push(rec);
    }

    const targets = claimAll
      ? uniqueUnlocked.filter(u => !claimedSet.has(u.name))
      : uniqueUnlocked.filter(u => u.name === badgeName && !claimedSet.has(u.name));

    if (targets.length === 0) {
      return res.status(400).json({ message: 'No claimable achievement bonus available.' });
    }

    let coinsAwarded = 0;
    let xpAwarded = 0;
    let leveledUp = false;
    let newLevel = user.level || 1;
    const claimedBadges = [];

    for (const t of targets) {
      const reward = getAchievementReward(t.rarity);
      const reason = `Achievement Bonus (${t.rarity}): ${t.name}`;
      const coinsGiven = awardCoinsWithCap(user, reward.coins, reason, true);
      const xpRes = awardXPWithCap(user, reward.xp, reason, true);
      coinsAwarded += coinsGiven;
      xpAwarded += xpRes.actual || 0;
      if (xpRes.leveledUp) {
        leveledUp = true;
        newLevel = xpRes.newLevel;
      }
      user.claimedAchievementBonuses.push(t.name);
      claimedSet.add(t.name);
      claimedBadges.push(t.name);
    }

    await user.save();

    await Promise.all([
      GamificationEvent.create({
        userId: user._id,
        eventType: 'achievement_bonus',
        coinsChange: coinsAwarded,
        xpChange: xpAwarded,
        reason: claimedBadges.length === 1
          ? `Claimed Achievement Bonus: ${claimedBadges[0]}`
          : `Claimed ${claimedBadges.length} Achievement Bonuses`,
        metadata: { claimedBadges }
      }),
      coinsAwarded > 0
        ? recordBankTransaction({
            userId: user._id,
            accountType: (user.role === 'admin' || user.role === 'mentor') ? 'mentor' : 'student',
            direction: 'credit',
            category: 'achievement_bonus',
            amount: coinsAwarded,
            balanceAfter: user.coins || 0,
            counterpartyName: 'SRSMS Achievements Vault',
            description: claimedBadges.length === 1
              ? `Achievement Bonus: ${claimedBadges[0]} (+${coinsAwarded} Coins)`
              : `Bulk Claimed ${claimedBadges.length} Achievement Bonuses (+${coinsAwarded} Coins)`
          })
        : Promise.resolve()
    ]);

    res.json({
      success: true,
      claimedBadges,
      coinsAwarded,
      xpAwarded,
      newCoins: user.coins,
      leveledUp,
      newLevel
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get authoritative live gamification earning guide data
// @route   GET /api/gamification/guide
const getGamificationGuide = async (req, res) => {
  try {
    const todayStr = getISTDateStr();
    const guide = buildGamificationGuideData();
    let festivalDates = [];
    if (req.user?._id) {
      const Enrollment = require('../models/Enrollment');
      const Batch = require('../models/Batch');
      const enrs = await Enrollment.find({ studentId: req.user._id, status: 'approved' }).select('batchId').lean();
      const batchIds = enrs.map(e => e.batchId).filter(Boolean);
      if (batchIds.length > 0) {
        const batches = await Batch.find({ _id: { $in: batchIds } }).select('festivalDates').lean();
        festivalDates = batches.flatMap(b => Array.isArray(b?.festivalDates) ? b.festivalDates : []);
      }
    }
    const special = resolveSpecialDayContext({ dateStr: todayStr, festivalDates });
    res.json({
      ...guide,
      spinTicketPrice: SPIN_TICKET_PRICE,
      mysteryBoxPrices: MYSTERY_BOX_PRICES,
      weeklyMysteryBoxLimit: 1,
      mysteryBoxPurchasedThisWeek: (user.role === 'admin' || user.role === 'mentor')
        ? false
        : (user.lastMysteryBoxPurchaseWeek === getISTWeekKey(new Date())),
      weeklyMysteryBoxLeft: (user.role === 'admin' || user.role === 'mentor')
        ? 1
        : (user.lastMysteryBoxPurchaseWeek === getISTWeekKey(new Date()) ? 0 : 1),
      pendingSrstPopup: (
        user.role === 'student' &&
        user.pendingSrstPopup &&
        user.pendingSrstPopup.seen === false &&
        Number(user.pendingSrstPopup.taxAmount || 0) > 0
      )
        ? user.pendingSrstPopup
        : null,
      festivalBonusMultiplier: FESTIVAL_SPECIAL_BONUS_MULTIPLIER,
      isSundaySpecial: special.isSundaySpecial,
      isFestivalSpecial: special.isFestivalSpecial,
      festivalName: special.festivalName,
      specialType: special.specialType,
      specialTheme: special.theme,
      specialDateStr: todayStr
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const setCustomAvatar = async (req, res) => {
  try {
    const { avatarUrl } = req.body;
    if (!avatarUrl) {
      return res.status(400).json({ message: 'Avatar URL is required' });
    }

    const { isStudentRankOne } = require('./analyticsController');
    const isRankOne = await isStudentRankOne(req.user._id);

    if (!isRankOne) {
      return res.status(403).json({ message: 'Only Rank #1 on the leaderboard is allowed to keep/use a custom photo.' });
    }

    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    await reconcileStaleDisciplinaryFreezes({ userDoc: user });

    user.equippedAvatar = avatarUrl;
    await user.save();

    res.json({ message: 'Custom photo equipped successfully!', equippedAvatar: user.equippedAvatar });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getPublicStudentProfile = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ message: 'Student not found' });
    }
    const student = await User.findById(req.params.id)
      .select('name email role coins points equippedAvatar currentTitle profileBorder currentTheme currentNamecolor equippedPet equippedEffect badges codingStreak leetcodeStreak totalProblemsSolved totalLeetcodeSubmissions unlockedAvatars unlockedBorders unlockedTitles unlockedThemes unlockedEffects unlockedNamecolors unlockedPets')
      .lean();
    if (!student) return res.status(404).json({ message: 'Student not found' });

    const levelStats = calculateLevel(student.points || 0);
    const league = getLeagueForLevel(levelStats.level);

    // Count total unlocked shop items
    const totalUnlockedItems = 
      (student.unlockedAvatars || []).length +
      (student.unlockedBorders || []).length +
      (student.unlockedTitles || []).length +
      (student.unlockedThemes || []).length +
      (student.unlockedEffects || []).length +
      (student.unlockedNamecolors || []).length +
      (student.unlockedPets || []).length;

    res.json({
      name: student.name,
      email: student.email,
      role: student.role,
      coins: student.coins || 0,
      points: student.points || 0,
      level: levelStats.level,
      league: league.name,
      leagueIcon: league.icon,
      leagueColor: league.color,
      equippedAvatar: student.equippedAvatar || '',
      currentTitle: student.currentTitle || '',
      profileBorder: student.profileBorder || '',
      currentTheme: student.currentTheme || '',
      currentNamecolor: student.currentNamecolor || '',
      equippedPet: student.equippedPet || '',
      equippedEffect: student.equippedEffect || '',
      badges: student.badges || [],
      codingStreak: student.codingStreak || student.leetcodeStreak || 0,
      totalProblemsSolved: student.totalProblemsSolved || student.totalLeetcodeSubmissions || 0,
      totalUnlockedItems,
      ...levelStats
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// Admin CRUD on Shop Items
// @desc    Get all shop catalog for Admin (both active and inactive)
// @route   GET /api/gamification/admin/shop
const getAdminShopCatalog = async (req, res) => {
  try {
    const items = await ShopItem.find({}).sort({ category: 1, sortOrder: 1, cost: 1 }).lean();
    res.json(items);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Add a shop item
// @route   POST /api/gamification/admin/shop
const addShopItem = async (req, res) => {
  try {
    const {
      name,
      category,
      rarity,
      cost,
      isPurchasable,
      achievementRequired,
      imageUrl,
      value,
      description,
      isLimited,
      availableUntil,
      isActive,
      requiredLevel,
      sortOrder
    } = req.body;

    const newItem = await ShopItem.create({
      name,
      category,
      rarity,
      cost,
      isPurchasable: isPurchasable !== undefined ? isPurchasable : true,
      achievementRequired: achievementRequired || '',
      imageUrl: imageUrl || '',
      value: value || '',
      description: description || '',
      isLimited: isLimited !== undefined ? isLimited : false,
      availableUntil: availableUntil || null,
      isActive: isActive !== undefined ? isActive : true,
      requiredLevel: requiredLevel || 1,
      sortOrder: sortOrder || 0
    });

    res.status(201).json(newItem);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    Edit a shop item
// @route   PUT /api/gamification/admin/shop/:id
const editShopItem = async (req, res) => {
  try {
    const { id } = req.params;
    const item = await ShopItem.findById(id);

    if (!item) {
      return res.status(404).json({ message: 'Shop item not found' });
    }

    const oldImageUrl = item.imageUrl;
    const oldValue = item.value;

    const updatedFields = { ...req.body };
    delete updatedFields._id;
    delete updatedFields.__v;
    delete updatedFields.createdAt;
    delete updatedFields.updatedAt;
    
    // Explicitly update fields to handle booleans & updated values
    Object.keys(updatedFields).forEach(key => {
      if (updatedFields[key] !== undefined) {
        item[key] = updatedFields[key];
      }
    });

    // If imageUrl is updated, ensure both imageUrl and value are synced for avatars/pets
    if (updatedFields.imageUrl && (item.category === 'avatar' || item.category === 'pet')) {
      item.imageUrl = updatedFields.imageUrl;
      if (!updatedFields.value || updatedFields.value === oldValue) {
        item.value = updatedFields.imageUrl;
      }
    }

    const updatedItem = await item.save();

    // Retroactive update: If avatar or pet photo was changed, sync for students who equipped it
    if (updatedFields.imageUrl && (item.category === 'avatar' || item.category === 'pet')) {
      const newImg = updatedFields.imageUrl;
      const targets = [oldImageUrl, oldValue].filter(Boolean);
      
      if (targets.length > 0) {
        if (item.category === 'avatar') {
          // Update equipped avatar for all users who had the old avatar equipped
          await User.updateMany(
            { equippedAvatar: { $in: targets } },
            { $set: { equippedAvatar: newImg } }
          );
          // Also update in unlockedAvatars so they don't lose unlock status
          await User.updateMany(
            { unlockedAvatars: { $in: targets } },
            { $addToSet: { unlockedAvatars: newImg } }
          );
        } else if (item.category === 'pet') {
          await User.updateMany(
            { equippedPet: { $in: targets } },
            { $set: { equippedPet: newImg } }
          );
          await User.updateMany(
            { unlockedPets: { $in: targets } },
            { $addToSet: { unlockedPets: newImg } }
          );
        }
      }
    }

    res.json(updatedItem);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    Delete a shop item
// @route   DELETE /api/gamification/admin/shop/:id
const deleteShopItem = async (req, res) => {
  try {
    const { id } = req.params;
    const item = await ShopItem.findByIdAndDelete(id);

    if (!item) {
      return res.status(404).json({ message: 'Shop item not found' });
    }

    res.json({ message: 'Shop item deleted successfully', id });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Admin manual coin and XP allocation (single student or entire batch)
// @route   POST /api/gamification/admin/allocate-coins
// @access  Private/Admin
const allocateCoinsAndXP = async (req, res) => {
  try {
    const { targetType, studentId, batchId, coins = 0, xp = 0, reason } = req.body;

    if (!reason || !reason.trim()) {
      return res.status(400).json({ message: 'Please provide a valid reason or note for this allocation.' });
    }

    const coinNum = parseInt(coins, 10) || 0;
    const xpNum = parseInt(xp, 10) || 0;

    if (coinNum === 0 && xpNum === 0) {
      return res.status(400).json({ message: 'Please specify coins or XP to allocate.' });
    }

    let affectedStudents = [];

    if (targetType === 'single') {
      if (!studentId) return res.status(400).json({ message: 'Please select a student' });
      const student = await User.findById(studentId);
      if (!student) return res.status(404).json({ message: 'Student not found' });
      affectedStudents = [student];
    } else if (targetType === 'batch') {
      if (!batchId) return res.status(400).json({ message: 'Please select a batch' });
      const Enrollment = require('../models/Enrollment');
      const enrollments = await Enrollment.find({ batchId, status: 'approved' }).select('studentId');
      const studentIds = enrollments.map(e => e.studentId);
      affectedStudents = await User.find({ 
        $or: [
          { _id: { $in: studentIds } },
          { batchId: batchId, role: 'student' }
        ]
      });
      if (affectedStudents.length === 0) {
        return res.status(400).json({ message: 'No students found enrolled in the selected batch.' });
      }
    } else {
      return res.status(400).json({ message: 'Invalid target type. Must be "single" or "batch".' });
    }

    const { awardCoinsWithCap, awardXPWithCap, checkAndAwardBadges } = require('../utils/gamification');

    const updatePromises = affectedStudents.map(async (student) => {
      if (coinNum > 0) {
        awardCoinsWithCap(student, coinNum, `Admin Allocation: ${reason.trim()}`, true);
      } else if (coinNum < 0) {
        student.coins = Math.max(0, (student.coins || 0) + coinNum);
        addRewardHistory(student, 'deduction', coinNum, `Admin Deduction: ${reason.trim()}`);
      }

      if (xpNum > 0) {
        awardXPWithCap(student, xpNum, `Admin Allocation: ${reason.trim()}`, true);
      } else if (xpNum < 0) {
        student.points = Math.max(0, (student.points || 0) + xpNum);
        addRewardHistory(student, 'xp_deduction', xpNum, `Admin Deduction: ${reason.trim()}`);
      }

      checkAndAwardBadges(student);
      await student.save();

      // Log Gamification Event
      await GamificationEvent.create({
        userId: student._id,
        eventType: coinNum >= 0 ? 'coins_earned' : 'coins_spent',
        coinsChange: coinNum,
        xpChange: xpNum,
        reason: `Admin Allocation (${req.user?.name || 'Admin'}): ${reason.trim()}`,
        metadata: {
          allocatedBy: req.user?._id,
          targetType,
          batchId: batchId || null
        }
      });

      return {
        _id: student._id,
        name: student.name,
        coins: student.coins,
        points: student.points,
        level: student.level,
        league: student.league
      };
    });

    const results = await Promise.all(updatePromises);

    res.json({
      success: true,
      message: `Successfully allocated ${coinNum >= 0 ? `+${coinNum}` : coinNum} Coins and ${xpNum >= 0 ? `+${xpNum}` : xpNum} XP to ${results.length} student(s).`,
      count: results.length,
      students: results
    });
  } catch (error) {
    console.error('Error allocating coins:', error);
    res.status(500).json({ message: error.message || 'Failed to allocate coins.' });
  }
};

// @desc    Get gamification audit events
// @route   GET /api/gamification/admin/events
// @access  Private/Admin
const getAdminGamificationEvents = async (req, res) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 50;
    const events = await GamificationEvent.find()
      .populate('userId', 'name rollNumber email profileImage equippedAvatar batchId')
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    res.json(events);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Acknowledge daily 10 AM SRST (SaRu Service Tax) student popup
// @route   POST /api/gamification/ack-srst-popup
const ackSrstPopup = async (req, res) => {
  try {
    await User.findByIdAndUpdate(req.user._id, {
      $set: { 'pendingSrstPopup.seen': true }
    });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Admin manual trigger / test for daily 10 AM SRST collection
// @route   POST /api/gamification/admin/run-daily-srst
const runDailySrstNow = async (req, res) => {
  try {
    const { processDailySrstCollection } = require('../utils/dailySrstHelper');
    const summary = await processDailySrstCollection({
      now: new Date(),
      force: Boolean(req.body?.force)
    });
    res.json({ success: true, ...summary });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

module.exports = {
  getGamificationStatus,
  claimDailyLogin,
  dailySpin,
  buySpinTicket,
  openChestEndpoint,
  buyChestEndpoint,
  buyDiamond,
  getStreaks,
  getRewardHistory,
  getShopCatalog,
  unlockShopItem,
  equipItem,
  getMissions,
  claimMissionReward,
  claimAllDailyQuests,
  getLeaderboard,
  getAchievements,
  claimAchievementBonus,
  getGamificationGuide,
  setCustomAvatar,
  getPublicStudentProfile,
  getAdminShopCatalog,
  addShopItem,
  editShopItem,
  deleteShopItem,
  allocateCoinsAndXP,
  getAdminGamificationEvents,
  ackSrstPopup,
  runDailySrstNow
};
