import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { liveSaveError } from '../apps/mobile/src/lib/editor-save-error.js';

const read = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const contactSource = read('../apps/mobile/src/screens/ContactEditorScreen.tsx');
const eventSource = read('../apps/mobile/src/screens/EventEditorScreen.tsx');

const slice = (source: string, start: string, end: string): string => {
  const from = source.indexOf(start);
  expect(from, `missing start: ${start}`).toBeGreaterThanOrEqual(0);
  const to = source.indexOf(end, from + start.length);
  expect(to, `missing end: ${end}`).toBeGreaterThan(from);
  return source.slice(from, to);
};

describe('liveSaveError', () => {
  const base = { error: 'Save failed', errorSnapshot: 'snap-1', currentSnapshot: 'snap-1', saving: false };

  it('shows an error while the form is still the one that produced it', () => {
    expect(liveSaveError(base)).toBe('Save failed');
  });

  it('hides the error once the user edits the form and does not show it if the edit is reverted', () => {
    expect(liveSaveError({ ...base, currentSnapshot: 'snap-2' })).toBeNull();
    expect(liveSaveError({ ...base, currentSnapshot: 'snap-1' })).toBe('Save failed');
  });

  it('hides the error while a new save is in flight and when there is no error', () => {
    expect(liveSaveError({ ...base, saving: true })).toBeNull();
    expect(liveSaveError({ ...base, error: null })).toBeNull();
    expect(liveSaveError({ ...base, errorSnapshot: null })).toBeNull();
  });
});

describe.each([
  ['ContactEditorScreen', contactSource, 'contact'],
  ['EventEditorScreen', eventSource, 'event'],
])('%s save error banner', (_name, source) => {
  it('renders the error above the KeyboardAvoidingView instead of at the bottom of the ScrollView', () => {
    const body = slice(source, '  return (\n    <View style={styles.root}>', '    </View>\n  );\n}');
    const bannerAt = body.indexOf('{bannerError ? (');
    const kavAt = body.indexOf('<KeyboardAvoidingView');
    const scrollAt = body.indexOf('<ScrollView');
    expect(bannerAt).toBeGreaterThan(body.indexOf('{header}'));
    expect(bannerAt).toBeLessThan(kavAt);
    expect(kavAt).toBeLessThan(scrollAt);
    expect(body).not.toContain('<Text style={styles.error}>{saveError}</Text>');
  });

  it('announces the error accessibly and gives the banner a wrapping surface style', () => {
    const banner = slice(source, '      {bannerError ? (', '      ) : null}');
    expect(banner).toContain('accessibilityRole="alert"');
    expect(banner).toContain('accessibilityLiveRegion="assertive"');
    expect(banner).toContain('accessible');
    expect(source).toContain('errorBanner: { backgroundColor: c.dangerSubtle, borderBottomWidth: 1, borderBottomColor: c.danger }');
  });

  it('anchors recorded errors to the current snapshot and clears them on edit', () => {
    expect(source).toContain("import { liveSaveError } from '../lib/editor-save-error';");
    expect(source).toContain('latestSnapshotRef.current = currentSnapshot;');
    expect(source).toContain('saveErrorSnapshotRef.current = latestSnapshotRef.current;');
    expect(source).toContain('liveSaveError({');
    const effect = slice(source, '  useEffect(() => {\n    if (saveError && saveErrorSnapshotRef.current !== null', '  }, [saveError, currentSnapshot]);');
    expect(effect).toContain('setSaveError(null);');
  });

  it('clears the error when a new save starts and records caught save failures', () => {
    expect(source).toMatch(/setSaving\(true\);\n\s+clearSaveError\(\);/);
    expect(source).toContain('recordSaveError(errorText(e));');
  });
});
