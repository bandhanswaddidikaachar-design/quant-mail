/**
 * Wave 69: Files and People must not show results from another filter (#926, #927).
 *
 * The scope and alphabet helpers are pure and loaded directly. The screens import react-native and
 * cannot load in vitest, so their wiring is asserted against the real source text, like the other
 * native-* tests.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contactLetter, contactSortKey, groupContacts, sortedContacts } from '../apps/mobile/src/lib/contact-alphabet.js';
import { appendUnique, isScopeCurrent, listScopeKey, scoped, scopedValue } from '../apps/mobile/src/lib/list-scope.js';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const filesScreen = read('../apps/mobile/src/screens/FilesScreen.tsx');
const peopleScreen = read('../apps/mobile/src/screens/PeopleScreen.tsx');

describe('list scope helpers', () => {
  it('builds distinct keys per search/filter/sort and ignores undefined parts', () => {
    expect(listScopeKey(['', 'all', 'date'])).not.toBe(listScopeKey(['', 'pdf', 'date']));
    expect(listScopeKey(['', 'all', 'date'])).not.toBe(listScopeKey(['', 'all', 'name']));
    expect(listScopeKey(['a,b', 'c'])).not.toBe(listScopeKey(['a', 'b,c']));
    expect(listScopeKey(['x', undefined])).toBe(listScopeKey(['x', null]));
  });

  it('hides results fetched for another query and keeps same-query results', () => {
    const images = scoped(listScopeKey(['', 'image', 'date']), ['a.png']);
    const pdfKey = listScopeKey(['', 'pdf', 'date']);
    expect(scopedValue(images, pdfKey, [])).toEqual([]);
    expect(isScopeCurrent(images, pdfKey)).toBe(false);
    expect(scopedValue(images, images.key as string, [])).toEqual(['a.png']);
    expect(isScopeCurrent(images, images.key as string)).toBe(true);
  });

  it('shows nothing before the first load', () => {
    expect(scopedValue(scoped<string[]>(null, ['x']), listScopeKey(['']), [])).toEqual([]);
  });

  it('appends only unseen rows when paging', () => {
    const merged = appendUnique([{ id: '1' }, { id: '2' }], [{ id: '2' }, { id: '3' }]);
    expect(merged.map((f) => f.id)).toEqual(['1', '2', '3']);
  });
});

describe('contact alphabet grouping', () => {
  const c = (id: string, displayName: string) => ({ id, displayName, emails: [] as { address: string }[] });

  it('folds accents into the base letter', () => {
    expect(contactSortKey(c('1', 'Émile'))).toBe('emile');
    expect(contactLetter(c('1', 'Émile'))).toBe('E');
  });

  it('puts digits and non-Latin names in one trailing # group', () => {
    const sections = groupContacts([c('1', 'Zed'), c('2', '李雷'), c('3', '1Password'), c('4', 'Émile'), c('5', 'Eve')]);
    expect(sections.map((s) => s.letter)).toEqual(['E', 'Z', '#']);
    expect(sections[0]?.contacts.map((x) => x.id)).toEqual(['4', '5']);
    expect(sections[2]?.contacts.map((x) => x.id).sort()).toEqual(['2', '3']);
    expect(new Set(sections.map((s) => s.letter)).size).toBe(sections.length);
  });

  it('falls back to the first email and groups unnamed contacts under #', () => {
    const withEmail = { id: '1', displayName: '', emails: [{ address: 'bob@example.com' }] };
    expect(contactLetter(withEmail)).toBe('B');
    expect(contactLetter({ id: '2', displayName: '', emails: [] })).toBe('#');
    expect(sortedContacts([c('1', '#hash'), c('2', 'Amy')]).map((x) => x.id)).toEqual(['2', '1']);
  });
});

describe('FilesScreen scopes results to the active query', () => {
  it('derives files, total and error from the current scope key', () => {
    expect(filesScreen).toContain('listScopeKey([debounced.trim(), chip, sort])');
    expect(filesScreen).toContain('scopedValue(loaded, scopeKey, NO_RESULTS)');
    expect(filesScreen).toContain('scopedValue(errorState, scopeKey, null)');
    expect(filesScreen).not.toMatch(/setFiles\(|setTotal\(|setError\(/);
  });

  it('stamps results and errors with the key captured when the request started', () => {
    const start = filesScreen.indexOf('const load = useCallback(');
    const end = filesScreen.indexOf('[baseQuery, scopeKey]', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const load = filesScreen.slice(start, end);
    expect(load).toContain('const key = scopeKey;');
    expect(load).toContain('setLoaded(scoped(key,');
    expect(load).toContain('setErrorState(scoped(key, errorText(e)))');
    // The late-result guard is still there.
    expect(load.match(/if \(id !== requestId\.current\) return;/g)?.length).toBe(2);
  });

  it('shows the loading state, not the previous list, while a new key has no results', () => {
    expect(filesScreen).toContain('const showLoading = loading || (loaded.key !== scopeKey && !error);');
    expect(filesScreen).toContain('loading={showLoading}');
    expect(filesScreen).toContain('empty={!showLoading && !error}');
  });

  it('keeps the refresh banner for same-query failures', () => {
    expect(filesScreen).toContain('{error && files.length > 0 ? (');
    expect(filesScreen).toContain('Could not refresh. Tap to retry.');
  });

  it('offers a 44pt retry when loading more fails, and does not retry by scrolling', () => {
    expect(filesScreen).toContain('setMoreFailed(scoped(key, true))');
    expect(filesScreen).toContain('if (loadMoreFailed && !manual) return;');
    const start = filesScreen.indexOf('Could not load more files. Tap to retry.');
    expect(start).toBeGreaterThan(-1);
    const before = filesScreen.slice(Math.max(0, start - 600), start);
    expect(before).toContain('onPress={() => void loadMore(true)}');
    expect(before).toContain('minHeight: 44');
    expect(before).toContain('accessibilityRole="button"');
  });

  it('applies a loaded page only to the query that requested it', () => {
    expect(filesScreen).toContain('prev.key === key ?');
    expect(filesScreen).toContain('appendUnique(prev.value.files, res.files)');
  });
});

describe('PeopleScreen scopes results to the active filter', () => {
  it('derives contacts, suggestions and error from the current scope key', () => {
    expect(peopleScreen).toContain('listScopeKey([debounced.trim(), filterValue])');
    expect(peopleScreen).toContain('scopedValue(loaded, scopeKey, NO_PEOPLE)');
    expect(peopleScreen).toContain('scopedValue(errorState, scopeKey, null)');
    expect(peopleScreen).not.toMatch(/setContacts\(|setSuggestions\(|setError\(/);
  });

  it('stamps results and errors with the key captured when the request started', () => {
    const start = peopleScreen.indexOf('const load = useCallback(');
    const end = peopleScreen.indexOf('[debounced, filter, scopeKey]', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const load = peopleScreen.slice(start, end);
    expect(load).toContain('const key = scopeKey;');
    expect(load).toContain('setLoaded(scoped(key,');
    expect(load).toContain('setErrorState(scoped(key, errorText(e)))');
    expect(load.match(/if \(id !== requestId\.current\) return;/g)?.length).toBe(2);
  });

  it('shows the loading state while the new filter has no results, and keeps the refresh banner', () => {
    expect(peopleScreen).toContain('const showLoading = loading || (loaded.key !== scopeKey && !error);');
    expect(peopleScreen).toContain('loading={showLoading && contacts.length === 0}');
    expect(peopleScreen).toContain('{error && rows.length > 0 ? (');
  });

  it('builds A-Z sections from the shared grouping helper', () => {
    expect(peopleScreen).toContain('groupContacts(contacts)');
    expect(peopleScreen).not.toContain('function letterOf');
  });
});
