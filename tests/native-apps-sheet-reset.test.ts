import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const sheet = readFileSync(new URL('../apps/mobile/src/components/AppsSheet.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const slice = (source: string, start: string, end: string): string => {
  const from = source.indexOf(start);
  expect(from, `missing start: ${start}`).toBeGreaterThanOrEqual(0);
  const to = source.indexOf(end, from + start.length);
  expect(to, `missing end: ${end}`).toBeGreaterThan(from);
  return source.slice(from, to);
};

describe('AppsSheet session reset (#1013)', () => {
  const resetEffect = slice(sheet, '  useEffect(() => {\n    if (visible) return;', '  }, [visible]);');
  const open = slice(sheet, '  const open = async', '  return (\n    <Modal');

  it('clears the launch error and the opening flag when the sheet hides', () => {
    expect(resetEffect).toContain('setError(null)');
    expect(resetEffect).toContain('setOpening(null)');
    expect(resetEffect).toContain('sessionRef.current += 1');
  });

  it('does not touch state while visible, so a live error is not cleared', () => {
    expect(resetEffect.startsWith('  useEffect(() => {\n    if (visible) return;')).toBe(true);
  });

  it('ignores a launch result that finishes after the sheet was closed', () => {
    expect(open).toContain('const session = sessionRef.current;');
    const afterAwait = open.slice(open.indexOf('await openExternalUrl(url)'));
    expect(afterAwait.indexOf('if (session !== sessionRef.current) return;')).toBeGreaterThan(-1);
    expect(afterAwait.indexOf('if (session !== sessionRef.current) return;')).toBeLessThan(afterAwait.indexOf('setOpening(null)'));
    expect(afterAwait.indexOf('if (session !== sessionRef.current) return;')).toBeLessThan(afterAwait.indexOf('setError('));
  });

  it('keeps the existing failure feedback and per-launch error clearing', () => {
    expect(open).toContain('setError(null);');
    expect(open).toContain("Couldn't open ${app.label}. Check your connection and try again.");
    expect(sheet).toContain('accessibilityLiveRegion="polite" accessibilityRole="alert"');
    expect(sheet).toContain('if (opening) return;');
  });
});
