import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeSidebarPreferences } from './sidebarPreferences.js';

test('sanitizeSidebarPreferences cleans paths, deduplicates, enforces pinned priority, and trims labels', () => {
  const result = sanitizeSidebarPreferences({
    pinnedPaths: ['/student/tasks', '/student/tasks', 'invalid-no-slash', '/student'],
    hiddenPaths: ['/student/tasks', '/student/notes', 'bad'],
    customLabels: {
      '/student/tasks': '  My   Daily   Work  ',
      '/student/notes': '   ',
      'invalid-key': 'Should skip'
    },
    orderedPathsBySection: {
      Learning: ['/student/leetcode', '/student/tasks', 'bad'],
      Empty: ['bad']
    },
    sectionOrder: ['Learning', 'Main', 'Learning']
  });

  assert.deepEqual(result, {
    pinnedPaths: ['/student/tasks', '/student'],
    hiddenPaths: ['/student/notes'],
    customLabels: {
      '/student/tasks': 'My Daily Work'
    },
    orderedPathsBySection: {
      Learning: ['/student/leetcode', '/student/tasks']
    },
    sectionOrder: ['Learning', 'Main']
  });
});

test('sanitizeSidebarPreferences returns null when empty or non-object', () => {
  assert.equal(sanitizeSidebarPreferences(null), null);
  assert.equal(sanitizeSidebarPreferences([]), null);
  assert.equal(sanitizeSidebarPreferences({ pinnedPaths: [], hiddenPaths: [] }), null);
});
