const { normalizeIdStr } = require('./clusterHelper');
const { normalizeMockDrivePercentage } = require('./mockDriveParser');
const { getLeagueForLevel } = require('./gamification');

const roundTwo = (val) => Math.round(((Number(val) || 0) + Number.EPSILON) * 100) / 100;

/**
 * Resolves the active leaderboard scoring mode for a batch.
 * Batches explicitly configured as `mock_drive_only` (and Mother Theresa / Mother Teresa batches)
 * rank strictly by Mock Drive marks, excluding Tasks and LeetCode streak scores.
 */
const resolveBatchLeaderboardMode = (batch = null) => {
  if (batch?.leaderboardMode === 'mock_drive_only') return 'mock_drive_only';
  if (batch?.leaderboardMode === 'combined') return 'combined';
  const name = String(batch?.batchName || '');
  if (/mother\s*ther(e|es)a?/i.test(name) || /mother\s*teresa/i.test(name)) {
    return 'mock_drive_only';
  }
  return 'combined';
};

/**
 * Compute ranked leaderboard entries for a batch using either `mock_drive_only` or `combined` scoring.
 */
const computeLeaderboardEntries = ({
  enrollments = [],
  studentTaskScores = {},
  studentMockScores = {},
  studentDriveScores = {},
  mockDrives = [],
  totalMaxMockMarks = 0,
  leaderboardMode = 'combined'
} = {}) => {
  const isMockOnly = leaderboardMode === 'mock_drive_only';
  const effectiveMaxMockMarks = roundTwo(
    totalMaxMockMarks > 0
      ? totalMaxMockMarks
      : (mockDrives || []).reduce((acc, d) => acc + (Number(d?.maxMarks) || 0), 0)
  );

  const entries = (enrollments || []).map((e) => {
    const student = e?.studentId;
    if (!student || !student._id) return null;

    const sId = student._id.toString();
    const totalMockDriveScore = roundTwo(studentMockScores[sId] || 0);
    const totalTaskScore = isMockOnly ? 0 : roundTwo(studentTaskScores[sId] || 0);
    const streakScore = isMockOnly ? 0 : roundTwo((student.leetcodeStreak || 0) * 10);
    const overallScore = isMockOnly
      ? totalMockDriveScore
      : roundTwo(totalTaskScore + totalMockDriveScore + streakScore);
    const mockPercentage = effectiveMaxMockMarks > 0
      ? roundTwo((totalMockDriveScore / effectiveMaxMockMarks) * 100)
      : 0;

    const cDoc = e.clusterId && typeof e.clusterId === 'object' && !e.clusterId.isDeleted ? e.clusterId : null;
    return {
      studentId: sId,
      name: student.name,
      clusterId: cDoc ? cDoc._id.toString() : (normalizeIdStr(e.clusterId) || null),
      clusterName: cDoc ? cDoc.name : (e.clusterNameSnapshot || ''),
      clusterColor: cDoc ? (cDoc.color || 'indigo') : 'indigo',
      profileImage: student.profileImage,
      equippedAvatar: student.equippedAvatar,
      badges: student.badges || [],
      currentTitle: student.currentTitle || '',
      profileBorder: student.profileBorder || '',
      currentTheme: student.currentTheme || '',
      currentNamecolor: student.currentNamecolor || '',
      equippedPet: student.equippedPet || '',
      equippedEffect: student.equippedEffect || '',
      coins: student.coins || 0,
      level: student.level || 1,
      league: student.league || getLeagueForLevel(student.level || 1).name,
      totalTaskScore,
      totalMockDriveScore,
      totalMaxMockMarks: effectiveMaxMockMarks,
      mockPercentage,
      driveScores: studentDriveScores[sId] || {},
      leetcodeStreak: isMockOnly ? 0 : (student.leetcodeStreak || 0),
      streakScore,
      overallScore,
      leaderboardMode: isMockOnly ? 'mock_drive_only' : 'combined'
    };
  }).filter(Boolean);

  entries.sort((a, b) => {
    if (b.overallScore !== a.overallScore) return b.overallScore - a.overallScore;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });

  entries.forEach((entry, index) => {
    entry.rank = index + 1;
  });

  return entries;
};

/**
 * Aggregate per-student Mock Drive scores and per-drive breakdown while excluding hidden drives.
 */
const aggregateVisibleMockData = ({ mockDrives = [], mockDriveScores = [], requireAttended = false } = {}) => {
  const visibleDrives = [];
  const hiddenDriveIds = new Set();

  for (const md of (mockDrives || [])) {
    if (!md) continue;
    if (md.hideFromLeaderboard === true) {
      hiddenDriveIds.add(String(md._id));
      continue;
    }
    visibleDrives.push({
      driveId: String(md._id),
      title: md.title || 'Mock Drive',
      testType: md.testType || 'Mock Drive',
      maxMarks: Number(md.maxMarks) || 0,
      date: md.date || md.createdAt || null
    });
  }

  const totalMaxMockMarks = roundTwo(
    visibleDrives.reduce((sum, d) => sum + (Number(d.maxMarks) || 0), 0)
  );
  const maxMarksByDriveId = new Map(visibleDrives.map(d => [d.driveId, d.maxMarks]));
  const totals = {};
  const byDriveByStudent = {};

  for (const score of (mockDriveScores || [])) {
    if (!score || !score.studentId) continue;
    if (requireAttended && !score.attended) continue;
    const driveObj = score.mockDriveId && typeof score.mockDriveId === 'object' && score.mockDriveId._id
      ? score.mockDriveId
      : null;
    if (driveObj?.hideFromLeaderboard) continue;
    const driveId = driveObj ? String(driveObj._id) : (score.mockDriveId ? String(score.mockDriveId) : '');
    if (!driveId || hiddenDriveIds.has(driveId)) continue;

    const sId = score.studentId._id ? score.studentId._id.toString() : score.studentId.toString();
    const marks = roundTwo(score.totalMarks || 0);
    totals[sId] = roundTwo((totals[sId] || 0) + marks);

    const maxM = driveObj?.maxMarks || maxMarksByDriveId.get(driveId) || 0;
    if (!byDriveByStudent[sId]) byDriveByStudent[sId] = {};
    byDriveByStudent[sId][driveId] = {
      totalMarks: marks,
      percentage: roundTwo(normalizeMockDrivePercentage({
        rawPercentage: score.percentage,
        totalMarks: marks,
        maxMarks: maxM
      })),
      attended: score.attended !== false
    };
  }

  return {
    totals,
    byDriveByStudent,
    visibleDrives,
    totalMaxMockMarks
  };
};

/**
 * Aggregate per-student Mock Drive scores while excluding any drives marked `hideFromLeaderboard`.
 */
const aggregateVisibleMockScores = ({ mockDrives = [], mockDriveScores = [], requireAttended = false } = {}) =>
  aggregateVisibleMockData({ mockDrives, mockDriveScores, requireAttended }).totals;

/**
 * Compute cluster-scoped leaderboard entries ranked strictly by Tasks, LeetCode, and XP.
 * Shows ONLY members belonging to `targetClusterId`.
 */
const computeClusterLeaderboardEntries = ({
  enrollments = [],
  studentTaskScores = {},
  studentLeetcodeCounts = {},
  targetClusterId = null
} = {}) => {
  const targetCid = normalizeIdStr(targetClusterId);
  if (!targetCid) return [];

  const entries = (enrollments || []).map((e) => {
    const student = e?.studentId;
    if (!student || !student._id) return null;

    const cDoc = e.clusterId && typeof e.clusterId === 'object' && !e.clusterId.isDeleted ? e.clusterId : null;
    const memberCid = cDoc ? cDoc._id.toString() : normalizeIdStr(e.clusterId);
    if (!memberCid || memberCid !== targetCid) return null;

    const sId = student._id.toString();
    const totalTaskScore = roundTwo(studentTaskScores[sId] || 0);
    const leetcodeStreak = Number(student.leetcodeStreak || 0);
    const leetcodeCount = Number(studentLeetcodeCounts?.[sId] ?? student.totalLeetcodeSubmissions ?? 0);
    const leetcodeScore = roundTwo(Math.max(leetcodeStreak, leetcodeCount) * 10);
    const xpScore = roundTwo(student.points || 0);
    const overallScore = roundTwo(totalTaskScore + leetcodeScore + xpScore);

    return {
      studentId: sId,
      name: student.name,
      clusterId: memberCid,
      clusterName: cDoc ? cDoc.name : (e.clusterNameSnapshot || ''),
      clusterColor: cDoc ? (cDoc.color || 'indigo') : 'indigo',
      profileImage: student.profileImage,
      equippedAvatar: student.equippedAvatar,
      badges: student.badges || [],
      currentTitle: student.currentTitle || '',
      profileBorder: student.profileBorder || '',
      currentTheme: student.currentTheme || '',
      currentNamecolor: student.currentNamecolor || '',
      equippedPet: student.equippedPet || '',
      equippedEffect: student.equippedEffect || '',
      coins: student.coins || 0,
      level: student.level || 1,
      league: student.league || getLeagueForLevel(student.level || 1).name,
      totalTaskScore,
      leetcodeStreak,
      leetcodeCount,
      leetcodeScore,
      xpScore,
      overallScore,
      boardType: 'cluster'
    };
  }).filter(Boolean);

  entries.sort((a, b) => {
    if (b.overallScore !== a.overallScore) return b.overallScore - a.overallScore;
    if (b.totalTaskScore !== a.totalTaskScore) return b.totalTaskScore - a.totalTaskScore;
    if (b.xpScore !== a.xpScore) return b.xpScore - a.xpScore;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });

  entries.forEach((entry, index) => {
    entry.rank = index + 1;
  });

  return entries;
};

module.exports = {
  resolveBatchLeaderboardMode,
  computeLeaderboardEntries,
  aggregateVisibleMockData,
  aggregateVisibleMockScores,
  computeClusterLeaderboardEntries
};
