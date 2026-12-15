const Quiz = require('../models/Quiz');
const QuizAttempt = require('../models/QuizAttempt');
const Batch = require('../models/Batch');
const Enrollment = require('../models/Enrollment');
const User = require('../models/User');
const GamificationEvent = require('../models/GamificationEvent');
const { invalidateUserCache } = require('../middleware/authMiddleware');
const { awardCoinsWithCap, awardXPWithCap, checkAndAwardBadges } = require('../utils/gamification');
const { isBatchMentorOrAdmin, normalizeIdStr } = require('../utils/clusterHelper');
const {
  fetchGoogleSheetRows,
  parseQuizQuestionsFromRows,
  parseDefaultMark
} = require('../utils/quizSheetParser');
const {
  resolveQuizWindowState,
  computeAttemptDeadline,
  isAttemptExpired,
  prepareQuestionsForStudent,
  gradeQuizAttempt,
  hasClearedAllQuizQuestions,
  summarizeStudentQuizAttempts,
  generateSaRuAiTopicReview
} = require('../utils/quizEngine');

const normalizeMaxAttempts = (rawMax, unlimitedFlag = undefined) => {
  if (unlimitedFlag === true) return null;
  if (rawMax === null || rawMax === undefined || rawMax === '') return null;
  const parsed = parseInt(rawMax, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.min(100, Math.max(1, parsed));
};

const shuffleArray = (arr) => {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
};

const getAuthorizedBatchIdsForUser = async (user, requestedBatchId = null) => {
  if (user.role === 'admin') {
    if (requestedBatchId && requestedBatchId !== 'all') return [requestedBatchId];
    const allBatches = await Batch.find({}).select('_id').lean();
    return allBatches.map(b => b._id.toString());
  }

  const mentorBatches = await Batch.find({
    $or: [{ mentorId: user._id }, { mentors: user._id }]
  }).select('_id').lean();
  const allowedIds = mentorBatches.map(b => b._id.toString());

  if (requestedBatchId && requestedBatchId !== 'all') {
    return allowedIds.includes(String(requestedBatchId)) ? [String(requestedBatchId)] : null;
  }
  return allowedIds;
};

const sanitizeAndValidateQuestions = (rawQuestions = [], defaultMarks = 1) => {
  const fallbackMark = parseDefaultMark(defaultMarks, 1);
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    return { error: 'At least one question is required.' };
  }

  const normalized = [];
  for (let i = 0; i < rawQuestions.length; i++) {
    const q = rawQuestions[i] || {};
    const questionText = String(q.questionText || '').trim();
    const options = Array.isArray(q.options)
      ? q.options.map(o => String(o || '').trim()).filter(Boolean)
      : [];
    const correctIdx = Number(q.correctOptionIndex);
    const marks = q.marks !== undefined && q.marks !== '' && Number(q.marks) > 0
      ? Number(q.marks)
      : fallbackMark;

    if (!questionText) {
      return { error: `Question #${i + 1} cannot be empty.` };
    }
    if (options.length < 2 || options.length > 6) {
      return { error: `Question #${i + 1} must have between 2 and 6 non-empty options.` };
    }
    if (!Number.isInteger(correctIdx) || correctIdx < 0 || correctIdx >= options.length) {
      return { error: `Question #${i + 1} has an invalid correct option selection.` };
    }

    normalized.push({
      ...(q._id ? { _id: q._id } : {}),
      questionText,
      options,
      correctOptionIndex: correctIdx,
      marks,
      explanation: String(q.explanation || '').trim()
    });
  }

  return { questions: normalized };
};

/**
 * Grade an active attempt, transition status, and grant quiz reward (100 coins & 10 XP by default)
 * once per student per quiz ONLY after the student clears ALL questions correctly.
 */
const gradeAndFinalizeAttempt = async (
  quiz,
  attempt,
  finalStatus = 'submitted',
  submittedAtOverride = null,
  overrideAnswers = null
) => {
  const answersForGrading = Array.isArray(overrideAnswers)
    ? overrideAnswers
    : (Array.isArray(attempt.answers) ? attempt.answers : []);

  const graded = gradeQuizAttempt({
    questions: quiz.questions,
    answers: answersForGrading,
    negativeMarking: quiz.negativeMarking
  });

  const submittedAt = submittedAtOverride || new Date();
  const updateFields = {
    status: finalStatus,
    submittedAt,
    obtainedMarks: graded.obtainedMarks,
    totalMarks: graded.totalMarks,
    correctCount: graded.correctCount,
    wrongCount: graded.wrongCount,
    unansweredCount: graded.unansweredCount,
    percentage: graded.percentage
  };
  if (Array.isArray(overrideAnswers)) {
    updateFields.answers = overrideAnswers;
  }

  // Atomic state transition prevents Mongoose VersionError if answer/violation writes raced submit
  let finalizedAttempt = await QuizAttempt.findOneAndUpdate(
    { _id: attempt._id, status: 'in_progress' },
    { $set: updateFields },
    { new: true }
  );

  if (!finalizedAttempt) {
    return QuizAttempt.findById(attempt._id);
  }

  const targetCoins = quiz.rewardCoins !== undefined ? Math.max(0, Number(quiz.rewardCoins) || 0) : 100;
  const targetXP = quiz.rewardXP !== undefined ? Math.max(0, Number(quiz.rewardXP) || 0) : 10;
  const totalQuestions = Array.isArray(quiz.questions) ? quiz.questions.length : 0;
  const clearedAllQuestions = hasClearedAllQuizQuestions(graded, totalQuestions);

  if (clearedAllQuestions && (targetCoins > 0 || targetXP > 0) && !finalizedAttempt.rewardAwarded) {
    const alreadyRewardedOnQuiz = await QuizAttempt.exists({
      quizId: quiz._id,
      studentId: finalizedAttempt.studentId,
      rewardAwarded: true
    });

    if (!alreadyRewardedOnQuiz) {
      try {
        const studentUser = await User.findById(finalizedAttempt.studentId);
        if (studentUser) {
          const reason = `Cleared all questions in quiz: ${quiz.title}`;
          let actualCoins = 0;
          let actualXp = 0;

          if (targetCoins > 0) {
            actualCoins = awardCoinsWithCap(studentUser, targetCoins, reason, true);
          }
          if (targetXP > 0) {
            const xpRes = awardXPWithCap(studentUser, targetXP, reason, true);
            actualXp = xpRes.actual || 0;
          }

          checkAndAwardBadges(studentUser);
          await studentUser.save();
          invalidateUserCache(studentUser._id.toString());

          const rewardedAttempt = await QuizAttempt.findByIdAndUpdate(
            finalizedAttempt._id,
            {
              $set: {
                coinsAwarded: actualCoins,
                xpAwarded: actualXp,
                rewardAwarded: true
              }
            },
            { new: true }
          );
          if (rewardedAttempt) {
            finalizedAttempt = rewardedAttempt;
          }

          await GamificationEvent.create({
            userId: studentUser._id,
            eventType: 'coins_earned',
            coinsChange: actualCoins,
            xpChange: actualXp,
            reason,
            metadata: {
              quizId: quiz._id,
              quizTitle: quiz.title,
              attemptNumber: finalizedAttempt.attemptNumber || 1,
              coinsAwarded: actualCoins,
              xpAwarded: actualXp
            }
          });

          try {
            const socketHandlers = require('../sockets/socketHandlers');
            socketHandlers.emitToUser(studentUser._id.toString(), 'coins-received', {
              sender: { name: 'SRSMS Quizzes' },
              amount: actualCoins,
              xpAmount: actualXp,
              newCoins: studentUser.coins,
              reason: `Earned +${actualCoins} coins & +${actualXp} XP for clearing all questions in "${quiz.title}"!`
            });
          } catch {}
        }
      } catch (rewardErr) {
        console.warn('Quiz reward distribution warning:', rewardErr.message);
      }
    }
  }

  return finalizedAttempt;
};

const finalizeAttemptIfExpired = async (quiz, attempt) => {
  if (!attempt || attempt.status !== 'in_progress') return attempt;
  if (!isAttemptExpired(attempt, new Date(), 2000)) return attempt;

  const cappedAt = new Date(Math.min(Date.now(), new Date(attempt.expiresAt).getTime()));
  return gradeAndFinalizeAttempt(quiz, attempt, 'auto_submitted', cappedAt);
};

const canStudentViewAnswers = (quiz, attempt) => {
  if (!attempt || attempt.status === 'in_progress' || attempt.status === 'locked') return false;
  if (quiz.resultVisibility === 'after_submit') return true;
  if (quiz.resultVisibility === 'after_end_time') {
    const endMs = quiz.endTime ? new Date(quiz.endTime).getTime() : NaN;
    return quiz.status === 'closed' || (Number.isFinite(endMs) && Date.now() >= endMs);
  }
  return false;
};

const buildStudentFacingQuestions = (quiz, attempt, includeAnswers = false) => {
  const rawList = prepareQuestionsForStudent(quiz.questions, attempt.questionOrder, { includeAnswers });
  const orderMap = new Map();
  (attempt.optionOrders || []).forEach((entry) => {
    orderMap.set(normalizeIdStr(entry.questionId), entry.order || []);
  });

  return rawList.map((q) => {
    const qIdStr = normalizeIdStr(q._id);
    const perm = orderMap.get(qIdStr);
    if (!perm || perm.length !== q.options.length) {
      return q;
    }
    const shuffledOptions = perm.map(origIdx => q.options[origIdx]);
    const out = { ...q, options: shuffledOptions };
    if (includeAnswers && Number.isInteger(q.correctOptionIndex)) {
      out.correctOptionIndex = perm.indexOf(q.correctOptionIndex);
    }
    return out;
  });
};

const translateDisplayedOptionToOriginal = (attempt, questionId, displayedOptionIndex) => {
  if (displayedOptionIndex === null || displayedOptionIndex === undefined || Number(displayedOptionIndex) < 0) {
    return null;
  }
  const idx = Number(displayedOptionIndex);
  const qIdStr = normalizeIdStr(questionId);
  const orderEntry = (attempt.optionOrders || []).find(o => normalizeIdStr(o.questionId) === qIdStr);
  if (!orderEntry || !Array.isArray(orderEntry.order) || idx >= orderEntry.order.length) {
    return idx;
  }
  return orderEntry.order[idx];
};

const translateOriginalAnswersToDisplayed = (attempt) => {
  const orderMap = new Map();
  (attempt.optionOrders || []).forEach((entry) => {
    orderMap.set(normalizeIdStr(entry.questionId), entry.order || []);
  });

  return (attempt.answers || []).map((ans) => {
    const qIdStr = normalizeIdStr(ans.questionId);
    const perm = orderMap.get(qIdStr);
    let selectedOptionIndex = ans.selectedOptionIndex;
    if (
      selectedOptionIndex !== null &&
      selectedOptionIndex !== undefined &&
      Number(selectedOptionIndex) >= 0 &&
      perm &&
      perm.length > 0
    ) {
      const mapped = perm.indexOf(Number(selectedOptionIndex));
      selectedOptionIndex = mapped >= 0 ? mapped : null;
    }
    return {
      questionId: ans.questionId,
      selectedOptionIndex,
      markedForReview: Boolean(ans.markedForReview),
      visited: Boolean(ans.visited)
    };
  });
};

// @desc    Parse Google Sheet link into quiz questions using default marks
// @route   POST /api/quizzes/import-gsheet
// @access  Private (Admin / Mentor)
const importQuizFromGoogleSheet = async (req, res) => {
  try {
    const { sheetUrl, defaultMarksPerQuestion = 1 } = req.body;
    if (!sheetUrl || !String(sheetUrl).trim()) {
      return res.status(400).json({ message: 'Google Sheet URL is required.' });
    }

    const rawRows = await fetchGoogleSheetRows(String(sheetUrl).trim());
    if (!Array.isArray(rawRows) || rawRows.length === 0) {
      return res.status(400).json({ message: 'No rows found in the Google Sheet.' });
    }

    const parsed = parseQuizQuestionsFromRows(rawRows, defaultMarksPerQuestion);
    if (parsed.questions.length === 0) {
      return res.status(400).json({
        message: 'Could not find any valid questions in the sheet. Expected columns: Question, Option A, Option B, Option C, Option D, Answer.',
        skippedRows: parsed.skippedRows.slice(0, 15)
      });
    }

    res.json({
      success: true,
      ...parsed
    });
  } catch (error) {
    res.status(400).json({ message: error.message || 'Failed to import Google Sheet questions.' });
  }
};

// @desc    List quizzes for Admin / Mentor
// @route   GET /api/quizzes
// @access  Private (Admin / Mentor)
const listQuizzes = async (req, res) => {
  try {
    const { batchId, clusterId } = req.query;
    const allowedBatchIds = await getAuthorizedBatchIdsForUser(req.user, batchId);
    if (allowedBatchIds === null) {
      return res.status(403).json({ message: 'Not authorized to view quizzes for this batch.' });
    }
    if (allowedBatchIds.length === 0) {
      return res.json([]);
    }

    const query = { batchId: { $in: allowedBatchIds } };
    if (clusterId && clusterId !== 'all') {
      query.clusterId = clusterId === 'batch' ? null : clusterId;
    }

    const quizzes = await Quiz.find(query)
      .select('-questions.questionText -questions.options -questions.correctOptionIndex -questions.explanation')
      .populate('batchId', 'batchName')
      .populate('clusterId', 'name color')
      .populate('createdBy', 'name')
      .sort({ createdAt: -1 })
      .lean();

    const quizIds = quizzes.map(q => q._id);
    const attempts = quizIds.length > 0
      ? await QuizAttempt.find({ quizId: { $in: quizIds } })
          .select('quizId studentId attemptNumber status obtainedMarks totalMarks percentage violationCount')
          .lean()
      : [];

    // Aggregate per quiz using each student's best score across reattempts
    const byQuiz = new Map();
    for (const att of attempts) {
      const qId = normalizeIdStr(att.quizId);
      const sId = normalizeIdStr(att.studentId);
      if (!byQuiz.has(qId)) {
        byQuiz.set(qId, {
          totalAttempts: 0,
          byStudent: new Map(),
          violationTotal: 0
        });
      }
      const qEntry = byQuiz.get(qId);
      qEntry.totalAttempts += 1;
      qEntry.violationTotal += att.violationCount || 0;
      if (!qEntry.byStudent.has(sId)) {
        qEntry.byStudent.set(sId, []);
      }
      qEntry.byStudent.get(sId).push(att);
    }

    const enriched = quizzes.map((quiz) => {
      const qEntry = byQuiz.get(normalizeIdStr(quiz._id));
      let uniqueStudents = 0;
      let submittedStudents = 0;
      let inProgressCount = 0;
      let lockedCount = 0;
      let pctSum = 0;

      if (qEntry) {
        uniqueStudents = qEntry.byStudent.size;
        for (const studentAttempts of qEntry.byStudent.values()) {
          const summary = summarizeStudentQuizAttempts(studentAttempts, quiz.maxAttempts ?? null);
          if (summary.activeAttempt) inProgressCount += 1;
          else if (summary.latestAttempt?.status === 'locked') lockedCount += 1;
          if (summary.bestAttempt) {
            submittedStudents += 1;
            pctSum += Number(summary.bestAttempt.percentage || 0);
          }
        }
      }

      const totalMarks = (quiz.questions || []).reduce((sum, q) => sum + (Number(q.marks) || 1), 0);
      const windowInfo = resolveQuizWindowState(quiz);
      const { questions: qArr, ...quizMeta } = quiz;
      return {
        ...quizMeta,
        questionCount: (qArr || []).length,
        totalMarks,
        windowState: windowInfo.state,
        stats: {
          totalAttempts: qEntry?.totalAttempts || 0,
          uniqueStudents,
          submittedCount: submittedStudents,
          inProgressCount,
          lockedCount,
          violationTotal: qEntry?.violationTotal || 0,
          avgPercentage: submittedStudents > 0 ? Math.round((pctSum / submittedStudents) * 10) / 10 : 0
        }
      };
    });

    res.json(enriched);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get single quiz (Admin / Mentor editor view)
// @route   GET /api/quizzes/:id
// @access  Private (Admin / Mentor)
const getQuizById = async (req, res) => {
  try {
    const quiz = await Quiz.findById(req.params.id)
      .populate('batchId', 'batchName')
      .populate('clusterId', 'name color')
      .lean();
    if (!quiz) return res.status(404).json({ message: 'Quiz not found.' });

    const batchDoc = await Batch.findById(quiz.batchId?._id || quiz.batchId).select('mentorId mentors').lean();
    if (!isBatchMentorOrAdmin(req.user, batchDoc)) {
      return res.status(403).json({ message: 'Not authorized to access this quiz.' });
    }

    res.json(quiz);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Create a new quiz
// @route   POST /api/quizzes
// @access  Private (Admin / Mentor)
const createQuiz = async (req, res) => {
  try {
    const {
      title,
      description,
      instructions,
      batchId,
      clusterId,
      sourceSheetUrl,
      defaultMarksPerQuestion = 1,
      negativeMarking = 0,
      startTime,
      endTime,
      durationMinutes = 30,
      maxAttempts,
      unlimitedAttempts,
      rewardCoins = 100,
      rewardXP = 10,
      requireFullscreen = true,
      maxViolationsAllowed = 3,
      autoSubmitOnMaxViolations = true,
      shuffleQuestions = false,
      shuffleOptions = false,
      resultVisibility = 'after_submit',
      status = 'published',
      questions: rawQuestions
    } = req.body;

    if (!title || !String(title).trim()) {
      return res.status(400).json({ message: 'Quiz title is required.' });
    }
    if (!batchId) {
      return res.status(400).json({ message: 'Target batch is required.' });
    }

    const batchDoc = await Batch.findById(batchId).select('mentorId mentors batchName').lean();
    if (!batchDoc) return res.status(404).json({ message: 'Batch not found.' });
    if (!isBatchMentorOrAdmin(req.user, batchDoc)) {
      return res.status(403).json({ message: 'Not authorized to create a quiz for this batch.' });
    }

    const startDate = new Date(startTime);
    if (Number.isNaN(startDate.getTime())) {
      return res.status(400).json({ message: 'Valid start timing is required.' });
    }

    let endDate = null;
    if (endTime) {
      endDate = new Date(endTime);
      if (Number.isNaN(endDate.getTime())) {
        return res.status(400).json({ message: 'Invalid end timing format.' });
      }
      if (endDate <= startDate) {
        return res.status(400).json({ message: 'End timing must be later than start timing.' });
      }
    }

    const validated = sanitizeAndValidateQuestions(rawQuestions, defaultMarksPerQuestion);
    if (validated.error) {
      return res.status(400).json({ message: validated.error });
    }

    const normalizedMaxAttempts = normalizeMaxAttempts(maxAttempts, unlimitedAttempts);

    const quiz = await Quiz.create({
      title: String(title).trim(),
      description: String(description || '').trim(),
      instructions: String(instructions || '').trim() || undefined,
      batchId,
      clusterId: clusterId && clusterId !== 'all' ? clusterId : null,
      createdBy: req.user._id,
      sourceSheetUrl: String(sourceSheetUrl || '').trim(),
      defaultMarksPerQuestion: parseDefaultMark(defaultMarksPerQuestion, 1),
      negativeMarking: Math.max(0, Number(negativeMarking) || 0),
      startTime: startDate,
      endTime: endDate,
      durationMinutes: Math.min(360, Math.max(1, parseInt(durationMinutes, 10) || 30)),
      maxAttempts: normalizedMaxAttempts,
      rewardCoins: rewardCoins !== undefined ? Math.max(0, Number(rewardCoins) || 0) : 100,
      rewardXP: rewardXP !== undefined ? Math.max(0, Number(rewardXP) || 0) : 10,
      requireFullscreen: Boolean(requireFullscreen),
      maxViolationsAllowed: Math.min(10, Math.max(1, parseInt(maxViolationsAllowed, 10) || 3)),
      autoSubmitOnMaxViolations: Boolean(autoSubmitOnMaxViolations),
      shuffleQuestions: Boolean(shuffleQuestions),
      shuffleOptions: Boolean(shuffleOptions),
      resultVisibility,
      status: ['draft', 'published', 'closed'].includes(status) ? status : 'published',
      questions: validated.questions
    });

    try {
      const { emitToBatch } = require('../sockets/socketHandlers');
      if (quiz.status === 'published') {
        emitToBatch(batchId.toString(), 'quiz-updated', { action: 'created', quizId: quiz._id });
      }
    } catch {}

    res.status(201).json(quiz);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update existing quiz
// @route   PUT /api/quizzes/:id
// @access  Private (Admin / Mentor)
const updateQuiz = async (req, res) => {
  try {
    const quiz = await Quiz.findById(req.params.id);
    if (!quiz) return res.status(404).json({ message: 'Quiz not found.' });

    const batchDoc = await Batch.findById(quiz.batchId).select('mentorId mentors').lean();
    if (!isBatchMentorOrAdmin(req.user, batchDoc)) {
      return res.status(403).json({ message: 'Not authorized to update this quiz.' });
    }

    const {
      title,
      description,
      instructions,
      clusterId,
      sourceSheetUrl,
      defaultMarksPerQuestion,
      negativeMarking,
      startTime,
      endTime,
      durationMinutes,
      maxAttempts,
      unlimitedAttempts,
      rewardCoins,
      rewardXP,
      requireFullscreen,
      maxViolationsAllowed,
      autoSubmitOnMaxViolations,
      shuffleQuestions,
      shuffleOptions,
      resultVisibility,
      status,
      questions: rawQuestions
    } = req.body;

    if (title !== undefined) quiz.title = String(title).trim() || quiz.title;
    if (description !== undefined) quiz.description = String(description || '').trim();
    if (instructions !== undefined) quiz.instructions = String(instructions || '').trim();
    if (clusterId !== undefined) quiz.clusterId = clusterId && clusterId !== 'all' ? clusterId : null;
    if (sourceSheetUrl !== undefined) quiz.sourceSheetUrl = String(sourceSheetUrl || '').trim();
    if (defaultMarksPerQuestion !== undefined) {
      quiz.defaultMarksPerQuestion = parseDefaultMark(defaultMarksPerQuestion, 1);
    }
    if (negativeMarking !== undefined) quiz.negativeMarking = Math.max(0, Number(negativeMarking) || 0);

    if (startTime !== undefined) {
      const d = new Date(startTime);
      if (Number.isNaN(d.getTime())) return res.status(400).json({ message: 'Invalid start time.' });
      quiz.startTime = d;
    }
    if (endTime !== undefined) {
      if (endTime === null || endTime === '') {
        quiz.endTime = null;
      } else {
        const d = new Date(endTime);
        if (Number.isNaN(d.getTime())) return res.status(400).json({ message: 'Invalid end time.' });
        quiz.endTime = d;
      }
    }
    if (quiz.endTime && quiz.endTime <= quiz.startTime) {
      return res.status(400).json({ message: 'End timing must be later than start timing.' });
    }

    if (durationMinutes !== undefined) {
      quiz.durationMinutes = Math.min(360, Math.max(1, parseInt(durationMinutes, 10) || 30));
    }
    if (unlimitedAttempts !== undefined || maxAttempts !== undefined) {
      quiz.maxAttempts = normalizeMaxAttempts(maxAttempts, unlimitedAttempts);
    }
    if (rewardCoins !== undefined) {
      quiz.rewardCoins = Math.max(0, Number(rewardCoins) || 0);
    }
    if (rewardXP !== undefined) {
      quiz.rewardXP = Math.max(0, Number(rewardXP) || 0);
    }
    if (requireFullscreen !== undefined) quiz.requireFullscreen = Boolean(requireFullscreen);
    if (maxViolationsAllowed !== undefined) {
      quiz.maxViolationsAllowed = Math.min(10, Math.max(1, parseInt(maxViolationsAllowed, 10) || 3));
    }
    if (autoSubmitOnMaxViolations !== undefined) {
      quiz.autoSubmitOnMaxViolations = Boolean(autoSubmitOnMaxViolations);
    }
    if (shuffleQuestions !== undefined) quiz.shuffleQuestions = Boolean(shuffleQuestions);
    if (shuffleOptions !== undefined) quiz.shuffleOptions = Boolean(shuffleOptions);
    if (resultVisibility !== undefined) quiz.resultVisibility = resultVisibility;
    if (status && ['draft', 'published', 'closed'].includes(status)) {
      quiz.status = status;
    }

    if (Array.isArray(rawQuestions)) {
      const validated = sanitizeAndValidateQuestions(rawQuestions, quiz.defaultMarksPerQuestion);
      if (validated.error) {
        return res.status(400).json({ message: validated.error });
      }
      quiz.questions = validated.questions;
    }

    await quiz.save();

    try {
      const { emitToBatch } = require('../sockets/socketHandlers');
      emitToBatch(quiz.batchId.toString(), 'quiz-updated', { action: 'updated', quizId: quiz._id });
    } catch {}

    res.json(quiz);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Delete a quiz and its attempts
// @route   DELETE /api/quizzes/:id
// @access  Private (Admin / Mentor)
const deleteQuiz = async (req, res) => {
  try {
    const quiz = await Quiz.findById(req.params.id);
    if (!quiz) return res.status(404).json({ message: 'Quiz not found.' });

    const batchDoc = await Batch.findById(quiz.batchId).select('mentorId mentors').lean();
    if (!isBatchMentorOrAdmin(req.user, batchDoc)) {
      return res.status(403).json({ message: 'Not authorized to delete this quiz.' });
    }

    await Promise.all([
      QuizAttempt.deleteMany({ quizId: quiz._id }),
      Quiz.deleteOne({ _id: quiz._id })
    ]);

    try {
      const { emitToBatch } = require('../sockets/socketHandlers');
      emitToBatch(quiz.batchId.toString(), 'quiz-updated', { action: 'deleted', quizId: quiz._id });
    } catch {}

    res.json({ success: true, message: 'Quiz deleted successfully.' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get quiz results & proctoring logs (Admin / Mentor)
// @route   GET /api/quizzes/:id/results
// @access  Private (Admin / Mentor)
const getQuizResults = async (req, res) => {
  try {
    const quiz = await Quiz.findById(req.params.id)
      .populate('batchId', 'batchName')
      .populate('clusterId', 'name color')
      .lean();
    if (!quiz) return res.status(404).json({ message: 'Quiz not found.' });

    const batchDoc = await Batch.findById(quiz.batchId?._id || quiz.batchId).select('mentorId mentors').lean();
    if (!isBatchMentorOrAdmin(req.user, batchDoc)) {
      return res.status(403).json({ message: 'Not authorized to view results for this quiz.' });
    }

    const enrollQuery = { batchId: quiz.batchId?._id || quiz.batchId, status: 'approved' };
    if (quiz.clusterId) {
      enrollQuery.clusterId = quiz.clusterId._id || quiz.clusterId;
    }

    const [enrollments, rawAttempts] = await Promise.all([
      Enrollment.find(enrollQuery)
        .populate('studentId', 'name email rollNumber')
        .populate('clusterId', 'name color')
        .lean(),
      QuizAttempt.find({ quizId: quiz._id })
        .sort({ attemptNumber: 1 })
        .lean()
    ]);

    const attempts = [];
    for (const raw of rawAttempts) {
      if (raw.status === 'in_progress' && isAttemptExpired(raw, new Date(), 2000)) {
        const doc = await QuizAttempt.findById(raw._id);
        const finalizedDoc = await finalizeAttemptIfExpired(quiz, doc);
        attempts.push((finalizedDoc || doc).toObject());
      } else {
        attempts.push(raw);
      }
    }

    const attemptsByStudent = new Map();
    attempts.forEach((att) => {
      const sId = normalizeIdStr(att.studentId);
      if (!sId) return;
      if (!attemptsByStudent.has(sId)) attemptsByStudent.set(sId, []);
      attemptsByStudent.get(sId).push(att);
    });

    const totalMarks = (quiz.questions || []).reduce((s, q) => s + (Number(q.marks) || 1), 0);
    const maxAttempts = quiz.maxAttempts ?? null;
    const rows = [];

    for (const enr of enrollments) {
      const student = enr.studentId;
      if (!student) continue;
      const sId = normalizeIdStr(student._id);
      const studentAttempts = attemptsByStudent.get(sId) || [];
      const clusterName = enr.clusterId?.name || enr.clusterNameSnapshot || '';
      const clusterColor = enr.clusterId?.color || 'indigo';

      if (studentAttempts.length > 0) {
        const summary = summarizeStudentQuizAttempts(studentAttempts, maxAttempts);
        const displayAttempt = summary.bestAttempt || summary.latestAttempt;
        const latest = summary.latestAttempt;
        const allViolations = studentAttempts.flatMap(a => a.violations || []);
        const totalViolations = studentAttempts.reduce((sum, a) => sum + (a.violationCount || 0), 0);

        rows.push({
          attemptId: latest?._id || displayAttempt?._id || null,
          studentId: student._id,
          studentName: student.name,
          rollNumber: student.rollNumber || '',
          email: student.email || '',
          clusterName,
          clusterColor,
          status: latest?.status || 'not_started',
          attemptsUsed: summary.attemptsUsed,
          maxAttempts,
          attemptHistory: summary.attemptHistory,
          startedAt: latest?.startedAt || null,
          submittedAt: displayAttempt?.submittedAt || latest?.submittedAt || null,
          obtainedMarks: displayAttempt?.obtainedMarks || 0,
          totalMarks: displayAttempt?.totalMarks || totalMarks,
          percentage: displayAttempt?.percentage || 0,
          correctCount: displayAttempt?.correctCount || 0,
          wrongCount: displayAttempt?.wrongCount || 0,
          unansweredCount: displayAttempt?.unansweredCount || 0,
          coinsAwarded: summary.totalCoinsAwarded,
          xpAwarded: summary.totalXpAwarded,
          violationCount: totalViolations,
          violations: allViolations
        });
      } else {
        rows.push({
          attemptId: null,
          studentId: student._id,
          studentName: student.name,
          rollNumber: student.rollNumber || '',
          email: student.email || '',
          clusterName,
          clusterColor,
          status: 'not_started',
          attemptsUsed: 0,
          maxAttempts,
          attemptHistory: [],
          startedAt: null,
          submittedAt: null,
          obtainedMarks: 0,
          totalMarks,
          percentage: 0,
          correctCount: 0,
          wrongCount: 0,
          unansweredCount: (quiz.questions || []).length,
          coinsAwarded: 0,
          xpAwarded: 0,
          violationCount: 0,
          violations: []
        });
      }
    }

    rows.sort((a, b) => {
      if (b.obtainedMarks !== a.obtainedMarks) return b.obtainedMarks - a.obtainedMarks;
      return (a.studentName || '').localeCompare(b.studentName || '');
    });

    res.json({
      quiz: {
        _id: quiz._id,
        title: quiz.title,
        batchName: quiz.batchId?.batchName || '',
        clusterName: quiz.clusterId?.name || 'All Clusters',
        startTime: quiz.startTime,
        endTime: quiz.endTime,
        durationMinutes: quiz.durationMinutes,
        maxAttempts,
        rewardCoins: quiz.rewardCoins ?? 100,
        rewardXP: quiz.rewardXP ?? 10,
        questionCount: (quiz.questions || []).length,
        totalMarks,
        maxViolationsAllowed: quiz.maxViolationsAllowed
      },
      rows
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Unlock a violation-locked attempt or reset student attempts
// @route   POST /api/quizzes/:id/attempts/:attemptId/unlock
// @access  Private (Admin / Mentor)
const unlockQuizAttempt = async (req, res) => {
  try {
    const { action = 'resume', extraMinutes = 5 } = req.body;
    const [quiz, attempt] = await Promise.all([
      Quiz.findById(req.params.id),
      QuizAttempt.findById(req.params.attemptId)
    ]);

    if (!quiz || !attempt || normalizeIdStr(attempt.quizId) !== normalizeIdStr(quiz._id)) {
      return res.status(404).json({ message: 'Quiz attempt not found.' });
    }

    const batchDoc = await Batch.findById(quiz.batchId).select('mentorId mentors').lean();
    if (!isBatchMentorOrAdmin(req.user, batchDoc)) {
      return res.status(403).json({ message: 'Not authorized to manage this attempt.' });
    }

    if (action === 'reset') {
      await QuizAttempt.deleteMany({ quizId: quiz._id, studentId: attempt.studentId });
      return res.json({ success: true, message: 'Student quiz attempts reset. They may retake the quiz.' });
    }

    const minExtraDeadline = new Date(Date.now() + Math.max(1, Number(extraMinutes) || 5) * 60_000);
    const nextExpiresAt = new Date(attempt.expiresAt) < minExtraDeadline ? minExtraDeadline : attempt.expiresAt;
    const unlockedAttempt = await QuizAttempt.findByIdAndUpdate(
      attempt._id,
      {
        $set: {
          status: 'in_progress',
          violationCount: 0,
          expiresAt: nextExpiresAt
        }
      },
      { new: true }
    );

    res.json({ success: true, message: 'Student quiz attempt unlocked cleanly.', attempt: unlockedAttempt || attempt });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Student: list eligible quizzes for my enrolled batches & cluster
// @route   GET /api/quizzes/my
// @access  Private (Student)
const getMyQuizzes = async (req, res) => {
  try {
    const enrollments = await Enrollment.find({ studentId: req.user._id, status: 'approved' })
      .populate('batchId', 'batchName')
      .select('batchId clusterId')
      .lean();

    if (enrollments.length === 0) {
      return res.json([]);
    }

    const batchIds = enrollments.map(e => e.batchId?._id || e.batchId).filter(Boolean);
    const clusterByBatch = new Map();
    enrollments.forEach((e) => {
      const bId = normalizeIdStr(e.batchId?._id || e.batchId);
      if (bId) clusterByBatch.set(bId, normalizeIdStr(e.clusterId));
    });

    const quizzes = await Quiz.find({
      batchId: { $in: batchIds },
      status: { $in: ['published', 'closed'] }
    })
      .select('-questions.questionText -questions.options -questions.correctOptionIndex -questions.explanation')
      .populate('batchId', 'batchName')
      .populate('clusterId', 'name color')
      .sort({ startTime: -1 })
      .lean();

    const eligibleQuizzes = quizzes.filter((q) => {
      if (!q.clusterId) return true;
      const myClusterId = clusterByBatch.get(normalizeIdStr(q.batchId?._id || q.batchId));
      return myClusterId && myClusterId === normalizeIdStr(q.clusterId?._id || q.clusterId);
    });

    const quizIds = eligibleQuizzes.map(q => q._id);
    const rawAttempts = quizIds.length > 0
      ? await QuizAttempt.find({ quizId: { $in: quizIds }, studentId: req.user._id })
          .select('-answers -violations -optionOrders -questionOrder')
          .sort({ attemptNumber: 1 })
          .lean()
      : [];

    const attemptsByQuiz = new Map();
    const quizMap = new Map(eligibleQuizzes.map(q => [normalizeIdStr(q._id), q]));

    for (const att of rawAttempts) {
      const qIdStr = normalizeIdStr(att.quizId);
      const qObj = quizMap.get(qIdStr);
      let resolvedAtt = att;
      if (qObj && att.status === 'in_progress' && isAttemptExpired(att, new Date(), 2000)) {
        // Load full attempt (with answers + full quiz questions) only when auto-finalizing expired attempt
        const [fullQuiz, fullAtt] = await Promise.all([
          Quiz.findById(qObj._id).lean(),
          QuizAttempt.findById(att._id)
        ]);
        if (fullQuiz && fullAtt) {
          resolvedAtt = (await finalizeAttemptIfExpired(fullQuiz, fullAtt)) || att;
        }
      }
      if (!attemptsByQuiz.has(qIdStr)) attemptsByQuiz.set(qIdStr, []);
      attemptsByQuiz.get(qIdStr).push(resolvedAtt);
    }

    const serverNow = new Date().toISOString();
    const payload = eligibleQuizzes.map((quiz) => {
      const qAttempts = attemptsByQuiz.get(normalizeIdStr(quiz._id)) || [];
      const maxAttempts = quiz.maxAttempts ?? null;
      const summary = summarizeStudentQuizAttempts(qAttempts, maxAttempts);
      const windowInfo = resolveQuizWindowState(quiz);
      const totalMarks = (quiz.questions || []).reduce((sum, q) => sum + (Number(q.marks) || 1), 0);
      const primaryAtt = summary.activeAttempt || summary.latestAttempt;

      return {
        _id: quiz._id,
        title: quiz.title,
        description: quiz.description,
        instructions: quiz.instructions,
        batchId: quiz.batchId?._id || quiz.batchId,
        batchName: quiz.batchId?.batchName || '',
        clusterName: quiz.clusterId?.name || '',
        clusterColor: quiz.clusterId?.color || 'indigo',
        startTime: quiz.startTime,
        endTime: quiz.endTime,
        durationMinutes: quiz.durationMinutes,
        maxAttempts,
        rewardCoins: quiz.rewardCoins ?? 100,
        rewardXP: quiz.rewardXP ?? 10,
        defaultMarksPerQuestion: quiz.defaultMarksPerQuestion,
        negativeMarking: quiz.negativeMarking,
        requireFullscreen: quiz.requireFullscreen,
        maxViolationsAllowed: quiz.maxViolationsAllowed,
        autoSubmitOnMaxViolations: quiz.autoSubmitOnMaxViolations,
        resultVisibility: quiz.resultVisibility,
        status: quiz.status,
        questionCount: (quiz.questions || []).length,
        totalMarks,
        windowState: windowInfo.state,
        startsInMs: windowInfo.startsInMs,
        endsInMs: windowInfo.endsInMs,
        serverNow,
        attemptsUsed: summary.attemptsUsed,
        remainingAttempts: summary.remainingAttempts,
        canReattempt: summary.canReattempt && windowInfo.state === 'live',
        attemptHistory: summary.attemptHistory,
        bestAttempt: summary.bestAttempt
          ? {
              attemptNumber: summary.bestAttempt.attemptNumber || 1,
              obtainedMarks: summary.bestAttempt.obtainedMarks || 0,
              totalMarks: summary.bestAttempt.totalMarks || totalMarks,
              percentage: summary.bestAttempt.percentage || 0
            }
          : null,
        totalCoinsAwarded: summary.totalCoinsAwarded,
        totalXpAwarded: summary.totalXpAwarded,
        attempt: primaryAtt
          ? {
              _id: primaryAtt._id,
              attemptNumber: primaryAtt.attemptNumber || 1,
              status: primaryAtt.status,
              startedAt: primaryAtt.startedAt,
              expiresAt: primaryAtt.expiresAt,
              submittedAt: primaryAtt.submittedAt,
              violationCount: primaryAtt.violationCount,
              obtainedMarks: primaryAtt.obtainedMarks,
              totalMarks: primaryAtt.totalMarks,
              percentage: primaryAtt.percentage,
              correctCount: primaryAtt.correctCount,
              wrongCount: primaryAtt.wrongCount,
              unansweredCount: primaryAtt.unansweredCount,
              canViewAnswers: canStudentViewAnswers(quiz, summary.bestAttempt || primaryAtt)
            }
          : null
      };
    });

    res.json(payload);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Student: start, resume, or reattempt a quiz (returns sanitized questions only)
// @route   POST /api/quizzes/:id/start
// @access  Private (Student)
const startQuizAttempt = async (req, res) => {
  try {
    await QuizAttempt.ensureAttemptIndexes();

    const quiz = await Quiz.findById(req.params.id).populate('batchId', 'batchName').lean();
    if (!quiz) return res.status(404).json({ message: 'Quiz not found.' });
    if (quiz.status === 'draft') {
      return res.status(403).json({ message: 'This quiz is not published yet.' });
    }

    const enrollment = await Enrollment.findOne({
      batchId: quiz.batchId?._id || quiz.batchId,
      studentId: req.user._id,
      status: 'approved'
    }).select('clusterId').lean();

    if (!enrollment) {
      return res.status(403).json({ message: 'You are not enrolled in this batch.' });
    }
    if (quiz.clusterId && normalizeIdStr(enrollment.clusterId) !== normalizeIdStr(quiz.clusterId)) {
      return res.status(403).json({ message: 'This quiz is assigned to a different cluster.' });
    }

    let attempts = await QuizAttempt.find({ quizId: quiz._id, studentId: req.user._id }).sort({ attemptNumber: 1 });
    attempts = await Promise.all(
      attempts.map(async (att) => {
        if (att.status === 'in_progress' && isAttemptExpired(att, new Date(), 2000)) {
          return (await finalizeAttemptIfExpired(quiz, att)) || att;
        }
        return att;
      })
    );

    let attempt = attempts.find(a => a.status === 'in_progress') || null;
    const latestAttempt = attempts.length > 0 ? attempts[attempts.length - 1] : null;
    const maxAttempts = quiz.maxAttempts ?? null;

    if (!attempt) {
      if (latestAttempt?.status === 'locked') {
        return res.status(403).json({
          message: 'Your quiz attempt is locked due to proctoring violations. Contact your mentor/admin.',
          locked: true,
          attemptStatus: 'locked'
        });
      }

      if (maxAttempts !== null && attempts.length >= maxAttempts) {
        return res.status(409).json({
          message: `You have completed all ${maxAttempts}/${maxAttempts} attempts for this quiz.`,
          alreadySubmitted: true,
          attemptsUsed: attempts.length,
          maxAttempts,
          attemptStatus: latestAttempt?.status || 'submitted'
        });
      }

      const windowInfo = resolveQuizWindowState(quiz);
      if (windowInfo.state === 'upcoming') {
        return res.status(400).json({ message: 'Quiz has not started yet.' });
      }
      if (windowInfo.state === 'ended' || windowInfo.state === 'closed') {
        return res.status(400).json({ message: 'Quiz submission window has closed.' });
      }

      const rawQIds = (quiz.questions || []).map(q => q._id);
      const questionOrder = quiz.shuffleQuestions ? shuffleArray(rawQIds) : rawQIds;
      const optionOrders = quiz.shuffleOptions
        ? (quiz.questions || []).map(q => ({
            questionId: q._id,
            order: shuffleArray(q.options.map((_, idx) => idx))
          }))
        : [];

      const startedAt = new Date();
      const expiresAt = computeAttemptDeadline(startedAt, quiz.durationMinutes, quiz.endTime);
      const totalMarks = (quiz.questions || []).reduce((sum, q) => sum + (Number(q.marks) || 1), 0);
      const nextAttemptNumber = (latestAttempt?.attemptNumber || 0) + 1;

      try {
        attempt = await QuizAttempt.create({
          quizId: quiz._id,
          studentId: req.user._id,
          batchId: quiz.batchId?._id || quiz.batchId,
          clusterId: enrollment.clusterId || null,
          attemptNumber: nextAttemptNumber,
          startedAt,
          expiresAt,
          status: 'in_progress',
          questionOrder,
          optionOrders,
          answers: [],
          totalMarks
        });
      } catch (createErr) {
        // Recover cleanly from concurrent mount / React StrictMode duplicate POST /start
        if (createErr?.code === 11000) {
          attempt = await QuizAttempt.findOne({
            quizId: quiz._id,
            studentId: req.user._id,
            status: 'in_progress'
          }).sort({ attemptNumber: -1 });
          if (!attempt) {
            return res.status(409).json({
              message: 'Quiz attempt already initialized. Refreshing...',
              alreadySubmitted: false
            });
          }
        } else {
          throw createErr;
        }
      }
    }

    const sanitizedQuestions = buildStudentFacingQuestions(quiz, attempt, false);
    const displayedAnswers = translateOriginalAnswersToDisplayed(attempt);

    res.json({
      quiz: {
        _id: quiz._id,
        title: quiz.title,
        instructions: quiz.instructions,
        batchName: quiz.batchId?.batchName || '',
        durationMinutes: quiz.durationMinutes,
        maxAttempts,
        rewardCoins: quiz.rewardCoins ?? 100,
        rewardXP: quiz.rewardXP ?? 10,
        startTime: quiz.startTime,
        endTime: quiz.endTime,
        requireFullscreen: quiz.requireFullscreen,
        maxViolationsAllowed: quiz.maxViolationsAllowed,
        autoSubmitOnMaxViolations: quiz.autoSubmitOnMaxViolations,
        negativeMarking: quiz.negativeMarking,
        totalMarks: attempt.totalMarks
      },
      attempt: {
        _id: attempt._id,
        attemptNumber: attempt.attemptNumber || 1,
        status: attempt.status,
        startedAt: attempt.startedAt,
        expiresAt: attempt.expiresAt,
        violationCount: attempt.violationCount,
        violations: attempt.violations || [],
        answers: displayedAnswers
      },
      questions: sanitizedQuestions,
      serverNow: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Student: save/auto-save single question response or review flag
// @route   PUT /api/quizzes/:id/answer
// @access  Private (Student)
const saveQuizAnswer = async (req, res) => {
  try {
    const { questionId, selectedOptionIndex, markedForReview, visited = true } = req.body;
    if (!questionId) return res.status(400).json({ message: 'questionId is required.' });

    const [quiz, attempt] = await Promise.all([
      Quiz.findById(req.params.id).lean(),
      QuizAttempt.findOne({ quizId: req.params.id, studentId: req.user._id }).sort({ attemptNumber: -1 })
    ]);

    if (!quiz || !attempt) return res.status(404).json({ message: 'Active quiz attempt not found.' });

    const currentAttempt = await finalizeAttemptIfExpired(quiz, attempt);
    if (currentAttempt.status !== 'in_progress') {
      return res.status(409).json({
        message: 'Attempt is no longer active.',
        attemptStatus: currentAttempt.status,
        expired: currentAttempt.status === 'auto_submitted'
      });
    }

    const origIdx = translateDisplayedOptionToOriginal(currentAttempt, questionId, selectedOptionIndex);
    const now = new Date();
    const setFields = { 'answers.$.updatedAt': now };
    if (selectedOptionIndex !== undefined) {
      setFields['answers.$.selectedOptionIndex'] = origIdx;
    }
    if (markedForReview !== undefined) {
      setFields['answers.$.markedForReview'] = Boolean(markedForReview);
    }
    if (visited !== undefined) {
      setFields['answers.$.visited'] = Boolean(visited);
    }

    let updated = await QuizAttempt.findOneAndUpdate(
      { _id: currentAttempt._id, status: 'in_progress', 'answers.questionId': questionId },
      { $set: setFields },
      { new: true }
    );

    if (!updated) {
      updated = await QuizAttempt.findOneAndUpdate(
        { _id: currentAttempt._id, status: 'in_progress', 'answers.questionId': { $ne: questionId } },
        {
          $push: {
            answers: {
              questionId,
              selectedOptionIndex: selectedOptionIndex !== undefined ? origIdx : null,
              markedForReview: Boolean(markedForReview),
              visited: Boolean(visited),
              updatedAt: now
            }
          }
        },
        { new: true }
      );
    }

    if (!updated) {
      // Retry positional set if a concurrent request just inserted this questionId
      updated = await QuizAttempt.findOneAndUpdate(
        { _id: currentAttempt._id, status: 'in_progress', 'answers.questionId': questionId },
        { $set: setFields },
        { new: true }
      );
    }

    if (!updated) {
      const latest = await QuizAttempt.findById(currentAttempt._id).select('status').lean();
      return res.status(409).json({
        message: 'Attempt is no longer active.',
        attemptStatus: latest?.status || 'submitted',
        expired: latest?.status === 'auto_submitted'
      });
    }

    res.json({ success: true, serverNow: new Date().toISOString() });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Student: log an exam proctoring warning (keeps warning count for student reference without terminating)
// @route   POST /api/quizzes/:id/violation
// @access  Private (Student)
const recordQuizViolation = async (req, res) => {
  try {
    const { type = 'tab_switch', detail = '' } = req.body;
    const validTypes = [
      'tab_switch',
      'window_blur',
      'fullscreen_exit',
      'esc_key',
      'shortcut_blocked',
      'no_face',
      'multiple_faces',
      'audio_detected',
      'screen_share_stopped',
      'camera_stopped'
    ];
    const safeType = validTypes.includes(type) ? type : 'tab_switch';

    const [quiz, attempt] = await Promise.all([
      Quiz.findById(req.params.id).lean(),
      QuizAttempt.findOne({ quizId: req.params.id, studentId: req.user._id }).sort({ attemptNumber: -1 })
    ]);

    if (!quiz || !attempt) return res.status(404).json({ message: 'Quiz attempt not found.' });

    const currentAttempt = await finalizeAttemptIfExpired(quiz, attempt);
    if (currentAttempt.status !== 'in_progress') {
      return res.json({
        attemptStatus: currentAttempt.status,
        violationCount: currentAttempt.violationCount,
        reachedLimit: false,
        warningOnly: true
      });
    }

    const entry = {
      type: safeType,
      detail: String(detail || '').slice(0, 200),
      timestamp: new Date()
    };

    const updated = await QuizAttempt.findOneAndUpdate(
      { _id: currentAttempt._id, status: 'in_progress' },
      {
        $inc: { violationCount: 1 },
        $push: { violations: entry }
      },
      { new: true }
    );

    if (!updated) {
      const latest = await QuizAttempt.findById(currentAttempt._id).select('status violationCount coinsAwarded xpAwarded').lean();
      return res.json({
        attemptStatus: latest?.status || 'submitted',
        violationCount: latest?.violationCount || currentAttempt.violationCount || 0,
        reachedLimit: false,
        warningOnly: true,
        shouldAutoSubmit: false,
        shouldLock: false,
        coinsAwarded: latest?.coinsAwarded || 0,
        xpAwarded: latest?.xpAwarded || 0
      });
    }

    res.json({
      violationCount: updated.violationCount,
      maxViolationsAllowed: quiz.maxViolationsAllowed,
      reachedLimit: false,
      warningOnly: true,
      attemptStatus: updated.status,
      shouldAutoSubmit: false,
      shouldLock: false,
      latestViolation: entry,
      coinsAwarded: updated.coinsAwarded || 0,
      xpAwarded: updated.xpAwarded || 0
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Student: finalize & submit quiz attempt
// @route   POST /api/quizzes/:id/submit
// @access  Private (Student)
const submitQuizAttempt = async (req, res) => {
  try {
    const { isAutoSubmit = false, answers: submittedAnswers = null } = req.body || {};
    const [quiz, attempt] = await Promise.all([
      Quiz.findById(req.params.id).lean(),
      QuizAttempt.findOne({ quizId: req.params.id, studentId: req.user._id }).sort({ attemptNumber: -1 })
    ]);

    if (!quiz || !attempt) return res.status(404).json({ message: 'Quiz attempt not found.' });

    if (attempt.status === 'submitted' || attempt.status === 'auto_submitted') {
      return res.json({ success: true, alreadySubmitted: true, attempt });
    }
    if (attempt.status === 'locked') {
      return res.status(403).json({ message: 'Attempt is locked due to proctoring violations.' });
    }

    // Flush any final client-side answers into a plain array (avoids Mongoose .save() VersionError)
    const mergedAnswers = (attempt.answers || []).map((a) => ({
      questionId: a.questionId,
      selectedOptionIndex: a.selectedOptionIndex ?? null,
      markedForReview: Boolean(a.markedForReview),
      visited: Boolean(a.visited),
      updatedAt: a.updatedAt || new Date()
    }));

    if (Array.isArray(submittedAnswers) && submittedAnswers.length > 0) {
      for (const item of submittedAnswers) {
        if (!item?.questionId) continue;
        const qIdStr = normalizeIdStr(item.questionId);
        const origIdx = translateDisplayedOptionToOriginal(attempt, item.questionId, item.selectedOptionIndex);
        const existingIdx = mergedAnswers.findIndex(a => normalizeIdStr(a.questionId) === qIdStr);

        if (existingIdx >= 0) {
          if (item.selectedOptionIndex !== undefined) {
            mergedAnswers[existingIdx].selectedOptionIndex = origIdx;
          }
          if (item.markedForReview !== undefined) {
            mergedAnswers[existingIdx].markedForReview = Boolean(item.markedForReview);
          }
          if (item.visited !== undefined) {
            mergedAnswers[existingIdx].visited = Boolean(item.visited);
          }
          mergedAnswers[existingIdx].updatedAt = new Date();
        } else {
          mergedAnswers.push({
            questionId: item.questionId,
            selectedOptionIndex: item.selectedOptionIndex !== undefined ? origIdx : null,
            markedForReview: Boolean(item.markedForReview),
            visited: Boolean(item.visited),
            updatedAt: new Date()
          });
        }
      }
    }

    const finalStatus = isAutoSubmit || isAttemptExpired(attempt, new Date(), 2000)
      ? 'auto_submitted'
      : 'submitted';

    const finalized = await gradeAndFinalizeAttempt(quiz, attempt, finalStatus, null, mergedAnswers);

    res.json({
      success: true,
      attempt: {
        _id: finalized._id,
        attemptNumber: finalized.attemptNumber || 1,
        status: finalized.status,
        submittedAt: finalized.submittedAt,
        obtainedMarks: finalized.obtainedMarks,
        totalMarks: finalized.totalMarks,
        percentage: finalized.percentage,
        correctCount: finalized.correctCount,
        wrongCount: finalized.wrongCount,
        unansweredCount: finalized.unansweredCount,
        violationCount: finalized.violationCount,
        coinsAwarded: finalized.coinsAwarded || 0,
        xpAwarded: finalized.xpAwarded || 0,
        canViewAnswers: canStudentViewAnswers(quiz, finalized)
      }
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Student: get submitted quiz result & optional answer review across attempts
// @route   GET /api/quizzes/:id/result
// @access  Private (Student)
const getMyQuizResult = async (req, res) => {
  try {
    const requestedAttemptNo = req.query.attemptNumber ? Number(req.query.attemptNumber) : null;
    const [quiz, attempts] = await Promise.all([
      Quiz.findById(req.params.id).populate('batchId', 'batchName').lean(),
      QuizAttempt.find({ quizId: req.params.id, studentId: req.user._id }).sort({ attemptNumber: 1 })
    ]);

    if (!quiz || !attempts.length) return res.status(404).json({ message: 'Quiz result not found.' });

    const finalizedAttempts = await Promise.all(
      attempts.map(async (att) => {
        if (att.status === 'in_progress' && isAttemptExpired(att, new Date(), 2000)) {
          return (await finalizeAttemptIfExpired(quiz, att)) || att;
        }
        return att;
      })
    );

    const completed = finalizedAttempts.filter(a => a.status === 'submitted' || a.status === 'auto_submitted');
    const selectedAttempt = requestedAttemptNo
      ? (completed.find(a => Number(a.attemptNumber) === requestedAttemptNo) || completed[completed.length - 1])
      : completed[completed.length - 1];

    if (!selectedAttempt) {
      return res.status(400).json({ message: 'Quiz attempt is still in progress or locked.' });
    }

    const summary = summarizeStudentQuizAttempts(attempts, quiz.maxAttempts ?? null);
    const allowAnswers = canStudentViewAnswers(quiz, selectedAttempt);
    const reviewQuestions = allowAnswers
      ? buildStudentFacingQuestions(quiz, selectedAttempt, true)
      : [];
    const displayedAnswers = translateOriginalAnswersToDisplayed(selectedAttempt);
    const saruReview = allowAnswers
      ? generateSaRuAiTopicReview({
          quiz,
          attempt: {
            ...selectedAttempt.toObject(),
            answers: displayedAnswers
          },
          attemptHistory: summary.attemptHistory,
          questions: reviewQuestions
        })
      : null;

    res.json({
      quiz: {
        _id: quiz._id,
        title: quiz.title,
        description: quiz.description,
        batchName: quiz.batchId?.batchName || '',
        durationMinutes: quiz.durationMinutes,
        endTime: quiz.endTime,
        maxAttempts: quiz.maxAttempts ?? null,
        rewardCoins: quiz.rewardCoins ?? 100,
        rewardXP: quiz.rewardXP ?? 10,
        isUnlimitedAttempts: summary.isUnlimited,
        resultVisibility: quiz.resultVisibility,
        negativeMarking: quiz.negativeMarking
      },
      bestAttemptNumber: summary.bestAttempt?.attemptNumber || null,
      saruReview,
      attempt: {
        _id: selectedAttempt._id,
        attemptNumber: selectedAttempt.attemptNumber || 1,
        status: selectedAttempt.status,
        startedAt: selectedAttempt.startedAt,
        submittedAt: selectedAttempt.submittedAt,
        obtainedMarks: selectedAttempt.obtainedMarks,
        totalMarks: selectedAttempt.totalMarks,
        percentage: selectedAttempt.percentage,
        correctCount: selectedAttempt.correctCount,
        wrongCount: selectedAttempt.wrongCount,
        unansweredCount: selectedAttempt.unansweredCount,
        violationCount: selectedAttempt.violationCount,
        coinsAwarded: summary.totalCoinsAwarded,
        xpAwarded: summary.totalXpAwarded,
        answers: displayedAnswers
      },
      attemptHistory: summary.attemptHistory,
      canViewAnswers: allowAnswers,
      questions: reviewQuestions
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

module.exports = {
  importQuizFromGoogleSheet,
  listQuizzes,
  getQuizById,
  createQuiz,
  updateQuiz,
  deleteQuiz,
  getQuizResults,
  unlockQuizAttempt,
  getMyQuizzes,
  startQuizAttempt,
  saveQuizAnswer,
  recordQuizViolation,
  submitQuizAttempt,
  getMyQuizResult
};
