import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const search = readFileSync(new URL('../apps/mobile/src/screens/SearchScreen.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('SearchScreen retry feedback', () => {
  const refresh = search.slice(search.indexOf('const refresh = () => {'), search.indexOf('useEffect(() => {\n    if (initialQuery === undefined)'));

  it('shows the Searching state when retrying from an error, before the banner is cleared', () => {
    expect(refresh).toContain('if (pending.current) return;');
    expect(refresh).toContain("if (status === 'error') setStatus('loading');");
    expect(refresh).toContain('setRetryToken((n) => n + 1);');
    expect(refresh.indexOf("setStatus('loading')")).toBeLessThan(refresh.indexOf('setRetryToken'));
  });

  it('does not blank a successful result list on pull-to-refresh (same-query refresh keeps rows)', () => {
    // The only loading transition in refresh() is guarded by the error state.
    expect(refresh.split("setStatus('loading')").length - 1).toBe(1);
    expect(search).toContain('if (!sameSearch) {\n      setResults([]);\n      setPeople([]);\n      setStatus(\'loading\');');
  });

  it('keeps the loading branch, error banner and Try again semantics', () => {
    expect(search).toContain("if (awaitingDebounce || status === 'loading') {");
    expect(search).toContain('accessibilityLabel={`${error} Try again`}');
    expect(search).toContain('onPress={refresh}');
    expect(search).toContain("setStatus('error');");
  });
});
