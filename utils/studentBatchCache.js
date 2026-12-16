const Enrollment = require('../models/Enrollment');
const { registerManagedCache } = require('./responseCache');

const studentBatchCache = new Map();
const TTL_MS = 60000; // 60 seconds
const MAX_STUDENT_BATCH_ENTRIES = 500;

registerManagedCache('studentBatchCache', {
  getSize: () => studentBatchCache.size,
  pruneFn: (now) => {
    for (const [k, entry] of studentBatchCache.entries()) {
      if (!entry || (now - entry.timestamp) >= TTL_MS) {
        studentBatchCache.delete(k);
      }
    }
    while (studentBatchCache.size > MAX_STUDENT_BATCH_ENTRIES) {
      const oldestKey = studentBatchCache.keys().next().value;
      if (oldestKey === undefined) break;
      studentBatchCache.delete(oldestKey);
    }
  },
  clearFn: () => studentBatchCache.clear()
});

const getApprovedBatchIds = async (studentId) => {
  if (!studentId) return [];
  const sId = studentId.toString();
  const now = Date.now();
  const cached = studentBatchCache.get(sId);
  if (cached && (now - cached.timestamp) < TTL_MS) {
    return cached.batchIds;
  }

  const enrollments = await Enrollment.find({ studentId: sId, status: 'approved' })
    .select('batchId')
    .lean();
  const batchIds = enrollments.map(e => e.batchId).filter(Boolean);

  if (studentBatchCache.size >= MAX_STUDENT_BATCH_ENTRIES) {
    const oldestKey = studentBatchCache.keys().next().value;
    if (oldestKey !== undefined) studentBatchCache.delete(oldestKey);
  }

  studentBatchCache.set(sId, { batchIds, timestamp: now });
  return batchIds;
};

const invalidateStudentBatch = (studentId) => {
  if (studentId) studentBatchCache.delete(studentId.toString());
};

module.exports = {
  getApprovedBatchIds,
  invalidateStudentBatch
};
