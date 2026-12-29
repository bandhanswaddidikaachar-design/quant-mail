import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  createQuantMailServer,
  type QuantMailServerInstance,
} from '../src/index.js';
import {
  listPortalActivity,
  readAvatar,
  saveAvatar,
  type PortalActivity,
  type PortalPasskey,
  type PortalSession,
} from '../src/quant-id/account-portal.js';
import {
  markAccountSignedOut,
  readAccountsCookie,
  QID_ACCOUNTS_COOKIE,
  writeAccountsCookie,
} from '../src/quant-id/chooser.js';
import {
  resolveQuantIdConfig,
  type QuantIdAccount,
  type QuantIdAccountPort,
  type QuantIdHandler,
  type QuantIdOptions,
  type QuantIdResolvedConfig,
} from '../src/quant-id/config.js';
import { createQuantIdHandler, type QuantIdHandlerOptions } from '../src/quant-id/index.js';
import { generateTotp, TotpStore } from '../src/quant-id/totp.js';
import { toBase64url } from '../src/webauthn.js';

const PASSWORD = 'Correct-Horse-Battery-Staple-2026';
const KEY_SECRET = 'test-only-quant-id-key-secret-not-real-0001';
const ZING = 'https://zing.quantmail.in';
const PUBLIC_REDIRECT = 'https://client.test/cb';
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('test-png-payload-bytes'),
]);

const tempDirs: string[] = [];
const miniServers: MiniServer[] = [];
const mailServers: QuantMailServerInstance[] = [];
const extraServers: Server[] = [];
let savedFlag: string | undefined;

beforeAll(() => {
  savedFlag = process.env['QUANTID_ENABLED'];
  delete process.env['QUANTID_ENABLED'];
});

afterAll(() => {
  if (savedFlag === undefined) delete process.env['QUANTID_ENABLED'];
  else process.env['QUANTID_ENABLED'] = savedFlag;
});

afterEach(async () => {
  while (miniServers.length > 0) {
    const mini = miniServers.pop();
    if (mini) await mini.close();
  }
  while (mailServers.length > 0) {
    const app = mailServers.pop();
    if (app) await app.close();
  }
  while (extraServers.length > 0) {
    const server = extraServers.pop();
    if (server) {
      (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'quantid-sso-upgrade-'));
  tempDirs.push(dir);
  return dir;
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function decodeJwt(token: string): { header: Record<string, unknown>; payload: Record<string, unknown> } {
  const parts = token.split('.');
  expect(parts).toHaveLength(3);
  const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
  return { header: decode(parts[0] ?? ''), payload: decode(parts[1] ?? '') };
}

class CookieJar {
  readonly values = new Map<string, string>();

  store(res: Response): void {
    for (const header of res.headers.getSetCookie()) {
      const [pairRaw = '', ...attrs] = header.split(';');
      const eq = pairRaw.indexOf('=');
      if (eq <= 0) continue;
      const name = pairRaw.slice(0, eq).trim();
      const value = pairRaw.slice(eq + 1).trim();
      const expired = attrs.some((attr) => {
        const idx = attr.indexOf('=');
        const key = (idx === -1 ? attr : attr.slice(0, idx)).trim().toLowerCase();
        const val = idx === -1 ? '' : attr.slice(idx + 1).trim();
        if (key === 'expires') return Date.parse(val) <= Date.now();
        if (key === 'max-age') return Number(val) <= 0;
        return false;
      });
      if (!value || expired) this.values.delete(name);
      else this.values.set(name, value);
    }
  }

  set(name: string, value: string): void {
    this.values.set(name, value);
  }

  get(name: string): string | undefined {
    return this.values.get(name);
  }

  header(): string {
    return [...this.values].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  cloneOnly(names: string[]): CookieJar {
    const jar = new CookieJar();
    for (const name of names) {
      const value = this.values.get(name);
      if (value !== undefined) jar.values.set(name, value);
    }
    return jar;
  }
}

function formPost(
  url: string,
  fields: Record<string, string>,
  options: { origin?: string; cookie?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
  if (options.origin !== undefined) headers['origin'] = options.origin;
  if (options.cookie) headers['cookie'] = options.cookie;
  return fetch(url, {
    method: 'POST',
    redirect: 'manual',
    headers,
    body: new URLSearchParams(fields).toString(),
  });
}

function getManual(url: string, cookie?: string): Promise<Response> {
  return fetch(url, {
    redirect: 'manual',
    headers: cookie ? { cookie } : {},
  });
}

async function finishAfterLogin(
  base: string,
  location: string | null,
  jar: CookieJar,
  redirectUri: string,
): Promise<URL> {
  const origin = new URL(base).origin;
  let nextUrl = new URL(location ?? '', base).href;
  for (let step = 0; step < 25; step += 1) {
    const res = await fetch(nextUrl, { redirect: 'manual', headers: { cookie: jar.header() } });
    jar.store(res);
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      const target = new URL(loc, nextUrl);
      if (target.href.startsWith(redirectUri)) return target;
      nextUrl = target.href;
      continue;
    }
    const body = await res.text();
    if (res.status === 200 && body.includes('data-quantid="consent-form"')) {
      const u = new URL(nextUrl);
      const confirmUrl = `${u.origin}${u.pathname.replace(/\/+$/, '')}/confirm`;
      const post = await fetch(confirmUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin, cookie: jar.header() },
        body: '',
      });
      jar.store(post);
      const ploc = post.headers.get('location');
      if (ploc) {
        nextUrl = new URL(ploc, confirmUrl).href;
        continue;
      }
      throw new Error('consent did not redirect');
    }
    throw new Error(`unexpected ${res.status} from ${nextUrl}: ${body.slice(0, 200)}`);
  }
  throw new Error('did not reach redirect_uri');
}

interface RunAuthorizationOptions {
  identifier?: string;
  password?: string;
  totpCode?: string | (() => string);
  recoveryCode?: string;
  chooseAccount?: string;
  jar?: CookieJar;
}

interface RunAuthorizationResult {
  callback: URL;
  jar: CookieJar;
  sawTotp: boolean;
  sawChooser: boolean;
  sawLogin: boolean;
  sawConsent: boolean;
}

async function runAuthorization(
  base: string,
  params: Record<string, string>,
  opts: RunAuthorizationOptions = {},
): Promise<RunAuthorizationResult> {
  const jar = opts.jar ?? new CookieJar();
  const origin = new URL(base).origin;
  const redirectUri = params['redirect_uri'] ?? '';
  let nextUrl = `${base}/oidc/auth?${new URLSearchParams(params).toString()}`;
  let nextInit: RequestInit = { method: 'GET' };
  let interactionBase = '';
  let sawTotp = false;
  let sawChooser = false;
  let sawLogin = false;
  let sawConsent = false;

  for (let step = 0; step < 35; step += 1) {
    const headers: Record<string, string> = {
      ...((nextInit.headers as Record<string, string> | undefined) ?? {}),
      cookie: jar.header(),
    };
    const res = await fetch(nextUrl, { ...nextInit, redirect: 'manual', headers });
    jar.store(res);
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      const target = new URL(location, nextUrl);
      if (redirectUri && target.href.startsWith(redirectUri)) {
        return { callback: target, jar, sawTotp, sawChooser, sawLogin, sawConsent };
      }
      nextUrl = target.href;
      nextInit = { method: 'GET' };
      continue;
    }
    const body = await res.text();
    const u = new URL(nextUrl);
    const pageBase = `${u.origin}${u.pathname.replace(/\/+$/, '').replace(/\/choose$/, '')}`;
    if (res.status === 200 && body.includes('data-quantid="totp-form"')) {
      sawTotp = true;
      const code = typeof opts.totpCode === 'function' ? opts.totpCode() : (opts.totpCode ?? '');
      const fields: Record<string, string> = opts.recoveryCode
        ? { mode: 'recovery', recovery: opts.recoveryCode }
        : { code };
      nextUrl = `${interactionBase || pageBase}/totp`;
      nextInit = {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
        body: new URLSearchParams(fields).toString(),
      };
      continue;
    }
    if (res.status === 200 && body.includes('data-quantid="account-chooser"')) {
      sawChooser = true;
      interactionBase = pageBase;
      const uid = new URL(nextUrl).pathname.split('/').filter(Boolean).pop() ?? '';
      nextUrl = `${interactionBase}/choose`;
      nextInit = {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
        body: new URLSearchParams({ uid, account: opts.chooseAccount ?? '__other__' }).toString(),
      };
      continue;
    }
    if (res.status === 200 && body.includes('data-quantid="login-form"')) {
      sawLogin = true;
      interactionBase = pageBase;
      nextUrl = `${pageBase}/login`;
      nextInit = {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
        body: new URLSearchParams({
          identifier: opts.identifier ?? '',
          password: opts.password ?? PASSWORD,
        }).toString(),
      };
      continue;
    }
    if (res.status === 200 && body.includes('data-quantid="consent-form"')) {
      sawConsent = true;
      interactionBase = pageBase;
      nextUrl = `${pageBase}/confirm`;
      nextInit = {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
        body: '',
      };
      continue;
    }
    throw new Error(`unexpected ${res.status} from ${nextUrl}: ${body.slice(0, 240)}`);
  }
  throw new Error('authorization did not reach the redirect_uri');
}

function extractCsrf(html: string): string {
  const match = /name="csrf" value="([^"]+)"/.exec(html);
  if (!match?.[1]) throw new Error('csrf token not found');
  return match[1];
}

function extractTotpSecret(html: string): string {
  const match = /data-portal="totp-secret">([^<]+)</.exec(html);
  if (!match?.[1]) throw new Error('totp secret not found');
  return match[1];
}

interface MiniAccount extends QuantIdAccount {
  password: string;
  groups: string[];
  updatedAt?: number;
}

interface MiniPortState {
  users: Map<string, MiniAccount>;
  passkeys: PortalPasskey[];
  activity: PortalActivity[];
  sessions: PortalSession[];
  revokeAllAuthSessionsCalls: number;
  changedPasswords: Array<{ accountId: string; currentPassword: string; newPassword: string }>;
}

function createMiniPort(initial: MiniAccount[]): { port: QuantIdAccountPort; state: MiniPortState } {
  const users = new Map<string, MiniAccount>(
    initial.map((user) => [user.id, { ...user, groups: [...user.groups] }]),
  );
  const state: MiniPortState = {
    users,
    passkeys: [],
    activity: [],
    sessions: [],
    revokeAllAuthSessionsCalls: 0,
    changedPasswords: [],
  };
  const toAccount = (user: MiniAccount): QuantIdAccount => ({
    id: user.id,
    email: user.email,
    handle: user.handle,
    displayName: user.displayName,
  });
  const findByIdentifier = (identifier: string): MiniAccount | undefined => {
    const needle = identifier.trim().toLowerCase();
    return [...users.values()].find(
      (user) => user.email.toLowerCase() === needle || user.handle.toLowerCase() === needle,
    );
  };
  const port: QuantIdAccountPort = {
    async authenticate(identifier, password) {
      const user = findByIdentifier(identifier);
      return user && user.password === password ? toAccount(user) : null;
    },
    accountIdFor(identifier) {
      return findByIdentifier(identifier)?.id ?? null;
    },
    findAccount(id) {
      const user = users.get(id);
      return user ? toAccount(user) : null;
    },
    groupsForAccount: (accountId) => [...(users.get(accountId)?.groups ?? [])],
    updatedAtForAccount: (accountId) => users.get(accountId)?.updatedAt,
    updateDisplayName(accountId, displayName) {
      const user = users.get(accountId);
      const trimmed = displayName.trim();
      if (!user || trimmed.length === 0 || trimmed.length > 80) return { ok: false, message: 'Invalid name' };
      user.displayName = trimmed;
      return { ok: true };
    },
    async changePassword(accountId, currentPassword, newPassword) {
      const user = users.get(accountId);
      if (!user || user.password !== currentPassword || !newPassword) {
        return { ok: false, message: 'Wrong current password' };
      }
      state.changedPasswords.push({ accountId, currentPassword, newPassword });
      user.password = newPassword;
      return { ok: true };
    },
    listPasskeys: () => state.passkeys.map((item) => ({ ...item })),
    renamePasskey(_accountId, credentialId, name) {
      const target = state.passkeys.find((item) => item.id === credentialId);
      if (!target) return false;
      target.name = name;
      return true;
    },
    deletePasskey(_accountId, credentialId) {
      const index = state.passkeys.findIndex((item) => item.id === credentialId);
      if (index === -1) return false;
      state.passkeys.splice(index, 1);
      return true;
    },
    listPortalActivity: () => state.activity.map((item) => ({ ...item })),
    listBrowserSessions: () => state.sessions.map((item) => ({ ...item })),
    revokeBrowserSession(_accountId, sessionId) {
      const index = state.sessions.findIndex((item) => item.id === sessionId);
      if (index === -1) return false;
      state.sessions.splice(index, 1);
      return true;
    },
    async revokeAllAuthSessions() {
      state.revokeAllAuthSessionsCalls += 1;
      state.sessions = [];
    },
  };
  return { port, state };
}

interface MiniServer {
  base: string;
  issuer: string;
  handler: QuantIdHandler;
  close(): Promise<void>;
}

async function startMiniServer(
  config: QuantIdResolvedConfig,
  accounts: QuantIdAccountPort,
  handlerOptions?: QuantIdHandlerOptions,
): Promise<MiniServer> {
  const handler = createQuantIdHandler(config, accounts, handlerOptions);
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const parsed = new URL(req.url ?? '/', 'http://localhost');
    handler.handle(req, res, parsed.pathname).catch((error: unknown) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('error');
      } else {
        res.destroy();
      }
      console.error('[test] mini server handler error', error instanceof Error ? error.name : 'unknown');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('mini server address unavailable');
  const base = `http://127.0.0.1:${address.port}`;
  const issuer = config.issuer ?? `${base}/oidc`;
  const mini: MiniServer = {
    base,
    issuer,
    handler,
    async close() {
      (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await handler.close();
    },
  };
  miniServers.push(mini);
  return mini;
}

function publicClient(clientId: string, redirectUri: string, extra: Record<string, unknown> = {}) {
  return {
    client_id: clientId,
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: 'none' as const,
    grant_types: ['authorization_code'],
    ...extra,
  };
}

function devConfig(dataDir: string, clients: QuantIdOptions['clients'], overrides: QuantIdOptions = {}): QuantIdResolvedConfig {
  const resolved = resolveQuantIdConfig(
    {
      dev: true,
      keySecret: KEY_SECRET,
      cookieKeys: [KEY_SECRET],
      dbPath: ':memory:',
      dataDir,
      clients,
      ...overrides,
    },
    {},
  );
  if (!resolved) throw new Error('QuantID config did not resolve');
  return resolved;
}

async function startMailServer(quantId: QuantIdOptions): Promise<{ url: string; port: string }> {
  const app = createQuantMailServer({ requireAuth: true, quantId });
  mailServers.push(app);
  const { url } = await app.listen(0, '127.0.0.1');
  return { url, port: new URL(url).port };
}

async function signupMailUser(base: string, handle: string): Promise<{ token: string; userId: string; email: string }> {
  const email = `${handle}@example.com`;
  const start = (await (
    await fetch(`${base}/v1/auth/signup/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    })
  ).json()) as { code: string };
  const verify = (await (
    await fetch(`${base}/v1/auth/signup/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, code: start.code }),
    })
  ).json()) as { verificationToken: string };
  const finishRes = await fetch(`${base}/v1/auth/signup/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      verificationToken: verify.verificationToken,
      handle,
      password: PASSWORD,
      displayName: handle,
    }),
  });
  expect(finishRes.status).toBe(200);
  const finish = (await finishRes.json()) as { token: string; user: { id: string } };
  return { token: finish.token, userId: finish.user.id, email };
}

async function exchangeCode(
  base: string,
  fields: Record<string, string>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}/oidc/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

// ---------------------------------------------------------------------------
// Passkey software authenticator (same harness shape as quant-id-passkey.test.ts)
// ---------------------------------------------------------------------------

type Cbor = number | string | Uint8Array | Map<number | string, Cbor>;

function cborHead(major: number, value: number): number[] {
  if (value < 24) return [(major << 5) | value];
  if (value < 0x100) return [(major << 5) | 24, value];
  return [(major << 5) | 25, value >> 8, value & 0xff];
}

function encodeCbor(value: Cbor): Uint8Array {
  const out: number[] = [];
  const write = (v: Cbor): void => {
    if (typeof v === 'number') out.push(...(v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v)));
    else if (typeof v === 'string') {
      const bytes = Buffer.from(v, 'utf8');
      out.push(...cborHead(3, bytes.length), ...bytes);
    } else if (v instanceof Uint8Array) out.push(...cborHead(2, v.length), ...v);
    else {
      out.push(...cborHead(5, v.size));
      for (const [k, item] of v) {
        write(k);
        write(item);
      }
    }
  };
  write(value);
  return Uint8Array.from(out);
}

const sha256 = (data: Uint8Array | string): Buffer => createHash('sha256').update(data).digest();

class FakeAuthenticator {
  readonly credentialId = toBase64url(Uint8Array.from({ length: 16 }, (_, i) => 150 + i));
  private readonly privateKey: KeyObject;
  private readonly cose: Uint8Array;
  private counter = 0;

  constructor(private readonly rpId: string, private readonly defaultOrigin: string) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    this.privateKey = privateKey;
    this.cose = encodeCbor(
      new Map<number, Cbor>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x!, 'base64url')],
        [-3, Buffer.from(jwk.y!, 'base64url')],
      ]),
    );
  }

  private authData(flags: number, attested: boolean): Buffer {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const parts: Uint8Array[] = [sha256(this.rpId), Uint8Array.of(flags), count];
    if (attested) {
      const rawId = Buffer.from(this.credentialId, 'base64url');
      const len = Buffer.alloc(2);
      len.writeUInt16BE(rawId.length);
      parts.push(new Uint8Array(16), len, rawId, this.cose);
    }
    return Buffer.concat(parts);
  }

  private clientData(type: string, challenge: string, origin: string): string {
    return toBase64url(Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false })));
  }

  create(challenge: string, origin = this.defaultOrigin): Record<string, unknown> {
    const attestationObject = encodeCbor(
      new Map<string, Cbor>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', this.authData(0x01 | 0x04 | 0x08 | 0x10 | 0x40, true)],
      ]),
    );
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: 'public-key',
      response: {
        clientDataJSON: this.clientData('webauthn.create', challenge, origin),
        attestationObject: toBase64url(attestationObject),
        transports: ['internal', 'hybrid'],
      },
    };
  }

  get(challenge: string, userHandle: string, origin = this.defaultOrigin): Record<string, unknown> {
    this.counter += 1;
    const auth = this.authData(0x01 | 0x04 | 0x08 | 0x10, false);
    const clientDataJSON = this.clientData('webauthn.get', challenge, origin);
    const signature = sign('sha256', Buffer.concat([auth, sha256(Buffer.from(clientDataJSON, 'base64url'))]), {
      key: this.privateKey,
      dsaEncoding: 'der',
    });
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: 'public-key',
      response: {
        clientDataJSON,
        authenticatorData: toBase64url(auth),
        signature: toBase64url(signature),
        userHandle,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// 1. Claims, avatar, discovery and back-channel logout metadata
// ---------------------------------------------------------------------------

describe('QuantID SSO upgrade: claims, avatar and discovery', () => {
  it('publishes picture, groups and updated_at in the ID token and userinfo and serves the avatar', async () => {
    const dir = makeTempDir();
    const userId = 'usr_claims';
    const updatedAtMs = 1_700_000_000_000;
    const { port } = createMiniPort([
      {
        id: userId,
        email: 'claims@example.com',
        handle: 'claims',
        displayName: 'Claims User',
        password: PASSWORD,
        groups: ['quant-admins', 'staff'],
        updatedAt: updatedAtMs,
      },
      {
        id: 'usr_noavatar',
        email: 'noavatar@example.com',
        handle: 'noavatar',
        displayName: 'No Avatar',
        password: PASSWORD,
        groups: [],
      },
    ]);
    const avatarSaved = saveAvatar(dir, userId, PNG_BYTES);
    expect(avatarSaved.ok).toBe(true);
    if (!avatarSaved.ok) throw new Error('avatar save failed');
    const mini = await startMiniServer(
      devConfig(dir, [publicClient('claims-client', PUBLIC_REDIRECT)]),
      port,
    );

    const discovery = (await (await fetch(`${mini.issuer}/.well-known/openid-configuration`)).json()) as Record<string, unknown>;
    expect(discovery['backchannel_logout_supported']).toBe(true);
    expect(discovery['backchannel_logout_session_supported']).toBe(true);

    const { verifier, challenge } = pkcePair();
    const params = {
      client_id: 'claims-client',
      response_type: 'code',
      redirect_uri: PUBLIC_REDIRECT,
      scope: 'openid profile email',
      state: 'claims-state',
      nonce: 'claims-nonce',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    };
    const flow = await runAuthorization(mini.base, params, { identifier: 'claims', password: PASSWORD });
    expect(flow.callback.searchParams.get('error')).toBeNull();
    const code = flow.callback.searchParams.get('code') ?? '';
    expect(code).toBeTruthy();
    const tokens = await exchangeCode(mini.base, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: PUBLIC_REDIRECT,
      client_id: 'claims-client',
      code_verifier: verifier,
    });
    expect(tokens.status).toBe(200);
    const idToken = String(tokens.json['id_token'] ?? '');
    const accessToken = String(tokens.json['access_token'] ?? '');
    const expectedPicture = `${mini.base}/oidc/avatar/${userId}?v=${avatarSaved.rev}`;
    const payload = decodeJwt(idToken).payload;
    expect(payload['sub']).toBe(userId);
    expect(payload['name']).toBe('Claims User');
    expect(payload['preferred_username']).toBe('claims');
    expect(payload['picture']).toBe(expectedPicture);
    expect(payload['groups']).toEqual(['quant-admins', 'staff']);
    expect(payload['updated_at']).toBe(updatedAtMs / 1000);

    const userinfoRes = await fetch(`${mini.issuer}/me`, { headers: { authorization: `Bearer ${accessToken}` } });
    expect(userinfoRes.status).toBe(200);
    const claims = (await userinfoRes.json()) as Record<string, unknown>;
    expect(claims['picture']).toBe(expectedPicture);
    expect(claims['groups']).toEqual(['quant-admins', 'staff']);
    expect(claims['updated_at']).toBe(updatedAtMs / 1000);

    const avatarRes = await fetch(expectedPicture);
    expect(avatarRes.status).toBe(200);
    expect(avatarRes.headers.get('content-type')).toBe('image/png');
    const avatarBytes = Buffer.from(await avatarRes.arrayBuffer());
    expect(avatarBytes.equals(PNG_BYTES)).toBe(true);
    expect(readAvatar(dir, userId)?.rev).toBe(avatarSaved.rev);

    // An account without an avatar omits picture; updated_at is omitted when absent.
    const secondPair = pkcePair();
    const second = await runAuthorization(
      mini.base,
      { ...params, state: 'noavatar-state', nonce: 'noavatar-nonce', code_challenge: secondPair.challenge },
      { identifier: 'noavatar', password: PASSWORD },
    );
    const secondCode = second.callback.searchParams.get('code') ?? '';
    const secondTokens = await exchangeCode(mini.base, {
      grant_type: 'authorization_code',
      code: secondCode,
      redirect_uri: PUBLIC_REDIRECT,
      client_id: 'claims-client',
      code_verifier: secondPair.verifier,
    });
    expect(secondTokens.status).toBe(200);
    const secondPayload = decodeJwt(String(secondTokens.json['id_token'] ?? '')).payload;
    expect(secondPayload['sub']).toBe('usr_noavatar');
    expect(secondPayload).not.toHaveProperty('picture');
    expect(secondPayload['groups']).toEqual([]);
    expect(secondPayload).not.toHaveProperty('updated_at');
  }, 30_000);

  it('validates backchannel_logout_uri and accepts a configured client endpoint', () => {
    const httpsClient = {
      ...publicClient('bc-https', 'https://bc-client.test/cb'),
      backchannel_logout_uri: 'https://bc-client.test/backchannel',
      backchannel_logout_session_required: true,
    };
    const dev = resolveQuantIdConfig(
      { dev: true, keySecret: KEY_SECRET, cookieKeys: [KEY_SECRET], clients: [httpsClient] },
      {},
    );
    expect(dev?.clients[0]?.backchannelLogoutUri).toBe('https://bc-client.test/backchannel');
    expect(dev?.clients[0]?.backchannelLogoutSessionRequired).toBe(true);

    const loopback = resolveQuantIdConfig(
      {
        dev: true,
        keySecret: KEY_SECRET,
        cookieKeys: [KEY_SECRET],
        clients: [
          {
            ...publicClient('bc-http', 'https://bc-client.test/cb'),
            backchannel_logout_uri: 'http://127.0.0.1:9999/backchannel',
          },
        ],
      },
      {},
    );
    expect(loopback?.clients[0]?.backchannelLogoutUri).toBe('http://127.0.0.1:9999/backchannel');

    expect(() =>
      resolveQuantIdConfig(
        {
          dev: true,
          keySecret: KEY_SECRET,
          cookieKeys: [KEY_SECRET],
          clients: [
            {
              ...publicClient('bc-bad', 'https://bc-client.test/cb'),
              backchannel_logout_uri: 'http://client.test/backchannel',
            },
          ],
        },
        {},
      ),
    ).toThrow(/backchannel_logout_uri must use https/);

    const prodBase = {
      issuer: 'https://id.quantmail.in/oidc',
      trustProxy: true,
      keySecret: KEY_SECRET,
      cookieKeys: [KEY_SECRET],
      dbPath: '/tmp/quantid-test.sqlite',
    };
    expect(() =>
      resolveQuantIdConfig(
        {
          ...prodBase,
          clients: [
            {
              ...publicClient('bc-prod-http', 'https://bc-client.test/cb'),
              backchannel_logout_uri: 'http://127.0.0.1:9999/backchannel',
            },
          ],
        },
        { NODE_ENV: 'production' },
      ),
    ).toThrow(/backchannel_logout_uri must use https in production/);
    const prod = resolveQuantIdConfig({ ...prodBase, clients: [httpsClient] }, { NODE_ENV: 'production' });
    expect(prod?.production).toBe(true);
  });

  it('sends a back-channel logout token and revokes grants on sign-out everywhere', async () => {
    const dir = makeTempDir();
    const received: Array<{ method: string; contentType: string; body: string }> = [];
    const receiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        received.push({
          method: req.method ?? '',
          contentType: String(req.headers['content-type'] ?? ''),
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.statusCode = 200;
        res.end('ok');
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', () => resolve()));
    extraServers.push(receiver);
    const receiverAddress = receiver.address();
    if (!receiverAddress || typeof receiverAddress === 'string') throw new Error('receiver address unavailable');
    const receiverUrl = `http://127.0.0.1:${receiverAddress.port}/backchannel`;

    const userId = 'usr_bc';
    const { port, state } = createMiniPort([
      {
        id: userId,
        email: 'bc@example.com',
        handle: 'bcuser',
        displayName: 'Backchannel User',
        password: PASSWORD,
        groups: [],
      },
    ]);
    const config = devConfig(dir, [
      {
        ...publicClient('bc-client', 'https://bc.test/cb'),
        grant_types: ['authorization_code', 'refresh_token'],
        scope: 'openid profile email offline_access',
        backchannel_logout_uri: receiverUrl,
        backchannel_logout_session_required: true,
      },
    ]);
    const mini = await startMiniServer(config, port);

    const { verifier, challenge } = pkcePair();
    const flow = await runAuthorization(
      mini.base,
      {
        client_id: 'bc-client',
        response_type: 'code',
        redirect_uri: 'https://bc.test/cb',
        scope: 'openid profile email offline_access',
        state: 'bc-state',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      },
      { identifier: 'bcuser', password: PASSWORD },
    );
    const code = flow.callback.searchParams.get('code') ?? '';
    const tokens = await exchangeCode(mini.base, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'https://bc.test/cb',
      client_id: 'bc-client',
      code_verifier: verifier,
    });
    expect(tokens.status).toBe(200);
    const accessToken = String(tokens.json['access_token'] ?? '');
    const refreshToken = String(tokens.json['refresh_token'] ?? '');
    expect(refreshToken).toBeTruthy();
    const userinfoBefore = await fetch(`${mini.issuer}/me`, { headers: { authorization: `Bearer ${accessToken}` } });
    expect(userinfoBefore.status).toBe(200);

    // Sign in to the portal via the standalone /oidc/login page.
    const jar = new CookieJar();
    const login = await formPost(
      `${mini.base}/oidc/login`,
      { identifier: 'bcuser', password: PASSWORD, return_to: '/account' },
      { origin: mini.base },
    );
    expect(login.status).toBe(303);
    jar.store(login);
    const accountRes = await getManual(`${mini.base}/account`, jar.header());
    expect(accountRes.status).toBe(200);
    const accountHtml = await accountRes.text();
    const csrf = extractCsrf(accountHtml);

    // CSRF is enforced on portal APIs.
    const noCsrf = await formPost(
      `${mini.base}/oidc/account/api/sessions/sign-out-everywhere`,
      {},
      { origin: mini.base, cookie: jar.header() },
    );
    expect(noCsrf.status).toBe(403);

    const signOut = await formPost(
      `${mini.base}/oidc/account/api/sessions/sign-out-everywhere`,
      { csrf },
      { origin: mini.base, cookie: jar.header() },
    );
    expect(signOut.status).toBe(303);
    expect(state.revokeAllAuthSessionsCalls).toBe(1);
    jar.store(signOut);

    expect(received).toHaveLength(1);
    const delivery = received[0];
    expect(delivery?.method).toBe('POST');
    expect(delivery?.contentType).toContain('application/x-www-form-urlencoded');
    const logoutToken = new URLSearchParams(delivery?.body ?? '').get('logout_token') ?? '';
    expect(logoutToken).toBeTruthy();
    const decoded = decodeJwt(logoutToken);
    expect(decoded.header['alg']).toBe('ES256');
    expect(decoded.payload['iss']).toBe(mini.issuer);
    const aud = decoded.payload['aud'];
    const audList = Array.isArray(aud) ? aud : [aud];
    expect(audList).toContain('bc-client');
    expect(decoded.payload['sub']).toBe(userId);
    expect(decoded.payload['events']).toHaveProperty('http://schemas.openid.net/event/backchannel-logout');
    expect(typeof decoded.payload['sid']).toBe('string');

    const userinfoAfter = await fetch(`${mini.issuer}/me`, { headers: { authorization: `Bearer ${accessToken}` } });
    expect(userinfoAfter.status).toBe(401);
    const refresh = await exchangeCode(mini.base, {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: 'bc-client',
    });
    expect(refresh.status).toBe(400);
    expect(refresh.json['error']).toBe('invalid_grant');

    const afterSignOut = await getManual(`${mini.base}/account`, jar.header());
    expect(afterSignOut.status).toBe(303);
    expect(new URL(afterSignOut.headers.get('location') ?? '', mini.base).pathname).toBe('/oidc/login');
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 2. TOTP gate, recovery codes and passkey bypass
// ---------------------------------------------------------------------------

describe('QuantID SSO upgrade: TOTP gate and passkey bypass', () => {
  const loginClient = publicClient('totp-web', 'https://totp.test/cb');
  const step = () => Math.floor(Date.now() / 1000 / 30);

  it('requires TOTP after the password, rejects wrong/replayed codes, and accepts a recovery code once', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'quantid.sqlite');
    const base = await startMailServer({
      dev: true,
      keySecret: KEY_SECRET,
      cookieKeys: [KEY_SECRET],
      dbPath,
      dataDir: dir,
      clients: [loginClient],
    });
    const { userId, email } = await signupMailUser(base.url, 'totpuser');
    const none = await signupMailUser(base.url, 'totpnone');

    const enrollStep = step();
    const store = new TotpStore({ dbPath, keySecret: KEY_SECRET });
    const enrollment = store.beginEnrollment(userId, email);
    const confirmed = store.confirmEnrollment(userId, generateTotp(enrollment.secret, { timeStep: enrollStep }));
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) throw new Error('TOTP enrollment failed');
    const recoveryCodes = confirmed.recoveryCodes;
    expect(recoveryCodes).toHaveLength(10);
    store.close();

    const params = (challenge: string) => ({
      client_id: 'totp-web',
      response_type: 'code',
      redirect_uri: 'https://totp.test/cb',
      scope: 'openid',
      state: 'totp-state',
      nonce: 'totp-nonce',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    const origin = new URL(base.url).origin;

    // 1) Password login now returns the TOTP challenge instead of finishing.
    const { verifier, challenge } = pkcePair();
    const start = await getManual(`${base.url}/oidc/auth?${new URLSearchParams(params(challenge)).toString()}`);
    const jar = new CookieJar();
    jar.store(start);
    const interactionUrl = new URL(start.headers.get('location') ?? '', base.url);
    const page = await getManual(interactionUrl.href, jar.header());
    expect(page.status).toBe(200);
    const pageHtml = await page.text();
    expect(pageHtml).toContain('data-quantid="login-form"');

    const loginRes = await formPost(
      `${interactionUrl.href}/login`,
      { identifier: 'totpuser', password: PASSWORD },
      { origin, cookie: jar.header() },
    );
    expect(loginRes.status).toBe(200);
    jar.store(loginRes);
    const totpHtml = await loginRes.text();
    expect(totpHtml).toContain('data-quantid="totp-form"');
    expect(totpHtml).toContain('id="totp-code"');
    expect(totpHtml).toContain('autocomplete="one-time-code"');
    expect(totpHtml).toContain('inputmode="numeric"');
    expect(totpHtml).toContain('Use a recovery code');
    expect(totpHtml).toMatch(/font-size:16px/);
    expect(totpHtml).not.toContain('Quant ID');

    const validCode = generateTotp(enrollment.secret, { timeStep: step() + 1 });
    const wrongCode = validCode === '000000' ? '111111' : '000000';
    const wrongRes = await formPost(
      `${interactionUrl.href}/totp`,
      { code: wrongCode },
      { origin, cookie: jar.header() },
    );
    expect(wrongRes.status).toBe(401);
    const wrongHtml = await wrongRes.text();
    expect(wrongHtml).toContain('data-quantid="totp-error"');
    expect(wrongHtml).toContain('data-quantid="totp-form"');

    const okRes = await formPost(
      `${interactionUrl.href}/totp`,
      { code: validCode },
      { origin, cookie: jar.header() },
    );
    expect(okRes.status).toBe(303);
    jar.store(okRes);
    const remembered = jar.get(QID_ACCOUNTS_COOKIE);
    expect(remembered).toBeTruthy();
    const rememberedAccounts = readAccountsCookie(`${QID_ACCOUNTS_COOKIE}=${remembered ?? ''}`, KEY_SECRET);
    expect(rememberedAccounts.some((entry) => entry.sub === userId && entry.active)).toBe(true);

    const callback = await finishAfterLogin(base.url, okRes.headers.get('location'), jar, 'https://totp.test/cb');
    const code = callback.searchParams.get('code') ?? '';
    const tokens = await exchangeCode(base.url, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'https://totp.test/cb',
      client_id: 'totp-web',
      code_verifier: verifier,
    });
    expect(tokens.status).toBe(200);
    expect(decodeJwt(String(tokens.json['id_token'] ?? '')).payload['sub']).toBe(userId);

    // 2) Replaying the same TOTP code is rejected.
    const replayStart = await getManual(`${base.url}/oidc/auth?${new URLSearchParams(params(challenge)).toString()}`);
    const replayJar = new CookieJar();
    replayJar.store(replayStart);
    const replayInteraction = new URL(replayStart.headers.get('location') ?? '', base.url);
    const replayLogin = await formPost(
      `${replayInteraction.href}/login`,
      { identifier: 'totpuser', password: PASSWORD },
      { origin, cookie: replayJar.header() },
    );
    expect(replayLogin.status).toBe(200);
    replayJar.store(replayLogin);
    const replayRes = await formPost(
      `${replayInteraction.href}/totp`,
      { code: validCode },
      { origin, cookie: replayJar.header() },
    );
    expect(replayRes.status).toBe(401);
    expect(await replayRes.text()).toContain('data-quantid="totp-error"');

    // 3) A recovery code works once.
    const recoveryStart = await getManual(`${base.url}/oidc/auth?${new URLSearchParams(params(challenge)).toString()}`);
    const recoveryJar = new CookieJar();
    recoveryJar.store(recoveryStart);
    const recoveryInteraction = new URL(recoveryStart.headers.get('location') ?? '', base.url);
    const recoveryLogin = await formPost(
      `${recoveryInteraction.href}/login`,
      { identifier: 'totpuser', password: PASSWORD },
      { origin, cookie: recoveryJar.header() },
    );
    expect(recoveryLogin.status).toBe(200);
    recoveryJar.store(recoveryLogin);
    const recoveryRes = await formPost(
      `${recoveryInteraction.href}/totp`,
      { mode: 'recovery', recovery: recoveryCodes[0] ?? '' },
      { origin, cookie: recoveryJar.header() },
    );
    expect(recoveryRes.status).toBe(303);
    recoveryJar.store(recoveryRes);

    const recoveryAgainStart = await getManual(`${base.url}/oidc/auth?${new URLSearchParams(params(challenge)).toString()}`);
    const recoveryAgainJar = new CookieJar();
    recoveryAgainJar.store(recoveryAgainStart);
    const recoveryAgainInteraction = new URL(recoveryAgainStart.headers.get('location') ?? '', base.url);
    const recoveryAgainLogin = await formPost(
      `${recoveryAgainInteraction.href}/login`,
      { identifier: 'totpuser', password: PASSWORD },
      { origin, cookie: recoveryAgainJar.header() },
    );
    expect(recoveryAgainLogin.status).toBe(200);
    recoveryAgainJar.store(recoveryAgainLogin);
    const recoveryAgainRes = await formPost(
      `${recoveryAgainInteraction.href}/totp`,
      { mode: 'recovery', recovery: recoveryCodes[0] ?? '' },
      { origin, cookie: recoveryAgainJar.header() },
    );
    expect(recoveryAgainRes.status).toBe(401);

    // 4) An account without TOTP finishes with the password alone.
    const plainChallenge = pkcePair();
    const plainFlow = await runAuthorization(
      base.url,
      params(plainChallenge.challenge),
      { identifier: 'totpnone', password: PASSWORD },
    );
    expect(plainFlow.sawTotp).toBe(false);
    expect(plainFlow.sawLogin).toBe(true);
    const plainTokens = await exchangeCode(base.url, {
      grant_type: 'authorization_code',
      code: plainFlow.callback.searchParams.get('code') ?? '',
      redirect_uri: 'https://totp.test/cb',
      client_id: 'totp-web',
      code_verifier: plainChallenge.verifier,
    });
    expect(plainTokens.status).toBe(200);
    expect(decodeJwt(String(plainTokens.json['id_token'] ?? '')).payload['sub']).toBe(none.userId);
  }, 60_000);

  it('lets passkey login bypass TOTP while password login still requires it', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'quantid.sqlite');
    const { url, port } = await startMailServer({
      dev: true,
      keySecret: KEY_SECRET,
      cookieKeys: [KEY_SECRET],
      dbPath,
      dataDir: dir,
      clients: [loginClient],
    });
    const base = `http://localhost:${port}`;
    const origin = base;
    const { token, userId, email } = await signupMailUser(base, 'passkeytotp');

    const enrollStep = step();
    const store = new TotpStore({ dbPath, keySecret: KEY_SECRET });
    const enrollment = store.beginEnrollment(userId, email);
    expect(store.confirmEnrollment(userId, generateTotp(enrollment.secret, { timeStep: enrollStep })).ok).toBe(true);
    store.close();

    const authenticator = new FakeAuthenticator('localhost', origin);
    const regOpts = (await (
      await fetch(`${base}/v1/auth/passkeys/register/options`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, origin, 'content-type': 'application/json' },
        body: '{}',
      })
    ).json()) as { challengeId: string; publicKey: { challenge: string; user: { id: string } } };
    const regVerify = await fetch(`${base}/v1/auth/passkeys/register/verify`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        challengeId: regOpts.challengeId,
        credential: authenticator.create(regOpts.publicKey.challenge),
      }),
    });
    expect(regVerify.status).toBe(200);

    const { verifier, challenge } = pkcePair();
    const authParams = {
      client_id: 'totp-web',
      response_type: 'code',
      redirect_uri: 'https://totp.test/cb',
      scope: 'openid',
      state: 'pk-totp',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    };
    const start = await getManual(`${base}/oidc/auth?${new URLSearchParams(authParams).toString()}`);
    const jar = new CookieJar();
    jar.store(start);
    const interactionUrl = new URL(start.headers.get('location') ?? '', base).href;
    const loginPage = await getManual(interactionUrl, jar.header());
    expect(loginPage.status).toBe(200);
    jar.store(loginPage);
    const pkOptsRes = await fetch(`${interactionUrl}/passkey/options`, {
      method: 'POST',
      headers: { origin, cookie: jar.header(), accept: 'application/json' },
    });
    expect(pkOptsRes.status).toBe(200);
    const pkOpts = (await pkOptsRes.json()) as { challengeId: string; publicKey: { challenge: string } };
    const assertion = authenticator.get(pkOpts.publicKey.challenge, regOpts.publicKey.user.id);
    const submit = await formPost(
      `${interactionUrl}/passkey`,
      { challengeId: pkOpts.challengeId, credentialJson: JSON.stringify(assertion) },
      { origin, cookie: jar.header() },
    );
    expect(submit.status).toBe(303);
    jar.store(submit);
    const callback = await finishAfterLogin(base, submit.headers.get('location'), jar, 'https://totp.test/cb');
    const tokens = await exchangeCode(base, {
      grant_type: 'authorization_code',
      code: callback.searchParams.get('code') ?? '',
      redirect_uri: 'https://totp.test/cb',
      client_id: 'totp-web',
      code_verifier: verifier,
    });
    expect(tokens.status).toBe(200);
    expect(decodeJwt(String(tokens.json['id_token'] ?? '')).payload['sub']).toBe(userId);

    // Password login for the same account still shows the TOTP gate.
    const pwdStart = await getManual(`${base}/oidc/auth?${new URLSearchParams(authParams).toString()}`);
    const pwdJar = new CookieJar();
    pwdJar.store(pwdStart);
    const pwdInteraction = new URL(pwdStart.headers.get('location') ?? '', base).href;
    const pwdLogin = await formPost(
      `${pwdInteraction}/login`,
      { identifier: 'passkeytotp', password: PASSWORD },
      { origin, cookie: pwdJar.header() },
    );
    expect(pwdLogin.status).toBe(200);
    expect(await pwdLogin.text()).toContain('data-quantid="totp-form"');
    void url;
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 3. prompt=select_account chooser + remembered accounts cookie
// ---------------------------------------------------------------------------

describe('QuantID SSO upgrade: prompt=select_account chooser', () => {
  it('renders the chooser, re-authenticates an active account, supports another/remove, and falls back without cookies', async () => {
    const dir = makeTempDir();
    const userId = 'usr_chooser';
    const { port } = createMiniPort([
      {
        id: userId,
        email: 'chooser@example.com',
        handle: 'chooser',
        displayName: 'Chooser User',
        password: PASSWORD,
        groups: [],
      },
    ]);
    const mini = await startMiniServer(
      devConfig(dir, [publicClient('chooser-client', 'https://chooser.test/cb')]),
      port,
    );
    const params = (challenge: string, extra: Record<string, string> = {}) => ({
      client_id: 'chooser-client',
      response_type: 'code',
      redirect_uri: 'https://chooser.test/cb',
      scope: 'openid',
      state: 'chooser-state',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      ...extra,
    });
    const firstChallenge = pkcePair();
    const first = await runAuthorization(mini.base, params(firstChallenge.challenge), {
      identifier: 'chooser',
      password: PASSWORD,
    });
    expect(first.callback.searchParams.get('code')).toBeTruthy();
    const rememberedValue = first.jar.get(QID_ACCOUNTS_COOKIE);
    expect(rememberedValue).toBeTruthy();
    const rememberedPair = `${QID_ACCOUNTS_COOKIE}=${rememberedValue ?? ''}`;
    const rememberedAccounts = readAccountsCookie(rememberedPair, KEY_SECRET);
    expect(rememberedAccounts).toHaveLength(1);
    expect(rememberedAccounts[0]?.sub).toBe(userId);
    expect(rememberedAccounts[0]?.active).toBe(true);

    // Start a new prompt=select_account request with only the remembered cookie.
    const startSelect = async (
      rememberedCookie: string = rememberedValue ?? '',
    ): Promise<{ jar: CookieJar; interactionUrl: string; authRes: Response }> => {
      const jar = new CookieJar();
      if (rememberedCookie) jar.set(QID_ACCOUNTS_COOKIE, rememberedCookie);
      const challenge = pkcePair();
      const authRes = await getManual(
        `${mini.base}/oidc/auth?${new URLSearchParams(params(challenge.challenge, { prompt: 'select_account' })).toString()}`,
        jar.header(),
      );
      jar.store(authRes);
      const location = authRes.headers.get('location') ?? '';
      expect(authRes.status).toBe(303);
      expect(location).toContain('select_account=1');
      const interactionUrl = new URL(location, mini.base).href;
      return { jar, interactionUrl, authRes };
    };

    const chooserStart = await startSelect();
    const chooserPageRes = await getManual(chooserStart.interactionUrl, chooserStart.jar.header());
    expect(chooserPageRes.status).toBe(200);
    const chooserHtml = await chooserPageRes.text();
    expect(chooserHtml).toContain('data-quantid="account-chooser"');
    expect(chooserHtml).toContain('Choose an account');
    expect(chooserHtml).toContain('chooser@quantmail.in');
    expect(chooserHtml).not.toContain('chooser@example.com');
    expect(chooserHtml).toContain('Use another account');
    expect(chooserHtml).toContain('Remove');
    expect(chooserHtml).not.toContain('data-quantid="login-form"');

    const uid = new URL(chooserStart.interactionUrl).pathname.split('/').filter(Boolean).pop() ?? '';
    const origin = new URL(mini.base).origin;
    const chooseActive = await formPost(
      `${mini.base}/oidc/interaction/${uid}/choose`,
      { uid, account: userId },
      { origin, cookie: chooserStart.jar.header() },
    );
    expect(chooseActive.status).toBe(303);
    chooserStart.jar.store(chooseActive);
    const challengeForChoose = pkcePair();
    // The chosen interaction was created with its own PKCE challenge; complete it through its resume URL.
    const chooseCallback = await finishAfterLogin(
      mini.base,
      chooseActive.headers.get('location'),
      chooserStart.jar,
      'https://chooser.test/cb',
    );
    expect(chooseCallback.searchParams.get('code')).toBeTruthy();
    void challengeForChoose;

    // __other__ renders the password form.
    const otherStart = await startSelect();
    const otherPageRes = await getManual(otherStart.interactionUrl, otherStart.jar.header());
    expect(otherPageRes.status).toBe(200);
    const otherUid = new URL(otherStart.interactionUrl).pathname.split('/').filter(Boolean).pop() ?? '';
    const chooseOther = await formPost(
      `${mini.base}/oidc/interaction/${otherUid}/choose`,
      { uid: otherUid, account: '__other__' },
      { origin, cookie: otherStart.jar.header() },
    );
    expect(chooseOther.status).toBe(200);
    const otherHtml = await chooseOther.text();
    expect(otherHtml).toContain('data-quantid="login-form"');
    expect(otherHtml).toContain('id="identifier"');

    // intent=remove removes the remembered account and never logs in.
    const removeStart = await startSelect();
    const removeUid = new URL(removeStart.interactionUrl).pathname.split('/').filter(Boolean).pop() ?? '';
    const removeRes = await formPost(
      `${mini.base}/oidc/interaction/${removeUid}/choose`,
      { uid: removeUid, account: userId, intent: 'remove' },
      { origin, cookie: removeStart.jar.header() },
    );
    expect(removeRes.status).toBe(200);
    expect(removeRes.headers.get('location')).toBeNull();
    const removeHtml = await removeRes.text();
    expect(removeHtml).toContain('data-quantid="account-chooser"');
    expect(removeHtml).not.toContain('chooser@quantmail.in');
    expect(removeHtml).not.toContain('chooser@example.com');
    removeStart.jar.store(removeRes);
    const updatedValue = removeStart.jar.get(QID_ACCOUNTS_COOKIE);
    expect(updatedValue).toBeTruthy();
    expect(readAccountsCookie(`${QID_ACCOUNTS_COOKIE}=${updatedValue ?? ''}`, KEY_SECRET)).toEqual([]);

    // Signed-out entries render the password form (prefilled) and never bypass the password.
    const signedOutHeader = writeAccountsCookie(
      markAccountSignedOut(
        [
          {
            sub: userId,
            email: 'chooser@example.com',
            name: 'Chooser User',
            handle: 'chooser',
            active: true,
          },
        ],
        userId,
      ),
      KEY_SECRET,
    );
    const signedOutPair = signedOutHeader.split(';')[0] ?? '';
    const signedOutValue = signedOutPair.slice(signedOutPair.indexOf('=') + 1);
    const signedOutStart = await startSelect(signedOutValue);
    const signedOutPage = await getManual(signedOutStart.interactionUrl, signedOutStart.jar.header());
    expect(signedOutPage.status).toBe(200);
    expect(await signedOutPage.text()).toContain('data-quantid="account-chooser"');
    const signedOutUid = new URL(signedOutStart.interactionUrl).pathname.split('/').filter(Boolean).pop() ?? '';
    const chooseSignedOut = await formPost(
      `${mini.base}/oidc/interaction/${signedOutUid}/choose`,
      { uid: signedOutUid, account: userId },
      { origin, cookie: signedOutStart.jar.header() },
    );
    expect(chooseSignedOut.status).toBe(200);
    const signedOutChooseHtml = await chooseSignedOut.text();
    expect(signedOutChooseHtml).toContain('data-quantid="login-form"');
    expect(signedOutChooseHtml).toContain('value="chooser@quantmail.in"');
    expect(signedOutChooseHtml).not.toContain('chooser@example.com');

    // With no remembered accounts the chooser is skipped and the normal login page shows.
    const emptyStart = await startSelect('');
    const emptyPageRes = await getManual(emptyStart.interactionUrl, emptyStart.jar.header());
    expect(emptyPageRes.status).toBe(200);
    expect(await emptyPageRes.text()).toContain('data-quantid="login-form"');

    // An unknown account id is never allowed to skip the password either.
    const unknownUid = new URL(emptyStart.interactionUrl).pathname.split('/').filter(Boolean).pop() ?? '';
    const chooseUnknown = await formPost(
      `${mini.base}/oidc/interaction/${unknownUid}/choose`,
      { uid: unknownUid, account: userId },
      { origin, cookie: emptyStart.jar.header() },
    );
    expect(chooseUnknown.status).toBe(200);
    const unknownHtml = await chooseUnknown.text();
    expect(unknownHtml).toContain('data-quantid="login-form"');
    expect(unknownHtml).not.toContain('data-quantid="account-chooser"');

    // No remembered accounts at all: prompt=select_account shows the normal login page.
    const emptyJar = new CookieJar();
    const emptyChallenge = pkcePair();
    const emptyAuth = await getManual(
      `${mini.base}/oidc/auth?${new URLSearchParams(params(emptyChallenge.challenge, { prompt: 'select_account' })).toString()}`,
      emptyJar.header(),
    );
    expect(emptyAuth.status).toBe(303);
    emptyJar.store(emptyAuth);
    const emptyInteraction = new URL(emptyAuth.headers.get('location') ?? '', mini.base).href;
    const emptyPage = await getManual(emptyInteraction, emptyJar.header());
    expect(emptyPage.status).toBe(200);
    expect(await emptyPage.text()).toContain('data-quantid="login-form"');
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 4. Cross-subdomain SSO cookie bridge
// ---------------------------------------------------------------------------

describe('QuantID SSO upgrade: cross-subdomain qid_sso bridge', () => {
  function syntheticRequest(host: string): IncomingMessage {
    return { headers: { host } } as unknown as IncomingMessage;
  }

  function syntheticResponse(): { res: ServerResponse; cookies: string[] } {
    const headers = new Map<string, string | string[]>();
    const cookies: string[] = [];
    const res = {
      setHeader(name: string, value: string | string[]) {
        const key = name.toLowerCase();
        headers.set(key, value);
        if (key === 'set-cookie') {
          cookies.splice(0, cookies.length, ...(Array.isArray(value) ? value.map(String) : [String(value)]));
        }
      },
      getHeader(name: string) {
        return headers.get(name.toLowerCase());
      },
    } as unknown as ServerResponse;
    return { res, cookies };
  }

  it('establishes a signed qid_sso cookie and lists the account for /oidc/auth, then rejects it after revocation/tampering/expiry', async () => {
    const dir = makeTempDir();
    const userId = 'usr_sso';
    const { port } = createMiniPort([
      {
        id: userId,
        email: 'sso@example.com',
        handle: 'ssouser',
        displayName: 'SSO User',
        password: PASSWORD,
        groups: [],
      },
    ]);
    const mini = await startMiniServer(
      devConfig(dir, [publicClient('sso-client', 'https://sso.test/cb')]),
      port,
    );

    const req = syntheticRequest('quantmail.in');
    const { res, cookies } = syntheticResponse();
    await mini.handler.establishSsoSession(userId, req, res);
    const setCookie = cookies.find((cookie) => cookie.startsWith('qid_sso=')) ?? '';
    expect(setCookie).toContain('qid_sso=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Domain=quantmail.in');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('Max-Age=1209600');
    const ssoPair = setCookie.split(';')[0] ?? '';
    const ssoValue = ssoPair.slice('qid_sso='.length);
    expect(ssoValue.split('.')).toHaveLength(2);

    const challenge = pkcePair();
    const params = {
      client_id: 'sso-client',
      response_type: 'code',
      redirect_uri: 'https://sso.test/cb',
      scope: 'openid',
      state: 'sso-state',
      code_challenge: challenge.challenge,
      code_challenge_method: 'S256',
    };
    const ssoJar = new CookieJar();
    ssoJar.set('qid_sso', ssoValue);
    const flow = await runAuthorization(mini.base, params, { jar: ssoJar, chooseAccount: userId });
    expect(flow.sawChooser).toBe(false);
    expect(flow.sawConsent).toBe(true);
    expect(flow.sawLogin).toBe(false);
    const callbackCode = flow.callback.searchParams.get('code') ?? '';
    expect(callbackCode).toBeTruthy();
    // Auto-continuing the fresh single-account SSO session established the provider session.
    expect(flow.jar.get('_session')).toBeTruthy();
    expect(flow.jar.get('_session.sig')).toBeTruthy();
    const tokens = await exchangeCode(mini.base, {
      grant_type: 'authorization_code',
      code: callbackCode,
      redirect_uri: 'https://sso.test/cb',
      client_id: 'sso-client',
      code_verifier: challenge.verifier,
    });
    expect(tokens.status).toBe(200);
    expect(decodeJwt(String(tokens.json['id_token'] ?? '')).payload['sub']).toBe(userId);

    // Explicit prompt=select_account still shows the chooser even with a fresh live session.
    const explicitSelect = await runAuthorization(
      mini.base,
      { ...params, prompt: 'select_account', state: 'sso-select' },
      { jar: flow.jar, chooseAccount: userId },
    );
    expect(explicitSelect.sawChooser).toBe(true);
    expect(explicitSelect.callback.searchParams.get('code')).toBeTruthy();

    // prompt=none stays silent for the signed-in account.
    const silent = await runAuthorization(mini.base, { ...params, prompt: 'none' }, { jar: flow.jar });
    expect(silent.sawChooser).toBe(false);
    expect(silent.callback.searchParams.get('code')).toBeTruthy();

    // Clear helper expires the cookie with matching domain.
    const clearReq = syntheticRequest('id.quantmail.in');
    const cleared = syntheticResponse();
    mini.handler.clearSsoSession(clearReq, cleared.res);
    const clearCookie = cleared.cookies.find((cookie) => cookie.startsWith('qid_sso=')) ?? '';
    expect(clearCookie).toContain('Max-Age=0');
    expect(clearCookie).toContain('Domain=quantmail.in');

    // Revocation invalidates the old qid_sso cookie.
    mini.handler.revokeAccount(userId);
    const revokedJar = new CookieJar();
    revokedJar.set('qid_sso', ssoValue);
    const revokedChallenge = pkcePair();
    const revokedAuth = await getManual(
      `${mini.base}/oidc/auth?${new URLSearchParams({
        ...params,
        code_challenge: revokedChallenge.challenge,
        state: 'revoked-state',
      }).toString()}`,
      revokedJar.header(),
    );
    expect(revokedAuth.status).toBe(303);
    const revokedLocation = revokedAuth.headers.get('location') ?? '';
    expect(revokedLocation).toContain('/oidc/interaction/');
    revokedJar.store(revokedAuth);
    const revokedPage = await getManual(new URL(revokedLocation, mini.base).href, revokedJar.header());
    expect(revokedPage.status).toBe(200);
    expect(await revokedPage.text()).toContain('data-quantid="login-form"');

    // Fresh SSO cookie (issued after revocation) works, but a tampered signature is rejected.
    const freshPair = syntheticResponse();
    await mini.handler.establishSsoSession(userId, syntheticRequest('quantmail.in'), freshPair.res);
    const freshCookie = freshPair.cookies.find((cookie) => cookie.startsWith('qid_sso=')) ?? '';
    const freshValue = (freshCookie.split(';')[0] ?? '').slice('qid_sso='.length);
    const tampered = `${freshValue.slice(0, -1)}${freshValue.endsWith('A') ? 'B' : 'A'}`;
    const tamperedJar = new CookieJar();
    tamperedJar.set('qid_sso', tampered);
    const tamperedChallenge = pkcePair();
    const tamperedAuth = await getManual(
      `${mini.base}/oidc/auth?${new URLSearchParams({
        ...params,
        code_challenge: tamperedChallenge.challenge,
        state: 'tampered-state',
      }).toString()}`,
      tamperedJar.header(),
    );
    expect(tamperedAuth.status).toBe(303);
    expect(tamperedAuth.headers.get('location') ?? '').toContain('/oidc/interaction/');
    tamperedJar.store(tamperedAuth);
    const tamperedPage = await getManual(
      new URL(tamperedAuth.headers.get('location') ?? '', mini.base).href,
      tamperedJar.header(),
    );
    expect(await tamperedPage.text()).toContain('data-quantid="login-form"');
  }, 30_000);

  it('rejects an expired qid_sso cookie', async () => {
    const dir = makeTempDir();
    const userId = 'usr_sso_exp';
    const { port } = createMiniPort([
      {
        id: userId,
        email: 'expired@example.com',
        handle: 'expireduser',
        displayName: 'Expired User',
        password: PASSWORD,
        groups: [],
      },
    ]);
    let clock = 1_800_000_000_000;
    const mini = await startMiniServer(
      devConfig(dir, [publicClient('sso-exp-client', 'https://sso.test/cb')]),
      port,
      { now: () => clock },
    );
    const syntheticReq = { headers: { host: 'quantmail.in' } } as unknown as IncomingMessage;
    const captured: string[] = [];
    const syntheticRes = {
      setHeader(name: string, value: string | string[]) {
        if (name.toLowerCase() === 'set-cookie') {
          captured.splice(0, captured.length, ...(Array.isArray(value) ? value.map(String) : [String(value)]));
        }
      },
      getHeader() {
        return captured;
      },
    } as unknown as ServerResponse;
    await mini.handler.establishSsoSession(userId, syntheticReq, syntheticRes);
    const cookie = captured.find((item) => item.startsWith('qid_sso=')) ?? '';
    const value = (cookie.split(';')[0] ?? '').slice('qid_sso='.length);
    expect(value.split('.')).toHaveLength(2);

    // Past the 5-minute fresh-login window (still valid <14d), the chooser is shown with canonical QuantMail.
    clock += 6 * 60 * 1000;
    const staleJar = new CookieJar();
    staleJar.set('qid_sso', value);
    const staleChallenge = pkcePair();
    const staleAuth = await getManual(
      `${mini.base}/oidc/auth?${new URLSearchParams({
        client_id: 'sso-exp-client',
        response_type: 'code',
        redirect_uri: 'https://sso.test/cb',
        scope: 'openid',
        state: 'stale-state',
        code_challenge: staleChallenge.challenge,
        code_challenge_method: 'S256',
      }).toString()}`,
      staleJar.header(),
    );
    expect(staleAuth.status).toBe(303);
    staleJar.store(staleAuth);
    const stalePage = await getManual(new URL(staleAuth.headers.get('location') ?? '', mini.base).href, staleJar.header());
    const staleHtml = await stalePage.text();
    expect(staleHtml).toContain('data-quantid="account-chooser"');
    expect(staleHtml).toContain('expireduser@quantmail.in');
    expect(staleHtml).not.toContain('expired@example.com');

    clock += 15 * 24 * 60 * 60 * 1000;
    const jar = new CookieJar();
    jar.set('qid_sso', value);
    const challenge = pkcePair();
    const auth = await getManual(
      `${mini.base}/oidc/auth?${new URLSearchParams({
        client_id: 'sso-exp-client',
        response_type: 'code',
        redirect_uri: 'https://sso.test/cb',
        scope: 'openid',
        state: 'expired-state',
        code_challenge: challenge.challenge,
        code_challenge_method: 'S256',
      }).toString()}`,
      jar.header(),
    );
    expect(auth.status).toBe(303);
    const location = auth.headers.get('location') ?? '';
    expect(location).toContain('/oidc/interaction/');
    jar.store(auth);
    const page = await getManual(new URL(location, mini.base).href, jar.header());
    expect(await page.text()).toContain('data-quantid="login-form"');
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 5. Account portal, standalone /oidc/login, portal APIs and grants
// ---------------------------------------------------------------------------

describe('QuantID SSO upgrade: standalone login and /account portal', () => {
  it('redirects unauthenticated /account, logs in standalone, manages TOTP, grants and sign-out everywhere', async () => {
    const dir = makeTempDir();
    const userId = 'usr_portal';
    const { port, state } = createMiniPort([
      {
        id: userId,
        email: 'portal@example.com',
        handle: 'portaluser',
        displayName: 'Portal User',
        password: PASSWORD,
        groups: ['quant-admins'],
        updatedAt: 1_700_000_100_000,
      },
    ]);
    state.activity.push({ at: Date.now() - 5_000, event: 'existing-event', ip: null, userAgent: null });
    state.sessions.push({ id: 'sess_1', label: 'Browser session', createdAt: Date.now() - 10_000, lastSeenAt: Date.now(), kind: 'browser', current: true });
    state.passkeys.push({ id: 'pk_1', name: 'Laptop passkey', createdAt: Date.now() - 20_000, lastUsedAt: null });

    const mini = await startMiniServer(
      devConfig(dir, [publicClient('portal-client', 'https://portal.test/cb')]),
      port,
    );

    const unauth = await getManual(`${mini.base}/account`);
    expect(unauth.status).toBe(303);
    expect(new URL(unauth.headers.get('location') ?? '', mini.base).pathname).toBe('/oidc/login');

    const loginPage = await getManual(`${mini.base}/oidc/login`);
    expect(loginPage.status).toBe(200);
    const loginPageHtml = await loginPage.text();
    expect(loginPageHtml).toContain('data-quantid="login-form"');
    expect(loginPageHtml).toContain('id="identifier"');
    expect(loginPageHtml).toContain('id="password"');
    expect(loginPageHtml).toContain('background:#0B0D12');
    expect(loginPageHtml).not.toContain('Quant ID');

    const crossOriginLogin = await formPost(
      `${mini.base}/oidc/login`,
      { identifier: 'portaluser', password: PASSWORD, return_to: '/account' },
      { origin: 'https://evil.example' },
    );
    expect(crossOriginLogin.status).toBe(403);

    // Open redirect attempts are sanitized back to /account.
    const openRedirect = await formPost(
      `${mini.base}/oidc/login`,
      { identifier: 'portaluser', password: PASSWORD, return_to: 'https://evil.example/phish' },
      { origin: mini.base },
    );
    expect(openRedirect.status).toBe(303);
    expect(openRedirect.headers.get('location')).toBe('/account');

    const login = await formPost(
      `${mini.base}/oidc/login`,
      { identifier: 'portaluser', password: PASSWORD, return_to: '/account' },
      { origin: mini.base },
    );
    expect(login.status).toBe(303);
    expect(login.headers.get('location')).toBe('/account');
    const loginCookies = login.headers.getSetCookie();
    expect(loginCookies.some((cookie) => cookie.startsWith('_session='))).toBe(true);
    expect(loginCookies.some((cookie) => cookie.startsWith('_session.sig='))).toBe(true);
    expect(loginCookies.some((cookie) => cookie.startsWith('qid_sso='))).toBe(true);
    expect(loginCookies.some((cookie) => cookie.startsWith(`${QID_ACCOUNTS_COOKIE}=`))).toBe(true);
    const jar = new CookieJar();
    jar.store(login);

    const accountRes = await getManual(`${mini.base}/account`, jar.header());
    expect(accountRes.status).toBe(200);
    const accountHtml = await accountRes.text();
    expect(accountHtml).toContain('data-portal-panel="profile"');
    expect(accountHtml).toContain('portal@example.com');
    expect(accountHtml).toContain('Portal User');
    expect(accountHtml).toContain('Devices &#38; Sessions');
    expect(accountHtml).toContain('Connected Apps');
    expect(accountHtml).not.toContain('Quant ID');
    const csrf = extractCsrf(accountHtml);

    // Login activity was recorded via recordPortalActivity.
    const securityRes = await getManual(`${mini.base}/account?tab=security`, jar.header());
    expect(securityRes.status).toBe(200);
    const securityHtml = await securityRes.text();
    expect(securityHtml).toContain('sign_in');
    expect(securityHtml).toContain('existing-event');
    expect(securityHtml).toContain('Laptop passkey');
    const devicesRes = await getManual(`${mini.base}/account?tab=devices`, jar.header());
    expect(devicesRes.status).toBe(200);
    expect(await devicesRes.text()).toContain('Browser session');
    const activity = listPortalActivity(dir, userId);
    expect(activity.some((item) => item.event === 'sign_in')).toBe(true);

    // CSRF and same-origin enforcement on portal APIs.
    const noCsrf = await formPost(
      `${mini.base}/oidc/account/api/totp/begin`,
      {},
      { origin: mini.base, cookie: jar.header() },
    );
    expect(noCsrf.status).toBe(403);
    const evilOrigin = await formPost(
      `${mini.base}/oidc/account/api/totp/begin`,
      { csrf },
      { origin: 'https://evil.example', cookie: jar.header() },
    );
    expect(evilOrigin.status).toBe(403);

    // TOTP enrollment through portal APIs.
    const beginRes = await formPost(
      `${mini.base}/oidc/account/api/totp/begin`,
      { csrf },
      { origin: mini.base, cookie: jar.header() },
    );
    expect(beginRes.status).toBe(200);
    const beginHtml = await beginRes.text();
    expect(beginHtml).toContain('data-portal="totp-setup"');
    const secret = extractTotpSecret(beginHtml);
    const enrollmentStep = Math.floor(Date.now() / 1000 / 30);
    const confirmRes = await formPost(
      `${mini.base}/oidc/account/api/totp/confirm`,
      { csrf, code: generateTotp(secret, { timeStep: enrollmentStep }) },
      { origin: mini.base, cookie: jar.header() },
    );
    expect(confirmRes.status).toBe(200);
    const confirmHtml = await confirmRes.text();
    expect(confirmHtml).toContain('data-portal="recovery-codes"');
    const recoveryCodes = [...confirmHtml.matchAll(/<li><code>([^<]+)<\/code><\/li>/g)].map((match) => match[1] ?? '');
    expect(recoveryCodes.length).toBeGreaterThanOrEqual(10);
    const enabledPage = await getManual(`${mini.base}/account?tab=security`, jar.header());
    expect(await enabledPage.text()).toContain('Disable authenticator');

    // Connect an app and check the connected-apps list shows granted scopes.
    const challenge = pkcePair();
    const appFlow = await runAuthorization(
      mini.base,
      {
        client_id: 'portal-client',
        response_type: 'code',
        redirect_uri: 'https://portal.test/cb',
        scope: 'openid profile email',
        state: 'portal-app-state',
        code_challenge: challenge.challenge,
        code_challenge_method: 'S256',
      },
      { identifier: 'portaluser', password: PASSWORD, recoveryCode: recoveryCodes[0] },
    );
    const appTokens = await exchangeCode(mini.base, {
      grant_type: 'authorization_code',
      code: appFlow.callback.searchParams.get('code') ?? '',
      redirect_uri: 'https://portal.test/cb',
      client_id: 'portal-client',
      code_verifier: challenge.verifier,
    });
    expect(appTokens.status).toBe(200);
    const appAccessToken = String(appTokens.json['access_token'] ?? '');
    const appsRes = await getManual(`${mini.base}/account?tab=apps`, jar.header());
    expect(appsRes.status).toBe(200);
    const appsHtml = await appsRes.text();
    expect(appsHtml).toContain('data-grant-client-id="portal-client"');
    expect(appsHtml).toContain('>profile<');
    expect(appsHtml).toContain('>email<');

    const revokeRes = await formPost(
      `${mini.base}/oidc/account/api/grants/portal-client/revoke`,
      { csrf },
      { origin: mini.base, cookie: jar.header() },
    );
    expect(revokeRes.status).toBe(303);
    expect(revokeRes.headers.get('location') ?? '').toContain('notice=grant_revoked');
    const userinfoAfterRevoke = await fetch(`${mini.issuer}/me`, {
      headers: { authorization: `Bearer ${appAccessToken}` },
    });
    expect(userinfoAfterRevoke.status).toBe(401);
    const appsAfterRevoke = await getManual(`${mini.base}/account?tab=apps`, jar.header());
    expect(await appsAfterRevoke.text()).not.toContain('data-grant-client-id="portal-client"');

    // Account API grant lookup should be empty now but can be re-created for sign-out-everywhere check.
    const challenge2 = pkcePair();
    const appFlow2 = await runAuthorization(
      mini.base,
      {
        client_id: 'portal-client',
        response_type: 'code',
        redirect_uri: 'https://portal.test/cb',
        scope: 'openid',
        state: 'portal-app-state-2',
        code_challenge: challenge2.challenge,
        code_challenge_method: 'S256',
      },
      { identifier: 'portaluser', password: PASSWORD, recoveryCode: recoveryCodes[1] },
    );
    const appTokens2 = await exchangeCode(mini.base, {
      grant_type: 'authorization_code',
      code: appFlow2.callback.searchParams.get('code') ?? '',
      redirect_uri: 'https://portal.test/cb',
      client_id: 'portal-client',
      code_verifier: challenge2.verifier,
    });
    expect(appTokens2.status).toBe(200);

    const signOut = await formPost(
      `${mini.base}/oidc/account/api/sessions/sign-out-everywhere`,
      { csrf },
      { origin: mini.base, cookie: jar.header() },
    );
    expect(signOut.status).toBe(303);
    expect(state.revokeAllAuthSessionsCalls).toBe(1);
    expect(signOut.headers.getSetCookie().some((cookie) => cookie.startsWith('qid_sso=') && cookie.includes('Max-Age=0'))).toBe(true);
    expect(signOut.headers.getSetCookie().some((cookie) => cookie.startsWith('_session=') && cookie.includes('Max-Age=0'))).toBe(true);
    const signedOutRemembered = signOut.headers.getSetCookie().find((cookie) => cookie.startsWith(`${QID_ACCOUNTS_COOKIE}=`));
    if (signedOutRemembered) {
      const pair = signedOutRemembered.split(';')[0] ?? '';
      const entries = readAccountsCookie(pair, KEY_SECRET);
      expect(entries.every((entry) => entry.active === false)).toBe(true);
    }
    const userinfoAfterSignOut = await fetch(`${mini.issuer}/me`, {
      headers: { authorization: `Bearer ${String(appTokens2.json['access_token'] ?? '')}` },
    });
    expect(userinfoAfterSignOut.status).toBe(401);
    jar.store(signOut);
    const afterSignOut = await getManual(`${mini.base}/account`, jar.header());
    expect(afterSignOut.status).toBe(303);
    expect(new URL(afterSignOut.headers.get('location') ?? '', mini.base).pathname).toBe('/oidc/login');
  }, 60_000);

  it('enforces TOTP 2FA on POST /v1/auth/login before minting session or qid_sso cookie', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'qid.db');
    const { url } = await startMailServer({
      dev: true,
      keySecret: KEY_SECRET,
      cookieKeys: [KEY_SECRET],
      dbPath,
      dataDir: dir,
      clients: [publicClient('totp-login-client', PUBLIC_REDIRECT)],
    });
    const { userId, email } = await signupMailUser(url, 'totploginuser');

    // Enroll TOTP directly in the shared QuantID database.
    const totpStore = new TotpStore({ dbPath, keySecret: KEY_SECRET });
    const enrollment = totpStore.beginEnrollment(userId, email);
    const step = Math.floor(Date.now() / 1000 / 30);
    totpStore.confirmEnrollment(userId, generateTotp(enrollment.secret, { timeStep: step }));
    totpStore.close();

    // 1. Password only -> 401 TOTP_REQUIRED, no token, no qid_sso cookie.
    const noCodeRes = await fetch(`${url}/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'totploginuser', password: PASSWORD }),
    });
    expect(noCodeRes.status).toBe(401);
    const noCodeJson = (await noCodeRes.json()) as { error?: { code?: string }; token?: string; totpRequired?: boolean };
    expect(noCodeJson.error?.code).toBe('TOTP_REQUIRED');
    expect(noCodeJson.totpRequired).toBe(true);
    expect(noCodeJson.token).toBeUndefined();
    expect(noCodeRes.headers.getSetCookie().some((c) => c.startsWith('qid_sso='))).toBe(false);

    // 2. Wrong TOTP code -> 401 INVALID_TOTP, no token, no qid_sso cookie.
    const badCodeRes = await fetch(`${url}/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'totploginuser', password: PASSWORD, totpCode: '000000' }),
    });
    expect(badCodeRes.status).toBe(401);
    const badCodeJson = (await badCodeRes.json()) as { error?: { code?: string }; token?: string };
    expect(badCodeJson.error?.code).toBe('INVALID_TOTP');
    expect(badCodeJson.token).toBeUndefined();
    expect(badCodeRes.headers.getSetCookie().some((c) => c.startsWith('qid_sso='))).toBe(false);

    // 3. Valid TOTP code -> 200, session token issued, qid_sso established.
    const nextCode = generateTotp(enrollment.secret, { timeStep: step + 1 });
    const okRes = await fetch(`${url}/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'totploginuser', password: PASSWORD, totpCode: nextCode }),
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { token?: string };
    expect(typeof okJson.token).toBe('string');
    expect(okRes.headers.getSetCookie().some((c) => c.startsWith('qid_sso='))).toBe(true);
  }, 30_000);
});
