import { afterEach, describe, expect, it, vi } from 'vitest';
import { setOwnerId } from './api';
import { emptyFolder, searchThreadsPage } from './api-mail';

function stubFetch(status: number, body: unknown) {
  const fetchMock = vi.fn(async () =>
    new Response(body === undefined ? '' : JSON.stringify(body), { status }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('emptyFolder', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('POSTs to the folder empty route with the owner and returns the count', async () => {
    setOwnerId('owner@quantmail.in');
    const fetchMock = stubFetch(200, { deleted: 4 });

    await expect(emptyFolder('TRASH')).resolves.toBe(4);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/v1/mail/folders/TRASH/empty?ownerId=owner%40quantmail.in');
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
  });

  it('targets SPAM and tolerates a missing count', async () => {
    setOwnerId('owner@quantmail.in');
    const fetchMock = stubFetch(200, {});

    await expect(emptyFolder('SPAM')).resolves.toBe(0);
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url.startsWith('/v1/mail/folders/SPAM/empty')).toBe(true);
  });

  it('surfaces server errors', async () => {
    setOwnerId('owner@quantmail.in');
    stubFetch(400, { error: { code: 'INVALID_FOLDER', message: 'Only TRASH and SPAM can be emptied' } });

    await expect(emptyFolder('TRASH')).rejects.toMatchObject({ code: 'INVALID_FOLDER', status: 400 });
  });
});

describe('searchThreadsPage focus counts', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('passes through focusCounts when the server reports them', async () => {
    setOwnerId('owner@quantmail.in');
    const fetchMock = stubFetch(200, {
      threads: [{ threadId: 't1' }],
      focusCounts: { all: 12, focused: 9, other: 3 },
    });

    const page = await searchThreadsPage({ folder: 'INBOX', limit: 50 });

    expect(page.threads).toHaveLength(1);
    expect(page.focusCounts).toEqual({ all: 12, focused: 9, other: 3 });
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toContain('/v1/mail/threads?');
    expect(url).toContain('folder=INBOX');
  });

  it('stays backwards compatible when focusCounts is missing or malformed', async () => {
    setOwnerId('owner@quantmail.in');
    stubFetch(200, { threads: [] });
    const missing = await searchThreadsPage({ limit: 50 });
    expect(missing.threads).toEqual([]);
    expect(missing.focusCounts).toBeUndefined();

    stubFetch(200, { threads: [], focusCounts: { all: 'many' } });
    const malformed = await searchThreadsPage({ limit: 50 });
    expect(malformed.focusCounts).toBeUndefined();
  });
});
