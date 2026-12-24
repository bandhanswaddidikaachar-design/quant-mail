import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const viewer = read('../apps/mobile/src/screens/FileViewerScreen.tsx');
const account = read('../apps/mobile/src/screens/AccountScreen.tsx');

const slice = (source: string, start: string, end: string): string => {
  const from = source.indexOf(start);
  expect(from, `missing start: ${start}`).toBeGreaterThanOrEqual(0);
  const to = source.indexOf(end, from + start.length);
  expect(to, `missing end: ${end}`).toBeGreaterThan(from);
  return source.slice(from, to);
};

describe('FileViewerScreen content failure keeps metadata (#924)', () => {
  const previewLoader = slice(viewer, '  const loadPreview = useCallback', '  const load = useCallback');
  const loader = slice(viewer, '  const load = useCallback', '  useEffect(() => {');

  it('fetches content in its own handler that records a preview failure instead of throwing', () => {
    expect(previewLoader).toContain('await fileContentSource(fileId)');
    expect(previewLoader).toContain('catch {');
    expect(previewLoader).toContain('setImageFailed(true)');
    expect(previewLoader).toContain('setImageLoading(false)');
    expect(previewLoader).toContain('setSource(null)');
  });

  it('only getFile failures reach the whole-screen error', () => {
    const tryBlock = slice(loader, '    try {', '    } catch (e) {');
    expect(tryBlock).toContain('await getFile(fileId)');
    expect(tryBlock).not.toContain('fileContentSource');
    expect(loader).toContain('setError(errorText(e))');
    expect(loader).toContain('await loadPreview()');
    expect(loader.indexOf('await loadPreview()')).toBeGreaterThan(loader.indexOf('setError(errorText(e))'));
  });

  it('always clears loading, on getFile failure and after the preview attempt', () => {
    expect(loader.match(/setLoading\(false\)/g)?.length).toBeGreaterThanOrEqual(3);
    expect(loader.trimEnd().endsWith('}, [fileId, loadPreview]);')).toBe(true);
  });

  it('keeps metadata and Open message in the render path when the preview failed', () => {
    const errorGate = slice(viewer, 'if (loading || error || !file) {', '  const Image = rn.Image;');
    expect(errorGate).not.toContain('imageFailed');
    expect(viewer).toContain('The preview could not be loaded.');
    expect(viewer).toContain('accessibilityLabel="Open message"');
    expect(viewer.indexOf('The preview could not be loaded.')).toBeLessThan(viewer.indexOf('{file.filename}</Text>'));
  });

  it('offers an accessible 44pt retry for the preview that does not reload the whole screen', () => {
    const retry = slice(viewer, 'The preview could not be loaded.', ') : (\n                <Text style={styles.previewHint}>No preview');
    expect(retry).toContain('onPress={() => void loadPreview()}');
    expect(retry).toContain('accessibilityRole="button"');
    expect(retry).toContain('accessibilityLabel="Retry preview"');
    const style = slice(viewer, '  retryBtn: {', '\n');
    expect(style).toContain('minHeight: 44');
    expect(style).toContain('minWidth: 44');
  });

  it('retry resets the stale source and shows a spinner instead of the no-preview hint while pending', () => {
    const reset = previewLoader.indexOf('setSource(null);');
    expect(reset).toBeGreaterThan(-1);
    expect(reset).toBeLessThan(previewLoader.indexOf('await fileContentSource(fileId)'));
    expect(reset).toBeLessThan(previewLoader.indexOf('setImageFailed(false)'));
    expect(viewer).toContain('const previewPending = file.kind === \'image\' && file.hasContent && !source && !imageFailed;');
    const hint = slice(viewer, '{!file.hasContent ? (', 'No preview for this file type.');
    expect(hint.indexOf('previewPending ?')).toBeGreaterThan(-1);
    expect(hint.indexOf('previewPending ?')).toBeLessThan(hint.indexOf('imageFailed ?'));
    expect(hint).toContain('accessibilityLabel="Loading preview"');
    expect(hint).toContain('<ActivityIndicator');
  });

  it('keeps the whole-screen retry for metadata failures', () => {
    expect(viewer).toContain('<StateView loading={loading} error={error} onRetry={() => void load()} />');
  });
});

describe('AccountScreen load failure and controls (#939)', () => {
  const body = slice(account, '        {loadError ? (', '        <TouchableOpacity style={styles.addButton}');

  it('shows the error with retry and never the empty state when the load failed', () => {
    expect(body).toContain('<InlineState error={loadError} onRetry={() => load(true)} />');
    const emptyBranch = slice(body, 'accounts.length === 0 ? (', ') : (\n          <>');
    expect(emptyBranch).toContain('loadError ? null :');
    expect(emptyBranch).toContain('No mailboxes connected.');
  });

  it('still shows the loading and the genuine empty states', () => {
    expect(body).toContain('{loading && accounts.length === 0 ? (');
    expect(body).toContain('<InlineState loading />');
  });

  it('gives row action buttons a 44pt minimum height', () => {
    const style = slice(account, '  actionButton: {', '  actionText: {');
    expect(style).toContain('minHeight: 44');
  });
});
