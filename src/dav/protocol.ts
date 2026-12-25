/**
 * Shared WebDAV / CalDAV / CardDAV protocol helpers:
 *   - HTTP precondition checks (If-Match, If-None-Match per RFC 7232)
 *   - Multi-Status (207) and DAV error XML builders
 *   - PROPFIND request parser (prop / allprop / propname)
 *   - CalDAV VCALENDAR serializer (RFC 4791 §4.1: no METHOD property) and calendar-query filter
 *   - CardDAV vCard version negotiation and addressbook-query filter
 */
import { expandSeries, type CalendarColor, type CalendarEventRecord } from '../calendar-engine.js';
import { buildIcs } from '../ics.js';
import type { Contact, VcardVersion } from '../people-engine.js';
import { formatEtag } from './sync-store.js';
import {
  APPLE_NS,
  CALDAV_NS,
  CARDDAV_NS,
  CS_NS,
  DAV_NS,
  child,
  childrenOf,
  escapeXml,
  type XmlElement,
} from './xml.js';

export const DAV_CAPABILITIES = '1, 2, 3, calendar-access, addressbook';

export const CALENDAR_COLOR_HEX: Record<CalendarColor, string> = {
  blue: '#3B82F6FF',
  green: '#22C55EFF',
  orange: '#F97316FF',
  red: '#EF4444FF',
  purple: '#A855F7FF',
  teal: '#14B8A6FF',
  pink: '#EC4899FF',
  yellow: '#EAB308FF',
  gray: '#6B7280FF',
};

export interface PropName {
  ns: string;
  name: string;
  /** Optional version attribute on CARD:address-data. */
  version?: string;
}

export type PropfindRequest =
  | { kind: 'allprop'; include: PropName[] }
  | { kind: 'propname' }
  | { kind: 'prop'; props: PropName[] };

export function parsePropfind(root: XmlElement | null): PropfindRequest {
  if (!root) return { kind: 'allprop', include: [] };
  if (child(root, DAV_NS, 'propname')) return { kind: 'propname' };
  const propEl = child(root, DAV_NS, 'prop');
  if (propEl) {
    return {
      kind: 'prop',
      props: propEl.children.map((c) => ({
        ns: c.ns,
        name: c.name,
        ...(c.attrs.version ? { version: c.attrs.version } : {}),
      })),
    };
  }
  const incEl = child(root, DAV_NS, 'include');
  const include = incEl
    ? incEl.children.map((c) => ({
        ns: c.ns,
        name: c.name,
        ...(c.attrs.version ? { version: c.attrs.version } : {}),
      }))
    : [];
  return { kind: 'allprop', include };
}

export function extractRequestedProps(root: XmlElement): PropName[] {
  const propEl = child(root, DAV_NS, 'prop');
  if (!propEl) return [];
  return propEl.children.map((c) => ({
    ns: c.ns,
    name: c.name,
    ...(c.attrs.version ? { version: c.attrs.version } : {}),
  }));
}

export function propKey(ns: string, name: string): string {
  return `${ns}|${name}`;
}

export interface RenderedProp {
  /** Complete XML fragment for this property (e.g. `<D:getetag>"abc"</D:getetag>`). */
  xml: string;
}

export type PropertyResolver = (prop: PropName) => string | undefined;

export interface DavResponseEntry {
  href: string;
  /** Either a resource-level status (e.g. 404 tombstone) OR propstats. */
  status?: string;
  foundProps?: string[];
  missingProps?: PropName[];
}

function renderEmptyPropTag(prop: PropName): string {
  switch (prop.ns) {
    case DAV_NS:
      return `<D:${prop.name}/>`;
    case CALDAV_NS:
      return `<C:${prop.name}/>`;
    case CARDDAV_NS:
      return `<CARD:${prop.name}/>`;
    case CS_NS:
      return `<CS:${prop.name}/>`;
    case APPLE_NS:
      return `<A:${prop.name}/>`;
    default:
      return prop.ns
        ? `<P:${prop.name} xmlns:P="${escapeXml(prop.ns)}"/>`
        : `<${prop.name}/>`;
  }
}

export function buildPropEntry(
  href: string,
  req: PropfindRequest,
  allPropNames: PropName[],
  resolve: PropertyResolver,
): DavResponseEntry {
  if (req.kind === 'propname') {
    return { href, foundProps: allPropNames.map(renderEmptyPropTag) };
  }
  if (req.kind === 'allprop') {
    const seen = new Set<string>();
    const list: PropName[] = [];
    for (const p of [...allPropNames, ...req.include]) {
      const k = propKey(p.ns, p.name);
      if (seen.has(k)) continue;
      seen.add(k);
      list.push(p);
    }
    const found: string[] = [];
    for (const p of list) {
      const xml = resolve(p);
      if (xml !== undefined) found.push(xml);
    }
    return { href, foundProps: found };
  }
  const found: string[] = [];
  const missing: PropName[] = [];
  for (const p of req.props) {
    const xml = resolve(p);
    if (xml !== undefined) found.push(xml);
    else missing.push(p);
  }
  return { href, foundProps: found, missingProps: missing };
}

export function renderMultistatus(entries: DavResponseEntry[], syncToken?: string): string {
  const parts: string[] = [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<D:multistatus xmlns:D="${DAV_NS}" xmlns:C="${CALDAV_NS}" xmlns:CARD="${CARDDAV_NS}" xmlns:CS="${CS_NS}" xmlns:A="${APPLE_NS}">`,
  ];
  for (const entry of entries) {
    parts.push('<D:response>');
    parts.push(`<D:href>${escapeXml(entry.href)}</D:href>`);
    if (entry.status) {
      parts.push(`<D:status>${escapeXml(entry.status)}</D:status>`);
    } else {
      if (entry.foundProps && entry.foundProps.length > 0) {
        parts.push('<D:propstat><D:prop>');
        parts.push(entry.foundProps.join(''));
        parts.push('</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>');
      }
      if (entry.missingProps && entry.missingProps.length > 0) {
        parts.push('<D:propstat><D:prop>');
        parts.push(entry.missingProps.map(renderEmptyPropTag).join(''));
        parts.push('</D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>');
      }
    }
    parts.push('</D:response>');
  }
  if (syncToken !== undefined) {
    parts.push(`<D:sync-token>${escapeXml(syncToken)}</D:sync-token>`);
  }
  parts.push('</D:multistatus>');
  return parts.join('');
}

export function renderDavError(conditionXml: string): string {
  return `<?xml version="1.0" encoding="utf-8"?><D:error xmlns:D="${DAV_NS}" xmlns:C="${CALDAV_NS}" xmlns:CARD="${CARDDAV_NS}">${conditionXml}</D:error>`;
}

// ---------------------------------------------------------------------------
// HTTP Preconditions (RFC 7232) & Headers
// ---------------------------------------------------------------------------

interface ParsedEtagToken {
  weak: boolean;
  value: string;
}

function parseEtagList(header: string): '*' | ParsedEtagToken[] {
  const trimmed = header.trim();
  if (trimmed === '*') return '*';
  const out: ParsedEtagToken[] = [];
  const re = /(W\/)?"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed)) !== null) {
    out.push({ weak: Boolean(m[1]), value: m[2] ?? '' });
  }
  return out;
}

export type PreconditionOutcome = 'ok' | 'precondition-failed' | 'not-modified';

/**
 * Evaluates `If-Match` and `If-None-Match` headers against `currentEtag` (unquoted token or null if absent).
 * For writes (`isSafeMethod = false`), failed `If-None-Match` yields `precondition-failed` (412).
 * For reads (`isSafeMethod = true`), matched `If-None-Match` yields `not-modified` (304).
 */
export function evaluatePreconditions(
  ifMatchHeader: string | undefined,
  ifNoneMatchHeader: string | undefined,
  currentEtag: string | null,
  isSafeMethod: boolean,
): PreconditionOutcome {
  if (ifMatchHeader !== undefined && ifMatchHeader.trim() !== '') {
    const parsed = parseEtagList(ifMatchHeader);
    if (parsed === '*') {
      if (currentEtag === null) return 'precondition-failed';
    } else {
      const matched =
        currentEtag !== null &&
        parsed.some((t) => !t.weak && t.value === currentEtag);
      if (!matched) return 'precondition-failed';
    }
  }
  if (ifNoneMatchHeader !== undefined && ifNoneMatchHeader.trim() !== '') {
    const parsed = parseEtagList(ifNoneMatchHeader);
    if (parsed === '*') {
      if (currentEtag !== null) return isSafeMethod ? 'not-modified' : 'precondition-failed';
    } else {
      const matched =
        currentEtag !== null &&
        parsed.some((t) => t.value === currentEtag);
      if (matched) return isSafeMethod ? 'not-modified' : 'precondition-failed';
    }
  }
  return 'ok';
}

export function parseDepthHeader(raw: string | undefined, fallback: '0' | '1' = '1'): '0' | '1' | 'infinity' | 'invalid' {
  if (raw === undefined || raw.trim() === '') return fallback;
  const v = raw.trim().toLowerCase();
  if (v === '0' || v === '1' || v === 'infinity') return v;
  return 'invalid';
}

export function httpDate(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? new Date(0).toUTCString() : new Date(ms).toUTCString();
}

export function negotiateVcardVersion(acceptHeader: string | undefined, requestedPropVersion?: string): VcardVersion {
  if (requestedPropVersion) {
    if (requestedPropVersion.trim().startsWith('4')) return '4.0';
    if (requestedPropVersion.trim().startsWith('3')) return '3.0';
  }
  if (acceptHeader && /text\/vcard[^,]*;\s*version\s*=\s*"?4\.0"?/i.test(acceptHeader)) {
    return '4.0';
  }
  return '3.0';
}

// ---------------------------------------------------------------------------
// CalDAV ICS formatting & fingerprinting
// ---------------------------------------------------------------------------

/**
 * Serializes a single event record as an RFC 4791 §4.1 CalDAV calendar object resource.
 * Strips top-level `METHOD:...` because stored CalDAV calendar objects MUST NOT include METHOD.
 */
export function buildCalDavIcs(rec: CalendarEventRecord, now: Date): string {
  const raw = buildIcs([rec], { method: 'PUBLISH', now });
  return raw.replace(/\r\nMETHOD:[^\r\n]*/i, '');
}

/** Deterministic canonical state for event ETag/change detection (independent of DTSTAMP). */
export function calendarEventFingerprint(rec: CalendarEventRecord): Record<string, unknown> {
  return {
    id: rec.id,
    calendarId: rec.calendarId,
    uid: rec.uid,
    title: rec.title,
    start: rec.start,
    end: rec.end,
    timeZone: rec.timeZone,
    isAllDay: rec.isAllDay,
    location: rec.location ?? null,
    description: rec.description ?? null,
    onlineMeetingUrl: rec.onlineMeetingUrl ?? null,
    attendees: rec.attendees,
    organizer: rec.organizer,
    recurrence: rec.recurrence ?? null,
    reminderMinutes: rec.reminderMinutes,
    showAs: rec.showAs,
    categories: rec.categories,
    sensitivity: rec.sensitivity,
    status: rec.status,
    myResponse: rec.myResponse,
    sequence: rec.sequence,
    exdates: rec.exdates,
    overrides: rec.overrides,
    updatedAt: rec.updatedAt,
  };
}

/** Deterministic canonical state for contact ETag/change detection. */
export function contactFingerprint(c: Contact): Record<string, unknown> {
  return {
    id: c.id,
    displayName: c.displayName,
    givenName: c.givenName ?? null,
    surname: c.surname ?? null,
    nickname: c.nickname ?? null,
    company: c.company ?? null,
    jobTitle: c.jobTitle ?? null,
    department: c.department ?? null,
    emails: c.emails,
    phones: c.phones,
    addresses: c.addresses,
    birthday: c.birthday ?? null,
    website: c.website ?? null,
    notes: c.notes ?? null,
    categories: c.categories,
    favorite: c.favorite,
    hasPhoto: c.hasPhoto,
    updatedAt: c.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// CalDAV calendar-query filter (RFC 4791 §9.7)
// ---------------------------------------------------------------------------

/** Parses RFC 4791 UTC timestamp `YYYYMMDDTHHMMSSZ` (or ISO-8601) into epoch ms. */
export function parseCalDavTime(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const compact = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/i.exec(trimmed);
  if (compact) {
    return Date.UTC(
      Number(compact[1]),
      Number(compact[2]) - 1,
      Number(compact[3]),
      Number(compact[4]),
      Number(compact[5]),
      Number(compact[6]),
    );
  }
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? null : ms;
}

function overlapsRange(startMs: number, endMs: number, rangeStart: number, rangeEnd: number): boolean {
  if (endMs <= startMs) return startMs >= rangeStart && startMs < rangeEnd;
  return startMs < rangeEnd && endMs > rangeStart;
}

function eventOverlapsTimeRange(rec: CalendarEventRecord, rangeStart: number, rangeEnd: number): boolean {
  const startMs = Date.parse(rec.start);
  const endMs = Date.parse(rec.end);
  if (!rec.recurrence) {
    return overlapsRange(startMs, endMs, rangeStart, rangeEnd);
  }
  const ex = new Set(rec.exdates);
  const duration = Math.max(0, endMs - startMs);

  // Check overrides directly first.
  for (const [key, ov] of Object.entries(rec.overrides)) {
    if (ex.has(key)) continue;
    const origMs = Date.parse(key);
    const s = ov.start ? Date.parse(ov.start) : origMs;
    const e = ov.end ? Date.parse(ov.end) : origMs + duration;
    if (overlapsRange(s, e, rangeStart, rangeEnd)) return true;
  }

  if (!Number.isFinite(rangeStart) && !Number.isFinite(rangeEnd)) return true;
  if (!Number.isFinite(rangeStart)) {
    // Any occurrence before rangeEnd -> master start (or first non-excluded occurrence) before rangeEnd.
    return startMs < rangeEnd;
  }
  const effectiveEnd = Number.isFinite(rangeEnd)
    ? rangeEnd
    : Math.max(rangeStart, startMs) + 10 * 366 * 86_400_000;
  const starts = expandSeries(rec, rangeStart, effectiveEnd);
  for (const ms of starts) {
    const key = new Date(ms).toISOString();
    if (ex.has(key) || rec.overrides[key]) continue;
    if (overlapsRange(ms, ms + duration, rangeStart, rangeEnd)) return true;
  }
  if (!Number.isFinite(rangeEnd) && !rec.recurrence.until && rec.recurrence.count === undefined) {
    return true;
  }
  return false;
}

function textMatches(
  haystacks: string[],
  needle: string,
  collation: string | undefined,
  matchType: string | undefined,
  negate: boolean,
): boolean {
  const ci = !collation || collation.toLowerCase() !== 'i;octet';
  const target = ci ? needle.toLowerCase() : needle;
  const mode = (matchType ?? 'contains').toLowerCase();
  const hit = haystacks.some((h) => {
    const val = ci ? h.toLowerCase() : h;
    switch (mode) {
      case 'equals':
        return val === target;
      case 'starts-with':
        return val.startsWith(target);
      case 'ends-with':
        return val.endsWith(target);
      default:
        return val.includes(target);
    }
  });
  return negate ? !hit : hit;
}

function eventPropValues(rec: CalendarEventRecord, propName: string): string[] {
  switch (propName.toUpperCase()) {
    case 'UID':
      return [rec.uid];
    case 'SUMMARY':
      return rec.title ? [rec.title] : [];
    case 'LOCATION':
      return rec.location ? [rec.location] : [];
    case 'DESCRIPTION':
      return rec.description ? [rec.description] : [];
    case 'URL':
      return rec.onlineMeetingUrl ? [rec.onlineMeetingUrl] : [];
    case 'STATUS':
      return [rec.status === 'cancelled' ? 'CANCELLED' : 'CONFIRMED'];
    case 'CLASS':
      return [rec.sensitivity === 'private' ? 'PRIVATE' : 'PUBLIC'];
    case 'TRANSP':
      return [rec.showAs === 'free' ? 'TRANSPARENT' : 'OPAQUE'];
    case 'CATEGORIES':
      return rec.categories;
    case 'ORGANIZER':
      return rec.organizer.email ? [`mailto:${rec.organizer.email}`, rec.organizer.email] : [];
    case 'ATTENDEE':
      return rec.attendees.flatMap((a) => [`mailto:${a.email}`, a.email]);
    default:
      return [];
  }
}

function matchesEventPropFilter(rec: CalendarEventRecord, pf: XmlElement): boolean {
  const name = (pf.attrs.name ?? '').toUpperCase();
  const values = eventPropValues(rec, name);
  if (child(pf, CALDAV_NS, 'is-not-defined')) return values.length === 0;
  if (values.length === 0) return false;
  const tm = child(pf, CALDAV_NS, 'text-match');
  if (tm) {
    const negate = (tm.attrs['negate-condition'] ?? 'no').toLowerCase() === 'yes';
    if (!textMatches(values, tm.text, tm.attrs.collation, 'contains', negate)) return false;
  }
  return true;
}

/** Evaluates a CalDAV `<C:filter>` element against one stored event record. */
export function matchesCalendarFilter(rec: CalendarEventRecord, filterEl: XmlElement | undefined): boolean {
  if (!filterEl) return true;
  const vcalFilters = childrenOf(filterEl, CALDAV_NS, 'comp-filter');
  for (const cf of vcalFilters) {
    const comp = (cf.attrs.name ?? '').toUpperCase();
    if (comp !== 'VCALENDAR') continue;
    if (child(cf, CALDAV_NS, 'is-not-defined')) return false;
    const subFilters = childrenOf(cf, CALDAV_NS, 'comp-filter');
    for (const sub of subFilters) {
      const subName = (sub.attrs.name ?? '').toUpperCase();
      const isNotDefined = Boolean(child(sub, CALDAV_NS, 'is-not-defined'));
      if (subName !== 'VEVENT') {
        // We only store VEVENTs; requiring VTODO/VJOURNAL fails unless is-not-defined is set.
        if (!isNotDefined) return false;
        continue;
      }
      if (isNotDefined) return false;
      const tr = child(sub, CALDAV_NS, 'time-range');
      if (tr) {
        const start = tr.attrs.start ? parseCalDavTime(tr.attrs.start) : -Infinity;
        const end = tr.attrs.end ? parseCalDavTime(tr.attrs.end) : Infinity;
        if (start === null || end === null) return false;
        if (!eventOverlapsTimeRange(rec, start, end)) return false;
      }
      for (const pf of childrenOf(sub, CALDAV_NS, 'prop-filter')) {
        if (!matchesEventPropFilter(rec, pf)) return false;
      }
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// CardDAV addressbook-query filter (RFC 6352 §10.5)
// ---------------------------------------------------------------------------

function contactPropValues(c: Contact, uid: string, propName: string): string[] {
  switch (propName.toUpperCase()) {
    case 'FN':
      return c.displayName ? [c.displayName] : [];
    case 'N':
      return [c.surname ?? '', c.givenName ?? ''].some(Boolean)
        ? [`${c.surname ?? ''};${c.givenName ?? ''};;;`]
        : [];
    case 'NICKNAME':
      return c.nickname ? [c.nickname] : [];
    case 'ORG':
      return c.company || c.department ? [`${c.company ?? ''};${c.department ?? ''}`] : [];
    case 'TITLE':
      return c.jobTitle ? [c.jobTitle] : [];
    case 'EMAIL':
      return c.emails.map((e) => e.address);
    case 'TEL':
      return c.phones.map((p) => p.number);
    case 'ADR':
      return c.addresses.map(
        (a) => `;;${a.street ?? ''};${a.city ?? ''};${a.region ?? ''};${a.postalCode ?? ''};${a.country ?? ''}`,
      );
    case 'BDAY':
      return c.birthday ? [c.birthday, c.birthday.replace(/-/g, '')] : [];
    case 'URL':
      return c.website ? [c.website] : [];
    case 'NOTE':
      return c.notes ? [c.notes] : [];
    case 'CATEGORIES':
      return c.categories;
    case 'UID':
      return [uid, `urn:uuid:${uid}`];
    default:
      return [];
  }
}

function matchesContactPropFilter(c: Contact, uid: string, pf: XmlElement): boolean {
  const name = (pf.attrs.name ?? '').toUpperCase();
  const values = contactPropValues(c, uid, name);
  if (child(pf, CARDDAV_NS, 'is-not-defined')) return values.length === 0;
  if (values.length === 0) return false;
  const textMatchesEls = childrenOf(pf, CARDDAV_NS, 'text-match');
  if (textMatchesEls.length === 0) return true;
  const testAll = (pf.attrs.test ?? 'anyof').toLowerCase() === 'allof';
  const check = (tm: XmlElement): boolean => {
    const negate = (tm.attrs['negate-condition'] ?? 'no').toLowerCase() === 'yes';
    return textMatches(values, tm.text, tm.attrs.collation, tm.attrs['match-type'], negate);
  };
  return testAll ? textMatchesEls.every(check) : textMatchesEls.some(check);
}

/** Evaluates a CardDAV `<CARD:filter>` element against one contact. */
export function matchesAddressbookFilter(c: Contact, uid: string, filterEl: XmlElement | undefined): boolean {
  if (!filterEl) return true;
  const propFilters = childrenOf(filterEl, CARDDAV_NS, 'prop-filter');
  if (propFilters.length === 0) return true;
  const testAll = (filterEl.attrs.test ?? 'anyof').toLowerCase() === 'allof';
  return testAll
    ? propFilters.every((pf) => matchesContactPropFilter(c, uid, pf))
    : propFilters.some((pf) => matchesContactPropFilter(c, uid, pf));
}

export function extractLimit(root: XmlElement, ns: string): number | null {
  const limitEl = child(root, ns, 'limit') ?? child(root, DAV_NS, 'limit');
  if (!limitEl) return null;
  const nEl = child(limitEl, ns, 'nresults') ?? child(limitEl, DAV_NS, 'nresults');
  if (!nEl) return null;
  const n = Number.parseInt(nEl.text.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function formatEtagXml(etag: string): string {
  return `<D:getetag>${escapeXml(formatEtag(etag))}</D:getetag>`;
}

export const PRIVILEGE_ALL_XML =
  '<D:current-user-privilege-set>' +
  '<D:privilege><D:all/></D:privilege>' +
  '<D:privilege><D:read/></D:privilege>' +
  '<D:privilege><D:write/></D:privilege>' +
  '<D:privilege><D:write-content/></D:privilege>' +
  '<D:privilege><D:write-properties/></D:privilege>' +
  '<D:privilege><D:bind/></D:privilege>' +
  '<D:privilege><D:unbind/></D:privilege>' +
  '</D:current-user-privilege-set>';
