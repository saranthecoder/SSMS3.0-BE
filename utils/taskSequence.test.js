const test = require('node:test');
const assert = require('node:assert');
const {
  resolveEffectiveWeekAndDay,
  formatClusterCodeSuffix,
  buildSequentialTaskTitle,
  parseSequentialTaskTitle,
  computeNextTaskNumbers
} = require('./taskSequence');

test('formatClusterCodeSuffix & buildSequentialTaskTitle follow common vs cluster naming', () => {
  assert.strictEqual(formatClusterCodeSuffix(''), '');
  assert.strictEqual(formatClusterCodeSuffix('Cluster A'), 'C_A');
  assert.strictEqual(formatClusterCodeSuffix('Cluster B'), 'C_B');
  assert.strictEqual(formatClusterCodeSuffix('cluster c'), 'C_C');
  assert.strictEqual(formatClusterCodeSuffix('Cluster Alpha'), 'C_ALPHA');

  assert.strictEqual(
    buildSequentialTaskTitle({ week: 3, day: 2, taskNumber: 1, clusterName: '' }),
    'W3D2T1'
  );
  assert.strictEqual(
    buildSequentialTaskTitle({ week: 3, day: 2, taskNumber: 1, clusterName: 'Cluster A' }),
    'W3D2T1C_A'
  );
  assert.strictEqual(
    buildSequentialTaskTitle({ week: 3, day: 2, taskNumber: 4, clusterName: 'Cluster B' }),
    'W3D2T4C_B'
  );
});

test('resolveEffectiveWeekAndDay auto-advances daily and skips Sundays on 6-day schedules', () => {
  // Anchor: Tuesday 2026-12-08 as Week 3 Day 2, 6 days/week
  const config = {
    anchorWeek: 3,
    anchorDay: 2,
    anchorDateStr: '2026-12-08',
    daysPerWeek: 6,
    autoAdvanceDaily: true
  };

  // Same day (Tue Dec 8) -> W3D2
  const sameDay = resolveEffectiveWeekAndDay(config, new Date('2026-12-08T07:00:00.000Z'));
  assert.strictEqual(sameDay.prefix, 'W3D2');

  // Next day (Wed Dec 9) -> W3D3
  const nextDay = resolveEffectiveWeekAndDay(config, new Date('2026-12-09T07:00:00.000Z'));
  assert.strictEqual(nextDay.prefix, 'W3D3');

  // Saturday Dec 12 -> W3D6
  const sat = resolveEffectiveWeekAndDay(config, new Date('2026-12-12T07:00:00.000Z'));
  assert.strictEqual(sat.prefix, 'W3D6');

  // Sunday Dec 13 -> skipped Sunday, stays W3D6
  const sun = resolveEffectiveWeekAndDay(config, new Date('2026-12-13T07:00:00.000Z'));
  assert.strictEqual(sun.prefix, 'W3D6');

  // Monday Dec 14 -> rolls over cleanly to W4D1
  const mon = resolveEffectiveWeekAndDay(config, new Date('2026-12-14T07:00:00.000Z'));
  assert.strictEqual(mon.prefix, 'W4D1');

  // Pinned (autoAdvanceDaily: false) -> stays W3D2 regardless of date
  const pinned = resolveEffectiveWeekAndDay(
    { ...config, autoAdvanceDaily: false },
    new Date('2026-12-14T07:00:00.000Z')
  );
  assert.strictEqual(pinned.prefix, 'W3D2');
});

test('parseSequentialTaskTitle & computeNextTaskNumbers track sequences independently per cluster stream', () => {
  const clusters = [
    { _id: 'cA', name: 'Cluster A' },
    { _id: 'cB', name: 'Cluster B' }
  ];

  const parsedCommon = parseSequentialTaskTitle('W3D2T5');
  assert.deepStrictEqual(parsedCommon, { week: 3, day: 2, taskNumber: 5, clusterCode: '' });

  const parsedCluster = parseSequentialTaskTitle('W3D2T2C_A');
  assert.deepStrictEqual(parsedCluster, { week: 3, day: 2, taskNumber: 2, clusterCode: 'C_A' });

  const tasks = [
    { title: 'W3D2T1', clusterId: null },
    { title: 'W3D2T4', clusterId: null },
    { title: 'W3D2T5', clusterId: null },
    { title: 'W3D2T1C_A', clusterId: 'cA' },
    { title: 'W3D2T2C_A', clusterId: 'cA' },
    { title: 'W3D1T9', clusterId: null } // Different day -> ignored for W3D2
  ];

  const { nextNumbers } = computeNextTaskNumbers({ tasks, clusters, week: 3, day: 2 });
  assert.strictEqual(nextNumbers.common, 6);
  assert.strictEqual(nextNumbers.cA, 3);
  assert.strictEqual(nextNumbers.cB, 1);
});

test('computeNextTaskNumbers prevents duplicating legacy plain-title cluster tasks (e.g. W3D2T2 on Cluster A) and parses spaced C_B', () => {
  const clusters = [
    { _id: 'cA', name: 'Cluster A' },
    { _id: 'cB', name: 'Cluster B' }
  ];

  // Mirrors live DB: W3D2T1 (Common), W3D2T2 (Cluster A, no C_A suffix), W3D2T3 (Cluster A), W3D2T2 C_B (spaced, Cluster B)
  const tasks = [
    { title: 'W3D2T1', clusterId: null },
    { title: 'W3D2T2', clusterId: 'cA' },
    { title: 'W3D2T3', clusterId: 'cA' },
    { title: 'W3D2T2 C_B', clusterId: 'cB' }
  ];

  const { nextNumbers } = computeNextTaskNumbers({ tasks, clusters, week: 3, day: 2 });
  // Common skips W3D2T2 & W3D2T3 -> becomes 4 (W3D2T4)
  assert.strictEqual(nextNumbers.common, 4);
  // Cluster A continues from its max (T3) -> becomes 4 (W3D2T4C_A)
  assert.strictEqual(nextNumbers.cA, 4);
  // Cluster B skips spaced "W3D2T2 C_B" -> becomes 3 (W3D2T3C_B)
  assert.strictEqual(nextNumbers.cB, 3);
});
