const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { sanitizeSidebarPreferences } = require('./sidebarPreferences');

describe('sanitizeSidebarPreferences', () => {
  it('preserves customSections, customSectionNames, sectionAssignments, and sectionOrder safely', () => {
    const cleaned = sanitizeSidebarPreferences({
      pinnedPaths: ['/student/tasks'],
      hiddenPaths: ['/student/tasks', '/student/notes'],
      customLabels: { '/student/tasks': '  My   Daily Tasks  ' },
      customSections: ['custom_daily_1', 'invalid_sec', 'custom_daily_1'],
      customSectionNames: {
        Main: 'Home Base',
        custom_daily_1: '  Priority   Tools '
      },
      sectionAssignments: {
        '/student/tasks': 'custom_daily_1',
        badPath: 'Main'
      },
      orderedPathsBySection: {
        custom_daily_1: ['/student/tasks']
      },
      sectionOrder: ['custom_daily_1', 'Main']
    });

    assert.deepEqual(cleaned.pinnedPaths, ['/student/tasks']);
    assert.deepEqual(cleaned.hiddenPaths, ['/student/notes']);
    assert.deepEqual(cleaned.customLabels, { '/student/tasks': 'My Daily Tasks' });
    assert.deepEqual(cleaned.customSections, ['custom_daily_1']);
    assert.deepEqual(cleaned.customSectionNames, {
      Main: 'Home Base',
      custom_daily_1: 'Priority Tools'
    });
    assert.deepEqual(cleaned.sectionAssignments, { '/student/tasks': 'custom_daily_1' });
    assert.deepEqual(cleaned.orderedPathsBySection, { custom_daily_1: ['/student/tasks'] });
    assert.deepEqual(cleaned.sectionOrder, ['custom_daily_1', 'Main']);
  });

  it('returns null when empty or non-object', () => {
    assert.equal(sanitizeSidebarPreferences(null), null);
    assert.equal(sanitizeSidebarPreferences({}), null);
  });
});
