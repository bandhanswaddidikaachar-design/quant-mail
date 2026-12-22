import { describe, expect, it } from 'vitest';
import {
  describeAuthError,
  minTouchTarget,
  OFFLINE_MESSAGE,
  TIMEOUT_MESSAGE,
} from '../apps/mobile/src/lib/auth-ui.js';

const apiError = (status: number, code: string, retryAfterSeconds?: number) =>
  Object.assign(new Error(`HTTP ${status}`), { name: 'ApiError', status, code, retryAfterSeconds });

describe('native auth error wording', () => {
  it('keeps offline, timeout, rate limit, lockout and server faults distinct', () => {
    const kinds = [
      describeAuthError(new TypeError('Network request failed')),
      describeAuthError(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
      describeAuthError(apiError(429, 'RATE_LIMITED', 90)),
      describeAuthError(apiError(429, 'VERIFICATION_LOCKED')),
      describeAuthError(apiError(503, 'HTTP_503')),
    ].map((info) => info.kind);
    expect(kinds).toEqual(['offline', 'timeout', 'rate_limited', 'locked', 'server']);
    expect(new Set(kinds).size).toBe(5);
  });

  it('uses the network and timeout messages', () => {
    expect(describeAuthError(new TypeError('Failed to fetch')).message).toBe(OFFLINE_MESSAGE);
    expect(describeAuthError(new Error('Request timed out')).message).toBe(TIMEOUT_MESSAGE);
  });

  it('rounds Retry-After up to whole minutes and falls back to "later"', () => {
    expect(describeAuthError(apiError(429, 'RATE_LIMITED', 90)).message).toBe('Too many attempts. Try again in 2 minutes.');
    expect(describeAuthError(apiError(429, 'TOO_MANY_ATTEMPTS', 30)).message).toBe('Too many attempts. Try again in 1 minute.');
    expect(describeAuthError(apiError(429, 'RATE_LIMITED')).message).toBe('Too many attempts. Try again later.');
    expect(describeAuthError(apiError(429, 'RATE_LIMITED', Number.NaN)).message).toBe('Too many attempts. Try again later.');
  });

  it('tells the person to request a new code after a verification lockout', () => {
    expect(describeAuthError(apiError(429, 'VERIFICATION_LOCKED', 600)).message).toMatch(/Request a new code/);
  });

  it('keeps the existing wording for known codes', () => {
    expect(describeAuthError(apiError(400, 'INVALID_VERIFICATION_CODE')).message).toBe('That code is incorrect or has expired.');
    expect(describeAuthError(apiError(400, 'INVALID_EMAIL')).message).toBe('Enter a valid email address.');
    expect(describeAuthError(apiError(404, 'QUANT_ID_UNAVAILABLE')).kind).toBe('known');
    expect(describeAuthError(apiError(400, 'INVALID_GRANT')).kind).toBe('known');
  });

  it('shows the server message for other client errors, and the fallback when there is none', () => {
    expect(describeAuthError(apiError(400, 'HANDLE_INVALID'))).toEqual({ kind: 'other', message: 'HTTP 400' });
    expect(describeAuthError(null)).toEqual({ kind: 'other', message: 'Something went wrong. Try again.' });
    expect(describeAuthError('boom', 'Fallback.').message).toBe('Fallback.');
  });

  it('does not mistake a word containing "aborted" for a timeout when it is a server error', () => {
    expect(describeAuthError(apiError(500, 'HTTP_500')).kind).toBe('server');
  });
});

describe('auth touch targets', () => {
  it('is 48dp on Android and 44pt elsewhere', () => {
    expect(minTouchTarget('android')).toBe(48);
    expect(minTouchTarget('ios')).toBe(44);
    expect(minTouchTarget('web')).toBe(44);
  });
});
