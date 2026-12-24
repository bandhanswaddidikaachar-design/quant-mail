import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { dialerUrl } from '../apps/mobile/src/lib/dial-url.js';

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

const callBody = slice(detailSource, '  const call = async (number: string) => {', '  const favorite = favoriteActionState');

describe('dialerUrl', () => {
  it('builds a tel: URL for ordinary formatted numbers', () => {
    expect(dialerUrl('+1 (555) 123-4567')).toBe('tel:+15551234567');
    expect(dialerUrl('555.123.4567')).toBe('tel:5551234567');
    expect(dialerUrl('  020 7946 0958 ')).toBe('tel:02079460958');
    expect(dialerUrl('+44\u00a07700\u2013900123')).toBe('tel:+44' + '7700900123');
    expect(dialerUrl('112')).toBe('tel:112');
  });

  it('rejects empty, missing and non-numeric values', () => {
    expect(dialerUrl('')).toBeNull();
    expect(dialerUrl('   ')).toBeNull();
    expect(dialerUrl(undefined)).toBeNull();
    expect(dialerUrl(null)).toBeNull();
    expect(dialerUrl('call me')).toBeNull();
    expect(dialerUrl('++15551234567')).toBeNull();
    expect(dialerUrl('555+1234')).toBeNull();
  });

  it('rejects service codes, pauses, extensions and URL smuggling instead of passing them to the dialer', () => {
    expect(dialerUrl('*#06#')).toBeNull();
    expect(dialerUrl('555-1234;ext=9')).toBeNull();
    expect(dialerUrl('555-1234,,9')).toBeNull();
    expect(dialerUrl('tel:5551234')).toBeNull();
    expect(dialerUrl('5551234?foo=bar')).toBeNull();
    expect(dialerUrl('5551234%2023')).toBeNull();
    expect(dialerUrl('5551234\n9')).toBeNull();
  });

  it('enforces digit-count bounds', () => {
    expect(dialerUrl('12')).toBeNull();
    expect(dialerUrl('+' + '1'.repeat(15))).toBe('tel:+' + '1'.repeat(15));
    expect(dialerUrl('+' + '1'.repeat(16))).toBeNull();
  });

  it('never returns anything other than tel: followed by an optional plus and digits', () => {
    for (const input of ['+1 (555) 123-4567', '555 1234', '+44 20 7946 0958', '(555) 123-4567']) {
      expect(dialerUrl(input)).toMatch(/^tel:\+?\d{3,15}$/);
    }
  });
});

describe('ContactDetailScreen call action', () => {
  it('opens only the dialer URL from the pure helper and no longer routes tel: through openExternalUrl', () => {
    expect(detailSource).toContain("import { dialerUrl } from '../lib/dial-url';");
    expect(detailSource).toContain("import { openExternalUrl, rn } from '../lib/mail-utils';");
    expect(detailSource).not.toMatch(/import \{[^}]*\bLinking\b[^}]*\} from 'react-native'/);
    expect(callBody).toContain('dialerUrl(number)');
    expect(callBody).toContain('rn.Linking.openURL(url)');
    expect(callBody).not.toContain('openExternalUrl');
    expect(callBody).not.toMatch(/Linking\.(canOpenURL|sendIntent)/);
    expect(callBody).not.toMatch(/['"`]tel:/);
  });

  it('skips opening for undialable numbers and reports a distinct message', () => {
    expect(callBody).toMatch(/if \(url\) \{[\s\S]*Linking\.openURL\(url\)/);
    expect(callBody).toContain('This phone number cannot be dialed from QuantMail.');
    expect(callBody).toContain('Calling is not available on this device.');
  });

  it('keeps the route-identity guard before surfacing an error and clears the previous one', () => {
    expect(callBody).toContain('const routeId = routeContactIdRef.current;');
    expect(callBody).toMatch(/!ok && mountedRef\.current && routeContactIdRef\.current === routeId/);
    expect(callBody).toContain('setActionError(null);');
  });

  it('uses the same handler for the hero Call button and every phone row', () => {
    expect(detailSource).toContain('onPress={() => primaryPhone && void call(primaryPhone)}');
    expect(detailSource).toContain('onPress={() => void call(p.number)}');
  });

  it('leaves the shared openExternalUrl allowlist untouched', () => {
    const mailUtils = readFileSync(new URL('../apps/mobile/src/lib/mail-utils.ts', import.meta.url), 'utf8');
    expect(mailUtils).toContain('/^(https?:\\/\\/|mailto:)/i.test(url)');
  });
});
