import { describe, expect, it, vi } from 'vitest';
import {
  cleanupRequest, deviceTimeZone, normalizeQuantyChat, quantyRequest, verifiedCleanup,
} from '../apps/mobile/src/lib/quanty-chat.js';
import {
  fileReply, meetingContacts, meetingEventId, meetingRequest, replyHeaders, restoreArchived, reviewMeeting,
} from '../apps/mobile/src/lib/quanty-actions.js';
import {
  AttachmentError, MAX_ATTACHMENT_BYTES, attachmentPayload, normalizeDraft, saveComposeDraft,
  stageAttachment, stageReplyFiles, type DraftInput,
} from '../apps/mobile/src/lib/compose-drafts.js';

import {
  composeKeyboardStrategy, dockedKeyboardTop, keyboardOverlap,
} from '../apps/mobile/src/lib/compose-layout.js';
import { keyboardLift, routeBottomInset } from '../apps/mobile/src/lib/keyboard-padding.js';
import { draftRecipients, draftToAddresses } from '../apps/mobile/src/lib/quanty-chat.js';
import { meetingResult } from '../apps/mobile/src/lib/quanty-actions.js';
const success = { ok: true, reply: ' Review ' };
const candidate = { threadId: 'a', subject: 'News', sender: 'News desk', lastMessageAt: '2026-10-01T10:00:00Z' };

describe('native Quanty wire contract', () => {
  it('sends only bounded strings and user-selected scope, not picker state', () => {
    const messages = Array.from({ length: 23 }, (_, i) => ({
      role: 'user' as const, content: ` ${i} ${'a'.repeat(5000)}`, fileIds: ['local'], draft: {}, approvalId: 'unused',
    }));
    const request = quantyRequest({ messages, intent: 'reply-file', module: 'mail', activeThreadId: 't', accountId: ' acc ', timeZone: 'Asia/Kolkata' });
    expect(request).toMatchObject({ intent: 'reply-file', module: 'mail', activeThreadId: 't', accountId: 'acc', timeZone: 'Asia/Kolkata' });
    expect(request?.messages).toHaveLength(20);
    expect(request?.messages[0]).toEqual({ role: 'user', content: `3 ${'a'.repeat(3998)}` });
    expect(request?.messages.every((m) => m.content.length === 4000)).toBe(true);
    const limited = quantyRequest({ messages: [{ role: 'user', content: `${'a'.repeat(3999)}😀` }], timeZone: 'Not/AZone' });
    expect(limited?.messages[0]?.content).toHaveLength(3999);
    expect(limited?.timeZone).toBe(deviceTimeZone());
  });

  it('rejects an empty, whitespace or assistant-final request and a bogus success', () => {
    expect(quantyRequest({ messages: [] })).toBeNull();
    expect(quantyRequest({ messages: [{ role: 'user', content: ' ' }] })).toBeNull();
    expect(quantyRequest({ messages: [{ role: 'assistant', content: 'Hi' }] })).toBeNull();
    expect(normalizeQuantyChat({ ok: true, reply: ' ' }).ok).toBe(false);
    expect(normalizeQuantyChat({ ok: false, code: 'AI_QUOTA_EXCEEDED', retryAfter: 3 })).toMatchObject({ ok: false, retryAfter: 3 });
  });

  it('keeps real zero counts, not guesses, and filters malformed options', () => {
    const response = normalizeQuantyChat({
      ...success, intent: 'today', brief: { timeZone: 'UTC', unread: 0, flagged: -3, meetings: null },
      detectedEvents: [null, { title: ' Review ', dateHint: 2 }], detectedOtp: 2, searchQuery: ' unread ',
      draft: { subject: 3, body: ' Ready ' }, followUps: [null, ' a ', 'a', 4, 'b', 'c', 'd'],
      approvalId: 'not-cleanup', candidates: [candidate],
    });
    expect(response).toMatchObject({
      ok: true, intent: 'today', brief: { timeZone: 'UTC', unread: 0, flagged: null, meetings: null },
      detectedEvents: [{ title: 'Review', dateHint: '' }], detectedOtp: null, searchQuery: 'unread',
      draft: { subject: '', body: 'Ready' }, followUps: ['a', 'b', 'c'],
    });
    expect(response).not.toHaveProperty('approvalId');
    expect(response).not.toHaveProperty('candidates');
    expect(normalizeQuantyChat({ ...success, brief: { timeZone: '+02:00' } })).not.toHaveProperty('brief');
  });

  it('keeps only valid and distinct source metadata, including false hasContent', () => {
    const sources = [
      { kind: 'thread', id: 't', title: 'Mail' },
      { kind: 'event', id: 'e', title: 'Call', start: '2026-11-01T10:00:00Z', calendarId: 'c' },
      { kind: 'file', id: 'f', title: 'Work', threadId: 'origin', hasContent: false, contentType: 'text/plain' },
      { kind: 'person', id: 't', title: 'Name', email: 'a@example.test' },
    ];
    const response = normalizeQuantyChat({ ...success, sources: [
      ...sources.map((item) => ({ ...item, body: 'ignored', contentBase64: 'ignored' })),
      sources[0], { id: 'fake', kind: 'url', title: 'Go' }, { id: ' ', kind: 'person', title: 'x' }, null,
    ] }, 'meeting');
    expect(response.ok && response.sources).toEqual(sources);
    expect(response).toMatchObject({ intent: 'meeting' });
  });
});

describe('cleanup approval', () => {
  it('filters unselectable rows without changing any opaque identifier', () => {
    const res = normalizeQuantyChat({ ...success, intent: 'cleanup', approvalId: 'review', candidates: [
      candidate, candidate, { ...candidate, threadId: ' a' }, { ...candidate, threadId: 'b', lastMessageAt: 'bad' }, {},
    ] });
    expect(res).toMatchObject({ approvalId: 'review', candidates: [candidate] });
    expect(normalizeQuantyChat({ ...success, intent: 'cleanup', approvalId: 'x' })).not.toHaveProperty('approvalId');
  });

  it('requires a distinct nonempty selection and always confirms the exact ids', () => {
    const selection = { approvalId: 'review', threadIds: ['b', 'a'] };
    expect(cleanupRequest(selection)).toEqual({ ...selection, confirm: true });
    for (const threadIds of [[], ['a', 'a'], [' '], ['a '], Array.from({ length: 101 }, (_, i) => String(i))]) {
      expect(() => cleanupRequest({ ...selection, threadIds })).toThrow();
    }
    expect(() => cleanupRequest({ ...selection, approvalId: '' })).toThrow();
  });

  it('restores only archived ids and retries only unconfirmed moves', async () => {
    const result = verifiedCleanup({ ok: true, archived: ['a', 'b', 'c'], skipped: ['d'] }, ['a', 'b', 'c', 'd']);
    const move = vi.fn(async (id: string, folder: 'INBOX') => {
      if (id === 'b') throw new Error('offline');
      return { threadId: id, folder: id === 'c' ? 'ARCHIVE' : folder };
    });
    const remaining = await restoreArchived(result.archived, move, () => true);
    expect(move.mock.calls).toEqual([['a', 'INBOX'], ['b', 'INBOX'], ['c', 'INBOX']]);
    expect(remaining).toEqual(['b', 'c']);
    expect(await restoreArchived(remaining, async (threadId, folder) => ({ threadId, folder }), () => true)).toEqual([]);
  });

  it('stops Undo when the session closes or changes account', async () => {
    let active = true;
    const move = vi.fn(async (threadId: string, folder: 'INBOX') => {
      active = false;
      return { threadId, folder };
    });
    expect(await restoreArchived(['a', 'b'], move, () => active)).toEqual(['b']);
    expect(move).toHaveBeenCalledTimes(1);
  });

  it('never offers an unexpected, duplicated or missing id for Undo', () => {
    const valid = { ok: true, archived: ['a'], skipped: ['b'] };
    expect(verifiedCleanup(valid, ['a', 'b'])).toEqual(valid);
    for (const invalid of [{ ...valid, archived: ['other'] }, { ...valid, skipped: ['a'] },
      { ...valid, skipped: [] }, { ...valid, ok: false }, { archived: true }, null]) {
      expect(() => verifiedCleanup(invalid, ['a', 'b'])).toThrow();
    }
  });
});

describe('meeting review', () => {
  const fields = { title: ' Review ', date: '2028-02-29', time: '23:45', duration: '30' };
  it('never defaults or rolls over missing or impossible dates, times and durations', () => {
    for (const bad of [{ title: ' ' }, { time: '' }, { date: '' }, { date: '2027-02-29' }, { time: '24:00' },
      { time: '12:60' }, { duration: '0' }, { duration: '1.5' }, { duration: '1441' }]) {
      expect(reviewMeeting({ ...fields, ...bad }, deviceTimeZone())).toBeNull();
    }
    expect(reviewMeeting(fields, undefined)).toBeNull();
  });

  it('uses device wall time and strips recipients, even when provided to the RPC builder', () => {
    const zone = deviceTimeZone();
    const event = reviewMeeting(fields, zone)!;
    expect(event).toEqual({ title: 'Review', start: new Date(2028, 1, 29, 23, 45).toISOString(),
      end: new Date(2028, 2, 1, 0, 15).toISOString(), timeZone: zone });
    const extraFields = { ...event, attendees: ['a@example.test'], email: 'a@example.test' };
    expect(meetingRequest(extraFields, 7)).toEqual({ jsonrpc: '2.0', id: 7, method: 'tools/call',
      params: { name: 'calendar_create_event', arguments: event } });
  });

  it('requires a matching, successful RPC and the real structuredContent.event.id', () => {
    const result = { isError: false, structuredContent: { event: { id: 'ev' } } };
    expect(meetingEventId({ id: 7, result }, 7)).toBe('ev');
    for (const raw of [{ id: 8, result }, { id: 7, error: {}, result }, { id: 7, result: { ...result, isError: true } },
      { id: 7, result: { structuredContent: { result: result.structuredContent } } },
      { id: 7, result: { structuredContent: { event: { id: ' ' } } } }, null]) {
      expect(() => meetingEventId(raw, 7)).toThrow();
    }
  });

  it('deduplicates canonical people and suggestions without inventing an address', () => {
    expect(meetingContacts([{ name: 'Design Team', email: 'team@example.test' }, { email: 'TEAM@example.test' },
      { name: 'Team', email: '' }, { name: 'Team', email: 'invalid' }, { email: 'other@example.test' }], ' TEAM '))
      .toEqual([{ name: 'Design Team', email: 'team@example.test' }]);
  });
});

describe('file replies', () => {
  const account = { accountId: 'work', email: 'me@example.test' };
  const target = { threadId: 'active', accountId: 'work' };
  const message = { ...target, messageId: 'last', from: { address: 'from@example.test' },
    to: [account.email], replyTo: [{ address: 'reply@example.test' }], references: ['prior', 'last'] };
  const thread = { ...target, subject: 'Details', messages: [message, { ...message, messageId: 'newer', accountId: 'other' }] };

  it('pins headers and recipients to the scoped message, ignoring origin threads and file bytes', () => {
    const headers = replyHeaders(target, { thread }, [account])!;
    const file = { id: 'f', hasContent: true, threadId: 'origin', contentBase64: 'ignored', uri: 'ignored' };
    expect(fileReply(headers, file, 'Edited')).toEqual({ ...target, subject: 'Re: Details', to: ['reply@example.test'], cc: [],
      references: ['prior', 'last'], inReplyTo: 'last', body: 'Edited', fileIds: ['f'] });
    expect(fileReply(headers, { ...file, hasContent: false }, '')).toBeNull();
    expect(fileReply({ ...headers, references: [] }, file, '')).toBeNull();
  });

  it('handles legacy address strings, Sent and Reply-To, without implicit reply-all', () => {
    const latest = { ...message, from: account.email, to: [account.email, 'team@example.test', 'TEAM@example.test'] };
    expect(replyHeaders(target, { thread: { ...thread, subject: 'RE: Topic' }, messages: [latest] }, [account]))
      .toMatchObject({ to: ['team@example.test'], cc: [], subject: 'RE: Topic' });
    expect(replyHeaders(target, { thread, messages: [{ ...message, replyTo: [], references: [], inReplyTo: 'prior' }] }, [account]))
      .toMatchObject({ to: ['from@example.test'], references: ['prior', 'last'] });
  });

  it('refuses an unbound thread, mailbox mismatch, missing recipient or message id', () => {
    expect(replyHeaders(target, { thread: { ...thread, threadId: 'wrong' } }, [account])).toBeNull();
    expect(replyHeaders(target, { thread }, [])).toBeNull();
    for (const bad of [{ messageId: '' }, { accountId: 'other' }, { threadId: 'other' }, { replyTo: [account.email] }]) {
      expect(replyHeaders(target, { thread, messages: [{ ...message, ...bad }] }, [account])).toBeNull();
    }
  });
});

describe('native staged attachments and draft resume', () => {
  const file = { id: 'f', filename: 'a.txt', hasContent: true, contentType: 'text/plain', sizeBytes: 1 };
  const attachment = { filename: file.filename, contentType: file.contentType, contentBase64: 'YQ==' };
  const fields: DraftInput = { to: ['reply@example.test'], cc: [], bcc: [], subject: 'Re: Topic', body: 'note',
    accountId: 'work', threadId: 'active', inReplyTo: 'last', references: ['prior', 'last'] };
  const draft = normalizeDraft({ draft: { draftId: 'd', ...fields, attachments: [attachment] } })!;

  it('distinguishes omitted, removed and populated draft attachments and rejects missing bytes', () => {
    expect(normalizeDraft({ draftId: 'd' })).not.toHaveProperty('attachments');
    expect(normalizeDraft({ draftId: 'd', attachments: [] })?.attachments).toEqual([]);
    expect(normalizeDraft({ draftId: ' ' })).toBeNull();
    expect(draft.attachments?.[0]).toMatchObject({ ...attachment, sizeBytes: 1 });
    expect(attachmentPayload(draft.attachments!)).toEqual([attachment]);
    for (const contentBase64 of [undefined, '', 'abc', 'not valid!']) {
      expect(() => normalizeDraft({ draftId: 'd', attachments: [{ ...attachment, contentBase64 }] })).toThrow(AttachmentError);
    }
  });

  it('checks decoded size including padding and accepts the exact 20 MiB boundary', () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(20 * 1024 * 1024);
    expect(stageAttachment('a', { ...attachment, contentBase64: 'YW\nI=' }, MAX_ATTACHMENT_BYTES - 2).sizeBytes).toBe(2);
    expect(() => stageAttachment('a', attachment, MAX_ATTACHMENT_BYTES)).toThrow(/20 MiB/);
  });

  it('stages all selected ids in order, combining their bytes with restored files', async () => {
    const download = vi.fn(async () => 'YQ==');
    const staged = await stageReplyFiles(draft.attachments!, ['f', 'g'], async (id) => ({ ...file, id }), download);
    expect(staged.map((item) => item.id)).toEqual(['draft:0', 'file:f', 'file:g']);
    expect(staged[1]?.required).toBe(true);
    expect(download.mock.calls).toEqual([['f', MAX_ATTACHMENT_BYTES - 1], ['g', MAX_ATTACHMENT_BYTES - 2]]);
    expect(attachmentPayload(staged, ['f', 'g'])).toEqual([attachment, attachment, attachment]);
    expect(() => attachmentPayload(staged, ['missing'])).toThrow(AttachmentError);
    expect(() => attachmentPayload([{ ...staged[1]!, contentBase64: '' }], ['f'])).toThrow(AttachmentError);
  });

  it('fails closed on unavailable, oversized or truncated files; no partial mutations', async () => {
    const download = vi.fn(async () => 'YQ==');
    const existing = draft.attachments!;
    for (const bad of [{ id: 'unrelated' }, { hasContent: false }, { sizeBytes: MAX_ATTACHMENT_BYTES }]) {
      await expect(stageReplyFiles(existing, ['f'], async () => ({ ...file, ...bad }), download)).rejects.toThrow(AttachmentError);
    }
    expect(download).not.toHaveBeenCalled();
    await expect(stageReplyFiles(existing, ['f', 'g'], async (id) => ({ ...file, id }), async (id) => id === 'g' ? '' : 'YQ==')).rejects.toThrow();
    await expect(stageReplyFiles(existing, ['f'], async () => ({ ...file, sizeBytes: 3 }), download)).rejects.toThrow(/Incomplete/);
    await expect(stageReplyFiles(existing, ['f'], async () => file, async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    expect(existing).toHaveLength(1);
  });

  it('rejects truncated stored bytes and an unchanged file lost during a text-only PATCH', async () => {
    expect(() => normalizeDraft({ draftId: 'd', attachments: [{ ...attachment, sizeBytes: 5 }] })).toThrow(AttachmentError);
    const writer = { createDraft: vi.fn(), onCreated: vi.fn(), updateDraft: vi.fn(async () => ({ ...draft, attachments: [] })) };
    await expect(saveComposeDraft('d', fields, writer, [attachment])).rejects.toThrow(/verify/);
    expect(writer.updateDraft).toHaveBeenCalledWith('d', fields);
    expect(writer.createDraft).not.toHaveBeenCalled();
  });

  it('uses PATCH only for existing drafts, including when a draft disappeared', async () => {
    const writer = { createDraft: vi.fn(), updateDraft: vi.fn().mockResolvedValueOnce(draft).mockResolvedValueOnce({ ...draft, attachments: undefined })
      .mockRejectedValueOnce(new Error('not found')), onCreated: vi.fn() };
    expect(await saveComposeDraft('d', fields, writer)).toBe('d');
    expect(writer.updateDraft.mock.calls[0]?.[1]).not.toHaveProperty('attachments');
    expect(await saveComposeDraft('d', { ...fields, attachments: [] }, writer)).toBe('d');
    expect(writer.updateDraft.mock.calls[1]?.[1]).toHaveProperty('attachments', []);
    await expect(saveComposeDraft('d', fields, writer)).rejects.toThrow('not found');
    expect(writer.createDraft).not.toHaveBeenCalled();
  });

  it('pins a new draft before repairing an older POST without files, then verifies the PATCH', async () => {
    const input = { ...fields, attachments: [attachment] };
    const onCreated = vi.fn();
    const writer = { createDraft: vi.fn(async () => ({ ...draft, attachments: undefined })), onCreated,
      updateDraft: vi.fn(async (id: string) => { expect(onCreated).toHaveBeenCalledWith(id); return draft; }) };
    expect(await saveComposeDraft(null, input, writer)).toBe('d');
    expect(writer.updateDraft).toHaveBeenCalledWith('d', input);
    expect(writer.createDraft).toHaveBeenCalledTimes(1);
    for (const incomplete of [{ draftId: 'other' }, { accountId: 'other' }, { threadId: 'other' }, { references: [] }, { inReplyTo: '' }, { attachments: [] }]) {
      await expect(saveComposeDraft('d', input, { ...writer, updateDraft: async () => ({ ...draft, ...incomplete }) })).rejects.toThrow(/verify/);
    }
  });
});

describe('keyboard padding has exactly one lift per platform', () => {
  const frame = { screenY: 508, height: 336, width: 390 };
  const overlap = keyboardOverlap(844, dockedKeyboardTop(frame, 390, 844));

  it('lifts by the measured overlap on iOS and never on Android', () => {
    expect(overlap).toBe(336);
    expect(keyboardLift('ios', overlap)).toBe(336);
    expect(keyboardLift('android', overlap)).toBe(0);
    expect(keyboardLift('web', overlap)).toBe(0);
    expect(composeKeyboardStrategy('android')).toBe('resize');
  });

  it('ignores a missing, negative or non-finite overlap', () => {
    for (const bad of [null, undefined, -20, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(keyboardLift('ios', bad)).toBe(0);
    }
    expect(keyboardLift('ios', 12.4)).toBe(12);
  });

  it('reserves the gesture inset only where the keyboard does not already cover it', () => {
    expect(routeBottomInset('android', 24, 0)).toBe(24);
    expect(routeBottomInset('ios', 34, 0)).toBe(34);
    // Android resizes the window, so the inset must not be added back above the keyboard.
    expect(routeBottomInset('android', 24, 300)).toBe(0);
    expect(routeBottomInset('ios', 34, 300)).toBe(0);
    expect(routeBottomInset('ios', 34, 20)).toBe(14);
    expect(routeBottomInset('ios', Number.NaN, 300)).toBe(0);
    expect(routeBottomInset('android', -5, 0)).toBe(0);
  });

  it('never stacks the route inset and the iOS lift above the keyboard', () => {
    for (const platform of ['ios', 'android']) {
      const total = routeBottomInset(platform, 34, 336) + keyboardLift(platform, platform === 'ios' ? 336 : 0);
      expect(total).toBeLessThanOrEqual(336);
    }
  });
});

describe('typed Quanty draft recipients', () => {
  it('keeps only well formed, distinct recipients and never repairs an address', () => {
    expect(draftRecipients([
      { email: 'a@example.test', name: ' Ann ', personId: 'p1' }, { email: 'A@example.test' },
      { email: 'bad' }, { email: 'x@y' }, { name: 'No address' }, null, 'b@example.test',
    ])).toEqual([{ email: 'a@example.test', name: 'Ann', personId: 'p1' }]);
    expect(draftRecipients('a@example.test')).toEqual([]);
  });

  it('prefers typed recipients, then falls back to the legacy comma list without inventing one', () => {
    expect(draftToAddresses({ to: 'old@example.test', recipients: [{ email: 'new@example.test' }] })).toEqual(['new@example.test']);
    expect(draftToAddresses({ to: 'a@example.test, Bo <b@example.test>, junk' })).toEqual(['a@example.test', 'b@example.test']);
    expect(draftToAddresses({})).toEqual([]);
    const parsed = normalizeQuantyChat({
      ok: true, reply: 'Draft', draft: { body: 'Hi', subject: 'S', to: 'a@example.test', recipients: [{ email: 'a@example.test' }, { email: 'bad' }] },
    });
    expect(parsed.ok && parsed.draft?.recipients).toEqual([{ email: 'a@example.test' }]);
  });
});

describe('meeting attendees and invitation draft', () => {
  const event = { title: 'Review', start: '2028-02-29T10:00:00.000Z', end: '2028-02-29T10:30:00.000Z', timeZone: 'UTC' };
  const ok = (extra: Record<string, unknown>) => ({
    id: 3, result: { isError: false, structuredContent: { event: { id: 'ev' }, ...extra } },
  });

  it('sends validated attendees and asks for a draft, otherwise stays organizer-only', () => {
    expect(meetingRequest(event, 3).params.arguments).toEqual(event);
    const args = meetingRequest(event, 3, [{ name: 'Ann', email: 'ann@example.test' }, { email: 'ANN@example.test' }, { email: 'bad' }], ' work ').params.arguments;
    expect(args).toEqual({ ...event, attendees: [{ email: 'ann@example.test', name: 'Ann' }], invitationDraft: true, accountId: 'work' });
    expect(meetingRequest(event, 3, [{ email: 'bad' }]).params.arguments).toEqual(event);
  });

  it('opens the saved draft by id and reports a draft failure without hiding the event', () => {
    expect(meetingResult(ok({ invitationDraft: { draftId: 'd1' } }), 3)).toEqual({ eventId: 'ev', invitationDraftId: 'd1' });
    expect(meetingResult(ok({ invitationDraft: { id: ' d2 ' } }), 3)).toEqual({ eventId: 'ev', invitationDraftId: 'd2' });
    expect(meetingResult(ok({}), 3)).toEqual({ eventId: 'ev' });
    expect(meetingResult(ok({ invitationDraftError: { code: 'X', message: 'No mailbox.' } }), 3))
      .toEqual({ eventId: 'ev', invitationDraftError: 'No mailbox.' });
    expect(meetingResult(ok({ invitationDraftError: {} }), 3).invitationDraftError).toBe('The invitation draft could not be saved.');
    expect(() => meetingResult({ id: 9, result: ok({}).result }, 3)).toThrow();
  });
});

describe('attachment cap and draft resume wording', () => {
  it('keeps the 20 MiB cap in one place and resumes drafts by PATCH after a GET-hydrated id', async () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(20971520);
    const attachment = { filename: 'a.txt', contentType: 'text/plain', contentBase64: 'YQ==' };
    const saved = normalizeDraft({ draft: { draftId: 'd', to: ['a@example.test'], attachments: [attachment] } })!;
    const writer = { createDraft: vi.fn(), updateDraft: vi.fn(async () => saved), onCreated: vi.fn() };
    const input: DraftInput = { to: ['a@example.test'], cc: [], bcc: [], subject: '', body: 'x' };
    await saveComposeDraft('d', input, writer, [attachment]);
    await saveComposeDraft('d', input, writer, [attachment]);
    expect(writer.createDraft).not.toHaveBeenCalled();
    expect(writer.updateDraft).toHaveBeenCalledTimes(2);
  });
});