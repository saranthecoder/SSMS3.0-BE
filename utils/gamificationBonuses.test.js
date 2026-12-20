const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  ACHIEVEMENT_BONUS_BY_RARITY,
  getAchievementReward,
  getBadgeProgress,
  buildGamificationGuideData,
  LEAGUES,
  LEVEL_THRESHOLDS,
  DAILY_COIN_CAP,
  DAILY_XP_CAP,
  CHEST_TYPES,
  openChest,
  CODING_STREAK_MILESTONES,
  ATTENDANCE_MILESTONES,
  MOCK_DRIVE_REWARDS,
  getMockDriveReward,
  getLeagueForLevel
} = require('./gamification');

describe('Gamification Achievement Bonuses & Guide Data', () => {
  it('returns correct bonus coins & XP per rarity tier', () => {
    assert.deepEqual(getAchievementReward('Common'), { coins: 100, xp: 150 });
    assert.deepEqual(getAchievementReward('Rare'), { coins: 300, xp: 400 });
    assert.deepEqual(getAchievementReward('Epic'), { coins: 750, xp: 1000 });
    assert.deepEqual(getAchievementReward('Legendary'), { coins: 2000, xp: 2500 });
    assert.deepEqual(getAchievementReward('Mythic'), { coins: 3500, xp: 5000 });
    assert.deepEqual(getAchievementReward('UnknownTier'), ACHIEVEMENT_BONUS_BY_RARITY.Common);
  });

  it('computes clamped badge progress for coding, streak, and wealth achievements', () => {
    const prog = getBadgeProgress('Century Coder', { totalProblemsSolved: 42 });
    assert.equal(prog.category, 'coding');
    assert.equal(prog.current, 42);
    assert.equal(prog.target, 100);

    const capped = getBadgeProgress('Rich Student', { coins: 2500 });
    assert.equal(capped.current, 500);
    assert.equal(capped.target, 500);
  });

  it('builds guide data strictly aligned with backend constants', () => {
    const guide = buildGamificationGuideData();
    assert.equal(guide.dailyCoinCap, DAILY_COIN_CAP);
    assert.equal(guide.dailyXpCap, DAILY_XP_CAP);
    assert.equal(guide.leagues.length, LEAGUES.length);
    const silver = guide.leagues.find((l) => l.name === 'Silver');
    assert.equal(silver.minLevel, 6);
    assert.equal(silver.minXP, LEVEL_THRESHOLDS[5]);
    const diamond = guide.leagues.find((l) => l.name === 'Diamond');
    assert.equal(diamond.minLevel, 20);
    assert.equal(diamond.minXP, LEVEL_THRESHOLDS[19]);
    assert.equal(guide.mockDriveRewards[0].grade, 'S+');
    assert.equal(guide.mockDriveRewards[0].range, '>= 95%');
    assert.equal(guide.dailyQuests.length, 6);
    assert.equal(guide.sundayBonusMultiplier, 2);
  });

  it('uses boosted Mystery Box coin & XP ranges and returns valid jackpot metadata', () => {
    assert.deepEqual(CHEST_TYPES.Bronze.coins, [500, 1500]);
    assert.deepEqual(CHEST_TYPES.Silver.coins, [2200, 6000]);
    assert.deepEqual(CHEST_TYPES.Gold.coins, [7000, 18000]);
    assert.deepEqual(CHEST_TYPES.Diamond.coins, [15000, 40000]);
    assert.deepEqual(CHEST_TYPES.Legendary.coins, [35000, 90000]);

    for (const [tier, cfg] of Object.entries(CHEST_TYPES)) {
      const loot = openChest(tier);
      assert.ok(loot.coins >= cfg.coins[0] && loot.coins <= cfg.coins[1]);
      assert.ok(loot.xp >= cfg.xp[0] && loot.xp <= cfg.xp[1]);
      assert.equal(typeof loot.isJackpot, 'boolean');
    }
  });

  it('expands coding and attendance streak milestones up to 180 days with chest & badge metadata', () => {
    assert.equal(CODING_STREAK_MILESTONES.length, 10);
    assert.equal(ATTENDANCE_MILESTONES.length, 8);
    assert.equal(CODING_STREAK_MILESTONES.at(-1).days, 180);
    assert.equal(ATTENDANCE_MILESTONES.at(-1).days, 180);

    for (let i = 1; i < CODING_STREAK_MILESTONES.length; i++) {
      assert.ok(CODING_STREAK_MILESTONES[i].days > CODING_STREAK_MILESTONES[i - 1].days);
      assert.ok(CODING_STREAK_MILESTONES[i].coins > CODING_STREAK_MILESTONES[i - 1].coins);
      assert.ok(CODING_STREAK_MILESTONES[i].xp > CODING_STREAK_MILESTONES[i - 1].xp);
    }
    for (let i = 1; i < ATTENDANCE_MILESTONES.length; i++) {
      assert.ok(ATTENDANCE_MILESTONES[i].days > ATTENDANCE_MILESTONES[i - 1].days);
      assert.ok(ATTENDANCE_MILESTONES[i].coins > ATTENDANCE_MILESTONES[i - 1].coins);
      assert.ok(ATTENDANCE_MILESTONES[i].xp > ATTENDANCE_MILESTONES[i - 1].xp);
    }

    const codingTotal = CODING_STREAK_MILESTONES.reduce((sum, m) => sum + m.coins, 0);
    const attTotal = ATTENDANCE_MILESTONES.reduce((sum, m) => sum + m.coins, 0);
    assert.equal(codingTotal, 110000);
    assert.equal(attTotal, 87600);

    const guide = buildGamificationGuideData();
    assert.equal(guide.codingMilestones.length, 10);
    assert.equal(guide.attendanceMilestones.length, 8);
    assert.equal(guide.codingMilestones.find(m => m.days === 180).chest, 'Legendary');
    assert.equal(guide.attendanceMilestones.find(m => m.days === 180).chest, 'Legendary');
  });

  it('boosts Mock Drive performance rewards and resolves grades via getMockDriveReward', () => {
    assert.equal(MOCK_DRIVE_REWARDS.length, 8);
    assert.deepEqual(getMockDriveReward('S+'), { grade: 'S+', range: '>= 95%', coins: 10000, xp: 20000 });
    assert.deepEqual(getMockDriveReward('a+'), { grade: 'A+', range: '85–89%', coins: 5500, xp: 11000 });
    assert.deepEqual(getMockDriveReward('PARTICIPATION'), { grade: 'Participation', range: '< 50% / Attended', coins: 400, xp: 800 });
    assert.deepEqual(getMockDriveReward('UNKNOWN'), { grade: 'Participation', range: '< 50% / Attended', coins: 400, xp: 800 });

    for (let i = 1; i < MOCK_DRIVE_REWARDS.length; i++) {
      assert.ok(MOCK_DRIVE_REWARDS[i].coins < MOCK_DRIVE_REWARDS[i - 1].coins);
      assert.ok(MOCK_DRIVE_REWARDS[i].xp < MOCK_DRIVE_REWARDS[i - 1].xp);
    }

    const guide = buildGamificationGuideData();
    assert.deepEqual(guide.mockDriveRewards, MOCK_DRIVE_REWARDS);
  });

  it('expands leagues to 20 tiers and LEVEL_THRESHOLDS to 500 levels', () => {
    assert.equal(LEAGUES.length, 20);
    assert.equal(LEVEL_THRESHOLDS.length, 500);
    assert.equal(LEAGUES[0].name, 'Bronze');
    assert.equal(LEAGUES[7].name, 'Legend');
    assert.equal(LEAGUES.at(-1).name, 'Apex');
    assert.equal(LEAGUES.at(-1).minLevel, 450);

    for (let i = 1; i < LEAGUES.length; i++) {
      assert.ok(LEAGUES[i].minLevel > LEAGUES[i - 1].minLevel);
    }

    assert.equal(getLeagueForLevel(1).name, 'Bronze');
    assert.equal(getLeagueForLevel(20).name, 'Diamond');
    assert.equal(getLeagueForLevel(60).name, 'Legend');
    assert.equal(getLeagueForLevel(80).name, 'Mythic');
    assert.equal(getLeagueForLevel(140).name, 'Immortal');
    assert.equal(getLeagueForLevel(270).name, 'Sovereign');
    assert.equal(getLeagueForLevel(450).name, 'Apex');

    const guide = buildGamificationGuideData();
    assert.equal(guide.leagues.length, 20);
    assert.ok(guide.leagues.every((l) => l.minXP !== null));
  });
});
