import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, setOwnerId } from '@/lib/api';
import { listDriveVersions, restoreDriveVersion } from '@/lib/api-drive';
import { restoreErrorText } from './drive-versions-text';

function stubFetch(status: number, body: unknown) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const FILE = {
  id: 'f1',
  name: 'plan.txt',
  size: 10,
  mime: 'text/plain',
  status: 'ready',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  ownerId: 'o1',
  parentId: null,
  currentVersion: 2,
};

describe('listDriveVersions (B2a)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('calls the real versions route and returns newest first', async () => {
    setOwnerId('o1');
    const fetchMock = stubFetch(200, {
      fileId: 'f1',
      currentVersion: 2,
      versions: [
        { id: 'v1', fileId: 'f1', versionNum: 1, size: 5, mime: 'text/plain', createdAt: '2026-12-01T00:00:00Z', restoredFromVersionId: null },
        { id: 'v2', fileId: 'f1', versionNum: 2, size: 10, mime: 'text/plain', createdAt: '2026-12-02T00:00:00Z', restoredFromVersionId: 'v1' },
      ],
    });
    const list = await listDriveVersions('f1');
    expect(String(fetchMock.mock.calls[0][0])).toContain('/v1/drive/files/f1/versions');
    expect(list.currentVersion).toBe(2);
    expect(list.versions.map((v) => v.versionNum)).toEqual([2, 1]);
    expect(list.versions[0].restoredFromVersionId).toBe('v1');
  });

  it('drops malformed version rows instead of rendering them', async () => {
    stubFetch(200, {
      versions: [
        { id: 'ok', fileId: 'f1', versionNum: 1, size: 3 },
        { id: 'bad', fileId: 'f1', versionNum: 0, size: 3 },
        null,
        'x',
      ],
    });
    const list = await listDriveVersions('f1');
    expect(list.versions.map((v) => v.id)).toEqual(['ok']);
  });

  it('rejects a response without a versions array', async () => {
    stubFetch(200, { error: 'nope' });
    await expect(listDriveVersions('f1')).rejects.toMatchObject({ code: 'INVALID_VERSION_LIST' });
  });

  it('passes a 404 through as ApiError (no access or missing file)', async () => {
    stubFetch(404, { error: { code: 'FILE_NOT_FOUND', message: 'File not found' } });
    await expect(listDriveVersions('f1')).rejects.toBeInstanceOf(ApiError);
  });
});

describe('restoreDriveVersion (B2a)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('posts to the restore route and returns the restored file', async () => {
    setOwnerId('o1');
    const fetchMock = stubFetch(200, { file: FILE, version: { id: 'v3', versionNum: 3 } });
    const { file } = await restoreDriveVersion('f1', 1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/v1/drive/files/f1/versions/1/restore');
    expect(init.method).toBe('POST');
    expect(file.id).toBe('f1');
  });

  it('rejects a restore response without a file', async () => {
    stubFetch(200, { version: { id: 'v3' } });
    await expect(restoreDriveVersion('f1', 1)).rejects.toMatchObject({ code: 'INVALID_RESTORE_RESPONSE' });
  });
});

describe('restoreErrorText (B2a)', () => {
  it('explains a viewer 403 instead of a generic failure', () => {
    expect(restoreErrorText(new ApiError('Forbidden', 403, 'FORBIDDEN'))).toContain('edit access');
  });

  it('explains a not-ready file (409) and a missing file (404)', () => {
    expect(restoreErrorText(new ApiError('x', 409, 'FILE_NOT_READY'))).toContain('still uploading');
    expect(restoreErrorText(new ApiError('x', 404, 'FILE_NOT_FOUND'))).toContain('no longer available');
  });

  it('falls back to a generic message for anything else', () => {
    expect(restoreErrorText(new Error('boom'))).toBe('Could not restore this version. Try again.');
  });
});
