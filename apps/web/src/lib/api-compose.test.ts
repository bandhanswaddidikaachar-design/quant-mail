import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_ATTACHMENT_TOTAL_BYTES, saveDraft, sendComposedMail } from './api-compose';

const attachment = { filename: 'note.txt', contentType: 'text/plain', sizeBytes: 3, contentBase64: 'YWJj' };
const reply = {
  threadId: 'thread', inReplyTo: 'message', references: ['earlier', 'message'], accountId: 'work',
  to: ['recipient@example.test'], subject: 'Re: Note', body: 'See attached', attachments: [attachment],
};
const draft = { ...reply, draftId: 'd1' };
const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

afterEach(() => vi.unstubAllGlobals());

describe('compose reply payloads', () => {
  it('passes the same thread, reply headers and bytes to draft create, update and send', async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => response({ draft }));
    vi.stubGlobal('fetch', fetch);
    await saveDraft(undefined, reply);
    await saveDraft('d1', reply);
    await sendComposedMail(reply);
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'PATCH', 'POST']);
    for (const [, init] of fetch.mock.calls) {
      const body = JSON.parse(String(init.body));
      expect(body).toMatchObject({ ...reply, attachments: [{ filename: 'note.txt', contentType: 'text/plain', contentBase64: 'YWJj' }] });
    }
  });

  it('repairs a legacy POST missing attachments by patching only that returned id', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(response({ draft: { ...draft, attachments: undefined } }))
      .mockResolvedValueOnce(response({ draft }));
    vi.stubGlobal('fetch', fetch);
    const onCreated = vi.fn();
    await expect(saveDraft(undefined, reply, { onCreated })).resolves.toEqual(draft);
    expect(onCreated).toHaveBeenCalledWith('d1');
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, init] = fetch.mock.calls[1];
    expect(url).toMatch(/^\/v1\/mail\/drafts\/d1(?:\?|$)/);
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body)).toMatchObject(reply);
  });

  it('does not follow up with a PATCH or remember a foreign draft after cancellation', async () => {
    const scope = new AbortController();
    const onCreated = vi.fn();
    const fetch = vi.fn(async () => {
      scope.abort();
      return response({ draft: { ...draft, attachments: undefined } });
    });
    vi.stubGlobal('fetch', fetch);
    await expect(saveDraft(undefined, reply, { signal: scope.signal, onCreated })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('does not report success for an unverified id, thread, reply header or attachment', async () => {
    for (const fields of [{ draftId: '' }, { threadId: 'another' }, { inReplyTo: undefined }, { references: [] }, { attachments: [] },
      { attachments: [{ ...attachment, contentBase64: 'eHl6' }] }]) {
      vi.stubGlobal('fetch', vi.fn(async () => response({ draft: { ...draft, ...fields } })));
      await expect(saveDraft('d1', reply)).rejects.toMatchObject({ status: 502 });
    }
  });

  it('does not send or save missing content or an over-limit attachment total', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    for (const files of [[{ ...attachment, contentBase64: '' }], [attachment, { ...attachment, sizeBytes: MAX_ATTACHMENT_TOTAL_BYTES }]]) {
      await expect(saveDraft(undefined, { ...reply, attachments: files })).rejects.toThrow();
      await expect(sendComposedMail({ ...reply, attachments: files })).rejects.toThrow();
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});
