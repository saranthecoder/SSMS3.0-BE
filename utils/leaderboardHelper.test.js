const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  resolveBatchLeaderboardMode,
  computeLeaderboardEntries,
  aggregateVisibleMockData,
  aggregateVisibleMockScores,
  computeClusterLeaderboardEntries
} = require('./leaderboardHelper');

describe('leaderboardHelper', () => {
  it('resolves Mother Theresa / Mother Teresa batches to mock_drive_only while defaulting others to combined', () => {
    assert.equal(resolveBatchLeaderboardMode({ batchName: 'Mother Theresa 3 Placement batch' }), 'mock_drive_only');
    assert.equal(resolveBatchLeaderboardMode({ batchName: 'Mother Teresa Batch' }), 'mock_drive_only');
    assert.equal(resolveBatchLeaderboardMode({ batchName: 'Java FSD', leaderboardMode: 'mock_drive_only' }), 'mock_drive_only');
    assert.equal(resolveBatchLeaderboardMode({ batchName: 'Java FSD' }), 'combined');
  });

  it('ranks students strictly by Mock Drive marks when mode is mock_drive_only (zeroes Tasks and LeetCode)', () => {
    const enrollments = [
      {
        studentId: { _id: 's1', name: 'Task Heavy Student', leetcodeStreak: 50, coins: 1000, level: 5 },
        clusterId: { _id: 'cA', name: 'Cluster A', color: 'emerald' }
      },
      {
        studentId: { _id: 's2', name: 'Mock Topper', leetcodeStreak: 0, coins: 200, level: 2 },
        clusterId: { _id: 'cB', name: 'Cluster B', color: 'sky' }
      }
    ];

    const entries = computeLeaderboardEntries({
      enrollments,
      studentTaskScores: { s1: 2500, s2: 100 },
      studentMockScores: { s1: 120.5, s2: 423.67 },
      leaderboardMode: 'mock_drive_only'
    });

    assert.equal(entries.length, 2);
    assert.equal(entries[0].studentId, 's2');
    assert.equal(entries[0].rank, 1);
    assert.equal(entries[0].totalTaskScore, 0);
    assert.equal(entries[0].streakScore, 0);
    assert.equal(entries[0].totalMockDriveScore, 423.67);
    assert.equal(entries[0].overallScore, 423.67);
    assert.equal(entries[0].leaderboardMode, 'mock_drive_only');

    assert.equal(entries[1].studentId, 's1');
    assert.equal(entries[1].rank, 2);
    assert.equal(entries[1].totalTaskScore, 0);
    assert.equal(entries[1].streakScore, 0);
    assert.equal(entries[1].leetcodeStreak, 0);
    assert.equal(entries[1].overallScore, 120.5);
  });

  it('preserves combined scoring for combined-mode batches', () => {
    const enrollments = [
      { studentId: { _id: 's1', name: 'Alice', leetcodeStreak: 3 } }
    ];

    const entries = computeLeaderboardEntries({
      enrollments,
      studentTaskScores: { s1: 100 },
      studentMockScores: { s1: 250 },
      leaderboardMode: 'combined'
    });

    assert.equal(entries[0].totalTaskScore, 100);
    assert.equal(entries[0].streakScore, 30);
    assert.equal(entries[0].totalMockDriveScore, 250);
    assert.equal(entries[0].overallScore, 380);
    assert.equal(entries[0].leaderboardMode, 'combined');
  });

  it('excludes Mock Drives marked hideFromLeaderboard from aggregated leaderboard scores', () => {
    const mockDrives = [
      { _id: 'md1', title: 'Mock Drive 1', hideFromLeaderboard: false },
      { _id: 'md2', title: 'JavaFSD Week 1', hideFromLeaderboard: true }
    ];
    const mockDriveScores = [
      { studentId: 's1', mockDriveId: 'md1', totalMarks: 120, attended: true },
      { studentId: 's1', mockDriveId: 'md2', totalMarks: 55, attended: true },
      { studentId: 's2', mockDriveId: { _id: 'md2', hideFromLeaderboard: true }, totalMarks: 60, attended: true }
    ];

    const visibleTotals = aggregateVisibleMockScores({ mockDrives, mockDriveScores });
    assert.deepEqual(visibleTotals, { s1: 120 });

    const detailed = aggregateVisibleMockData({
      mockDrives: [
        { _id: 'md1', title: 'Mock Drive 1', maxMarks: 400, hideFromLeaderboard: false },
        { _id: 'md3', title: 'Java Basics', maxMarks: 100, hideFromLeaderboard: false },
        { _id: 'md2', title: 'Hidden Test', maxMarks: 50, hideFromLeaderboard: true }
      ],
      mockDriveScores: [
        { studentId: 's1', mockDriveId: 'md1', totalMarks: 300, percentage: 75, attended: true },
        { studentId: 's1', mockDriveId: 'md3', totalMarks: 80, percentage: 80, attended: true },
        { studentId: 's1', mockDriveId: 'md2', totalMarks: 50, percentage: 100, attended: true }
      ]
    });
    assert.equal(detailed.totalMaxMockMarks, 500);
    assert.equal(detailed.visibleDrives.length, 2);
    assert.equal(detailed.totals.s1, 380);
    assert.equal(detailed.byDriveByStudent.s1.md1.totalMarks, 300);
    assert.equal(detailed.byDriveByStudent.s1.md3.totalMarks, 80);

    const ranked = computeLeaderboardEntries({
      enrollments: [{ studentId: { _id: 's1', name: 'Alice' } }],
      studentMockScores: detailed.totals,
      studentDriveScores: detailed.byDriveByStudent,
      mockDrives: detailed.visibleDrives,
      totalMaxMockMarks: detailed.totalMaxMockMarks,
      leaderboardMode: 'mock_drive_only'
    });
    assert.equal(ranked[0].overallScore, 380);
    assert.equal(ranked[0].totalMaxMockMarks, 500);
    assert.equal(ranked[0].mockPercentage, 76);
    assert.equal(ranked[0].driveScores.md1.totalMarks, 300);
  });

  it('scopes Cluster Leaderboard strictly to target cluster members and ranks by Tasks + LeetCode + XP', () => {
    const enrollments = [
      {
        studentId: { _id: 's1', name: 'Cluster A Alice', points: 5000, leetcodeStreak: 10 },
        clusterId: { _id: 'cA', name: 'Cluster A', color: 'emerald' }
      },
      {
        studentId: { _id: 's2', name: 'Cluster A Bob', points: 6000, leetcodeStreak: 5 },
        clusterId: { _id: 'cA', name: 'Cluster A', color: 'emerald' }
      },
      {
        studentId: { _id: 's3', name: 'Cluster B Carol', points: 99999, leetcodeStreak: 50 },
        clusterId: { _id: 'cB', name: 'Cluster B', color: 'sky' }
      },
      {
        studentId: { _id: 's4', name: 'Unassigned Dave', points: 50000, leetcodeStreak: 20 },
        clusterId: null
      }
    ];

    const entries = computeClusterLeaderboardEntries({
      enrollments,
      studentTaskScores: { s1: 1500, s2: 200, s3: 9000 },
      studentLeetcodeCounts: { s1: 12, s2: 4, s3: 40 },
      targetClusterId: 'cA'
    });

    assert.equal(entries.length, 2);
    assert.equal(entries[0].studentId, 's1'); // 1500 + 120 + 5000 = 6620
    assert.equal(entries[0].rank, 1);
    assert.equal(entries[0].totalTaskScore, 1500);
    assert.equal(entries[0].leetcodeScore, 120);
    assert.equal(entries[0].xpScore, 5000);
    assert.equal(entries[0].overallScore, 6620);

    assert.equal(entries[1].studentId, 's2'); // 200 + 50 + 6000 = 6250
    assert.equal(entries[1].rank, 2);

    assert.deepEqual(computeClusterLeaderboardEntries({ enrollments, targetClusterId: null }), []);
  });
});
