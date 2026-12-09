const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
const Task = require('../models/Task');

test('Task schema allows draft without dueDate while requiring dueDate for published tasks', () => {
  const draftTask = new Task({
    title: 'W3D3T1',
    batchId: new mongoose.Types.ObjectId(),
    createdBy: new mongoose.Types.ObjectId(),
    status: 'draft',
    dueDate: null,
    maxMarks: 10
  });
  const draftErr = draftTask.validateSync();
  assert.strictEqual(draftErr, undefined);

  const publishedMissingDue = new Task({
    title: 'W3D3T2',
    batchId: new mongoose.Types.ObjectId(),
    createdBy: new mongoose.Types.ObjectId(),
    status: 'published',
    dueDate: null,
    maxMarks: 10
  });
  const pubErr = publishedMissingDue.validateSync();
  assert.ok(pubErr?.errors?.dueDate, 'Published task without dueDate must fail validation');

  const validPublished = new Task({
    title: 'W3D3T2',
    batchId: new mongoose.Types.ObjectId(),
    createdBy: new mongoose.Types.ObjectId(),
    status: 'published',
    dueDate: new Date('2026-12-10T12:00:00Z'),
    maxMarks: 15
  });
  assert.strictEqual(validPublished.validateSync(), undefined);
});

test('Task controller enforces draft isolation for students and supports create/update/clone/bulk drafts', async () => {
  const Enrollment = require('../models/Enrollment');
  const Cluster = require('../models/Cluster');
  const Batch = require('../models/Batch');
  const ClusterMembership = require('../models/ClusterMembership');
  const Submission = require('../models/Submission');
  const socketHandlers = require('../sockets/socketHandlers');
  const taskController = require('../controllers/taskController');

  const orig = {
    create: Task.create,
    find: Task.find,
    findById: Task.findById,
    findByIdAndUpdate: Task.findByIdAndUpdate,
    findOneAndUpdate: Task.findOneAndUpdate,
    insertMany: Task.insertMany,
    enrollFind: Enrollment.find,
    clusterFind: Cluster.find,
    clusterFindOne: Cluster.findOne,
    batchFindById: Batch.findById,
    memFind: ClusterMembership.find,
    subFind: Submission.find,
    emitBatch: socketHandlers.emitToBatch,
    emitUser: socketHandlers.emitToUser
  };

  const makeRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (d) => { res.body = d; return res; };
    return res;
  };

  const makeChain = (val) => ({
    populate: () => makeChain(val),
    sort: () => makeChain(val),
    select: () => makeChain(val),
    lean: async () => val
  });

  try {
    let emittedNotifications = 0;
    socketHandlers.emitToBatch = () => { emittedNotifications += 1; };
    socketHandlers.emitToUser = () => { emittedNotifications += 1; };
    Enrollment.find = () => makeChain([]);
    ClusterMembership.find = () => makeChain([]);
    Submission.find = () => makeChain([]);

    // 1. Create Draft without dueDate -> 201 and zero student notifications
    const batchId = new mongoose.Types.ObjectId();
    const mentorId = new mongoose.Types.ObjectId();
    let createdPayload = null;
    Task.create = async (doc) => {
      createdPayload = { _id: new mongoose.Types.ObjectId(), ...doc, createdAt: new Date() };
      return createdPayload;
    };
    Task.findById = (id) => makeChain(createdPayload && String(createdPayload._id) === String(id) ? createdPayload : null);

    const createRes = makeRes();
    await taskController.createTask({
      user: { _id: mentorId, role: 'mentor', name: 'Mentor' },
      body: { title: 'W3D3T1', batchId, status: 'draft', category: 'HW', maxMarks: 15 }
    }, createRes);

    assert.strictEqual(createRes.statusCode, 201);
    assert.strictEqual(createRes.body.status, 'draft');
    assert.strictEqual(createRes.body.dueDate, null);
    assert.strictEqual(emittedNotifications, 0, 'Saving draft must never notify students');

    // 2. Student cannot read draft task via getTaskById or getTasks
    const studentGetOneRes = makeRes();
    await taskController.getTaskById({
      user: { _id: new mongoose.Types.ObjectId(), role: 'student' },
      params: { id: createdPayload._id }
    }, studentGetOneRes);
    assert.strictEqual(studentGetOneRes.statusCode, 404);

    let capturedStudentQuery = null;
    Enrollment.find = () => makeChain([{ batchId, clusterId: null }]);
    Task.find = (q) => { capturedStudentQuery = q; return makeChain([]); };
    const studentListRes = makeRes();
    await taskController.getTasks({
      user: { _id: new mongoose.Types.ObjectId(), role: 'student' },
      query: {}
    }, studentListRes);
    assert.deepStrictEqual(capturedStudentQuery.status, { $ne: 'draft' });

    // 3. Attempting to publish a draft missing dueDate returns 400
    Task.findById = async () => ({ ...createdPayload });
    const badPublishRes = makeRes();
    await taskController.updateTask({
      user: { _id: mentorId, role: 'mentor' },
      params: { id: createdPayload._id },
      body: { status: 'published' }
    }, badPublishRes);
    assert.strictEqual(badPublishRes.statusCode, 400);

    // 4. Cloning source task preserves fields and saves as draft with computed sequence title
    const clusterAId = new mongoose.Types.ObjectId();
    const srcTask = {
      _id: new mongoose.Types.ObjectId(),
      title: 'W3D3T4C_A',
      description: 'Original instructions',
      taskType: 'text',
      category: 'CW',
      maxMarks: 20,
      dueDate: new Date('2026-12-10T12:00:00Z'),
      batchId,
      clusterId: clusterAId,
      clusterNameSnapshot: 'Cluster A',
      requiredLinks: [{ label: 'GitHub', isMandatory: true }]
    };
    Task.findById = (id) => makeChain(String(id) === String(srcTask._id) ? srcTask : createdPayload);
    Cluster.findOne = () => makeChain({ _id: clusterAId, name: 'Cluster A' });
    Batch.findById = () => makeChain({ mentorId: { taskSequenceConfig: { anchorWeek: 3, anchorDay: 3, anchorDateStr: '2026-12-09', daysPerWeek: 6, autoAdvanceDaily: false } } });
    Cluster.find = () => makeChain([{ _id: clusterAId, name: 'Cluster A' }]);
    Task.find = () => makeChain([{ title: 'W3D3T4C_A', clusterId: clusterAId }]);

    const cloneRes = makeRes();
    await taskController.cloneTask({
      user: { _id: mentorId, role: 'mentor', name: 'Mentor' },
      params: { id: srcTask._id },
      body: { status: 'draft' }
    }, cloneRes);

    assert.strictEqual(cloneRes.statusCode, 201);
    assert.strictEqual(cloneRes.body.status, 'draft');
    assert.strictEqual(cloneRes.body.title, 'W3D3T5C_A');
    assert.strictEqual(cloneRes.body.description, 'Original instructions');
    assert.strictEqual(cloneRes.body.maxMarks, 20);
  } finally {
    Task.create = orig.create;
    Task.find = orig.find;
    Task.findById = orig.findById;
    Task.findByIdAndUpdate = orig.findByIdAndUpdate;
    Task.findOneAndUpdate = orig.findOneAndUpdate;
    Task.insertMany = orig.insertMany;
    Enrollment.find = orig.enrollFind;
    Cluster.find = orig.clusterFind;
    Cluster.findOne = orig.clusterFindOne;
    Batch.findById = orig.batchFindById;
    ClusterMembership.find = orig.memFind;
    Submission.find = orig.subFind;
    socketHandlers.emitToBatch = orig.emitBatch;
    socketHandlers.emitToUser = orig.emitUser;
  }
});
