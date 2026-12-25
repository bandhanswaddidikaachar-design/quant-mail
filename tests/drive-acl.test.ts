/**
 * Tests for Drive ACL enforcement across the full role matrix: owner, editor, viewer, and no access
 * (including expiry, revocation, and owner-key preservation when an editor writes a new version).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RouteError, type RouteContext } from '../src/route-context.js';
import { DEFAULT_DRIVE_BUCKET, DRIVE_MULTIPART_MIN_PART_BYTES, registerDriveRoutes, type DriveConfig, type DriveRoutes } from '../src/drive/index.js';

const CFG: DriveConfig = {
  accountId: 'acct123',
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  bucket: DEFAULT_DRIVE_BUCKET,
  defaultLimitBytes: 50 * 1024 * 1024,
};

interface Res {
  status: number;
  body: any;
}

async function call(routes: DriveRoutes, ownerId: string, method: string, url: string, jsonBody?: unknown): Promise<Res> {
  const parsed = new URL(url, 'http://localhost');
  let out: Res | null = null;
  const ctx: RouteContext = {
    method,
    pathname: parsed.pathname,
    query: parsed.searchParams,
    ownerId,
    req: { headers: {} } as unknown as RouteContext['req'],
    res: {} as RouteContext['res'],
    readJson: async () => (jsonBody ?? {}) as Record<string, unknown>,
    sendJson: (status, payload) => {
      out = { status, body: payload };
    },
    sendRaw: (status, raw) => {
      out = { status, body: raw };
    },
  };
  try {
    const handled = await routes.handle(ctx);
    if (!handled) return { status: -1, body: undefined };
  } catch (err) {
    if (err instanceof RouteError) return { status: err.status, body: { error: { code: err.code, message: err.message } } };
    throw err;
  }
  if (!out) throw new Error('no response written');
  return out;
}

function makeFakeR2() {
  const objects = new Map<string, number>();
  const multiparts = new Map<string, { key: string; parts: Map<number, { size: number; etag: string }> }>();
  let seq = 0;
  const keyOf = (url: string) => decodeURIComponent(new URL(url).pathname.replace(/^\/quantmail-drive\//, ''));
  const fetchImpl = (async (input: any, init?: any) => {
    const parsed = new URL(String(input));
    const method = String(init?.method ?? 'GET').toUpperCase();
    const key = keyOf(String(input));
    if (method === 'POST' && parsed.searchParams.has('uploads')) {
      const uid = `up-${++seq}`;
      multiparts.set(uid, { key, parts: new Map() });
      return new Response(`<InitiateMultipartUploadResult><UploadId>${uid}</UploadId></InitiateMultipartUploadResult>`, { status: 200 });
    }
    if (method === 'GET' && parsed.searchParams.has('uploadId')) {
      const mp = multiparts.get(parsed.searchParams.get('uploadId')!);
      if (!mp || mp.key !== key) return new Response(null, { status: 404 });
      const xml = [...mp.parts.entries()]
        .map(([n, p]) => `<Part><PartNumber>${n}</PartNumber><ETag>${p.etag}</ETag><Size>${p.size}</Size></Part>`)
        .join('');
      return new Response(`<ListPartsResult><IsTruncated>false</IsTruncated>${xml}</ListPartsResult>`, { status: 200 });
    }
    if (method === 'POST' && parsed.searchParams.has('uploadId')) {
      const mp = multiparts.get(parsed.searchParams.get('uploadId')!);
      if (!mp || mp.key !== key) return new Response(null, { status: 404 });
      objects.set(key, [...mp.parts.values()].reduce((s, p) => s + p.size, 0));
      multiparts.delete(parsed.searchParams.get('uploadId')!);
      return new Response('<CompleteMultipartUploadResult><ETag>"ok"</ETag></CompleteMultipartUploadResult>', { status: 200 });
    }
    if (method === 'PUT' && parsed.searchParams.has('partNumber')) {
      const mp = multiparts.get(parsed.searchParams.get('uploadId')!)!;
      const n = Number(parsed.searchParams.get('partNumber'));
      const size = Number(init?.headers?.['Content-Length'] ?? 0);
      mp.parts.set(n, { size, etag: `"e-${n}"` });
      return new Response(null, { status: 200 });
    }
    if (method === 'PUT') {
      objects.set(key, Number(init?.headers?.['Content-Length'] ?? 0));
      return new Response(null, { status: 200 });
    }
    if (method === 'HEAD') {
      const size = objects.get(key);
      return size === undefined ? new Response(null, { status: 404 }) : new Response(null, { status: 200, headers: { 'content-length': String(size) } });
    }
    if (method === 'DELETE') {
      if (parsed.searchParams.has('uploadId')) multiparts.delete(parsed.searchParams.get('uploadId')!);
      else objects.delete(key);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  return { objects, keyOf, fetchImpl };
}

const open: DriveRoutes[] = [];
afterEach(() => {
  for (const r of open.splice(0)) r.close();
});

describe('Drive ACL role matrix (owner, editor, viewer, no access)', () => {
  it('enforces owner, editor, viewer and no-access permissions, expiry, revocation and owner-scoped keys', async () => {
    const r2 = makeFakeR2();
    const clock = { ms: Date.UTC(2026, 11, 24, 12, 0, 0) };
    const routes = registerDriveRoutes({
      dbPath: ':memory:',
      config: CFG,
      now: () => new Date(clock.ms),
      fetchImpl: r2.fetchImpl,
      cleanupIntervalMs: 0,
    });
    open.push(routes);

    // Alice creates and completes a file.
    const up = await call(routes, 'alice', 'POST', '/v1/drive/uploads', { name: 'plan.md', size: 100, mime: 'text/markdown' });
    const fileId = up.body.upload.id as string;
    await r2.fetchImpl(up.body.url, { method: 'PUT', headers: up.body.headers });
    expect((await call(routes, 'alice', 'POST', `/v1/drive/uploads/${fileId}/complete`)).status).toBe(200);

    // --- NO ACCESS (dave): 404 everywhere (no existence leak) ---
    expect((await call(routes, 'dave', 'GET', `/v1/drive/files/${fileId}/download`)).status).toBe(404);
    expect((await call(routes, 'dave', 'GET', `/v1/drive/files/${fileId}/versions`)).status).toBe(404);
    expect((await call(routes, 'dave', 'POST', `/v1/drive/files/${fileId}/versions/1/restore`)).status).toBe(404);
    expect((await call(routes, 'dave', 'POST', '/v1/drive/multipart', { fileId, size: 50 })).status).toBe(404);
    expect((await call(routes, 'dave', 'GET', `/v1/drive/files/${fileId}/acl`)).status).toBe(404);
    expect((await call(routes, 'dave', 'POST', `/v1/drive/files/${fileId}/acl`, { principalId: 'dave', role: 'editor' })).status).toBe(404);
    expect((await call(routes, 'dave', 'POST', `/v1/drive/files/${fileId}/shares`, {})).status).toBe(404);
    expect((await call(routes, 'dave', 'DELETE', `/v1/drive/files/${fileId}`)).status).toBe(404);
    expect((await call(routes, 'dave', 'GET', '/v1/drive/shared')).body.files).toEqual([]);

    // --- VIEWER (bob): can read/download/list versions, cannot write/restore/ACL/share/delete ---
    const grantBob = await call(routes, 'alice', 'POST', `/v1/drive/files/${fileId}/acl`, { principalId: 'bob', role: 'viewer' });
    expect(grantBob.status).toBe(200);
    expect(grantBob.body.grant).toMatchObject({ principalId: 'bob', role: 'viewer' });

    const bobShared = await call(routes, 'bob', 'GET', '/v1/drive/shared');
    expect(bobShared.status).toBe(200);
    expect(bobShared.body.files).toMatchObject([{ id: fileId, ownerId: 'alice', role: 'viewer' }]);

    const bobDl = await call(routes, 'bob', 'GET', `/v1/drive/files/${fileId}/download`);
    expect(bobDl.status).toBe(200);
    expect(r2.keyOf(bobDl.body.url)).toBe(`alice/${fileId}`);
    expect((await call(routes, 'bob', 'GET', `/v1/drive/files/${fileId}/versions`)).status).toBe(200);

    expect((await call(routes, 'bob', 'POST', '/v1/drive/multipart', { fileId, size: 50 })).status).toBe(403);
    expect((await call(routes, 'bob', 'POST', `/v1/drive/files/${fileId}/versions/1/restore`)).status).toBe(403);
    expect((await call(routes, 'bob', 'GET', `/v1/drive/files/${fileId}/acl`)).status).toBe(403);
    expect((await call(routes, 'bob', 'POST', `/v1/drive/files/${fileId}/acl`, { principalId: 'dave', role: 'viewer' })).status).toBe(403);
    expect((await call(routes, 'bob', 'POST', `/v1/drive/files/${fileId}/shares`, {})).status).toBe(403);
    expect((await call(routes, 'bob', 'DELETE', `/v1/drive/files/${fileId}`)).status).toBe(403);

    // --- EDITOR (carol) with expiry: can read, upload v2 and restore; cannot ACL/share/delete ---
    const expiresAt = new Date(clock.ms + 5 * 60_000).toISOString();
    const grantCarol = await call(routes, 'alice', 'POST', `/v1/drive/files/${fileId}/acl`, {
      principalId: 'carol',
      role: 'editor',
      expiresAt,
    });
    expect(grantCarol.status).toBe(200);

    expect((await call(routes, 'carol', 'GET', `/v1/drive/files/${fileId}/download`)).status).toBe(200);
    expect((await call(routes, 'carol', 'GET', `/v1/drive/files/${fileId}/acl`)).status).toBe(403);
    expect((await call(routes, 'carol', 'POST', `/v1/drive/files/${fileId}/shares`, {})).status).toBe(403);
    expect((await call(routes, 'carol', 'DELETE', `/v1/drive/files/${fileId}`)).status).toBe(403);

    // Carol uploads v2: object key and quota MUST belong to Alice (file owner), never Carol (#97 item 4).
    // Non-owner editor responses must omit the owner's private quota totals.
    const mpInit = await call(routes, 'carol', 'POST', '/v1/drive/multipart', {
      fileId,
      size: 250,
      partSize: DRIVE_MULTIPART_MIN_PART_BYTES,
    });
    expect(mpInit.status).toBe(201);
    expect(mpInit.body.quota).toBeUndefined();
    const sid = mpInit.body.session.id as string;
    const sign = await call(routes, 'carol', 'POST', `/v1/drive/multipart/${sid}/parts`, { partNumbers: [1] });
    expect(r2.keyOf(sign.body.parts[0].url)).toBe(`alice/${fileId}/${sid}`);
    await r2.fetchImpl(sign.body.parts[0].url, { method: 'PUT', headers: sign.body.parts[0].headers });
    const done = await call(routes, 'carol', 'POST', `/v1/drive/multipart/${sid}/complete`);
    expect(done.status).toBe(200);
    expect(done.body.quota).toBeUndefined();
    expect(done.body.version).toMatchObject({ versionNum: 2, size: 250, createdBy: 'carol' });
    expect(routes.store.getQuota('alice')).toMatchObject({ used: 350, reserved: 0 });
    expect(routes.store.getQuota('carol')).toMatchObject({ used: 0, reserved: 0 });

    // Carol starts a second session that stays active, then restores v1 (creates v3); restore also omits owner quota.
    const pendingInit = await call(routes, 'carol', 'POST', '/v1/drive/multipart', {
      fileId,
      size: 100,
      partSize: DRIVE_MULTIPART_MIN_PART_BYTES,
    });
    expect(pendingInit.status).toBe(201);
    const activeSid = pendingInit.body.session.id as string;

    const carolRestore = await call(routes, 'carol', 'POST', `/v1/drive/files/${fileId}/versions/1/restore`);
    expect(carolRestore.status).toBe(200);
    expect(carolRestore.body.quota).toBeUndefined();
    expect(carolRestore.body.version).toMatchObject({ versionNum: 3, createdBy: 'carol' });

    // After expiry, Carol loses all access (404 on download, new multipart, existing session GET and completed session retry).
    clock.ms += 6 * 60_000;
    expect((await call(routes, 'carol', 'GET', `/v1/drive/files/${fileId}/download`)).status).toBe(404);
    expect((await call(routes, 'carol', 'POST', '/v1/drive/multipart', { fileId, size: 10 })).status).toBe(404);
    expect((await call(routes, 'carol', 'GET', `/v1/drive/multipart/${activeSid}`)).status).toBe(404);
    expect((await call(routes, 'carol', 'POST', `/v1/drive/multipart/${sid}/complete`)).status).toBe(404);
    expect((await call(routes, 'carol', 'GET', '/v1/drive/shared')).body.files).toEqual([]);

    // Owner revokes Bob -> Bob loses access immediately.
    const rev = await call(routes, 'alice', 'DELETE', `/v1/drive/files/${fileId}/acl/bob`);
    expect(rev.status).toBe(200);
    expect((await call(routes, 'bob', 'GET', `/v1/drive/files/${fileId}/download`)).status).toBe(404);

    // Owner deletes file -> purges BOTH Alice's v1 and Carol's v2 key under Alice's prefix, quota back to 0.
    expect((await call(routes, 'alice', 'DELETE', `/v1/drive/files/${fileId}`)).status).toBe(204);
    expect(r2.objects.size).toBe(0);
    expect(routes.store.getQuota('alice')).toMatchObject({ used: 0, reserved: 0 });
  });

  it('rejects invalid ACL roles, self-grants and non-user principals', async () => {
    const r2 = makeFakeR2();
    const routes = registerDriveRoutes({ dbPath: ':memory:', config: CFG, fetchImpl: r2.fetchImpl, cleanupIntervalMs: 0 });
    open.push(routes);
    const up = await call(routes, 'alice', 'POST', '/v1/drive/uploads', { name: 'a.txt', size: 10 });
    const fileId = up.body.upload.id as string;
    await r2.fetchImpl(up.body.url, { method: 'PUT', headers: up.body.headers });
    await call(routes, 'alice', 'POST', `/v1/drive/uploads/${fileId}/complete`);

    expect((await call(routes, 'alice', 'POST', `/v1/drive/files/${fileId}/acl`, { principalId: 'bob', role: 'owner' })).status).toBe(400);
    expect((await call(routes, 'alice', 'POST', `/v1/drive/files/${fileId}/acl`, { principalId: 'alice', role: 'editor' })).status).toBe(400);
    expect((await call(routes, 'alice', 'POST', `/v1/drive/files/${fileId}/acl`, { principalType: 'group', principalId: 'eng', role: 'viewer' })).status).toBe(400);
    expect((await call(routes, 'alice', 'POST', `/v1/drive/files/${fileId}/acl`, { principalId: 'bob', role: 'viewer', expiresAt: '2020-01-01T00:00:00.000Z' })).status).toBe(400);
  });
});

describe('Drive ACL grant by email (B2b)', () => {
  const users: Record<string, string> = { 'bob@quantmail.in': 'bob' };
  let r2: ReturnType<typeof makeFakeR2>;
  let routes: DriveRoutes;

  beforeEach(() => {
    r2 = makeFakeR2();
    routes = registerDriveRoutes({
      dbPath: ':memory:',
      config: CFG,
      fetchImpl: r2.fetchImpl,
      cleanupIntervalMs: 0,
      resolveUserIdByEmail: (email: string) => users[email] ?? null,
    });
    open.push(routes);
  });

  async function readyFile(): Promise<string> {
    const up = await call(routes, 'alice', 'POST', '/v1/drive/uploads', { name: 'brief.md', size: 10, mime: 'text/markdown' });
    const id = up.body.upload.id as string;
    await r2.fetchImpl(up.body.url, { method: 'PUT', headers: up.body.headers });
    expect((await call(routes, 'alice', 'POST', `/v1/drive/uploads/${id}/complete`)).status).toBe(200);
    return id;
  }

  it('resolves principalEmail to the grantee user id so that user can read the file', async () => {
    const fileId = await readyFile();
    const granted = await call(routes, 'alice', 'POST', `/v1/drive/files/${fileId}/acl`, {
      principalEmail: 'Bob@QuantMail.in',
      role: 'viewer',
    });
    expect(granted.status).toBe(200);
    expect(granted.body.grant.principalId).toBe('bob');
    expect((await call(routes, 'bob', 'GET', `/v1/drive/files/${fileId}/download`)).status).toBe(200);
  });

  it('returns 404 GRANTEE_NOT_FOUND for an address no user has', async () => {
    const fileId = await readyFile();
    const res = await call(routes, 'alice', 'POST', `/v1/drive/files/${fileId}/acl`, {
      principalEmail: 'nobody@quantmail.in',
      role: 'viewer',
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('GRANTEE_NOT_FOUND');
  });
});
