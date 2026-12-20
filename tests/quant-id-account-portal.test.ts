import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  getPortalRecoveryEmail,
  handleAccountPortalRequest,
  listPortalActivity,
  readAvatar,
  recordPortalActivity,
  renderAccountPortalPage,
  saveAvatar,
  setPortalRecoveryEmail,
  type AccountPortalDeps,
  type PortalAccount,
  type PortalActivity,
  type PortalGrant,
  type PortalPasskey,
  type PortalSession,
} from '../src/quant-id/account-portal.js';
import { generateTotp, TotpStore } from '../src/quant-id/totp.js';

const CSRF_SECRET = 'test-only-portal-csrf-secret-not-real-000001';
const TOTP_KEY_SECRET = 'test-only-portal-totp-key-secret-not-real-1';
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('test-png-payload-bytes'),
]);
const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('test-jpeg-payload')]);
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.from('test-webp')]);

function csrfFor(accountId: string): string {
  return createHmac('sha256', CSRF_SECRET).update(`csrf:${accountId}`).digest('base64url');
}

function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0] ?? '';
}
void cookiePair;

describe('avatar storage helpers', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'quantid-avatar-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('stores PNG, JPEG and WebP avatars by magic bytes and returns exact bytes with a bumping rev', () => {
    expect(readAvatar(dir, 'usr_a')).toBeNull();
    const png = saveAvatar(dir, 'usr_a', PNG_BYTES, 'image/png');
    expect(png.ok).toBe(true);
    if (!png.ok) throw new Error('save failed');
    expect(png.rev).toBeGreaterThan(0);
    const pngRead = readAvatar(dir, 'usr_a');
    expect(pngRead).not.toBeNull();
    expect(pngRead?.contentType).toBe('image/png');
    expect(pngRead?.rev).toBe(png.rev);
    expect(pngRead?.bytes.equals(PNG_BYTES)).toBe(true);

    const jpeg = saveAvatar(dir, 'usr_a', JPEG_BYTES, 'image/jpeg');
    expect(jpeg.ok).toBe(true);
    if (!jpeg.ok) throw new Error('save failed');
    expect(jpeg.rev).toBeGreaterThan(png.rev);
    expect(readAvatar(dir, 'usr_a')?.contentType).toBe('image/jpeg');
    expect(readAvatar(dir, 'usr_a')?.bytes.equals(JPEG_BYTES)).toBe(true);

    // A wrong declared type is ignored: magic bytes decide.
    const webp = saveAvatar(dir, 'usr_a', WEBP_BYTES, 'image/svg+xml');
    expect(webp.ok).toBe(true);
    expect(readAvatar(dir, 'usr_a')?.contentType).toBe('image/webp');
    expect(readAvatar(dir, 'usr_a')?.bytes.equals(WEBP_BYTES)).toBe(true);
  });

  it('rejects SVG, GIF, HTML, empty and oversized payloads', () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const gif = Buffer.from('GIF89a-not-allowed');
    const html = Buffer.from('<!doctype html><html><body>hi</body></html>');
    for (const bad of [svg, gif, html]) {
      const result = saveAvatar(dir, 'usr_bad', bad, 'image/png');
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('unreachable');
      expect(result.status).toBe(400);
    }
    const gifDeclared = saveAvatar(dir, 'usr_bad', gif, 'image/gif');
    expect(gifDeclared.ok).toBe(false);
    const empty = saveAvatar(dir, 'usr_bad', Buffer.alloc(0));
    expect(empty.ok).toBe(false);
    const tooBig = saveAvatar(dir, 'usr_bad', Buffer.concat([PNG_BYTES, Buffer.alloc(1024 * 1024)]));
    expect(tooBig.ok).toBe(false);
    if (tooBig.ok) throw new Error('unreachable');
    expect(tooBig.status).toBe(413);
    const exactlyOneMb = Buffer.concat([PNG_BYTES, Buffer.alloc(1024 * 1024 - PNG_BYTES.length)]);
    expect(exactlyOneMb.length).toBe(1024 * 1024);
    expect(saveAvatar(dir, 'usr_ok', exactlyOneMb).ok).toBe(true);
    expect(readAvatar(dir, 'usr_ok')?.bytes.length).toBe(1024 * 1024);
    expect(readAvatar(dir, '../escape')).toBeNull();
    expect(readAvatar(dir, 'usr_bad')).toBeNull();
  });
});

describe('portal activity and recovery email helpers', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'quantid-portal-helper-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('persists and clears the recovery email', () => {
    expect(getPortalRecoveryEmail(dir, 'usr_1')).toBeNull();
    setPortalRecoveryEmail(dir, 'usr_1', 'recovery@example.com');
    expect(getPortalRecoveryEmail(dir, 'usr_1')).toBe('recovery@example.com');
    expect(getPortalRecoveryEmail(dir, 'usr_2')).toBeNull();
    setPortalRecoveryEmail(dir, 'usr_1', 'second@example.com');
    expect(getPortalRecoveryEmail(dir, 'usr_1')).toBe('second@example.com');
    setPortalRecoveryEmail(dir, 'usr_1', null);
    expect(getPortalRecoveryEmail(dir, 'usr_1')).toBeNull();
    setPortalRecoveryEmail(dir, 'usr_1', 'temp@example.com');
    setPortalRecoveryEmail(dir, 'usr_1', '   ');
    expect(getPortalRecoveryEmail(dir, 'usr_1')).toBeNull();
  });

  it('records activity with IP and truncated user agent and returns only the last 20', () => {
    for (let i = 0; i < 25; i += 1) {
      const req = {
        headers: {
          'user-agent': `PortalUA-${i} ${'x'.repeat(500)}`,
          'x-forwarded-for': '203.0.113.1, 198.51.100.7',
        },
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as IncomingMessage;
      recordPortalActivity(dir, 'usr_log', `event-${i}`, req);
    }
    const all = listPortalActivity(dir, 'usr_log', 100);
    expect(all).toHaveLength(20);
    expect(all[0]?.event).toBe('event-24');
    expect(all[19]?.event).toBe('event-5');
    expect(all[0]?.ip).toBe('198.51.100.7');
    expect(all[0]?.userAgent?.startsWith('PortalUA-24')).toBe(true);
    expect(all[0]?.userAgent?.length).toBeLessThanOrEqual(300);
    expect(typeof all[0]?.at).toBe('number');

    const limited = listPortalActivity(dir, 'usr_log', 5);
    expect(limited.map((item) => item.event)).toEqual(['event-24', 'event-23', 'event-22', 'event-21', 'event-20']);
    expect(listPortalActivity(dir, 'usr_log', 0)).toHaveLength(1);
    expect(listPortalActivity(dir, 'usr_other')).toEqual([]);
  });
});

describe('account portal HTTP', () => {
  let dir: string;
  let totp: TotpStore;
  let clockMs: number;
  let server: Server;
  let base: string;
  let account: PortalAccount;
  let signedIn: boolean;
  let passkeys: PortalPasskey[];
  let sessions: PortalSession[];
  let grants: PortalGrant[];
  let externalActivity: PortalActivity[];
  let updateDisplayNameCalls: Array<{ accountId: string; displayName: string }>;
  let changePasswordCalls: Array<{ accountId: string; currentPassword: string; newPassword: string }>;
  let renamePasskeyCalls: Array<{ accountId: string; credentialId: string; name: string }>;
  let deletePasskeyCalls: Array<{ accountId: string; credentialId: string }>;
  let revokeSessionCalls: Array<{ accountId: string; sessionId: string }>;
  let revokeGrantCalls: Array<{ accountId: string; clientId: string }>;
  let signOutEverywhereCalls: number;
  let signOutEverywhereResult: number;
  let deps: AccountPortalDeps;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'quantid-portal-http-'));
    clockMs = 1_700_000_000_000;
    totp = new TotpStore({
      dbPath: join(dir, 'totp.sqlite'),
      keySecret: TOTP_KEY_SECRET,
      now: () => clockMs,
    });
    account = { id: 'usr_portal', email: 'alice@quantmail.in', handle: 'alice', displayName: 'Alice Baker' };
    signedIn = true;
    passkeys = [{ id: 'cred_1', name: 'Laptop', createdAt: 1_700_000_000_000, lastUsedAt: null }];
    sessions = [
      { id: 'sess_cur', label: 'Browser on Laptop', createdAt: 1_700_000_000_000, lastSeenAt: 1_700_000_100_000, kind: 'browser', current: true },
      { id: 'sess_app', label: 'QuantMail for iPhone', createdAt: 1_700_000_050_000, lastSeenAt: null, kind: 'app', current: false },
    ];
    grants = [
      {
        clientId: 'zing-web',
        clientName: 'Quant Zing',
        scopes: ['openid', 'zing.read'],
        resourceScopes: ['zing.read (https://zing.quantmail.in)'],
        grantedAt: 1_700_000_200_000,
      },
    ];
    externalActivity = [
      { at: 1_700_000_300_000, event: 'Signed in with password', ip: '203.0.113.5', userAgent: 'UnitTestBrowser/1.0' },
    ];
    updateDisplayNameCalls = [];
    changePasswordCalls = [];
    renamePasskeyCalls = [];
    deletePasskeyCalls = [];
    revokeSessionCalls = [];
    revokeGrantCalls = [];
    signOutEverywhereCalls = 0;
    signOutEverywhereResult = 2;
    base = '';

    deps = {
      issuerOrigin: 'https://id.quantmail.in',
      csrfSecret: CSRF_SECRET,
      dataDir: dir,
      totp,
      resolveAccount: () => (signedIn ? { ...account } : null),
      signInUrl: () => `${base}/login?return=%2Faccount`,
      updateDisplayName(accountId, displayName) {
        updateDisplayNameCalls.push({ accountId, displayName });
        if (displayName === 'rejected') return { ok: false, message: 'Not allowed' };
        account.displayName = displayName;
        return { ok: true };
      },
      async changePassword(accountId, currentPassword, newPassword) {
        changePasswordCalls.push({ accountId, currentPassword, newPassword });
        if (currentPassword !== 'old-pass-1234') return { ok: false, message: 'Wrong current password' };
        return { ok: true };
      },
      listPasskeys: () => passkeys.map((item) => ({ ...item })),
      renamePasskey(accountId, credentialId, name) {
        renamePasskeyCalls.push({ accountId, credentialId, name });
        const target = passkeys.find((item) => item.id === credentialId);
        if (!target) return false;
        target.name = name;
        return true;
      },
      deletePasskey(accountId, credentialId) {
        deletePasskeyCalls.push({ accountId, credentialId });
        const before = passkeys.length;
        passkeys = passkeys.filter((item) => item.id !== credentialId);
        return passkeys.length !== before;
      },
      listActivity: () => externalActivity.map((item) => ({ ...item })),
      listSessions: () => sessions.map((item) => ({ ...item })),
      revokeSession(accountId, sessionId) {
        revokeSessionCalls.push({ accountId, sessionId });
        const before = sessions.length;
        sessions = sessions.filter((item) => item.id !== sessionId);
        return sessions.length !== before;
      },
      async signOutEverywhere() {
        signOutEverywhereCalls += 1;
        return { revoked: signOutEverywhereResult };
      },
      listGrants: () => grants.map((item) => ({ ...item, scopes: [...item.scopes], resourceScopes: item.resourceScopes ? [...item.resourceScopes] : undefined })),
      async revokeGrant(accountId, clientId) {
        revokeGrantCalls.push({ accountId, clientId });
        const before = grants.length;
        grants = grants.filter((item) => item.clientId !== clientId);
        return grants.length !== before;
      },
    };

    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const parsed = new URL(req.url ?? '/', 'http://localhost');
      handleAccountPortalRequest(req, res, parsed.pathname, deps)
        .then((handled) => {
          if (!handled && !res.headersSent) {
            res.statusCode = 418;
            res.setHeader('Content-Type', 'text/plain');
            res.end('unhandled');
          }
        })
        .catch(() => {
          if (!res.headersSent) {
            res.statusCode = 500;
            res.end('error');
          }
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('server address unavailable');
    base = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    totp.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const csrf = () => csrfFor(account.id);

  const postForm = (
    action: string,
    fields: Record<string, string>,
    options: { headers?: Record<string, string>; origin?: string | null } = {},
  ): Promise<Response> => {
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      ...(options.headers ?? {}),
    };
    if (options.origin !== null) headers['origin'] = options.origin ?? base;
    return fetch(`${base}${action}`, {
      method: 'POST',
      redirect: 'manual',
      headers,
      body: new URLSearchParams(fields).toString(),
    });
  };

  const uploadAvatar = (
    bytes: Buffer,
    contentType: string,
    csrfValue: string | null,
    options: { origin?: string; filename?: string } = {},
  ): Promise<Response> => {
    const form = new FormData();
    if (csrfValue !== null) form.set('csrf', csrfValue);
    form.set('avatar', new Blob([new Uint8Array(bytes)], { type: contentType }), options.filename ?? 'avatar.bin');
    return fetch(`${base}/oidc/account/api/avatar`, {
      method: 'POST',
      redirect: 'manual',
      headers: { origin: options.origin ?? base },
      body: form,
    });
  };

  const get = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${base}${path}`, { redirect: 'manual', ...init });

  const extractRecoveryCodes = (html: string): string[] => {
    const marker = html.indexOf('data-portal="recovery-codes"');
    expect(marker).toBeGreaterThanOrEqual(0);
    const panel = html.slice(marker);
    return [...panel.matchAll(/<li><code>([A-Z2-9]{4}-[A-Z2-9]{4})<\/code><\/li>/g)].map((match) => match[1] ?? '');
  };

  it('redirects unauthenticated GET /account to sign-in and returns false for unknown paths', async () => {
    signedIn = false;
    const res = await get('/account');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`${base}/login?return=%2Faccount`);
    expect(res.headers.get('cache-control')).toBe('no-store');

    const tabRes = await get('/account/?tab=security');
    expect(tabRes.status).toBe(303);
    expect(tabRes.headers.get('location')).toBe(`${base}/login?return=%2Faccount`);

    signedIn = true;
    const unknown = await get('/not-the-portal');
    expect(unknown.status).toBe(418);
    expect(await unknown.text()).toBe('unhandled');

    const apiUnknown = await postForm('/oidc/account/api/does-not-exist', { csrf: csrf() });
    expect(apiUnknown.status).toBe(404);
  });

  it('renders all four tabs with CSP-clean HTML and safe notice/error codes', async () => {
    const profile = await get('/account');
    expect(profile.status).toBe(200);
    expect(profile.headers.get('content-type')).toContain('text/html; charset=utf-8');
    expect(profile.headers.get('cache-control')).toBe('no-store');
    expect(profile.headers.get('x-content-type-options')).toBe('nosniff');
    expect(profile.headers.get('x-frame-options')).toBe('DENY');
    const csp = profile.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).not.toContain('script-src');
    const profileHtml = await profile.text();
    expect(profileHtml).toContain('data-quantid="account-portal"');
    expect(profileHtml).toContain('<title>Profile · QuantID</title>');
    expect(profileHtml).toContain('Alice Baker');
    expect(profileHtml).toContain('alice@quantmail.in');
    expect(profileHtml).toContain('@alice');
    expect(profileHtml).toContain('enctype="multipart/form-data"');
    expect(profileHtml).toContain('name="avatar"');
    expect(profileHtml).toContain('name="displayName"');
    expect(profileHtml).toContain('name="recoveryEmail"');
    expect(profileHtml).toContain('Remove photo');
    expect(profileHtml).toContain('href="/favicon.ico"');
    expect(profileHtml).toContain('href="/icon.svg"');
    expect(profileHtml).toContain('href="/apple-touch-icon.png"');
    expect(profileHtml).not.toContain('<script');

    const security = await get('/account?tab=security');
    expect(security.status).toBe(200);
    const securityHtml = await security.text();
    expect(securityHtml).toContain('data-portal-panel="security"');
    expect(securityHtml).toContain('Passkeys');
    expect(securityHtml).toContain('Laptop');
    expect(securityHtml).toContain('Rename');
    expect(securityHtml).toContain('Delete');
    expect(securityHtml).toContain('Authenticator two-factor authentication');
    expect(securityHtml).toContain('Set up authenticator');
    expect(securityHtml).toContain('Confirm enrollment code');
    expect(securityHtml).toContain('Change password');
    expect(securityHtml).toContain('Recent security activity');
    expect(securityHtml).toContain('Signed in with password');
    expect(securityHtml).toContain('203.0.113.5');
    expect(securityHtml).toContain('UnitTestBrowser/1.0');
    expect(securityHtml).toContain('name="currentPassword"');
    expect(securityHtml).toContain('name="newPassword"');
    expect(securityHtml).toContain('name="confirmPassword"');
    expect(securityHtml).not.toContain('<script');

    const devices = await get('/account?tab=devices');
    expect(devices.status).toBe(200);
    const devicesHtml = await devices.text();
    expect(devicesHtml).toContain('Devices &amp; Sessions');
    expect(devicesHtml).toContain('Browser on Laptop');
    expect(devicesHtml).toContain('QuantMail for iPhone');
    expect(devicesHtml).toContain('Current device');
    expect(devicesHtml).toContain('Sign out everywhere');
    expect(devicesHtml).toContain('/oidc/account/api/sessions/sess_cur/revoke');
    expect(devicesHtml).toContain('/oidc/account/api/sessions/sess_app/revoke');
    expect(devicesHtml).not.toContain('<script');

    const apps = await get('/account?tab=apps');
    expect(apps.status).toBe(200);
    const appsHtml = await apps.text();
    expect(appsHtml).toContain('Connected Apps');
    expect(appsHtml).toContain('Quant Zing');
    expect(appsHtml).toContain('zing-web');
    expect(appsHtml).toContain('openid');
    expect(appsHtml).toContain('zing.read');
    expect(appsHtml).toContain('Revoke Access');
    expect(appsHtml).toContain('/oidc/account/api/grants/zing-web/revoke');
    expect(appsHtml).not.toContain('<script');

    const fallbackTab = await get('/account?tab=bogus');
    expect(fallbackTab.status).toBe(200);
    expect(await fallbackTab.text()).toContain('data-portal-tab-active="profile"');

    const noticed = await get('/account?tab=profile&notice=profile_saved');
    expect(noticed.status).toBe(200);
    expect(await noticed.text()).toContain('Profile updated.');

    const errored = await get('/account?tab=security&error=csrf');
    expect(errored.status).toBe(200);
    expect(await errored.text()).toContain('Your request could not be verified.');

    const hostile = await get(`/account?tab=profile&notice=${encodeURIComponent('<script>alert(1)</script>')}`);
    expect(hostile.status).toBe(200);
    const hostileHtml = await hostile.text();
    expect(hostileHtml).not.toContain('<script');
    expect(hostileHtml).not.toContain('alert(1)');
    expect(hostileHtml).not.toContain('data-portal-notice');

    // HEAD returns headers and no body.
    const head = await get('/account', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  it('enforces CSRF, Origin and header-based CSRF on API posts', async () => {
    // Missing CSRF.
    const missing = await postForm('/oidc/account/api/profile', { displayName: 'Nope' });
    expect(missing.status).toBe(403);
    expect(updateDisplayNameCalls).toHaveLength(0);

    // Wrong CSRF.
    const wrong = await postForm('/oidc/account/api/profile', { displayName: 'Nope', csrf: 'wrong-token' });
    expect(wrong.status).toBe(403);
    expect(updateDisplayNameCalls).toHaveLength(0);

    // Cross-origin Origin header with a valid CSRF token.
    const crossOrigin = await postForm(
      '/oidc/account/api/profile',
      { displayName: 'Nope', csrf: csrf() },
      { origin: 'https://evil.test' },
    );
    expect(crossOrigin.status).toBe(403);
    expect(updateDisplayNameCalls).toHaveLength(0);

    // Valid CSRF in the form field.
    const ok = await postForm('/oidc/account/api/profile', { csrf: csrf(), displayName: 'Alice Updated' });
    expect(ok.status).toBe(303);
    expect(ok.headers.get('location')).toBe('/account?tab=profile&notice=profile_saved');
    expect(account.displayName).toBe('Alice Updated');
    expect(updateDisplayNameCalls.at(-1)).toEqual({ accountId: account.id, displayName: 'Alice Updated' });

    // Valid CSRF in the x-quantid-csrf header (no form field).
    const headerOk = await postForm(
      '/oidc/account/api/profile',
      { displayName: 'Header Updated' },
      { headers: { 'x-quantid-csrf': csrf() } },
    );
    expect(headerOk.status).toBe(303);
    expect(account.displayName).toBe('Header Updated');

    // Empty display name is rejected.
    const empty = await postForm('/oidc/account/api/profile', { csrf: csrf(), displayName: '   ' });
    expect(empty.status).toBe(303);
    expect(empty.headers.get('location')).toBe('/account?tab=profile&error=display_name');

    // Dependency rejection maps to a whitelisted error code.
    const rejected = await postForm('/oidc/account/api/profile', { csrf: csrf(), displayName: 'rejected' });
    expect(rejected.status).toBe(303);
    expect(rejected.headers.get('location')).toBe('/account?tab=profile&error=display_name');

    // Unauthenticated POST redirects to sign-in.
    signedIn = false;
    const unauth = await postForm('/oidc/account/api/profile', { csrf: csrf(), displayName: 'Anon' });
    expect(unauth.status).toBe(303);
    expect(unauth.headers.get('location')).toBe(`${base}/login?return=%2Faccount`);
    signedIn = true;
  });

  it('updates the recovery email, validates it and changes the password', async () => {
    const save = await postForm('/oidc/account/api/profile', { csrf: csrf(), recoveryEmail: 'recovery@example.com' });
    expect(save.status).toBe(303);
    expect(save.headers.get('location')).toBe('/account?tab=profile&notice=profile_saved');
    expect(getPortalRecoveryEmail(dir, account.id)).toBe('recovery@example.com');
    const shown = await get('/account?tab=profile');
    expect(await shown.text()).toContain('recovery@example.com');

    const invalid = await postForm('/oidc/account/api/profile', { csrf: csrf(), recoveryEmail: 'not-an-email' });
    expect(invalid.status).toBe(303);
    expect(invalid.headers.get('location')).toBe('/account?tab=profile&error=recovery_email');
    expect(getPortalRecoveryEmail(dir, account.id)).toBe('recovery@example.com');

    const cleared = await postForm('/oidc/account/api/profile', { csrf: csrf(), recoveryEmail: '' });
    expect(cleared.status).toBe(303);
    expect(getPortalRecoveryEmail(dir, account.id)).toBeNull();

    const mismatch = await postForm('/oidc/account/api/password', {
      csrf: csrf(),
      currentPassword: 'old-pass-1234',
      newPassword: 'new-pass-5678',
      confirmPassword: 'new-pass-9999',
    });
    expect(mismatch.status).toBe(303);
    expect(mismatch.headers.get('location')).toBe('/account?tab=security&error=password_mismatch');
    expect(changePasswordCalls).toHaveLength(0);

    const wrongCurrent = await postForm('/oidc/account/api/password', {
      csrf: csrf(),
      currentPassword: 'wrong-current',
      newPassword: 'new-pass-5678',
      confirmPassword: 'new-pass-5678',
    });
    expect(wrongCurrent.status).toBe(303);
    expect(wrongCurrent.headers.get('location')).toBe('/account?tab=security&error=password_failed');
    expect(changePasswordCalls).toHaveLength(1);

    const changed = await postForm('/oidc/account/api/password', {
      csrf: csrf(),
      currentPassword: 'old-pass-1234',
      newPassword: 'new-pass-5678',
      confirmPassword: 'new-pass-5678',
    });
    expect(changed.status).toBe(303);
    expect(changed.headers.get('location')).toBe('/account?tab=security&notice=password_changed');
    expect(changePasswordCalls.at(-1)).toEqual({
      accountId: account.id,
      currentPassword: 'old-pass-1234',
      newPassword: 'new-pass-5678',
    });
    const portalActivity = listPortalActivity(dir, account.id);
    expect(portalActivity.some((item) => item.event === 'Password changed')).toBe(true);
  });

  it('uploads, serves, validates and removes avatars', async () => {
    const upload = await uploadAvatar(PNG_BYTES, 'image/png', csrf());
    expect(upload.status).toBe(303);
    expect(upload.headers.get('location')).toBe('/account?tab=profile&notice=avatar_saved');
    const stored = readAvatar(dir, account.id);
    expect(stored?.bytes.equals(PNG_BYTES)).toBe(true);
    expect(stored?.contentType).toBe('image/png');

    const profileHtml = await (await get('/account?tab=profile')).text();
    expect(profileHtml).toContain(`src="/oidc/avatar/${account.id}?v=${stored?.rev}`);

    const avatarRes = await get(`/oidc/avatar/${account.id}`);
    expect(avatarRes.status).toBe(200);
    expect(avatarRes.headers.get('content-type')).toBe('image/png');
    expect(avatarRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(avatarRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(avatarRes.headers.get('content-length')).toBe(String(PNG_BYTES.length));
    expect(Buffer.from(await avatarRes.arrayBuffer()).equals(PNG_BYTES)).toBe(true);

    const headAvatar = await get(`/oidc/avatar/${account.id}`, { method: 'HEAD' });
    expect(headAvatar.status).toBe(200);
    expect(headAvatar.headers.get('content-type')).toBe('image/png');
    expect(headAvatar.headers.get('content-length')).toBe(String(PNG_BYTES.length));
    expect((await headAvatar.arrayBuffer()).byteLength).toBe(0);

    const wrongMethod = await get(`/oidc/avatar/${account.id}`, { method: 'POST' });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('GET, HEAD');

    expect((await get('/oidc/avatar/nobody')).status).toBe(404);
    expect((await get('/oidc/avatar/bad!sub')).status).toBe(404);

    // Missing CSRF on multipart upload is rejected.
    const noCsrf = await uploadAvatar(PNG_BYTES, 'image/png', null);
    expect(noCsrf.status).toBe(403);

    // Magic-byte rejection (SVG, GIF, HTML).
    const svg = await uploadAvatar(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'image/svg+xml', csrf());
    expect(svg.status).toBe(303);
    expect(svg.headers.get('location')).toBe('/account?tab=profile&error=avatar_invalid');
    const gif = await uploadAvatar(Buffer.from('GIF89a-bad'), 'image/gif', csrf());
    expect(gif.headers.get('location')).toBe('/account?tab=profile&error=avatar_invalid');
    const html = await uploadAvatar(Buffer.from('<html>not an image</html>'), 'image/png', csrf());
    expect(html.headers.get('location')).toBe('/account?tab=profile&error=avatar_invalid');

    // Oversized upload (1 MiB + 1 byte).
    const oversized = Buffer.concat([PNG_BYTES, Buffer.alloc(1024 * 1024)]);
    const tooBig = await uploadAvatar(oversized, 'image/png', csrf());
    expect(tooBig.status).toBe(303);
    expect(tooBig.headers.get('location')).toBe('/account?tab=profile&error=avatar_too_large');
    // The previous valid avatar is untouched.
    expect(readAvatar(dir, account.id)?.bytes.equals(PNG_BYTES)).toBe(true);

    // Remove avatar.
    const removed = await postForm('/oidc/account/api/avatar/remove', { csrf: csrf() });
    expect(removed.status).toBe(303);
    expect(removed.headers.get('location')).toBe('/account?tab=profile&notice=avatar_removed');
    expect(readAvatar(dir, account.id)).toBeNull();
    expect((await get(`/oidc/avatar/${account.id}`)).status).toBe(404);
  });

  it('runs the authenticator setup, one-time recovery codes, regeneration and disable flow', async () => {
    signOutEverywhereResult = 0;
    void signOutEverywhereResult;

    // Begin enrollment returns a 200 setup page with QR SVG, manual secret and confirm form.
    const begin = await postForm('/oidc/account/api/totp/begin', { csrf: csrf() });
    expect(begin.status).toBe(200);
    const beginHtml = await begin.text();
    expect(beginHtml).toContain('data-portal="totp-setup"');
    expect(beginHtml).toContain('aria-label="QR code for QuantID authenticator enrollment"');
    expect(beginHtml).toContain('/oidc/account/api/totp/confirm');
    const secretMatch = /data-portal="totp-secret">([A-Z2-7]+)</.exec(beginHtml);
    expect(secretMatch?.[1]).toBeTruthy();
    const secret = secretMatch?.[1] ?? '';
    expect(totp.isEnabled(account.id)).toBe(false);

    // Wrong confirm code re-renders with 401 and does not enable.
    const goodCode = generateTotp(secret, { nowMs: clockMs });
    const wrongCode = goodCode === '000000' ? '111111' : '000000';
    const wrongConfirm = await postForm('/oidc/account/api/totp/confirm', { csrf: csrf(), code: wrongCode });
    expect(wrongConfirm.status).toBe(401);
    const wrongHtml = await wrongConfirm.text();
    expect(wrongHtml).toContain('role="alert"');
    expect(totp.isEnabled(account.id)).toBe(false);

    // Valid confirm returns the recovery codes once.
    const confirm = await postForm('/oidc/account/api/totp/confirm', { csrf: csrf(), code: goodCode });
    expect(confirm.status).toBe(200);
    const confirmHtml = await confirm.text();
    expect(totp.isEnabled(account.id)).toBe(true);
    expect(totp.remainingRecoveryCodes(account.id)).toBe(10);
    const codes1 = extractRecoveryCodes(confirmHtml);
    expect(codes1).toHaveLength(10);
    expect(new Set(codes1).size).toBe(10);
    for (const code of codes1) expect(confirmHtml).toContain(code);

    // The codes are not shown again on subsequent page loads.
    const securityAfter = await (await get('/account?tab=security')).text();
    expect(securityAfter).toContain('Enabled');
    expect(securityAfter).toContain('of 10 recovery codes remaining');
    for (const code of codes1) expect(securityAfter).not.toContain(code);

    // Cannot start a new enrollment while enabled.
    const beginAgain = await postForm('/oidc/account/api/totp/begin', { csrf: csrf() });
    expect(beginAgain.status).toBe(303);
    expect(beginAgain.headers.get('location')).toBe('/account?tab=security&error=totp_already_enabled');

    // Regenerate recovery codes: 200 one-time page, old codes invalid.
    const regenerated = await postForm('/oidc/account/api/totp/recovery-codes', { csrf: csrf() });
    expect(regenerated.status).toBe(200);
    const regeneratedHtml = await regenerated.text();
    const codes2 = extractRecoveryCodes(regeneratedHtml);
    expect(codes2).toHaveLength(10);
    expect(codes2.some((code) => codes1.includes(code))).toBe(false);
    expect(totp.verifyRecoveryCode(account.id, codes1[0] ?? '')).toBe(false);
    expect(totp.verifyRecoveryCode(account.id, codes2[0] ?? '')).toBe(true);
    expect(totp.remainingRecoveryCodes(account.id)).toBe(9);

    // Disable requires a valid authenticator or recovery code.
    const disableWrong = await postForm('/oidc/account/api/totp/disable', { csrf: csrf(), code: wrongCode });
    expect(disableWrong.status).toBe(303);
    expect(disableWrong.headers.get('location')).toBe('/account?tab=security&error=totp_invalid');
    expect(totp.isEnabled(account.id)).toBe(true);

    const disableOk = await postForm('/oidc/account/api/totp/disable', { csrf: csrf(), code: codes2[1] ?? '' });
    expect(disableOk.status).toBe(303);
    expect(disableOk.headers.get('location')).toBe('/account?tab=security&notice=totp_disabled');
    expect(totp.isEnabled(account.id)).toBe(false);
    expect(totp.remainingRecoveryCodes(account.id)).toBe(0);

    // Regenerating while disabled is refused.
    const regenDisabled = await postForm('/oidc/account/api/totp/recovery-codes', { csrf: csrf() });
    expect(regenDisabled.status).toBe(303);
    expect(regenDisabled.headers.get('location')).toBe('/account?tab=security&error=totp_not_enabled');

    // Confirming without a pending enrollment is a 400 re-render.
    const noPending = await postForm('/oidc/account/api/totp/confirm', { csrf: csrf(), code: goodCode });
    expect(noPending.status).toBe(400);
    expect(await noPending.text()).toContain('Authenticator setup has not been started');

    // Disabling with a current authenticator code also works.
    clockMs += 30_000;
    const begin2 = await postForm('/oidc/account/api/totp/begin', { csrf: csrf() });
    const secret2 = /data-portal="totp-secret">([A-Z2-7]+)</.exec(await begin2.text())?.[1] ?? '';
    const confirm2 = await postForm('/oidc/account/api/totp/confirm', {
      csrf: csrf(),
      code: generateTotp(secret2, { nowMs: clockMs }),
    });
    expect(confirm2.status).toBe(200);
    clockMs += 30_000;
    const disableWithTotp = await postForm('/oidc/account/api/totp/disable', {
      csrf: csrf(),
      code: generateTotp(secret2, { nowMs: clockMs }),
    });
    expect(disableWithTotp.headers.get('location')).toBe('/account?tab=security&notice=totp_disabled');
    expect(totp.isEnabled(account.id)).toBe(false);
  });

  it('renames and deletes passkeys', async () => {
    const renamed = await postForm('/oidc/account/api/passkeys/cred_1/rename', { csrf: csrf(), name: 'Work laptop' });
    expect(renamed.status).toBe(303);
    expect(renamed.headers.get('location')).toBe('/account?tab=security&notice=passkey_renamed');
    expect(passkeys[0]?.name).toBe('Work laptop');
    expect(renamePasskeyCalls.at(-1)).toEqual({ accountId: account.id, credentialId: 'cred_1', name: 'Work laptop' });

    const emptyName = await postForm('/oidc/account/api/passkeys/cred_1/rename', { csrf: csrf(), name: '   ' });
    expect(emptyName.headers.get('location')).toBe('/account?tab=security&error=passkey_name');

    const missing = await postForm('/oidc/account/api/passkeys/cred_missing/rename', { csrf: csrf(), name: 'X' });
    expect(missing.headers.get('location')).toBe('/account?tab=security&error=passkey_not_found');

    const deleted = await postForm('/oidc/account/api/passkeys/cred_1/delete', { csrf: csrf() });
    expect(deleted.status).toBe(303);
    expect(deleted.headers.get('location')).toBe('/account?tab=security&notice=passkey_deleted');
    expect(passkeys).toHaveLength(0);
    expect(deletePasskeyCalls.at(-1)).toEqual({ accountId: account.id, credentialId: 'cred_1' });

    const deleteMissing = await postForm('/oidc/account/api/passkeys/cred_1/delete', { csrf: csrf() });
    expect(deleteMissing.headers.get('location')).toBe('/account?tab=security&error=passkey_not_found');
  });

  it('revokes sessions, signs out everywhere and revokes connected apps', async () => {
    const revokeOne = await postForm('/oidc/account/api/sessions/sess_app/revoke', { csrf: csrf() });
    expect(revokeOne.status).toBe(303);
    expect(revokeOne.headers.get('location')).toBe('/account?tab=devices&notice=session_revoked');
    expect(sessions.map((item) => item.id)).toEqual(['sess_cur']);
    expect(revokeSessionCalls.at(-1)).toEqual({ accountId: account.id, sessionId: 'sess_app' });

    const revokeMissing = await postForm('/oidc/account/api/sessions/sess_app/revoke', { csrf: csrf() });
    expect(revokeMissing.headers.get('location')).toBe('/account?tab=devices&error=session_not_found');

    const everywhere = await postForm('/oidc/account/api/sessions/sign-out-everywhere', { csrf: csrf() });
    expect(everywhere.status).toBe(303);
    expect(everywhere.headers.get('location')).toBe('/account?tab=devices&notice=signed_out_everywhere');
    expect(signOutEverywhereCalls).toBe(1);
    const activity = listPortalActivity(dir, account.id);
    expect(activity[0]?.event).toContain('Signed out everywhere');
    expect(activity[0]?.event).toContain('2 sessions revoked');

    const revokeGrant = await postForm('/oidc/account/api/grants/zing-web/revoke', { csrf: csrf() });
    expect(revokeGrant.status).toBe(303);
    expect(revokeGrant.headers.get('location')).toBe('/account?tab=apps&notice=grant_revoked');
    expect(grants).toHaveLength(0);
    expect(revokeGrantCalls.at(-1)).toEqual({ accountId: account.id, clientId: 'zing-web' });

    const revokeGrantMissing = await postForm('/oidc/account/api/grants/zing-web/revoke', { csrf: csrf() });
    expect(revokeGrantMissing.headers.get('location')).toBe('/account?tab=apps&error=grant_not_found');
    expect(revokeGrantCalls).toHaveLength(2);

    const rendered = await (await get('/account?tab=security')).text();
    expect(rendered).toContain('Signed out everywhere (2 sessions revoked)');
  });

  it('merges dependency and portal activity and caps the rendered list at 20', async () => {
    externalActivity = Array.from({ length: 25 }, (_, i) => ({
      at: 1_700_000_000_000 + i * 1000,
      event: `External event ${i}`,
      ip: '203.0.113.9',
      userAgent: 'ExternalUA/1.0',
    }));
    for (let i = 0; i < 10; i += 1) {
      recordPortalActivity(dir, account.id, `Portal event ${i}`);
    }
    const html = await (await get('/account?tab=security')).text();
    const items = html.match(/class="activity-item"/g) ?? [];
    expect(items).toHaveLength(20);
    // Newest portal entries appear; only the newest 20 overall are rendered.
    expect(html).toContain('Portal event 9');
    expect(html).toContain('External event 24');
    expect(html).not.toContain('External event 0<');
  });

  it('renders directly via renderAccountPortalPage with escaped dynamic values', () => {
    const hostileAccount: PortalAccount = {
      id: 'usr_x',
      email: 'x@example.com',
      handle: 'x',
      displayName: '<img src=x onerror=alert(1)>',
    };
    const html = renderAccountPortalPage({
      account: hostileAccount,
      tab: 'profile',
      deps: { ...deps, resolveAccount: () => hostileAccount },
      csrfToken: 'csrf-token-value',
      avatarRev: 0,
      notice: '<script>alert(2)</script>',
    });
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&#60;img src=x onerror=alert(1)&#62;');
    expect(html).toContain('&#60;script&#62;alert(2)&#60;/script&#62;');
    expect(html).toContain('name="csrf" value="csrf-token-value"');
    expect(html).toContain('min-height:44px');
    expect(html).toContain('<title>Profile · QuantID</title>');
  });
});
