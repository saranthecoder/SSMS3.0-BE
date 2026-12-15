const { getISTDateStr, getPreviousDayISTDateStr } = require('./checkinEligibility');
const { normalizeIdStr } = require('./clusterHelper');

const DEFAULT_MAX_WARNINGS_BEFORE_BLOCK = 5;
const DEFAULT_COIN_PENALTY_PERCENT = 50;

const buildDefaultPolicyTemplate = () => ({
  scopeKey: 'global',
  title: 'Institutional Disciplinary Policies & Code of Conduct',
  subtitle: 'Official rules governing warning cards, coin deductions, attendance compliance, and student panel restoration.',
  maxWarningsBeforeBlock: DEFAULT_MAX_WARNINGS_BEFORE_BLOCK,
  coinPenaltyPercent: DEFAULT_COIN_PENALTY_PERCENT,
  autoBlockOnUnapprovedAbsence: true,
  requireLetterApprovalToUnblock: true,
  customNotice: 'All warning cards, coin deductions, and disciplinary holds are recorded permanently in your institutional profile.',
  sections: [
    {
      title: '1. Warning Card System',
      badge: '5th Card = Block',
      severity: 'warning',
      summary: 'Mentors may issue formal Warning Cards for misconduct, repeated late submissions, dress code breaches, or classroom indiscipline.',
      clauses: [
        'Each student starts with 0 active warning cards in good academic standing.',
        'Warnings #1 through #4 remain active on your profile as formal notices while your panel stays open.',
        'Receiving 5 active warning cards (i.e., upon the 5th warning card) automatically places your student panel in BLOCKED mode.'
      ]
    },
    {
      title: '2. Automatic 50% Coin Deduction Policy',
      badge: '-50% Coins / Warning',
      severity: 'danger',
      summary: 'Every Warning Card carries an immediate financial gamification penalty deducted automatically from the student wallet.',
      clauses: [
        'Upon each warning card issued, 50% of your current coin balance is immediately removed (rounded down to whole coins).',
        'For example, if you hold 1,000 coins and receive a warning card, 500 coins are deducted leaving 500 coins; a second warning reduces it to 250 coins.',
        'All coin deductions are logged permanently in your Reward History and Disciplinary Audit Log.'
      ]
    },
    {
      title: '3. Previous-Day Unapproved Absence Block',
      badge: 'Mandatory Attendance',
      severity: 'danger',
      summary: 'Daily attendance is strictly monitored across active training batches. Uninformed absences trigger an immediate disciplinary hold.',
      clauses: [
        'If a student is marked Absent (or fails to check in / meet minimum hours) on the previous working day without an APPROVED Leave Application covering that date, the student panel is automatically BLOCKED.',
        'Pending or rejected leave applications do not exempt a student from an absence block.',
        'Official institutional holidays, Sundays, and non-scheduled batch dates are automatically excluded from absence blocking.'
      ]
    },
    {
      title: '4. Explanation Letter & Panel Restoration Act',
      badge: 'Mentor Approval Required',
      severity: 'info',
      summary: 'A blocked student panel cannot access tasks, coding challenges, attendance check-in, chats, or rewards until formal clearance.',
      clauses: [
        'Blocked students can still sign in to view the reason for their hold and upload a formal PDF Explanation / Apology Letter.',
        'Submit your signed PDF letter and written explanation directly through the Locked Panel portal to notify your batch mentor.',
        'Your panel remains locked while your letter is under mentor review. Only after your mentor APPROVES the letter will your student panel reopen and active cycle warnings reset to 0.'
      ]
    }
  ]
});

/**
 * Compute coin deduction on a warning card (default 50% removed).
 */
const calculateWarningCoinPenalty = (currentCoins = 0, penaltyPercent = DEFAULT_COIN_PENALTY_PERCENT) => {
  const safeCoins = Math.max(0, Math.floor(Number(currentCoins) || 0));
  const safePct = Math.min(100, Math.max(0, Number(penaltyPercent) ?? DEFAULT_COIN_PENALTY_PERCENT));
  const coinsDeducted = Math.floor((safeCoins * safePct) / 100);
  const coinsAfter = Math.max(0, safeCoins - coinsDeducted);
  return {
    coinsBefore: safeCoins,
    coinsDeducted,
    coinsAfter,
    penaltyPercent: safePct
  };
};

/**
 * Determine if the active warning card count triggers a panel block.
 * Rule: panel auto-blocks upon reaching the configured card limit (default 5th warning card, >= 5).
 */
const shouldBlockForWarnings = (activeWarningCount = 0, maxWarningsBeforeBlock = DEFAULT_MAX_WARNINGS_BEFORE_BLOCK) => {
  const count = Math.max(0, Number(activeWarningCount) || 0);
  const threshold = Math.max(1, Number(maxWarningsBeforeBlock) || DEFAULT_MAX_WARNINGS_BEFORE_BLOCK);
  return count >= threshold;
};

/**
 * Check if a YYYY-MM-DD string falls on Sunday.
 */
const isSundayDateStr = (dateStr) => {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  return new Date(`${dateStr}T12:00:00Z`).getUTCDay() === 0;
};

/**
 * Check whether a Leave document covers `dateStr` (YYYY-MM-DD).
 */
const doesLeaveCoverDate = (leave, dateStr) => {
  if (!leave || !dateStr) return false;
  const startStr = (leave.startDate || leave.date || '').slice(0, 10);
  if (!startStr) return false;
  if (leave.leaveType === 'multiple_days' && leave.endDate) {
    const endStr = String(leave.endDate).slice(0, 10);
    return dateStr >= startStr && dateStr <= endStr;
  }
  return dateStr === startStr;
};

/**
 * Identify students who were absent on `dateStr` without an approved Leave application.
 * Skips Sundays, non-Active batches, dates outside [batch.startDate, batch.endDate],
 * newly enrolled students (enrolled after `dateStr`), and batch holidays (no workload & no attendance).
 */
const evaluatePreviousDayUnapprovedAbsences = ({
  dateStr = getPreviousDayISTDateStr(),
  batches = [],
  enrollments = [],
  attendances = [],
  approvedLeaves = [],
  workloads = []
}) => {
  if (!dateStr || isSundayDateStr(dateStr)) {
    return [];
  }

  // Attendance map: `${studentId}::${batchId}` or `${studentId}` -> best status/flag
  const attByStudentBatch = new Map();
  const attByStudent = new Map();
  const batchesWithAnyAttendance = new Set();

  for (const att of attendances) {
    if (!att || !att.studentId || att.dateStr !== dateStr) continue;
    const sId = normalizeIdStr(att.studentId);
    const bId = normalizeIdStr(att.batchId);
    if (!sId) continue;

    if (bId) {
      batchesWithAnyAttendance.add(bId);
      const key = `${sId}::${bId}`;
      if (!attByStudentBatch.has(key)) attByStudentBatch.set(key, []);
      attByStudentBatch.get(key).push(att);
    }
    if (!attByStudent.has(sId)) attByStudent.set(sId, []);
    attByStudent.get(sId).push(att);
  }

  const workloadBatchIds = new Set();
  const workloadByBatchCluster = new Map();
  for (const w of (workloads || [])) {
    if (!w || w.dateStr !== dateStr) continue;
    const bId = normalizeIdStr(w.batchId);
    if (!bId) continue;
    if (w.onsiteAllocated || w.wfhAllocated) {
      workloadBatchIds.add(bId);
    }
    const cKey = w.clusterKey || normalizeIdStr(w.clusterId) || 'batch';
    workloadByBatchCluster.set(`${bId}::${cKey}`, w);
  }

  // Approved leave lookup by student
  const approvedLeavesByStudent = new Map();
  for (const lv of approvedLeaves) {
    if (!lv || lv.status !== 'approved' || !lv.studentId) continue;
    if (!doesLeaveCoverDate(lv, dateStr)) continue;
    const sId = normalizeIdStr(lv.studentId);
    if (sId) approvedLeavesByStudent.set(sId, true);
  }

  // Active working batches on dateStr
  const activeBatchMap = new Map();
  for (const batch of batches) {
    if (!batch || batch.status !== 'Active') continue;
    const bId = normalizeIdStr(batch._id);
    if (!bId) continue;
    if (batch.startDate && getISTDateStr(new Date(batch.startDate)) > dateStr) continue;
    if (batch.endDate && getISTDateStr(new Date(batch.endDate)) < dateStr) continue;

    // Holiday safeguard: if a batch had neither DailyWorkload allocated nor a single student attendance log on dateStr, treat as non-working/holiday
    const hasWorkingSignal = workloadBatchIds.has(bId) || batchesWithAnyAttendance.has(bId);
    if (!hasWorkingSignal) continue;

    activeBatchMap.set(bId, batch);
  }

  const flaggedByStudent = new Map();

  for (const enr of enrollments) {
    if (!enr || !enr.studentId || !enr.batchId) continue;
    if (!/^approved$/i.test(String(enr.status || ''))) continue;

    const bId = normalizeIdStr(enr.batchId);
    const batch = activeBatchMap.get(bId);
    if (!batch) continue;

    // Skip students enrolled after dateStr
    if (enr.createdAt && getISTDateStr(new Date(enr.createdAt)) > dateStr) {
      continue;
    }

    // Exempt Cluster B students on Sunday / Festival Holidays matching their approved preferences
    const enrTier = (enr.clusterWorkloadType === 'flexible' ||
      (enr.clusterId && typeof enr.clusterId === 'object' && (enr.clusterId.workloadType === 'flexible' || /\bcluster\s*b\b/i.test(String(enr.clusterId.name || '')))) ||
      /\bcluster\s*b\b/i.test(String(enr.clusterNameSnapshot || '')))
      ? 'B'
      : '';
    const enrPrefs = enr.clusterPreferences || {};
    if (enrTier === 'B') {
      if (isSundayDateStr(dateStr) && enrPrefs.excludeSundayWorkload) continue;
      const batchFestSet = new Set(
        (batch.festivalDates || []).map(f => (typeof f === 'string' ? f : String(f?.dateStr || ''))).filter(Boolean)
      );
      if (batchFestSet.has(dateStr) && enrPrefs.excludeFestivalWorkload) continue;
    }

    const sId = normalizeIdStr(enr.studentId);
    if (!sId || flaggedByStudent.has(sId)) continue;

    // Exempt if student has an approved Leave covering dateStr
    if (approvedLeavesByStudent.has(sId)) continue;

    const records = attByStudentBatch.get(`${sId}::${bId}`) || attByStudent.get(sId) || [];
    const cKey = normalizeIdStr(enr.clusterId) || 'batch';
    const rawClusterDw = workloadByBatchCluster.get(`${bId}::${cKey}`)
      || workloadByBatchCluster.get(`${bId}::batch`)
      || null;

    // Respect Cluster B % & Daily WFH exclusion when checking whether student cleared attendance
    let clusterDw = rawClusterDw;
    if (enrTier === 'B' && rawClusterDw) {
      const pct = [25, 50, 75, 100].includes(Number(enrPrefs.workloadPercent)) ? Number(enrPrefs.workloadPercent) : 100;
      const scaleHrs = (hrs) => {
        const n = Number(hrs);
        if (!Number.isFinite(n) || n <= 0) return 0;
        if (pct === 100) return n;
        return Math.max(0.5, Math.round(((n * pct) / 100) * 2) / 2);
      };
      const wfhOff = Boolean(enrPrefs.excludeDailyWfhWorkload);
      // Keep On-Site hours identical for everyone; apply % scaling & WFH exclusion only to WFH
      clusterDw = {
        ...rawClusterDw,
        onsiteMinHours: rawClusterDw.onsiteAllocated ? Number(rawClusterDw.onsiteMinHours ?? 2) : 0,
        wfhAllocated: Boolean(rawClusterDw.wfhAllocated) && !wfhOff,
        wfhMinHours: (rawClusterDw.wfhAllocated && !wfhOff) ? scaleHrs(rawClusterDw.wfhMinHours ?? 3) : 0
      };
    }

    const hasClearedAttendance = records.some(r => {
      if (
        r.status === 'Present' ||
        r.status === 'Leave' ||
        r.isLeave === true ||
        r.manualOverride === true
      ) {
        return true;
      }

      // Re-verify actual logged On-Site & WFH hours against that cluster's workload targets
      // so stale Attendance.status docs (e.g., before cluster min-hour update) never false-flag Present students
      if (!r.isActive && clusterDw && (clusterDw.onsiteAllocated || clusterDw.wfhAllocated)) {
        const onsiteHrs = (Number(r.onsiteDurationSeconds) || 0) / 3600;
        const wfhHrs = (Number(r.wfhDurationSeconds) || 0) / 3600;
        const reqOsMin = clusterDw.onsiteAllocated ? Number(clusterDw.onsiteMinHours ?? 2) : 0;
        const reqOsMax = Number(clusterDw.onsiteMaxHours ?? 10) || 10;
        const reqWfhMin = clusterDw.wfhAllocated ? Number(clusterDw.wfhMinHours ?? 3) : 0;
        const reqWfhMax = Number(clusterDw.wfhMaxHours ?? 10) || 10;

        const osValid = (!clusterDw.onsiteAllocated || onsiteHrs >= reqOsMin) && onsiteHrs <= reqOsMax;
        const wfhValid = (!clusterDw.wfhAllocated || wfhHrs >= reqWfhMin) && wfhHrs <= reqWfhMax;
        const hasAnyHours = onsiteHrs > 0 || wfhHrs > 0;
        if (osValid && wfhValid && hasAnyHours) {
          return true;
        }
      }

      return false;
    });
    if (hasClearedAttendance) continue;

    flaggedByStudent.set(sId, {
      studentId: sId,
      batchId: bId,
      batchName: batch.batchName || '',
      dateStr
    });
  }

  return Array.from(flaggedByStudent.values());
};

/**
 * Determine whether a student holds a temporary 1-day panel exemption for `dateStr` (YYYY-MM-DD IST).
 */
const hasActiveTemporaryAccess = (user, dateStr = getISTDateStr()) => {
  if (!user || !user.tempAccessDateStr || !dateStr) return false;
  return String(user.tempAccessDateStr).slice(0, 10) === String(dateStr).slice(0, 10);
};

/**
 * Compute effective student panel access taking single-day temporary exemption into account.
 */
const resolveEffectivePanelAccess = (user, dateStr = getISTDateStr()) => {
  const hasTempAccessToday = hasActiveTemporaryAccess(user, dateStr);
  const rawBlocked = Boolean(user?.isBlocked);
  const rawSuspended = Boolean(user?.isSuspended && user?.suspendedUntil && new Date(user.suspendedUntil) > new Date());
  return {
    isBlockedRaw: rawBlocked,
    hasTempAccessToday,
    isPanelLocked: (rawBlocked || rawSuspended) && !hasTempAccessToday,
    tempAccessDateStr: user?.tempAccessDateStr || '',
    tempAccessWithoutCheckIn: hasTempAccessToday && Boolean(user?.tempAccessWithoutCheckIn),
    tempAccessReason: hasTempAccessToday ? (user?.tempAccessReason || '') : ''
  };
};

const TOP3_POOL_SPLIT_PERCENTAGES = [50, 30, 20];

/**
 * Compute Top 3 Leaderboard coin distribution (50%, 30%, 20%) from a batch's warning-card penalty pool.
 * Remainder coins from integer flooring (at most 1-2 coins when all 3 ranks exist) go to Rank 1
 * so 100% of the pool is distributed cleanly.
 */
const calculateTop3PoolDistribution = (totalPoolCoins = 0, rankedStudents = []) => {
  const safePool = Math.max(0, Math.floor(Number(totalPoolCoins) || 0));
  const top3 = (Array.isArray(rankedStudents) ? rankedStudents : []).slice(0, 3);
  if (safePool <= 0 || top3.length === 0) {
    return {
      totalPoolCoins: safePool,
      totalDistributedCoins: 0,
      allocations: []
    };
  }

  const allocations = top3.map((student, idx) => {
    const sharePercent = TOP3_POOL_SPLIT_PERCENTAGES[idx];
    const baseCoins = Math.floor((safePool * sharePercent) / 100);
    return {
      rank: idx + 1,
      sharePercent,
      studentId: normalizeIdStr(student.studentId || student._id),
      studentName: student.name || student.studentName || '',
      studentRollNumber: student.rollNumber || student.studentRollNumber || '',
      clusterName: student.clusterName || '',
      overallScore: Number(student.overallScore) || 0,
      coinsAwarded: baseCoins
    };
  });

  let sumAllocated = allocations.reduce((sum, a) => sum + a.coinsAwarded, 0);
  if (top3.length === 3 && sumAllocated < safePool) {
    const remainder = safePool - sumAllocated;
    allocations[0].coinsAwarded += remainder;
    sumAllocated += remainder;
  }

  return {
    totalPoolCoins: safePool,
    totalDistributedCoins: sumAllocated,
    allocations
  };
};

module.exports = {
  DEFAULT_MAX_WARNINGS_BEFORE_BLOCK,
  DEFAULT_COIN_PENALTY_PERCENT,
  TOP3_POOL_SPLIT_PERCENTAGES,
  buildDefaultPolicyTemplate,
  calculateWarningCoinPenalty,
  calculateTop3PoolDistribution,
  shouldBlockForWarnings,
  isSundayDateStr,
  doesLeaveCoverDate,
  evaluatePreviousDayUnapprovedAbsences,
  hasActiveTemporaryAccess,
  resolveEffectivePanelAccess
};
