const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeHHmm,
  getISTTimeStr,
  resolveAutoScheduleTargetIds
} = require('./autoWfhScheduler');

describe('autoWfhScheduler utilities', () => {
  it('normalizes 24h and 12h AM/PM time strings to zero-padded HH:mm', () => {
    assert.equal(normalizeHHmm('19:00'), '19:00');
    assert.equal(normalizeHHmm('7:00 PM'), '19:00');
    assert.equal(normalizeHHmm('07:05 pm'), '19:05');
    assert.equal(normalizeHHmm('12:00 AM'), '00:00');
    assert.equal(normalizeHHmm('12:30 PM'), '12:30');
    assert.equal(normalizeHHmm('9:5'), '09:05');
    assert.equal(normalizeHHmm('invalid', '19:00'), '19:00');
  });

  it('computes exact IST clock string independent of host timezone', () => {
    // 2026-11-30T13:30:00Z === 19:00 IST (+05:30)
    assert.equal(getISTTimeStr(new Date('2026-11-30T13:30:00.000Z')), '19:00');
    // 2026-11-30T18:45:00Z === 00:15 IST next day
    assert.equal(getISTTimeStr(new Date('2026-11-30T18:45:00.000Z')), '00:15');
  });

  it('preserves activatedStudentIds across 5 PM On-Site revocation when restrictedToGranted is true', () => {
    const targetIds = resolveAutoScheduleTargetIds({
      restrictedToGranted: true,
      activatedStudentIds: ['stu1', 'stu2', 'stu3'],
      currentGrantedIds: [], // e.g., cleared at 5:00 PM auto-checkout
      approvedStudentIds: ['stu1', 'stu2', 'stu3', 'stu4', 'stu5']
    });
    assert.deepEqual(targetIds, ['stu1', 'stu2', 'stu3']);
  });

  it('targets all approved batch students when restrictedToGranted is false (Save Workload flow)', () => {
    const targetIds = resolveAutoScheduleTargetIds({
      restrictedToGranted: false,
      activatedStudentIds: [],
      currentGrantedIds: ['extra1'],
      approvedStudentIds: ['stu1', 'stu2']
    });
    assert.deepEqual(targetIds, ['stu1', 'stu2', 'extra1']);
  });

  it('deduplicates student IDs across activatedStudentIds and currentGrantedIds', () => {
    const targetIds = resolveAutoScheduleTargetIds({
      restrictedToGranted: true,
      activatedStudentIds: ['stu1', 'stu2'],
      currentGrantedIds: ['stu2', 'stu3'],
      approvedStudentIds: ['stu1', 'stu2', 'stu3', 'stu4']
    });
    assert.deepEqual(targetIds, ['stu1', 'stu2', 'stu3']);
  });
});
