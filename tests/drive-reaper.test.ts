import { afterEach, describe, expect, it } from 'vitest';
import { RouteError, type RouteContext } from '../src/route-context.js';
import { DRIVE_CLAIM_TTL_MS, DRIVE_ORPHAN_MAX_ATTEMPTS, DRIVE_PENDING_EXPIRY_MS, type DriveConfig } from '../src/drive/drive-config.js';
import { registerDriveRoutes, type DriveRoutes } from '../src/drive/drive-routes.js';

const CFG: DriveConfig = {
  accountId: 'acct123',
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  bucket: 'quantmail-drive',
};

const T0 = Date.UTC(2026, 11, 24, 12, 0, 0);
const MIN = 60_000;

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
    req: {} as RouteContext['req'],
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
    await routes.handle(ctx);
  } catch (err) {
    if (err instanceof RouteError) return { status: err.status, body: { error: { code: err.code, message: err.message } } };
    throw err;
  }
  if (!out) throw new Error('no response written');
  return out;
}

const open: DriveRoutes[] = [];
afterEach(() => {
  for (const r of open.splice(0)) r.close();
});

interface Harness {
  routes: DriveRoutes;
  clock: { ms: number };
  r2: Array<{ method: string; key: string }>;
  /** Object sizes "stored" in the fake bucket by key. */
  objects: Map<string, number>;
  deleteStatus: { value: number | 'throw' };
  onHead: { fn: (() => Promise<void>) | null };
}

function harness(opts: { config?: DriveConfig | null; limit?: number } = {}): Harness {
  const clock = { ms: T0 };
  const r2: Harness['r2'] = [];
  const objects = new Map<string, number>();
  const deleteStatus: Harness['deleteStatus'] = { value: 204 };
  const onHead: Harness['onHead'] = { fn: null };
  const keyOf = (url: string): string => decodeURIComponent(new URL(url).pathname.replace(/^\/quantmail-drive\//, ''));
  const fetchImpl = (async (input: any, init?: any) => {
    const method = String(init?.method);
    const key = keyOf(String(input));
    r2.push({ method, key });
    if (method === 'HEAD') {
      if (onHead.fn) await onHead.fn();
      const size = objects.get(key);
      return size === undefined ? new Response(null, { status: 404 }) : new Response(null, { status: 200, headers: { 'content-length': String(size) } });
    }
    if (method === 'DELETE') {
      if (deleteStatus.value === 'throw') throw new Error('network down');
      if (deleteStatus.value < 300) objects.delete(key);
      return new Response(null, { status: deleteStatus.value });
    }
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  const config = opts.config === undefined ? { ...CFG, ...(opts.limit ? { defaultLimitBytes: opts.limit } : {}) } : opts.config;
  const routes = registerDriveRoutes({
    dbPath: ':memory:',
    config,
    env: {},
    now: () => new Date(clock.ms),
    fetchImpl,
    cleanupIntervalMs: 0,
  });
  open.push(routes);
  return { routes, clock, r2, objects, deleteStatus, onHead };
}

async function startUpload(h: Harness, owner: string, size: number, name = 'a.bin'): Promise<string> {
  const res = await call(h.routes, owner, 'POST', '/v1/drive/uploads', { name, size });
  expect(res.status).toBe(201);
  return res.body.uploadId as string;
}

describe('Drive expired reservation release', () => {
  it('releases only pending rows older than the expiry, returns reserved bytes and tombstones the key', async () => {
    const h = harness({ limit: 1000 });
    const stale = await startUpload(h, 'u1', 300);
    const readyId = await startUpload(h, 'u1', 200);
    h.objects.set(`u1/${readyId}`, 200);
    expect((await call(h.routes, 'u1', 'POST', `/v1/drive/uploads/${readyId}/complete`)).status).toBe(200);

    h.clock.ms += DRIVE_PENDING_EXPIRY_MS - MIN; // not yet expired
    const fresh = await startUpload(h, 'u1', 100);
    expect(await h.routes.runCleanup()).toMatchObject({ released: 0 });
    expect(h.routes.store.getQuota('u1')).toMatchObject({ used: 200, reserved: 400 });

    h.clock.ms += 2 * MIN; // `stale` is now past expiry, `fresh` is not
    const result = await h.routes.runCleanup();
    expect(result.released).toBe(1);
    expect(h.routes.store.getFile('u1', stale)).toBeNull();
    expect(h.routes.store.getFile('u1', fresh)?.status).toBe('pending');
    expect(h.routes.store.getFile('u1', readyId)?.status).toBe('ready');
    expect(h.routes.store.getQuota('u1')).toMatchObject({ used: 200, reserved: 100 });
    // The orphan object is removed from R2 in the same run, and the tombstone cleared.
    expect(h.r2.filter((c) => c.method === 'DELETE').map((c) => c.key)).toEqual([`u1/${stale}`]);
    expect(h.routes.store.listOrphans()).toEqual([]);
  });

  it('never deletes a ready file or its object, however old', async () => {
    const h = harness();
    const id = await startUpload(h, 'u1', 50);
    h.objects.set(`u1/${id}`, 50);
    await call(h.routes, 'u1', 'POST', `/v1/drive/uploads/${id}/complete`);
    h.clock.ms += 365 * 24 * 60 * MIN;
    expect(await h.routes.runCleanup()).toEqual({ released: 0, orphansDeleted: 0, orphansSkipped: 0, orphansFailed: 0 });
    expect(h.routes.store.getFile('u1', id)?.status).toBe('ready');
    expect(h.routes.store.getQuota('u1')).toMatchObject({ used: 50, reserved: 0 });
    expect(h.r2.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('frees an owner stale reservation at upload time so it cannot cause a false QUOTA_EXCEEDED', async () => {
    const h = harness({ limit: 100 });
    await startUpload(h, 'u1', 80);
    expect((await call(h.routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'b.bin', size: 80 })).body.error.code).toBe('QUOTA_EXCEEDED');
    h.clock.ms += DRIVE_PENDING_EXPIRY_MS + MIN;
    // Another owner's stale row is not touched by u1's request.
    const other = await startUpload(h, 'u2', 10);
    h.clock.ms += 0;
    expect((await call(h.routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'b.bin', size: 80 })).status).toBe(201);
    expect(h.routes.store.getQuota('u1')).toMatchObject({ reserved: 80 });
    expect(h.routes.store.getFile('u2', other)?.status).toBe('pending');
    // The DB release leaves an R2 tombstone for the reaper; no R2 call happened in the request.
    expect(h.routes.store.listOrphans()).toMatchObject([{ reason: 'upload_expired', ownerId: 'u1' }]);
    expect(h.r2.filter((c) => c.method === 'DELETE')).toEqual([]);
  });

  it('does not release a row while /complete holds a fresh claim, and does once the claim is stale', async () => {
    const h = harness();
    const id = await startUpload(h, 'u1', 40);
    h.clock.ms += DRIVE_PENDING_EXPIRY_MS + MIN;
    h.routes.store.claimUpload('u1', id, new Date(h.clock.ms).toISOString());
    expect((await h.routes.runCleanup()).released).toBe(0);
    expect(h.routes.store.getFile('u1', id)?.status).toBe('pending');
    h.clock.ms += DRIVE_CLAIM_TTL_MS + MIN;
    expect((await h.routes.runCleanup()).released).toBe(1);
    expect(h.routes.store.getFile('u1', id)).toBeNull();
  });

  it('keeps an in-flight completion safe: cleanup running during the HEAD cannot release the row', async () => {
    const h = harness();
    const id = await startUpload(h, 'u1', 64);
    h.objects.set(`u1/${id}`, 64);
    // The reservation is already past expiry when the client finally calls complete.
    h.clock.ms += DRIVE_PENDING_EXPIRY_MS + 5 * MIN;
    let cleanupDuringHead: unknown = null;
    h.onHead.fn = async () => {
      cleanupDuringHead = await h.routes.runCleanup();
    };
    const res = await call(h.routes, 'u1', 'POST', `/v1/drive/uploads/${id}/complete`);
    expect(res.status).toBe(200);
    expect(res.body.file.status).toBe('ready');
    expect(cleanupDuringHead).toMatchObject({ released: 0 });
    expect(h.routes.store.getQuota('u1')).toMatchObject({ used: 64, reserved: 0 });
    expect(h.r2.some((c) => c.method === 'DELETE')).toBe(false);
    // Claim is cleaned up afterwards, and the file survives later cleanups.
    expect((await h.routes.runCleanup()).released).toBe(0);
    expect(h.routes.store.getFile('u1', id)?.status).toBe('ready');
  });

  it('releases the claim when verification fails, so the reaper can still collect the row later', async () => {
    const h = harness();
    const id = await startUpload(h, 'u1', 10); // no object in the bucket
    expect((await call(h.routes, 'u1', 'POST', `/v1/drive/uploads/${id}/complete`)).body.error.code).toBe('UPLOAD_NOT_FOUND');
    h.clock.ms += DRIVE_PENDING_EXPIRY_MS + MIN;
    expect((await h.routes.runCleanup()).released).toBe(1);
    expect(h.routes.store.getQuota('u1')).toMatchObject({ reserved: 0 });
    // A late complete for the reaped upload is a plain 404, never a ready file or a negative quota.
    const late = await call(h.routes, 'u1', 'POST', `/v1/drive/uploads/${id}/complete`);
    expect(late.status).toBe(404);
    expect(late.body.error.code).toBe('UPLOAD_NOT_FOUND');
    expect(h.routes.store.getQuota('u1')).toMatchObject({ used: 0, reserved: 0 });
  });

  it('is owner scoped: another owner id cannot claim, complete or release the row', async () => {
    const h = harness();
    const id = await startUpload(h, 'alice', 10);
    h.objects.set(`alice/${id}`, 10);
    expect((await call(h.routes, 'bob', 'POST', `/v1/drive/uploads/${id}/complete`)).status).toBe(404);
    expect(h.routes.store.claimUpload('bob', id, new Date(h.clock.ms).toISOString())).toBeNull();
    expect(h.routes.store.releaseExpired({ ownerId: 'bob', nowMs: h.clock.ms + 10 * DRIVE_PENDING_EXPIRY_MS, pendingTtlMs: DRIVE_PENDING_EXPIRY_MS, claimTtlMs: DRIVE_CLAIM_TTL_MS })).toEqual([]);
    expect(h.routes.store.getFile('alice', id)?.status).toBe('pending');
  });
});

describe('Drive orphan cleanup', () => {
  it('keeps the tombstone and counts attempts when R2 fails, stops at the attempt cap, and deletes once R2 recovers', async () => {
    const h = harness();
    const id = await startUpload(h, 'u1', 30);
    h.objects.set(`u1/${id}`, 30);
    h.clock.ms += DRIVE_PENDING_EXPIRY_MS + MIN;
    h.deleteStatus.value = 500;
    const first = await h.routes.runCleanup();
    expect(first).toMatchObject({ released: 1, orphansFailed: 1, orphansDeleted: 0 });
    expect(h.routes.store.listOrphans()).toMatchObject([{ key: `u1/${id}`, reason: 'upload_expired', attempts: 1 }]);
    expect(h.objects.has(`u1/${id}`)).toBe(true);

    h.deleteStatus.value = 'throw';
    await h.routes.runCleanup();
    expect(h.routes.store.listOrphans()[0]?.attempts).toBe(2);

    h.deleteStatus.value = 204;
    expect(await h.routes.runCleanup()).toMatchObject({ orphansDeleted: 1, orphansFailed: 0 });
    expect(h.routes.store.listOrphans()).toEqual([]);
    expect(h.objects.has(`u1/${id}`)).toBe(false);

    // A tombstone at the attempt cap is no longer retried (no unbounded R2 traffic).
    h.routes.store.recordOrphan({ key: 'u1/zzz', ownerId: 'u1', reason: 'delete_failed', createdAt: new Date(h.clock.ms).toISOString() });
    for (let i = 0; i < DRIVE_ORPHAN_MAX_ATTEMPTS; i++) h.routes.store.bumpOrphan('u1/zzz');
    const before = h.r2.length;
    expect(await h.routes.runCleanup()).toEqual({ released: 0, orphansDeleted: 0, orphansSkipped: 0, orphansFailed: 0 });
    expect(h.r2.length).toBe(before);
    expect(h.routes.store.listOrphans()).toHaveLength(1);
  });

  it('treats a 404 from R2 as already deleted', async () => {
    const h = harness();
    h.routes.store.recordOrphan({ key: 'u1/gone', ownerId: 'u1', reason: 'delete_failed', createdAt: new Date(h.clock.ms).toISOString() });
    h.deleteStatus.value = 404;
    expect(await h.routes.runCleanup()).toMatchObject({ orphansDeleted: 1 });
    expect(h.routes.store.listOrphans()).toEqual([]);
  });

  it('never deletes the object of a live file: a stale tombstone for a ready or pending row is dropped', async () => {
    const h = harness();
    const readyId = await startUpload(h, 'u1', 5);
    h.objects.set(`u1/${readyId}`, 5);
    await call(h.routes, 'u1', 'POST', `/v1/drive/uploads/${readyId}/complete`);
    const pendingId = await startUpload(h, 'u1', 5);
    const nowIso = new Date(h.clock.ms).toISOString();
    h.routes.store.recordOrphan({ key: `u1/${readyId}`, ownerId: 'u1', reason: 'delete_failed', createdAt: nowIso });
    h.routes.store.recordOrphan({ key: `u1/${pendingId}`, ownerId: 'u1', reason: 'upload_released', createdAt: nowIso });
    expect(await h.routes.runCleanup()).toMatchObject({ orphansSkipped: 2, orphansDeleted: 0 });
    expect(h.r2.some((c) => c.method === 'DELETE')).toBe(false);
    expect(h.objects.has(`u1/${readyId}`)).toBe(true);
    expect(h.routes.store.listOrphans()).toEqual([]);
  });

  it('refuses malformed or cross-owner tombstone keys instead of signing a DELETE for them', async () => {
    const h = harness();
    const nowIso = new Date(h.clock.ms).toISOString();
    h.routes.store.recordOrphan({ key: 'u1/../u2/file', ownerId: 'u1', reason: 'delete_failed', createdAt: nowIso });
    h.routes.store.recordOrphan({ key: 'u2/file', ownerId: 'u1', reason: 'delete_failed', createdAt: nowIso });
    h.routes.store.recordOrphan({ key: 'nokey', ownerId: 'u1', reason: 'delete_failed', createdAt: nowIso });
    const result = await h.routes.runCleanup();
    expect(result).toMatchObject({ orphansFailed: 3, orphansDeleted: 0 });
    expect(h.r2).toEqual([]);
  });

  it('does nothing and makes no R2 call when Drive is disabled', async () => {
    const h = harness({ config: null });
    h.routes.store.recordOrphan({ key: 'u1/x', ownerId: 'u1', reason: 'delete_failed', createdAt: new Date(h.clock.ms).toISOString() });
    expect(await h.routes.runCleanup()).toEqual({ released: 0, orphansDeleted: 0, orphansSkipped: 0, orphansFailed: 0 });
    expect(h.r2).toEqual([]);
    expect(h.routes.store.listOrphans()).toHaveLength(1);
  });

  it('shares one in-flight run between concurrent callers and does not delete twice', async () => {
    const h = harness();
    const id = await startUpload(h, 'u1', 7);
    h.objects.set(`u1/${id}`, 7);
    h.clock.ms += DRIVE_PENDING_EXPIRY_MS + MIN;
    const [a, b] = await Promise.all([h.routes.runCleanup(), h.routes.runCleanup()]);
    expect(a).toBe(b);
    expect(h.r2.filter((c) => c.method === 'DELETE')).toHaveLength(1);
  });
});
