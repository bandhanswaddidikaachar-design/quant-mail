/**
 * Calendar REST routes: /v1/calendar/*. Owned by the calendar backend workstream.
 * Contract: $TEMP/kilo/qm-engines-contract.md section "Calendar API".
 */
import { CalendarStore, toPublicEvent } from './calendar-engine.js';
import type {
  CalendarEvent,
  CalendarEventRecord,
  EditScope,
  EventOccurrence,
  IngestResult,
  SharedCalendar,
  SharedGrant,
} from './calendar-engine.js';
import { buildIcs, buildReplyIcs, parseIcs, parseIcsMethod } from './ics.js';
import type { IcsMethod } from './ics.js';
import { RouteError, decodeSegment, forbidden } from './route-context.js';
import type { DomainRoutes, RouteContext } from './route-context.js';

export type CalendarNotifyKind = 'request' | 'update' | 'cancel';

/**
 * Called after the owner (as organizer) creates, changes or cancels an event that has attendees. A host
 * may take over creation with RouteContext.onEventCreated.
 * `ics` is a full VCALENDAR (METHOD REQUEST or CANCEL); `recipients` excludes the organizer.
 * Errors thrown by the notifier are swallowed so they never fail the API call.
 */
export type CalendarNotifier = (
  ownerId: string,
  kind: CalendarNotifyKind,
  event: CalendarEvent | EventOccurrence,
  ics: string,
  recipients: string[],
) => void;

/** A calendar mail (iTIP) the calendar wants delivered; the host sends it as text/calendar with the .ics attached. */
export interface CalendarMailMessage {
  to: string[];
  subject: string;
  /** Human readable plain-text body. */
  body: string;
  ics: string;
  method: 'REPLY' | 'REQUEST' | 'CANCEL';
  /** Full content type of the calendar part, e.g. 'text/calendar; method=REPLY; charset=utf-8'. */
  contentType: string;
  filename: string;
  /** Address the mail should come from (the attendee, for a REPLY). */
  fromEmail?: string;
}

/** Sends a calendar mail on behalf of the owner. A rejected promise or a throw counts as "not sent". */
export type CalendarSendMail = (ownerId: string, message: CalendarMailMessage) => void | Promise<void>;

export interface CalendarIdentity {
  /** Every address the user receives mail at (aliases included). */
  emails: string[];
  /** Local handle; `<handle>@quantmail.in` is added to `emails` automatically. */
  handle?: string;
  displayName?: string;
}

export interface CalendarRoutesOptions {
  /** SQLite file path or ':memory:'. */
  dbPath: string;
  now?: () => Date;
  notifier?: CalendarNotifier;
  /** Delivers iTIP REPLY mails to external organizers. Without it responses are recorded but replySent is false. */
  sendMail?: CalendarSendMail;
  /** Maps the authenticated owner to mail identities; needed for calendars shared with the user. */
  resolveIdentity?: (ownerId: string) => CalendarIdentity | null | undefined;
  /** Max events per export (default 50000). */
  exportLimit?: number;
}

export interface IngestInviteOptions {
  /** Verified envelope/header sender of the inbound mail. */
  fromEmail?: string;
  /** The owner's addresses the invite was sent to (optional; identity addresses are used as well). */
  toEmails?: string[];
}

export interface CalendarRoutes extends DomainRoutes {
  /**
   * Applies an inbound text/calendar part (METHOD REQUEST, CANCEL or REPLY) to the owner's calendar.
   * Returns { action: 'ignored' } for malformed or unauthorized messages instead of throwing.
   */
  ingestInvite(ownerId: string, icsText: string, options?: IngestInviteOptions): IngestResult;
  listCalendars(ownerId: string): ReturnType<CalendarStore['listCalendars']>;
  listEvents(
    ownerId: string,
    filters: { start: unknown; end: unknown; calendarId?: string | null; q?: string | null },
  ): EventOccurrence[];
  createEvent(ownerId: string, body: Record<string, unknown>): CalendarEvent;
  /** Read-only iCalendar for one owned event (REQUEST carries the real UID for RSVP-capable invitation drafts). */
  eventIcs(ownerId: string, eventId: string, method: 'REQUEST' | 'PUBLISH'): string;
}

const PREFIX = '/v1/calendar/';
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
const SCOPES: readonly EditScope[] = ['this', 'following', 'all'];
const EXPORT_METHODS = ['PUBLISH', 'REQUEST'] as const;
const REPLY_LABEL = { accepted: 'Accepted', tentative: 'Tentative', declined: 'Declined' } as const;

function methodNotAllowed(allowed: string[]): RouteError {
  return new RouteError('METHOD_NOT_ALLOWED', 405, `Method not allowed; use ${allowed.join(', ')}`);
}

function parseScope(ctx: RouteContext): EditScope {
  const raw = ctx.query.get('scope');
  if (raw === null || raw === '') return 'all';
  if (!(SCOPES as readonly string[]).includes(raw)) {
    throw new RouteError('INVALID_INPUT', 400, `scope must be one of: ${SCOPES.join(', ')}`);
  }
  return raw as EditScope;
}

function optionalQuery(ctx: RouteContext, key: string): string | undefined {
  const v = ctx.query.get(key);
  return v === null || v === '' ? undefined : v;
}

function safeFileName(name: string): string {
  const clean = name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return clean.length > 0 ? clean : 'calendar';
}

/** Original occurrence start ISO when `id` is an occurrenceId of a recurring series. */
function occurrenceKey(id: string, rec: CalendarEventRecord): string | undefined {
  const idx = id.indexOf(':');
  if (idx < 0 || !rec.recurrence) return undefined;
  const ms = Date.parse(id.slice(idx + 1));
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

export function createCalendarRoutes(options: CalendarRoutesOptions): CalendarRoutes {
  const store = new CalendarStore({
    dbPath: options.dbPath,
    ...(options.now ? { now: options.now } : {}),
    ...(options.exportLimit !== undefined ? { exportLimit: options.exportLimit } : {}),
  });
  const notifier = options.notifier;

  /** Mail identity of an owner (lower-cased addresses incl. handle@quantmail.in); null without resolveIdentity. */
  const identityOf = (ownerId: string): { emails: string[]; displayName?: string } | null => {
    if (!options.resolveIdentity) return null;
    try {
      const raw = options.resolveIdentity(ownerId);
      if (!raw) return null;
      const emails = new Set<string>(raw.emails.map((e) => e.trim().toLowerCase()).filter((e) => e.includes('@')));
      const handle = raw.handle?.trim().toLowerCase();
      if (handle) emails.add(`${handle}@quantmail.in`);
      return { emails: [...emails], ...(raw.displayName ? { displayName: raw.displayName } : {}) };
    } catch {
      return null;
    }
  };

  /** Addresses that mean "me" for this owner. */
  const selfEmails = (ownerId: string): Set<string> => {
    const out = new Set<string>([ownerId.trim().toLowerCase()]);
    for (const e of identityOf(ownerId)?.emails ?? []) out.add(e);
    return out;
  };

  /**
   * Organizer stamped on events this owner creates or imports without an ORGANIZER. The signup email may be an
   * outside recovery address, so the @quantmail.in mailbox address wins; undefined falls back to the owner id.
   */
  const organizerFor = (ownerId: string): { email: string; name?: string } | undefined => {
    const identity = identityOf(ownerId);
    const emails = identity?.emails ?? [];
    const primary = emails.find((e) => e.endsWith('@quantmail.in')) ?? emails[0];
    return primary ? { email: primary, ...(identity?.displayName ? { name: identity.displayName } : {}) } : undefined;
  };

  /** Calendars other users currently share with this owner. Re-read per request, so revoking is immediate. */
  const grantsFor = (ownerId: string): SharedGrant[] => {
    const identity = identityOf(ownerId);
    return identity === null ? [] : store.sharedGrants(ownerId, identity.emails);
  };

  const asShared = (g: SharedGrant): SharedCalendar => {
    const name = identityOf(g.ownerId)?.displayName;
    return { ...g.calendar, shares: [], shared: true, permission: g.permission, ...(name ? { ownerName: name } : {}) };
  };

  /** Store owner that holds event `id`; throws 403 when a view-only grantee writes. */
  const eventOwner = (ownerId: string, id: string, write: boolean): string => {
    if (store.ownsEvent(ownerId, id)) return ownerId;
    const grant = store.findSharedEvent(id, grantsFor(ownerId));
    if (!grant) return ownerId; // falls through to the normal 404
    if (write && grant.permission !== 'edit') throw forbidden('You only have view access to this calendar');
    return grant.ownerId;
  };

  const ics = (records: CalendarEventRecord[], method: IcsMethod, onlyOccurrence?: string): string =>
    buildIcs(records, onlyOccurrence === undefined ? { method, now: store.now() } : { method, now: store.now(), onlyOccurrence });

  const recipientsOf = (ownerId: string, attendees: { email: string }[]): string[] => {
    const me = selfEmails(ownerId);
    return [...new Set(attendees.map((a) => a.email.toLowerCase()))].filter((e) => !me.has(e));
  };

  const notify = (
    ownerId: string,
    kind: CalendarNotifyKind,
    rec: CalendarEventRecord,
    event: CalendarEvent | EventOccurrence,
    recipients: string[],
    onlyOccurrence?: string,
  ): void => {
    if (!notifier || recipients.length === 0) return;
    if (!selfEmails(ownerId).has(rec.organizer.email.toLowerCase())) return;
    try {
      notifier(ownerId, kind, event, ics([rec], kind === 'cancel' ? 'CANCEL' : 'REQUEST', onlyOccurrence), recipients);
    } catch {
      // Delivery problems must not fail the calendar write.
    }
  };

  async function handleCalendars(ctx: RouteContext, parts: string[]): Promise<boolean> {
    const { method, ownerId } = ctx;
    if (parts.length === 1) {
      if (method === 'GET') {
        const own = store.listCalendars(ownerId);
        ctx.sendJson(200, { calendars: [...own, ...grantsFor(ownerId).map(asShared)] });
        return true;
      }
      if (method === 'POST') {
        ctx.sendJson(201, { calendar: store.createCalendar(ownerId, await ctx.readJson()) });
        return true;
      }
      throw methodNotAllowed(['GET', 'POST']);
    }
    const id = decodeSegment(parts[1]);
    if (parts.length === 2) {
      if (method === 'GET') {
        if (!store.hasCalendar(ownerId, id)) {
          const grant = grantsFor(ownerId).find((g) => g.calendar.id === id);
          if (grant) {
            ctx.sendJson(200, { calendar: asShared(grant) });
            return true;
          }
        }
        ctx.sendJson(200, { calendar: store.getCalendar(ownerId, id) });
        return true;
      }
      if (method === 'PATCH') {
        ctx.sendJson(200, { calendar: store.updateCalendar(ownerId, id, await ctx.readJson()) });
        return true;
      }
      if (method === 'DELETE') {
        store.deleteCalendar(ownerId, id);
        ctx.sendRaw(204, '', {});
        return true;
      }
      throw methodNotAllowed(['GET', 'PATCH', 'DELETE']);
    }
    if (parts.length === 3 && parts[2] === 'shares') {
      if (method !== 'PUT') throw methodNotAllowed(['PUT']);
      const body = await ctx.readJson();
      ctx.sendJson(200, { calendar: store.setShares(ownerId, id, body.shares) });
      return true;
    }
    return false;
  }

  async function handleRespond(ctx: RouteContext, id: string): Promise<void> {
    const { ownerId } = ctx;
    const body = await ctx.readJson();
    let sendResponse = true;
    if (body.sendResponse !== undefined && body.sendResponse !== null) {
      if (typeof body.sendResponse !== 'boolean') throw new RouteError('INVALID_INPUT', 400, 'sendResponse must be a boolean');
      sendResponse = body.sendResponse;
    }
    const identity = identityOf(ownerId);
    const result = store.respond(ownerId, id, body, identity?.emails ?? []);
    const organizer = result.record.organizer.email.toLowerCase();
    const external = organizer.includes('@') && !selfEmails(ownerId).has(organizer);
    let replySent = false;
    if (sendResponse && external && !ctx.suppressInvites && options.sendMail) {
      try {
        const replyIcs = buildReplyIcs(result.record, {
          attendeeEmail: result.attendeeEmail,
          attendeeName: result.attendeeName ?? identity?.displayName,
          response: result.response,
          comment: result.comment,
          now: store.now(),
          occurrenceIso: result.occurrenceIso,
        });
        const label = REPLY_LABEL[result.response];
        await options.sendMail(ownerId, {
          to: [organizer],
          subject: `${label}: ${result.event.title}`,
          body: `${result.attendeeName ?? result.attendeeEmail} has ${result.response === 'declined' ? 'declined' : result.response} the invitation: ${result.event.title}${result.comment ? `\n\n${result.comment}` : ''}`,
          ics: replyIcs,
          method: 'REPLY',
          contentType: 'text/calendar; method=REPLY; charset=utf-8',
          filename: 'reply.ics',
          fromEmail: result.attendeeEmail,
        });
        replySent = true;
      } catch {
        replySent = false;
      }
    }
    ctx.sendJson(200, { event: result.event, replySent });
  }

  async function handleEvents(ctx: RouteContext, parts: string[]): Promise<boolean> {
    const { method, ownerId } = ctx;
    // Agent and API-key changes are saved without mailing anyone.
    const tell: typeof notify = ctx.suppressInvites ? () => {} : notify;
    if (parts.length === 1) {
      if (method === 'GET') {
        const filters = {
          start: optionalQuery(ctx, 'start'),
          end: optionalQuery(ctx, 'end'),
          calendarId: optionalQuery(ctx, 'calendarId') ?? null,
          q: optionalQuery(ctx, 'q') ?? null,
        };
        const grants = grantsFor(ownerId);
        const onlyShared = filters.calendarId !== null && !store.hasCalendar(ownerId, filters.calendarId) && grants.some((g) => g.calendar.id === filters.calendarId);
        const own = onlyShared ? [] : store.listEvents(ownerId, filters);
        const shared = grants.length > 0 ? store.listSharedEvents(grants, filters) : [];
        const events = shared.length === 0 ? own : [...own, ...shared].sort((a, b) => a.occurrenceStart.localeCompare(b.occurrenceStart) || a.title.localeCompare(b.title));
        ctx.sendJson(200, { events });
        return true;
      }
      if (method === 'POST') {
        const body = await ctx.readJson();
        let target = ownerId;
        const calendarId = typeof body.calendarId === 'string' && body.calendarId !== '' ? body.calendarId : undefined;
        if (calendarId !== undefined && !store.hasCalendar(ownerId, calendarId)) {
          const grant = grantsFor(ownerId).find((g) => g.calendar.id === calendarId);
          if (grant) {
            if (grant.permission !== 'edit') throw forbidden('You only have view access to this calendar');
            target = grant.ownerId;
          }
        }
        const rec = store.createEvent(target, body, organizerFor(target));
        const event = toPublicEvent(rec);
        const recipients = recipientsOf(target, rec.attendees);
        let extra: Record<string, unknown> = {};
        // A host that gates invitations takes over delivery; otherwise the notifier mails them.
        if (!ctx.onEventCreated) tell(target, 'request', rec, event, recipients);
        else if (recipients.length > 0 && selfEmails(target).has(rec.organizer.email.toLowerCase())) {
          extra = await ctx.onEventCreated({ calendarOwnerId: target, event, ics: ics([rec], 'REQUEST'), recipients });
        }
        ctx.sendJson(201, { event, ...extra });
        return true;
      }
      throw methodNotAllowed(['GET', 'POST']);
    }
    const id = decodeSegment(parts[1]);
    if (parts.length === 2) {
      if (method === 'GET') {
        ctx.sendJson(200, { event: store.getEvent(eventOwner(ownerId, id, false), id) });
        return true;
      }
      if (method === 'PATCH') {
        const actor = eventOwner(ownerId, id, true);
        const scope = parseScope(ctx);
        const body = await ctx.readJson();
        const result = store.updateEvent(actor, id, body, scope);
        const { record, previous } = result;
        if (result.truncated) {
          const head = result.truncated;
          tell(actor, 'update', head, toPublicEvent(head), recipientsOf(actor, head.attendees));
          tell(actor, 'request', record, result.event, recipientsOf(actor, record.attendees));
        } else {
          const current = recipientsOf(actor, result.event.attendees);
          tell(actor, 'update', record, result.event, current, result.occurrenceIso);
          const before =
            result.occurrenceIso !== undefined
              ? (previous.overrides[result.occurrenceIso]?.attendees ?? previous.attendees)
              : previous.attendees;
          const removed = recipientsOf(actor, before).filter((e) => !current.includes(e));
          if (removed.length > 0) {
            const cancelled = structuredClone(record);
            cancelled.status = 'cancelled';
            tell(actor, 'cancel', cancelled, result.event, removed, result.occurrenceIso);
          }
        }
        ctx.sendJson(200, { event: result.event });
        return true;
      }
      if (method === 'DELETE') {
        const actor = eventOwner(ownerId, id, true);
        const scope = parseScope(ctx);
        const result = store.deleteEvent(actor, id, scope);
        const rec = result.record;
        if (result.scope === 'following') {
          tell(actor, 'update', rec, toPublicEvent(rec), recipientsOf(actor, rec.attendees));
        } else if (result.scope === 'this' && result.occurrenceIso !== undefined) {
          tell(actor, 'cancel', rec, toPublicEvent(rec), recipientsOf(actor, rec.attendees), result.occurrenceIso);
        } else {
          tell(actor, 'cancel', rec, toPublicEvent(rec), recipientsOf(actor, rec.attendees));
        }
        ctx.sendRaw(204, '', {});
        return true;
      }
      throw methodNotAllowed(['GET', 'PATCH', 'DELETE']);
    }
    if (parts.length === 3 && parts[2] === 'respond') {
      if (method !== 'POST') throw methodNotAllowed(['POST']);
      await handleRespond(ctx, id);
      return true;
    }
    if (parts.length === 3 && parts[2] === 'ics') {
      if (method !== 'GET') throw methodNotAllowed(['GET']);
      const rec = store.getEventRecord(eventOwner(ownerId, id, false), id);
      const body = ics([rec], 'PUBLISH', occurrenceKey(id, rec));
      ctx.sendRaw(200, body, {
        'content-type': 'text/calendar; charset=utf-8',
        'content-disposition': `attachment; filename="${safeFileName(rec.title)}.ics"`,
      });
      return true;
    }
    return false;
  }

  async function handle(ctx: RouteContext): Promise<boolean> {
    if (!ctx.pathname.startsWith(PREFIX)) return false;
    const parts = ctx.pathname.slice(PREFIX.length).split('/');
    if (parts[parts.length - 1] === '') parts.pop();
    const head = parts[0];
    const { method, ownerId } = ctx;

    if (head === 'calendars') return handleCalendars(ctx, parts);
    if (head === 'events') return handleEvents(ctx, parts);
    if (parts.length !== 1) return false;

    switch (head) {
      case 'availability': {
        if (method !== 'GET') throw methodNotAllowed(['GET']);
        const result = store.availability(ownerId, {
          start: optionalQuery(ctx, 'start'),
          end: optionalQuery(ctx, 'end'),
          durationMinutes: optionalQuery(ctx, 'durationMinutes') ?? null,
          workStart: optionalQuery(ctx, 'workStart') ?? null,
          workEnd: optionalQuery(ctx, 'workEnd') ?? null,
          timeZone: optionalQuery(ctx, 'timeZone') ?? null,
        });
        ctx.sendJson(200, result);
        return true;
      }
      case 'reminders': {
        if (method !== 'GET') throw methodNotAllowed(['GET']);
        ctx.sendJson(200, { reminders: store.reminders(ownerId, optionalQuery(ctx, 'within') ?? null) });
        return true;
      }
      case 'export.ics': {
        if (method !== 'GET') throw methodNotAllowed(['GET']);
        const rawMethod = (optionalQuery(ctx, 'method') ?? 'PUBLISH').toUpperCase();
        if (!(EXPORT_METHODS as readonly string[]).includes(rawMethod)) {
          throw new RouteError('INVALID_INPUT', 400, `method must be one of: ${EXPORT_METHODS.join(', ')}`);
        }
        const calendarId = optionalQuery(ctx, 'calendarId');
        let source = ownerId;
        let calendarName: string | undefined;
        if (calendarId !== undefined) {
          const grant = store.hasCalendar(ownerId, calendarId) ? undefined : grantsFor(ownerId).find((g) => g.calendar.id === calendarId);
          if (grant) {
            source = grant.ownerId;
            calendarName = grant.calendar.name;
          } else {
            calendarName = store.getCalendar(ownerId, calendarId).name;
          }
        }
        const { records, truncated } = store.listEventRecordsLimited(source, calendarId);
        const body = buildIcs(records, {
          method: rawMethod as 'PUBLISH' | 'REQUEST',
          now: store.now(),
          calendarName: calendarName ?? 'QuantMail Calendar',
        });
        const headers: Record<string, string> = {
          'content-type': 'text/calendar; charset=utf-8',
          'content-disposition': `attachment; filename="${safeFileName(calendarName ?? 'calendar')}.ics"`,
        };
        if (truncated) headers['X-QuantMail-Truncated'] = 'true';
        ctx.sendRaw(200, body, headers);
        return true;
      }
      case 'import': {
        if (method !== 'POST') throw methodNotAllowed(['POST']);
        const body = await ctx.readJson(MAX_IMPORT_BYTES);
        if (typeof body.ics !== 'string' || body.ics.trim() === '') {
          throw new RouteError('INVALID_INPUT', 400, 'ics must be a non-empty iCalendar string');
        }
        const calendarId = typeof body.calendarId === 'string' && body.calendarId !== '' ? body.calendarId : undefined;
        const organizer = organizerFor(ownerId);
        ctx.sendJson(
          200,
          store.importEvents(ownerId, parseIcs(body.ics), calendarId, {
            ...(organizer ? { organizer } : {}),
            emails: identityOf(ownerId)?.emails ?? [],
          }),
        );
        return true;
      }
      default:
        return false;
    }
  }

  return {
    handle,
    ingestInvite(ownerId: string, icsText: string, opts: IngestInviteOptions = {}): IngestResult {
      if (typeof icsText !== 'string' || icsText.trim() === '' || icsText.length > MAX_IMPORT_BYTES) return { action: 'ignored' };
      try {
        return store.ingestParsed(ownerId, parseIcsMethod(icsText), parseIcs(icsText), {
          fromEmail: opts.fromEmail,
          toEmails: [...(opts.toEmails ?? []), ...(identityOf(ownerId)?.emails ?? [])],
        });
      } catch (error) {
        if (error instanceof RouteError) return { action: 'ignored' };
        throw error;
      }
    },
    listCalendars(ownerId: string) {
      return store.listCalendars(ownerId);
    },
    listEvents(ownerId: string, filters: { start: unknown; end: unknown; calendarId?: string | null; q?: string | null }): EventOccurrence[] {
      return store.listEvents(ownerId, filters);
    },
    createEvent(ownerId: string, body: Record<string, unknown>): CalendarEvent {
      const organizer = organizerFor(ownerId);
      const rec = store.createEvent(ownerId, body, organizer);
      return toPublicEvent(rec);
    },
    eventIcs(ownerId: string, eventId: string, method: 'REQUEST' | 'PUBLISH'): string {
      return ics([store.getEventRecord(ownerId, eventId)], method);
    },
    close(): void {
      store.close();
    },
  };
}
