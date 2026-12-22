import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compactCount, nextRowIndex, rovingTabIndex, tabKeyTarget } from '../lib/list-focus';

describe('list-focus helpers', () => {
  it('clamps row movement and handles the empty list', () => {
    expect(nextRowIndex(-1, 1, 3)).toBe(0);
    expect(nextRowIndex(-1, -1, 3)).toBe(0);
    expect(nextRowIndex(0, -1, 3)).toBe(0);
    expect(nextRowIndex(2, 1, 3)).toBe(2);
    expect(nextRowIndex(1, 1, 3)).toBe(2);
    expect(nextRowIndex(9, -1, 3)).toBe(1);
    expect(nextRowIndex(0, 1, 0)).toBe(-1);
  });

  it('keeps exactly one roving tab stop', () => {
    for (const [active, length] of [[-1, 4], [0, 4], [2, 4], [7, 4]] as const) {
      const stops = Array.from({ length }, (_, i) => rovingTabIndex(i, active, length)).filter((v) => v === 0);
      expect(stops).toHaveLength(1);
    }
    expect(rovingTabIndex(0, -1, 4)).toBe(0);
    expect(rovingTabIndex(2, 2, 4)).toBe(0);
    expect(rovingTabIndex(0, 2, 4)).toBe(-1);
  });

  it('follows the tabs keyboard pattern', () => {
    expect(tabKeyTarget('ArrowRight', 2, 3)).toBe(0);
    expect(tabKeyTarget('ArrowLeft', 0, 3)).toBe(2);
    expect(tabKeyTarget('Home', 2, 3)).toBe(0);
    expect(tabKeyTarget('End', 0, 3)).toBe(2);
    expect(tabKeyTarget('a', 0, 3)).toBeNull();
    expect(tabKeyTarget('ArrowRight', 0, 0)).toBeNull();
  });
});

// The root Vitest environment is Node with JSX preserved, so guard the TSX wiring separately.
describe('MailList integration contracts', () => {
  const source = readFileSync(new URL('./MailList.tsx', import.meta.url), 'utf8');
  const rows = source.slice(source.indexOf('{displayThreads.map((thread, index)'), source.indexOf('{page && onPageChange'));

  it('uses a native trigger separate from selection and star controls', () => {
    expect(rows).toContain('role="listitem"');
    expect(rows).toMatch(/<button\s+type="button"\s+className="thread-trigger"\s+tabIndex=\{tabIndex\}/);
    expect(rows).toContain('aria-checked={selected}');
    expect(rows).toContain('aria-pressed={thread.flagged}');
    expect(source).toContain("querySelector<HTMLButtonElement>('.thread-trigger')?.focus(");
    expect(source).toContain('[role="separator"]');
    expect(source).toContain('.qm-dock');
    expect(source).toContain("['e', '#', 'j', 'k'].includes(event.key)");
    expect(source).toContain('window.innerHeight - viewportTop');
  });

  it('retains touch suppression, long press and gesture commits', () => {
    expect(source).toContain('swipeSuppressClickRef.current && event.detail !== 0');
    expect(source).toContain('}, 420);');
    expect(source).toContain('finishMailGesture(gesture,');
    expect(source).toContain('next.ready && !gesture.ready');
  });

  it('renders one accessible paperclip per matching row and one real filter sheet', () => {
    expect(rows.match(/<Paperclip /g)).toHaveLength(1);
    expect(rows).toContain('aria-label="Has attachments"');
    expect(source).not.toContain('filter-sheet-desktop');
    expect(source.match(/className="filter-sheet"/g)).toHaveLength(1);
    expect(source).toContain('tabIndex={focus === tab.value ? 0 : -1}');
  });
});

describe('compactCount (Wave 63, capped tab counts)', () => {
  it('shows exact counts up to the cap and caps above it', () => {
    expect(compactCount(0)).toBe('0');
    expect(compactCount(67)).toBe('67');
    expect(compactCount(99)).toBe('99');
    expect(compactCount(100)).toBe('99+');
    expect(compactCount(500, 500)).toBe('500');
    expect(compactCount(501, 500)).toBe('500+');
    expect(compactCount(12.9)).toBe('12');
  });

  it('renders nothing for missing or invalid counts', () => {
    expect(compactCount(undefined)).toBeNull();
    expect(compactCount(Number.NaN)).toBeNull();
    expect(compactCount(-1)).toBeNull();
    expect(compactCount(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('keeps the exact count in the accessible label', () => {
    const source = readFileSync(new URL('./MailList.tsx', import.meta.url), 'utf8');
    expect(source).toContain('aria-label={`$' + '{count} conversations`}');
    expect(source).toContain('{compactCount(count)}');
  });

  it('names every removable filter chip and offers Undo after snooze', () => {
    const source = readFileSync(new URL('./MailList.tsx', import.meta.url), 'utf8');
    const strip = source.slice(source.indexOf('className="active-filter-strip"'), source.indexOf('className="filter-clear"'));
    const chips = strip.match(/className="filter-chip on"/g) ?? [];
    const named = strip.match(/aria-label=(?:"Remove [^"]+ filter"|\{`Remove [^`]+ filter`\})/g) ?? [];
    expect(chips).toHaveLength(7);
    expect(named).toHaveLength(7);
    expect(source.match(/doneMessage: 'Snooze undone'/g)).toHaveLength(2);
  });
});