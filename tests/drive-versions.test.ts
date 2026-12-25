/**
 * Tests for Drive immutable versions, non-destructive restore, legacy v1 DB migration/backfill,
 * version-safe quota math, and reaper handling of versioned keys.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { RouteError, type RouteContext } from '../src/route-context.js';
import {
  DEFAULT_DRIVE_BUCKET,
  DRIVE_MULTIPART_MIN_PART_BYTES,
  DRIVE_SCHEMA_VERSION,
  DriveStore,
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

const MIB = 1024 * 1024;
const PART = DRIVE_MULTIPART_MIN_PART_BYTES; // 5 MiB

interface Res {
  status: number;
  body: any;
  headers: Record<string, string>;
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

/** Minimal in-memory R2 fake supporting single PUT/HEAD/GET/DELETE and S3 multipart APIs. */
function makeFakeR2() {
  const objects = new Map<string, { size: number; body: string }>();
  const multiparts = new Map<string, { key: string; parts: Map<number, { size: number; etag: string; body: string }> }>();
  const calls: Array<{ method: string; key: string; query: string }> = [];
  let seq = 0;

  const keyFromUrl = (url: string): string => decodeURIComponent(new URL(url).pathname.replace(/^\/quantmail-drive\//, ''));

  const fetchImpl = (async (input: any, init?: any) => {
    const url = String(input);
    const parsed = new URL(url);
    const method = String(init?.method ?? 'GET').toUpperCase();
    const key = keyFromUrl(url);
    calls.push({ method, key, query: parsed.search });

    // CreateMultipartUpload: POST ?uploads=
    if (method === 'POST' && parsed.searchParams.has('uploads')) {
      const uid = `r2-up-${++seq}`;
      multiparts.set(uid, { key, parts: new Map() });
      return new Response(`<InitiateMultipartUploadResult><UploadId>${uid}</UploadId></InitiateMultipartUploadResult>`, { status: 200 });
    }
    // ListParts: GET ?uploadId=...
    if (method === 'GET' && parsed.searchParams.has('uploadId')) {
      const uid = parsed.searchParams.get('uploadId')!;
      const mp = multiparts.get(uid);
      if (!mp || mp.key !== key) return new Response('<Error><Code>NoSuchUpload</Code></Error>', { status: 404 });
      const entries = [...mp.parts.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([n, p]) => `<Part><PartNumber>${n}</PartNumber><ETag>${p.etag}</ETag><Size>${p.size}</Size></Part>`)
        .join('');
      return new Response(`<ListPartsResult><IsTruncated>false</IsTruncated>${entries}</ListPartsResult>`, { status: 200 });
    }
    // CompleteMultipartUpload: POST ?uploadId=...
    if (method === 'POST' && parsed.searchParams.has('uploadId')) {
      const uid = parsed.searchParams.get('uploadId')!;
      const mp = multiparts.get(uid);
      if (!mp || mp.key !== key) return new Response('<Error><Code>NoSuchUpload</Code></Error>', { status: 404 });
      const ordered = [...mp.parts.entries()].sort((a, b) => a[0] - b[0]);
      const totalSize = ordered.reduce((s, [, p]) => s + p.size, 0);
      const joinedBody = ordered.map(([, p]) => p.body).join('');
      objects.set(key, { size: totalSize, body: joinedBody });
      multiparts.delete(uid);
      return new Response('<CompleteMultipartUploadResult><ETag>"mp-final"</ETag></CompleteMultipartUploadResult>', { status: 200 });
    }
    // AbortMultipartUpload: DELETE ?uploadId=...
    if (method === 'DELETE' && parsed.searchParams.has('uploadId')) {
      multiparts.delete(parsed.searchParams.get('uploadId')!);
      return new Response(null, { status: 204 });
    }
    // UploadPart: PUT ?partNumber=...&uploadId=...
    if (method === 'PUT' && parsed.searchParams.has('partNumber') && parsed.searchParams.has('uploadId')) {
      const uid = parsed.searchParams.get('uploadId')!;
      const partNumber = Number(parsed.searchParams.get('partNumber'));
      const mp = multiparts.get(uid);
      if (!mp || mp.key !== key) return new Response(null, { status: 404 });
      const size = Number(init?.headers?.['Content-Length'] ?? init?.headers?.['content-length'] ?? 0);
      const body = typeof init?.body === 'string' ? init.body : `part-${partNumber}`;
      const etag = `"etag-${uid}-${partNumber}"`;
      mp.parts.set(partNumber, { size, etag, body });
      return new Response(null, { status: 200, headers: { etag } });
    }
    // Single-PUT object
    if (method === 'PUT') {
      const size = Number(init?.headers?.['Content-Length'] ?? init?.headers?.['content-length'] ?? 0);
      objects.set(key, { size, body: typeof init?.body === 'string' ? init.body : '' });
      return new Response(null, { status: 200 });
    }
    if (method === 'HEAD') {
      const obj = objects.get(key);
      if (!obj) return new Response(null, { status: 404 });
      return new Response(null, { status: 200, headers: { 'content-length': String(obj.size) } });
    }
    if (method === 'GET') {
      const obj = objects.get(key);
      if (!obj) return new Response(null, { status: 404 });
      return new Response(obj.body, { status: 200, headers: { 'content-length': String(obj.size) } });
    }
    if (method === 'DELETE') {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 400 });
  }) as unknown as typeof fetch;

  return { objects, multiparts, calls, fetchImpl, keyFromUrl };
}

const openRoutes: DriveRoutes[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const r of openRoutes.splice(0)) r.close();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Uploads a new version of an existing file via multipart and completes it. */
async function uploadNewVersion(
  routes: DriveRoutes,
  r2: ReturnType<typeof makeFakeR2>,
  actor: string,
  fileId: string,
  size: number,
  bodyLabel: string,
  mime = 'text/plain',
) {
  const init = await call(routes, actor, 'POST', '/v1/drive/multipart', { fileId, size, mime, partSize: PART });
  expect(init.status).toBe(201);
  const sessionId = init.body.session.id as string;
  const partCount = init.body.session.partCount as number;
  const partNumbers = Array.from({ length: partCount }, (_, i) => i + 1);
  const signed = await call(routes, actor, 'POST', `/v1/drive/multipart/${sessionId}/parts`, { partNumbers });
  expect(signed.status).toBe(200);
  for (const p of signed.body.parts) {
    const put = await r2.fetchImpl(p.url, { method: 'PUT', headers: p.headers, body: `${bodyLabel}#${p.partNumber}` });
    expect(put.status).toBe(200);
  }
  const done = await call(routes, actor, 'POST', `/v1/drive/multipart/${sessionId}/complete`);
  expect(done.status).toBe(200);
  return { sessionId, ...done.body };
}

describe('Drive versions, restore and legacy-key compatibility', () => {
  it('migrates a legacy v1 drive.sqlite idempotently, backfills version 1 and reads the legacy <owner>/<fileId> key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'drive-legacy-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'drive.sqlite');

    // Build an authentic pre-A1 v1 database (8-column files table, no file_versions/ACL/shares/sessions).
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE files (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL,
        mime TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending', 'ready')),
        created_at TEXT NOT NULL, parent_id TEXT
      );
      CREATE TABLE quota (owner_id TEXT PRIMARY KEY, used INTEGER NOT NULL DEFAULT 0, reserved INTEGER NOT NULL DEFAULT 0, "limit" INTEGER NOT NULL);
      CREATE TABLE orphans (key TEXT PRIMARY KEY, owner_id TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE upload_claims (file_id TEXT PRIMARY KEY, claimed_at TEXT NOT NULL);
    `);
    legacy
      .prepare("INSERT INTO files VALUES ('legacy01', 'alice', 'tax-2025.pdf', 4096, 'application/pdf', 'ready', '2026-01-10T00:00:00.000Z', NULL)")
      .run();
    legacy
      .prepare("INSERT INTO files VALUES ('pending01', 'alice', 'inflight.bin', 100, 'application/octet-stream', 'pending', '2026-01-10T00:01:00.000Z', NULL)")
      .run();
    legacy.prepare('INSERT INTO quota VALUES (?, 4096, 100, ?)').run('alice', 100 * MIB);
    legacy.close();

    // Pre-populate the legacy R2 object at `alice/legacy01`.
    const r2 = makeFakeR2();
    r2.objects.set('alice/legacy01', { size: 4096, body: 'LEGACY-V1-BYTES' });

    // Reopen through registerDriveRoutes -> additive v2 migration runs.
    const routes = registerDriveRoutes({
      dbPath,
      config: { ...CFG, defaultLimitBytes: 100 * MIB },
      now: () => new Date('2026-12-24T12:00:00.000Z'),
      fetchImpl: r2.fetchImpl,
      cleanupIntervalMs: 0,
    });
    openRoutes.push(routes);

    expect(routes.store.schemaVersion()).toBe(DRIVE_SCHEMA_VERSION);
    // No R2 objects were touched during migration.
    expect(r2.calls).toEqual([]);

    // Reopening a second time is idempotent and does not duplicate version 1.
    const second = new DriveStore(dbPath);
    expect(second.schemaVersion()).toBe(DRIVE_SCHEMA_VERSION);
    expect(second.listVersions('alice', 'legacy01')).toHaveLength(1);
    second.close();

    // Pending legacy file was NOT backfilled into file_versions.
    expect(routes.store.listVersions('alice', 'pending01')).toEqual([]);

    // Version 1 points at the untouched legacy key.
    const versions = await call(routes, 'alice', 'GET', '/v1/drive/files/legacy01/versions');
    expect(versions.status).toBe(200);
    expect(versions.body.currentVersion).toBe(1);
    expect(versions.body.versions).toHaveLength(1);
    expect(versions.body.versions[0]).toMatchObject({ versionNum: 1, size: 4096, mime: 'application/pdf', createdBy: 'alice' });

    // Download resolves to the legacy `<owner>/<fileId>` key and reads the legacy bytes.
    const dl = await call(routes, 'alice', 'GET', '/v1/drive/files/legacy01/download');
    expect(dl.status).toBe(200);
    expect(dl.body.version).toBe(1);
    expect(r2.keyFromUrl(dl.body.url)).toBe('alice/legacy01');
    const fetched = await r2.fetchImpl(dl.body.url, { method: 'GET' });
    expect(await fetched.text()).toBe('LEGACY-V1-BYTES');
  });

  it('stores v2+ under unique keys without overwriting v1, supports non-destructive restore and accurate quota math', async () => {
    const r2 = makeFakeR2();
    const clock = { ms: Date.UTC(2026, 11, 24, 12, 0, 0) };
    const routes = registerDriveRoutes({
      dbPath: ':memory:',
      config: { ...CFG, defaultLimitBytes: 50 * MIB },
      now: () => new Date(clock.ms),
      fetchImpl: r2.fetchImpl,
      cleanupIntervalMs: 0,
    });
    openRoutes.push(routes);

    // 1. Legacy single-PUT upload creates v1 at `alice/<fileId>`.
    const v1Size = 1024;
    const up1 = await call(routes, 'alice', 'POST', '/v1/drive/uploads', { name: 'spec.txt', size: v1Size, mime: 'text/plain' });
    expect(up1.status).toBe(201);
    const fileId = up1.body.upload.id as string;
    await r2.fetchImpl(up1.body.url, { method: 'PUT', headers: up1.body.headers, body: 'V1-CONTENT' });
    const done1 = await call(routes, 'alice', 'POST', `/v1/drive/uploads/${fileId}/complete`);
    expect(done1.status).toBe(200);
    expect(done1.body.file.currentVersion).toBe(1);
    expect(routes.store.getQuota('alice')).toMatchObject({ used: v1Size, reserved: 0 });

    // 2. A failed/aborted v2 multipart upload never overwrites v1's blob or metadata.
    const abortedInit = await call(routes, 'alice', 'POST', '/v1/drive/multipart', { fileId, size: 2048, partSize: PART });
    expect(abortedInit.status).toBe(201);
    expect(routes.store.getQuota('alice')).toMatchObject({ used: v1Size, reserved: 2048 });
    expect((await call(routes, 'alice', 'DELETE', `/v1/drive/multipart/${abortedInit.body.session.id}`)).status).toBe(204);
    expect(routes.store.getQuota('alice')).toMatchObject({ used: v1Size, reserved: 0 });
    expect(r2.objects.get(`alice/${fileId}`)?.body).toBe('V1-CONTENT');

    // 3. Successful v2 upload uses a distinct session key `alice/<fileId>/<sessionId>`, leaving v1 untouched.
    clock.ms += 60_000;
    const v2Size = 2048;
    const v2 = await uploadNewVersion(routes, r2, 'alice', fileId, v2Size, 'V2-CONTENT');
    expect(v2.version.versionNum).toBe(2);
    expect(v2.file.currentVersion).toBe(2);
    expect(v2.file.size).toBe(v2Size);
    expect(routes.store.getQuota('alice')).toMatchObject({ used: v1Size + v2Size, reserved: 0 });

    const v1Record = routes.store.getVersion('alice', fileId, 1)!;
    const v2Record = routes.store.getVersion('alice', fileId, 2)!;
    expect(v1Record.objectKey).toBe(`alice/${fileId}`);
    expect(v2Record.objectKey).toBe(`alice/${fileId}/${v2.sessionId}`);
    expect(v2Record.objectKey).not.toBe(v1Record.objectKey);

    // Immutability trigger blocks direct SQL UPDATE on file_versions.
    expect(() => {
      routes.store.db.prepare('UPDATE file_versions SET size = 999 WHERE id = ?').run(v1Record.id);
    }).toThrow(/immutable/i);

    // Download default gets v2; ?version=1 still reads the legacy v1 object.
    const dlLatest = await call(routes, 'alice', 'GET', `/v1/drive/files/${fileId}/download`);
    expect(dlLatest.body.version).toBe(2);
    expect(r2.keyFromUrl(dlLatest.body.url)).toBe(v2Record.objectKey);
    expect(await (await r2.fetchImpl(dlLatest.body.url, { method: 'GET' })).text()).toBe('V2-CONTENT#1');

    const dlV1 = await call(routes, 'alice', 'GET', `/v1/drive/files/${fileId}/download?version=1`);
    expect(dlV1.body.version).toBe(1);
    expect(r2.keyFromUrl(dlV1.body.url)).toBe(`alice/${fileId}`);
    expect(await (await r2.fetchImpl(dlV1.body.url, { method: 'GET' })).text()).toBe('V1-CONTENT');

    // 4. Restore v1 -> appends v3 referencing v1's object, without double-counting quota!
    clock.ms += 60_000;
    const restored = await call(routes, 'alice', 'POST', `/v1/drive/files/${fileId}/versions/1/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.version).toMatchObject({ versionNum: 3, size: v1Size, restoredFromVersionId: v1Record.id });
    expect(restored.body.file).toMatchObject({ currentVersion: 3, size: v1Size });
    expect(restored.body.quota).toMatchObject({ used: v1Size + v2Size, reserved: 0 });

    // Default download now serves v3 -> same legacy v1 object!
    const dlAfterRestore = await call(routes, 'alice', 'GET', `/v1/drive/files/${fileId}/download`);
    expect(dlAfterRestore.body.version).toBe(3);
    expect(r2.keyFromUrl(dlAfterRestore.body.url)).toBe(`alice/${fileId}`);
    expect(await (await r2.fetchImpl(dlAfterRestore.body.url, { method: 'GET' })).text()).toBe('V1-CONTENT');

    // List versions returns [3, 2, 1].
    const listed = await call(routes, 'alice', 'GET', `/v1/drive/files/${fileId}/versions`);
    expect(listed.body.versions.map((v: any) => v.versionNum)).toEqual([3, 2, 1]);

    // 5. Reaper must NOT delete a tombstoned version key while a version still references it.
    routes.store.recordOrphan({ key: v2Record.objectKey, ownerId: 'alice', reason: 'stale', createdAt: new Date(clock.ms).toISOString() });
    const cleanWhileLive = await routes.runCleanup();
    expect(cleanWhileLive.orphansSkipped).toBe(1);
    expect(cleanWhileLive.orphansDeleted).toBe(0);
    expect(r2.objects.has(v2Record.objectKey)).toBe(true);

    // 6. Hard delete purges both distinct R2 objects and returns quota to exact 0 (not negative, not double-subtracted).
    const del = await call(routes, 'alice', 'DELETE', `/v1/drive/files/${fileId}`);
    expect(del.status).toBe(204);
    expect(routes.store.getQuota('alice')).toMatchObject({ used: 0, reserved: 0 });
    expect(r2.objects.has(`alice/${fileId}`)).toBe(false);
    expect(r2.objects.has(v2Record.objectKey)).toBe(false);
    expect(routes.store.listOrphans()).toEqual([]);

    // 7. Reaper accepts and cleans 3-segment `<owner>/<fileId>/<sessionId>` orphan keys once unreferenced.
    const orphanKey = `alice/${fileId}/mp_orphan999`;
    r2.objects.set(orphanKey, { size: 50, body: 'orphan' });
    routes.store.recordOrphan({ key: orphanKey, ownerId: 'alice', reason: 'delete_failed', createdAt: new Date(clock.ms).toISOString() });
    const cleaned = await routes.runCleanup();
    expect(cleaned.orphansDeleted).toBe(1);
    expect(r2.objects.has(orphanKey)).toBe(false);
    expect(routes.store.listOrphans()).toEqual([]);
  });
});
