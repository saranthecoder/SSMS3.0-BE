// ═══════════════════════════════════════════════════
//  ADVANCED GAMIFICATION ENGINE
//  RPG-style leveling, leagues, streaks, chests, spin
// ═══════════════════════════════════════════════════

// ─── RPG Level Thresholds ───
const LEVEL_THRESHOLDS = [
  0,      // L1
  500,    // L2
  1200,   // L3
  2200,   // L4
  3500,   // L5
  5000,   // L6
  7000,   // L7
  9500,   // L8
  12500,  // L9
  16000,  // L10
  20000,  // L11
  24500,  // L12
  29500,  // L13
  35000,  // L14
  41000,  // L15
  48000,  // L16
  56000,  // L17
  65000,  // L18
  75000,  // L19
  86000   // L20
];
(() => {
  let current = 86000;
  let diff = 12000;
  for (let i = 21; i <= 500; i++) {
    current += diff;
    LEVEL_THRESHOLDS.push(current);
    diff += 1000;
  }
})();

const calculateLevel = (points) => {
  let level = 1;
  for (let i = 1; i < LEVEL_THRESHOLDS.length; i++) {
    if (points >= LEVEL_THRESHOLDS[i]) {
      level = i + 1;
    } else break;
  }
  const currentLevelXP = LEVEL_THRESHOLDS[level - 1] || 0;
  const nextLevelXP = LEVEL_THRESHOLDS[level] || currentLevelXP + 1000;
  const xpInLevel = points - currentLevelXP;
  const levelTargetXP = nextLevelXP - currentLevelXP;
  const pct = levelTargetXP > 0 ? Math.max(0, Math.min(100, Math.round((xpInLevel / levelTargetXP) * 100))) : 100;
  return { level, points, currentLevelXP, nextLevelXP, xpInLevel, levelTargetXP, pct };
};

// ─── League Thresholds (20 Tiers, Levels 1 to 500) ───
const LEAGUES = [
  { name: 'Bronze',      minLevel: 1,   icon: '🥉', color: '#CD7F32' },
  { name: 'Silver',      minLevel: 6,   icon: '🥈', color: '#C0C0C0' },
  { name: 'Gold',        minLevel: 11,  icon: '🥇', color: '#FFD700' },
  { name: 'Platinum',    minLevel: 15,  icon: '💎', color: '#67E8F9' },
  { name: 'Diamond',     minLevel: 20,  icon: '💠', color: '#38BDF8' },
  { name: 'Master',      minLevel: 30,  icon: '🏆', color: '#9B59B6' },
  { name: 'Grandmaster', minLevel: 45,  icon: '⚡', color: '#F43F5E' },
  { name: 'Legend',      minLevel: 60,  icon: '👑', color: '#FF6B35' },
  { name: 'Mythic',      minLevel: 80,  icon: '🌟', color: '#EC4899' },
  { name: 'Champion',    minLevel: 100, icon: '🏅', color: '#10B981' },
  { name: 'Celestial',   minLevel: 120, icon: '🌌', color: '#6366F1' },
  { name: 'Immortal',    minLevel: 140, icon: '🔥', color: '#A855F7' },
  { name: 'Titan',       minLevel: 160, icon: '🛡️', color: '#0EA5E9' },
  { name: 'Vanguard',    minLevel: 185, icon: '⚔️', color: '#14B8A6' },
  { name: 'Ascendant',   minLevel: 210, icon: '✨', color: '#22C55E' },
  { name: 'Ethereal',    minLevel: 240, icon: '💫', color: '#C084FC' },
  { name: 'Sovereign',   minLevel: 270, icon: '🔱', color: '#E11D48' },
  { name: 'Paragon',     minLevel: 310, icon: '💠', color: '#3B82F6' },
  { name: 'Eternal',     minLevel: 360, icon: '♾️', color: '#D946EF' },
  { name: 'Apex',        minLevel: 450, icon: '☄️', color: '#FBBF24' }
];

const getLeagueForLevel = (level) => {
  let league = LEAGUES[0];
  for (const l of LEAGUES) {
    if (level >= l.minLevel) league = l;
  }
  return league;
};

// ─── Daily Login Rewards (Flat 20 XP / 10 Coins, with week bonus chest/badge) ───
const DAILY_LOGIN_REWARDS = [
  { day: 1, coins: 10,  xp: 20  },
  { day: 2, coins: 10,  xp: 20  },
  { day: 3, coins: 10,  xp: 20  },
  { day: 4, coins: 10,  xp: 20  },
  { day: 5, coins: 10,  xp: 20  },
  { day: 6, coins: 10,  xp: 20  },
  { day: 7, coins: 10,  xp: 20, chest: 'Silver', badge: { name: 'Weekly Warrior', icon: '📅', description: '7-day login streak!' } }
];

// ─── Coding Streak Milestones ───
const CODING_STREAK_MILESTONES = [
  { days: 3,   coins: 250,   xp: 500 },
  { days: 7,   coins: 600,   xp: 1200 },
  { days: 14,  coins: 1400,  xp: 2800,  chest: 'Silver' },
  { days: 21,  coins: 2250,  xp: 4500,  chest: 'Silver' },
  { days: 30,  coins: 4000,  xp: 8000,  chest: 'Gold',      badge: { name: 'Coding Legend', icon: '🔥', description: '30-day coding streak!', rarity: 'Epic' } },
  { days: 45,  coins: 6500,  xp: 13000, chest: 'Gold' },
  { days: 60,  coins: 10000, xp: 20000, chest: 'Diamond',   badge: { name: 'Coding Master', icon: '💻', description: '60-day coding streak!', rarity: 'Legendary' } },
  { days: 90,  coins: 15000, xp: 30000, chest: 'Diamond',   badge: { name: 'Code Centurion', icon: '⚔️', description: '90-day coding streak!', rarity: 'Legendary' } },
  { days: 120, coins: 25000, xp: 50000, chest: 'Legendary', badge: { name: 'Algorithm Titan', icon: '🏆', description: '120-day coding streak!', rarity: 'Mythic' } },
  { days: 180, coins: 45000, xp: 90000, chest: 'Legendary', badge: { name: 'Grandmaster Coder', icon: '👑', description: '180-day coding streak!', rarity: 'Mythic' } }
];

// ─── Attendance Milestones ───
const ATTENDANCE_MILESTONES = [
  { days: 7,   coins: 600,   xp: 1200,  badge: { name: 'Punctual Student', icon: '⏰', description: '7-day attendance streak!', rarity: 'Common' } },
  { days: 15,  coins: 1500,  xp: 3000,  chest: 'Silver' },
  { days: 30,  coins: 3500,  xp: 7000,  chest: 'Gold',      badge: { name: 'Perfect Attendance', icon: '📋', description: '30-day attendance streak!', rarity: 'Rare' } },
  { days: 45,  coins: 6000,  xp: 12000, chest: 'Gold' },
  { days: 60,  coins: 9000,  xp: 18000, chest: 'Diamond',   badge: { name: 'Attendance Sovereign', icon: '👑', description: '60-day attendance streak!', rarity: 'Legendary' } },
  { days: 90,  coins: 14000, xp: 28000, chest: 'Diamond',   badge: { name: 'Ironclad Presence', icon: '🛡️', description: '90-day attendance streak!', rarity: 'Legendary' } },
  { days: 120, coins: 21000, xp: 42000, chest: 'Legendary', badge: { name: 'Discipline Champion', icon: '🏅', description: '120-day attendance streak!', rarity: 'Mythic' } },
  { days: 180, coins: 32000, xp: 64000, chest: 'Legendary', badge: { name: 'SRSMS Immortal', icon: '🌟', description: '180-day attendance streak!', rarity: 'Mythic' } }
];

// ─── Mock Drive Performance Rewards (by % / Letter Grade) ───
const MOCK_DRIVE_REWARDS = [
  { grade: 'S+',            range: '>= 95%',          coins: 10000, xp: 20000 },
  { grade: 'S',             range: '90–94%',          coins: 7500,  xp: 15000 },
  { grade: 'A+',            range: '85–89%',          coins: 5500,  xp: 11000 },
  { grade: 'A',             range: '80–84%',          coins: 4000,  xp: 8000 },
  { grade: 'B',             range: '70–79%',          coins: 2500,  xp: 5000 },
  { grade: 'C',             range: '60–69%',          coins: 1500,  xp: 3000 },
  { grade: 'D',             range: '50–59%',          coins: 800,   xp: 1600 },
  { grade: 'Participation', range: '< 50% / Attended', coins: 400,  xp: 800 }
];

const getMockDriveReward = (letterGrade) => {
  const normalized = (letterGrade || '').toString().trim().toUpperCase();
  const match = MOCK_DRIVE_REWARDS.find((r) => r.grade.toUpperCase() === normalized);
  return match || MOCK_DRIVE_REWARDS[MOCK_DRIVE_REWARDS.length - 1];
};

// ─── Daily Caps (Anti-Cheat adjusted to daily activity maximums) ───
const DAILY_COIN_CAP = 300;
const DAILY_XP_CAP = 700;

const toISTDateKey = (date) => {
  if (!date) return '';
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // YYYY-MM-DD
};

const isSameDay = (d1, d2) => {
  if (!d1 || !d2) return false;
  return toISTDateKey(d1) === toISTDateKey(d2);
};

const isYesterday = (date) => {
  if (!date) return false;
  const nowKey = toISTDateKey(new Date());
  const dateKey = toISTDateKey(date);
  if (!nowKey || !dateKey) return false;
  const nowUTC = new Date(`${nowKey}T00:00:00Z`);
  const prevUTC = new Date(nowUTC.getTime() - 24 * 60 * 60 * 1000);
  return dateKey === prevUTC.toISOString().slice(0, 10);
};

const awardCoinsWithCap = (user, amount, reason, bypassCap = false) => {
  if (bypassCap) {
    user.coins += amount;
    addRewardHistory(user, 'coins', amount, reason);
    return amount;
  }
  const today = new Date();
  if (!isSameDay(user.dailyCoinsCap?.today, today)) {
    user.dailyCoinsCap = { today, earned: 0 };
  }
  const remaining = Math.max(0, DAILY_COIN_CAP - user.dailyCoinsCap.earned);
  const actual = Math.min(amount, remaining);
  if (actual > 0) {
    user.coins += actual;
    user.dailyCoinsCap.earned += actual;
    addRewardHistory(user, 'coins', actual, reason);
  }
  return actual;
};

const awardXPWithCap = (user, amount, reason, bypassCap = false) => {
  const today = new Date();
  let actual = amount;
  
  if (!bypassCap) {
    if (!isSameDay(user.dailyXPCap?.today, today)) {
      user.dailyXPCap = { today, earned: 0 };
    }
    const remaining = Math.max(0, DAILY_XP_CAP - user.dailyXPCap.earned);
    actual = Math.min(amount, remaining);
    if (actual > 0) {
      user.dailyXPCap.earned += actual;
    }
  }

  if (actual > 0) {
    user.points += actual;
    user.weeklyXP = (user.weeklyXP || 0) + actual;
    user.monthlyXP = (user.monthlyXP || 0) + actual;
    user.seasonXP = (user.seasonXP || 0) + actual;
    
    // Recalculate level
    const { level } = calculateLevel(user.points);
    const oldLevel = user.level || 1;
    user.level = level;
    
    // Update league
    const league = getLeagueForLevel(level);
    user.league = league.name;
    addRewardHistory(user, 'xp', actual, reason);
    return { actual, leveledUp: level > oldLevel, newLevel: level, league: league.name };
  }
  return { actual: 0, leveledUp: false };
};

const addRewardHistory = (user, type, amount, reason) => {
  if (!user.rewardHistory) user.rewardHistory = [];
  user.rewardHistory.unshift({ type, amount, reason, date: new Date() });
  // Keep only last 100 entries in user doc
  if (user.rewardHistory.length > 100) {
    user.rewardHistory = user.rewardHistory.slice(0, 100);
  }
};

const { MYSTERY_BOX_PRICES } = require('./gamificationCatalog');

// ─── Treasure Chests / Mystery Boxes (Min 0 • 75% <= Buy Price / 25% > Buy Price) ───
const CHEST_TYPES = {
  Bronze:    { coins: [0, 1500],  xp: [0, 0], rareDrop: 0.20, buyPrice: MYSTERY_BOX_PRICES.Bronze },
  Silver:    { coins: [0, 6000],  xp: [0, 0], rareDrop: 0.30, buyPrice: MYSTERY_BOX_PRICES.Silver },
  Gold:      { coins: [0, 18000], xp: [0, 0], rareDrop: 0.45, buyPrice: MYSTERY_BOX_PRICES.Gold },
  Diamond:   { coins: [0, 40000], xp: [0, 0], rareDrop: 0.70, buyPrice: MYSTERY_BOX_PRICES.Diamond },
  Legendary: { coins: [0, 90000], xp: [0, 0], rareDrop: 1.00, buyPrice: MYSTERY_BOX_PRICES.Legendary }
};

const openChest = (chestType) => {
  const chest = CHEST_TYPES[chestType] || CHEST_TYPES.Bronze;
  const maxCoins = chest.coins[1];
  const buyPrice = Math.min(maxCoins - 1, Math.max(0, Number(chest.buyPrice) || 0));

  // 75% chance: 0 or <= buyPrice (with 20% of the low bucket returning exactly 0)
  // 25% chance: strictly above buyPrice up to maxCoins
  const isHighRoll = Math.random() >= 0.75;
  let coins;
  if (isHighRoll) {
    coins = randomInRange(buyPrice + 1, maxCoins);
  } else {
    coins = Math.random() < 0.20 ? 0 : randomInRange(0, buyPrice);
  }

  const jackpotMinCoins = Math.floor(buyPrice + (maxCoins - buyPrice) * 0.75);
  const isJackpot = isHighRoll && coins >= jackpotMinCoins;
  const xp = 0; // Mystery Boxes award coins & rare items only (no XP)
  const rewards = { coins, xp, isJackpot, items: [] };

  if (chestType === 'Legendary' || chestType === 'Diamond') {
    const eliteItems = [
      { type: 'pet', name: 'Kurama Fox Pet', icon: '🦊', value: 'Kurama' },
      { type: 'pet', name: 'Phoenix Pet', icon: '🐦', value: 'Phoenix' },
      { type: 'border', name: 'Void Obsidian Ring', icon: '🖼️', value: 'void-obsidian' },
      { type: 'border', name: 'Phantom Flame Ring', icon: '🖼️', value: 'phantom-flame' },
      { type: 'effect', name: 'Domain Expansion Void', icon: '✨', value: 'domain-expansion' },
      { type: 'title', name: 'Shadow Monarch', icon: '🏆', value: 'Shadow Monarch' },
      { type: 'badge', name: 'Legendary Opener', icon: '🏆', description: 'Opened a High-Tier Mystery Box!' }
    ];
    if (chestType === 'Legendary' || Math.random() < chest.rareDrop) {
      rewards.items.push(eliteItems[Math.floor(Math.random() * eliteItems.length)]);
    }
  } else if (Math.random() < chest.rareDrop) {
    const rareItems = [
      { type: 'title', name: getRandomTitle(), icon: '🏷️' },
      { type: 'border', name: getRandomBorder(), icon: '🖼️' },
      { type: 'effect', name: 'Aurora Veil Aura', icon: '🌌', value: 'aurora-veil' }
    ];
    rewards.items.push(rareItems[Math.floor(Math.random() * rareItems.length)]);
  }
  return rewards;
};

const randomInRange = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

const getRandomTitle = () => {
  const titles = ['Problem Solver', 'React Ninja', 'Bug Hunter', 'Hokage Coder', 'Pirate King', 'Code Optimizer'];
  return titles[Math.floor(Math.random() * titles.length)];
};

const getRandomBorder = () => {
  const borders = ['bronze-glow', 'silver-pulse', 'gold-shimmer', 'fire-ring', 'lightning-arc', 'galaxy-swirl', 'solar-eclipse', 'prism-matrix'];
  return borders[Math.floor(Math.random() * borders.length)];
};

// ─── Spin Wheel (Boosted High-Value Rewards • 1 Free Spin/Day) ───
const DAILY_FREE_SPINS = 1;

const SPIN_WHEEL_SEGMENTS = [
  { label: '500 Coins',       reward: { coins: 500 },       weight: 18, color: '#3B82F6' },
  { label: '1,500 Coins',     reward: { coins: 1500 },      weight: 16, color: '#8B5CF6' },
  { label: '3,000 Coins',     reward: { coins: 3000 },      weight: 12, color: '#F59E0B' },
  { label: '10,000 Coins',    reward: { coins: 10000 },     weight: 6,  color: '#EF4444' },
  { label: '500 XP',          reward: { xp: 500 },          weight: 14, color: '#10B981' },
  { label: '1,500 XP',        reward: { xp: 1500 },         weight: 10, color: '#06B6D4' },
  { label: '2,000 Coins',     reward: { coins: 2000 },      weight: 10, color: '#EC4899' },
  { label: 'Gold Box',        reward: { chest: 'Gold' },    weight: 14, color: '#6366F1' }
];

const spinWheel = () => {
  const totalWeight = SPIN_WHEEL_SEGMENTS.reduce((acc, s) => acc + s.weight, 0);
  let rand = Math.random() * totalWeight;
  for (let i = 0; i < SPIN_WHEEL_SEGMENTS.length; i++) {
    rand -= SPIN_WHEEL_SEGMENTS[i].weight;
    if (rand <= 0) {
      return { segmentIndex: i, ...SPIN_WHEEL_SEGMENTS[i] };
    }
  }
  return { segmentIndex: 0, ...SPIN_WHEEL_SEGMENTS[0] };
};

// ─── Achievement Unlock Bonus Rewards (by rarity) ───
const ACHIEVEMENT_BONUS_BY_RARITY = Object.freeze({
  Common:    { coins: 100,  xp: 150 },
  Rare:      { coins: 300,  xp: 400 },
  Epic:      { coins: 750,  xp: 1000 },
  Legendary: { coins: 2000, xp: 2500 },
  Mythic:    { coins: 3500, xp: 5000 }
});

const getAchievementReward = (rarity = 'Common') => {
  return ACHIEVEMENT_BONUS_BY_RARITY[rarity] || ACHIEVEMENT_BONUS_BY_RARITY.Common;
};

const BADGE_META_MAP = {
  'First Login':        { category: 'login',      iconKey: 'login_first',       getProgress: (u) => ({ current: u.dailyLoginStreak || 0, target: 1 }) },
  'Weekly Warrior':     { category: 'login',      iconKey: 'login_week',        getProgress: (u) => ({ current: u.dailyLoginStreak || 0, target: 7 }) },
  'Monthly Devotee':    { category: 'login',      iconKey: 'login_month',       getProgress: (u) => ({ current: u.dailyLoginStreak || 0, target: 30 }) },
  'First Code':         { category: 'coding',     iconKey: 'code_first',        getProgress: (u) => ({ current: u.totalProblemsSolved || u.totalLeetcodeSubmissions || 0, target: 1 }) },
  'Problem Solver':     { category: 'coding',     iconKey: 'code_puzzle',       getProgress: (u) => ({ current: u.totalProblemsSolved || u.totalLeetcodeSubmissions || 0, target: 10 }) },
  'Century Coder':      { category: 'coding',     iconKey: 'code_century',      getProgress: (u) => ({ current: u.totalProblemsSolved || u.totalLeetcodeSubmissions || 0, target: 100 }) },
  'Code Warrior':       { category: 'coding',     iconKey: 'code_warrior',      getProgress: (u) => ({ current: u.totalProblemsSolved || u.totalLeetcodeSubmissions || 0, target: 500 }) },
  'Coding Titan':       { category: 'coding',     iconKey: 'code_titan',        getProgress: (u) => ({ current: u.totalProblemsSolved || u.totalLeetcodeSubmissions || 0, target: 1000 }) },
  'Streak Rookie':      { category: 'streak',     iconKey: 'streak_rookie',     getProgress: (u) => ({ current: u.codingStreak || u.leetcodeStreak || 0, target: 5 }) },
  'Streak Master':      { category: 'streak',     iconKey: 'streak_master',     getProgress: (u) => ({ current: u.codingStreak || u.leetcodeStreak || 0, target: 15 }) },
  'Coding Legend':      { category: 'streak',     iconKey: 'streak_legend',     getProgress: (u) => ({ current: u.codingStreak || u.leetcodeStreak || 0, target: 30 }) },
  'Coding Master':      { category: 'streak',     iconKey: 'streak_master_100', getProgress: (u) => ({ current: u.codingStreak || u.leetcodeStreak || 0, target: 100 }) },
  'Punctual Student':   { category: 'attendance', iconKey: 'att_7',             getProgress: (u) => ({ current: u.attendanceStreak || 0, target: 7 }) },
  'Perfect Attendance': { category: 'attendance', iconKey: 'att_30',            getProgress: (u) => ({ current: u.attendanceStreak || 0, target: 30 }) },
  'Coin Collector':     { category: 'wealth',     iconKey: 'wealth_100',        getProgress: (u) => ({ current: u.coins || 0, target: 100 }) },
  'Rich Student':       { category: 'wealth',     iconKey: 'wealth_500',        getProgress: (u) => ({ current: u.coins || 0, target: 500 }) },
  'Treasure Hunter':    { category: 'wealth',     iconKey: 'wealth_2000',       getProgress: (u) => ({ current: u.coins || 0, target: 2000 }) },
  'Millionaire':        { category: 'wealth',     iconKey: 'wealth_10000',      getProgress: (u) => ({ current: u.coins || 0, target: 10000 }) },
  'Level 5':            { category: 'level',      iconKey: 'level_5',           getProgress: (u) => ({ current: u.level || 1, target: 5 }) },
  'Level 10':           { category: 'level',      iconKey: 'level_10',          getProgress: (u) => ({ current: u.level || 1, target: 10 }) },
  'Level 25':           { category: 'level',      iconKey: 'level_25',          getProgress: (u) => ({ current: u.level || 1, target: 25 }) },
  'Level 50':           { category: 'level',      iconKey: 'level_50',          getProgress: (u) => ({ current: u.level || 1, target: 50 }) },
  'Shopaholic':         { category: 'shop',       iconKey: 'shop_5',            getProgress: (u) => ({ current: (u.unlockedAvatars || []).length, target: 5 }) },
  'Collector':          { category: 'shop',       iconKey: 'shop_15',           getProgress: (u) => ({ current: (u.unlockedAvatars || []).length + (u.unlockedBorders || []).length + (u.unlockedTitles || []).length, target: 15 }) },
  'Appreciated':        { category: 'mentor',     iconKey: 'mentor_10',         getProgress: (u) => ({ current: u.mentorPoints || 0, target: 10 }) },
  "Mentor's Choice":    { category: 'mentor',     iconKey: 'mentor_50',         getProgress: (u) => ({ current: u.mentorPoints || 0, target: 50 }) },
  'Silver League':      { category: 'league',     iconKey: 'league_silver',     getProgress: (u) => ({ current: u.level || 1, target: 6 }) },
  'Gold League':        { category: 'league',     iconKey: 'league_gold',       getProgress: (u) => ({ current: u.level || 1, target: 11 }) },
  'Diamond League':     { category: 'league',     iconKey: 'league_diamond',    getProgress: (u) => ({ current: u.level || 1, target: 20 }) },
  'Legend League':      { category: 'league',     iconKey: 'league_legend',     getProgress: (u) => ({ current: u.level || 1, target: 60 }) }
};

const getBadgeProgress = (badgeName, user = {}) => {
  const meta = BADGE_META_MAP[badgeName];
  if (!meta) return { category: 'special', iconKey: 'badge_default', current: 0, target: 1 };
  const p = meta.getProgress(user);
  return {
    category: meta.category,
    iconKey: meta.iconKey,
    current: Math.max(0, Math.min(p.target, Number(p.current) || 0)),
    target: Math.max(1, Number(p.target) || 1)
  };
};

const buildGamificationGuideData = () => {
  const { WORKLOAD_BONUS_TIERS, SUNDAY_SPECIAL_BONUS_MULTIPLIER } = require('./workloadBonusHelper');
  const leagues = LEAGUES.map((l, idx) => {
    const nextLeague = LEAGUES[idx + 1];
    const minLevel = l.minLevel;
    const maxLevel = nextLeague ? nextLeague.minLevel - 1 : null;
    const minXP = LEVEL_THRESHOLDS[minLevel - 1] || 0;
    const maxXP = nextLeague ? (LEVEL_THRESHOLDS[nextLeague.minLevel - 1] || 0) - 1 : null;
    return {
      name: l.name,
      color: l.color,
      minLevel,
      maxLevel,
      minXP,
      maxXP
    };
  });

  return {
    dailyCoinCap: DAILY_COIN_CAP,
    dailyXpCap: DAILY_XP_CAP,
    attendanceBase: { coins: 10, xp: 20, sundayMultiplier: 2 },
    dailyLoginRewards: DAILY_LOGIN_REWARDS.map(r => ({
      day: r.day,
      coins: r.coins,
      xp: r.xp,
      chest: r.chest || null
    })),
    leetcodeReward: { coins: 40, xp: 100 },
    taskReward: { coinsPerMark: 10, xpPerMark: 15, sundayMultiplier: 2, latePenaltyMarksPerHr: 1 },
    workloadBonusTiers: WORKLOAD_BONUS_TIERS,
    sundayBonusMultiplier: SUNDAY_SPECIAL_BONUS_MULTIPLIER,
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
    })),
    achievementBonuses: Object.entries(ACHIEVEMENT_BONUS_BY_RARITY).map(([rarity, reward]) => ({
      rarity,
      coins: reward.coins,
      xp: reward.xp
    })),
    dailyFreeSpins: DAILY_FREE_SPINS,
    spinWheelSegments: SPIN_WHEEL_SEGMENTS.map(s => ({
      label: s.label,
      color: s.color,
      reward: s.reward
    })),
    chestRanges: Object.entries(CHEST_TYPES).map(([type, cfg]) => ({
      type,
      minCoins: cfg.coins[0],
      maxCoins: cfg.coins[1],
      minXP: cfg.xp[0],
      maxXP: cfg.xp[1],
      rareDropPct: Math.round(cfg.rareDrop * 100)
    })),
    mockDriveRewards: MOCK_DRIVE_REWARDS,
    dailyQuests: [
      { key: 'daily_attendance', title: 'Daily Check-In Hero', coins: 250, xp: 100 },
      { key: 'daily_task', title: 'Daily Task Finisher', coins: 350, xp: 150 },
      { key: 'daily_leetcode', title: 'LeetCode Grind', coins: 400, xp: 180 },
      { key: 'daily_spin', title: 'Lucky Wheel Spinner', coins: 150, xp: 80, chest: 'Bronze' },
      { key: 'daily_quiz', title: 'Quiz / Consistency Star', coins: 300, xp: 150 },
      { key: 'daily_combo', title: 'All-Clear Daily Combo', coins: 500, xp: 250, chest: 'Silver' }
    ],
    leagues
  };
};

// ─── Expanded Badge Definitions ───
const badgesList = [
  // Login Badges
  { name: 'First Login',        icon: '🌟', description: 'Log in for the first time', rarity: 'Common',    check: (u) => (u.dailyLoginStreak || 0) >= 1 },
  { name: 'Weekly Warrior',     icon: '📅', description: '7-day login streak',        rarity: 'Common',    check: (u) => (u.dailyLoginStreak || 0) >= 7 },
  { name: 'Monthly Devotee',    icon: '📆', description: '30-day login streak',       rarity: 'Rare',      check: (u) => (u.dailyLoginStreak || 0) >= 30 },

  // Coding Badges
  { name: 'First Code',         icon: '💡', description: 'Solve your first coding problem',     rarity: 'Common',    check: (u) => (u.totalProblemsSolved || u.totalLeetcodeSubmissions || 0) >= 1 },
  { name: 'Problem Solver',     icon: '🧩', description: 'Solve 10 coding problems',            rarity: 'Common',    check: (u) => (u.totalProblemsSolved || u.totalLeetcodeSubmissions || 0) >= 10 },
  { name: 'Century Coder',      icon: '💯', description: 'Solve 100 coding problems',           rarity: 'Rare',      check: (u) => (u.totalProblemsSolved || u.totalLeetcodeSubmissions || 0) >= 100 },
  { name: 'Code Warrior',       icon: '⚔️', description: 'Solve 500 coding problems',           rarity: 'Epic',      check: (u) => (u.totalProblemsSolved || u.totalLeetcodeSubmissions || 0) >= 500 },
  { name: 'Coding Titan',       icon: '🗡️', description: 'Solve 1000 coding problems',          rarity: 'Legendary', check: (u) => (u.totalProblemsSolved || u.totalLeetcodeSubmissions || 0) >= 1000 },

  // Streak Badges
  { name: 'Streak Rookie',      icon: '🔥', description: '5-day coding streak',                rarity: 'Common',    check: (u) => (u.codingStreak || u.leetcodeStreak || 0) >= 5 },
  { name: 'Streak Master',      icon: '⚡', description: '15-day coding streak',               rarity: 'Rare',      check: (u) => (u.codingStreak || u.leetcodeStreak || 0) >= 15 },
  { name: 'Coding Legend',      icon: '🔥', description: '30-day coding streak',               rarity: 'Epic',      check: (u) => (u.codingStreak || u.leetcodeStreak || 0) >= 30 },
  { name: 'Coding Master',      icon: '💻', description: '100-day coding streak',              rarity: 'Legendary', check: (u) => (u.codingStreak || u.leetcodeStreak || 0) >= 100 },

  // Attendance Badges
  { name: 'Punctual Student',   icon: '⏰', description: '7-day attendance streak',            rarity: 'Common',    check: (u) => (u.attendanceStreak || 0) >= 7 },
  { name: 'Perfect Attendance', icon: '📋', description: '30-day attendance streak',           rarity: 'Rare',      check: (u) => (u.attendanceStreak || 0) >= 30 },

  // Wealth Badges
  { name: 'Coin Collector',     icon: '🪙', description: 'Accumulate 100 coins',               rarity: 'Common',    check: (u) => (u.coins || 0) >= 100 },
  { name: 'Rich Student',       icon: '💰', description: 'Accumulate 500 coins',               rarity: 'Common',    check: (u) => (u.coins || 0) >= 500 },
  { name: 'Treasure Hunter',    icon: '💎', description: 'Accumulate 2000 coins',              rarity: 'Rare',      check: (u) => (u.coins || 0) >= 2000 },
  { name: 'Millionaire',        icon: '🤑', description: 'Accumulate 10000 coins',             rarity: 'Epic',      check: (u) => (u.coins || 0) >= 10000 },

  // Level Badges
  { name: 'Level 5',            icon: '⭐', description: 'Reach Level 5',                      rarity: 'Common',    check: (u) => (u.level || 1) >= 5 },
  { name: 'Level 10',           icon: '🌟', description: 'Reach Level 10',                     rarity: 'Common',    check: (u) => (u.level || 1) >= 10 },
  { name: 'Level 25',           icon: '✨', description: 'Reach Level 25',                     rarity: 'Rare',      check: (u) => (u.level || 1) >= 25 },
  { name: 'Level 50',           icon: '🌠', description: 'Reach Level 50',                     rarity: 'Epic',      check: (u) => (u.level || 1) >= 50 },

  // Shop Badges
  { name: 'Shopaholic',         icon: '🛍️', description: 'Unlock 5 or more items',             rarity: 'Common',    check: (u) => (u.unlockedAvatars || []).length >= 5 },
  { name: 'Collector',          icon: '🎭', description: 'Unlock 15 items total',              rarity: 'Rare',      check: (u) => {
    const total = (u.unlockedAvatars || []).length + (u.unlockedBorders || []).length + (u.unlockedTitles || []).length;
    return total >= 15;
  }},

  // Mentor Badges
  { name: 'Appreciated',        icon: '🌺', description: 'Receive 10 mentor appreciation points', rarity: 'Common', check: (u) => (u.mentorPoints || 0) >= 10 },
  { name: "Mentor's Choice",    icon: '👨‍🏫', description: 'Receive 50 mentor appreciation points', rarity: 'Rare',   check: (u) => (u.mentorPoints || 0) >= 50 },

  // League Badges
  { name: 'Silver League',      icon: '🥈', description: 'Reach Silver league',                rarity: 'Common',    check: (u) => ['Silver','Gold','Platinum','Diamond','Master','Grandmaster','Legend'].includes(u.league) },
  { name: 'Gold League',        icon: '🥇', description: 'Reach Gold league',                  rarity: 'Rare',      check: (u) => ['Gold','Platinum','Diamond','Master','Grandmaster','Legend'].includes(u.league) },
  { name: 'Diamond League',     icon: '💠', description: 'Reach Diamond league',               rarity: 'Epic',      check: (u) => ['Diamond','Master','Grandmaster','Legend'].includes(u.league) },
  { name: 'Legend League',      icon: '👑', description: 'Reach Legend league',                 rarity: 'Legendary', check: (u) => u.league === 'Legend' }
];

// ─── Secret Achievements ───
const SECRET_ACHIEVEMENTS = [
  { name: 'Night Owl',      icon: '🦉', description: 'Log in after midnight for 7 days',        rarity: 'Rare' },
  { name: 'Weekend Warrior', icon: '🏋️', description: 'Complete tasks on 10 weekends',           rarity: 'Rare' },
  { name: 'Bug Hunter',     icon: '🐛', description: 'Fix 50 bugs (rejected then accepted)',    rarity: 'Epic' },
  { name: 'Marathon Coder',  icon: '🏃', description: '8-hour continuous coding session',        rarity: 'Epic' },
  { name: 'Perfectionist',  icon: '💯', description: 'Score 100% on 20 tasks',                 rarity: 'Legendary' },
  { name: 'Never Give Up',  icon: '💪', description: 'Fail 5 mock drives then pass one',       rarity: 'Epic' },
  { name: 'Silent Genius',  icon: '🤫', description: 'Top 5 rank with perfect attendance',     rarity: 'Legendary' }
];

const checkAndAwardBadges = (user) => {
  let newBadges = [];
  const currentBadgeNames = new Set((user.badges || []).map(b => b.name));

  badgesList.forEach(badge => {
    if (!currentBadgeNames.has(badge.name) && badge.check(user)) {
      const newBadge = {
        name: badge.name,
        icon: badge.icon,
        description: badge.description,
        rarity: badge.rarity || 'Common',
        unlockedAt: new Date()
      };
      user.badges.push(newBadge);
      newBadges.push(newBadge);
    }
  });

  return newBadges;
};

// ─── All Available Titles ───
const ALL_TITLES = [
  'Beginner', 'Problem Solver', 'React Ninja', 'SQL Expert',
  'Java Wizard', 'Python Hero', 'Bug Hunter', 'DSA King',
  'Mock Interview Star', 'Placement Ready', 'Top Performer',
  'Code Wizard', 'Night Owl', 'Early Bird', 'Full Stack Dev'
];

// ─── All Available Borders ───
const ALL_BORDERS = [
  { id: 'bronze-glow',    name: 'Bronze Glow',    rarity: 'Common',    css: 'border-2 border-amber-700 shadow-amber-700/50 shadow-md' },
  { id: 'silver-pulse',   name: 'Silver Pulse',   rarity: 'Common',    css: 'border-2 border-slate-400 shadow-slate-400/50 shadow-md animate-pulse' },
  { id: 'gold-shimmer',   name: 'Gold Shimmer',   rarity: 'Rare',      css: 'border-2 border-yellow-400 shadow-yellow-400/50 shadow-lg' },
  { id: 'diamond-sparkle', name: 'Diamond Sparkle', rarity: 'Rare',     css: 'border-2 border-cyan-300 shadow-cyan-300/60 shadow-lg' },
  { id: 'fire-ring',      name: 'Fire Ring',      rarity: 'Epic',      css: 'border-2 border-red-500 shadow-red-500/60 shadow-xl animate-pulse' },
  { id: 'lightning-arc',  name: 'Lightning Arc',  rarity: 'Epic',      css: 'border-2 border-violet-500 shadow-violet-500/60 shadow-xl' },
  { id: 'galaxy-swirl',   name: 'Galaxy Swirl',   rarity: 'Legendary', css: 'border-3 border-transparent bg-gradient-to-r from-purple-500 via-pink-500 to-cyan-500 shadow-2xl' }
];

const checkAndAwardStreakMilestones = (user) => {
  const now = new Date();
  let coinsAwardedTotal = 0;
  let xpAwardedTotal = 0;
  const newItems = [];
  const newBadges = [];

  const GamificationEvent = require('../models/GamificationEvent');

  // 1. Check Coding Streak Milestones
  const codingStreak = user.codingStreak || user.leetcodeStreak || 0;
  if (!user.claimedCodingMilestones) user.claimedCodingMilestones = [];
  
  for (const milestone of CODING_STREAK_MILESTONES) {
    if (codingStreak >= milestone.days && !user.claimedCodingMilestones.includes(milestone.days)) {
      // Award!
      const coins = awardCoinsWithCap(user, milestone.coins, `Coding streak ${milestone.days}-day milestone`, true);
      const xpRes = awardXPWithCap(user, milestone.xp, `Coding streak ${milestone.days}-day milestone`, true);
      coinsAwardedTotal += coins;
      xpAwardedTotal += xpRes.actual;
      
      user.claimedCodingMilestones.push(milestone.days);

      if (milestone.badge) {
        const existing = (user.badges || []).find(b => b.name === milestone.badge.name);
        if (!existing) {
          user.badges.push({ ...milestone.badge, unlockedAt: now });
          newBadges.push(milestone.badge);
        }
      }

      // Award a chest
      if (milestone.chest) {
        user.treasureChests.push({ type: milestone.chest, earnedAt: now, opened: false });
        newItems.push(`${milestone.chest} Chest`);
      }
      
      // Create Event
      GamificationEvent.create({
        userId: user._id,
        eventType: 'streak_milestone',
        coinsChange: coins,
        xpChange: xpRes.actual,
        reason: `Reached ${milestone.days}-day coding streak milestone`,
        metadata: { type: 'coding', days: milestone.days }
      }).catch(err => console.error('Failed to log coding milestone event:', err));
    }
  }

  // 2. Check Attendance Streak Milestones
  const attendanceStreak = user.attendanceStreak || 0;
  if (!user.claimedAttendanceMilestones) user.claimedAttendanceMilestones = [];

  for (const milestone of ATTENDANCE_MILESTONES) {
    if (attendanceStreak >= milestone.days && !user.claimedAttendanceMilestones.includes(milestone.days)) {
      // Award!
      const coins = awardCoinsWithCap(user, milestone.coins, `Attendance ${milestone.days}-day streak milestone`, true);
      const xpRes = awardXPWithCap(user, milestone.xp, `Attendance ${milestone.days}-day streak milestone`, true);
      coinsAwardedTotal += coins;
      xpAwardedTotal += xpRes.actual;

      user.claimedAttendanceMilestones.push(milestone.days);

      if (milestone.badge) {
        const existing = (user.badges || []).find(b => b.name === milestone.badge.name);
        if (!existing) {
          user.badges.push({ ...milestone.badge, rarity: milestone.badge.rarity || 'Common', unlockedAt: now });
          newBadges.push(milestone.badge);
        }
      }

      if (milestone.chest) {
        user.treasureChests.push({ type: milestone.chest, earnedAt: now, opened: false });
        newItems.push(`${milestone.chest} Chest`);
      }

      // Create Event
      GamificationEvent.create({
        userId: user._id,
        eventType: 'streak_milestone',
        coinsChange: coins,
        xpChange: xpRes.actual,
        reason: `Reached ${milestone.days}-day attendance streak milestone`,
        metadata: { type: 'attendance', days: milestone.days }
      }).catch(err => console.error('Failed to log attendance milestone event:', err));
    }
  }

  return { coinsAwardedTotal, xpAwardedTotal, newItems, newBadges };
};

module.exports = {
  LEVEL_THRESHOLDS,
  calculateLevel,
  LEAGUES,
  getLeagueForLevel,
  DAILY_LOGIN_REWARDS,
  CODING_STREAK_MILESTONES,
  ATTENDANCE_MILESTONES,
  MOCK_DRIVE_REWARDS,
  getMockDriveReward,
  DAILY_COIN_CAP,
  DAILY_XP_CAP,
  isSameDay,
  isYesterday,
  awardCoinsWithCap,
  awardXPWithCap,
  addRewardHistory,
  CHEST_TYPES,
  openChest,
  DAILY_FREE_SPINS,
  SPIN_WHEEL_SEGMENTS,
  spinWheel,
  badgesList,
  SECRET_ACHIEVEMENTS,
  checkAndAwardBadges,
  ALL_TITLES,
  ALL_BORDERS,
  checkAndAwardStreakMilestones,
  ACHIEVEMENT_BONUS_BY_RARITY,
  getAchievementReward,
  getBadgeProgress,
  buildGamificationGuideData
};
