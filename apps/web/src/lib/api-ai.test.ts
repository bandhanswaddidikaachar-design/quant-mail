import { afterEach, describe, expect, it, vi } from 'vitest';
import { archiveQuantyCleanup, chatWithQuanty, draftToAddresses } from './api-ai';

function respond(body: unknown, status = 200) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

const messages = [{ role: 'user' as const, content: 'Check today' }];
const ok = { ok: true, reply: 'Ready' };

afterEach(() => vi.unstubAllGlobals());

describe('Quanty chat boundary', () => {
  it('keeps the latest 20 text-only messages including the last prompt, even on retry', async () => {
    const fetch = respond(ok);
    const history = Array.from({ length: 27 }, (_, i) => ({
      role: i % 2 ? 'assistant' as const : 'user' as const,
      content: `${i}:` + 'x'.repeat(4100), attachments: [{ filename: 'should-not-cross' }],
    }));
    const input = { messages: history, intent: 'reply-file' as const, activeThreadId: 'thread', accountId: 'work', module: 'mail' };
    await chatWithQuanty(input);
    await chatWithQuanty(input);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [path, init] of fetch.mock.calls) {
      expect(path).toBe('/v1/ai/chat');
      expect(init.method).toBe('POST');
      expect(JSON.parse(String(init.body))).toEqual({
        ...input, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        messages: history.slice(-20).map(({ role, content }) => ({ role, content: content.slice(0, 4000) })),
      });
    }
  });

  it('rejects empty, blank and assistant-last history before dispatch', async () => {
    const fetch = respond(ok);
    for (const history of [[], [{ role: 'user' as const, content: '   ' }], [{ role: 'assistant' as const, content: 'Hello' }]]) {
      await expect(chatWithQuanty({ messages: history })).resolves.toMatchObject({ ok: false });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('distinguishes real zero counts from missing or invalid counts and drops unrelated approvals', async () => {
    const fetch = respond({ ...ok, intent: 'today', approvalId: 'not-a-preview', candidates: [],
      brief: { timeZone: 'Asia/Kolkata', unread: 0, flagged: -1, meetings: '12' } });
    const result = await chatWithQuanty({ messages, timeZone: 'Europe/London' });
    expect(JSON.parse(String(fetch.mock.calls[0][1].body)).timeZone).toBe('Europe/London');
    expect(result).toMatchObject({ intent: 'today', brief: { timeZone: 'Asia/Kolkata', unread: 0, flagged: null, meetings: null } });
    expect(result).not.toHaveProperty('approvalId');
    expect(result).not.toHaveProperty('candidates');
  });

  it('accepts canonical file and person details, filters malformed and duplicate sources', async () => {
    const person = { kind: 'person', id: 'p', title: 'Contact', email: 'contact@example.test' };
    const file = { kind: 'file', id: 'f', threadId: 'origin', title: 'Notes', contentType: 'text/plain', hasContent: false };
    const event = { kind: 'event', id: 'e', title: 'Review', calendarId: 'cal', start: '2027-02-01T08:00:00Z' };
    respond({ ...ok, intent: 'meeting', sources: [person, file, event, person, { ...person, id: '' }, { ...file, kind: 'other' }, null] });
    await expect(chatWithQuanty({ messages })).resolves.toMatchObject({ intent: 'meeting', sources: [person, file, event] });
  });

  it('keeps an explicit picker intent on legacy replies and ignores invalid optional fields', async () => {
    respond({ ...ok, intent: 'unknown', brief: { timeZone: 'invalid' }, sources: [{ kind: 'file', id: 'f', title: 'File', hasContent: 'yes' }] });
    const result = await chatWithQuanty({ messages, intent: 'reply-file' });
    expect(result).toMatchObject({ intent: 'reply-file', sources: [{ kind: 'file', id: 'f', title: 'File' }] });
    expect(result).not.toHaveProperty('brief');
    if (result.ok) expect(result.sources[0]).not.toHaveProperty('hasContent');
  });

  it('never treats empty or offline responses as successful turns', async () => {
    respond({ ...ok, reply: '\n ' });
    await expect(chatWithQuanty({ messages })).resolves.toMatchObject({ ok: false });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    await expect(chatWithQuanty({ messages })).resolves.toMatchObject({ ok: false, code: 'AI_UNAVAILABLE' });
  });

  it('parses validated typed draft recipients and prefers them over legacy comma-joined to', async () => {
    respond({
      ...ok,
      draft: {
        to: 'legacy@example.test, broken',
        recipients: [
          { email: 'Priya@Acme.Example', name: 'Priya Rao', personId: 'p1' },
          { email: 'priya@acme.example', name: 'Duplicate' },
          { email: 'not-an-email', name: 'Bad' },
          { email: 'sam@acme.example' },
        ],
        subject: 'Follow-up',
        body: 'Hi team',
      },
    });
    const res = await chatWithQuanty({ messages });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.draft?.recipients).toEqual([
      { email: 'Priya@Acme.Example', name: 'Priya Rao', personId: 'p1' },
      { email: 'sam@acme.example' },
    ]);
    expect(draftToAddresses(res.draft!)).toEqual(['Priya@Acme.Example', 'sam@acme.example']);
    expect(draftToAddresses({ to: 'a@example.test, <b@example.test>; invalid, A@EXAMPLE.TEST' })).toEqual([
      'a@example.test',
      'b@example.test',
    ]);
  });
});

describe('Quanty cleanup confirmation', () => {
  const selection = { approvalId: 'preview', threadIds: ['one', 'two'] };
  it('normalizes only distinct, reviewable rows', async () => {
    const row = { threadId: 'one', subject: 'News', sender: 'Newsletter', lastMessageAt: '2027-02-01T08:00:00Z' };
    respond({ ...ok, intent: 'cleanup', approvalId: 'preview', candidates: [row, row, null, { ...row, threadId: ' ' }, { ...row, threadId: 'two', lastMessageAt: 'bad' }] });
    await expect(chatWithQuanty({ messages })).resolves.toMatchObject({ intent: 'cleanup', approvalId: 'preview', candidates: [row] });
  });

  it('confirms exactly the selected ids and returns only the verified partition', async () => {
    const result = { ok: true, archived: ['two'], skipped: ['one'] };
    const fetch = respond(result);
    await expect(archiveQuantyCleanup(selection)).resolves.toEqual(result);
    const [path, init] = fetch.mock.calls[0];
    expect(path).toBe('/v1/ai/cleanup/archive');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ ...selection, confirm: true });
  });

  it('rejects empty and duplicate ids without dispatch', async () => {
    const fetch = respond({});
    for (const threadIds of [[], [' '], ['a', 'a']]) {
      await expect(archiveQuantyCleanup({ ...selection, threadIds })).rejects.toMatchObject({ code: 'INVALID_SELECTION' });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not expose unknown, incomplete or repeated ids to undo', async () => {
    for (const archived of [['other', 'one'], ['one'], ['one', 'one']]) {
      respond({ ok: true, archived, skipped: [] });
      await expect(archiveQuantyCleanup(selection)).rejects.toMatchObject({ code: 'INVALID_ARCHIVE_RESULT' });
    }
  });

  it('propagates expired approval errors through the shared request helper', async () => {
    respond({ error: { code: 'APPROVAL_EXPIRED', message: 'Expired' } }, 410);
    await expect(archiveQuantyCleanup(selection)).rejects.toMatchObject({ status: 410, code: 'APPROVAL_EXPIRED' });
  });
});
