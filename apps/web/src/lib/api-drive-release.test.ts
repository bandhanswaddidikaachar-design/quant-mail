/**
 * Web Drive upload: a failed reservation release is a real, retriable state (#1354).
 * Pure client logic over a fake fetch and a fake XHR. Single-worker safe.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './api';
import {
  driveErrorMessage,
  runDriveUpload,
  tryReleaseDriveUpload,
  type DriveUploadJob,
} from './api-drive';

interface Call {
  url: string;
  method: string;
}

type Reply = { status?: number; body?: unknown };

/** Routes by "METHOD path"; `release` decides each DELETE /uploads/:id answer in order. */
function backend(opts: { release: Reply[]; sign?: () => string }): Call[] {
  const calls: Call[] = [];
  let signed = 0;
  let released = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { method?: string }) => {
      const method = init.method ?? 'GET';
      calls.push({ url, method });
      let out: Reply = { status: 204 };
      if (method === 'POST' && url === '/v1/drive/uploads') {
        signed += 1;
        const id = opts.sign ? opts.sign() : `u${signed}`;
        out = { status: 201, body: { uploadId: id, method: 'PUT', url: `https://r2.example/${id}?s=1`, headers: { 'Content-Type': 'text/plain' } } };
      } else if (method === 'POST' && url.endsWith('/complete')) {
        out = { body: { file: { id: 'f', name: 'a.txt', size: 3, mime: 'text/plain', status: 'ready', createdAt: '', parentId: null } } };
      } else if (method === 'DELETE' && url.startsWith('/v1/drive/uploads/')) {
        out = opts.release[Math.min(released, opts.release.length - 1)] ?? { status: 204 };
        released += 1;
      }
      const status = out.status ?? 200;
      return new Response(status === 204 ? null : JSON.stringify(out.body ?? {}), { status });
    }),
  );
  return calls;
}

class FakeXhr {
  static last: FakeXhr | null = null;
  static nextStatus = 200;
  status = 0;
  upload: { onprogress: ((e: ProgressEvent) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  constructor() {
    FakeXhr.last = this;
  }
  open(): void {}
  setRequestHeader(): void {}
  send(): void {
    queueMicrotask(() => {
      this.status = FakeXhr.nextStatus;
      this.onload?.();
    });
  }
  abort(): void {
    this.onabort?.();
  }
}
const createXhr = (): XMLHttpRequest => new FakeXhr() as unknown as XMLHttpRequest;
const file = new File(['abc'], 'a.txt', { type: 'text/plain' });
const fast = { createXhr, completeDelaysMs: [] as number[], sleep: async (): Promise<void> => undefined };

const signCalls = (calls: Call[]): number => calls.filter((c) => c.method === 'POST' && c.url === '/v1/drive/uploads').length;
const releaseCalls = (calls: Call[]): string[] => calls.filter((c) => c.method === 'DELETE').map((c) => c.url);
const serverError = { status: 503, body: { error: { code: 'TEMPORARILY_UNAVAILABLE', message: 'try later' } } };

afterEach(() => {
  vi.unstubAllGlobals();
  FakeXhr.last = null;
  FakeXhr.nextStatus = 200;
});

describe('tryReleaseDriveUpload', () => {
  it('is true for 204, 404 and 409 UPLOAD_COMPLETE, and false for anything that may leave the reservation held', async () => {
    backend({ release: [{ status: 204 }] });
    expect(await tryReleaseDriveUpload('u1')).toBe(true);
    backend({ release: [{ status: 404, body: { error: { code: 'UPLOAD_NOT_FOUND', message: 'gone' } } }] });
    expect(await tryReleaseDriveUpload('u1')).toBe(true);
    backend({ release: [{ status: 409, body: { error: { code: 'UPLOAD_COMPLETE', message: 'ready' } } }] });
    expect(await tryReleaseDriveUpload('u1')).toBe(true);
    backend({ release: [serverError] });
    expect(await tryReleaseDriveUpload('u1')).toBe(false);
    backend({ release: [{ status: 429, body: { error: { code: 'RATE_LIMITED', message: 'slow down' } } }] });
    expect(await tryReleaseDriveUpload('u1')).toBe(false);
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('offline'))));
    expect(await tryReleaseDriveUpload('u1')).toBe(false);
  });
});

describe('failed release is retriable and never double-reserves', () => {
  it('keeps the id when the release fails after a failed PUT, and signs nothing new while it keeps failing', async () => {
    const calls = backend({ release: [serverError, serverError] });
    const job: DriveUploadJob = { putDone: false };

    FakeXhr.nextStatus = 500;
    const first = await runDriveUpload(file, job, fast).catch((c: unknown) => c);
    expect(first).toMatchObject({ code: 'UPLOAD_FAILED' });
    expect(job).toEqual({ putDone: false, uploadId: undefined, pendingRelease: 'u1' });
    expect(signCalls(calls)).toBe(1);

    // Retry while the release still fails: stops with a retriable error, signs nothing, keeps the id.
    const second = await runDriveUpload(file, job, fast).catch((c: unknown) => c);
    expect(second).toMatchObject({ code: 'RELEASE_PENDING', status: 0 });
    expect(signCalls(calls)).toBe(1);
    expect(job.pendingRelease).toBe('u1');
    expect(releaseCalls(calls)).toEqual(['/v1/drive/uploads/u1', '/v1/drive/uploads/u1']);
    expect(driveErrorMessage(second)).toMatch(/still being cleaned up/);
  });

  it('once the release succeeds on a retry, it signs exactly one new upload and finishes', async () => {
    const calls = backend({ release: [serverError, { status: 204 }] });
    const job: DriveUploadJob = { putDone: false };

    FakeXhr.nextStatus = 500;
    await runDriveUpload(file, job, fast).catch(() => undefined);
    expect(job.pendingRelease).toBe('u1');

    FakeXhr.nextStatus = 200;
    const done = await runDriveUpload(file, job, fast);
    expect(done.file.id).toBe('f');
    expect(job.pendingRelease).toBeUndefined();
    // Order: sign #1, release u1 (fails), release u1 (ok), sign #2, complete u2.
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST /v1/drive/uploads',
      'DELETE /v1/drive/uploads/u1',
      'DELETE /v1/drive/uploads/u1',
      'POST /v1/drive/uploads',
      'POST /v1/drive/uploads/u2/complete',
    ]);
    const sign2 = calls.findIndex((c, i) => i > 0 && c.method === 'POST' && c.url === '/v1/drive/uploads');
    const okRelease = calls.map((c) => c.method).lastIndexOf('DELETE');
    expect(okRelease).toBeLessThan(sign2);
  });

  it('keeps the id when the release fails after cancel, then releases it first on the next attempt', async () => {
    const calls = backend({ release: [serverError, { status: 204 }] });
    const job: DriveUploadJob = { putDone: false };
    const controller = new AbortController();
    const cancelled = runDriveUpload(file, job, { ...fast, signal: controller.signal }).catch((c: unknown) => c);
    controller.abort();
    expect(await cancelled).toMatchObject({ name: 'UploadAbortedError' });
    expect(job.pendingRelease).toBe('u1');

    const done = await runDriveUpload(file, job, fast);
    expect(done.file.id).toBe('f');
    expect(releaseCalls(calls)).toEqual(['/v1/drive/uploads/u1', '/v1/drive/uploads/u1']);
    expect(signCalls(calls)).toBe(2);
    expect(job.pendingRelease).toBeUndefined();
  });

  it('keeps the id when the release fails after complete exhausts UPLOAD_NOT_FOUND, then releases it before signing', async () => {
    const calls: Call[] = [];
    let completes = 0;
    let releases = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { method?: string }) => {
        const method = init.method ?? 'GET';
        calls.push({ url, method });
        if (method === 'POST' && url === '/v1/drive/uploads') {
          const id = calls.filter((c) => c.method === 'POST' && c.url === '/v1/drive/uploads').length === 1 ? 'u1' : 'u2';
          return new Response(JSON.stringify({ uploadId: id, method: 'PUT', url: `https://r2.example/${id}`, headers: { 'Content-Type': 'text/plain' } }), { status: 201 });
        }
        if (url.endsWith('/complete')) {
          completes += 1;
          if (url.includes('/u1/')) return new Response(JSON.stringify({ error: { code: 'UPLOAD_NOT_FOUND', message: 'not yet' } }), { status: 409 });
          return new Response(JSON.stringify({ file: { id: 'f', name: 'a.txt', size: 3, mime: 'text/plain', status: 'ready', createdAt: '', parentId: null } }), { status: 200 });
        }
        releases += 1;
        return releases === 1 ? new Response(JSON.stringify({}), { status: 503 }) : new Response(null, { status: 204 });
      }),
    );
    const job: DriveUploadJob = { putDone: false };
    const first = await runDriveUpload(file, job, fast).catch((c: unknown) => c);
    expect(first).toMatchObject({ code: 'UPLOAD_NOT_FOUND' });
    expect(job).toEqual({ putDone: false, uploadId: undefined, pendingRelease: 'u1' });
    expect(completes).toBe(1);

    const done = await runDriveUpload(file, job, fast);
    expect(done.file.id).toBe('f');
    const order = calls.map((c) => `${c.method} ${c.url}`);
    expect(order.indexOf('DELETE /v1/drive/uploads/u1')).toBeGreaterThan(-1);
    expect(order.lastIndexOf('DELETE /v1/drive/uploads/u1')).toBeLessThan(order.lastIndexOf('POST /v1/drive/uploads'));
  });

  it('does not set pendingRelease when the release works, and SIZE_MISMATCH never needs one', async () => {
    const calls = backend({ release: [{ status: 204 }] });
    const job: DriveUploadJob = { putDone: false };
    FakeXhr.nextStatus = 500;
    await runDriveUpload(file, job, fast).catch(() => undefined);
    expect(job.pendingRelease).toBeUndefined();
    expect(releaseCalls(calls)).toEqual(['/v1/drive/uploads/u1']);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/v1/drive/uploads'
          ? new Response(JSON.stringify({ uploadId: 'm1', method: 'PUT', url: 'https://r2.example/m1', headers: {} }), { status: 201 })
          : new Response(JSON.stringify({ error: { code: 'SIZE_MISMATCH', message: 'size' } }), { status: 409 }),
      ),
    );
    FakeXhr.nextStatus = 200;
    const mismatchJob: DriveUploadJob = { putDone: false };
    const failure = await runDriveUpload(file, mismatchJob, fast).catch((c: unknown) => c);
    expect(failure).toBeInstanceOf(ApiError);
    expect(mismatchJob.pendingRelease).toBeUndefined();
  });

  it('a retry that is only waiting on a pending release is a normal error row: retriable, not final', () => {
    const cause = new ApiError('x', 0, 'RELEASE_PENDING');
    expect(cause.code).not.toBe('SIZE_MISMATCH');
    expect(driveErrorMessage(cause)).not.toMatch(/Choose it again/);
  });
});
