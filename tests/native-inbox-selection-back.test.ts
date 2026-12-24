import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { inboxSelectionBackAction } from '../apps/mobile/src/lib/inbox-selection-back.js';

const inbox = readFileSync(new URL('../apps/mobile/src/screens/InboxScreen.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('inboxSelectionBackAction', () => {
  it('lets the navigator handle Back when nothing is selected', () => {
    expect(inboxSelectionBackAction(0, false)).toBe('default');
    expect(inboxSelectionBackAction(0, true)).toBe('default');
  });

  it('clears the selection and stays on the Inbox while selecting', () => {
    expect(inboxSelectionBackAction(1, false)).toBe('clear-selection');
    expect(inboxSelectionBackAction(40, false)).toBe('clear-selection');
  });

  it('consumes Back without clearing while a batch is in flight (the X is disabled then too)', () => {
    expect(inboxSelectionBackAction(3, true)).toBe('hold');
  });
});

describe('InboxScreen hardware Back wiring', () => {
  const block = inbox.slice(inbox.indexOf("BackHandler.addEventListener('hardwareBackPress'") - 200);

  it('subscribes through useFocusEffect so other persistent tabs keep their own Back', () => {
    expect(inbox).toContain("import { inboxSelectionBackAction } from '../lib/inbox-selection-back';");
    expect(inbox).toMatch(/useFocusEffect\(useCallback\(\(\) => \{\s*if \(!isSelectionMode\) return undefined;\s*const sub = BackHandler\.addEventListener\('hardwareBackPress'/);
    expect(inbox.split("BackHandler.addEventListener('hardwareBackPress'").length - 1).toBe(1);
  });

  it('clears the same state as the selection bar X and removes the subscription on cleanup', () => {
    expect(block).toContain('inboxSelectionBackAction(selectedIds.size, batchActing)');
    expect(block).toContain("if (action === 'default') return false;");
    expect(block).toMatch(/if \(action === 'clear-selection'\) setSelectedIds\(new Set\(\)\);\s*return true;/);
    expect(block).toContain('return () => sub.remove();');
    expect(block).toContain('}, [isSelectionMode, selectedIds, batchActing]));');
    expect(inbox).toContain('onPress={() => setSelectedIds(new Set())}');
  });

  it('leaves sheet Back to their own onRequestClose handlers', () => {
    for (const handler of ['setFilterOpen(false)', 'setSnoozeTargets([])', 'setMoveOpen(false)']) {
      expect(inbox).toContain(`onRequestClose={() => ${handler}}`);
    }
    expect(inbox).toContain('onRequestClose={() => { if (!busy.held) setLabelOpen(false); }}');
  });
});
