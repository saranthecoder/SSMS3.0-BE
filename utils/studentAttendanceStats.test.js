const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  reconcileSplitSeconds,
  getRecordSplitSeconds,
  evaluateBatchDayStatus,
  computeStudentAttendanceStats,
  buildStudentDateMetaMap
} = require('./studentAttendanceStats');

describe('studentAttendanceStats helper parity with AttendanceTracker', () => {
  it('reconciles legacy unsplit sessionDurationSeconds into active mode', () => {
    assert.deepEqual(reconcileSplitSeconds(14400, 0, 0, 'on-site'), { onsite: 14400, wfh: 0 });
    assert.deepEqual(reconcileSplitSeconds(10800, 3600, 0, 'wfh'), { onsite: 3600, wfh: 7200 });
  });

  it('adds live delta to active session in correct mode', () => {
    const nowMs = 1_700_000_000_000;
    const rec = {
      isActive: true,
      accessType: 'wfh',
      lastCheckInTime: new Date(nowMs - 1800 * 1000).toISOString(),
      sessionDurationSeconds: 7200,
      onsiteDurationSeconds: 7200,
      wfhDurationSeconds: 0
    };
    const split = getRecordSplitSeconds(rec, nowMs);
    assert.equal(split.onsiteSeconds, 7200);
    assert.equal(split.wfhSeconds, 1800);
    assert.equal(split.totalSeconds, 9000);
  });

  it('marks dual-mode day (>10h combined, <=10h each mode) as Present instead of Invalid', () => {
    const rec = {
      status: 'Present',
      accessType: 'wfh',
      sessionDurationSeconds: 39172,
      onsiteDurationSeconds: 23742, // 6.59h (min 6, max 10)
      wfhDurationSeconds: 15430,    // 4.29h (min 4, max 10)
      onsiteAllocated: true,
      wfhAllocated: true,
      isActive: false
    };
    const dateMeta = {
      onsiteAllocated: true,
      wfhAllocated: true,
      onsiteMinHours: 6,
      wfhMinHours: 4,
      onsiteMaxHours: 10,
      wfhMaxHours: 10
    };
    assert.equal(evaluateBatchDayStatus(rec, dateMeta), 'Present');
  });

  it('marks overtime single mode (>10h) as Invalid', () => {
    const rec = {
      accessType: 'on-site',
      sessionDurationSeconds: 37800,
      onsiteDurationSeconds: 37800, // 10.5h > 10h
      wfhDurationSeconds: 0,
      onsiteAllocated: true,
      wfhAllocated: false,
      isActive: false
    };
    assert.equal(evaluateBatchDayStatus(rec, { onsiteAllocated: true, onsiteMinHours: 4, onsiteMaxHours: 10 }), 'Invalid');
  });

  it('counts missed batch days (no student doc) as Absent and mirrors finalized today count in %', () => {
    const batchDates = ['2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28'];
    const dateMetaMap = new Map([
      ['2026-11-24', { onsiteAllocated: true, wfhAllocated: true, onsiteMinHours: 2, wfhMinHours: 3 }],
      ['2026-11-25', { onsiteAllocated: true, wfhAllocated: true, onsiteMinHours: 6, wfhMinHours: 4 }],
      ['2026-11-26', { onsiteAllocated: false, wfhAllocated: true, onsiteMinHours: 4, wfhMinHours: 8 }],
      ['2026-11-27', { onsiteAllocated: true, wfhAllocated: true, onsiteMinHours: 6, wfhMinHours: 4 }],
      ['2026-11-28', { onsiteAllocated: true, wfhAllocated: true, onsiteMinHours: 3, wfhMinHours: 3 }]
    ]);

    const studentLogsByDate = new Map([
      ['2026-11-24', { status: 'Present', onsiteDurationSeconds: 9107, wfhDurationSeconds: 10861, onsiteAllocated: true, wfhAllocated: true }],
      ['2026-11-25', { status: 'Present', onsiteDurationSeconds: 23742, wfhDurationSeconds: 15430, onsiteAllocated: true, wfhAllocated: true }],
      // 2026-11-26 missing -> must be Absent!
      ['2026-11-27', { status: 'Leave', isLeave: true, leaveHours: 0 }],
      ['2026-11-28', { status: 'In Progress', isActive: true, lastCheckInTime: new Date().toISOString(), onsiteDurationSeconds: 3600, wfhDurationSeconds: 0, onsiteAllocated: true, wfhAllocated: true }]
    ]);

    const stats = computeStudentAttendanceStats({
      batchDates,
      studentLogsByDate,
      dateMetaMap,
      todayStr: '2026-11-28'
    });

    // Past dates: 24 Present, 25 Present, 26 Absent, 27 Leave (excluded from pct denom)
    // Today (28): In Progress (excluded from pct denom)
    // Present=2, Absent=1, Leave=1, InProgress=1, Total=5 -> pct = round(2 / (4 - 1)) = 67%
    assert.deepEqual(stats, {
      present: 2,
      absent: 1,
      leave: 1,
      inProgress: 1,
      invalid: 0,
      total: 5,
      percentage: 67
    });
  });

  it('includes finalized Present today in both present card and percentage denominator', () => {
    const batchDates = ['2026-11-27', '2026-11-28'];
    const dateMetaMap = new Map([
      ['2026-11-27', { onsiteAllocated: true, onsiteMinHours: 4 }],
      ['2026-11-28', { onsiteAllocated: true, onsiteMinHours: 3 }]
    ]);
    const studentLogsByDate = new Map([
      ['2026-11-27', { status: 'Absent', onsiteDurationSeconds: 3600, onsiteAllocated: true }],
      ['2026-11-28', { status: 'Present', onsiteDurationSeconds: 12000, onsiteAllocated: true }]
    ]);

    const stats = computeStudentAttendanceStats({
      batchDates,
      studentLogsByDate,
      dateMetaMap,
      todayStr: '2026-11-28'
    });

    assert.deepEqual(stats, {
      present: 1,
      absent: 1,
      leave: 0,
      inProgress: 0,
      invalid: 0,
      total: 2,
      percentage: 50
    });
  });

  it('preserves manualOverride Present status even when split hours fall below DailyWorkload minimum', () => {
    const rec = {
      status: 'Present',
      manualOverride: true,
      isActive: false,
      onsiteDurationSeconds: Math.round(6.9 * 3600),
      wfhDurationSeconds: Math.round(0.14 * 3600),
      onsiteAllocated: true,
      wfhAllocated: true
    };
    const dateMeta = {
      onsiteAllocated: true,
      wfhAllocated: true,
      onsiteMinHours: 4,
      wfhMinHours: 4
    };
    assert.equal(evaluateBatchDayStatus(rec, dateMeta), 'Present');
  });

  it('prefers cluster record WFH target (1h) over non-workload fallback aggregate (3h)', () => {
    const rec = {
      status: 'Present',
      isActive: false,
      onsiteDurationSeconds: 20816,
      wfhDurationSeconds: 7962,
      onsiteMinHours: 5,
      wfhMinHours: 1,
      onsiteAllocated: true,
      wfhAllocated: true
    };
    const fallbackAggMeta = {
      onsiteAllocated: true,
      wfhAllocated: true,
      onsiteMinHours: 5,
      wfhMinHours: 3
    };
    assert.equal(evaluateBatchDayStatus(rec, fallbackAggMeta), 'Present');
  });

  it('respects explicit per-record wfhAllocated=false and DailyWorkload exclusions against peer activity', () => {
    // Reproduces 2026-11-24 (record wfhAllocated=false) and 2026-11-26/29/30 (DailyWorkload onsiteAllocated=false)
    // plus 2026-12-12 (Leave-only unscheduled date with 0 non-leave records).
    const batchDateAgg = [
      { _id: '2026-11-24', nonLeaveCount: 49, onsiteAllocated: true, wfhAllocated: true, maxOnsiteSecs: 28206, maxWfhSecs: 21017 },
      { _id: '2026-11-26', nonLeaveCount: 49, onsiteAllocated: true, wfhAllocated: true, maxOnsiteSecs: 14400, maxWfhSecs: 30254 },
      { _id: '2026-12-12', nonLeaveCount: 0, onsiteAllocated: false, wfhAllocated: false, maxOnsiteSecs: 0, maxWfhSecs: 0 }
    ];
    const dailyWorkloads = [
      { dateStr: '2026-11-24', clusterKey: 'batch', onsiteAllocated: true, wfhAllocated: true, onsiteMinHours: 2, wfhMinHours: 3 },
      { dateStr: '2026-11-26', clusterKey: 'batch', onsiteAllocated: false, wfhAllocated: true, onsiteMinHours: 4, wfhMinHours: 8 }
    ];
    const attendanceLogs = [
      { dateStr: '2026-11-24', status: 'Present', isActive: false, onsiteAllocated: true, wfhAllocated: false, onsiteDurationSeconds: 15823, wfhDurationSeconds: 0 },
      { dateStr: '2026-11-26', status: 'Present', isActive: false, onsiteAllocated: false, wfhAllocated: true, onsiteDurationSeconds: 0, wfhDurationSeconds: 29045 }
    ];

    const { dateMetaMap, studentLogsByDate } = buildStudentDateMetaMap({
      batchDateAgg,
      dailyWorkloads,
      attendanceLogs
    });

    assert.equal(dateMetaMap.has('2026-12-12'), false);
    assert.equal(dateMetaMap.get('2026-11-26').onsiteAllocated, false);

    const stats = computeStudentAttendanceStats({
      batchDates: Array.from(dateMetaMap.keys()).sort(),
      studentLogsByDate,
      dateMetaMap,
      todayStr: '2026-12-15'
    });

    assert.deepEqual(stats, {
      present: 2,
      absent: 0,
      leave: 0,
      inProgress: 0,
      invalid: 0,
      total: 2,
      percentage: 100
    });
  });

  it('keeps finalized Present status when DailyWorkload was updated after checkout', () => {
    // Student checked out cleanly as Present before workload min changed or single-mode on WFH-only day
    const rec = {
      status: 'Present',
      manualOverride: false,
      isActive: false,
      onsiteDurationSeconds: 23400, // 6.5h
      wfhDurationSeconds: 11160,    // 3.1h (min later raised to 4h)
      onsiteAllocated: true,
      wfhAllocated: true
    };
    const dateMeta = {
      _fromWorkload: true,
      onsiteAllocated: true,
      wfhAllocated: true,
      onsiteMinHours: 6,
      wfhMinHours: 4,
      onsiteMaxHours: 10,
      wfhMaxHours: 10
    };
    assert.equal(evaluateBatchDayStatus(rec, dateMeta), 'Present');
  });
});
