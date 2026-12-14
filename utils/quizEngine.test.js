const test = require('node:test');
const assert = require('node:assert/strict');
const {
  resolveQuizWindowState,
  computeAttemptDeadline,
  isAttemptExpired,
  prepareQuestionsForStudent,
  gradeQuizAttempt,
  hasClearedAllQuizQuestions,
  evaluateViolationOutcome,
  summarizeStudentQuizAttempts,
  generateSaRuAiTopicReview
} = require('./quizEngine');

test('resolveQuizWindowState and computeAttemptDeadline enforce schedule and end cap', () => {
  const quiz = {
    status: 'published',
    startTime: new Date('2026-12-13T10:00:00Z'),
    endTime: new Date('2026-12-13T11:00:00Z'),
    durationMinutes: 45
  };

  assert.equal(resolveQuizWindowState(quiz, new Date('2026-12-13T09:55:00Z')).state, 'upcoming');
  assert.equal(resolveQuizWindowState(quiz, new Date('2026-12-13T10:15:00Z')).state, 'live');
  assert.equal(resolveQuizWindowState(quiz, new Date('2026-12-13T11:01:00Z')).state, 'ended');

  // Started early -> 45 mins full duration
  const d1 = computeAttemptDeadline('2026-12-13T10:05:00Z', 45, quiz.endTime);
  assert.equal(d1.toISOString(), '2026-12-13T10:50:00.000Z');

  // Started late (10:40) -> capped by quiz endTime (11:00)
  const d2 = computeAttemptDeadline('2026-12-13T10:40:00Z', 45, quiz.endTime);
  assert.equal(d2.toISOString(), '2026-12-13T11:00:00.000Z');

  assert.equal(isAttemptExpired({ expiresAt: d2 }, new Date('2026-12-13T11:00:02Z'), 5000), false);
  assert.equal(isAttemptExpired({ expiresAt: d2 }, new Date('2026-12-13T11:00:10Z'), 5000), true);
});

test('prepareQuestionsForStudent strips answer keys while in progress and gradeQuizAttempt scores accurately', () => {
  const questions = [
    { _id: 'q1', questionText: 'Q1', options: ['A', 'B'], correctOptionIndex: 0, marks: 1, explanation: 'E1' },
    { _id: 'q2', questionText: 'Q2', options: ['A', 'B', 'C'], correctOptionIndex: 2, marks: 2, explanation: 'E2' },
    { _id: 'q3', questionText: 'Q3', options: ['A', 'B'], correctOptionIndex: 1, marks: 1, explanation: 'E3' }
  ];

  const hidden = prepareQuestionsForStudent(questions, ['q2', 'q1', 'q3'], { includeAnswers: false });
  assert.deepEqual(hidden.map(q => q._id), ['q2', 'q1', 'q3']);
  assert.equal('correctOptionIndex' in hidden[0], false);
  assert.equal('explanation' in hidden[0], false);

  const graded = gradeQuizAttempt({
    questions,
    answers: [
      { questionId: 'q1', selectedOptionIndex: 0 }, // +1
      { questionId: 'q2', selectedOptionIndex: 1 }  // wrong, q3 unanswered
    ],
    negativeMarking: 0.25
  });

  assert.equal(graded.totalMarks, 4);
  assert.equal(graded.obtainedMarks, 0.75);
  assert.equal(graded.correctCount, 1);
  assert.equal(graded.wrongCount, 1);
  assert.equal(graded.unansweredCount, 1);
  assert.equal(hasClearedAllQuizQuestions(graded, 3), false);

  const perfect = gradeQuizAttempt({
    questions,
    answers: [
      { questionId: 'q1', selectedOptionIndex: 0 },
      { questionId: 'q2', selectedOptionIndex: 2 },
      { questionId: 'q3', selectedOptionIndex: 1 }
    ],
    negativeMarking: 0.25
  });
  assert.equal(hasClearedAllQuizQuestions(perfect, 3), true);
});

test('evaluateViolationOutcome enforces strike limits and auto-submit vs mentor-lock mode', () => {
  const strike1 = evaluateViolationOutcome({ currentViolationCount: 0, maxViolationsAllowed: 3, autoSubmitOnMaxViolations: true });
  assert.equal(strike1.violationCount, 1);
  assert.equal(strike1.reachedLimit, false);
  assert.equal(strike1.nextStatus, 'in_progress');

  const strike3Submit = evaluateViolationOutcome({ currentViolationCount: 2, maxViolationsAllowed: 3, autoSubmitOnMaxViolations: true });
  assert.equal(strike3Submit.reachedLimit, true);
  assert.equal(strike3Submit.nextStatus, 'auto_submitted');
  assert.equal(strike3Submit.shouldAutoSubmit, true);

  const strike1Lock = evaluateViolationOutcome({ currentViolationCount: 0, maxViolationsAllowed: 1, autoSubmitOnMaxViolations: false });
  assert.equal(strike1Lock.reachedLimit, true);
  assert.equal(strike1Lock.nextStatus, 'locked');
  assert.equal(strike1Lock.shouldLock, true);

  const warningMode = evaluateViolationOutcome({
    currentViolationCount: 10,
    maxViolationsAllowed: 3,
    autoSubmitOnMaxViolations: true,
    warningOnly: true
  });
  assert.equal(warningMode.violationCount, 11);
  assert.equal(warningMode.reachedLimit, false);
  assert.equal(warningMode.nextStatus, 'in_progress');
  assert.equal(warningMode.shouldAutoSubmit, false);
  assert.equal(warningMode.shouldLock, false);
});

test('summarizeStudentQuizAttempts tracks 3 max attempts, best score, reattempt eligibility, and rewards', () => {
  const s1 = summarizeStudentQuizAttempts([
    { _id: 'a1', attemptNumber: 1, status: 'submitted', obtainedMarks: 5, totalMarks: 10, percentage: 50, coinsAwarded: 100, xpAwarded: 10 },
    { _id: 'a2', attemptNumber: 2, status: 'submitted', obtainedMarks: 9, totalMarks: 10, percentage: 90, coinsAwarded: 0, xpAwarded: 0 }
  ], 3);

  assert.equal(s1.attemptsUsed, 2);
  assert.equal(s1.remainingAttempts, 1);
  assert.equal(s1.canReattempt, true);
  assert.equal(s1.bestAttempt._id, 'a2');
  assert.equal(s1.latestAttempt._id, 'a2');
  assert.equal(s1.totalCoinsAwarded, 100);
  assert.equal(s1.totalXpAwarded, 10);

  const sMax = summarizeStudentQuizAttempts([
    { _id: 'a1', attemptNumber: 1, status: 'submitted', obtainedMarks: 5, totalMarks: 10, percentage: 50 },
    { _id: 'a2', attemptNumber: 2, status: 'submitted', obtainedMarks: 9, totalMarks: 10, percentage: 90 },
    { _id: 'a3', attemptNumber: 3, status: 'submitted', obtainedMarks: 8, totalMarks: 10, percentage: 80 }
  ], 3);

  assert.equal(sMax.attemptsUsed, 3);
  assert.equal(sMax.remainingAttempts, 0);
  assert.equal(sMax.canReattempt, false);
  assert.equal(sMax.bestAttempt._id, 'a2');

  const sUnlimited = summarizeStudentQuizAttempts([
    { _id: 'a1', attemptNumber: 1, status: 'submitted', obtainedMarks: 5, totalMarks: 10, percentage: 50 },
    { _id: 'a2', attemptNumber: 2, status: 'submitted', obtainedMarks: 9, totalMarks: 10, percentage: 90 },
    { _id: 'a3', attemptNumber: 3, status: 'submitted', obtainedMarks: 8, totalMarks: 10, percentage: 80 },
    { _id: 'a4', attemptNumber: 4, status: 'submitted', obtainedMarks: 10, totalMarks: 10, percentage: 100 }
  ], null);

  assert.equal(sUnlimited.isUnlimited, true);
  assert.equal(sUnlimited.maxAttempts, null);
  assert.equal(sUnlimited.remainingAttempts, null);
  assert.equal(sUnlimited.canReattempt, true);
  assert.equal(sUnlimited.bestAttempt._id, 'a4');
});

test('resolveQuizWindowState keeps quiz live indefinitely when endTime is null and generates SaRu AI review', () => {
  const openQuiz = {
    title: 'HTTP & REST APIs',
    status: 'published',
    startTime: new Date('2026-12-13T10:00:00Z'),
    endTime: null,
    durationMinutes: 30
  };
  const win = resolveQuizWindowState(openQuiz, new Date('2026-12-20T10:00:00Z'));
  assert.equal(win.state, 'live');
  assert.equal(win.endsInMs, null);

  const exp = computeAttemptDeadline(new Date('2026-12-13T10:00:00Z'), 30, null);
  assert.equal(exp.toISOString(), '2026-12-13T10:30:00.000Z');

  const review = generateSaRuAiTopicReview({
    quiz: openQuiz,
    attempt: {
      attemptNumber: 2,
      percentage: 50,
      correctCount: 1,
      wrongCount: 1,
      unansweredCount: 0,
      answers: [
        { questionId: 'q1', selectedOptionIndex: 2 },
        { questionId: 'q2', selectedOptionIndex: 0 }
      ]
    },
    attemptHistory: [
      { attemptNumber: 1, status: 'submitted', percentage: 0 },
      { attemptNumber: 2, status: 'submitted', percentage: 50 }
    ],
    questions: [
      { _id: 'q1', questionText: 'Which HTTP method is idempotent?', options: ['POST', 'PATCH', 'PUT', 'CONNECT'], correctOptionIndex: 2 },
      { _id: 'q2', questionText: 'Which status code indicates Created?', options: ['200', '201', '204', '400'], correctOptionIndex: 1 }
    ]
  });

  assert.equal(review.reviewerTag, 'Review by "SaRu AI"');
  assert.equal(review.topicLabel, 'HTTP & REST APIs');
  assert.ok(review.strengths.length > 0 && review.strengths.length <= 4);
  assert.ok(review.weaknesses.length > 0 && review.weaknesses.length <= 4);
  assert.ok(review.strengths.some(s => s.includes('+50%')));
  assert.ok(review.weaknesses.some(w => w.includes('Q2')));
  assert.ok(review.actionPlan.length > 0);
  assert.ok(Array.isArray(review.charts?.topicBreakdown) && review.charts.topicBreakdown.length > 0);
  assert.equal(review.charts?.attemptTrend?.length, 2);
  assert.equal(review.charts?.responseSummary?.length, 3);
});
