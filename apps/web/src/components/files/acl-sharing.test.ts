import { describe, expect, it } from 'vitest';
import { aclErrorText, expiryFromInput, normalizeGrantEmail } from './acl-sharing';
import { ApiError } from '@/lib/api';

describe('normalizeGrantEmail (B2b)', () => {
  it('trims and lowercases a valid address', () => {
    expect(normalizeGrantEmail('  Priya.Rao@QuantMail.in ')).toBe('priya.rao@quantmail.in');
  });

  it('rejects empty, spaced, and domainless input', () => {
    expect(normalizeGrantEmail('')).toBeNull();
    expect(normalizeGrantEmail('no-at-sign')).toBeNull();
    expect(normalizeGrantEmail('a b@c.com')).toBeNull();
    expect(normalizeGrantEmail('x@localhost')).toBeNull();
  });
});

describe('aclErrorText (B2b)', () => {
  it('explains a non-owner 403 as an owner-only action', () => {
    expect(aclErrorText(new ApiError('Forbidden', 403, 'FORBIDDEN'))).toBe('Only the owner can change sharing for this file.');
  });

  it('maps server validation codes to plain text', () => {
    expect(aclErrorText(new ApiError('x', 400, 'INVALID_PRINCIPAL'))).toContain('QuantMail user');
    expect(aclErrorText(new ApiError('x', 400, 'INVALID_ROLE'))).toBe('Choose viewer or editor.');
  });

  it('falls back to a generic message', () => {
    expect(aclErrorText(new Error('boom'))).toBe('Could not update sharing. Try again.');
  });
});

describe('expiryFromInput (B2b)', () => {
  const now = Date.parse('2026-12-25T00:00:00Z');

  it('returns null for no expiry', () => {
    expect(expiryFromInput('', now)).toEqual({ iso: null });
  });

  it('turns a future date into the end of that day in UTC', () => {
    expect(expiryFromInput('2027-01-10', now)).toEqual({ iso: '2027-01-10T23:59:59.999Z' });
  });

  it('rejects a past date and an unparseable value', () => {
    expect(expiryFromInput('2026-12-01', now)).toEqual({ error: 'The expiry date must be in the future.' });
    expect(expiryFromInput('not-a-date', now)).toHaveProperty('error');
  });
});
