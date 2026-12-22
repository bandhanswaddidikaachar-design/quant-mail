/**
 * Pure helpers for the reading pane (ThreadView): per-message expansion, message previews,
 * recipient text, per-message action routing, and the "Add to Calendar" draft/payload mapping.
 * Kept free of React and the DOM so the behavior can be unit-tested under vitest (node env).
 */
import { utcToZoned, zonedToUtc } from '@/components/calendar/cal-utils';
import type { ParsedEmailAddress } from '@/lib/api';
import { describeCalendarError, type EventInput } from '@/lib/api-calendar';

/* ------------------------------------------------------------------ */
/* Per-message expand / collapse                                       */
/* ------------------------------------------------------------------ */

export interface ExpansionState {
  threadId: string | null;
  expanded: ReadonlySet<string>;
  /** Message ids already given a default, so a refresh never undoes the reader's own choice. */
  seen: ReadonlySet<string>;
}

export const EMPTY_EXPANSION: ExpansionState = { threadId: null, expanded: new Set(), seen: new Set() };

interface ExpandableMessage {
  id: string;
  unread?: boolean;
}

/**
 * Applies the default rule (latest message and unread messages open) once per message id.
 * Switching threads starts over; a refresh of the same thread keeps what the reader opened or
 * closed, and only opens a newly arrived latest or unread message. Returns the same object when
 * nothing changed so it can be used for derived state during render.
 */
export function reconcileExpansion(
  state: ExpansionState,
  threadId: string | null,
  messages: readonly ExpandableMessage[],
): ExpansionState {
  const fresh = state.threadId !== threadId;
  const seen = fresh ? new Set<string>() : state.seen;
  const unseen = messages.filter((message) => !seen.has(message.id));
  if (!fresh && unseen.length === 0) return state;
  const expanded = new Set<string>(fresh ? [] : state.expanded);
  const nextSeen = new Set<string>(seen);
  const lastId = messages[messages.length - 1]?.id;
  for (const message of unseen) {
    nextSeen.add(message.id);
    if (message.id === lastId || message.unread) expanded.add(message.id);
  }
  return { threadId, expanded, seen: nextSeen };
}

export function toggleMessage(state: ExpansionState, id: string): ExpansionState {
  const expanded = new Set(state.expanded);
  if (expanded.has(id)) expanded.delete(id);
  else expanded.add(id);
  return { ...state, expanded };
}

export function expandAll(state: ExpansionState, messages: readonly ExpandableMessage[]): ExpansionState {
  return { ...state, expanded: new Set(messages.map((message) => message.id)) };
}

/** Closes every message except the latest one. */
export function collapseOlder(state: ExpansionState, messages: readonly ExpandableMessage[]): ExpansionState {
  const last = messages[messages.length - 1];
  return { ...state, expanded: new Set(last ? [last.id] : []) };
}

/* ------------------------------------------------------------------ */
/* Message text helpers                                                */
/* ------------------------------------------------------------------ */

function stripHtml(html: string): string {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&');
}

/** One-line plain-text preview for a collapsed message. Output is rendered as React text only. */
export function messageSnippet(message: { body?: string; htmlBody?: string }, max = 140): string {
  const source = message.body?.trim() ? message.body : message.htmlBody ? stripHtml(message.htmlBody) : '';
  const text = source.replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1)).trimEnd()}\u2026`;
}

export function formatAddress(entry: ParsedEmailAddress): string {
  const name = entry.name?.trim();
  return name && name.toLowerCase() !== entry.address.toLowerCase() ? `${name} <${entry.address}>` : entry.address;
}

/** "Alice, bob@example.com +3" for the collapsed recipients line. */
export function recipientLine(entries: readonly ParsedEmailAddress[] | undefined, max = 2): string {
  const list = (entries ?? []).filter((entry) => entry?.address);
  if (list.length === 0) return '';
  const names = list.slice(0, max).map((entry) => entry.name?.trim() || entry.address);
  const more = list.length - names.length;
  return more > 0 ? `${names.join(', ')} +${more}` : names.join(', ');
}

export function attachmentKey(messageId: string, attachmentId: string | undefined, index: number): string {
  return `${messageId}:${attachmentId || `#${index}`}`;
}

/* ------------------------------------------------------------------ */
/* Quoted history folding                                              */
/* ------------------------------------------------------------------ */

// "On <date>, <name> wrote:" in the common client languages' English form, and Outlook's header block.
const ATTRIBUTION_RE = /^\s*On\b.{0,200}\bwrote:\s*$/i;
const ORIGINAL_MESSAGE_RE = /^\s*-{2,}\s*Original Message\s*-{2,}\s*$/i;
const FORWARD_RE = /^\s*(?:-{5,}\s*Forwarded message\s*-{5,}|Begin forwarded message:?)\s*$/i;

export interface SplitText {
  /** What the sender wrote in this message. */
  fresh: string;
  /** Quoted earlier messages, shown only on request. Empty when nothing was found. */
  quoted: string;
}

/**
 * Splits a plain-text body at the start of its trailing quoted history: an "On ... wrote:" line,
 * an Outlook "Original Message"/"From:" header block, or a run of "> " lines that reaches the end.
 * Forwarded messages are never folded (they are the content). If folding would hide everything,
 * nothing is folded.
 */
export function splitQuotedText(body: string): SplitText {
  const lines = body.split(/\r?\n/);
  if (lines.some((line) => FORWARD_RE.test(line))) return { fresh: body, quoted: '' };
  let cut = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (ATTRIBUTION_RE.test(line)) { cut = i; break; }
    if (ORIGINAL_MESSAGE_RE.test(line)) { cut = i; break; }
    if (/^\s*From:\s/i.test(line) && lines.slice(i + 1, i + 5).some((next) => /^\s*(Sent|Date):\s/i.test(next ?? ''))) {
      cut = i;
      break;
    }
    if (/^\s*>/.test(line) && lines.slice(i).every((rest) => /^\s*(>|$)/.test(rest ?? ''))) { cut = i; break; }
  }
  if (cut <= 0) return { fresh: body, quoted: '' };
  const fresh = lines.slice(0, cut).join('\n').replace(/\s+$/, '');
  if (!fresh.trim()) return { fresh: body, quoted: '' };
  return { fresh, quoted: lines.slice(cut).join('\n') };
}

/** Markers of quoted history in sanitized HTML from Gmail, Apple Mail, Outlook and Thunderbird. */
const QUOTED_HTML_RE =
  /class="[^"]*\b(?:gmail_quote|moz-cite-prefix|yahoo_quoted)\b|<blockquote\b[^>]*\btype="cite"|id="(?:divRplyFwdMsg|appendonsend)"/i;

const FORWARDED_HTML_RE = /-{3,}\s*(?:&nbsp;|\s)*Forwarded message|Begin forwarded message/i;

/**
 * True when the sanitized HTML ends in quoted history that can be hidden. It is false for forwarded
 * messages (the forwarded text is the content) and when no visible text comes before the first
 * quote marker, so a body that is only a quote is never folded away.
 */
export function hasQuotedHtml(html: string): boolean {
  const marker = QUOTED_HTML_RE.exec(html);
  if (!marker) return false;
  if (FORWARDED_HTML_RE.test(html)) return false;
  const tagStart = html.lastIndexOf('<', marker.index);
  const before = html.slice(0, tagStart < 0 ? marker.index : tagStart);
  const visible = before
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/\s+/g, '');
  return visible.length > 0;
}

/**
 * Stylesheet that hides quoted history inside the sandboxed message frame. CSS only: the frame
 * runs no script, and the sanitizer keeps `class`, `id` and `type`, which these selectors read.
 */
export const HIDE_QUOTED_CSS = [
  '.gmail_quote, .gmail_extra, .yahoo_quoted, .moz-cite-prefix, blockquote[type="cite"]',
  '#divRplyFwdMsg, #divRplyFwdMsg ~ *, #appendonsend ~ *',
].join(', ') + ' { display: none !important; }';

/* ------------------------------------------------------------------ */
/* Per-message actions                                                 */
/* ------------------------------------------------------------------ */

/** The message a reply/forward acts on: the requested id, else the latest message. */
export function pickActionMessage<T extends { id: string }>(messages: readonly T[], messageId?: string): T | undefined {
  const requested = typeof messageId === 'string' && messageId ? messages.find((m) => m.id === messageId) : undefined;
  return requested ?? messages[messages.length - 1];
}

export type MessageAction = 'reply' | 'replyAll' | 'forward';

export interface ActionCapabilities {
  /** Host can open the composer for a specific message id (`onMessageAction`). */
  hasMessageAction: boolean;
  /** Existing thread-level handlers, which always act on the latest message. */
  hasReplyAll: boolean;
  hasForward: boolean;
}

export interface MessageActionRoutes {
  /** `inline` focuses the reply box under the thread, which answers the latest message. */
  reply: 'inline' | 'message' | null;
  replyAll: 'message' | 'latest' | null;
  forward: 'message' | 'latest' | null;
}

/**
 * A button is only offered when it really acts on that message. Older messages get actions only
 * when the host supports a message id; the latest message can fall back to the thread-level handlers.
 */
export function messageActionRoutes(isLatest: boolean, caps: ActionCapabilities): MessageActionRoutes {
  return {
    reply: isLatest ? 'inline' : caps.hasMessageAction ? 'message' : null,
    replyAll: caps.hasMessageAction ? 'message' : isLatest && caps.hasReplyAll ? 'latest' : null,
    forward: caps.hasMessageAction ? 'message' : isLatest && caps.hasForward ? 'latest' : null,
  };
}

/* ------------------------------------------------------------------ */
/* Add to Calendar                                                     */
/* ------------------------------------------------------------------ */

export interface DetectedEventLike {
  title: string;
  dateHint: string;
  startDate?: string;
}

export type DetectedStart =
  | { kind: 'none' }
  | { kind: 'date'; date: string }
  | { kind: 'datetime'; date: string; time: string };

export const DEFAULT_EVENT_MINUTES = 60;
export const DURATION_CHOICES = [15, 30, 45, 60, 90, 120, 180, 240] as const;
const MAX_TITLE = 255;
const DEFAULT_START_TIME = '09:00';

const START_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/i;

export function isRealDate(year: number, month: number, day: number): boolean {
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/**
 * Reads the assistant's `startDate`. A bare date means an all-day event on that calendar day (never
 * shifted by the viewer's time zone). A date-time with an offset is shown in `timeZone`; one without
 * an offset is taken as wall-clock time in `timeZone`. Anything unreadable returns `none`.
 */
export function parseDetectedStart(startDate: string | undefined, timeZone: string): DetectedStart {
  const raw = startDate?.trim();
  if (!raw) return { kind: 'none' };
  const match = START_RE.exec(raw);
  if (!match) return { kind: 'none' };
  const [, ys, mos, ds, hh, mi, ss, offset] = match;
  if (!ys || !mos || !ds || !isRealDate(Number(ys), Number(mos), Number(ds))) return { kind: 'none' };
  const date = `${ys}-${mos}-${ds}`;
  if (hh === undefined || mi === undefined) return { kind: 'date', date };
  if (Number(hh) > 23 || Number(mi) > 59 || (ss !== undefined && Number(ss) > 59)) return { kind: 'none' };
  if (offset) {
    const zone = offset.toUpperCase() === 'Z' ? 'Z' : offset.length === 5 ? `${offset.slice(0, 3)}:${offset.slice(3)}` : offset;
    const instant = Date.parse(`${date}T${hh}:${mi}:${ss ?? '00'}${zone}`);
    if (Number.isNaN(instant)) return { kind: 'none' };
    const local = utcToZoned(new Date(instant), timeZone);
    return { kind: 'datetime', date: local.date, time: local.time };
  }
  return { kind: 'datetime', date, time: `${hh}:${mi}` };
}

export interface CalendarDraft {
  title: string;
  /** YYYY-MM-DD, empty when the thread gave no usable date (the reader must choose one). */
  date: string;
  /** HH:MM wall-clock time in the viewer's zone. */
  time: string;
  allDay: boolean;
  durationMinutes: number;
}

export function calendarDraftFromDetected(event: DetectedEventLike, timeZone: string): CalendarDraft {
  const start = parseDetectedStart(event.startDate, timeZone);
  return {
    title: event.title.trim().slice(0, MAX_TITLE),
    date: start.kind === 'none' ? '' : start.date,
    time: start.kind === 'datetime' ? start.time : DEFAULT_START_TIME,
    allDay: start.kind === 'date',
    durationMinutes: DEFAULT_EVENT_MINUTES,
  };
}

export function eventDescription(input: { threadSubject: string; dateHint: string }): string {
  const subject = input.threadSubject.trim();
  const lines = [subject ? `Added from email: ${subject}` : 'Added from email'];
  const hint = input.dateHint.trim();
  if (hint) lines.push(`Date mentioned in the email: ${hint}`);
  return lines.join('\n').slice(0, 20_000);
}

export type AddOutcome = 'added' | 'idle';

/**
 * Turns the host's answer into the button state. Only a resolved `true` (the event was saved)
 * shows "Added"; cancel, `false` and any failure return the row to "Add to Calendar".
 */
export async function settleAdd(run: () => Promise<boolean>): Promise<AddOutcome> {
  try {
    return (await run()) === true ? 'added' : 'idle';
  } catch {
    return 'idle';
  }
}

export type PersistResult = { ok: true; id: string } | { ok: false; error: string };

/**
 * Saves through the Calendar API and reports success only when the server returned the stored
 * event (it must carry an id). Failures become a user-facing message instead of throwing.
 */
export async function persistCalendarEvent(
  input: EventInput,
  create: (input: EventInput) => Promise<{ id?: unknown } | null | undefined>,
): Promise<PersistResult> {
  try {
    const saved = await create(input);
    const id = saved && typeof saved.id === 'string' ? saved.id.trim() : '';
    if (!id) return { ok: false, error: 'Calendar did not confirm the event. Check Calendar before trying again.' };
    return { ok: true, id };
  } catch (cause) {
    return { ok: false, error: describeCalendarError(cause) };
  }
}

export type CalendarInputResult = { ok: true; input: EventInput } | { ok: false; error: string };

/**
 * Builds the `POST /v1/calendar/events` body from what the reader confirmed. All-day events use the
 * calendar API's convention (UTC midnight start, exclusive UTC midnight end). Timed events convert
 * the wall-clock time in `timeZone` to UTC, using the same DST rules as the Calendar editor.
 */
export function buildCalendarInput(draft: CalendarDraft, timeZone: string, description?: string): CalendarInputResult {
  const title = draft.title.trim();
  if (!title) return { ok: false, error: 'Enter a title.' };
  if (title.length > MAX_TITLE) return { ok: false, error: `Use ${MAX_TITLE} characters or fewer for the title.` };
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(draft.date);
  if (!day || !isRealDate(Number(day[1]), Number(day[2]), Number(day[3]))) {
    return { ok: false, error: 'Choose a date for the event.' };
  }
  const input: EventInput = { title, timeZone, isAllDay: draft.allDay, start: '', end: '' };
  if (draft.allDay) {
    input.start = `${draft.date}T00:00:00.000Z`;
    input.end = new Date(Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]) + 1)).toISOString();
  } else {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.time)) return { ok: false, error: 'Choose a start time.' };
    const minutes = draft.durationMinutes;
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
      return { ok: false, error: 'Choose a duration between 1 minute and 24 hours.' };
    }
    const start = zonedToUtc(draft.date, draft.time, timeZone);
    input.start = start.toISOString();
    input.end = new Date(start.getTime() + minutes * 60_000).toISOString();
  }
  const text = description?.trim();
  if (text) input.description = text.slice(0, 20_000);
  return { ok: true, input };
}
