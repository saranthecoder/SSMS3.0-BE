const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseWorkloadHours,
  normalizeWorkloadFields,
  dedupeBulkWorkloads,
  buildWorkloadsByClusterMap,
  resolveOverridePolicyForStudent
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
