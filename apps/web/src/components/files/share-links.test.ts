import { describe, expect, it } from 'vitest';
import { expiresInSecondsFor, publicShareUrl, shareErrorText, SHARE_DEFAULT_TTL_SECONDS, SHARE_MAX_TTL_SECONDS } from './share-links';
import { ApiError } from '@/lib/api';

describe('expiresInSecondsFor (B2c)', () => {
  it('maps each choice to seconds inside the server TTL range', () => {
    expect(expiresInSecondsFor('1d')).toBe(86_400);
    expect(expiresInSecondsFor('7d')).toBe(SHARE_DEFAULT_TTL_SECONDS);
    expect(expiresInSecondsFor('30d')).toBe(SHARE_MAX_TTL_SECONDS);
  });
});

describe('publicShareUrl (B2c)', () => {
  it('joins the page origin with the server resolvePath', () => {
    expect(publicShareUrl('https://quantmail.in', '/v1/drive/shares/resolve/abc')).toBe('https://quantmail.in/v1/drive/shares/resolve/abc');
  });

  it('strips a trailing slash from the origin', () => {
    expect(publicShareUrl('http://127.0.0.1:4201/', '/v1/drive/shares/resolve/abc')).toBe('http://127.0.0.1:4201/v1/drive/shares/resolve/abc');
  });

  it('refuses a non-http origin or an unexpected path', () => {
    expect(publicShareUrl('javascript:alert(1)', '/v1/drive/shares/resolve/abc')).toBeNull();
    expect(publicShareUrl('https://quantmail.in', '/v1/drive/files/f1')).toBeNull();
    expect(publicShareUrl('https://quantmail.in', 'https://evil.example/v1/drive/shares/resolve/x')).toBeNull();
  });
});

describe('shareErrorText (B2c)', () => {
  it('explains a bad expiry and an over-long password', () => {
    expect(shareErrorText(new ApiError('x', 400, 'INVALID_EXPIRY'))).toContain('1 minute to 30 days');
    expect(shareErrorText(new ApiError('x', 400, 'INVALID_PASSWORD'))).toContain('256 characters');
  });

  it('says a non-owner cannot share, and a missing link is gone', () => {
    expect(shareErrorText(new ApiError('x', 403, 'FORBIDDEN'))).toBe('Only the owner can share this file.');
    expect(shareErrorText(new ApiError('x', 404, 'SHARE_NOT_FOUND'))).toBe('This link no longer exists.');
  });

  it('falls back to a generic message', () => {
    expect(shareErrorText(new Error('boom'))).toBe('Could not update the share link. Try again.');
  });
});
