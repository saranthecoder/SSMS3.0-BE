const mongoose = require('mongoose');
const User = require('../models/User');
const Batch = require('../models/Batch');
const Enrollment = require('../models/Enrollment');

const SARU_TEST_STUDENT_NAME = 'SaRu AI - student';
const DEFAULT_SARU_TEST_STUDENT_PASSWORD = process.env.SARU_TEST_STUDENT_PASSWORD || 'SaruTest@123';

/**
 * Generates deterministic, unique identifiers for the isolated per-batch SaRu AI test student.
 * Email matches User.js validation regex and rollNumber allows direct manual login.
 */
const buildSaruTestStudentIdentifiers = (batchId) => {
  const bId = String(batchId || '').trim().toLowerCase();
  const suffix = bId.slice(-6).toUpperCase() || 'BATCH';
  return {
    name: SARU_TEST_STUDENT_NAME,
    email: `saru.ai.student.${bId}@ssms.internal`,
    rollNumber: `SARU-AI-${suffix}`
  };
};

/**
 * Ensures an isolated "SaRu AI - student" User + approved Enrollment (+ default Cluster A & batch chat)
 * exists for the given batch so admins and mentors can test the student panel identically to a real student.
 */
const ensureSaruTestStudentForBatch = async (batchOrId, { deps = {} } = {}) => {
  const UserModel = deps.User || User;
  const BatchModel = deps.Batch || Batch;
  const EnrollmentModel = deps.Enrollment || Enrollment;
  const ensureClusterAFn =
    deps.ensureDefaultClusterAForBatch ||
    (() => require('../controllers/clusterController').ensureDefaultClusterAForBatch);
  const ensureGroupFn =
    deps.ensureBatchCommonGroup ||
    (() => require('./batchCommonGroup').ensureBatchCommonGroup);

  const batch =
    batchOrId && typeof batchOrId === 'object' && batchOrId._id
      ? batchOrId
      : (batchOrId && mongoose.Types.ObjectId.isValid(batchOrId)
          ? await BatchModel.findById(batchOrId).select('_id batchName mentorId').lean()
          : null);

  if (!batch || !batch._id) {
    return { batch: null, user: null, enrollment: null, createdUser: false, createdEnrollment: false };
  }

  const identifiers = buildSaruTestStudentIdentifiers(batch._id);
  let createdUser = false;
  let createdEnrollment = false;

  let testUser = await UserModel.findOne({
    $or: [
      { isTestStudent: true, testBatchId: batch._id },
      { email: identifiers.email }
    ]
  });

  if (!testUser) {
    testUser = await UserModel.create({
      name: identifiers.name,
      email: identifiers.email,
      rollNumber: identifiers.rollNumber,
      password: DEFAULT_SARU_TEST_STUDENT_PASSWORD,
      role: 'student',
      isProfileComplete: true,
      profileImage: '/logo.png',
      equippedAvatar: '/logo.png',
      isTestStudent: true,
      testBatchId: batch._id
    });
    createdUser = true;
  } else {
    let changed = false;
    if (testUser.name !== identifiers.name) {
      testUser.name = identifiers.name;
      changed = true;
    }
    if (testUser.role !== 'student') {
      testUser.role = 'student';
      changed = true;
    }
    if (!testUser.isTestStudent) {
      testUser.isTestStudent = true;
      changed = true;
    }
    if (!testUser.testBatchId || String(testUser.testBatchId) !== String(batch._id)) {
      testUser.testBatchId = batch._id;
      changed = true;
    }
    if (!testUser.rollNumber) {
      testUser.rollNumber = identifiers.rollNumber;
      changed = true;
    }
    if (changed && typeof testUser.save === 'function') {
      await testUser.save();
    }
  }

  let enrollment = await EnrollmentModel.findOne({
    studentId: testUser._id,
    batchId: batch._id
  });

  if (!enrollment) {
    enrollment = await EnrollmentModel.create({
      studentId: testUser._id,
      batchId: batch._id,
      status: 'approved'
    });
    createdEnrollment = true;
  } else if (enrollment.status !== 'approved') {
    enrollment.status = 'approved';
    if (typeof enrollment.save === 'function') {
      await enrollment.save();
    }
  }

  try {
    const clusterHelper = typeof ensureClusterAFn === 'function' ? ensureClusterAFn() : ensureClusterAFn;
    const assignFn = typeof clusterHelper === 'function' ? clusterHelper : null;
    if (assignFn) {
      await assignFn({
        batchId: batch._id,
        studentIds: [testUser._id],
        actorId: batch.mentorId || null,
        shiftReasonOverride: 'assigned',
        onlyUnassigned: true
      });
    }
  } catch (clusterErr) {
    console.warn(`SaRu AI test student cluster sync notice (${batch._id}):`, clusterErr.message);
  }

  try {
    const groupHelper = typeof ensureGroupFn === 'function' ? ensureGroupFn() : ensureGroupFn;
    if (typeof groupHelper === 'function') {
      Promise.resolve(groupHelper(batch._id)).catch(() => {});
    }
  } catch {
    // Non-blocking chat group sync
  }

  return {
    batch,
    user: testUser,
    enrollment,
    createdUser,
    createdEnrollment,
    credentials: {
      email: identifiers.email,
      rollNumber: testUser.rollNumber || identifiers.rollNumber,
      defaultPassword: DEFAULT_SARU_TEST_STUDENT_PASSWORD
    }
  };
};

/**
 * Ensures every batch in the database has an active isolated "SaRu AI - student" test account.
 */
const ensureSaruTestStudentForAllBatches = async ({ deps = {} } = {}) => {
  const BatchModel = deps.Batch || Batch;
  const batches = await BatchModel.find().select('_id batchName mentorId').lean();
  let ensuredCount = 0;
  let createdUsers = 0;
  let createdEnrollments = 0;

  for (const batch of batches) {
    try {
      const res = await ensureSaruTestStudentForBatch(batch, { deps });
      if (res?.user) ensuredCount += 1;
      if (res?.createdUser) createdUsers += 1;
      if (res?.createdEnrollment) createdEnrollments += 1;
    } catch (err) {
      console.warn(`SaRu AI test student batch seed warning (${batch._id}):`, err.message);
    }
  }

  return {
    totalBatches: batches.length,
    ensuredCount,
    createdUsers,
    createdEnrollments
  };
};

module.exports = {
  SARU_TEST_STUDENT_NAME,
  DEFAULT_SARU_TEST_STUDENT_PASSWORD,
  buildSaruTestStudentIdentifiers,
  ensureSaruTestStudentForBatch,
  ensureSaruTestStudentForAllBatches
};
