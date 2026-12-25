/**
 * Tests for Drive signed share links: hashed token storage, public resolve without bearer auth,
 * 5-minute presigned R2 download, optional scrypt password, download toggle, expiry, revocation,
 * and cross-owner isolation.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { RouteError, type RouteContext } from '../src/route-context.js';
import {
  DEFAULT_DRIVE_BUCKET,
  DRIVE_DOWNLOAD_PRESIGN_TTL_SECONDS,
  hashShareToken,
  registerDriveRoutes,
  type DriveConfig,
  type DriveRoutes,
} from '../src/drive/index.js';

const CFG: DriveConfig = {
  accountId: 'acct123',
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  bucket: DEFAULT_DRIVE_BUCKET,
};

interface Res {
  status: number;
  body: any;
  headers: Record<string, string>;
}

async function call(
  routes: DriveRoutes,
  ownerId: string,
  method: string,
  url: string,
  jsonBody?: unknown,
  reqHeaders: Record<string, string> = {},
): Promise<Res> {
  const parsed = new URL(url, 'http://localhost');
  let out: Res | null = null;
  const ctx: RouteContext = {
    method,
    pathname: parsed.pathname,
    query: parsed.searchParams,
    ownerId,
    req: { headers: reqHeaders } as unknown as RouteContext['req'],
    res: {} as RouteContext['res'],
    readJson: async () => (jsonBody ?? {}) as Record<string, unknown>,
    sendJson: (status, payload, headers) => {
      out = { status, body: payload, headers: headers ?? {} };
    },
    sendRaw: (status, raw, headers) => {
      out = { status, body: raw, headers };
    },
  };
  try {
    const handled = await routes.handle(ctx);
    if (!handled) return { status: -1, body: undefined, headers: {} };
  } catch (err) {
    if (err instanceof RouteError) return { status: err.status, body: { error: { code: err.code, message: err.message } }, headers: {} };
    throw err;
  }
  if (!out) throw new Error('no response written');
  return out;
}

/** Invokes handlePublic with NO ownerId (no bearer session), matching server.ts before the auth gate. */
async function callPublic(
  routes: DriveRoutes,
  method: string,
  url: string,
  jsonBody?: unknown,
  reqHeaders: Record<string, string> = {},
): Promise<Res> {
  const parsed = new URL(url, 'http://localhost');
  let out: Res | null = null;
  const ctx = {
    method,
    pathname: parsed.pathname,
    query: parsed.searchParams,
    req: { headers: reqHeaders } as unknown as RouteContext['req'],
    res: {} as RouteContext['res'],
    readJson: async () => (jsonBody ?? {}) as Record<string, unknown>,
    sendJson: (status: number, payload: unknown, headers?: Record<string, string>) => {
      out = { status, body: payload, headers: headers ?? {} };
    },
    sendRaw: (status: number, raw: Buffer | string, headers: Record<string, string>) => {
      out = { status, body: raw, headers };
    },
  };
  try {
    const handled = await routes.handlePublic(ctx);
    if (!handled) return { status: -1, body: undefined, headers: {} };
  } catch (err) {
    if (err instanceof RouteError) return { status: err.status, body: { error: { code: err.code, message: err.message } }, headers: {} };
    throw err;
  }
  if (!out) throw new Error('no response written');
  return out;
}

const open: DriveRoutes[] = [];
afterEach(() => {
  for (const r of open.splice(0)) r.close();
});

describe('Drive signed share links', () => {
  it('resolves publicly without a bearer token, downloads through R2, and enforces password, expiry and revocation', async () => {
    const objects = new Map<string, { size: number; body: string }>();
    const keyOf = (url: string) => decodeURIComponent(new URL(url).pathname.replace(/^\/quantmail-drive\//, ''));
    const fetchImpl = (async (input: any, init?: any) => {
      const method = String(init?.method ?? 'GET').toUpperCase();
      const key = keyOf(String(input));
      if (method === 'PUT') {
        const body = String(init?.body ?? '');
        objects.set(key, { size: Number(init?.headers?.['Content-Length'] ?? body.length), body });
        return new Response(null, { status: 200 });
      }
      if (method === 'HEAD') {
        const obj = objects.get(key);
        return obj ? new Response(null, { status: 200, headers: { 'content-length': String(obj.size) } }) : new Response(null, { status: 404 });
      }
      if (method === 'GET') {
        const obj = objects.get(key);
        return obj ? new Response(obj.body, { status: 200 }) : new Response(null, { status: 404 });
      }
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;

    const clock = { ms: Date.UTC(2026, 11, 24, 12, 0, 0) };
    const routes = registerDriveRoutes({
      dbPath: ':memory:',
      config: CFG,
      now: () => new Date(clock.ms),
      fetchImpl,
      cleanupIntervalMs: 0,
    });
    open.push(routes);

    // Non-share path is ignored by handlePublic.
    expect((await callPublic(routes, 'GET', '/v1/drive/files')).status).toBe(-1);

    // Alice uploads a file.
    const up = await call(routes, 'alice', 'POST', '/v1/drive/uploads', { name: 'contract.pdf', size: 15, mime: 'application/pdf' });
    const fileId = up.body.upload.id as string;
    await fetchImpl(up.body.url, { method: 'PUT', headers: up.body.headers, body: 'SIGNED-CONTRACT' });
    await call(routes, 'alice', 'POST', `/v1/drive/uploads/${fileId}/complete`);

    // Create expiring password-protected share link (TTL 10 minutes).
    const created = await call(routes, 'alice', 'POST', `/v1/drive/files/${fileId}/shares`, {
      expiresInSeconds: 600,
      allowDownload: true,
      password: 'horse-battery-staple',
    });
    expect(created.status).toBe(201);
    const token = created.body.token as string;
    const shareId = created.body.share.id as string;
    expect(token.startsWith('qds_')).toBe(true);
    expect(created.body.share).toMatchObject({ fileId, role: 'viewer', allowDownload: true, hasPassword: true, revokedAt: null });

    // Only the SHA-256 hash is stored in SQLite; the raw token never touches the DB.
    const row = routes.store.db.prepare('SELECT token_hash, password_hash FROM drive_share_links WHERE id = ?').get(shareId) as {
      token_hash: string;
      password_hash: string;
    };
    expect(row.token_hash).toBe(hashShareToken(token));
    expect(row.token_hash).not.toBe(token);
    expect(row.password_hash).not.toContain('horse-battery-staple');

    // Missing password -> 401; wrong or oversized password -> 403.
    expect((await callPublic(routes, 'GET', `/v1/drive/shares/resolve/${token}`)).status).toBe(401);
    expect((await callPublic(routes, 'POST', `/v1/drive/shares/resolve/${token}`, { password: 'wrong' })).status).toBe(403);
    expect((await callPublic(routes, 'POST', `/v1/drive/shares/resolve/${token}`, { password: 'x'.repeat(300) })).status).toBe(403);

    // Correct password resolves publicly (no bearer token!) and yields a 5-min presigned R2 URL without leaking createdBy.
    const resolved = await callPublic(routes, 'POST', `/v1/drive/shares/resolve/${token}`, { password: 'horse-battery-staple' });
    expect(resolved.status).toBe(200);
    expect(resolved.body.share.createdBy).toBeUndefined();
    expect(resolved.body.file).toMatchObject({ id: fileId, name: 'contract.pdf', size: 15, mime: 'application/pdf', version: 1 });
    expect(resolved.body.download.expiresInSeconds).toBe(DRIVE_DOWNLOAD_PRESIGN_TTL_SECONDS);
    expect(resolved.body.download.url).toContain('X-Amz-Expires=300');
    expect(keyOf(resolved.body.download.url)).toBe(`alice/${fileId}`);

    // End-to-end download through the single R2 adapter returns the file bytes.
    const dlRes = await fetchImpl(resolved.body.download.url, { method: 'GET' });
    expect(dlRes.status).toBe(200);
    expect(await dlRes.text()).toBe('SIGNED-CONTRACT');

    // Also works with GET + x-share-password header.
    const viaHeader = await callPublic(routes, 'GET', `/v1/drive/shares/resolve/${token}`, undefined, {
      'x-share-password': 'horse-battery-staple',
    });
    expect(viaHeader.status).toBe(200);

    // Bob cannot list or revoke Alice's shares (404).
    expect((await call(routes, 'bob', 'GET', `/v1/drive/files/${fileId}/shares`)).status).toBe(404);
    expect((await call(routes, 'bob', 'DELETE', `/v1/drive/shares/${shareId}`)).status).toBe(404);

    // Alice revokes -> resolve returns the SAME 404 as an unknown token (#97 item 6).
    const revoked = await call(routes, 'alice', 'DELETE', `/v1/drive/shares/${shareId}`);
    expect(revoked.status).toBe(200);
    expect(revoked.body.share.revokedAt).toBeTruthy();

    const afterRevoke = await callPublic(routes, 'GET', `/v1/drive/shares/resolve/${token}`, undefined, {
      'x-share-password': 'horse-battery-staple',
    });
    const unknown = await callPublic(routes, 'GET', `/v1/drive/shares/resolve/qds_${'a'.repeat(43)}`);
    expect(afterRevoke.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(afterRevoke.body).toEqual(unknown.body);

    // View-only link (allowDownload: false) + expiry check.
    const viewOnly = await call(routes, 'alice', 'POST', `/v1/drive/files/${fileId}/shares`, {
      expiresInSeconds: 120,
      allowDownload: false,
    });
    expect(viewOnly.status).toBe(201);
    const vToken = viewOnly.body.token as string;

    const meta = await callPublic(routes, 'GET', `/v1/drive/shares/resolve/${vToken}`);
    expect(meta.status).toBe(200);
    expect(meta.body.download).toBeUndefined();

    const blockedDl = await callPublic(routes, 'GET', `/v1/drive/shares/resolve/${vToken}?download=1`);
    expect(blockedDl.status).toBe(403);
    expect(blockedDl.body.error.code).toBe('DOWNLOAD_DISABLED');

    // Empty expiresAt string is treated as omitted (falls back to default TTL, never 500).
    const emptyExpiry = await call(routes, 'alice', 'POST', `/v1/drive/files/${fileId}/shares`, { expiresAt: '' });
    expect(emptyExpiry.status).toBe(201);
    expect(emptyExpiry.body.share.expiresAt).toBeTruthy();

    // Advance past expiry -> same 404.
    clock.ms += 121_000;
    const expired = await callPublic(routes, 'GET', `/v1/drive/shares/resolve/${vToken}`);
    expect(expired.status).toBe(404);
    expect(expired.body).toEqual(unknown.body);
  });

  it('prevents a token from owner A from ever reaching owner B files (#97 item 6)', async () => {
    const fetchImpl = (async (_input: any, init?: any) =>
      init?.method === 'HEAD' ? new Response(null, { status: 200, headers: { 'content-length': '5' } }) : new Response(null, { status: 204 })) as unknown as typeof fetch;
    const routes = registerDriveRoutes({ dbPath: ':memory:', config: CFG, fetchImpl, cleanupIntervalMs: 0 });
    open.push(routes);

    const aUp = await call(routes, 'alice', 'POST', '/v1/drive/uploads', { name: 'a.txt', size: 5 });
    const aId = aUp.body.upload.id as string;
    await call(routes, 'alice', 'POST', `/v1/drive/uploads/${aId}/complete`);

    const bUp = await call(routes, 'bob', 'POST', '/v1/drive/uploads', { name: 'b.txt', size: 5 });
    const bId = bUp.body.upload.id as string;
    await call(routes, 'bob', 'POST', `/v1/drive/uploads/${bId}/complete`);

    // Alice cannot create a share on Bob's file.
    expect((await call(routes, 'alice', 'POST', `/v1/drive/files/${bId}/shares`, {})).status).toBe(404);

    // Even if a share row owned by Alice were pointed at Bob's file id, resolve binds owner_id + file_id and fails 404.
    const aShare = await call(routes, 'alice', 'POST', `/v1/drive/files/${aId}/shares`, {});
    routes.store.db.prepare('UPDATE drive_share_links SET file_id = ? WHERE id = ?').run(bId, aShare.body.share.id);
    const cross = await callPublic(routes, 'GET', `/v1/drive/shares/resolve/${aShare.body.token}`);
    expect(cross.status).toBe(404);
  });
});
