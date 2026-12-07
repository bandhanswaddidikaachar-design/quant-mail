import { afterEach, describe, expect, it, vi } from 'vitest';
import { setOwnerId } from './api';
import { emptyFolder } from './api-mail';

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
