import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './api';
import {
  DRIVE_FILE_CHANGED_MESSAGE,
  DRIVE_MAX_CONCURRENT_UPLOADS,
  UploadAbortedError,
  completeDriveUpload,
  createDriveUpload,
  deleteDriveFile,
  driveErrorMessage,
  driveFileName,
  driveKind,
  driveMime,
  filesFromDataTransfer,
  filterDriveFiles,
  grantDriveAccess,
  createDriveShare,
  revokeDriveShare,
  isDriveDisabled,
  isFinalUploadError,
  listDriveFiles,
  normalizeDriveFile,
  normalizeQuota,
  pickQueuedUploads,
  putToPresignedUrl,
  quotaFraction,
  quotaLevel,
  quotaText,
  releaseDriveUpload,
  runDriveUpload,
  uploadPercent,
  uploadStatusText,
  type DriveFile,
  type DriveUploadJob,
} from './api-drive';

interface Call {
  url: string;
  method: string;
  body?: unknown;
  headers: Record<string, string>;
}

function stubFetch(handler: (call: Call) => { status?: number; body?: unknown; headers?: Record<string, string> }): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { method?: string; body?: string; headers?: Record<string, string> }) => {
      const call: Call = {
        url,
        method: init.method ?? 'GET',
        body: init.body ? JSON.parse(init.body) : undefined,
        headers: init.headers ?? {},
      };
      calls.push(call);
      const out = handler(call);
      const status = out.status ?? 200;
      return new Response(status === 204 ? null : JSON.stringify(out.body ?? {}), { status, headers: out.headers });
    }),
  );
  return calls;
}

class FakeXhr {
  static last: FakeXhr | null = null;
  method = '';
  url = '';
  headers: Record<string, string> = {};
  sent: unknown = null;
  aborted = false;
  status = 0;
  upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  constructor() {
    FakeXhr.last = this;
  }
  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string): void {
    this.headers[name] = value;
  }
  send(body: unknown): void {
    this.sent = body;
  }
  abort(): void {
    this.aborted = true;
    this.onabort?.();
  }
  progress(loaded: number, total: number): void {
    this.upload.onprogress?.({ lengthComputable: true, loaded, total } as ProgressEvent);
  }
  finish(status: number): void {
    this.status = status;
    this.onload?.();
  }
}
const createXhr = (): XMLHttpRequest => new FakeXhr() as unknown as XMLHttpRequest;

afterEach(() => {
  vi.unstubAllGlobals();
  FakeXhr.last = null;
});

describe('api-drive pure helpers', () => {
  it('makes a name the server accepts', () => {
    expect(driveFileName('a/b\\c.txt')).toBe('a_b_c.txt');
    expect(driveFileName('   ')).toBe('Untitled');
    const long = `${'x'.repeat(300)}.pdf`;
    const name = driveFileName(long);
    expect(name.length).toBe(255);
    expect(name.endsWith('.pdf')).toBe(true);
  });

  it('lowercases mime types, strips parameters and falls back to octet-stream', () => {
    expect(driveMime('Text/Plain; charset=utf-8')).toBe('text/plain');
    expect(driveMime('')).toBe('application/octet-stream');
    expect(driveMime('not a type')).toBe('application/octet-stream');
  });

  it('classifies files for the icon', () => {
    expect(driveKind('image/png', 'a.png')).toBe('image');
    expect(driveKind('application/octet-stream', 'report.PDF')).toBe('pdf');
    expect(driveKind('', 'sheet.xlsx')).toBe('spreadsheet');
    expect(driveKind('', 'backup.zip')).toBe('archive');
    expect(driveKind('text/plain', 'notes.txt')).toBe('document');
    expect(driveKind('application/octet-stream', 'blob')).toBe('other');
  });

  it('computes quota fraction, level and text including reserved bytes', () => {
    const q = { used: 800, reserved: 150, limit: 1000 };
    expect(quotaFraction(q)).toBeCloseTo(0.95);
    expect(quotaLevel(q)).toBe('full');
    expect(quotaLevel({ used: 800, reserved: 0, limit: 1000 })).toBe('warn');
    expect(quotaLevel({ used: 10, reserved: 0, limit: 1000 })).toBe('ok');
    expect(quotaFraction({ used: 5, reserved: 0, limit: 0 })).toBe(0);
    expect(quotaFraction({ used: 5000, reserved: 0, limit: 1000 })).toBe(1);
    expect(quotaText({ used: 1024, reserved: 0, limit: 5 * 1024 * 1024 * 1024 })).toBe('1.0 KB of 5.0 GB used');
  });

  it('filters loaded files by name, case-insensitively', () => {
    const driveFile = (id: string, name: string): DriveFile => ({
      id,
      name,
      size: 1,
      mime: 'application/octet-stream',
      status: 'ready',
      createdAt: '2026-01-01T00:00:00Z',
      parentId: null,
    });
    const files: DriveFile[] = [driveFile('1', 'Budget.xlsx'), driveFile('2', 'notes.txt')];
    expect(filterDriveFiles(files, ' BUD ').map((f) => f.id)).toEqual(['1']);
    expect(filterDriveFiles(files, '')).toHaveLength(2);
  });

  it('starts queued uploads only up to the concurrency limit', () => {
    const rows = [
      { id: 'a', status: 'uploading' as const },
      { id: 'b', status: 'finishing' as const },
      { id: 'c', status: 'queued' as const },
      { id: 'd', status: 'queued' as const },
      { id: 'e', status: 'error' as const },
    ];
    expect(DRIVE_MAX_CONCURRENT_UPLOADS).toBe(3);
    expect(pickQueuedUploads(rows)).toEqual(['c']);
    expect(pickQueuedUploads(rows.slice(2))).toEqual(['c', 'd']);
    expect(pickQueuedUploads(rows, 2)).toEqual([]);
  });

  it('reports upload progress text', () => {
    expect(uploadPercent({ status: 'uploading', size: 200, loaded: 50 })).toBe(25);
    expect(uploadPercent({ status: 'uploading', size: 0, loaded: 0 })).toBe(0);
    expect(uploadPercent({ status: 'done', size: 200, loaded: 0 })).toBe(100);
    expect(uploadStatusText({ status: 'error', size: 1, loaded: 0, error: 'Nope' })).toBe('Nope');
    expect(uploadStatusText({ status: 'uploading', size: 2048, loaded: 1024 })).toBe('50% · 1.0 KB of 2.0 KB');
  });

  it('reads dropped files and skips folders', () => {
    const file = new File(['x'], 'a.txt');
    const dir = { kind: 'file', getAsFile: () => new File([''], 'dir'), webkitGetAsEntry: () => ({ isDirectory: true }) };
    const plain = { kind: 'file', getAsFile: () => file, webkitGetAsEntry: () => ({ isDirectory: false }) };
    const text = { kind: 'string', getAsFile: () => null };
    expect(filesFromDataTransfer({ items: [dir, plain, text] })).toEqual({ files: [file], skippedFolders: 1 });
    expect(filesFromDataTransfer({ files: [file] })).toEqual({ files: [file], skippedFolders: 0 });
  });

  it('normalizes server rows defensively', () => {
    expect(normalizeDriveFile({ id: 'f1', name: 'a', size: 5, mime: 'text/plain', status: 'ready', createdAt: 't', parentId: null })).toEqual({
      id: 'f1',
      name: 'a',
      size: 5,
      mime: 'text/plain',
      status: 'ready',
      createdAt: 't',
      parentId: null,
    });
    expect(normalizeDriveFile({ id: '', name: 'a' })).toBeNull();
    expect(normalizeDriveFile('x')).toBeNull();
    expect(normalizeDriveFile({ id: 'f', name: 'n', size: -4 })?.size).toBe(0);
    expect(normalizeQuota({ used: 10, reserved: 5, limit: 100 })).toEqual({ used: 10, reserved: 5, limit: 100, available: 85 });
    expect(normalizeQuota({ used: 'x' })).toBeNull();
  });
});

describe('driveErrorMessage', () => {
  it('shows "Drive is being set up" for 503 DRIVE_DISABLED', () => {
    const cause = new ApiError('Drive storage is not configured', 503, 'DRIVE_DISABLED');
    expect(isDriveDisabled(cause)).toBe(true);
    expect(driveErrorMessage(cause)).toBe('Drive is being set up');
    expect(isDriveDisabled(new ApiError('x', 503, 'OTHER'))).toBe(false);
  });

  it('maps quota, rate limit and network errors to plain text', () => {
    expect(driveErrorMessage(new ApiError('x', 413, 'QUOTA_EXCEEDED'))).toMatch(/Not enough storage/);
    expect(driveErrorMessage(new ApiError('x', 429, 'RATE_LIMITED', 30))).toContain('30 seconds');
    expect(driveErrorMessage(new ApiError('x', 0, 'NETWORK_ERROR'))).toMatch(/Cannot reach/);
    expect(driveErrorMessage(new Error('boom'))).toBe('boom');
  });
});

describe('Drive API calls', () => {
  it('lists files with a cursor and parses quota', async () => {
    const calls = stubFetch(() => ({
      body: {
        files: [{ id: 'f1', name: 'a.txt', size: 3, mime: 'text/plain', status: 'ready', createdAt: '2026-01-01T00:00:00Z', parentId: null }, { bad: true }],
        nextCursor: 'abc',
        quota: { used: 3, reserved: 0, limit: 100, available: 97 },
      },
    }));
    const page = await listDriveFiles({ cursor: 'xyz', limit: 10 });
    expect(calls[0]?.url).toBe('/v1/drive/files?limit=10&cursor=xyz');
    expect(page.files.map((f) => f.id)).toEqual(['f1']);
    expect(page.nextCursor).toBe('abc');
    expect(page.quota?.available).toBe(97);
  });

  it('signs an upload with name, size, mime and reads uploadId, url and headers', async () => {
    const calls = stubFetch(() => ({
      status: 201,
      body: {
        uploadId: 'u1',
        upload: { id: 'u1' },
        method: 'PUT',
        url: 'https://r2.example/obj?sig=1',
        headers: { 'Content-Length': '3', 'Content-Type': 'text/plain' },
        expiresAt: '2026-01-01T00:15:00Z',
        quota: { used: 0, reserved: 3, limit: 100 },
      },
    }));
    const ticket = await createDriveUpload({ name: 'a.txt', size: 3, mime: 'text/plain' });
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/v1/drive/uploads', body: { name: 'a.txt', size: 3, mime: 'text/plain' } });
    expect(ticket.uploadId).toBe('u1');
    expect(ticket.headers['Content-Type']).toBe('text/plain');
  });

  it('rejects a non-http upload address', async () => {
    stubFetch(() => ({ body: { uploadId: 'u1', url: 'javascript:alert(1)', headers: {} } }));
    await expect(createDriveUpload({ name: 'a', size: 1, mime: 'text/plain' })).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });

  it('completes and deletes with encoded ids', async () => {
    const calls = stubFetch((call) =>
      call.method === 'DELETE'
        ? { status: 204 }
        : { body: { file: { id: 'a/b', name: 'n', size: 1, mime: 'x/y', status: 'ready', createdAt: '', parentId: null }, quota: { used: 1, reserved: 0, limit: 9 } } },
    );
    const done = await completeDriveUpload('a/b');
    expect(done.file.id).toBe('a/b');
    expect(calls[0]?.url).toBe('/v1/drive/uploads/a%2Fb/complete');
    await deleteDriveFile('a/b');
    expect(calls[1]).toMatchObject({ method: 'DELETE', url: '/v1/drive/files/a%2Fb' });
  });

  it('surfaces 503 DRIVE_DISABLED from the list call', async () => {
    stubFetch(() => ({ status: 503, body: { error: { code: 'DRIVE_DISABLED', message: 'Drive storage is not configured' } } }));
    const failure = await listDriveFiles().catch((cause: unknown) => cause);
    expect(isDriveDisabled(failure)).toBe(true);
  });
});

describe('putToPresignedUrl', () => {
  const ticket = {
    url: 'https://r2.example/obj?sig=1',
    headers: { 'Content-Length': '3', 'Content-Type': 'text/plain' },
  };
  const body = new Blob(['abc'], { type: 'text/plain' });

  it('PUTs the bytes with signed headers, never the bearer token or Content-Length', async () => {
    const seen: number[] = [];
    const pending = putToPresignedUrl(ticket, body, { createXhr, onProgress: (loaded) => seen.push(loaded) });
    const xhr = FakeXhr.last!;
    expect(xhr.method).toBe('PUT');
    expect(xhr.url).toBe(ticket.url);
    expect(xhr.sent).toBe(body);
    expect(xhr.headers['Content-Type']).toBe('text/plain');
    expect(Object.keys(xhr.headers).map((k) => k.toLowerCase())).not.toContain('content-length');
    expect(Object.keys(xhr.headers).map((k) => k.toLowerCase())).not.toContain('authorization');
    xhr.progress(1, 3);
    xhr.progress(2, 3);
    xhr.finish(200);
    await pending;
    expect(seen).toEqual([1, 2, 3]);
  });

  it('adds Content-Type when the ticket has none', async () => {
    const pending = putToPresignedUrl({ url: ticket.url, headers: {} }, body, { createXhr, contentType: 'text/plain' });
    expect(FakeXhr.last!.headers['Content-Type']).toBe('text/plain');
    FakeXhr.last!.finish(200);
    await pending;
  });

  it('rejects with UPLOAD_REJECTED on 403 and UPLOAD_NETWORK on a network error', async () => {
    const denied = putToPresignedUrl(ticket, body, { createXhr });
    FakeXhr.last!.finish(403);
    await expect(denied).rejects.toMatchObject({ code: 'UPLOAD_REJECTED', status: 403 });

    const dropped = putToPresignedUrl(ticket, body, { createXhr });
    FakeXhr.last!.onerror?.();
    await expect(dropped).rejects.toMatchObject({ code: 'UPLOAD_NETWORK', status: 0 });
  });

  it('cancels through the abort signal', async () => {
    const controller = new AbortController();
    const pending = putToPresignedUrl(ticket, body, { createXhr, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'UploadAbortedError' });
    expect(FakeXhr.last!.aborted).toBe(true);
  });

  it('does not start when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(putToPresignedUrl(ticket, body, { createXhr, signal: controller.signal })).rejects.toMatchObject({ name: 'UploadAbortedError' });
    expect(FakeXhr.last).toBeNull();
  });
});

describe('runDriveUpload', () => {
  const file = new File(['abc'], 'a.txt', { type: 'text/plain' });
  const fileRow = { id: 'u1', name: 'a.txt', size: 3, mime: 'text/plain', status: 'ready', createdAt: '', parentId: null };

  function backend(extra?: (call: Call) => { status?: number; body?: unknown } | undefined): Call[] {
    return stubFetch((call) => {
      const custom = extra?.(call);
      if (custom) return custom;
      if (call.url === '/v1/drive/uploads') {
        return { status: 201, body: { uploadId: 'u1', method: 'PUT', url: 'https://r2.example/o?s=1', headers: { 'Content-Type': 'text/plain' }, quota: { used: 0, reserved: 3, limit: 99 } } };
      }
      if (call.url.endsWith('/complete')) return { body: { file: fileRow, quota: { used: 3, reserved: 0, limit: 99 } } };
      return { status: 204 };
    });
  }

  it('runs sign, PUT, complete in order and reports stages', async () => {
    const calls = backend();
    const stages: string[] = [];
    const job: DriveUploadJob = { putDone: false };
    const running = runDriveUpload(file, job, { createXhr, hooks: { onStage: (s) => stages.push(s) } });
    await vi.waitFor(() => expect(FakeXhr.last).not.toBeNull());
    FakeXhr.last!.finish(200);
    const result = await running;
    expect(result.file.id).toBe('u1');
    expect(stages).toEqual(['signing', 'uploading', 'finishing']);
    expect(calls.map((c) => c.url)).toEqual(['/v1/drive/uploads', '/v1/drive/uploads/u1/complete']);
    expect(job.putDone).toBe(true);
  });

  it('retry after a failed complete repeats only complete', async () => {
    let completeCalls = 0;
    const calls = backend((call) => {
      if (call.url.endsWith('/complete')) {
        completeCalls += 1;
        if (completeCalls === 1) return { status: 502, body: { error: { code: 'STORAGE_UNREACHABLE', message: 'x' } } };
      }
      return undefined;
    });
    const job: DriveUploadJob = { putDone: false };
    const first = runDriveUpload(file, job, { createXhr });
    const firstSettled = first.catch((cause: unknown) => cause);
    await vi.waitFor(() => expect(FakeXhr.last).not.toBeNull());
    FakeXhr.last!.finish(200);
    expect(await firstSettled).toMatchObject({ code: 'STORAGE_UNREACHABLE' });
    expect(job).toMatchObject({ putDone: true, uploadId: 'u1' });

    FakeXhr.last = null;
    const second = await runDriveUpload(file, job, { createXhr });
    expect(second.file.id).toBe('u1');
    expect(FakeXhr.last).toBeNull(); // no second PUT
    expect(calls.filter((c) => c.url === '/v1/drive/uploads')).toHaveLength(1);
    expect(calls.filter((c) => c.url.endsWith('/complete'))).toHaveLength(2);
  });

  it('releases the reservation when the PUT fails, so a retry signs again', async () => {
    const calls = backend();
    const job: DriveUploadJob = { putDone: false };
    const running = runDriveUpload(file, job, { createXhr }).catch((cause: unknown) => cause);
    await vi.waitFor(() => expect(FakeXhr.last).not.toBeNull());
    FakeXhr.last!.finish(500);
    expect(await running).toMatchObject({ code: 'UPLOAD_FAILED' });
    await vi.waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.url === '/v1/drive/uploads/u1')).toBe(true));
    expect(job).toEqual({ putDone: false, uploadId: undefined });
  });

  it('cancel aborts the PUT and releases the reservation', async () => {
    const calls = backend();
    const controller = new AbortController();
    const job: DriveUploadJob = { putDone: false };
    const running = runDriveUpload(file, job, { createXhr, signal: controller.signal }).catch((cause: unknown) => cause);
    await vi.waitFor(() => expect(FakeXhr.last).not.toBeNull());
    controller.abort();
    expect(await running).toMatchObject({ name: 'UploadAbortedError' });
    await vi.waitFor(() => expect(calls.some((c) => c.method === 'DELETE')).toBe(true));
  });

  it('shows the quota error when signing is refused', async () => {
    backend((call) => (call.url === '/v1/drive/uploads' ? { status: 413, body: { error: { code: 'QUOTA_EXCEEDED', message: 'Drive storage quota exceeded' } } } : undefined));
    const failure = await runDriveUpload(file, { putDone: false }, { createXhr }).catch((cause: unknown) => cause);
    expect(driveErrorMessage(failure)).toMatch(/Not enough storage/);
    expect(FakeXhr.last).toBeNull();
  });
});

describe('releaseDriveUpload', () => {
  it('uses DELETE /v1/drive/uploads/:id with an encoded id, never the files route', async () => {
    const calls = stubFetch(() => ({ status: 204 }));
    await releaseDriveUpload('a/b');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'DELETE', url: '/v1/drive/uploads/a%2Fb' });
    expect(calls.some((c) => c.url.startsWith('/v1/drive/files'))).toBe(false);
  });

  it('treats 404 and 409 UPLOAD_COMPLETE as released and never throws', async () => {
    stubFetch(() => ({ status: 404, body: { error: { code: 'UPLOAD_NOT_FOUND', message: 'gone' } } }));
    await expect(releaseDriveUpload('x')).resolves.toBeUndefined();
    stubFetch(() => ({ status: 409, body: { error: { code: 'UPLOAD_COMPLETE', message: 'ready' } } }));
    await expect(releaseDriveUpload('x')).resolves.toBeUndefined();
    stubFetch(() => ({ status: 500, body: {} }));
    await expect(releaseDriveUpload('x')).resolves.toBeUndefined();
  });
});

describe('runDriveUpload review fixes (#1325)', () => {
  const file = new File(['abc'], 'a.txt', { type: 'text/plain' });
  const fileRow = { id: 'u1', name: 'a.txt', size: 3, mime: 'text/plain', status: 'ready', createdAt: '', parentId: null };
  const instant = async (): Promise<void> => undefined;

  function backend(onComplete: (n: number) => { status?: number; body?: unknown }): Call[] {
    let completes = 0;
    return stubFetch((call) => {
      if (call.url === '/v1/drive/uploads') {
        return { status: 201, body: { uploadId: 'u1', method: 'PUT', url: 'https://r2.example/o?s=1', headers: { 'Content-Type': 'text/plain' } } };
      }
      if (call.url.endsWith('/complete')) {
        completes += 1;
        return onComplete(completes);
      }
      return { status: 204 };
    });
  }
  const notFound = { status: 409, body: { error: { code: 'UPLOAD_NOT_FOUND', message: 'not in storage yet' } } };
  const ok = { body: { file: fileRow, quota: { used: 3, reserved: 0, limit: 9 } } };

  async function run(job: DriveUploadJob, delays: readonly number[]): Promise<unknown> {
    const running = runDriveUpload(file, job, { createXhr, completeDelaysMs: delays, sleep: instant }).catch((cause: unknown) => cause);
    await vi.waitFor(() => expect(FakeXhr.last).not.toBeNull());
    FakeXhr.last!.finish(200);
    return running;
  }

  it('retries complete alone on 409 UPLOAD_NOT_FOUND: same upload id, no new reservation', async () => {
    const calls = backend((n) => (n < 3 ? notFound : ok));
    const result = (await run({ putDone: false }, [1, 1, 1])) as { file: { id: string } };
    expect(result.file.id).toBe('u1');
    expect(calls.filter((c) => c.url === '/v1/drive/uploads')).toHaveLength(1);
    expect(calls.filter((c) => c.url.endsWith('/complete'))).toHaveLength(3);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('releases the old reservation before a retry can sign again, once the attempts run out', async () => {
    const calls = backend(() => notFound);
    const job: DriveUploadJob = { putDone: false };
    const failure = await run(job, [1, 1]);
    expect(failure).toMatchObject({ code: 'UPLOAD_NOT_FOUND' });
    // The DELETE finished before the promise rejected, so the UI cannot retry into a stacked reservation.
    expect(calls.filter((c) => c.url.endsWith('/complete'))).toHaveLength(3);
    expect(calls.filter((c) => c.method === 'DELETE' && c.url === '/v1/drive/uploads/u1')).toHaveLength(1);
    expect(job).toEqual({ putDone: false, uploadId: undefined });
  });

  it('stops waiting when the user cancels during the backoff', async () => {
    backend(() => notFound);
    const controller = new AbortController();
    const abortingSleep = async (): Promise<void> => {
      controller.abort();
      throw new UploadAbortedError();
    };
    const running = runDriveUpload(file, { putDone: false }, { createXhr, signal: controller.signal, completeDelaysMs: [60_000], sleep: abortingSleep }).catch((c: unknown) => c);
    await vi.waitFor(() => expect(FakeXhr.last).not.toBeNull());
    FakeXhr.last!.finish(200);
    expect(await running).toMatchObject({ name: 'UploadAbortedError' });
  });

  it('treats SIZE_MISMATCH as final: no retry, no extra DELETE, a "choose it again" message', async () => {
    const calls = backend(() => ({ status: 409, body: { error: { code: 'SIZE_MISMATCH', message: 'size does not match' } } }));
    const failure = await run({ putDone: false }, [1, 1]);
    expect(isFinalUploadError(failure)).toBe(true);
    expect(driveErrorMessage(failure)).toBe(DRIVE_FILE_CHANGED_MESSAGE);
    expect(DRIVE_FILE_CHANGED_MESSAGE).toBe('File changed during upload. Choose it again.');
    expect(calls.filter((c) => c.url.endsWith('/complete'))).toHaveLength(1);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    expect(isFinalUploadError(new ApiError('x', 409, 'UPLOAD_NOT_FOUND'))).toBe(false);
  });
});

describe('grantDriveAccess request body (B2b)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends principalEmail, not principalId, so the server resolves the grantee', async () => {
    const calls = stubFetch(() => ({ body: { grants: [] } }));
    await grantDriveAccess('f1', { principalEmail: 'bob@quantmail.in', role: 'editor', expiresAt: '2027-01-10T23:59:59.999Z' });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toContain('/v1/drive/files/f1/acl');
    expect(calls[0].body).toEqual({
      principalType: 'user',
      principalEmail: 'bob@quantmail.in',
      role: 'editor',
      expiresAt: '2027-01-10T23:59:59.999Z',
    });
    expect(calls[0].body).not.toHaveProperty('principalId');
  });

  it('omits expiresAt when no expiry is set', async () => {
    const calls = stubFetch(() => ({ body: { grants: [] } }));
    await grantDriveAccess('f1', { principalEmail: 'bob@quantmail.in', role: 'viewer' });
    expect(calls[0].body).not.toHaveProperty('expiresAt');
  });
});

describe('share link requests (B2c)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('create posts the expiry, download flag and optional password, and returns the one-time token', async () => {
    const calls = stubFetch(() => ({
      status: 201,
      body: {
        share: { id: 's1', fileId: 'f1', role: 'viewer', allowDownload: false, hasPassword: true, expiresAt: '2027-01-01T00:00:00.000Z', revokedAt: null, createdAt: '2026-12-25T00:00:00.000Z' },
        token: 'qds_abc',
        resolvePath: '/v1/drive/shares/resolve/qds_abc',
      },
    }));
    const created = await createDriveShare('f1', { expiresInSeconds: 86_400, allowDownload: false, password: 'pw' });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toContain('/v1/drive/files/f1/shares');
    expect(calls[0].body).toEqual({ expiresInSeconds: 86_400, allowDownload: false, password: 'pw' });
    expect(created.token).toBe('qds_abc');
    expect(created.resolvePath).toBe('/v1/drive/shares/resolve/qds_abc');
    expect(created.share.hasPassword).toBe(true);
  });

  it('create leaves out the password field when none is set', async () => {
    const calls = stubFetch(() => ({
      status: 201,
      body: { share: { id: 's2', fileId: 'f1', expiresAt: '2027-01-01T00:00:00.000Z' }, token: 't', resolvePath: '/v1/drive/shares/resolve/t' },
    }));
    await createDriveShare('f1', { expiresInSeconds: 604_800, allowDownload: true });
    expect(calls[0].body).not.toHaveProperty('password');
  });

  it('rejects a create response without a token', async () => {
    stubFetch(() => ({ status: 201, body: { share: { id: 's3', fileId: 'f1', expiresAt: 'x' } } }));
    await expect(createDriveShare('f1', { expiresInSeconds: 60, allowDownload: true })).rejects.toMatchObject({ code: 'INVALID_SHARE_RESPONSE' });
  });

  it('revoke sends DELETE to the share route', async () => {
    const calls = stubFetch(() => ({ status: 204 }));
    await revokeDriveShare('s1');
    expect(calls[0].method).toBe('DELETE');
    expect(calls[0].url).toContain('/v1/drive/shares/s1');
  });
});
