const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  evaluateTaskSubmissionWithSaruAI,
  computeTaskRewardTargets,
  sortGradesLatestFirst,
  filterGradesWithExistingTasks
} = require('./saruAutoReviewer');

describe('SaRu AI Automatic Task Review & Grading', () => {
  it('writes a structured review and awards high marks for thorough topic-relevant text work', () => {
    const res = evaluateTaskSubmissionWithSaruAI({
      task: {
        title: 'W4D2T1C_A — Binary Search Implementation',
        description: '<p>Explain binary search time complexity and edge cases in sorted arrays.</p>',
        maxMarks: 10,
        category: 'CW'
      },
      submission: {
        submissionType: 'text',
        textContent: `<p>Binary search repeatedly halves the search interval on sorted arrays until target is found.</p>
          <p>To prevent integer overflow when computing mid, use low + (high - low) / 2. Time complexity is O(log n) and space complexity is O(1) iteratively.</p>`
      },
      latePenalty: 0,
      delayHours: 0
    });

    assert.equal(res.evaluationSource, 'saru_ai');
    assert.equal(res.evaluatedByName, 'SaRu AI');
    assert.ok(res.finalMarks >= 9 && res.finalMarks <= 10);
    assert.ok(res.feedback.includes('[SaRu AI Auto-Review]'));
    assert.ok(res.feedback.includes('Content Review:'));
  });

  it('scores trivial placeholder submissions lower with constructive guidance', () => {
    const res = evaluateTaskSubmissionWithSaruAI({
      task: {
        title: 'REST API Design Notes',
        description: 'Summarize HTTP status codes and idempotent methods.',
        maxMarks: 10
      },
      submission: {
        submissionType: 'text',
        textContent: '<p>done</p>'
      }
    });

    assert.ok(res.finalMarks <= 4);
    assert.ok(res.feedback.includes('Very brief or placeholder response'));
  });

  it('evaluates required submittedLinks completeness and deducts late penalty accurately', () => {
    const res = evaluateTaskSubmissionWithSaruAI({
      task: {
        title: 'Full Stack App Deployment',
        maxMarks: 20,
        category: 'Project',
        requiredLinks: [
          { label: 'GitHub Repo', isMandatory: true },
          { label: 'Live Link', isMandatory: true }
        ]
      },
      submission: {
        submissionType: 'link',
        remarks: 'Deployed Express backend on Render and Vite frontend on Netlify.',
        submittedLinks: [
          { label: 'GitHub Repo', url: 'https://github.com/student/project' },
          { label: 'Live Link', url: 'https://demo.netlify.app' }
        ]
      },
      latePenalty: 2,
      delayHours: 2
    });

    assert.equal(res.rawMarks, 20);
    assert.equal(res.finalMarks, 18);
    assert.ok(res.feedback.includes('Late Penalty: -2 mark(s)'));
    assert.ok(res.feedback.includes('Git repository'));
  });

  it('computes unified reward targets for regular and project tasks', () => {
    const regular = computeTaskRewardTargets({
      task: { maxMarks: 10, category: 'CW' },
      rawMarks: 10,
      finalMarks: 8
    });
    assert.equal(regular.targetCoins, 80);
    assert.equal(regular.targetXP, 120);

    const project = computeTaskRewardTargets({
      task: { title: 'Mini Project', maxMarks: 100, category: 'Project' },
      rawMarks: 95,
      finalMarks: 95
    });
    assert.equal(project.targetCoins, 1000);
    assert.equal(project.targetXP, 1500);
  });

  it('doubles task coins on Sundays (IST) while preserving weekday rewards', () => {
    const sundayReward = computeTaskRewardTargets({
      task: { maxMarks: 10, category: 'CW' },
      rawMarks: 10,
      finalMarks: 8,
      rewardDate: '2026-12-20T04:00:00.000Z' // Sunday 09:30 AM IST
    });
    assert.equal(sundayReward.isSundaySpecial, true);
    assert.equal(sundayReward.coinMultiplier, 2);
    assert.equal(sundayReward.targetCoins, 160);
    assert.equal(sundayReward.targetXP, 120);

    const mondayReward = computeTaskRewardTargets({
      task: { maxMarks: 10, category: 'CW' },
      rawMarks: 10,
      finalMarks: 8,
      rewardDate: '2026-12-21T04:00:00.000Z' // Monday 09:30 AM IST
    });
    assert.equal(mondayReward.isSundaySpecial, false);
    assert.equal(mondayReward.coinMultiplier, 1);
    assert.equal(mondayReward.targetCoins, 80);
  });

  it('sorts student grades newest submission or grading timestamp first', () => {
    const ordered = sortGradesLatestFirst([
      { _id: 'g1', createdAt: '2026-12-15T16:27:00.000Z', submissionId: { submittedAt: '2026-12-15T16:27:00.000Z' } },
      { _id: 'g2', createdAt: '2026-12-15T16:34:00.000Z', submissionId: { submittedAt: '2026-12-15T16:34:00.000Z' } },
      { _id: 'g3', createdAt: '2026-12-15T16:00:00.000Z', reviewedAt: '2026-12-15T16:36:00.000Z', submissionId: { submittedAt: '2026-12-15T16:36:00.000Z' } }
    ]);

    assert.deepEqual(ordered.map((g) => g._id), ['g3', 'g2', 'g1']);
  });

  it('filters out orphaned grades whose task or submission was deleted', () => {
    const filtered = filterGradesWithExistingTasks([
      { _id: 'valid', submissionId: { _id: 's1', taskId: { _id: 't1', title: 'Binary Search', maxMarks: 10 } } },
      { _id: 'deletedTask', submissionId: { _id: 's2', taskId: null } },
      { _id: 'deletedSub', submissionId: null }
    ]);

    assert.deepEqual(filtered.map((g) => g._id), ['valid']);
  });
});
