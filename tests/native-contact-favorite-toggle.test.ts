import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  isContactForRoute,
  mergeContactRefresh,
  rollbackContactFavorite,
  setContactFavorite,
  shouldPreserveLocalFavorite,
} from '../apps/mobile/src/lib/contact-presentation.js';

const detailSource = readFileSync(
  new URL('../apps/mobile/src/screens/ContactDetailScreen.tsx', import.meta.url),
  'utf8'
).replace(/\r\n/g, '\n');

const slice = (source: string, start: string, end: string): string => {
  const from = source.indexOf(start);
  expect(from, `missing start: ${start}`).toBeGreaterThanOrEqual(0);
  const to = source.indexOf(end, from + start.length);
  expect(to, `missing end: ${end}`).toBeGreaterThan(from);
  return source.slice(from, to);
};

const toggleBody = slice(detailSource, '  const toggleFavorite = async () => {', '  const onDelete = () => {');
const loadBody = slice(detailSource, '  const load = useCallback(', '  useEffect(() => {\n    void load(true);');
const resetEffect = slice(detailSource, '  useEffect(() => {\n    // Invalidate every load', '  }, [contactId]);');
const headerSource = slice(detailSource, '  const header = (', '  if (loadingForRoute || error || !contact)');
const headerFavorite = slice(headerSource, 'contact && !loadingForRoute && !error ? (', '            <HeaderIconButton label="Edit contact"');
const heroSource = slice(detailSource, '        <View style={styles.actions}>', '        {actionError ?');
const heroFavorite = heroSource.slice(heroSource.lastIndexOf('<TouchableOpacity'));

interface TestContact {
  id: string;
  displayName: string;
  company?: string;
  favorite: boolean;
  updatedAt: string;
}

const contact = (id: string, favorite: boolean, extra: Partial<TestContact> = {}): TestContact => ({
  id,
  displayName: `Contact ${id}`,
  company: 'Acme',
  favorite,
  updatedAt: '2026-01-01T00:00:00Z',
  ...extra,
});

describe('ContactDetailScreen favorite serialization and safe rollback', () => {
  it('declares synchronous in-flight, request, route and load guards', () => {
    expect(detailSource).toContain('const [favoriteBusy, setFavoriteBusy] = useState(false);');
    expect(detailSource).toContain('const favoriteInFlightRef = useRef(false);');
    expect(detailSource).toContain('const favoriteRequestRef = useRef(0);');
    expect(detailSource).toContain('const loadRequestRef = useRef(0);');
    expect(detailSource).toContain('const mountedRef = useRef(true);');
    expect(detailSource).toContain('const routeContactIdRef = useRef<string | undefined>(contactId);');
    expect(detailSource).toContain('routeContactIdRef.current = contactId;');
    expect(detailSource).toMatch(/return \(\) => \{\s*mountedRef\.current = false;/);
  });

  it('rejects re-entrant taps synchronously and blocks stale route handlers before sending one PATCH', () => {
    expect(toggleBody).toMatch(
      /if \(\s*!contact \|\|\s*favoriteInFlightRef\.current \|\|\s*loadingForRoute \|\|\s*error \|\|\s*contact\.id !== routeContactIdRef\.current\s*\) \{\s*return;\s*\}/
    );
    expect(toggleBody).toContain('const id = contact.id;');
    expect(toggleBody).toContain('const previous = !!contact.favorite;');
    expect(toggleBody).toContain('const next = !previous;');
    expect(toggleBody).toContain('const request = (favoriteRequestRef.current += 1);');

    const guardAt = toggleBody.indexOf('contact.id !== routeContactIdRef.current');
    const inFlightAt = toggleBody.indexOf('favoriteInFlightRef.current = true;');
    const busyAt = toggleBody.indexOf('setFavoriteBusy(true);');
    const optimisticAt = toggleBody.indexOf('setContact((current) => setContactFavorite(current, id, next));');
    const awaitAt = toggleBody.indexOf('await updateContact(id, { favorite: next });');
    expect(inFlightAt).toBeGreaterThan(guardAt);
    expect(busyAt).toBeGreaterThan(inFlightAt);
    expect(optimisticAt).toBeGreaterThan(inFlightAt);
    expect(awaitAt).toBeGreaterThan(optimisticAt);
    expect(toggleBody.match(/updateContact\(/g)).toHaveLength(1);
  });

  it('optimistically updates only the favorite flag on the current contact', () => {
    expect(toggleBody).toContain('setContact((current) => setContactFavorite(current, id, next));');
    expect(toggleBody).not.toContain('setContact({ ...contact, favorite: next })');
    expect(toggleBody).not.toContain('setContact(await updateContact');
  });

  it('ignores stale, remounted or route-changed success/failure callbacks and resets busy only for the current request', () => {
    const afterAwait = toggleBody.slice(toggleBody.indexOf('await updateContact(id, { favorite: next });'));
    expect(afterAwait).toContain(
      'if (!mountedRef.current || request !== favoriteRequestRef.current || routeContactIdRef.current !== id) return;\n      setContact((current) => setContactFavorite(current, id, next));'
    );

    const catchBody = slice(toggleBody, '    } catch (e) {', '    } finally {');
    expect(catchBody).toContain(
      'if (!mountedRef.current || request !== favoriteRequestRef.current || routeContactIdRef.current !== id) return;'
    );
    expect(catchBody).toContain('setContact((current) => rollbackContactFavorite(current, id, next, previous));');
    expect(catchBody).toContain('setActionError(errorText(e));');
    expect(catchBody).not.toContain('setContact({');
    expect(catchBody).not.toContain('favorite: !next');

    const finallyBody = toggleBody.slice(toggleBody.indexOf('    } finally {'));
    expect(finallyBody).toContain('if (request === favoriteRequestRef.current) {');
    expect(finallyBody).toContain('favoriteInFlightRef.current = false;');
    expect(finallyBody).toContain('if (mountedRef.current) setFavoriteBusy(false);');
  });

  it('rolls back only the pending toggle on the latest contact and keeps fresh fields', () => {
    expect(toggleBody).toContain('rollbackContactFavorite(current, id, next, previous)');
    expect(toggleBody).not.toContain('setContact({');
  });

  it('shows both favorite controls disabled and busy until the request settles', () => {
    expect(headerFavorite).toContain('disabled={favoriteBusy}');
    expect(headerFavorite).toContain('style={[styles.headerIconBtn, favoriteBusy ? { opacity: 0.4 } : null]}');
    expect(headerFavorite).toContain(
      'accessibilityState={{ selected: !!contact.favorite, disabled: favoriteBusy, busy: favoriteBusy }}'
    );
    expect(headerFavorite).toContain('accessibilityLabel={favorite.accessibilityLabel}');
    expect(headerFavorite).toContain('onPress={() => void toggleFavorite()}');
    expect(headerFavorite).not.toContain('<HeaderIconButton');
    expect(detailSource).toContain('headerIconBtn: { width: 44, height: 44, alignItems: \'center\', justifyContent: \'center\', borderRadius: 22 },');
    expect(detailSource).toContain('accessibilityLabel={favorite.accessibilityLabel}');
    expect(detailSource).not.toContain('label={favorite.accessibilityLabel}');

    expect(heroFavorite).toContain('disabled={favoriteBusy}');
    expect(heroFavorite).toContain('style={[styles.action, favoriteBusy ? { opacity: 0.4 } : null]}');
    expect(heroFavorite).toContain(
      'accessibilityState={{ selected: !!contact.favorite, disabled: favoriteBusy, busy: favoriteBusy }}'
    );
    expect(heroFavorite).toContain('accessibilityLabel={favorite.accessibilityLabel}');
    expect(heroFavorite).toContain('onPress={() => void toggleFavorite()}');
  });

  it('orders refreshes and preserves the local favorite across a pending or just-settled toggle', () => {
    expect(loadBody).toContain('if (routeContactIdRef.current !== contactId) return;');
    expect(loadBody).toContain('const request = (loadRequestRef.current += 1);');
    expect(loadBody).toContain('const favoritePendingAtStart = favoriteInFlightRef.current;');
    expect(loadBody).toContain('const favoriteGenerationAtStart = favoriteRequestRef.current;');
    expect(loadBody).toContain(
      'if (!mountedRef.current || request !== loadRequestRef.current || routeContactIdRef.current !== contactId) return;'
    );
    expect(loadBody).toContain(
      'if (mountedRef.current && request === loadRequestRef.current && routeContactIdRef.current === contactId) {'
    );
    expect(loadBody).toContain('const preserveFavorite = shouldPreserveLocalFavorite(');
    expect(loadBody).toContain(
      'setContact((current) => mergeContactRefresh(current, fresh, preserveFavorite));'
    );
    expect(loadBody).not.toContain('setContact(await getContact');
  });

  it('resets route-derived contact state, errors and requests when contactId changes including missing ids', () => {
    expect(resetEffect).toContain('loadRequestRef.current += 1;');
    expect(resetEffect).toContain('favoriteRequestRef.current += 1;');
    expect(resetEffect).toContain('favoriteInFlightRef.current = false;');
    expect(resetEffect).toContain('setContact(null);');
    expect(resetEffect).toContain('setErrorState(null);');
    expect(resetEffect).toContain('setActionError(null);');
    expect(resetEffect).toContain('setFavoriteBusy(false);');
    expect(resetEffect).toContain('setLoading(!!contactId);');
    expect(resetEffect).toContain('loadRequestRef.current += 1;');
    expect(detailSource).toContain('const contact = isContactForRoute(loadedContact, contactId) ? loadedContact : null;');
    expect(detailSource).toContain('const error = errorState && errorState.contactId === contactId ? errorState.message : null;');
  });

  it('guards header and body actions by current route identity and blocks actions while loading or failed', () => {
    expect(detailSource).toContain('right={\n        contact && !loadingForRoute && !error ? (');
    expect(detailSource).toContain('if (loadingForRoute || error || !contact) {');
    expect(loadBody).toMatch(/if \(!contactId\) \{\s*if \(!mountedRef\.current \|\| request !== loadRequestRef\.current \|\| routeContactIdRef\.current !== contactId\) return;\s*setContact\(null\);\s*setActionError\(null\);\s*setErrorState\(\{ contactId, message: 'This contact could not be found\.' \}\);\s*setLoading\(false\);/);
    expect(detailSource).toContain('if (!contact || contact.id !== routeContactIdRef.current) return;');
  });
});

describe('contact route identity and favorite race behavior', () => {
  it('only treats the loaded contact as current when its id matches the route contactId', () => {
    const a = contact('a', true);
    expect(isContactForRoute(a, 'a')).toBe(true);
    expect(isContactForRoute(a, 'b')).toBe(false);
    expect(isContactForRoute(a, undefined)).toBe(false);
    expect(isContactForRoute(a, '')).toBe(false);
    expect(isContactForRoute(null, 'a')).toBe(false);
    expect(isContactForRoute(undefined, 'a')).toBe(false);
  });

  it('optimistic toggle, overlapping refresh and failed toggle rollback preserve fresh server fields', () => {
    let current: TestContact | null = contact('a', true, { company: 'Old Co', updatedAt: '2026-01-01T00:00:00Z' });
    current = setContactFavorite(current, 'a', false);
    expect(current).toEqual({ ...contact('a', true, { company: 'Old Co', updatedAt: '2026-01-01T00:00:00Z' }), favorite: false });

    const preserve = shouldPreserveLocalFavorite(true, 1, 1, true);
    expect(preserve).toBe(true);
    const fresh = contact('a', true, { company: 'New Co', updatedAt: '2026-01-02T00:00:00Z' });
    current = mergeContactRefresh(current, fresh, preserve);
    expect(current).toEqual({
      ...fresh,
      favorite: false,
    });
    expect(current.company).toBe('New Co');
    expect(current.updatedAt).toBe('2026-01-02T00:00:00Z');

    current = rollbackContactFavorite(current, 'a', false, true);
    expect(current).toEqual({
      ...fresh,
      favorite: true,
    });
  });

  it('does not let a stale request overwrite a different id or a newer favorite value', () => {
    const b = contact('b', false);
    expect(setContactFavorite(b, 'a', true)).toBe(b);
    expect(rollbackContactFavorite(b, 'a', true, false)).toBe(b);
    expect(rollbackContactFavorite(contact('a', false), 'a', true, false)).toEqual(contact('a', false));
    expect(mergeContactRefresh(b, contact('a', true), true)).toEqual(contact('a', true));
    expect(setContactFavorite(null as TestContact | null, 'a', true)).toBeNull();
    expect(rollbackContactFavorite(null as TestContact | null, 'a', true, false)).toBeNull();
  });

  it('preserves local favorite whenever a toggle was pending at start, changed during load, or is pending now', () => {
    expect(shouldPreserveLocalFavorite(false, 0, 0, false)).toBe(false);
    expect(shouldPreserveLocalFavorite(true, 0, 0, false)).toBe(true);
    expect(shouldPreserveLocalFavorite(false, 1, 2, false)).toBe(true);
    expect(shouldPreserveLocalFavorite(false, 0, 0, true)).toBe(true);
    const clean = contact('a', false);
    const fresh = contact('a', true);
    expect(mergeContactRefresh(clean, fresh, false)).toBe(fresh);
    const stale = contact('b', false);
    expect(mergeContactRefresh(stale, fresh, true)).toBe(fresh);
    expect(mergeContactRefresh(null, fresh, true)).toBe(fresh);
  });

  it('keeps other fields intact when server and rollback races settle in either order', () => {
    const fresh = contact('a', false, { company: 'Fresh Co', updatedAt: '2026-01-03T00:00:00Z' });
    const optimistic = setContactFavorite(contact('a', true), 'a', true);
    const afterRollback = rollbackContactFavorite(fresh, 'a', true, false);
    expect(afterRollback).toEqual({ ...fresh, favorite: false });
    expect(optimistic.favorite).toBe(true);
  });
});
