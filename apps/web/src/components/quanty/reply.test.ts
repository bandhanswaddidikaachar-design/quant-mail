import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_ATTACHMENT_TOTAL_BYTES } from '@/lib/api-compose';
import { getFile, type FileItem } from '@/lib/api-files';
import { loadReplyHeaders, prepareReplyAttachment } from './reply';

const file: FileItem = {
  id: 'file', filename: 'note.txt', threadId: 'origin', contentType: 'text/plain', sizeBytes: 3,
  kind: 'document', messageId: 'source', subject: 'A note', from: { address: 'sender@example.test' },
  date: '2027-02-01', direction: 'received', hasContent: true,
};
const signal = new AbortController().signal;
afterEach(() => vi.unstubAllGlobals());

describe('reply with file', () => {
  it('fetches the exact citation, then stages downloaded bytes without a data URL prefix', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ file })).mockResolvedValueOnce(new Response('abc'));
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('FileReader', class {
      result = '';
      onload?: () => void;
      async readAsDataURL(blob: Blob) {
        this.result = `data:${blob.type};base64,${btoa(await blob.text())}`;
        this.onload?.();
      }
    });
    await expect(prepareReplyAttachment(await getFile('file'), signal)).resolves.toEqual({
      filename: 'note.txt', contentType: 'text/plain', sizeBytes: 3, contentBase64: 'YWJj',
    });
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/v1/files/file', '/v1/files/file/content?download=1']);
  });

  it('rejects mismatched metadata rather than attaching a similarly named file', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ file })));
    await expect(getFile('different')).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
  });

  it('requires available content and checks the declared size before downloading', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(prepareReplyAttachment({ ...file, hasContent: false }, signal)).rejects.toMatchObject({ code: 'CONTENT_UNAVAILABLE' });
    await expect(prepareReplyAttachment({ ...file, sizeBytes: MAX_ATTACHMENT_TOTAL_BYTES + 1 }, signal)).rejects.toMatchObject({ status: 413 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects empty, truncated and oversized decoded bytes, even with misleading metadata', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response('')).mockResolvedValueOnce(new Response('ab'))
      .mockResolvedValueOnce(new Response(new Uint8Array(MAX_ATTACHMENT_TOTAL_BYTES + 1)));
    vi.stubGlobal('fetch', fetch);
    await expect(prepareReplyAttachment(file, signal)).rejects.toMatchObject({ code: 'CONTENT_UNAVAILABLE' });
    await expect(prepareReplyAttachment(file, signal)).rejects.toMatchObject({ code: 'CONTENT_UNAVAILABLE' });
    await expect(prepareReplyAttachment(file, signal)).rejects.toMatchObject({ status: 413 });
  });

  it('does not start converting a download after a scope change', async () => {
    const scope = new AbortController();
    vi.stubGlobal('fetch', vi.fn(async () => { scope.abort(); return new Response('abc'); }));
    await expect(prepareReplyAttachment(file, scope.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

const self = { address: 'me@example.test' };
const recipient = { address: 'team@example.test' };
function threadFixture(from = recipient) {
  const thread = { threadId: 'target', subject: 'Re: Notes', accountIds: ['work'], messages: [{
    accountId: 'work', messageId: 'last', references: ['previous'], from, to: [self, recipient], replyTo: [{ address: 'reply@example.test' }],
  }] };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('/v1/accounts')
    ? Response.json({ accounts: [{ accountId: 'work', email: self.address }] }) : Response.json({ thread })));
}

describe('explicit file reply draft headers', () => {
  it('preserves threading and prefers Reply-To for incoming mail', async () => {
    threadFixture();
    await expect(loadReplyHeaders('target', 'work')).resolves.toEqual({
      to: ['reply@example.test'], subject: 'Re: Notes', inReplyTo: 'last', references: ['previous', 'last'], accountId: 'work', threadId: 'target',
    });
  });

  it('excludes self when replying to sent mail', async () => {
    threadFixture(self);
    await expect(loadReplyHeaders('target')).resolves.toMatchObject({ to: [recipient.address], accountId: 'work' });
  });

  it('pins reply headers to the selected account in a merged conversation', async () => {
    const message = { from: recipient, references: [], to: [self] };
    const thread = { threadId: 'target', subject: 'Notes', accountIds: ['work', 'other'], messages: [
      { ...message, messageId: 'work-id', accountId: 'work' }, { ...message, messageId: 'other-id', accountId: 'other' },
    ] };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('/v1/accounts')
      ? Response.json({ accounts: [{ accountId: 'work', email: self.address }] }) : Response.json({ thread })));
    await expect(loadReplyHeaders('target', 'work')).resolves.toMatchObject({
      subject: 'Re: Notes', inReplyTo: 'work-id', references: ['work-id'], accountId: 'work',
    });
  });

  it('fails closed if the account or original conversation no longer matches', async () => {
    threadFixture();
    await expect(loadReplyHeaders('origin')).rejects.toMatchObject({ code: 'REPLY_UNAVAILABLE' });
    await expect(loadReplyHeaders('target', 'other')).rejects.toMatchObject({ code: 'REPLY_UNAVAILABLE' });
  });
});
