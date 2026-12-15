const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const WeeklyWorkloadPublication = require('../models/WeeklyWorkloadPublication');
const Task = require('../models/Task');
const {
  WORKLOAD_CATEGORIES,
  normalizeWeekRange,
  inferTaskWorkloadCategory,
  filterClusterASourceTasksForWeek,
  buildPublicationSnapshotPayload,
  buildPostPublicationTriggerResult
} = require('./weeklyWorkloadPublication');

describe('Weekly Workload Publication (Phase 5)', () => {
  it('validates week start/end bounds and generates canonical weekKey', () => {
    const ok = normalizeWeekRange({ weekStartDate: '2026-12-14', weekEndDate: '2026-12-20' });
    assert.equal(ok.valid, true);
    assert.equal(ok.weekKey, '2026-12-14_to_2026-12-20');
    assert.equal(ok.daySpan, 7);

    const reversed = normalizeWeekRange({ weekStartDate: '2026-12-21', weekEndDate: '2026-12-20' });
    assert.equal(reversed.valid, false);

    const tooLong = normalizeWeekRange({ weekStartDate: '2026-12-01', weekEndDate: '2026-12-30' });
    assert.equal(tooLong.valid, false);
  });

  it('distinguishes all 4 workload categories while preserving existing task categories', () => {
    assert.deepEqual(WORKLOAD_CATEGORIES, ['regular_classroom', 'daily_wfh', 'sunday_workload', 'festival_holiday']);

    assert.equal(
      inferTaskWorkloadCategory({ title: 'W4D1T1', category: 'CW', dueDate: new Date('2026-12-14T18:00:00+05:30') }),
      'regular_classroom'
    );
    assert.equal(
      inferTaskWorkloadCategory({ title: 'W4D1T2 WFH Practice', category: 'HW', dueDate: new Date('2026-12-14T22:00:00+05:30') }),
      'daily_wfh'
    );
    assert.equal(
      inferTaskWorkloadCategory({ title: 'W4D7T1', category: 'General', dueDate: new Date('2026-12-20T18:00:00+05:30') }), // Sunday
      'sunday_workload'
    );
    assert.equal(
      inferTaskWorkloadCategory({ title: 'Pongal Special Project', category: 'Project', dueDate: new Date('2026-12-16T18:00:00+05:30') }),
      'festival_holiday'
    );
  });

  it('filters Cluster A and common batch tasks cleanly without drafts or Cluster B tasks', () => {
    const clusterA = { _id: 'clA', name: 'Cluster A', workloadType: 'structured' };
    const clusterB = { _id: 'clB', name: 'Cluster B', workloadType: 'flexible' };
    const clusterByIdMap = new Map([['clA', clusterA], ['clB', clusterB]]);

    const tasks = [
      { _id: 't1', title: 'W4D1T1', category: 'CW', status: 'published', clusterId: clusterA, dueDate: new Date('2026-12-14T18:00:00+05:30') },
      { _id: 't2', title: 'W4D1T2', category: 'HW', status: 'published', clusterId: null, dueDate: new Date('2026-12-15T18:00:00+05:30') },
      { _id: 't3', title: 'W4D1T1C_B', category: 'CW', status: 'published', clusterId: clusterB, dueDate: new Date('2026-12-14T18:00:00+05:30') },
      { _id: 't4', title: 'Draft Task', category: 'CW', status: 'draft', clusterId: clusterA, dueDate: new Date('2026-12-15T18:00:00+05:30') },
      { _id: 't5', title: 'Old Week Task', category: 'CW', status: 'published', clusterId: clusterA, dueDate: new Date('2026-12-01T18:00:00+05:30') }
    ];

    const filtered = filterClusterASourceTasksForWeek({
      tasks,
      weekStartDate: '2026-12-14',
      weekEndDate: '2026-12-20',
      clusterByIdMap
    });
    assert.deepEqual(filtered.map(t => t._id), ['t1', 't2']);
  });

  it('creates versioned non-duplicating snapshots, rejects duplicates/Cluster B/drafts, and guards Cluster B post-publish trigger', () => {
    const batchId = new mongoose.Types.ObjectId();
    const mentorId = new mongoose.Types.ObjectId();
    const clAId = new mongoose.Types.ObjectId();
    const clBId = new mongoose.Types.ObjectId();
    const t1Id = new mongoose.Types.ObjectId();
    const t2Id = new mongoose.Types.ObjectId();
    const tBId = new mongoose.Types.ObjectId();

    const batch = { _id: batchId, batchName: 'Mother Teresa Batch', mentorId: { _id: mentorId, name: 'Saran' } };
    const actor = { _id: mentorId, name: 'Saran', role: 'mentor' };
    const clusterByIdMap = new Map([
      [clAId.toString(), { _id: clAId, name: 'Cluster A', workloadType: 'structured' }],
      [clBId.toString(), { _id: clBId, name: 'Cluster B', workloadType: 'flexible' }]
    ]);

    const dbTasks = [
      { _id: t1Id, batchId, title: 'W4D1T1C_A', category: 'CW', status: 'published', maxMarks: 10, clusterId: clAId, clusterNameSnapshot: 'Cluster A', dueDate: new Date('2026-12-14T18:00:00+05:30') },
      { _id: t2Id, batchId, title: 'W4D7T1', category: 'HW', status: 'published', maxMarks: 20, clusterId: null, dueDate: new Date('2026-12-20T18:00:00+05:30') },
      { _id: tBId, batchId, title: 'W4D1T1C_B', category: 'CW', status: 'published', maxMarks: 10, clusterId: clBId, clusterNameSnapshot: 'Cluster B', dueDate: new Date('2026-12-14T18:00:00+05:30') }
    ];

    // Duplicate task reference rejected (must not duplicate Cluster A tasks)
    const dupRes = buildPublicationSnapshotPayload({
      batch,
      actor,
      weekStartDate: '2026-12-14',
      weekEndDate: '2026-12-20',
      weekKey: '2026-12-14_to_2026-12-20',
      taskEntries: [
        { taskId: t1Id, workloadCategory: 'regular_classroom' },
        { taskId: t1Id, workloadCategory: 'daily_wfh' }
      ],
      dbTasks,
      clusterByIdMap
    });
    assert.equal(dupRes.valid, false);

    // Cluster B task rejected from Cluster A publication
    const clBRes = buildPublicationSnapshotPayload({
      batch,
      actor,
      weekStartDate: '2026-12-14',
      weekEndDate: '2026-12-20',
      weekKey: '2026-12-14_to_2026-12-20',
      taskEntries: [{ taskId: tBId, workloadCategory: 'regular_classroom' }],
      dbTasks,
      clusterByIdMap
    });
    assert.equal(clBRes.valid, false);

    // Valid v1 publication
    const v1 = buildPublicationSnapshotPayload({
      batch,
      actor,
      weekStartDate: '2026-12-14',
      weekEndDate: '2026-12-20',
      weekKey: '2026-12-14_to_2026-12-20',
      weekLabel: 'Week 4',
      taskEntries: [
        { taskId: t1Id, workloadCategory: 'regular_classroom' },
        { taskId: t2Id, workloadCategory: 'sunday_workload' }
      ],
      dbTasks,
      clusterByIdMap
    });
    assert.equal(v1.valid, true);
    assert.equal(v1.payload.version, 1);
    assert.equal(v1.payload.totalTaskCount, 2);
    assert.equal(v1.payload.categorySummary.regular_classroom.taskCount, 1);
    assert.equal(v1.payload.categorySummary.sunday_workload.taskCount, 1);
    assert.equal(v1.payload.tasks[0].taskCategory, 'CW');

    // Trigger fails before persistence (_id missing)
    assert.throws(() => buildPostPublicationTriggerResult(v1.payload));

    const v1Doc = new WeeklyWorkloadPublication(v1.payload);
    assert.equal(v1Doc.validateSync(), undefined);

    const triggerOut = buildPostPublicationTriggerResult(v1Doc);
    assert.equal(triggerOut.triggered, true);
    assert.equal(triggerOut.status, 'pending_saru_ai');

    // Editing published workload produces controlled v2 preserving v1 as previousVersionId
    const v2 = buildPublicationSnapshotPayload({
      batch,
      actor,
      weekStartDate: '2026-12-14',
      weekEndDate: '2026-12-20',
      weekKey: '2026-12-14_to_2026-12-20',
      taskEntries: [
        { taskId: t1Id, workloadCategory: 'regular_classroom' },
        { taskId: t2Id, workloadCategory: 'festival_holiday' }
      ],
      dbTasks,
      previousLatestPublication: v1Doc,
      changeSummary: 'Moved Sunday project to festival holiday bucket',
      clusterByIdMap
    });
    assert.equal(v2.valid, true);
    assert.equal(v2.payload.version, 2);
    assert.equal(v2.payload.previousVersionId.toString(), v1Doc._id.toString());
    assert.equal(v2.payload.categorySummary.festival_holiday.taskCount, 1);
    // Original Task document remains untouched
    assert.equal(dbTasks[1].category, 'HW');

    // Task model still validates existing Cluster A task unchanged
    const taskModelDoc = new Task({
      title: 'W4D2T1C_A',
      category: 'CW',
      workloadCategory: 'regular_classroom',
      dueDate: new Date('2026-12-15T18:00:00+05:30'),
      maxMarks: 10,
      batchId,
      clusterId: clAId,
      createdBy: mentorId
    });
    assert.equal(taskModelDoc.validateSync(), undefined);
  });

  it('allocates next version safely after superseded/cleared publications and E11000 races', async () => {
    const { createVersionedPublicationSnapshot } = require('../controllers/workloadPublicationController');
    const batchId = new mongoose.Types.ObjectId();
    const mentorId = new mongoose.Types.ObjectId();
    const clAId = new mongoose.Types.ObjectId();
    const t1Id = new mongoose.Types.ObjectId();
    const supId = new mongoose.Types.ObjectId();

    const batch = { _id: batchId, batchName: 'Test Batch' };
    const actor = { _id: mentorId, name: 'Mentor', role: 'mentor' };
    const clusterByIdMap = new Map([[clAId.toString(), { _id: clAId, name: 'Cluster A', workloadType: 'A' }]]);
    const dbTasks = [{
      _id: t1Id,
      batchId,
      title: 'W4D2T1C_A',
      description: 'desc',
      category: 'CW',
      taskType: 'coding',
      maxMarks: 20,
      status: 'published',
      clusterId: { _id: clAId, name: 'Cluster A', workloadType: 'A' }
    }];

    const origFindOne = WeeklyWorkloadPublication.findOne;
    const origUpdateMany = WeeklyWorkloadPublication.updateMany;
    const origCreate = WeeklyWorkloadPublication.create;

    const createdVersions = [];
    let failFirstWith11000 = true;

    try {
      WeeklyWorkloadPublication.findOne = (q) => ({
        sort: () => ({
          lean: async () => (
            q.isLatestVersion
              ? null // simulates previous publication marked superseded after Clear Cluster B Loads
              : { _id: supId, version: 1, isLatestVersion: false, status: 'superseded' }
          )
        })
      });
      WeeklyWorkloadPublication.updateMany = async () => ({ modifiedCount: 0 });
      WeeklyWorkloadPublication.create = async (payload) => {
        createdVersions.push(payload.version);
        if (failFirstWith11000) {
          failFirstWith11000 = false;
          const err = new Error('E11000 duplicate key');
          err.code = 11000;
          throw err;
        }
        return { _id: new mongoose.Types.ObjectId(), ...payload };
      };

      const res = await createVersionedPublicationSnapshot({
        batch,
        actor,
        weekStartDate: '2026-12-15',
        weekEndDate: '2026-12-15',
        weekKey: '2026-12-15_to_2026-12-15',
        weekLabel: 'Daily 2026-12-15',
        taskEntries: [{ taskId: t1Id, workloadCategory: 'regular_classroom' }],
        dbTasks,
        changeSummary: 'Test assign after clear',
        clusterByIdMap
      });

      assert.equal(res.valid, true);
      // Must NOT try version 1 when superseded v1 exists; tries v2 -> E11000 -> retries v3 cleanly
      assert.deepEqual(createdVersions, [2, 3]);
      assert.equal(res.publication.version, 3);
    } finally {
      WeeklyWorkloadPublication.findOne = origFindOne;
      WeeklyWorkloadPublication.updateMany = origUpdateMany;
      WeeklyWorkloadPublication.create = origCreate;
    }
  });
});
