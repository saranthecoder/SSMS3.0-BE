const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateAttendanceRecord } = require('../controllers/attendanceController');
const {
  parseWorkloadHours,
  normalizeWorkloadFields,
  dedupeBulkWorkloads,
  buildWorkloadsByClusterMap,
  resolveOverridePolicyForStudent,
  hasAssignedAttendanceRecord,
  scaleClusterBHours,
  buildFestivalDateSet,
  resolveStudentEffectiveDailyWorkload,
  deriveClusterBWorkloadFromSource
} = require('./workloadPayload');

test('parseWorkloadHours preserves valid numeric values including 0 and falls back on invalid/blank', () => {
  assert.equal(parseWorkloadHours(0, 4), 0);
  assert.equal(parseWorkloadHours('5.5', 4), 5.5);
  assert.equal(parseWorkloadHours('', 4), 4);
  assert.equal(parseWorkloadHours(null, 3), 3);
  assert.equal(parseWorkloadHours(-1, 2), 2);
});

test('normalizeWorkloadFields sets clusterKey, auto-schedule reset flags, and batchAutoFields', () => {
  const batchRes = normalizeWorkloadFields({
    clusterId: null,
    onsiteAllocated: true,
    onsiteMinHours: 5,
    onsiteMaxHours: 9,
    wfhAllocated: true,
    wfhMinHours: 2,
    wfhMaxHours: 8,
    autoWfhEnabled: true,
    autoWfhTime: '19:00',
    autoOnsiteCheckoutEnabled: true,
    autoOnsiteCheckoutTime: '17:00',
    notes: 'Default day'
  }, '10:00');

  assert.equal(batchRes.clusterKey, 'batch');
  assert.equal(batchRes.effectiveClusterId, null);
  assert.equal(batchRes.setFields.onsiteMinHours, 5);
  assert.equal(batchRes.setFields.wfhMinHours, 2);
  assert.equal(batchRes.setFields.autoWfhGranted, false);
  assert.equal(batchRes.setFields.autoOnsiteCheckoutDone, false);
  assert.deepEqual(batchRes.batchAutoFields, {
    autoWfhEnabled: true,
    autoWfhTime: '19:00',
    autoOnsiteCheckoutEnabled: true,
    autoOnsiteCheckoutTime: '17:00'
  });

  const clusterRes = normalizeWorkloadFields({
    clusterId: 'clusterA_123',
    onsiteAllocated: true,
    onsiteMinHours: 6,
    wfhAllocated: false
  }, '20:00');

  assert.equal(clusterRes.clusterKey, 'clusterA_123');
  assert.equal(clusterRes.effectiveClusterId, 'clusterA_123');
  assert.equal(clusterRes.batchAutoFields, null);
  assert.equal(clusterRes.setFields.wfhAllocated, false);
});

test('dedupeBulkWorkloads keeps last entry per clusterKey', () => {
  const entries = dedupeBulkWorkloads([
    { clusterId: 'batch', onsiteAllocated: true, onsiteMinHours: 4 },
    { clusterId: 'clusterA', onsiteAllocated: true, onsiteMinHours: 5 },
    { clusterId: null, onsiteAllocated: true, onsiteMinHours: 6 },
    { clusterId: 'clusterB', onsiteAllocated: false, wfhAllocated: true, wfhMinHours: 3 }
  ], '10:00');

  assert.equal(entries.length, 3);
  const byKey = Object.fromEntries(entries.map(e => [e.clusterKey, e.setFields]));
  assert.equal(byKey.batch.onsiteMinHours, 6);
  assert.equal(byKey.clusterA.onsiteMinHours, 5);
  assert.equal(byKey.clusterB.wfhMinHours, 3);
});

test('buildWorkloadsByClusterMap indexes documents by clusterKey or clusterId', () => {
  const map = buildWorkloadsByClusterMap([
    { clusterKey: 'batch', onsiteMinHours: 4 },
    { clusterId: 'c1', onsiteMinHours: 5 }
  ]);
  assert.equal(map.batch.onsiteMinHours, 4);
  assert.equal(map.c1.onsiteMinHours, 5);
});

test('resolveOverridePolicyForStudent resolves cluster-wise targets and respects existing mode and leave status', () => {
  const workloadsByCluster = {
    batch: {
      onsiteAllocated: true,
      onsiteMinHours: 4,
      onsiteMaxHours: 10,
      wfhAllocated: true,
      wfhMinHours: 4,
      wfhMaxHours: 10
    },
    clusterB: {
      onsiteAllocated: true,
      onsiteMinHours: 5,
      onsiteMaxHours: 10,
      wfhAllocated: true,
      wfhMinHours: 1,
      wfhMaxHours: 8
    }
  };

  // Existing WFH grant for Cluster B gets updated to 1h WFH target
  const bWfh = resolveOverridePolicyForStudent({
    studentClusterKey: 'clusterB',
    workloadsByCluster,
    existingGrantAccessType: 'wfh',
    isOnLeave: false,
    currentISTTime: '11:00'
  });
  assert.equal(bWfh.skipGrant, false);
  assert.equal(bWfh.accessType, 'wfh');
  assert.equal(bWfh.minHours, 1);
  assert.equal(bWfh.wfhMinHours, 1);
  assert.equal(bWfh.onsiteMinHours, 5);

  // Student on leave only gets WFH (On-Site disabled), skipped only if WFH unavailable
  const leaveRes = resolveOverridePolicyForStudent({
    studentClusterKey: 'clusterB',
    workloadsByCluster,
    existingGrantAccessType: 'on-site',
    isOnLeave: true,
    currentISTTime: '11:00'
  });
  assert.equal(leaveRes.skipGrant, false);
  assert.equal(leaveRes.accessType, 'wfh');
  assert.equal(leaveRes.onsiteAllocated, false);
  assert.equal(leaveRes.minHours, 1);

  const leaveNoWfh = resolveOverridePolicyForStudent({
    studentClusterKey: 'batch',
    workloadsByCluster: {
      batch: { onsiteAllocated: true, onsiteMinHours: 4, wfhAllocated: false }
    },
    isOnLeave: true,
    currentISTTime: '11:00'
  });
  assert.equal(leaveNoWfh.skipGrant, true);
});

test('overriding cluster workload targets preserves worked student fields and marks qualifying Absent records Present', () => {
  const workloadsByCluster = {
    batch: {
      onsiteAllocated: true,
      onsiteMinHours: 4,
      onsiteMaxHours: 10,
      wfhAllocated: true,
      wfhMinHours: 4,
      wfhMaxHours: 10
    },
    clusterB: {
      onsiteAllocated: true,
      onsiteMinHours: 4,
      onsiteMaxHours: 10,
      wfhAllocated: true,
      wfhMinHours: 2,
      wfhMaxHours: 10
    }
  };

  const policy = resolveOverridePolicyForStudent({
    studentClusterKey: 'clusterB',
    workloadsByCluster,
    existingGrantAccessType: 'wfh',
    isOnLeave: false,
    currentISTTime: '19:30'
  });

  const checkInAt = new Date('2026-12-10T04:00:00.000Z');
  const checkOutAt = new Date('2026-12-10T12:30:00.000Z');
  const attendance = {
    isActive: false,
    isLeave: false,
    status: 'Absent',
    manualOverride: false,
    onsiteDurationSeconds: Math.round(4.2 * 3600),
    wfhDurationSeconds: Math.round(2.1 * 3600),
    sessionDurationSeconds: Math.round(6.3 * 3600),
    checkInTime: checkInAt,
    lastCheckInTime: checkInAt,
    checkOutTime: checkOutAt,
    onsiteAllocated: true,
    onsiteMinHours: 4,
    onsiteMaxHours: 10,
    wfhAllocated: true,
    wfhMinHours: 4,
    wfhMaxHours: 10,
    workHours: 8,
    minRequiredHours: 8,
    maxValidHours: 20
  };

  // Override applies only target thresholds, never touching worked durations or check-in/out times
  attendance.onsiteAllocated = policy.onsiteAllocated;
  attendance.onsiteMinHours = policy.onsiteMinHours;
  attendance.onsiteMaxHours = policy.onsiteMaxHours;
  attendance.wfhAllocated = policy.wfhAllocated;
  attendance.wfhMinHours = policy.wfhMinHours;
  attendance.wfhMaxHours = policy.wfhMaxHours;
  attendance.workHours = policy.workHours;
  attendance.minRequiredHours = policy.minHours;
  attendance.maxValidHours = policy.maxHours;

  evaluateAttendanceRecord(attendance, 0);

  assert.equal(attendance.status, 'Present');
  assert.equal(attendance.onsiteDurationSeconds, Math.round(4.2 * 3600));
  assert.equal(attendance.wfhDurationSeconds, Math.round(2.1 * 3600));
  assert.equal(attendance.sessionDurationSeconds, Math.round(6.3 * 3600));
  assert.equal(attendance.checkInTime, checkInAt);
  assert.equal(attendance.checkOutTime, checkOutAt);
});

test('hasAssignedAttendanceRecord excludes untouched leave placeholders but includes worked and non-leave attendance', () => {
  assert.equal(hasAssignedAttendanceRecord(null), false);
  assert.equal(hasAssignedAttendanceRecord({
    isLeave: true,
    status: 'Leave',
    isActive: false,
    checkInTime: new Date('2026-12-10T00:00:00.000Z'),
    onsiteAllocated: true,
    wfhAllocated: true,
    onsiteDurationSeconds: 0,
    wfhDurationSeconds: 0,
    sessionDurationSeconds: 0
  }), false);
  assert.equal(hasAssignedAttendanceRecord({
    isLeave: true,
    status: 'Leave',
    isActive: false,
    wfhDurationSeconds: 3600
  }), true);
  assert.equal(hasAssignedAttendanceRecord({
    isLeave: false,
    status: 'Absent',
    onsiteDurationSeconds: 0,
    wfhDurationSeconds: 0
  }), true);
});

test('scaleClusterBHours scales hours to nearest 0.5h across 100/75/50/25%', () => {
  assert.equal(scaleClusterBHours(8, 100), 8);
  assert.equal(scaleClusterBHours(8, 75), 6);
  assert.equal(scaleClusterBHours(8, 50), 4);
  assert.equal(scaleClusterBHours(8, 25), 2);
  assert.equal(scaleClusterBHours(3, 50), 1.5);
  assert.equal(scaleClusterBHours(1, 25), 0.5);
  assert.equal(scaleClusterBHours(0, 50), 0);
});

test('resolveStudentEffectiveDailyWorkload keeps Cluster A unchanged and scales Cluster B preferences + festival/Sunday exclusions', () => {
  const baseWorkload = {
    onsiteAllocated: true,
    onsiteMinHours: 8,
    onsiteMaxHours: 10,
    wfhAllocated: true,
    wfhMinHours: 4,
    wfhMaxHours: 8,
    autoWfhEnabled: true,
    autoWfhTime: '19:00',
    autoOnsiteCheckoutEnabled: true,
    autoOnsiteCheckoutTime: '17:00'
  };
  const festivalDateSet = buildFestivalDateSet([
    { dateStr: '2026-12-25', name: 'Christmas' }
  ]);

  // Cluster A unaffected even on Christmas or Sunday
  const clusterA = resolveStudentEffectiveDailyWorkload({
    baseWorkload,
    enrollment: {
      clusterId: { name: 'Cluster A', workloadType: 'A' },
      clusterPreferences: { workloadPercent: 25, excludeFestivalWorkload: true, excludeSundayWorkload: true, excludeDailyWfhWorkload: true }
    },
    dateStr: '2026-12-25',
    festivalDateSet
  });
  assert.equal(clusterA.onsiteMinHours, 8);
  assert.equal(clusterA.wfhMinHours, 4);
  assert.equal(clusterA.holidayExempt, false);

  // Cluster B 50% on regular day keeps On-Site unchanged (8h) and scales only WFH (2h)
  const clusterB50WithWfh = resolveStudentEffectiveDailyWorkload({
    baseWorkload,
    enrollment: {
      clusterId: { name: 'Cluster B', workloadType: 'B' },
      clusterPreferences: { workloadPercent: 50, excludeDailyWfhWorkload: false }
    },
    dateStr: '2026-12-14', // Monday
    festivalDateSet
  });
  assert.equal(clusterB50WithWfh.holidayExempt, false);
  assert.equal(clusterB50WithWfh.onsiteMinHours, 8);
  assert.equal(clusterB50WithWfh.wfhAllocated, true);
  assert.equal(clusterB50WithWfh.wfhMinHours, 2);

  // Cluster B 50% + No Daily WFH on regular day keeps On-Site unchanged (8h) and sets WFH off (0h)
  const clusterB50 = resolveStudentEffectiveDailyWorkload({
    baseWorkload,
    enrollment: {
      clusterId: { name: 'Cluster B', workloadType: 'B' },
      clusterPreferences: { workloadPercent: 50, excludeDailyWfhWorkload: true }
    },
    dateStr: '2026-12-14', // Monday
    festivalDateSet
  });
  assert.equal(clusterB50.holidayExempt, false);
  assert.equal(clusterB50.onsiteMinHours, 8);
  assert.equal(clusterB50.wfhAllocated, false);
  assert.equal(clusterB50.wfhMinHours, 0);
  assert.equal(clusterB50.autoOnsiteCheckoutTime, '17:00');
  assert.equal(clusterB50.autoWfhTime, '19:00');
  assert.equal(clusterB50.appliedWorkloadPercent, 50);

  // Cluster B 75% with No Festival on Christmas -> 0 hours holiday exempt
  const clusterBFest = resolveStudentEffectiveDailyWorkload({
    baseWorkload,
    enrollment: {
      clusterId: { name: 'Cluster B', workloadType: 'B' },
      clusterPreferences: { workloadPercent: 75, excludeFestivalWorkload: true }
    },
    dateStr: '2026-12-25',
    festivalDateSet
  });
  assert.equal(clusterBFest.holidayExempt, true);
  assert.equal(clusterBFest.onsiteAllocated, false);
  assert.equal(clusterBFest.wfhAllocated, false);
  assert.equal(clusterBFest.onsiteMinHours, 0);

  // Cluster B 25% with No Sunday on Sunday 2026-12-13 -> holiday exempt
  const clusterBSun = resolveStudentEffectiveDailyWorkload({
    baseWorkload,
    enrollment: {
      clusterId: { name: 'Cluster B', workloadType: 'B' },
      clusterPreferences: { workloadPercent: 25, excludeSundayWorkload: true }
    },
    dateStr: '2026-12-13',
    festivalDateSet
  });
  assert.equal(clusterBSun.holidayExempt, true);
  assert.equal(clusterBSun.onsiteMinHours, 0);
});

test('deriveClusterBWorkloadFromSource keeps On-Site fixed and scales WFH + preserves CO/Auto overrides', () => {
  const source = {
    onsiteAllocated: true,
    onsiteMinHours: 8,
    onsiteMaxHours: 10,
    wfhAllocated: true,
    wfhMinHours: 4,
    wfhMaxHours: 6,
    autoWfhEnabled: true,
    autoWfhTime: '19:00',
    autoOnsiteCheckoutEnabled: true,
    autoOnsiteCheckoutTime: '17:00'
  };
  const derived = deriveClusterBWorkloadFromSource({
    sourceWorkload: source,
    clusterBId: '65a00000000000000000000b',
    clusterBEnrollments: [
      { clusterPreferences: { workloadPercent: 50 } },
      { clusterPreferences: { workloadPercent: 25 } }
    ],
    dateStr: '2026-12-14',
    festivalDateSet: new Set()
  });
  assert.equal(derived.clusterId, '65a00000000000000000000b');
  assert.equal(derived.onsiteMinHours, 8); // On-Site stays identical to Cluster A
  assert.equal(derived.wfhMinHours, 2);    // 50% of 4h WFH
  assert.equal(derived.autoOnsiteCheckoutTime, '17:00');
  assert.equal(derived.autoWfhTime, '19:00');

  const derivedWithCustomSchedule = deriveClusterBWorkloadFromSource({
    sourceWorkload: source,
    clusterBId: '65a00000000000000000000b',
    clusterBEnrollments: [{ clusterPreferences: { workloadPercent: 50 } }],
    existingClusterBWorkload: {
      autoOnsiteCheckoutEnabled: true,
      autoOnsiteCheckoutTime: '16:30',
      autoWfhEnabled: false,
      autoWfhTime: '18:30'
    },
    dateStr: '2026-12-14',
    festivalDateSet: new Set()
  });
  assert.equal(derivedWithCustomSchedule.autoOnsiteCheckoutEnabled, true);
  assert.equal(derivedWithCustomSchedule.autoOnsiteCheckoutTime, '16:30');
  assert.equal(derivedWithCustomSchedule.autoWfhEnabled, false);
  assert.equal(derivedWithCustomSchedule.autoWfhTime, '18:30');
});
