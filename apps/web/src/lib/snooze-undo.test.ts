import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { snoozeUndoGroups } from './snooze-undo';

describe('snoozeUndoGroups', () => {
  it('groups threads by the folder Undo moves them back to', () => {
    const groups = snoozeUndoGroups(
      new Map<string, string | null | undefined>([
        ['a', 'INBOX'],
        ['b', 'ARCHIVE'],
        ['c', 'INBOX'],
      ]),
    );
    expect([...groups]).toEqual([
      ['INBOX', ['a', 'c']],
      ['ARCHIVE', ['b']],
    ]);
  });

  it('maps folders the move API cannot target to INBOX, like archive Undo', () => {
    const groups = snoozeUndoGroups(new Map([['s', 'SENT']]));
    expect([...groups]).toEqual([['INBOX', ['s']]]);
  });

  it('leaves out threads that were already snoozed or have no known folder', () => {
    const groups = snoozeUndoGroups(
      new Map<string, string | null | undefined>([
        ['old', 'SNOOZED'],
        ['gone', undefined],
        ['empty', null],
      ]),
    );
    expect(groups.size).toBe(0);
  });
});

describe('command palette key hints', () => {
  const source = readFileSync(new URL('../components/CommandPalette.tsx', import.meta.url), 'utf8');
  const hints = [...source.matchAll(/hint: '([^']*)'/g)].map((match) => match[1] ?? '');

  it('advertises only keys that have a real handler', () => {
    // "/" focuses search and "C" composes (MailApp keydown). "↗" marks external links, not a key.
    const handled = new Set(['', '/', 'C', '↗']);
    expect(hints.length).toBeGreaterThan(10);
    expect(hints.filter((hint) => !handled.has(hint))).toEqual([]);
  });

  it('no longer claims S for Settings (S stars mail in the list)', () => {
    const settings = source.slice(source.indexOf("id: 'settings'"), source.indexOf("id: 'toggle-density'"));
    expect(settings).toContain("hint: ''");
  });
});
