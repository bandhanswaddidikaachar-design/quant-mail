import { describe, expect, it } from 'vitest';
import { encodeFileId as serverEncodeFileId } from '../src/files-routes.js';
import {
  AttachmentOpenError,
  HINT_NO_CONTENT,
  HINT_TRASH_SPAM,
  attachmentRowAction,
  filesRouteServes,
  classifyHttpStatus,
  encodeFileId,
  failureMessage,
  fileIdFor,
  httpUrlOf,
  inlineBase64Of,
  isViewerImage,
  planAttachmentOpen,
  runAttachmentPlan,
  safeFileName,
  toAttachmentError,
} from '../apps/mobile/src/lib/attachment-open.js';
import {
  confirmedEventId,
  draftFromDetectedEvent,
  editorPrefillFromDetectedEvent,
  parseDetectedStart,
} from '../apps/mobile/src/lib/detected-events.js';
import { FALLBACK_IMAGE_RATIO, imageRatio, isTrackingPixel } from '../apps/mobile/src/lib/html-image.js';
import { createCalendarRoutes } from '../src/calendar-routes.js';
import { RouteError, type RouteContext } from '../src/route-context.js';

describe('attachment file id', () => {
  const cases: Array<[string, string]> = [
    ['msg_1', 'att_1'],
    ['<m1@test>', 'a-pdf'],
    ['message with spaces', 'att/slash?x=1'],
    ['\u00e9clair-\u2603', '\ud83d\ude00-id'],
    ['a', 'b'],
    ['ab', 'cd'],
    ['abc', 'def'],
  ];
  it.each(cases)('matches the server encodeFileId byte for byte (%s, %s)', (m, a) => {
    expect(encodeFileId(m, a)).toBe(serverEncodeFileId(m, a));
  });

  it('is null when either id is missing', () => {
    expect(fileIdFor('m1', { id: 'a1' })).toBe(serverEncodeFileId('m1', 'a1'));
    expect(fileIdFor('m1', {})).toBeNull();
    expect(fileIdFor('', { id: 'a1' })).toBeNull();
    expect(fileIdFor(undefined, { id: 'a1' })).toBeNull();
    expect(fileIdFor('m1', { id: '  ' })).toBeNull();
  });
});

describe('attachment sources', () => {
  it('accepts only absolute http(s) urls', () => {
    expect(httpUrlOf({ url: 'https://cdn.example.com/a.pdf' })).toBe('https://cdn.example.com/a.pdf');
    expect(httpUrlOf({ url: 'http://x.test/a' })).toBe('http://x.test/a');
    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html;base64,AAAA', '/relative', 'ftp://x/y', '', 'https://a b']) {
      expect(httpUrlOf({ url: bad })).toBeNull();
    }
    expect(httpUrlOf({})).toBeNull();
  });

  it('reads inline base64 and ignores whitespace-only values', () => {
    expect(inlineBase64Of({ contentBase64: 'QUJD\nREVG' })).toBe('QUJDREVG');
    expect(inlineBase64Of({ contentBase64: '  \n' })).toBeNull();
    expect(inlineBase64Of({ contentBase64: 5 })).toBeNull();
  });

  it('knows which types the in-app viewer can draw', () => {
    expect(isViewerImage({ contentType: 'image/png' })).toBe(true);
    expect(isViewerImage({ contentType: 'IMAGE/JPEG; charset=x' })).toBe(true);
    expect(isViewerImage({ contentType: 'application/octet-stream', filename: 'photo.JPG' })).toBe(true);
    expect(isViewerImage({ contentType: 'image/svg+xml', filename: 'a.svg' })).toBe(false);
    expect(isViewerImage({ contentType: 'application/pdf', filename: 'a.png' })).toBe(false);
    expect(isViewerImage({})).toBe(false);
  });

  it('makes file names safe', () => {
    expect(safeFileName('../../etc/passwd')).toBe('_.._etc_passwd');
    expect(safeFileName('a/b\\c:d*e?.pdf')).toBe('a_b_c_d_e_.pdf');
    expect(safeFileName('')).toBe('attachment');
    expect(safeFileName(undefined)).toBe('attachment');
    expect(safeFileName('x'.repeat(300) + '.docx').length).toBeLessThanOrEqual(120);
    expect(safeFileName('x'.repeat(300) + '.docx').endsWith('.docx')).toBe(true);
    expect(safeFileName('\u0000bad\u001f.txt')).toBe('bad.txt');
  });
});

describe('planAttachmentOpen', () => {
  const base = { platform: 'native' as const, fileId: 'id', image: false, hasInline: false, url: null, nativeShareAvailable: false };

  it('web: authenticated download first, then inline bytes, then url', () => {
    expect(planAttachmentOpen({ ...base, platform: 'web', hasInline: true, url: 'https://x/y' })).toEqual([
      'web-download',
      'inline-web',
      'url',
    ]);
  });

  it('native without the share runtime: images use the viewer, everything else falls back to url only', () => {
    expect(planAttachmentOpen({ ...base, image: true })).toEqual(['viewer']);
    expect(planAttachmentOpen({ ...base, hasInline: true })).toEqual(['viewer']);
    expect(planAttachmentOpen({ ...base, hasInline: true, url: 'https://x/y' })).toEqual(['url', 'viewer']);
    expect(planAttachmentOpen({ ...base, fileId: null, hasInline: true })).toEqual([]);
  });

  it('native without the share runtime: a non-image with a file id still ends in the in-app viewer (details, no silent failure)', () => {
    expect(planAttachmentOpen({ ...base })).toEqual(['viewer']);
    expect(planAttachmentOpen({ ...base, url: 'https://x/y' })).toEqual(['url', 'viewer']);
    expect(planAttachmentOpen({ ...base, fileId: null })).toEqual([]);
  });

  it('row action never promises OPEN when the file cannot be handed off', () => {
    const row = {
      platform: 'native' as const,
      fileId: 'id',
      image: false,
      hasInline: false,
      hasUrl: false,
      nativeShareAvailable: false,
      folderServes: true,
    };
    expect(attachmentRowAction(row).label).toBe('DETAILS');
    expect(attachmentRowAction(row).hint).toMatch(/no preview/i);
    expect(attachmentRowAction({ ...row, image: true }).label).toBe('OPEN');
    expect(attachmentRowAction({ ...row, hasUrl: true }).label).toBe('OPEN');
    expect(attachmentRowAction({ ...row, nativeShareAvailable: true }).label).toBe('OPEN');
    expect(attachmentRowAction({ ...row, platform: 'web' }).label).toBe('OPEN');
  });

  it('Trash and Spam attachments are disabled with an explanation on native and web', () => {
    for (const folder of ['TRASH', 'SPAM', 'trash', 'Spam']) {
      expect(filesRouteServes(folder)).toBe(false);
    }
    for (const folder of ['INBOX', 'SENT', 'ARCHIVE', undefined, null]) {
      expect(filesRouteServes(folder)).toBe(true);
    }
    const row = {
      platform: 'native' as const,
      fileId: 'id',
      image: true,
      hasInline: false,
      hasUrl: false,
      nativeShareAvailable: false,
      folderServes: false,
    };
    for (const platform of ['native', 'web'] as const) {
      const action = attachmentRowAction({ ...row, platform });
      expect(action.label).toBe('UNAVAILABLE');
      expect(action.disabled).toBe(true);
      expect(action.hint).toBe(HINT_TRASH_SPAM);
    }
    // A plain http(s) url does not need the files route, so it stays openable.
    expect(attachmentRowAction({ ...row, hasUrl: true }).label).toBe('OPEN');
  });

  it('no source at all is disabled with its own explanation', () => {
    const action = attachmentRowAction({
      platform: 'native',
      fileId: null,
      image: false,
      hasInline: false,
      hasUrl: false,
      nativeShareAvailable: false,
      folderServes: true,
    });
    expect(action).toMatchObject({ label: 'UNAVAILABLE', disabled: true, hint: HINT_NO_CONTENT });
  });

  it('native with the share runtime: viewer, authenticated share, inline share, url', () => {
    expect(
      planAttachmentOpen({ ...base, image: true, hasInline: true, url: 'https://x/y', nativeShareAvailable: true }),
    ).toEqual(['viewer', 'native-share', 'inline-share', 'url']);
    expect(planAttachmentOpen({ ...base, nativeShareAvailable: true })).toEqual(['native-share']);
  });

  it('never plans an authenticated step without a file id', () => {
    expect(planAttachmentOpen({ ...base, platform: 'web', fileId: null })).toEqual([]);
    expect(planAttachmentOpen({ ...base, fileId: null, image: true, nativeShareAvailable: true })).toEqual([]);
  });
});

describe('runAttachmentPlan', () => {
  it('stops at the first step that works', async () => {
    const calls: string[] = [];
    const out = await runAttachmentPlan(['web-download', 'inline-web'], {
      'web-download': async () => {
        calls.push('web-download');
      },
      'inline-web': async () => {
        calls.push('inline-web');
      },
    });
    expect(out).toEqual({ ok: true, step: 'web-download' });
    expect(calls).toEqual(['web-download']);
  });

  it('falls back on missing content and network errors', async () => {
    const out = await runAttachmentPlan(['web-download', 'inline-web', 'url'], {
      'web-download': async () => {
        throw new AttachmentOpenError('missing', 'nope', 404);
      },
      'inline-web': async () => {
        throw new TypeError('Network request failed');
      },
      url: async () => undefined,
    });
    expect(out).toEqual({ ok: true, step: 'url' });
  });

  it('does not hide a 401 or 403 behind a weaker source', async () => {
    const called: string[] = [];
    for (const status of [401, 403]) {
      const out = await runAttachmentPlan(['web-download', 'inline-web', 'url'], {
        'web-download': async () => {
          throw new AttachmentOpenError(classifyHttpStatus(status), 'x', status);
        },
        'inline-web': async () => {
          called.push('inline');
        },
        url: async () => {
          called.push('url');
        },
      });
      expect(out.ok).toBe(false);
      if (!out.ok) {
        expect(out.error.kind).toBe(status === 401 ? 'auth' : 'forbidden');
        expect(out.attempted).toEqual(['web-download']);
      }
    }
    expect(called).toEqual([]);
  });

  it('reports the last failure, or unsupported when nothing can run', async () => {
    const failed = await runAttachmentPlan(['url'], {
      url: async () => {
        throw new AttachmentOpenError('blocked', 'x');
      },
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.kind).toBe('blocked');

    const empty = await runAttachmentPlan([], {});
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.error.kind).toBe('unsupported');
      expect(empty.attempted).toEqual([]);
    }
  });

  it('skips steps that have no handler without counting them as attempted', async () => {
    const out = await runAttachmentPlan(['native-share', 'url'], { url: async () => undefined });
    expect(out).toEqual({ ok: true, step: 'url' });
  });
});

describe('attachment errors', () => {
  it('maps http status codes distinctly', () => {
    expect(classifyHttpStatus(401)).toBe('auth');
    expect(classifyHttpStatus(403)).toBe('forbidden');
    expect(classifyHttpStatus(404)).toBe('missing');
    expect(classifyHttpStatus(500)).toBe('other');
  });

  it('classifies thrown values', () => {
    expect(toAttachmentError(Object.assign(new Error('x'), { name: 'AbortError' })).kind).toBe('timeout');
    expect(toAttachmentError(new TypeError('Failed to fetch')).kind).toBe('network');
    expect(toAttachmentError('boom').kind).toBe('other');
  });

  it('says session expired for 401, not unavailable', () => {
    const msg = failureMessage(new AttachmentOpenError('auth', 'x', 401), 'a.pdf');
    expect(msg).toMatch(/sign in/i);
    expect(msg).not.toMatch(/unavailable|no downloadable/i);
  });
});

describe('detected event parsing', () => {
  it('parses strict dates and date-times only', () => {
    expect(parseDetectedStart('2026-12-23')).toEqual({ kind: 'date', year: 2026, month: 12, day: 23 });
    const withZone = parseDetectedStart('2026-12-23T15:00:00Z');
    expect(withZone?.kind).toBe('dateTime');
    if (withZone?.kind === 'dateTime') expect(withZone.date.toISOString()).toBe('2026-12-23T15:00:00.000Z');
    const offset = parseDetectedStart('2026-12-23T15:00:00+0530');
    if (offset?.kind === 'dateTime') expect(offset.date.toISOString()).toBe('2026-12-23T09:30:00.000Z');
    for (const bad of ['', 'tomorrow', 'Tue, 23 Dec 2026', '2026-02-30', '2026-13-01', '2026-12-23T25:00', '2026-12-23T10:61', '1969-12-31', '2200-01-01', '2026-12-23T10:00+99:00', null, undefined]) {
      expect(parseDetectedStart(bad as string | null | undefined)).toBeNull();
    }
  });

  it('treats a date-time without an offset as local time', () => {
    const parsed = parseDetectedStart('2026-12-23T15:00');
    expect(parsed?.kind).toBe('dateTime');
    if (parsed?.kind === 'dateTime') {
      expect(parsed.date.getFullYear()).toBe(2026);
      expect(parsed.date.getHours()).toBe(15);
    }
  });
});

describe('detected event -> calendar draft', () => {
  it('date only becomes an all-day event on UTC midnights with an exclusive end', () => {
    const draft = draftFromDetectedEvent({ title: 'Deadline', startDate: '2026-12-31', dateHint: 'Dec 31' }, { subject: 'Re: plan' });
    expect(draft).toMatchObject({
      title: 'Deadline',
      start: '2026-12-31T00:00:00.000Z',
      end: '2027-01-01T00:00:00.000Z',
      isAllDay: true,
    });
    expect(draft?.description).toContain('Dec 31');
    expect(draft?.description).toContain('Re: plan');
  });

  it('date-time becomes a one hour event', () => {
    const draft = draftFromDetectedEvent({ title: ' Sync   call ', startDate: '2026-12-23T15:00:00Z' });
    expect(draft).toMatchObject({ title: 'Sync call', start: '2026-12-23T15:00:00.000Z', end: '2026-12-23T16:00:00.000Z', isAllDay: false });
  });

  it('returns null (editor with title only) when the date is missing or unparseable, and invents nothing', () => {
    expect(draftFromDetectedEvent({ title: 'Lunch', dateHint: 'next Tuesday' })).toBeNull();
    expect(draftFromDetectedEvent({ title: 'Lunch', startDate: 'next Tuesday' })).toBeNull();
    expect(draftFromDetectedEvent({ title: '   ', startDate: '2026-12-23' })).toBeNull();
    const prefill = editorPrefillFromDetectedEvent({ title: 'Lunch', dateHint: 'next Tuesday' });
    expect(prefill.title).toBe('Lunch');
    expect(prefill.start).toBeUndefined();
    expect(prefill.end).toBeUndefined();
    expect(prefill.allDay).toBeUndefined();
    expect(prefill.description).toContain('next Tuesday');
  });

  it('prefills the editor for dated events', () => {
    const timed = editorPrefillFromDetectedEvent({ title: 'Sync', startDate: '2026-12-23T15:00:00Z' });
    expect(timed.start).toBe('2026-12-23T15:00:00.000Z');
    expect(timed.end).toBe('2026-12-23T16:00:00.000Z');
    const allDay = editorPrefillFromDetectedEvent({ title: 'Deadline', startDate: '2026-12-31' });
    expect(allDay.allDay).toBe(true);
    expect(new Date(allDay.start as string).getDate()).toBe(31);
  });

  it('caps title and description lengths to what the API accepts', () => {
    const draft = draftFromDetectedEvent({ title: 'x'.repeat(400), startDate: '2026-12-23', dateHint: 'y'.repeat(5000) });
    expect(draft?.title.length).toBe(255);
    expect(draft?.description?.length).toBeLessThanOrEqual(2000);
  });
});

describe('detected event drafts are accepted by POST /v1/calendar/events', () => {
  async function post(body: Record<string, unknown>): Promise<{ status: number; json: any }> {
    const router = createCalendarRoutes({ dbPath: ':memory:', now: () => new Date('2027-03-01T08:00:00.000Z') });
    try {
      let sent: { status: number; json: any } = { status: 0, json: undefined };
      const ctx = {
        method: 'POST',
        pathname: '/v1/calendar/events',
        query: new URL('http://localhost/v1/calendar/events').searchParams,
        ownerId: 'alice@quantmail.in',
        req: {} as RouteContext['req'],
        res: {} as RouteContext['res'],
        readJson: async () => body,
        sendJson: (status: number, json: unknown) => {
          sent = { status, json };
        },
        sendRaw: () => undefined,
      } satisfies RouteContext;
      try {
        await router.handle(ctx);
      } catch (error) {
        if (!(error instanceof RouteError)) throw error;
        return { status: error.status, json: { error: { code: error.code, message: error.message } } };
      }
      return sent;
    } finally {
      router.close();
    }
  }

  it('creates timed and all-day events', async () => {
    const timed = draftFromDetectedEvent({ title: 'Sync', startDate: '2027-03-05T15:00:00Z', dateHint: 'Fri 3 PM' }, { subject: 'Hello' });
    const allDay = draftFromDetectedEvent({ title: 'Deadline', startDate: '2027-03-31' });
    for (const draft of [timed, allDay]) {
      expect(draft).not.toBeNull();
      const res = await post({
        title: draft!.title,
        start: draft!.start,
        end: draft!.end,
        isAllDay: draft!.isAllDay,
        timeZone: 'Asia/Kolkata',
        ...(draft!.description ? { description: draft!.description } : {}),
      });
      expect(res.status).toBe(201);
      expect(res.json.event.title).toBe(draft!.title);
      expect(res.json.event.isAllDay).toBe(draft!.isAllDay);
    }
  });
});

describe('calendar write confirmation', () => {
  it('counts as saved only with a non-blank string id', () => {
    expect(confirmedEventId({ id: 'evt_1' })).toBe('evt_1');
    expect(confirmedEventId({ id: '  evt_2 ' })).toBe('evt_2');
    for (const bad of [undefined, null, {}, { id: '' }, { id: '   ' }, { id: 5 }, { id: null }, 'evt', []]) {
      expect(confirmedEventId(bad)).toBeNull();
    }
  });
});

describe('html image sizing', () => {
  it('bounds the ratio and rejects unusable sizes', () => {
    expect(imageRatio(800, 400)).toBe(2);
    expect(imageRatio(100, 1000)).toBe(0.25);
    expect(imageRatio(1000, 10)).toBe(4);
    for (const [w, h] of [[0, 10], [10, 0], [-1, 5], [Number.NaN, 5], [undefined, 5], ['3', 4]]) {
      expect(imageRatio(w, h)).toBeNull();
    }
    expect(FALLBACK_IMAGE_RATIO).toBeGreaterThan(0);
  });

  it('flags tracking pixels', () => {
    expect(isTrackingPixel(1, 1)).toBe(true);
    expect(isTrackingPixel(2, 2)).toBe(true);
    expect(isTrackingPixel(3, 1)).toBe(false);
    expect(isTrackingPixel(0, 0)).toBe(false);
    expect(isTrackingPixel(undefined, 1)).toBe(false);
  });
});
