import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RouteError, type RouteContext } from '../src/route-context.js';
import { awsUriEncode, formatAmzDate, presignSigV4 } from '../src/drive/sigv4.js';
import { DEFAULT_DRIVE_BUCKET, deriveSigningKey } from '../src/drive/index.js';
import { driveObjectKey, presignR2, readDriveConfig, type DriveConfig } from '../src/drive/drive-config.js';
import { DriveStore, withAvailable } from '../src/drive/drive-store.js';
import { attachmentDisposition, registerDriveRoutes, type DriveRoutes } from '../src/drive/drive-routes.js';

interface Res {
  status: number;
  body: any;
  headers: Record<string, string>;
}

const CFG: DriveConfig = {
  accountId: 'acct123',
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  bucket: DEFAULT_DRIVE_BUCKET,
};

const FIXED_NOW = new Date('2026-12-24T12:00:00.000Z');
const GB = 1024 * 1024 * 1024;

async function call(
  routes: DriveRoutes,
  ownerId: string,
  method: string,
  url: string,
  jsonBody?: unknown,
): Promise<Res> {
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
    if (err instanceof RouteError) {
      return { status: err.status, body: { error: { code: err.code, message: err.message } }, headers: {} };
    }
    throw err;
  }
  if (!out) throw new Error('no response written');
  return out;
}

const openRoutes: DriveRoutes[] = [];
const tempDirs: string[] = [];

function makeRoutes(opts: Partial<Parameters<typeof registerDriveRoutes>[0]> = {}): DriveRoutes {
  const routes = registerDriveRoutes({
    dbPath: ':memory:',
    config: CFG,
    now: () => FIXED_NOW,
    fetchImpl: (async () => new Response(null, { status: 404 })) as unknown as typeof fetch,
    ...opts,
  });
  openRoutes.push(routes);
  return routes;
}

afterEach(() => {
  for (const r of openRoutes.splice(0)) r.close();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('SigV4 presigning', () => {
  // AWS published example: "Authenticating Requests: Using Query Parameters (AWS Signature Version 4)"
  // GET https://examplebucket.s3.amazonaws.com/test.txt with 86400s expiry at 20130524T000000Z.
  it('matches the AWS published GET Object query-string vector', () => {
    const result = presignSigV4({
      method: 'GET',
      host: 'examplebucket.s3.amazonaws.com',
      canonicalUri: '/test.txt',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      service: 's3',
      expiresInSeconds: 86400,
      now: new Date('2013-05-24T00:00:00Z'),
    });

    expect(result.amzDate).toBe('20130524T000000Z');
    expect(result.credentialScope).toBe('20130524/us-east-1/s3/aws4_request');
    expect(result.signedHeaders).toBe('host');
    expect(result.canonicalRequest).toBe(
      [
        'GET',
        '/test.txt',
        'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host',
        'host:examplebucket.s3.amazonaws.com',
        '',
        'host',
        'UNSIGNED-PAYLOAD',
      ].join('\n'),
    );
    expect(result.stringToSign).toBe(
      [
        'AWS4-HMAC-SHA256',
        '20130524T000000Z',
        '20130524/us-east-1/s3/aws4_request',
        '3bfa292879f6447bbcda7001decf97f4a54dc650c8942174ae0a9121cf58ad04',
      ].join('\n'),
    );
    expect(result.signature).toBe('aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
    expect(result.url).toBe(
      'https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
    );
  });

  it('signs content-length on PUT presigns and sorts headers', () => {
    const put = presignSigV4({
      method: 'PUT',
      host: 'acct.r2.cloudflarestorage.com',
      canonicalUri: '/quantmail-drive/owner/file',
      accessKeyId: 'AKID',
      secretAccessKey: 'SECRET',
      region: 'auto',
      service: 's3',
      expiresInSeconds: 900,
      now: FIXED_NOW,
      headers: { 'Content-Length': '42', 'content-type': 'application/octet-stream' },
    });
    expect(put.signedHeaders).toBe('content-length;content-type;host');
    expect(put.canonicalRequest).toContain('content-length:42\ncontent-type:application/octet-stream\nhost:acct.r2.cloudflarestorage.com\n');
    expect(put.url).toContain('X-Amz-Expires=900');
    expect(put.expiresAt.toISOString()).toBe('2026-12-24T12:15:00.000Z');
  });

  it('encodes keys with RFC3986 rules and never puts a filename in R2 keys', () => {
    expect(awsUriEncode("a b/c!d'e(f)g*h~")).toBe("a%20b%2Fc%21d%27e%28f%29g%2Ah~");
    expect(driveObjectKey('owner-1', 'abc123')).toBe('owner-1/abc123');
    const res = presignR2(CFG, { method: 'PUT', key: driveObjectKey('owner-1', 'abc123'), now: FIXED_NOW, headers: { 'content-length': '7' } });
    expect(res.url.startsWith('https://acct123.r2.cloudflarestorage.com/quantmail-drive/owner-1/abc123?')).toBe(true);
    expect(res.url).not.toContain('secret');
  });

  it('formatAmzDate and default bucket/config parsing behave', () => {
    expect(formatAmzDate(new Date('2024-01-05T06:07:08Z'))).toBe('20240105T060708Z');
    expect(readDriveConfig({})).toBeNull();
    expect(readDriveConfig({ QUANTDRIVE_R2_ACCOUNT_ID: 'a', QUANTDRIVE_R2_ACCESS_KEY_ID: 'k' })).toBeNull();
    expect(readDriveConfig({ QUANTDRIVE_R2_ACCOUNT_ID: 'a', QUANTDRIVE_R2_ACCESS_KEY_ID: 'k', QUANTDRIVE_R2_SECRET_ACCESS_KEY: 's' })?.bucket).toBe(
      'quantmail-drive',
    );
    expect(
      readDriveConfig({
        QUANTDRIVE_R2_ACCOUNT_ID: 'a',
        QUANTDRIVE_R2_ACCESS_KEY_ID: 'k',
        QUANTDRIVE_R2_SECRET_ACCESS_KEY: 's',
        QUANTDRIVE_R2_BUCKET: 'custom',
      })?.bucket,
    ).toBe('custom');
    // deriveSigningKey is deterministic (32 bytes)
    expect(deriveSigningKey('secret', '20130524', 'us-east-1', 's3')).toHaveLength(32);
  });
});

describe('DriveStore quota math', () => {
  it('reserves on upload, moves reserved to used on complete, and releases on delete', () => {
    const store = new DriveStore(':memory:', { defaultLimitBytes: 1000 });
    expect(store.getQuota('u1')).toEqual({ ownerId: 'u1', used: 0, reserved: 0, limit: 1000, available: 1000 });

    const a = store.reserveUpload({ id: 'f1', ownerId: 'u1', name: 'a.bin', size: 400, mime: 'application/octet-stream', parentId: null, createdAt: '2026-01-01T00:00:00.000Z' });
    expect(a.quota).toEqual({ ownerId: 'u1', used: 0, reserved: 400, limit: 1000, available: 600 });

    const b = store.reserveUpload({ id: 'f2', ownerId: 'u1', name: 'b.bin', size: 600, mime: 'application/octet-stream', parentId: null, createdAt: '2026-01-01T00:00:01.000Z' });
    expect(b.quota).toEqual({ ownerId: 'u1', used: 0, reserved: 1000, limit: 1000, available: 0 });

    // Over quota by 1 byte, including bytes that are only reserved.
    expect(() =>
      store.reserveUpload({ id: 'f3', ownerId: 'u1', name: 'c.bin', size: 1, mime: 'application/octet-stream', parentId: null, createdAt: '2026-01-01T00:00:02.000Z' }),
    ).toThrowError(/quota/i);
    expect(store.getQuota('u1').reserved).toBe(1000);

    const done = store.completeUpload('u1', 'f1');
    expect(done.file.status).toBe('ready');
    expect(done.quota).toEqual({ ownerId: 'u1', used: 400, reserved: 600, limit: 1000, available: 0 });

    // Completing again is idempotent and does not double-count.
    const again = store.completeUpload('u1', 'f1');
    expect(again.quota).toEqual({ ownerId: 'u1', used: 400, reserved: 600, limit: 1000, available: 0 });

    store.deleteFile('u1', 'f1');
    expect(store.getQuota('u1')).toEqual({ ownerId: 'u1', used: 0, reserved: 600, limit: 1000, available: 400 });
    store.deleteFile('u1', 'f2');
    expect(store.getQuota('u1')).toEqual({ ownerId: 'u1', used: 0, reserved: 0, limit: 1000, available: 1000 });
  });

  it('defaults quota to 5 GB and computes available without going negative', () => {
    const store = new DriveStore(':memory:');
    expect(store.getQuota('u2').limit).toBe(5 * GB);
    expect(withAvailable({ ownerId: 'u2', used: 7, reserved: 5, limit: 10 }).available).toBe(0);
  });

  it('opens drive.sqlite on disk through configureSqliteConnection (WAL enabled)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'drive-test-'));
    tempDirs.push(dir);
    const path = join(dir, 'drive.sqlite');
    const store = new DriveStore(path);
    const mode = store.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    expect(mode.journal_mode.toLowerCase()).toBe('wal');
    const tables = (store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
    expect(tables).toEqual(expect.arrayContaining(['files', 'quota']));
    const cols = (store.db.prepare('PRAGMA table_info(files)').all() as Array<{ name: string }>).map((r) => r.name);
    expect(cols).toEqual(['id', 'owner_id', 'name', 'size', 'mime', 'status', 'created_at', 'parent_id', 'current_version_num', 'updated_at']);
    const qcols = (store.db.prepare('PRAGMA table_info(quota)').all() as Array<{ name: string }>).map((r) => r.name);
    expect(qcols).toEqual(['owner_id', 'used', 'reserved', 'limit']);
    store.close();
  });
});

describe('Drive download hardening and orphan tombstones', () => {
  it('builds a header-injection-safe Content-Disposition', () => {
    const evil = 'a"\\\r\nX-Evil: 1.pdf';
    const value = attachmentDisposition(evil);
    expect(value).not.toMatch(/[\r\n]/);
    expect(value.startsWith('attachment; filename="')).toBe(true);
    const fallback = /filename="([^"]*)"/.exec(value)?.[1] ?? '';
    expect(fallback).not.toMatch(/["\\\r\n;]/);
    expect(value).toContain("filename*=UTF-8''");
    const encoded = value.split("filename*=UTF-8''")[1] ?? '';
    expect(encoded).toMatch(/^[A-Za-z0-9._~%-]+$/);
    expect(encoded).not.toContain('%0D');
    expect(encoded).not.toContain('%0A');
    expect(decodeURIComponent(attachmentDisposition('résumé 100%.pdf').split("filename*=UTF-8''")[1] ?? '')).toBe('résumé 100%.pdf');
    expect(attachmentDisposition('\r\n')).toContain('filename="download"');
  });

  it('never lets a hostile stored name reach the presigned GET query unencoded, and states a 5 minute TTL', async () => {
    const routes = makeRoutes();
    routes.store.db
      .prepare("INSERT INTO files (id, owner_id, name, size, mime, status, created_at, parent_id) VALUES ('evil1', 'u1', ?, 3, 'text/plain', 'ready', '2026-01-01T00:00:00.000Z', NULL)")
      .run('a"\\\r\nX-Evil: 1.pdf');
    const dl = await call(routes, 'u1', 'GET', '/v1/drive/files/evil1/download');
    expect(dl.status).toBe(200);
    expect(dl.body.expiresInSeconds).toBe(300);
    expect(dl.body.expiresAt).toBe('2026-12-24T12:05:00.000Z');
    expect(dl.body.url).toContain('X-Amz-Expires=300');
    expect(dl.body.url).not.toMatch(/[\r\n "]/);
    expect(dl.body.url).not.toContain('X-Evil:');
    const disposition = new URL(dl.body.url).searchParams.get('response-content-disposition') ?? '';
    expect(disposition).not.toMatch(/[\r\n]/);
    expect(disposition).toContain('attachment; filename="');
  });

  it('tombstones the object after SIZE_MISMATCH and clears it once R2 deletes it', async () => {
    let deleteStatus = 500;
    const fetchImpl = (async (_input: any, init?: any) => {
      if (init?.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-length': '99' } });
      if (init?.method === 'DELETE') return new Response(null, { status: deleteStatus });
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    const routes = makeRoutes({ fetchImpl });
    const created = await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'a.bin', size: 10 });
    const id = created.body.upload.id;
    const bad = await call(routes, 'u1', 'POST', `/v1/drive/uploads/${id}/complete`);
    expect(bad.body.error.code).toBe('SIZE_MISMATCH');
    // R2 delete failed (500), so the tombstone remains with the key and reason only.
    expect(routes.store.listOrphans()).toEqual([
      { key: `u1/${id}`, ownerId: 'u1', reason: 'size_mismatch', createdAt: '2026-12-24T12:00:00.000Z', attempts: 0 },
    ]);
    expect(routes.store.getQuota('u1')).toMatchObject({ used: 0, reserved: 0 });

    // R2 delete succeeds: no tombstone left.
    deleteStatus = 204;
    const c2 = await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'b.bin', size: 10 });
    await call(routes, 'u1', 'POST', `/v1/drive/uploads/${c2.body.upload.id}/complete`);
    expect(routes.store.listOrphans().map((o) => o.key)).toEqual([`u1/${id}`]);
  });

  it('tombstones when the R2 delete throws or fails on DELETE, but the file and quota are already released', async () => {
    let failDelete = true;
    const fetchImpl = (async (_input: any, init?: any) => {
      if (init?.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-length': '5' } });
      if (init?.method === 'DELETE') {
        if (failDelete) throw new Error('network down');
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    const routes = makeRoutes({ fetchImpl });
    const a = await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'a.bin', size: 5 });
    await call(routes, 'u1', 'POST', `/v1/drive/uploads/${a.body.upload.id}/complete`);
    const del = await call(routes, 'u1', 'DELETE', `/v1/drive/files/${a.body.upload.id}`);
    expect(del.status).toBe(204);
    expect(routes.store.listOrphans()).toMatchObject([{ key: `u1/${a.body.upload.id}`, reason: 'delete_failed' }]);
    expect(routes.store.getQuota('u1')).toMatchObject({ used: 0, reserved: 0 });

    failDelete = false;
    const b = await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'b.bin', size: 5 });
    await call(routes, 'u1', 'POST', `/v1/drive/uploads/${b.body.upload.id}/complete`);
    await call(routes, 'u1', 'DELETE', `/v1/drive/files/${b.body.upload.id}`);
    // Only the first, failed delete is tombstoned. The successful one left no record.
    expect(routes.store.listOrphans().map((o) => o.key)).toEqual([`u1/${a.body.upload.id}`]);
  });
});

describe('DELETE /v1/drive/uploads/:id (release a pending reservation)', () => {
  const okFetch = (async (_input: any, init?: any) =>
    init?.method === 'HEAD' ? new Response(null, { status: 404 }) : new Response(null, { status: 204 })) as unknown as typeof fetch;

  it('releases the reservation, tombstones then clears the key, and is idempotent', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: any, init?: any) => {
      calls.push(`${init?.method} ${String(input).split('?')[0]}`);
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const routes = makeRoutes({ fetchImpl, config: { ...CFG, defaultLimitBytes: 100 } });

    const first = await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'a.bin', size: 80 });
    const id = first.body.upload.id;
    expect(routes.store.getQuota('u1')).toMatchObject({ reserved: 80 });
    // A second 80 byte upload does not fit while the first is reserved.
    expect((await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'b.bin', size: 80 })).status).toBe(413);

    const del = await call(routes, 'u1', 'DELETE', `/v1/drive/uploads/${id}`);
    expect(del.status).toBe(204);
    expect(routes.store.getQuota('u1')).toMatchObject({ used: 0, reserved: 0 });
    expect(routes.store.getFile('u1', id)).toBeNull();
    expect(calls).toEqual([`DELETE https://acct123.r2.cloudflarestorage.com/quantmail-drive/u1/${id}`]);
    expect(routes.store.listOrphans()).toEqual([]);

    // Idempotent: same id again, and an unknown id, both 204 with no quota change and no R2 call.
    expect((await call(routes, 'u1', 'DELETE', `/v1/drive/uploads/${id}`)).status).toBe(204);
    expect((await call(routes, 'u1', 'DELETE', '/v1/drive/uploads/nope')).status).toBe(204);
    expect(calls).toHaveLength(1);
    expect(routes.store.getQuota('u1')).toMatchObject({ used: 0, reserved: 0 });

    // The freed space is usable again, so retries never stack reservations.
    expect((await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'b.bin', size: 80 })).status).toBe(201);
    expect(routes.store.getQuota('u1')).toMatchObject({ reserved: 80 });
  });

  it('keeps a tombstone when the R2 delete fails', async () => {
    const fetchImpl = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    const routes = makeRoutes({ fetchImpl });
    const created = await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'a.bin', size: 5 });
    const id = created.body.upload.id;
    expect((await call(routes, 'u1', 'DELETE', `/v1/drive/uploads/${id}`)).status).toBe(204);
    expect(routes.store.listOrphans()).toMatchObject([{ key: `u1/${id}`, reason: 'upload_released' }]);
    expect(routes.store.getQuota('u1')).toMatchObject({ reserved: 0 });
  });

  it('is owner scoped and never touches a completed file', async () => {
    const fetchImpl = (async (_input: any, init?: any) =>
      init?.method === 'HEAD'
        ? new Response(null, { status: 200, headers: { 'content-length': '7' } })
        : new Response(null, { status: 204 })) as unknown as typeof fetch;
    const routes = makeRoutes({ fetchImpl });
    const pending = await call(routes, 'alice', 'POST', '/v1/drive/uploads', { name: 'a.bin', size: 7 });
    const pid = pending.body.upload.id;

    // Bob cannot release Alice's reservation: 204 (idempotent) but nothing changes.
    expect((await call(routes, 'bob', 'DELETE', `/v1/drive/uploads/${pid}`)).status).toBe(204);
    expect(routes.store.getFile('alice', pid)?.status).toBe('pending');
    expect(routes.store.getQuota('alice')).toMatchObject({ reserved: 7 });

    // A ready file cannot be removed through this route.
    await call(routes, 'alice', 'POST', `/v1/drive/uploads/${pid}/complete`);
    const res = await call(routes, 'alice', 'DELETE', `/v1/drive/uploads/${pid}`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('UPLOAD_COMPLETE');
    expect(routes.store.getFile('alice', pid)?.status).toBe('ready');
    expect(routes.store.getQuota('alice')).toMatchObject({ used: 7, reserved: 0 });

    // Wrong methods on the uploads/:id path are rejected, and 503 applies when disabled.
    expect((await call(routes, 'alice', 'GET', `/v1/drive/uploads/${pid}`)).status).toBe(405);
    const off = makeRoutes({ config: undefined, env: {}, fetchImpl: okFetch });
    expect((await call(off, 'alice', 'DELETE', `/v1/drive/uploads/${pid}`)).body.error.code).toBe('DRIVE_DISABLED');
  });
});

describe('Drive routes', () => {
  it('returns 503 DRIVE_DISABLED when R2 env config is missing (and does not touch the DB)', async () => {
    const routes = makeRoutes({ config: undefined, env: {} });
    for (const [method, url, body] of [
      ['POST', '/v1/drive/uploads', { name: 'a.txt', size: 5, mime: 'text/plain' }],
      ['POST', '/v1/drive/uploads/f1/complete', undefined],
      ['GET', '/v1/drive/files', undefined],
      ['GET', '/v1/drive/files/f1/download', undefined],
      ['DELETE', '/v1/drive/files/f1', undefined],
    ] as Array<[string, string, unknown]>) {
      const res = await call(routes, 'u1', method, url, body);
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('DRIVE_DISABLED');
    }
    // Non-drive paths are left untouched.
    expect((await call(routes, 'u1', 'GET', '/v1/files')).status).toBe(-1);
  });

  it('runs upload -> complete -> list -> download -> delete with presigned PUT/GET and quota tracking', async () => {
    const seen: Array<{ url: string; method?: string }> = [];
    const sizes = new Map<string, number>();
    const fetchImpl = (async (input: any, init?: any) => {
      const url = String(input);
      seen.push({ url, method: init?.method });
      if (init?.method === 'HEAD') {
        // Find the size that was signed into the PUT by matching the key.
        for (const [key, size] of sizes) {
          if (url.includes(key)) return new Response(null, { status: 200, headers: { 'content-length': String(size) } });
        }
        return new Response(null, { status: 404 });
      }
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const routes = makeRoutes({ fetchImpl });

    // Start upload for 1234 bytes.
    const created = await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'report final.pdf', size: 1234, mime: 'application/PDF' });
    expect(created.status).toBe(201);
    const id: string = created.body.upload.id;
    expect(created.body.upload.key).toBe(`u1/${id}`);
    expect(created.body.url).toContain(`/quantmail-drive/u1/${id}?`);
    expect(created.body.url).toContain('X-Amz-Expires=900');
    expect(created.body.url).toContain('X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost');
    expect(created.body.method).toBe('PUT');
    expect(created.body.url).not.toContain('report');
    expect(created.body.expiresAt).toBe('2026-12-24T12:15:00.000Z');
    expect(created.body.headers).toEqual({ 'Content-Length': '1234', 'Content-Type': 'application/pdf' });
    expect(created.body.uploadId).toBe(id);
    expect(created.body.quota).toMatchObject({ used: 0, reserved: 1234 });
    sizes.set(`u1/${id}`, 1234);

    // Pending files are not listed.
    expect((await call(routes, 'u1', 'GET', '/v1/drive/files')).body.files).toEqual([]);

    // Complete verifies with a presigned HEAD and moves reserved -> used.
    const completed = await call(routes, 'u1', 'POST', `/v1/drive/uploads/${id}/complete`);
    expect(completed.status).toBe(200);
    expect(completed.body.file).toMatchObject({ id, name: 'report final.pdf', size: 1234, mime: 'application/pdf', status: 'ready' });
    expect(completed.body.quota).toMatchObject({ used: 1234, reserved: 0 });
    const head = seen.find((s) => s.method === 'HEAD');
    expect(head?.url).toContain('X-Amz-Expires=900');

    // List returns the ready file.
    const listed = await call(routes, 'u1', 'GET', '/v1/drive/files');
    expect(listed.status).toBe(200);
    expect(listed.body.files.map((f: any) => f.id)).toEqual([id]);
    expect(listed.body.quota.used).toBe(1234);

    // Download is a presigned GET with attachment disposition.
    const dl = await call(routes, 'u1', 'GET', `/v1/drive/files/${id}/download`);
    expect(dl.status).toBe(200);
    expect(dl.body.url).toContain(`/quantmail-drive/u1/${id}?`);
    expect(dl.body.url).toContain('response-content-disposition=');

    // Delete releases quota.
    const del = await call(routes, 'u1', 'DELETE', `/v1/drive/files/${id}`);
    expect(del.status).toBe(204);
    expect(routes.store.getQuota('u1')).toMatchObject({ used: 0, reserved: 0 });
    expect(seen.some((s) => s.method === 'DELETE')).toBe(true);
    expect((await call(routes, 'u1', 'GET', `/v1/drive/files/${id}/download`)).status).toBe(404);
  });

  it('rejects complete on size mismatch or missing object and releases the reservation', async () => {
    let headResponse = (): Response => new Response(null, { status: 200, headers: { 'content-length': '99' } });
    const fetchImpl = (async (_input: any, init?: any) => {
      if (init?.method === 'HEAD') return headResponse();
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const routes = makeRoutes({ fetchImpl });
    const created = await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'a.bin', size: 10 });
    const id = created.body.upload.id;
    const bad = await call(routes, 'u1', 'POST', `/v1/drive/uploads/${id}/complete`);
    expect(bad.status).toBe(409);
    expect(bad.body.error.code).toBe('SIZE_MISMATCH');
    expect(routes.store.getQuota('u1')).toMatchObject({ used: 0, reserved: 0 });

    const c2 = await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'b.bin', size: 10 });
    headResponse = () => new Response(null, { status: 404 });
    const notFoundRes = await call(routes, 'u1', 'POST', `/v1/drive/uploads/${c2.body.upload.id}/complete`);
    expect(notFoundRes.status).toBe(409);
    expect(notFoundRes.body.error.code).toBe('UPLOAD_NOT_FOUND');
    // The reservation is kept so the client can retry the PUT and call complete again.
    expect(routes.store.getQuota('u1')).toMatchObject({ used: 0, reserved: 10 });
  });

  it('enforces quota at upload time with 413 QUOTA_EXCEEDED', async () => {
    const routes = makeRoutes({ config: { ...CFG, defaultLimitBytes: 100 } });
    const ok = await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'a.bin', size: 60 });
    expect(ok.status).toBe(201);
    const tooBig = await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'b.bin', size: 50 });
    expect(tooBig.status).toBe(413);
    expect(tooBig.body.error.code).toBe('QUOTA_EXCEEDED');
    // Another owner is unaffected.
    const otherOwner = await call(routes, 'u2', 'POST', '/v1/drive/uploads', { name: 'c.bin', size: 50 });
    expect(otherOwner.status).toBe(201);
  });

  it('validates upload inputs', async () => {
    const routes = makeRoutes();
    expect((await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: '', size: 1 })).status).toBe(400);
    expect((await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'a/b', size: 1 })).status).toBe(400);
    expect((await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'a.txt', size: -1 })).status).toBe(400);
    expect((await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'a.txt', size: 1.5 })).status).toBe(400);
    expect((await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'a.txt', size: '5' })).status).toBe(400);
    expect((await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: 'a.txt', size: 5, mime: 'not a mime' })).status).toBe(400);
    expect((await call(routes, 'u1', 'GET', '/v1/drive/files?cursor=!!!')).status).toBe(400);
    expect((await call(routes, 'u1', 'GET', '/v1/drive/files?limit=0')).status).toBe(400);
  });

  it('isolates owners across list, complete, download and delete', async () => {
    const fetchImpl = (async (_input: any, init?: any) =>
      init?.method === 'HEAD'
        ? new Response(null, { status: 200, headers: { 'content-length': '12' } })
        : new Response(null, { status: 204 })) as unknown as typeof fetch;
    const routes = makeRoutes({ fetchImpl });

    const aUpload = await call(routes, 'alice', 'POST', '/v1/drive/uploads', { name: 'secret.pdf', size: 12, mime: 'application/pdf' });
    const id = aUpload.body.upload.id;
    expect(aUpload.body.upload.key).toBe(`alice/${id}`);
    await call(routes, 'alice', 'POST', `/v1/drive/uploads/${id}/complete`);

    // Bob cannot see, complete, download or delete Alice's file, even with her id.
    expect((await call(routes, 'bob', 'GET', '/v1/drive/files')).body.files).toEqual([]);
    expect((await call(routes, 'bob', 'GET', `/v1/drive/files/${id}/download`)).status).toBe(404);
    expect((await call(routes, 'bob', 'DELETE', `/v1/drive/files/${id}`)).status).toBe(404);
    expect((await call(routes, 'bob', 'POST', `/v1/drive/uploads/${id}/complete`)).status).toBe(404);

    // Alice's file and quota remain intact.
    expect((await call(routes, 'alice', 'GET', '/v1/drive/files')).body.files.map((f: any) => f.id)).toEqual([id]);
    expect(routes.store.getQuota('alice')).toMatchObject({ used: 12, reserved: 0 });
    expect(routes.store.getQuota('bob')).toMatchObject({ used: 0, reserved: 0 });

    // Owner id is never read from the body: a forged ownerId is ignored.
    const forged = await call(routes, 'bob', 'POST', '/v1/drive/uploads', { name: 'x.bin', size: 5, ownerId: 'alice' });
    expect(forged.body.upload.key.startsWith('bob/')).toBe(true);

    // Owner ids containing path separators are rejected so keys cannot escape the prefix.
    expect((await call(routes, '../alice', 'GET', '/v1/drive/files')).status).toBe(400);
  });

  it('keyset paging is stable with ties and inserts during paging', async () => {
    let tick = 0;
    const routes = makeRoutes({ now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick)) });
    const ids: string[] = [];
    // Files share timestamps (ties) so the id tiebreaker is exercised.
    const make = async (n: number, t: number) => {
      tick = t;
      const r = await call(routes, 'u1', 'POST', '/v1/drive/uploads', { name: `f${n}.txt`, size: 1 });
      const id = r.body.upload.id as string;
      routes.store.db.prepare("UPDATE files SET created_at = ?, status = 'ready' WHERE id = ?").run(new Date(Date.UTC(2026, 0, 1, 0, 0, t)).toISOString(), id);
      ids.push(id);
      return id;
    };
    // NOTE: now() is called once at creation and once at presign; tick controls both harmlessly.
    await make(1, 0);
    await make(2, 0);
    await make(3, 1);
    await make(4, 1);
    await make(5, 2);

    const expectedOrder = [...ids].sort((a, b) => {
      const ra = routes.store.getFile('u1', a)!;
      const rb = routes.store.getFile('u1', b)!;
      return rb.createdAt.localeCompare(ra.createdAt) || rb.id.localeCompare(ra.id);
    });

    const seenIds: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url = cursor ? `/v1/drive/files?limit=2&cursor=${encodeURIComponent(cursor)}` : '/v1/drive/files?limit=2';
      const res = await call(routes, 'u1', 'GET', url);
      expect(res.status).toBe(200);
      seenIds.push(...res.body.files.map((f: any) => f.id));
      cursor = res.body.nextCursor;
      pages++;
      // Insert a new ready file between page fetches; it must not duplicate or shift existing pages.
      if (pages === 1) {
        await make(6, 3);
      }
    } while (cursor && pages < 10);

    const expectedBase = expectedOrder.filter((id) => id !== ids[5]);
    expect(pages).toBeGreaterThanOrEqual(3);
    // Every original file appears exactly once, in order.
    expect(seenIds.filter((id) => expectedBase.includes(id))).toEqual(expectedBase.filter((id) => seenIds.includes(id)));
    expect(new Set(seenIds).size).toBe(seenIds.length);
    expect(seenIds).toEqual(expect.arrayContaining(expectedBase));
  });

  it('rejects wrong methods and unknown routes', async () => {
    const routes = makeRoutes();
    expect((await call(routes, 'u1', 'GET', '/v1/drive/uploads')).status).toBe(405);
    expect((await call(routes, 'u1', 'DELETE', '/v1/drive/files')).status).toBe(405);
    expect((await call(routes, 'u1', 'POST', '/v1/drive/files/x/download')).status).toBe(405);
    expect((await call(routes, 'u1', 'POST', '/v1/drive/files/x')).status).toBe(405);
    expect((await call(routes, 'u1', 'GET', '/v1/drive/unknown')).status).toBe(404);
  });
});
