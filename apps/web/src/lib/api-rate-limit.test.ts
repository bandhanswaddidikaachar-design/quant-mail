import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './api';
import { rateLimitMessage } from './api-security';
import { login } from './api-settings';

function stubFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status, headers }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function loginError(): Promise<unknown> {
  try {
    await login('someone', 'wrong-password');
  } catch (err) {
    return err;
  }
  throw new Error('login did not fail');
}

describe('login 429 retry hint', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('carries retryAfterSeconds from the response body', async () => {
    stubFetch(429, { error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many attempts. Try again later.', retryAfterSeconds: 861 } });
    const err = await loginError();
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).retryAfterSeconds).toBe(861);
    expect(rateLimitMessage(err)).toBe('Too many attempts. Try again in 15 minutes.');
  });

  it('falls back to the Retry-After header when the body has no hint', async () => {
    stubFetch(429, { error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many attempts.' } }, { 'Retry-After': '30' });
    const err = await loginError();
    expect((err as ApiError).retryAfterSeconds).toBe(30);
    expect(rateLimitMessage(err)).toBe('Too many attempts. Try again in 1 minute.');
  });

  it('uses a generic sentence when no hint is available', async () => {
    stubFetch(429, { error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many attempts.' } });
    expect(rateLimitMessage(await loginError())).toBe('Too many attempts. Try again later.');
  });

  it('returns null for errors that are not rate limits', async () => {
    stubFetch(401, { error: { code: 'INVALID_CREDENTIALS', message: 'Wrong.' } });
    expect(rateLimitMessage(await loginError())).toBeNull();
    expect(rateLimitMessage(new Error('boom'))).toBeNull();
  });
});
