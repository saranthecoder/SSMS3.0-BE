const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const User = require('../models/User');
const Batch = require('../models/Batch');
const {
  SARU_TEST_STUDENT_NAME,
  DEFAULT_SARU_TEST_STUDENT_PASSWORD,
  buildSaruTestStudentIdentifiers,
  ensureSaruTestStudentForBatch,
  ensureSaruTestStudentForAllBatches
} = require('./saruTestStudent');
const { launchTestStudentPanel } = require('../controllers/authController');

test('buildSaruTestStudentIdentifiers creates valid deterministic User documents per batch', async () => {
  const b1 = new mongoose.Types.ObjectId();
  const b2 = new mongoose.Types.ObjectId();

  const id1 = buildSaruTestStudentIdentifiers(b1);
  const id2 = buildSaruTestStudentIdentifiers(b2);

  assert.equal(id1.name, SARU_TEST_STUDENT_NAME);
  assert.notEqual(id1.email, id2.email);
  assert.notEqual(id1.rollNumber, id2.rollNumber);

  const doc = new User({
    name: id1.name,
    email: id1.email,
    rollNumber: id1.rollNumber,
    password: DEFAULT_SARU_TEST_STUDENT_PASSWORD,
    role: 'student',
    isProfileComplete: true,
    isTestStudent: true,
    testBatchId: b1
  });
  await assert.doesNotReject(() => doc.validate());
});

test('ensureSaruTestStudentForBatch and ensureSaruTestStudentForAllBatches provision isolated idempotent students per batch', async () => {
  const b1 = { _id: new mongoose.Types.ObjectId(), batchName: 'Batch Alpha', mentorId: new mongoose.Types.ObjectId() };
  const b2 = { _id: new mongoose.Types.ObjectId(), batchName: 'Batch Beta', mentorId: new mongoose.Types.ObjectId() };

  const storedUsers = [];
  const storedEnrollments = [];
  const clusterAssignments = [];

  const mockUserModel = {
    findOne: async (q) => {
      const orList = q?.$or || [q];
      return storedUsers.find((u) =>
        orList.some((cond) =>
          (cond.testBatchId && String(u.testBatchId) === String(cond.testBatchId) && Boolean(u.isTestStudent) === Boolean(cond.isTestStudent)) ||
          (cond.email && u.email === cond.email)
        )
      ) || null;
    },
    create: async (doc) => {
      const created = { ...doc, _id: new mongoose.Types.ObjectId() };
      storedUsers.push(created);
      return created;
    }
  };

  const mockEnrollmentModel = {
    findOne: async ({ studentId, batchId }) =>
      storedEnrollments.find((e) => String(e.studentId) === String(studentId) && String(e.batchId) === String(batchId)) || null,
    create: async (doc) => {
      const created = { ...doc, _id: new mongoose.Types.ObjectId() };
      storedEnrollments.push(created);
      return created;
    }
  };

  const mockBatchModel = {
    find: () => ({
      select: () => ({
        lean: async () => [b1, b2]
      })
    }),
    findById: (id) => ({
      select: () => ({
        lean: async () => [b1, b2].find((b) => String(b._id) === String(id)) || null
      })
    })
  };

  const deps = {
    User: mockUserModel,
    Batch: mockBatchModel,
    Enrollment: mockEnrollmentModel,
    ensureDefaultClusterAForBatch: async (payload) => {
      clusterAssignments.push(payload);
      return { updatedCount: 1 };
    },
    ensureBatchCommonGroup: async () => null
  };

  const firstRun = await ensureSaruTestStudentForAllBatches({ deps });
  assert.equal(firstRun.totalBatches, 2);
  assert.equal(firstRun.ensuredCount, 2);
  assert.equal(firstRun.createdUsers, 2);
  assert.equal(firstRun.createdEnrollments, 2);
  assert.equal(storedUsers.length, 2);
  assert.equal(storedEnrollments.length, 2);
  assert.notEqual(String(storedUsers[0]._id), String(storedUsers[1]._id));
  assert.equal(clusterAssignments.length, 2);

  // Calling again is completely idempotent and creates 0 duplicates
  const secondRun = await ensureSaruTestStudentForBatch(b1, { deps });
  assert.equal(secondRun.createdUser, false);
  assert.equal(secondRun.createdEnrollment, false);
  assert.equal(storedUsers.length, 2);
  assert.equal(storedEnrollments.length, 2);
});

test('launchTestStudentPanel enforces batch mentor authorization and returns test student session', async () => {
  const origBatchFindById = Batch.findById;
  const origUserFindOne = User.findOne;
  const origUserCreate = User.create;
  const origUserFindById = User.findById;
  const Enrollment = require('../models/Enrollment');
  const origEnrFindOne = Enrollment.findOne;
  const origEnrCreate = Enrollment.create;
  const Cluster = require('../models/Cluster');
  const origClusterFind = Cluster.find;

  const batchId = new mongoose.Types.ObjectId();
  const ownerMentorId = new mongoose.Types.ObjectId();
  const otherMentorId = new mongoose.Types.ObjectId();
  const testUserId = new mongoose.Types.ObjectId();
  const idInfo = buildSaruTestStudentIdentifiers(batchId);

  try {
    Batch.findById = () => ({
      select: () => ({
        lean: async () => ({
          _id: batchId,
          batchName: 'Batch Omega',
          mentorId: ownerMentorId,
          mentors: []
        })
      })
    });

    const mockStudent = {
      _id: testUserId,
      name: SARU_TEST_STUDENT_NAME,
      email: idInfo.email,
      rollNumber: idInfo.rollNumber,
      role: 'student',
      isTestStudent: true,
      testBatchId: batchId,
      coins: 50,
      isBlocked: false
    };
    User.findOne = async () => mockStudent;
    User.create = async () => mockStudent;
    User.findById = () => ({ lean: async () => mockStudent });
    Enrollment.findOne = async () => ({ _id: new mongoose.Types.ObjectId(), studentId: testUserId, batchId, status: 'approved' });
    Enrollment.create = async (d) => d;
    Cluster.find = () => ({ sort: () => ({ lean: async () => [] }) });

    const makeRes = () => ({
      statusCode: 200,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(data) {
        this.body = data;
        return this;
      }
    });

    // Unassigned mentor cannot launch another mentor's batch test student
    const deniedRes = makeRes();
    await launchTestStudentPanel(
      { user: { _id: otherMentorId, role: 'mentor' }, body: { batchId: String(batchId) } },
      deniedRes
    );
    assert.equal(deniedRes.statusCode, 403);

    // Assigned mentor succeeds cleanly
    const okRes = makeRes();
    await launchTestStudentPanel(
      { user: { _id: ownerMentorId, role: 'mentor' }, body: { batchId: String(batchId) } },
      okRes
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.role, 'student');
    assert.equal(okRes.body.isTestStudent, true);
    assert.equal(String(okRes.body.testBatchId), String(batchId));
    assert.equal(okRes.body.credentials.rollNumber, idInfo.rollNumber);
    assert.equal(okRes.body.credentials.email, idInfo.email);
  } finally {
    Batch.findById = origBatchFindById;
    User.findOne = origUserFindOne;
    User.create = origUserCreate;
    User.findById = origUserFindById;
    Enrollment.findOne = origEnrFindOne;
    Enrollment.create = origEnrCreate;
    Cluster.find = origClusterFind;
  }
});

test('switchTestStudentCluster blocks regular students and allows SaRu AI test student cluster/custom switches', async () => {
  const { switchTestStudentCluster } = require('../controllers/clusterController');
  const Cluster = require('../models/Cluster');
  const Enrollment = require('../models/Enrollment');

  const makeRes = () => ({
    statusCode: 200,
    body: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    }
  });

  // Real student must get 403
  const forbiddenRes = makeRes();
  await switchTestStudentCluster(
    { user: { _id: new mongoose.Types.ObjectId(), role: 'student', isTestStudent: false }, body: { clusterTier: 'B' } },
    forbiddenRes
  );
  assert.equal(forbiddenRes.statusCode, 403);

  // Validation rejects invalid clusterTier on test student
  const batchId = new mongoose.Types.ObjectId();
  const testStudentId = new mongoose.Types.ObjectId();
  const origEnrFindOne = Enrollment.findOne;
  const origClusterFind = Cluster.find;
  try {
    Enrollment.findOne = () => ({
      select: () => ({
        lean: async () => ({ _id: new mongoose.Types.ObjectId(), batchId, studentId: testStudentId, status: 'approved' })
      })
    });
    const badTierRes = makeRes();
    await switchTestStudentCluster(
      {
        user: { _id: testStudentId, role: 'student', isTestStudent: true, testBatchId: batchId },
        body: { batchId: String(batchId), clusterTier: 'Z' }
      },
      badTierRes
    );
    assert.equal(badTierRes.statusCode, 400);
  } finally {
    Enrollment.findOne = origEnrFindOne;
    Cluster.find = origClusterFind;
  }
});
