import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatShortcutFromEvent,
  matchesShortcut,
  normalizeShortcutCombo,
} from './shortcutMatcher.ts';

test('normalizeShortcutCombo standardizes modifier casing and key order', () => {
  assert.equal(normalizeShortcutCombo('shift + control + h'), 'Ctrl+Shift+H');
  assert.equal(normalizeShortcutCombo('option+space'), 'Alt+Space');
  assert.equal(normalizeShortcutCombo('cmd+shift+k'), 'Shift+Cmd+K');
});

test('matchesShortcut handles macOS Option+H dead-key using event.code', () => {
  const macOptionHEvent = {
    key: '˙',
    code: 'KeyH',
    altKey: true,
    ctrlKey: false,
    shiftKey: false,
    metaKey: false,
  };
  assert.equal(matchesShortcut(macOptionHEvent, 'Alt+H'), true);
  assert.equal(matchesShortcut(macOptionHEvent, 'Ctrl+Shift+H'), false);
});

test('formatShortcutFromEvent rejects bare modifiers and plain letters without modifiers', () => {
  assert.equal(formatShortcutFromEvent({ key: 'Control', ctrlKey: true }), null);
  assert.equal(formatShortcutFromEvent({ key: 'h', code: 'KeyH' }), null);
  assert.equal(
    formatShortcutFromEvent({ key: 'F9', code: 'F9' }),
    'F9'
  );
  assert.equal(
    formatShortcutFromEvent({ key: ' ', code: 'Space', ctrlKey: true, shiftKey: true }),
    'Ctrl+Shift+Space'
  );
});
