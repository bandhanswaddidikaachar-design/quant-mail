import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountOAuthError, AccountOAuthManager } from '../src/account-oauth.js';

const ENV_KEYS = [
  'GOOGLE_OAUTH_CLIENT_ID',
  'GOOGLE_OAUTH_CLIENT_SECRET',
  'MICROSOFT_OAUTH_CLIENT_ID',
  'MICROSOFT_OAUTH_CLIENT_SECRET',
  'MICROSOFT_OAUTH_TENANT_ID',
  'QUANTMAIL_PUBLIC_ORIGIN',
] as const;

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('AccountOAuthManager', () => {
  it('reports oauthEnabled=false when server OAuth credentials are absent', () => {
    const mgr = new AccountOAuthManager();
    const providers = mgr.listProviders();
    expect(providers).toHaveLength(5);
    const google = providers.find((p) => p.id === 'google');
    const ms = providers.find((p) => p.id === 'microsoft');
    expect(google?.oauthEnabled).toBe(false);
    expect(google?.imapHost).toBe('imap.gmail.com');
    expect(ms?.oauthEnabled).toBe(false);
    expect(ms?.imapHost).toBe('outlook.office365.com');
  });

  it('fails closed with 503 OAUTH_NOT_CONFIGURED when starting OAuth without env keys', () => {
    const mgr = new AccountOAuthManager();
    try {
      mgr.startOAuth('google', 'usr_1', 'https://quantmail.in');
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(AccountOAuthError);
      expect((err as AccountOAuthError).code).toBe('OAUTH_NOT_CONFIGURED');
      expect((err as AccountOAuthError).statusCode).toBe(503);
    }
  });

  it('completes Google OAuth token exchange, fetches profile, and blocks state replay', async () => {
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'goog-cid';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'goog-csec';
    process.env.QUANTMAIL_PUBLIC_ORIGIN = 'https://quantmail.in';

    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ access_token: 'at_123', refresh_token: 'rt_456', expires_in: 3600 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ email: 'Founder@Gmail.com', name: 'Founder User' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

    const mgr = new AccountOAuthManager({ fetchImpl: fetchMock });
    expect(mgr.listProviders().find((p) => p.id === 'google')?.oauthEnabled).toBe(true);

    const started = mgr.startOAuth('google', 'usr_owner_1', 'https://quantmail.in');
    const url = new URL(started.authUrl);
    expect(url.origin).toBe('https://accounts.google.com');
    expect(url.searchParams.get('client_id')).toBe('goog-cid');
    expect(url.searchParams.get('redirect_uri')).toBe('https://quantmail.in/v1/accounts/oauth/google/callback');
    expect(url.searchParams.get('state')).toBe(started.state);

    const completed = await mgr.completeOAuth('google', 'code_abc', started.state);
    expect(completed.ownerId).toBe('usr_owner_1');
    expect(completed.provider).toBe('GMAIL_OAUTH');
    expect(completed.email).toBe('founder@gmail.com');
    expect(completed.displayName).toBe('Founder User');
    expect(completed.credentials.accessToken).toBe('at_123');
    expect(completed.credentials.refreshToken).toBe('rt_456');

    await expect(mgr.completeOAuth('google', 'code_abc', started.state)).rejects.toMatchObject({
      code: 'INVALID_OAUTH_STATE',
    });
  });

  it('pins an explicit HTTPS origin in production and consumes even a denied mobile callback', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'configured';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'configured';
    const fetchImpl = vi.fn<typeof fetch>();
    const mgr = new AccountOAuthManager({ fetchImpl });
    const start = () => mgr.startOAuth('google', 'owner', 'https://untrusted.test', 'mobile');
    for (const origin of ['', 'http://example.test', 'https://example.test/redirect', 'https://user@example.test']) {
      process.env.QUANTMAIL_PUBLIC_ORIGIN = origin;
      expect(start).toThrowError(expect.objectContaining({ code: 'OAUTH_NOT_CONFIGURED', statusCode: 503 }));
    }
    process.env.QUANTMAIL_PUBLIC_ORIGIN = 'https://quantmail.in/';
    const { state, authUrl } = start();
    expect(new URL(authUrl).searchParams.get('redirect_uri')).toBe('https://quantmail.in/v1/accounts/oauth/google/callback');
    expect(mgr.callbackClient('google', state)).toBe('mobile');
    await expect(mgr.completeOAuth('google', '', state, true)).rejects.toMatchObject({ code: 'OAUTH_DENIED' });
    await expect(mgr.completeOAuth('google', 'ignored', state)).rejects.toMatchObject({ code: 'INVALID_OAUTH_STATE' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('expires and invalidates pending consent without contacting a provider', async () => {
    process.env.MICROSOFT_OAUTH_CLIENT_ID = 'configured';
    process.env.MICROSOFT_OAUTH_CLIENT_SECRET = 'configured';
    let now = 0;
    const fetchImpl = vi.fn<typeof fetch>();
    const mgr = new AccountOAuthManager({ fetchImpl, now: () => now });
    const start = () => mgr.startOAuth('microsoft', 'owner', 'https://quantmail.in');
    const first = start();
    now = 600_000;
    await expect(mgr.completeOAuth('microsoft', 'ignored', first.state)).rejects.toMatchObject({ code: 'INVALID_OAUTH_STATE' });
    const second = start();
    mgr.invalidate('owner', 'OUTLOOK_GRAPH');
    await expect(mgr.completeOAuth('microsoft', 'ignored', second.state)).rejects.toMatchObject({ code: 'INVALID_OAUTH_STATE' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('accepts consent until the 10-minute state TTL and rejects it from the TTL on', async () => {
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'configured';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'configured';
    let now = 1_000_000;
    const fetchImpl = vi.fn<typeof fetch>();
    const mgr = new AccountOAuthManager({ fetchImpl, now: () => now });
    const start = () => mgr.startOAuth('google', 'owner', 'https://quantmail.in');
    // A denial is only reported for a live state, so it proves the state was still valid.
    const early = start();
    now += 10 * 60_000 - 1;
    await expect(mgr.completeOAuth('google', '', early.state, true)).rejects.toMatchObject({ code: 'OAUTH_DENIED' });
    const late = start();
    now += 10 * 60_000;
    await expect(mgr.completeOAuth('google', '', late.state, true)).rejects.toMatchObject({ code: 'INVALID_OAUTH_STATE' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects state tokens bound to a different provider', async () => {
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'goog-cid';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'goog-csec';
    process.env.MICROSOFT_OAUTH_CLIENT_ID = 'ms-cid';
    process.env.MICROSOFT_OAUTH_CLIENT_SECRET = 'ms-csec';

    const mgr = new AccountOAuthManager();
    const started = mgr.startOAuth('google', 'usr_1', 'https://quantmail.in');
    await expect(mgr.completeOAuth('microsoft', 'code_xyz', started.state)).rejects.toMatchObject({
      code: 'INVALID_OAUTH_STATE',
    });
  });
});
