const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const ClusterBWorkloadPlan = require('../models/ClusterBWorkloadPlan');
const {
  calculateDeterministicStudentQuotas,
  generateClusterBWorkloadPreview,
  enforceDeterministicWorkloadInvariants,
  formatClusterBTaskTitle,
  summarizePlanByPercentTier
} = require('./saruWorkloadEngine');

const oid = () => new mongoose.Types.ObjectId();

const buildSampleClusterAPublicationAndTasks = () => {
  const batchId = oid();
  const mentorId = oid();
  const pubId = oid();
  const tasks = [];
  const pubTaskSnaps = [];

  const addTask = ({ title, workloadCategory, taskCategory = 'CW', description, maxMarks = 10, dayOffset = 0, requiredLinks = [] }) => {
    const _id = oid();
    const dt = new Date(Date.UTC(2026, 11, 14 + dayOffset, 4, 30, 0)); // Dec 14..20 2026 IST 10:00 AM
    const doc = {
      _id,
      batchId,
      title,
      description: description || `Original instructions & evaluation rubric for ${title}`,
      taskType: requiredLinks.length > 0 ? 'link' : 'text',
      category: taskCategory,
      workloadCategory,
      maxMarks,
      scheduledAt: dt,
      dueDate: new Date(dt.getTime() + 6 * 60 * 60 * 1000),
      status: 'published',
      isOptional: false,
      requiredLinks
    };
    tasks.push(doc);
    pubTaskSnaps.push({
      taskId: _id,
      title: doc.title,
      taskCategory: doc.category,
      workloadCategory: doc.workloadCategory,
      maxMarks: doc.maxMarks,
      scheduledAt: doc.scheduledAt,
      dueDate: doc.dueDate,
      clusterId: null,
      clusterNameSnapshot: 'Cluster A',
      isOptional: false
    });
  };

  // 20 Regular Classroom tasks spanning arrays, OOP, SQL, React, System Design & prerequisites
  const classroomTopics = [
    { t: 'W3D1T1 Arrays Basics Intro', d: 'Easy warm-up on Arrays', m: 10, day: 0 },
    { t: 'W3D1T2 Arrays Two Pointers', d: 'Core Array technique', m: 15, day: 0 },
    { t: 'W3D1T3 Recursion Basics Intro', d: 'Foundation Recursion', m: 10, day: 0 },
    { t: 'W3D1T4 Java OOP Classes Practice', d: 'Inheritance & Interfaces', m: 15, day: 0 },
    { t: 'W3D2T1 SQL Joins Foundation', d: 'Easy SQL inner/left join', m: 10, day: 1 },
    { t: 'W3D2T2 SQL Indexing Hard Challenge', d: 'Advanced SQL query tuning', m: 25, day: 1 },
    { t: 'W3D2T3 React Components Part 1', d: 'Starter JSX & props', m: 10, day: 1 },
    { t: 'W3D2T4 React Components Part 2', d: 'Hooks & state management', m: 15, day: 1 },
    { t: 'W3D3T1 Sorting & Binary Search Core', d: 'Core binary search', m: 15, day: 2 },
    { t: 'W3D3T2 Linked List Practice', d: 'Core linked list pointers', m: 15, day: 2 },
    { t: 'W3D3T3 Express REST API Controller', d: 'Backend Express middleware', m: 15, day: 2 },
    { t: 'W3D3T4 Dynamic Programming Intro', d: 'Easy memoization intro', m: 10, day: 2 },
    { t: 'W3D4T1 Trees & Graph BFS', d: 'Core graph traversal', m: 15, day: 3 },
    { t: 'W3D4T2 System Design Caching Challenge', d: 'Hard scalability architecture', m: 25, day: 3 },
    { t: 'W3D4T3 React Router Integration', d: 'Core frontend routing', m: 15, day: 3 },
    { t: 'W3D5T1 MongoDB Aggregation Challenge', d: 'Advanced database pipeline', m: 25, day: 4 },
    { t: 'W3D5T2 Java Streams Basics', d: 'Foundation Java functional', m: 10, day: 4 },
    { t: 'W3D5T3 Graph DFS Optimization Hard', d: 'Advanced graph challenge', m: 25, day: 4 },
    { t: 'W3D6T1 Fullstack API Capstone', d: 'Advanced Express + React', m: 30, day: 5 },
    { t: 'W3D6T2 Aptitude Mock Review Intro', d: 'Easy quantitative warm-up', m: 10, day: 5 }
  ];
  classroomTopics.forEach((item, idx) => {
    addTask({
      title: item.t,
      workloadCategory: 'regular_classroom',
      taskCategory: 'CW',
      description: item.d,
      maxMarks: item.m,
      dayOffset: item.day,
      requiredLinks: idx % 3 === 0 ? [{ label: 'GitHub Repo URL', isMandatory: true }] : []
    });
  });

  // 10 Daily WFH tasks
  for (let i = 1; i <= 10; i++) {
    addTask({
      title: `WFH Practice Task ${i}`,
      workloadCategory: 'daily_wfh',
      taskCategory: 'HW',
      description: i <= 3 ? 'Easy homework review' : i >= 8 ? 'Advanced homework challenge' : 'Core homework practice',
      maxMarks: i >= 8 ? 20 : 10,
      dayOffset: (i - 1) % 6
    });
  }

  // 4 Sunday tasks
  for (let i = 1; i <= 4; i++) {
    addTask({
      title: `Sunday Weekly Sprint ${i}`,
      workloadCategory: 'sunday_workload',
      taskCategory: 'HW',
      description: 'Sunday revision drill',
      maxMarks: 15,
      dayOffset: 6
    });
  }

  // 4 Festival tasks
  for (let i = 1; i <= 4; i++) {
    addTask({
      title: `Festival Special Assignment ${i}`,
      workloadCategory: 'festival_holiday',
      taskCategory: 'General',
      description: 'Festival holiday practice module',
      maxMarks: 10,
      dayOffset: 3
    });
  }

  const publication = {
    _id: pubId,
    batchId,
    batchName: 'Batch 2026',
    weekStartDate: '2026-12-14',
    weekEndDate: '2026-12-20',
    weekKey: '2026-12-14_to_2026-12-20',
    version: 1,
    mentorId,
    tasks: pubTaskSnaps
  };

  return { batchId, publication, dbTasks: tasks };
};

test('Phase 6: Deterministic quota calculation matches specification example (Classroom=20, WFH=10, Sun=4, Fest=4) with ceil rounding', () => {
  const sourceCounts = { regular_classroom: 20, daily_wfh: 10, sunday_workload: 4, festival_holiday: 4 };

  const res100 = calculateDeterministicStudentQuotas({ sourceCounts, preferences: { workloadPercent: 100 }, roundingRule: 'ceil' });
  assert.deepEqual(res100.counts, { classroomCount: 20, wfhCount: 10, sundayCount: 4, festivalCount: 4, totalCount: 38 });

  const res75 = calculateDeterministicStudentQuotas({ sourceCounts, preferences: { workloadPercent: 75 }, roundingRule: 'ceil' });
  assert.deepEqual(res75.counts, { classroomCount: 15, wfhCount: 8, sundayCount: 3, festivalCount: 3, totalCount: 29 });

  const res50 = calculateDeterministicStudentQuotas({ sourceCounts, preferences: { workloadPercent: 50 }, roundingRule: 'ceil' });
  assert.deepEqual(res50.counts, { classroomCount: 10, wfhCount: 5, sundayCount: 2, festivalCount: 2, totalCount: 19 });

  const res25 = calculateDeterministicStudentQuotas({ sourceCounts, preferences: { workloadPercent: 25 }, roundingRule: 'ceil' });
  assert.deepEqual(res25.counts, { classroomCount: 5, wfhCount: 3, sundayCount: 1, festivalCount: 1, totalCount: 10 });
});

test('Phase 6: Configurable rounding rules (ceil vs round vs floor) behave consistently', () => {
  const sourceCounts = { regular_classroom: 9, daily_wfh: 10, sunday_workload: 3, festival_holiday: 3 };

  // 9 * 25% = 2.25 -> ceil=3, round=2, floor=2; 10 * 25% = 2.5 -> ceil=3, round=3, floor=2
  const ceilRes = calculateDeterministicStudentQuotas({ sourceCounts, preferences: { workloadPercent: 25 }, roundingRule: 'ceil' });
  const roundRes = calculateDeterministicStudentQuotas({ sourceCounts, preferences: { workloadPercent: 25 }, roundingRule: 'round' });
  const floorRes = calculateDeterministicStudentQuotas({ sourceCounts, preferences: { workloadPercent: 25 }, roundingRule: 'floor' });

  assert.equal(ceilRes.counts.classroomCount, 3);
  assert.equal(ceilRes.counts.wfhCount, 3);
  assert.equal(ceilRes.counts.sundayCount, 1);

  assert.equal(roundRes.counts.classroomCount, 2);
  assert.equal(roundRes.counts.wfhCount, 3);
  assert.equal(roundRes.counts.sundayCount, 1);

  assert.equal(floorRes.counts.classroomCount, 2);
  assert.equal(floorRes.counts.wfhCount, 2);
  assert.equal(floorRes.counts.sundayCount, 0);
});

test('Phase 6: Exhaustive matrix across all 4 percentages (100/75/50/25) x all 8 exclusion combinations (32 student plans)', () => {
  const { batchId, publication, dbTasks } = buildSampleClusterAPublicationAndTasks();
  const clusterBId = oid();

  const percentages = [100, 75, 50, 25];
  const bools = [false, true];
  const enrollments = [];

  for (const pct of percentages) {
    for (const noSun of bools) {
      for (const noFest of bools) {
        for (const noWfh of bools) {
          enrollments.push({
            batchId,
            status: 'approved',
            clusterId: { _id: clusterBId, name: 'Cluster B', workloadType: 'flexible', isDeleted: false },
            studentId: {
              _id: oid(),
              name: `Student_${pct}_S${noSun ? 1 : 0}_F${noFest ? 1 : 0}_W${noWfh ? 1 : 0}`,
              rollNumber: `R_${pct}_${noSun ? 1 : 0}${noFest ? 1 : 0}${noWfh ? 1 : 0}`
            },
            clusterPreferences: {
              workloadPercent: pct,
              excludeSundayWorkload: noSun,
              excludeFestivalWorkload: noFest,
              excludeDailyWfhWorkload: noWfh,
              effectiveFromDateStr: '2026-12-01'
            }
          });
        }
      }
    }
  }

  assert.equal(enrollments.length, 32);

  const plan = generateClusterBWorkloadPreview({
    publication,
    dbTasks,
    clusterBEnrollments: enrollments,
    roundingRule: 'ceil',
    generatedBy: publication.mentorId
  });

  assert.equal(plan.studentPlans.length, 32);
  assert.deepEqual(plan.summaryStats.percentBreakdown, { 100: 8, 75: 8, 50: 8, 25: 8 });
  assert.deepEqual(plan.summaryStats.exclusionCounts, { noSunday: 16, noFestival: 16, noDailyWfh: 16 });

  const sourceById = new Map(dbTasks.map(d => [d._id.toString(), d]));
  const expectedClassroom = { 100: 20, 75: 15, 50: 10, 25: 5 };
  const expectedWfh = { 100: 10, 75: 8, 50: 5, 25: 3 };
  const expectedSun = { 100: 4, 75: 3, 50: 2, 25: 1 };
  const expectedFest = { 100: 4, 75: 3, 50: 2, 25: 1 };

  for (const sp of plan.studentPlans) {
    const p = sp.approvedPreferences;
    // Classroom is NEVER removed even when all exclusions are enabled
    assert.equal(sp.counts.classroomCount, expectedClassroom[p.workloadPercent]);
    assert.ok(sp.counts.classroomCount > 0);

    // Exclusion checks
    assert.equal(sp.counts.wfhCount, p.excludeDailyWfhWorkload ? 0 : expectedWfh[p.workloadPercent]);
    assert.equal(sp.counts.sundayCount, p.excludeSundayWorkload ? 0 : expectedSun[p.workloadPercent]);
    assert.equal(sp.counts.festivalCount, p.excludeFestivalWorkload ? 0 : expectedFest[p.workloadPercent]);
    assert.equal(
      sp.counts.totalCount,
      sp.counts.classroomCount + sp.counts.wfhCount + sp.counts.sundayCount + sp.counts.festivalCount
    );
    assert.equal(sp.selectedTasks.length, sp.counts.totalCount);

    // No duplicates, no invented tasks, verbatim descriptions & criteria preserved
    const seen = new Set();
    for (const sel of sp.selectedTasks) {
      const tid = sel.taskId.toString();
      assert.ok(!seen.has(tid), `Duplicate task found: ${tid}`);
      seen.add(tid);

      const orig = sourceById.get(tid);
      assert.ok(orig, `Invented task reference: ${tid}`);
      assert.equal(sel.title, orig.title);
      assert.equal(sel.description, orig.description);
      assert.equal(sel.workloadCategory, orig.workloadCategory);
      assert.equal(sel.maxMarks, orig.maxMarks);
      assert.equal(sel.requiredLinks.length, orig.requiredLinks.length);
    }
  }
});

test('Phase 6: Preserves sequential prerequisites (W3D1T1 before W3D1T2) & enforces anti-override invariants', () => {
  const { batchId, publication, dbTasks } = buildSampleClusterAPublicationAndTasks();
  const clusterBId = oid();

  const enr50 = {
    batchId,
    status: 'approved',
    clusterId: { _id: clusterBId, name: 'Cluster B', workloadType: 'flexible', isDeleted: false },
    studentId: { _id: oid(), name: 'Balanced Student', rollNumber: 'R50' },
    clusterPreferences: {
      workloadPercent: 50,
      excludeSundayWorkload: true,
      excludeFestivalWorkload: false,
      excludeDailyWfhWorkload: false,
      effectiveFromDateStr: '2026-12-01'
    }
  };

  const plan = generateClusterBWorkloadPreview({
    publication,
    dbTasks,
    clusterBEnrollments: [enr50],
    roundingRule: 'ceil'
  });

  const sp = plan.studentPlans[0];
  // Balanced across multiple learning objectives & all 3 difficulty tiers
  assert.ok(sp.saruAiInsights.learningObjectivesCovered.length >= 5);
  assert.ok(sp.saruAiInsights.difficultyDistribution.Foundation >= 1);
  assert.ok(sp.saruAiInsights.difficultyDistribution.Core >= 1);
  assert.ok(sp.saruAiInsights.difficultyDistribution.Advanced >= 1);

  // If W3D1T2 is chosen, its prerequisite W3D1T1 must also be included!
  const titles = new Set(sp.selectedTasks.map(t => t.title));
  if (titles.has('W3D1T2 Arrays Two Pointers')) {
    assert.ok(titles.has('W3D1T1 Arrays Basics Intro'));
  }

  // Tampering with AI selection triggers deterministic invariant guard
  const sourceById = new Map(dbTasks.map(d => [d._id.toString(), {
    ...d,
    taskIdStr: d._id.toString()
  }]));
  const tampered = {
    ...sp,
    selectedTasks: [...sp.selectedTasks.slice(0, -1)] // dropped 1 task
  };
  assert.throws(
    () => enforceDeterministicWorkloadInvariants({
      studentPlan: tampered,
      sourceTasksById: sourceById,
      expectedQuotas: { counts: sp.counts }
    }),
    /do not match deterministic Cluster B quotas/
  );
});

test('Phase 6: Respects future effectiveFromDateStr by using active historical Cluster B membership when week ends earlier', () => {
  const { batchId, publication, dbTasks } = buildSampleClusterAPublicationAndTasks();
  const clusterBId = oid();
  const studentId = oid();

  const enrollments = [{
    batchId,
    status: 'approved',
    clusterId: { _id: clusterBId, name: 'Cluster B', workloadType: 'flexible', isDeleted: false },
    studentId: { _id: studentId, name: 'Future Change Student', rollNumber: 'RFUT' },
    clusterPreferences: {
      workloadPercent: 25, // future preference starting AFTER Dec 20
      excludeSundayWorkload: true,
      excludeFestivalWorkload: true,
      excludeDailyWfhWorkload: true,
      effectiveFromDateStr: '2026-12-21'
    }
  }];

  const membershipsByStudentMap = new Map([[
    studentId.toString(),
    [{
      studentId,
      clusterNameSnapshot: 'Cluster B',
      joinedDateStr: '2026-12-01',
      effectiveFromDateStr: '2026-12-01',
      joinedAt: new Date('2026-12-01T00:00:00Z'),
      preferencesSnapshot: {
        workloadPercent: 75,
        excludeSundayWorkload: false,
        excludeFestivalWorkload: false,
        excludeDailyWfhWorkload: false
      }
    }]
  ]]);

  const plan = generateClusterBWorkloadPreview({
    publication,
    dbTasks,
    clusterBEnrollments: enrollments,
    membershipsByStudentMap,
    roundingRule: 'ceil'
  });

  const sp = plan.studentPlans[0];
  assert.equal(sp.preferenceSource, 'historical_cycle_membership');
  assert.equal(sp.approvedPreferences.workloadPercent, 75);
  assert.equal(sp.counts.classroomCount, 15);

  // Also verify Mongoose model accepts generated plan cleanly
  const modelDoc = new ClusterBWorkloadPlan(plan);
  const validationErr = modelDoc.validateSync();
  assert.equal(validationErr, undefined);
});

test('Auto-Sync Incremental Split: Sequential Cluster A task additions preserve already-allocated Cluster B tasks and never exceed chosen percentages', () => {
  const { batchId, publication, dbTasks } = buildSampleClusterAPublicationAndTasks();
  const classroomTasks = dbTasks.filter(t => t.workloadCategory === 'regular_classroom').slice(0, 4);
  const clusterBId = oid();
  const s50 = oid();
  const s25 = oid();

  const enrollments = [
    {
      batchId,
      status: 'approved',
      clusterId: { _id: clusterBId, name: 'Cluster B', workloadType: 'flexible', isDeleted: false },
      studentId: { _id: s50, name: 'Half Pace Student', rollNumber: 'R50' },
      clusterPreferences: { workloadPercent: 50, excludeSundayWorkload: false, excludeFestivalWorkload: false, excludeDailyWfhWorkload: false, effectiveFromDateStr: '2026-12-01' }
    },
    {
      batchId,
      status: 'approved',
      clusterId: { _id: clusterBId, name: 'Cluster B', workloadType: 'flexible', isDeleted: false },
      studentId: { _id: s25, name: 'Quarter Pace Student', rollNumber: 'R25' },
      clusterPreferences: { workloadPercent: 25, excludeSundayWorkload: false, excludeFestivalWorkload: false, excludeDailyWfhWorkload: false, effectiveFromDateStr: '2026-12-01' }
    }
  ];

  // Step 1: Mentor assigns 1st Cluster A task -> both 50% and 25% get task[0] (ceil = 1)
  const makePub = (tasksSlice) => ({
    ...publication,
    _id: oid(),
    tasks: tasksSlice.map(t => ({
      taskId: t._id,
      title: t.title,
      taskCategory: t.category,
      workloadCategory: t.workloadCategory,
      maxMarks: t.maxMarks,
      dueDate: t.dueDate,
      scheduledAt: t.scheduledAt,
      isOptional: t.isOptional
    }))
  });

  const activeMap = new Map([
    [s50.toString(), new Set()],
    [s25.toString(), new Set()]
  ]);

  for (let i = 1; i <= 4; i++) {
    const slice = classroomTasks.slice(0, i);
    const plan = generateClusterBWorkloadPreview({
      publication: makePub(slice),
      dbTasks: slice,
      clusterBEnrollments: enrollments,
      existingActiveTaskIdsByStudentMap: activeMap,
      roundingRule: 'ceil'
    });
    for (const sp of plan.studentPlans) {
      const sid = sp.studentId.toString();
      for (const st of sp.selectedTasks) {
        activeMap.get(sid).add(st.taskId.toString());
      }
    }
  }

  // After assigning 4 Cluster A tasks one by one, total allocated tasks stay strictly <= ceil(4 * pct)
  assert.equal(activeMap.get(s50.toString()).size, 2);
  assert.equal(activeMap.get(s25.toString()).size, 1);
});

test('assignPersonalizedScheduleTimings splits Cluster B task timings evenly across each student working-hour window', () => {
  const batchId = oid();
  const pubId = oid();
  const cBId = oid();
  // 4 Cluster A tasks starting at 09:00 AM IST on 2026-12-15 (8-hour Cluster A working day)
  const makeTask = (idx, startHourIST) => {
    const _id = oid();
    const sched = new Date(`2026-12-15T${String(startHourIST).padStart(2, '0')}:00:00+05:30`);
    const due = new Date(`2026-12-15T${String(startHourIST + 2).padStart(2, '0')}:00:00+05:30`);
    return { _id, batchId, title: `W4D2T${idx}C_A`, workloadCategory: 'regular_classroom', category: 'CW', maxMarks: 10, scheduledAt: sched, dueDate: due };
  };
  const dbTasks = [makeTask(1, 9), makeTask(2, 11), makeTask(3, 13), makeTask(4, 15)];
  const pub = {
    _id: pubId,
    batchId,
    batchName: 'MT3',
    version: 1,
    weekStartDate: '2026-12-14',
    weekEndDate: '2026-12-20',
    weekKey: '2026-12-14_2026-12-20',
    tasks: dbTasks.map(t => ({ taskId: t._id, title: t.title, workloadCategory: t.workloadCategory, taskCategory: 'CW', maxMarks: 10, scheduledAt: t.scheduledAt, dueDate: t.dueDate }))
  };

  const s100 = oid();
  const s50 = oid();
  const s25 = oid();
  const enrollments = [
    { studentId: { _id: s100, name: 'A100' }, clusterId: { _id: cBId, name: 'Cluster B', workloadType: 'B' }, clusterPreferences: { workloadPercent: 100 } },
    { studentId: { _id: s50, name: 'B50' }, clusterId: { _id: cBId, name: 'Cluster B', workloadType: 'B' }, clusterPreferences: { workloadPercent: 50 } },
    { studentId: { _id: s25, name: 'C25' }, clusterId: { _id: cBId, name: 'Cluster B', workloadType: 'B' }, clusterPreferences: { workloadPercent: 25 } }
  ];

  const plan = generateClusterBWorkloadPreview({
    publication: pub,
    dbTasks,
    clusterBEnrollments: enrollments,
    roundingRule: 'ceil',
    workingHoursContext: { checkInTime: '09:00', autoWfhTime: '19:00', onsiteMinHours: 8, wfhMinHours: 4 }
  });

  const p100 = plan.studentPlans.find(sp => sp.studentId.toString() === s100.toString());
  const p50 = plan.studentPlans.find(sp => sp.studentId.toString() === s50.toString());
  const p25 = plan.studentPlans.find(sp => sp.studentId.toString() === s25.toString());

  // 100% -> 4 tasks preserving exact Cluster A timings (2h/task: starts 09:00 AM IST, last ends 17:00 PM IST)
  assert.equal(p100.selectedTasks.length, 4);
  assert.equal(new Date(p100.selectedTasks[0].scheduledAt).getTime(), dbTasks[0].scheduledAt.getTime());
  assert.equal(new Date(p100.selectedTasks[3].dueDate).getTime(), dbTasks[3].dueDate.getTime());

  // 50% -> 2 tasks with inverse deadline scaling (2h * 100/50 = 4h/task -> 09:00->13:00 and 13:00->17:00 IST)
  assert.equal(p50.selectedTasks.length, 2);
  assert.equal(new Date(p50.selectedTasks[0].scheduledAt).getTime(), new Date('2026-12-15T09:00:00+05:30').getTime());
  assert.equal(new Date(p50.selectedTasks[0].dueDate).getTime(), new Date('2026-12-15T13:00:00+05:30').getTime());
  assert.equal(new Date(p50.selectedTasks[1].scheduledAt).getTime(), new Date('2026-12-15T13:00:00+05:30').getTime());
  assert.equal(new Date(p50.selectedTasks[1].dueDate).getTime(), new Date('2026-12-15T17:00:00+05:30').getTime());

  // 25% -> 1 task with inverse deadline scaling (2h * 100/25 = 8h/task -> 09:00->17:00 IST)
  assert.equal(p25.selectedTasks.length, 1);
  assert.equal(new Date(p25.selectedTasks[0].scheduledAt).getTime(), new Date('2026-12-15T09:00:00+05:30').getTime());
  assert.equal(new Date(p25.selectedTasks[0].dueDate).getTime(), new Date('2026-12-15T17:00:00+05:30').getTime());

  // Daily explicit task-window scaling: Mentor schedules 4 Cluster A tasks across 09:00->13:00 (1h/task baseline)
  const tightTasks = [0, 1, 2, 3].map(i => ({
    _id: oid(),
    batchId,
    title: `W4D2T${i + 1}C_A`,
    workloadCategory: 'regular_classroom',
    category: 'CW',
    maxMarks: 10,
    scheduledAt: new Date(`2026-12-15T${String(9 + i).padStart(2, '0')}:00:00+05:30`),
    dueDate: new Date(`2026-12-15T${String(10 + i).padStart(2, '0')}:00:00+05:30`)
  }));
  const tightPub = {
    ...pub,
    _id: oid(),
    weekStartDate: '2026-12-15',
    weekEndDate: '2026-12-15',
    weekKey: '2026-12-15_to_2026-12-15',
    tasks: tightTasks.map(t => ({ taskId: t._id, title: t.title, workloadCategory: t.workloadCategory, taskCategory: 'CW', maxMarks: 10, scheduledAt: t.scheduledAt, dueDate: t.dueDate }))
  };
  const tightPlan = generateClusterBWorkloadPreview({
    publication: tightPub,
    dbTasks: tightTasks,
    clusterBEnrollments: enrollments,
    roundingRule: 'ceil',
    workingHoursContext: { checkInTime: '09:00', onsiteMinHours: 8 }
  });
  const tp50 = tightPlan.studentPlans.find(sp => sp.studentId.toString() === s50.toString());
  const tp25 = tightPlan.studentPlans.find(sp => sp.studentId.toString() === s25.toString());
  // 50% of 1h baseline = 2h/task -> 2 tasks cleanly occupy 09:00->13:00 IST (each task twice as relaxed as 100%)
  assert.equal(tp50.selectedTasks.length, 2);
  assert.equal(new Date(tp50.selectedTasks[0].scheduledAt).getTime(), new Date('2026-12-15T09:00:00+05:30').getTime());
  assert.equal(new Date(tp50.selectedTasks[0].dueDate).getTime(), new Date('2026-12-15T11:00:00+05:30').getTime());
  assert.equal(new Date(tp50.selectedTasks[1].dueDate).getTime(), new Date('2026-12-15T13:00:00+05:30').getTime());
  // 25% of 1h baseline = 4h/task -> 1 task spans 09:00->13:00 IST (4x more relaxed than 100%)
  assert.equal(tp25.selectedTasks.length, 1);
  assert.equal(new Date(tp25.selectedTasks[0].scheduledAt).getTime(), new Date('2026-12-15T09:00:00+05:30').getTime());
  assert.equal(new Date(tp25.selectedTasks[0].dueDate).getTime(), new Date('2026-12-15T13:00:00+05:30').getTime());

  // Unique percentage tier suffixes: 100%->1, 75%->2, 50%->3, 25%->4 while source title stays intact
  assert.equal(formatClusterBTaskTitle('W4D2T1C_A', 100), 'W4D2T1C_A1');
  assert.equal(formatClusterBTaskTitle('W4D2T1C_A', 75), 'W4D2T1C_A2');
  assert.equal(formatClusterBTaskTitle('W4D2T1C_A', 50), 'W4D2T1C_A3');
  assert.equal(formatClusterBTaskTitle('W4D2T1C_A', 25), 'W4D2T1C_A4');

  const s75 = oid();
  const s100B = oid();
  const tierPlan = generateClusterBWorkloadPreview({
    publication: tightPub,
    dbTasks: tightTasks,
    clusterBEnrollments: [
      { ...enrollments[0], studentId: { _id: s100B, name: 'Stu 100', rollNumber: 'R100' }, clusterPreferences: { workloadPercent: 100 } },
      { ...enrollments[0], studentId: { _id: s75, name: 'Stu 75', rollNumber: 'R75' }, clusterPreferences: { workloadPercent: 75 } },
      ...enrollments
    ],
    roundingRule: 'ceil',
    workingHoursContext: { checkInTime: '09:00', onsiteMinHours: 8 }
  });
  const t100 = tierPlan.studentPlans.find(sp => sp.studentId.toString() === s100B.toString());
  const t75 = tierPlan.studentPlans.find(sp => sp.studentId.toString() === s75.toString());
  const t50 = tierPlan.studentPlans.find(sp => sp.studentId.toString() === s50.toString());
  const t25 = tierPlan.studentPlans.find(sp => sp.studentId.toString() === s25.toString());
  assert.ok(t100.selectedTasks.every(t => t.allocatedTitle === `${t.title}1`));
  assert.ok(t75.selectedTasks.every(t => t.allocatedTitle === `${t.title}2`));
  assert.ok(t50.selectedTasks.every(t => t.allocatedTitle === `${t.title}3`));
  assert.ok(t25.selectedTasks.every(t => t.allocatedTitle === `${t.title}4`));

  // Custom Start/End Window override (09:00 -> 17:00 IST, 4 tasks -> per-task duration scales inversely: 2h, 2.67h, 4h, 8h)
  const customPlan = generateClusterBWorkloadPreview({
    publication: tightPub,
    dbTasks: tightTasks,
    clusterBEnrollments: [
      { ...enrollments[0], studentId: { _id: s100B, name: 'Stu 100', rollNumber: 'R100' }, clusterPreferences: { workloadPercent: 100 } },
      { ...enrollments[0], studentId: { _id: s75, name: 'Stu 75', rollNumber: 'R75' }, clusterPreferences: { workloadPercent: 75 } },
      ...enrollments
    ],
    roundingRule: 'ceil',
    workingHoursContext: { checkInTime: '09:00', onsiteMinHours: 8 },
    scheduleOverride: { mode: 'custom_window', dateStr: '2026-12-15', startTime: '09:00', endTime: '17:00' }
  });
  const summaries = summarizePlanByPercentTier(customPlan);
  assert.equal(summaries.length, 4);
  const sum100 = summaries.find(s => s.percent === 100);
  const sum75 = summaries.find(s => s.percent === 75);
  const sum50 = summaries.find(s => s.percent === 50);
  const sum25 = summaries.find(s => s.percent === 25);
  assert.equal(sum100.suffixDigit, '1');
  assert.equal(sum75.suffixDigit, '2');
  assert.equal(sum50.suffixDigit, '3');
  assert.equal(sum25.suffixDigit, '4');
  const slotMs = (t) => new Date(t.dueDate).getTime() - new Date(t.scheduledAt).getTime();
  assert.ok(slotMs(sum75.tasks[0]) > slotMs(sum100.tasks[0]));
  assert.ok(slotMs(sum50.tasks[0]) > slotMs(sum75.tasks[0]));
  assert.ok(slotMs(sum25.tasks[0]) > slotMs(sum50.tasks[0]));
  assert.equal(new Date(sum100.windowEnd).getTime(), new Date('2026-12-15T17:00:00+05:30').getTime());
  assert.equal(new Date(sum75.windowEnd).getTime(), new Date('2026-12-15T17:00:00+05:30').getTime());
  assert.equal(new Date(sum50.windowEnd).getTime(), new Date('2026-12-15T17:00:00+05:30').getTime());
  assert.equal(new Date(sum25.windowEnd).getTime(), new Date('2026-12-15T17:00:00+05:30').getTime());

  // 2-task case (like Two Sum + Valid Parentheses over 09:00->17:00): 75% gets LONGER per-task deadline than 100% (5h20m vs 4h)
  const twoTasks = tightTasks.slice(0, 2);
  const twoPub = { ...tightPub, _id: oid(), tasks: twoTasks.map(t => ({ taskId: t._id, title: t.title, workloadCategory: t.workloadCategory, taskCategory: 'CW', maxMarks: 10, scheduledAt: t.scheduledAt, dueDate: t.dueDate })) };
  const twoPlan = generateClusterBWorkloadPreview({
    publication: twoPub,
    dbTasks: twoTasks,
    clusterBEnrollments: [
      { ...enrollments[0], studentId: { _id: s100B, name: 'Stu 100' }, clusterPreferences: { workloadPercent: 100 } },
      { ...enrollments[0], studentId: { _id: s75, name: 'Stu 75' }, clusterPreferences: { workloadPercent: 75 } },
      ...enrollments
    ],
    roundingRule: 'ceil',
    workingHoursContext: { checkInTime: '09:00', onsiteMinHours: 8 },
    scheduleOverride: { mode: 'custom_window', dateStr: '2026-12-15', startTime: '09:00', endTime: '17:00' }
  });
  const twoSumms = summarizePlanByPercentTier(twoPlan);
  const two100 = twoSumms.find(s => s.percent === 100);
  const two75 = twoSumms.find(s => s.percent === 75);
  const two50 = twoSumms.find(s => s.percent === 50);
  const two25 = twoSumms.find(s => s.percent === 25);
  assert.ok(slotMs(two75.tasks[0]) > slotMs(two100.tasks[0]));
  assert.ok(slotMs(two50.tasks[0]) > slotMs(two75.tasks[0]));
  assert.ok(slotMs(two25.tasks[0]) > slotMs(two50.tasks[0]));

  // Workload Hours % mode with batch onsiteMinHours=8 starting at 10:00 -> 50% gets 4h/task across 2 tasks (10:00 -> 18:00)
  const hoursPlan = generateClusterBWorkloadPreview({
    publication: tightPub,
    dbTasks: tightTasks,
    clusterBEnrollments: enrollments,
    roundingRule: 'ceil',
    workingHoursContext: { checkInTime: '10:00', onsiteMinHours: 8 },
    scheduleOverride: { mode: 'workload_hours', dateStr: '2026-12-15', startTime: '10:00' }
  });
  const hp50 = hoursPlan.studentPlans.find(sp => sp.studentId.toString() === s50.toString());
  assert.equal(new Date(hp50.selectedTasks[0].scheduledAt).getTime(), new Date('2026-12-15T10:00:00+05:30').getTime());
  assert.equal(new Date(hp50.selectedTasks[0].dueDate).getTime(), new Date('2026-12-15T14:00:00+05:30').getTime());
  assert.equal(new Date(hp50.selectedTasks[1].dueDate).getTime(), new Date('2026-12-15T18:00:00+05:30').getTime());
});
