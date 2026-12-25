/**
 * Tests for resumable multipart uploads: init, presigned part PUTs, interruption & resume via
 * R2 ListParts, incomplete/wrong-size rejection, idempotent complete, abort, and reaper expiry.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { RouteError, type RouteContext } from '../src/route-context.js';
import {
  DEFAULT_DRIVE_BUCKET,
  DRIVE_MULTIPART_MIN_PART_BYTES,
  DRIVE_MULTIPART_SESSION_TTL_MS,
  registerDriveRoutes,
  type DriveConfig,
  type DriveRoutes,
} from '../src/drive/index.js';

const MIB = 1024 * 1024;
const PART = DRIVE_MULTIPART_MIN_PART_BYTES; // 5 MiB

const CFG: DriveConfig = {
  accountId: 'acct123',
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  bucket: DEFAULT_DRIVE_BUCKET,
  defaultLimitBytes: 50 * MIB,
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
  const objects = new Map<string, { size: number; body: string }>();
  const multiparts = new Map<string, { key: string; parts: Map<number, { size: number; etag: string; body: string }> }>();
  const abortedUploadIds: string[] = [];
  let abortStatus = 204;
  let onComplete: (() => void) | null = null;
  let seq = 0;

  const keyOf = (url: string) => decodeURIComponent(new URL(url).pathname.replace(/^\/quantmail-drive\//, ''));

  const fetchImpl = (async (input: any, init?: any) => {
    const parsed = new URL(String(input));
    const method = String(init?.method ?? 'GET').toUpperCase();
    const key = keyOf(String(input));

    if (method === 'POST' && parsed.searchParams.has('uploads')) {
      const uid = `r2-mp-${++seq}`;
      multiparts.set(uid, { key, parts: new Map() });
      return new Response(`<InitiateMultipartUploadResult><UploadId>${uid}</UploadId></InitiateMultipartUploadResult>`, { status: 200 });
    }
    if (method === 'GET' && parsed.searchParams.has('uploadId')) {
      const uid = parsed.searchParams.get('uploadId')!;
      const mp = multiparts.get(uid);
      if (!mp || mp.key !== key) return new Response(null, { status: 404 });
      const xml = [...mp.parts.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([n, p]) => `<Part><PartNumber>${n}</PartNumber><ETag>${p.etag}</ETag><Size>${p.size}</Size></Part>`)
        .join('');
      return new Response(`<ListPartsResult><IsTruncated>false</IsTruncated>${xml}</ListPartsResult>`, { status: 200 });
    }
    if (method === 'POST' && parsed.searchParams.has('uploadId')) {
      const uid = parsed.searchParams.get('uploadId')!;
      const mp = multiparts.get(uid);
      if (!mp || mp.key !== key) return new Response(null, { status: 404 });
      const ordered = [...mp.parts.entries()].sort((a, b) => a[0] - b[0]);
      objects.set(key, {
        size: ordered.reduce((s, [, p]) => s + p.size, 0),
        body: ordered.map(([, p]) => p.body).join('|'),
      });
      multiparts.delete(uid);
      if (onComplete) onComplete();
      return new Response('<CompleteMultipartUploadResult><ETag>"final"</ETag></CompleteMultipartUploadResult>', { status: 200 });
    }
    if (method === 'DELETE' && parsed.searchParams.has('uploadId')) {
      const uid = parsed.searchParams.get('uploadId')!;
      if (abortStatus >= 400) return new Response(null, { status: abortStatus });
      abortedUploadIds.push(uid);
      multiparts.delete(uid);
      return new Response(null, { status: abortStatus });
    }
    if (method === 'PUT' && parsed.searchParams.has('partNumber')) {
      const uid = parsed.searchParams.get('uploadId')!;
      const mp = multiparts.get(uid);
      if (!mp || mp.key !== key) return new Response(null, { status: 404 });
      const n = Number(parsed.searchParams.get('partNumber'));
      const size = Number(init?.headers?.['Content-Length'] ?? 0);
      mp.parts.set(n, { size, etag: `"etag-${n}"`, body: String(init?.body ?? `P${n}`) });
      return new Response(null, { status: 200 });
    }
    if (method === 'GET') {
      const obj = objects.get(key);
      return obj ? new Response(obj.body, { status: 200 }) : new Response(null, { status: 404 });
    }
    if (method === 'DELETE') {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 400 });
  }) as unknown as typeof fetch;

  return {
    objects,
    multiparts,
    abortedUploadIds,
    setAbortStatus: (s: number) => {
      abortStatus = s;
    },
    setOnComplete: (fn: (() => void) | null) => {
      onComplete = fn;
    },
    keyOf,
    fetchImpl,
  };
}

const open: DriveRoutes[] = [];
afterEach(() => {
  for (const r of open.splice(0)) r.close();
});

describe('Drive resumable multipart uploads', () => {
  it('resumes after interruption using R2 ListParts, verifies parts, and completes idempotently', async () => {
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

    // 12 MiB file with 5 MiB parts -> 3 parts (5 MiB, 5 MiB, 2 MiB).
    const totalSize = 12 * MIB;
    const init = await call(routes, 'alice', 'POST', '/v1/drive/multipart', {
      name: 'archive.tar.gz',
      size: totalSize,
      mime: 'application/gzip',
      partSize: PART,
    });
    expect(init.status).toBe(201);
    const sid = init.body.session.id as string;
    expect(init.body.session).toMatchObject({ partSize: PART, partCount: 3, status: 'active', missingParts: [1, 2, 3] });
    expect(init.body.quota).toMatchObject({ used: 0, reserved: totalSize });

    // Bob cannot inspect, sign parts for, complete, or abort Alice's session.
    expect((await call(routes, 'bob', 'GET', `/v1/drive/multipart/${sid}`)).status).toBe(404);
    expect((await call(routes, 'bob', 'POST', `/v1/drive/multipart/${sid}/parts`, { partNumbers: [1] })).status).toBe(404);
    expect((await call(routes, 'bob', 'POST', `/v1/drive/multipart/${sid}/complete`)).status).toBe(404);

    // Client signs and uploads parts 1 and 2, then disconnects before part 3.
    const batch1 = await call(routes, 'alice', 'POST', `/v1/drive/multipart/${sid}/parts`, { partNumbers: [1, 2] });
    expect(batch1.status).toBe(200);
    expect(batch1.body.parts.map((p: any) => p.headers['Content-Length'])).toEqual([String(PART), String(PART)]);
    for (const p of batch1.body.parts) {
      expect((await r2.fetchImpl(p.url, { method: 'PUT', headers: p.headers, body: `CHUNK-${p.partNumber}` })).status).toBe(200);
    }

    // Attempting to complete before part 3 fails with 409 INCOMPLETE_PARTS.
    const premature = await call(routes, 'alice', 'POST', `/v1/drive/multipart/${sid}/complete`);
    expect(premature.status).toBe(409);
    expect(premature.body.error.code).toBe('INCOMPLETE_PARTS');

    // Client comes back later (after interruption) and queries session state -> R2 ListParts shows 1 & 2 landed, 3 missing.
    clock.ms += 30 * 60_000;
    const resumed = await call(routes, 'alice', 'GET', `/v1/drive/multipart/${sid}`);
    expect(resumed.status).toBe(200);
    expect(resumed.body.session.uploadedParts.map((p: any) => p.partNumber)).toEqual([1, 2]);
    expect(resumed.body.session.missingParts).toEqual([3]);

    // Client signs ONLY the missing part 3 (2 MiB) and uploads it.
    const batch2 = await call(routes, 'alice', 'POST', `/v1/drive/multipart/${sid}/parts`, { partNumbers: [3] });
    expect(batch2.status).toBe(200);
    expect(batch2.body.parts[0].headers['Content-Length']).toBe(String(2 * MIB));
    await r2.fetchImpl(batch2.body.parts[0].url, { method: 'PUT', headers: batch2.body.parts[0].headers, body: 'CHUNK-3' });

    // Complete assembles the object, creates file + v1, and moves reserved -> used.
    const done = await call(routes, 'alice', 'POST', `/v1/drive/multipart/${sid}/complete`);
    expect(done.status).toBe(200);
    expect(done.body.file).toMatchObject({ name: 'archive.tar.gz', size: totalSize, status: 'ready', currentVersion: 1 });
    expect(done.body.version).toMatchObject({ versionNum: 1, size: totalSize });
    expect(done.body.quota).toMatchObject({ used: totalSize, reserved: 0 });

    // Idempotent retry of /complete does not double-count quota.
    const retry = await call(routes, 'alice', 'POST', `/v1/drive/multipart/${sid}/complete`);
    expect(retry.status).toBe(200);
    expect(retry.body.quota).toMatchObject({ used: totalSize, reserved: 0 });

    // Downloading the completed file reads all 3 assembled parts through the R2 adapter.
    const dl = await call(routes, 'alice', 'GET', `/v1/drive/files/${done.body.file.id}/download`);
    expect(dl.status).toBe(200);
    expect(await (await r2.fetchImpl(dl.body.url, { method: 'GET' })).text()).toBe('CHUNK-1|CHUNK-2|CHUNK-3');
  });

  it('expires stale multipart sessions in runCleanup, releases quota, and retries failed R2 aborts (#97 item 7)', async () => {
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

    const init = await call(routes, 'alice', 'POST', '/v1/drive/multipart', { name: 'abandoned.bin', size: 10 * MIB, partSize: PART });
    expect(init.status).toBe(201);
    const sid = init.body.session.id as string;
    expect(routes.store.getQuota('alice')).toMatchObject({ reserved: 10 * MIB, used: 0 });

    // Before expiry, cleanup leaves the session alone.
    clock.ms += DRIVE_MULTIPART_SESSION_TTL_MS - 1_000;
    const before = await routes.runCleanup();
    expect(before.sessionsExpired).toBeUndefined();
    expect(routes.store.getQuota('alice').reserved).toBe(10 * MIB);

    // Advance past expiry with R2 abort failing first -> quota is freed immediately and abort is retried.
    r2.setAbortStatus(500);
    clock.ms += 2_000;
    const first = await routes.runCleanup();
    expect(first.sessionsExpired).toBe(1);
    expect(first.sessionsAbortFailed).toBe(1);
    expect(routes.store.getQuota('alice')).toMatchObject({ reserved: 0, used: 0 });
    expect(r2.abortedUploadIds).toEqual([]);

    // Next cleanup succeeds in aborting the R2 multipart upload.
    r2.setAbortStatus(204);
    const second = await routes.runCleanup();
    expect(second.sessionsAborted).toBe(1);
    expect(r2.abortedUploadIds).toHaveLength(1);
    expect(r2.multiparts.size).toBe(0);
    expect(routes.store.getSession(sid)?.status).toBe('expired');
  });

  it('validates part sizes and rejects quota overflow', async () => {
    const r2 = makeFakeR2();
    const routes = registerDriveRoutes({ dbPath: ':memory:', config: { ...CFG, defaultLimitBytes: 8 * MIB }, fetchImpl: r2.fetchImpl, cleanupIntervalMs: 0 });
    open.push(routes);

    // Part size below R2's 5 MiB minimum -> 400 INVALID_PART_SIZE.
    const tooSmall = await call(routes, 'alice', 'POST', '/v1/drive/multipart', { name: 'a.bin', size: 6 * MIB, partSize: 1024 });
    expect(tooSmall.status).toBe(400);
    expect(tooSmall.body.error.code).toBe('INVALID_PART_SIZE');

    // Over quota -> 413 QUOTA_EXCEEDED without creating a session or calling R2.
    const tooBig = await call(routes, 'alice', 'POST', '/v1/drive/multipart', { name: 'big.bin', size: 10 * MIB, partSize: PART });
    expect(tooBig.status).toBe(413);
    expect(tooBig.body.error.code).toBe('QUOTA_EXCEEDED');
    expect(r2.multiparts.size).toBe(0);
  });

  it('cleans up the assembled R2 object if the file is deleted while CompleteMultipartUpload is in flight', async () => {
    const r2 = makeFakeR2();
    const routes = registerDriveRoutes({ dbPath: ':memory:', config: CFG, fetchImpl: r2.fetchImpl, cleanupIntervalMs: 0 });
    open.push(routes);

    // Create a ready file via multipart v1 first.
    const v1Init = await call(routes, 'alice', 'POST', '/v1/drive/multipart', { name: 'race.bin', size: 1024, partSize: PART });
    const v1Sid = v1Init.body.session.id as string;
    const v1Part = await call(routes, 'alice', 'POST', `/v1/drive/multipart/${v1Sid}/parts`, { partNumbers: [1] });
    await r2.fetchImpl(v1Part.body.parts[0].url, { method: 'PUT', headers: v1Part.body.parts[0].headers, body: 'v1' });
    const v1Done = await call(routes, 'alice', 'POST', `/v1/drive/multipart/${v1Sid}/complete`);
    const fileId = v1Done.body.file.id as string;

    // Start v2 upload and upload its part.
    const v2Init = await call(routes, 'alice', 'POST', '/v1/drive/multipart', { fileId, size: 2048, partSize: PART });
    const v2Sid = v2Init.body.session.id as string;
    const v2Key = routes.store.getSession(v2Sid)!.objectKey;
    const v2Part = await call(routes, 'alice', 'POST', `/v1/drive/multipart/${v2Sid}/parts`, { partNumbers: [1] });
    await r2.fetchImpl(v2Part.body.parts[0].url, { method: 'PUT', headers: v2Part.body.parts[0].headers, body: 'v2' });

    // Simulate concurrent file deletion (which aborts v2's session) while R2 finishes CompleteMultipartUpload.
    r2.setOnComplete(() => {
      routes.store.purgeFile('alice', fileId);
    });
    const res = await call(routes, 'alice', 'POST', `/v1/drive/multipart/${v2Sid}/complete`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('UPLOAD_NOT_ACTIVE');
    // The newly assembled v2 object must NOT leak in R2 or orphans.
    expect(r2.objects.has(v2Key)).toBe(false);
    expect(routes.store.listOrphans()).toEqual([]);
    expect(routes.store.getQuota('alice')).toMatchObject({ used: 0, reserved: 0 });
  });
});
