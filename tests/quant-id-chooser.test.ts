import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  canonicalQuantMailAddress,
  FRESH_LOGIN_SKIP_CHOOSER_WINDOW_MS,
  markAccountSignedOut,
  QID_ACCOUNTS_COOKIE,
  readAccountsCookie,
  removeRememberedAccount,
  renderAccountChooserPage,
  shouldSkipSingleAccountChooser,
  upsertRememberedAccount,
  writeAccountsCookie,
  type RememberedAccount,
} from '../src/quant-id/chooser.js';

const SECRET = 'test-only-chooser-signing-secret-0000000001';
const OTHER_SECRET = 'test-only-chooser-signing-secret-0000000002';

function account(sub: string, overrides: Partial<RememberedAccount> = {}): RememberedAccount {
  return {
    sub,
    email: `${sub}@example.com`,
    name: `User ${sub}`,
    active: true,
    ...overrides,
  };
}

function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0] ?? '';
}

describe('account cookie', () => {
  it('writes a __Host cookie with the required attributes and no Domain', () => {
    expect(QID_ACCOUNTS_COOKIE).toBe('__Host-qid_accounts');
    const accounts = [account('alice', { name: 'Alice Baker', handle: 'alice', avatarRev: 3 })];
    const header = writeAccountsCookie(accounts, SECRET);
    expect(header.startsWith('__Host-qid_accounts=')).toBe(true);
    expect(header).toContain('HttpOnly');
    expect(header).toContain('Secure');
    expect(header).toContain('SameSite=Lax');
    expect(header).toContain('Path=/');
    expect(header).toContain('Max-Age=2592000');
    expect(header).not.toMatch(/Domain=/i);

    const custom = writeAccountsCookie(accounts, SECRET, { maxAgeSeconds: 60 });
    expect(custom).toContain('Max-Age=60');
  });

  it('round-trips signed accounts and reads the cookie from a Cookie header', () => {
    const accounts = [
      account('usr_a', { name: 'Alice Baker', handle: 'alice', avatarRev: 2, lastUsedAt: 1700000000000 }),
      account('usr_b', { name: 'Bob', active: false, lastUsedAt: 1699999999999 }),
    ];
    const setCookie = writeAccountsCookie(accounts, SECRET);
    const pair = cookiePair(setCookie);
    expect(readAccountsCookie(`${pair}`, SECRET)).toEqual(accounts);
    expect(readAccountsCookie(`theme=dark; ${pair}; other=1`, SECRET)).toEqual(accounts);
    expect(readAccountsCookie(undefined, SECRET)).toEqual([]);
    expect(readAccountsCookie('', SECRET)).toEqual([]);
    expect(readAccountsCookie('unrelated=value', SECRET)).toEqual([]);
  });

  it('rejects tampered, malformed, oversized and wrong-key cookies', () => {
    const setCookie = writeAccountsCookie([account('usr_a')], SECRET);
    const pair = cookiePair(setCookie);
    const value = pair.slice(pair.indexOf('=') + 1);
    const [payload, signature] = value.split('.');
    expect(payload).toBeTruthy();
    expect(signature).toBeTruthy();

    // Tamper the payload: turn the JSON into a different account.
    const forgedPayload = Buffer.from(JSON.stringify([account('evil')]), 'utf8').toString('base64url');
    expect(readAccountsCookie(`${QID_ACCOUNTS_COOKIE}=${forgedPayload}.${signature}`, SECRET)).toEqual([]);
    // Tamper the signature.
    const flipped = `${(signature ?? '').slice(0, -1)}${(signature ?? '').endsWith('A') ? 'B' : 'A'}`;
    expect(readAccountsCookie(`${QID_ACCOUNTS_COOKIE}=${payload}.${flipped}`, SECRET)).toEqual([]);
    // Wrong signing secret.
    expect(readAccountsCookie(`${QID_ACCOUNTS_COOKIE}=${value}`, OTHER_SECRET)).toEqual([]);
    // Malformed shapes.
    for (const bad of ['abc', 'a.b.c', '.', 'x.', '.y', 'a.b', '!!!.???', pair.replace('=', '')]) {
      expect(readAccountsCookie(`${QID_ACCOUNTS_COOKIE}=${bad}`, SECRET)).toEqual([]);
    }
    // Oversized cookie value.
    expect(readAccountsCookie(`${QID_ACCOUNTS_COOKIE}=${'a'.repeat(9000)}.${'b'.repeat(43)}`, SECRET)).toEqual([]);
    // Signed payloads with >10 accounts are rejected as malformed.
    const eleven = Array.from({ length: 11 }, (_, i) => account(`usr_${i}`));
    const payloadPart = Buffer.from(JSON.stringify(eleven), 'utf8').toString('base64url');
    // Re-sign a payload with >10 accounts directly.
    const sig = createHmac('sha256', SECRET).update(payloadPart).digest('base64url');
    expect(readAccountsCookie(`${QID_ACCOUNTS_COOKIE}=${payloadPart}.${sig}`, SECRET)).toEqual([]);
    // Signed payload with an invalid entry is rejected.
    const badPayload = Buffer.from(JSON.stringify([{ sub: 'a', email: '', name: 'x', active: true }]), 'utf8').toString('base64url');
    const badSig = createHmac('sha256', SECRET).update(badPayload).digest('base64url');
    expect(readAccountsCookie(`${QID_ACCOUNTS_COOKIE}=${badPayload}.${badSig}`, SECRET)).toEqual([]);
  });

  it('caps cookies at 10 accounts', () => {
    const twelve = Array.from({ length: 12 }, (_, i) => account(`usr_${i}`));
    const setCookie = writeAccountsCookie(twelve, SECRET);
    const parsed = readAccountsCookie(cookiePair(setCookie), SECRET);
    expect(parsed).toHaveLength(10);
    expect(parsed.map((entry) => entry.sub)).toEqual(Array.from({ length: 10 }, (_, i) => `usr_${i}`));
  });
});

describe('remembered account list operations', () => {
  it('upserts by sub, moves the account to the front and caps at 10', () => {
    let accounts: RememberedAccount[] = [];
    for (let i = 0; i < 10; i += 1) {
      accounts = upsertRememberedAccount(accounts, { sub: `usr_${i}`, email: `usr_${i}@example.com`, name: `User ${i}` });
    }
    expect(accounts).toHaveLength(10);
    expect(accounts[0]?.sub).toBe('usr_9');
    expect(typeof accounts[0]?.lastUsedAt).toBe('number');
    expect(accounts[0]?.active).toBe(true);

    // Re-upserting an existing account dedupes it and moves it to the front.
    accounts = upsertRememberedAccount(accounts, {
      sub: 'usr_3',
      email: 'usr_3@example.com',
      name: 'Updated Name',
      handle: 'three',
    });
    expect(accounts).toHaveLength(10);
    expect(accounts[0]?.sub).toBe('usr_3');
    expect(accounts[0]?.name).toBe('Updated Name');
    expect(accounts[0]?.handle).toBe('three');
    expect(accounts.filter((entry) => entry.sub === 'usr_3')).toHaveLength(1);

    // A new account pushes the oldest out of the cap.
    accounts = upsertRememberedAccount(accounts, { sub: 'usr_new', email: 'new@example.com', name: 'New' }, false);
    expect(accounts).toHaveLength(10);
    expect(accounts[0]?.sub).toBe('usr_new');
    expect(accounts[0]?.active).toBe(false);
  });

  it('marks accounts signed out and removes them without touching others', () => {
    const accounts: RememberedAccount[] = [
      account('usr_a', { active: true }),
      account('usr_b', { active: true }),
      account('usr_c', { active: false }),
    ];
    const signedOut = markAccountSignedOut(accounts, 'usr_b');
    expect(signedOut.find((entry) => entry.sub === 'usr_b')?.active).toBe(false);
    expect(signedOut.find((entry) => entry.sub === 'usr_a')?.active).toBe(true);
    expect(signedOut.find((entry) => entry.sub === 'usr_c')?.active).toBe(false);
    // Original array is not mutated.
    expect(accounts.find((entry) => entry.sub === 'usr_b')?.active).toBe(true);

    const removed = removeRememberedAccount(accounts, 'usr_a');
    expect(removed.map((entry) => entry.sub)).toEqual(['usr_b', 'usr_c']);
    expect(removeRememberedAccount(accounts, 'missing')).toHaveLength(3);
  });
});

describe('account chooser page', () => {
  const accounts: RememberedAccount[] = [
    account('usr_alice', { name: 'Alice Baker', email: 'alice@quantmail.in', active: true }),
    account('usr_bob', { name: 'Bob <b>Builder</b>', email: 'bob@quantmail.in', active: false }),
  ];

  it('renders the split chooser card with account rows, badges, other-account and remove controls', () => {
    const html = renderAccountChooserPage({
      clientName: 'Quant Zing',
      accounts,
      actionBase: 'https://id.quantmail.in/oidc/interaction/uid_123/',
      uid: 'uid_123',
    });
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<title>Choose an account · QuantID</title>');
    expect(html).toContain('data-quantid="account-chooser"');
    expect(html).toContain('Choose an account');
    expect(html).toContain('to continue to');
    expect(html).toContain('Quant Zing');
    expect(html).toContain('Alice Baker');
    expect(html).toContain('alice@quantmail.in');
    expect(html).toContain('Bob &#60;b&#62;Builder&#60;/b&#62;');
    expect(html).toContain('Active');
    expect(html).toContain('Signed out');
    expect(html).toContain('Use another account');
    expect(html).toContain('Remove');
    expect(html).toContain('Protected by QuantID SSO (PKCE)');
    expect(html).toContain('Help');
    expect(html).toContain('Privacy');
    expect(html).toContain('Terms');
    // Orbit-Q mark gradient.
    expect(html).toContain('#7C5CFF');
    expect(html).toContain('#4F8BFF');
    expect(html).toContain('#22D3EE');
    // Action base trailing slash is trimmed.
    expect(html).toContain('action="https://id.quantmail.in/oidc/interaction/uid_123/choose"');
    expect(html).toContain('name="uid" value="uid_123"');
    expect(html).toContain('name="account" value="usr_alice"');
    expect(html).toContain('name="account" value="__other__"');
    // Remove control is a separate form with intent=remove and an accessible label.
    expect(html).toContain('name="intent" value="remove"');
    expect(html).toContain('aria-label="Remove alice@quantmail.in"');
    expect(html).toContain('aria-label="Remove bob@quantmail.in"');
    expect(html).toContain('acct-remove-form');
    // Icons and meta.
    expect(html).toContain('name="viewport"');
    expect(html).toContain('name="theme-color" content="#0B0D12"');
    expect(html).toContain('href="/favicon.ico"');
    expect(html).toContain('href="/icon.svg"');
    expect(html).toContain('href="/apple-touch-icon.png"');
    // CSP-clean: no scripts and no external stylesheets/images.
    expect(html).not.toContain('<script');
    expect(html).not.toContain('rel="stylesheet"');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('@import');
    // Interactive target sizes.
    expect(html).toContain('min-height:44px');
    expect(html).toContain('min-height:56px');
    // Initials avatars.
    expect(html).toContain('>AB<');
  });

  it('escapes hostile account and client values', () => {
    const hostile = [
      account('usr_x', { name: '<img src=x onerror=alert(1)>', email: '"><script>alert(2)</script>', active: true }),
      account('usr_y" onclick="x', { name: 'Evil', email: 'evil@example.com', active: false }),
    ];
    const html = renderAccountChooserPage({
      clientName: '<script>alert("client")</script>',
      accounts: hostile,
      actionBase: '/oidc/interaction/uid_1',
      uid: 'uid" onmouseover="x',
    });
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<img src=x onerror');
    expect(html).not.toContain('onmouseover="x"');
    expect(html).toContain('&#60;img src=x onerror=alert(1)&#62;');
    expect(html).toContain('&#60;script&#62;alert(&#34;client&#34;)&#60;/script&#62;');
    expect(html).toContain('&#60;script&#62;alert(2)&#60;/script&#62;');
    expect(html).toContain('usr_y&#34; onclick=&#34;x');
  });

  it('handles an empty accounts list cleanly', () => {
    const html = renderAccountChooserPage({
      clientName: 'QuantMail',
      accounts: [],
      actionBase: '/oidc/interaction/uid_empty',
      uid: 'uid_empty',
    });
    expect(html).toContain('Choose an account');
    expect(html).toContain('to continue to');
    expect(html).toContain('QuantMail');
    expect(html).toContain('Use another account');
    expect(html).toContain('data-account-empty');
    expect(html).not.toContain('data-account-row');
    expect(html).not.toContain('<script');
    expect(html).toContain('data-quantid="account-chooser"');
  });
});

describe('chooser avatar', () => {
  it('shows the profile photo when there is one and initials otherwise', () => {
    const html = renderAccountChooserPage({
      clientName: 'App',
      accounts: [account('with', { avatarRev: 2 }), account('without')],
      actionBase: '/oidc/interaction/u',
      uid: 'u',
    });
    expect(html).toContain('src="/oidc/avatar/with?v=2"');
    expect(html).not.toContain('/oidc/avatar/without');
    expect(html).toContain('<span class="acct-avatar" aria-hidden="true">UW</span>');
  });
});

describe('canonical QuantMail address display', () => {
  it('formats handle@quantmail.in instead of exposing external recovery email', () => {
    expect(canonicalQuantMailAddress({ email: 'alice.recovery@gmail.com', handle: 'alice' })).toBe('alice@quantmail.in');
    expect(canonicalQuantMailAddress({ email: 'alice.recovery@gmail.com', handle: '@Alice.Dev' })).toBe('alice.dev@quantmail.in');
    expect(canonicalQuantMailAddress({ email: 'alice.recovery@gmail.com', handle: 'alice' }, 'mail.example')).toBe('alice@mail.example');
    expect(canonicalQuantMailAddress({ email: 'fallback@example.com' })).toBe('fallback@example.com');
    expect(canonicalQuantMailAddress({ email: 'fallback@example.com', handle: '"><script>' })).toBe('fallback@example.com');
  });

  it('renders canonical QuantMail addresses in chooser rows and remove labels without leaking recovery email', () => {
    const html = renderAccountChooserPage({
      clientName: 'Quanty',
      accounts: [
        account('usr_alice', { name: 'Alice Baker', email: 'alice.recovery@gmail.com', handle: 'alice', active: true }),
      ],
      actionBase: '/oidc/interaction/uid_canon',
      uid: 'uid_canon',
    });
    expect(html).toContain('alice@quantmail.in');
    expect(html).toContain('aria-label="Remove alice@quantmail.in"');
    expect(html).not.toContain('alice.recovery@gmail.com');
  });
});

describe('single-account fresh-login chooser skip helper', () => {
  const nowMs = 1_800_000_000_000;
  const fresh = account('usr_a', { handle: 'alice', active: true, lastUsedAt: nowMs - 30_000 });
  const second = account('usr_b', { handle: 'bob', active: true, lastUsedAt: nowMs - 60_000 });

  it('skips only for a single active just-signed-in account with no explicit prompt/max_age', () => {
    expect(
      shouldSkipSingleAccountChooser({
        remembered: [fresh],
        nowMs,
        selectAccount: false,
        promptLogin: false,
        hasMaxAge: false,
      })?.sub,
    ).toBe('usr_a');
  });

  it('preserves chooser for multi-account, explicit select_account, prompt=login, max_age, signed-out, and stale sessions', () => {
    expect(
      shouldSkipSingleAccountChooser({ remembered: [fresh, second], nowMs, selectAccount: false, promptLogin: false, hasMaxAge: false }),
    ).toBeNull();
    expect(
      shouldSkipSingleAccountChooser({ remembered: [fresh], nowMs, selectAccount: true, promptLogin: false, hasMaxAge: false }),
    ).toBeNull();
    expect(
      shouldSkipSingleAccountChooser({ remembered: [fresh], nowMs, selectAccount: false, promptLogin: true, hasMaxAge: false }),
    ).toBeNull();
    expect(
      shouldSkipSingleAccountChooser({ remembered: [fresh], nowMs, selectAccount: false, promptLogin: false, hasMaxAge: true }),
    ).toBeNull();
    expect(
      shouldSkipSingleAccountChooser({
        remembered: [{ ...fresh, active: false }],
        nowMs,
        selectAccount: false,
        promptLogin: false,
        hasMaxAge: false,
      }),
    ).toBeNull();
    expect(
      shouldSkipSingleAccountChooser({
        remembered: [{ ...fresh, lastUsedAt: nowMs - FRESH_LOGIN_SKIP_CHOOSER_WINDOW_MS - 1_000 }],
        nowMs,
        selectAccount: false,
        promptLogin: false,
        hasMaxAge: false,
      }),
    ).toBeNull();
    expect(
      shouldSkipSingleAccountChooser({
        remembered: [{ ...fresh, lastUsedAt: nowMs + 120_000 }],
        nowMs,
        selectAccount: false,
        promptLogin: false,
        hasMaxAge: false,
      }),
    ).toBeNull();
    expect(
      shouldSkipSingleAccountChooser({ remembered: [], nowMs, selectAccount: false, promptLogin: false, hasMaxAge: false }),
    ).toBeNull();
  });
});
