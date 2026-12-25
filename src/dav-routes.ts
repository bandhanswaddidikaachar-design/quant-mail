/**
 * CalDAV (RFC 4791) and CardDAV (RFC 6352) HTTP route layer for quant-mail.
 *
 * Mounts on top of CalendarStore, ics.ts and PeopleStore using quant-mail's owner model
 * and HTTP Basic app-password authentication. Supports Apple Calendar/Contacts, Thunderbird
 * and DAVx5 discovery (/.well-known/caldav, /.well-known/carddav), PROPFIND, PROPPATCH,
 * REPORT (calendar-query, calendar-multiget, addressbook-query, addressbook-multiget,
 * sync-collection per RFC 6578), GET/HEAD/PUT/DELETE with strong ETags and If-Match.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  CalendarStore,
  type Calendar,
  type CalendarEventRecord,
} from './calendar-engine.js';
import { parseIcs } from './ics.js';
import {
  PeopleStore,
  contactToVcardVersion,
  parseVcard4,
  type Contact,
  type VcardVersion,
} from './people-engine.js';
import { RouteError } from './route-context.js';
import {
  DavAuthRateLimiter,
  isRequestTls,
  parseBasicAuthHeader,
  type DavAuthenticatedUser,
  type DavAuthenticator,
  type DavRateLimitOptions,
} from './dav/auth.js';
import {
  CALENDAR_COLOR_HEX,
  DAV_CAPABILITIES,
  PRIVILEGE_ALL_XML,
  buildCalDavIcs,
  buildPropEntry,
  calendarEventFingerprint,
  contactFingerprint,
  evaluatePreconditions,
  extractLimit,
  extractRequestedProps,
  formatEtagXml,
  httpDate,
  matchesAddressbookFilter,
  matchesCalendarFilter,
  negotiateVcardVersion,
  parseDepthHeader,
  parsePropfind,
  renderDavError,
  renderMultistatus,
  type DavResponseEntry,
  type PropName,
  type PropfindRequest,
} from './dav/protocol.js';
import {
  DavSyncStore,
  computeFingerprint,
  formatCtag,
  formatEtag,
  formatSyncToken,
  parseSyncToken,
  sanitizeResourceName,
  type DavItemRow,
  type LiveEntitySnapshot,
} from './dav/sync-store.js';
import {
  APPLE_NS,
  CALDAV_NS,
  CARDDAV_NS,
  CS_NS,
  DAV_NS,
  XmlError,
  child,
  childrenOf,
  escapeXml,
  parseXml,
  type XmlElement,
} from './dav/xml.js';

export {
  createAppPasswordAuthenticator,
  type AppPasswordAuthOptions,
  type AppPasswordOwnerInfo,
  type DavAuthenticatedUser,
  type DavAuthenticator,
  type DavRateLimitOptions,
} from './dav/auth.js';

export interface DavRoutesOptions {
  /** Existing CalendarStore (tests) or SQLite file path (server.ts). */
  calendar?: CalendarStore;
  calendarDbPath?: string;
  /** Existing PeopleStore (tests) or SQLite file path (server.ts). */
  people?: PeopleStore;
  peopleDbPath?: string;
  /** SQLite path for DAV sync tokens, tombstones and resource mappings (default ':memory:'). */
  davDbPath?: string;
  /** Verifies HTTP Basic credentials (email/handle + app password). */
  authenticate: DavAuthenticator;
  /** Reject plaintext HTTP requests for Basic Auth when true (default false). */
  requireTls?: boolean;
  /** Trust X-Forwarded-Proto and X-Forwarded-For from a reverse proxy (default false). */
  trustProxy?: boolean;
  /** Sliding-window rate limiter for failed DAV auth attempts. */
  rateLimit?: DavRateLimitOptions;
  /** Optional clock override for deterministic tests. */
  now?: () => Date;
}

export interface DavRoutes {
  /**
   * Handles /.well-known/caldav, /.well-known/carddav, /dav and /dav/*.
   * Must run before /v1 bearer auth middleware because DAV uses HTTP Basic app passwords.
   * Returns true if handled; leaves `res` untouched when returning false.
   */
  handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean>;
  close(): void;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const ADDRESSBOOK_ID = 'default';
const ADDRESSBOOK_COL_KEY = `ab:${ADDRESSBOOK_ID}`;
const BASE_HEADERS: Record<string, string> = {
  dav: DAV_CAPABILITIES,
  'x-content-type-options': 'nosniff',
  'cache-control': 'private, no-store',
};

const WWW_AUTH_BASIC = 'Basic realm="QuantMail DAV", charset="UTF-8"';

export function isDavPath(pathname: string): boolean {
  return (
    pathname === '/.well-known/caldav' ||
    pathname === '/.well-known/carddav' ||
    pathname === '/dav' ||
    pathname.startsWith('/dav/')
  );
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  if (raw === undefined) return undefined;
  return Array.isArray(raw) ? raw.join(', ') : raw;
}

function clientIpOf(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = headerValue(req, 'x-forwarded-for');
    const first = xff?.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

function sendDav(
  res: ServerResponse,
  status: number,
  body: Buffer | string,
  extraHeaders: Record<string, string> = {},
  headOnly = false,
): void {
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  const headers: Record<string, string> = {
    ...BASE_HEADERS,
    ...extraHeaders,
  };
  if (status !== 204 && status !== 304) {
    headers['content-length'] = String(buf.length);
  }
  res.writeHead(status, headers);
  if (headOnly || status === 204 || status === 304) res.end();
  else res.end(buf);
}

function sendXml(res: ServerResponse, status: number, xml: string, extraHeaders: Record<string, string> = {}): void {
  sendDav(res, status, xml, { 'content-type': 'application/xml; charset=utf-8', ...extraHeaders });
}

function readRequestBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        reject(new RouteError('PAYLOAD_TOO_LARGE', 413, 'DAV request body too large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function decodePathSegment(raw: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (
    decoded === '' ||
    decoded === '.' ||
    decoded === '..' ||
    decoded.includes('/') ||
    decoded.includes('\\') ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(decoded)
  ) {
    return null;
  }
  return decoded;
}

function encodeSeg(value: string): string {
  return encodeURIComponent(value);
}

function principalHref(ownerId: string): string {
  return `/dav/principals/${encodeSeg(ownerId)}/`;
}

function calendarHomeHref(ownerId: string): string {
  return `/dav/calendars/${encodeSeg(ownerId)}/`;
}

function calendarHref(ownerId: string, calendarId: string): string {
  return `/dav/calendars/${encodeSeg(ownerId)}/${encodeSeg(calendarId)}/`;
}

function calendarItemHref(ownerId: string, calendarId: string, resourceName: string): string {
  return `/dav/calendars/${encodeSeg(ownerId)}/${encodeSeg(calendarId)}/${encodeSeg(resourceName)}`;
}

function addressbookHomeHref(ownerId: string): string {
  return `/dav/addressbooks/${encodeSeg(ownerId)}/`;
}

function addressbookHref(ownerId: string): string {
  return `/dav/addressbooks/${encodeSeg(ownerId)}/${ADDRESSBOOK_ID}/`;
}

function addressbookItemHref(ownerId: string, resourceName: string): string {
  return `/dav/addressbooks/${encodeSeg(ownerId)}/${ADDRESSBOOK_ID}/${encodeSeg(resourceName)}`;
}

function calCollectionKey(calendarId: string): string {
  return `cal:${calendarId}`;
}

/** Extracts pathname segments from a relative or absolute `<D:href>` value. */
function parseHrefSegments(rawHref: string): string[] | null {
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  let pathname = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      pathname = new URL(trimmed).pathname;
    } catch {
      return null;
    }
  }
  const parts = pathname.split('/').filter(Boolean);
  const decoded: string[] = [];
  for (const part of parts) {
    const seg = decodePathSegment(part);
    if (seg === null) return null;
    decoded.push(seg);
  }
  return decoded;
}

function allContactsOf(people: PeopleStore, ownerId: string): Contact[] {
  const out: Contact[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const res = people.list(ownerId, { limit: 200, ...(cursor ? { cursor } : {}) });
    out.push(...res.contacts);
    if (!res.nextCursor) break;
    cursor = res.nextCursor;
  }
  return out;
}

export function createDavRoutes(options: DavRoutesOptions): DavRoutes {
  const ownsCalendar = !options.calendar;
  const ownsPeople = !options.people;
  const nowFn = options.now ?? (() => new Date());
  const calendar =
    options.calendar ??
    new CalendarStore({
      dbPath: options.calendarDbPath ?? ':memory:',
      now: nowFn,
    });
  const people =
    options.people ??
    new PeopleStore({
      dbPath: options.peopleDbPath ?? ':memory:',
      now: nowFn,
    });
  const syncStore = new DavSyncStore(options.davDbPath ?? ':memory:');
  const rateLimiter = new DavAuthRateLimiter({
    ...options.rateLimit,
    ...(options.now ? { now: () => nowFn().getTime() } : {}),
  });
  const requireTls = options.requireTls ?? false;
  const trustProxy = options.trustProxy ?? false;

  // ---- Reconciliation helpers ---------------------------------------------

  function reconcileCalendar(
    ownerId: string,
    calendarId: string,
  ): { rev: number; items: DavItemRow[]; recordsById: Map<string, CalendarEventRecord> } {
    const records = calendar.listEventRecords(ownerId, calendarId);
    const recordsById = new Map<string, CalendarEventRecord>();
    const live: LiveEntitySnapshot[] = records.map((rec) => {
      recordsById.set(rec.id, rec);
      return {
        entityId: rec.id,
        uid: rec.uid,
        defaultResourceName: sanitizeResourceName(rec.uid, '.ics'),
        fingerprint: computeFingerprint(calendarEventFingerprint(rec)),
        updatedAt: rec.updatedAt,
      };
    });
    const { rev, items } = syncStore.reconcile(ownerId, calCollectionKey(calendarId), live);
    return { rev, items, recordsById };
  }

  function reconcileAddressbook(ownerId: string): {
    rev: number;
    items: DavItemRow[];
    contactsById: Map<string, Contact>;
  } {
    const contacts = allContactsOf(people, ownerId);
    const contactsById = new Map<string, Contact>();
    const live: LiveEntitySnapshot[] = contacts.map((c) => {
      contactsById.set(c.id, c);
      return {
        entityId: c.id,
        defaultResourceName: sanitizeResourceName(c.id, '.vcf'),
        fingerprint: computeFingerprint(contactFingerprint(c)),
        updatedAt: c.updatedAt,
      };
    });
    const { rev, items } = syncStore.reconcile(ownerId, ADDRESSBOOK_COL_KEY, live);
    return { rev, items, contactsById };
  }

  // ---- Property builders --------------------------------------------------

  function rootProps(auth: DavAuthenticatedUser, req: PropfindRequest): DavResponseEntry {
    const pHref = principalHref(auth.ownerId);
    const all: PropName[] = [
      { ns: DAV_NS, name: 'resourcetype' },
      { ns: DAV_NS, name: 'displayname' },
      { ns: DAV_NS, name: 'current-user-principal' },
      { ns: DAV_NS, name: 'principal-URL' },
      { ns: DAV_NS, name: 'current-user-privilege-set' },
    ];
    return buildPropEntry('/dav/', req, all, (p) => {
      if (p.ns !== DAV_NS) return undefined;
      switch (p.name) {
        case 'resourcetype':
          return '<D:resourcetype><D:collection/></D:resourcetype>';
        case 'displayname':
          return '<D:displayname>QuantMail DAV</D:displayname>';
        case 'current-user-principal':
          return `<D:current-user-principal><D:href>${escapeXml(pHref)}</D:href></D:current-user-principal>`;
        case 'principal-URL':
          return `<D:principal-URL><D:href>${escapeXml(pHref)}</D:href></D:principal-URL>`;
        case 'current-user-privilege-set':
          return PRIVILEGE_ALL_XML;
        default:
          return undefined;
      }
    });
  }

  function principalProps(auth: DavAuthenticatedUser, req: PropfindRequest): DavResponseEntry {
    const pHref = principalHref(auth.ownerId);
    const calHome = calendarHomeHref(auth.ownerId);
    const abHome = addressbookHomeHref(auth.ownerId);
    const addresses = [...new Set([auth.email, ...(auth.aliases ?? [])].filter((e) => e.includes('@')))];
    const all: PropName[] = [
      { ns: DAV_NS, name: 'resourcetype' },
      { ns: DAV_NS, name: 'displayname' },
      { ns: DAV_NS, name: 'current-user-principal' },
      { ns: DAV_NS, name: 'principal-URL' },
      { ns: DAV_NS, name: 'current-user-privilege-set' },
      { ns: CALDAV_NS, name: 'calendar-home-set' },
      { ns: CALDAV_NS, name: 'calendar-user-address-set' },
      { ns: CARDDAV_NS, name: 'addressbook-home-set' },
    ];
    return buildPropEntry(pHref, req, all, (p) => {
      if (p.ns === DAV_NS) {
        switch (p.name) {
          case 'resourcetype':
            return '<D:resourcetype><D:principal/></D:resourcetype>';
          case 'displayname':
            return `<D:displayname>${escapeXml(auth.displayName || auth.email)}</D:displayname>`;
          case 'current-user-principal':
            return `<D:current-user-principal><D:href>${escapeXml(pHref)}</D:href></D:current-user-principal>`;
          case 'principal-URL':
            return `<D:principal-URL><D:href>${escapeXml(pHref)}</D:href></D:principal-URL>`;
          case 'current-user-privilege-set':
            return PRIVILEGE_ALL_XML;
          default:
            return undefined;
        }
      }
      if (p.ns === CALDAV_NS) {
        if (p.name === 'calendar-home-set') {
          return `<C:calendar-home-set><D:href>${escapeXml(calHome)}</D:href></C:calendar-home-set>`;
        }
        if (p.name === 'calendar-user-address-set') {
          const hrefs = addresses.map((e) => `<D:href>mailto:${escapeXml(e)}</D:href>`).join('');
          return `<C:calendar-user-address-set>${hrefs}</C:calendar-user-address-set>`;
        }
      }
      if (p.ns === CARDDAV_NS && p.name === 'addressbook-home-set') {
        return `<CARD:addressbook-home-set><D:href>${escapeXml(abHome)}</D:href></CARD:addressbook-home-set>`;
      }
      return undefined;
    });
  }

  function calendarHomeProps(auth: DavAuthenticatedUser, req: PropfindRequest): DavResponseEntry {
    const pHref = principalHref(auth.ownerId);
    const all: PropName[] = [
      { ns: DAV_NS, name: 'resourcetype' },
      { ns: DAV_NS, name: 'displayname' },
      { ns: DAV_NS, name: 'current-user-principal' },
      { ns: DAV_NS, name: 'current-user-privilege-set' },
    ];
    return buildPropEntry(calendarHomeHref(auth.ownerId), req, all, (p) => {
      if (p.ns !== DAV_NS) return undefined;
      switch (p.name) {
        case 'resourcetype':
          return '<D:resourcetype><D:collection/></D:resourcetype>';
        case 'displayname':
          return '<D:displayname>Calendars</D:displayname>';
        case 'current-user-principal':
          return `<D:current-user-principal><D:href>${escapeXml(pHref)}</D:href></D:current-user-principal>`;
        case 'current-user-privilege-set':
          return PRIVILEGE_ALL_XML;
        default:
          return undefined;
      }
    });
  }

  function calendarCollectionProps(
    auth: DavAuthenticatedUser,
    cal: Calendar,
    rev: number,
    req: PropfindRequest,
  ): DavResponseEntry {
    const colKey = calCollectionKey(cal.id);
    const ctag = formatCtag(colKey, rev);
    const token = formatSyncToken(colKey, rev);
    const pHref = principalHref(auth.ownerId);
    const all: PropName[] = [
      { ns: DAV_NS, name: 'resourcetype' },
      { ns: DAV_NS, name: 'displayname' },
      { ns: DAV_NS, name: 'current-user-principal' },
      { ns: DAV_NS, name: 'current-user-privilege-set' },
      { ns: DAV_NS, name: 'getetag' },
      { ns: DAV_NS, name: 'sync-token' },
      { ns: DAV_NS, name: 'supported-report-set' },
      { ns: CS_NS, name: 'getctag' },
      { ns: APPLE_NS, name: 'calendar-color' },
      { ns: CALDAV_NS, name: 'supported-calendar-component-set' },
      { ns: CALDAV_NS, name: 'supported-calendar-data' },
    ];
    return buildPropEntry(calendarHref(auth.ownerId, cal.id), req, all, (p) => {
      if (p.ns === DAV_NS) {
        switch (p.name) {
          case 'resourcetype':
            return '<D:resourcetype><D:collection/><C:calendar/></D:resourcetype>';
          case 'displayname':
            return `<D:displayname>${escapeXml(cal.name)}</D:displayname>`;
          case 'current-user-principal':
            return `<D:current-user-principal><D:href>${escapeXml(pHref)}</D:href></D:current-user-principal>`;
          case 'current-user-privilege-set':
            return PRIVILEGE_ALL_XML;
          case 'getetag':
            return formatEtagXml(ctag);
          case 'sync-token':
            return `<D:sync-token>${escapeXml(token)}</D:sync-token>`;
          case 'supported-report-set':
            return (
              '<D:supported-report-set>' +
              '<D:supported-report><D:report><C:calendar-query/></D:report></D:supported-report>' +
              '<D:supported-report><D:report><C:calendar-multiget/></D:report></D:supported-report>' +
              '<D:supported-report><D:report><D:sync-collection/></D:report></D:supported-report>' +
              '</D:supported-report-set>'
            );
          default:
            return undefined;
        }
      }
      if (p.ns === CS_NS && p.name === 'getctag') {
        return `<CS:getctag>${escapeXml(ctag)}</CS:getctag>`;
      }
      if (p.ns === APPLE_NS && p.name === 'calendar-color') {
        return `<A:calendar-color>${escapeXml(CALENDAR_COLOR_HEX[cal.color] ?? '#3B82F6FF')}</A:calendar-color>`;
      }
      if (p.ns === CALDAV_NS) {
        if (p.name === 'supported-calendar-component-set') {
          return '<C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>';
        }
        if (p.name === 'supported-calendar-data') {
          return '<C:supported-calendar-data><C:calendar-data content-type="text/calendar" version="2.0"/></C:supported-calendar-data>';
        }
      }
      return undefined;
    });
  }

  function calendarItemProps(
    ownerId: string,
    calendarId: string,
    item: DavItemRow,
    rec: CalendarEventRecord,
    req: PropfindRequest,
  ): DavResponseEntry {
    let cachedIcs: string | null = null;
    const getIcs = (): string => {
      if (cachedIcs === null) cachedIcs = buildCalDavIcs(rec, nowFn());
      return cachedIcs;
    };
    const all: PropName[] = [
      { ns: DAV_NS, name: 'resourcetype' },
      { ns: DAV_NS, name: 'getetag' },
      { ns: DAV_NS, name: 'getcontenttype' },
      { ns: DAV_NS, name: 'getcontentlength' },
      { ns: DAV_NS, name: 'getlastmodified' },
    ];
    return buildPropEntry(calendarItemHref(ownerId, calendarId, item.resourceName), req, all, (p) => {
      if (p.ns === DAV_NS) {
        switch (p.name) {
          case 'resourcetype':
            return '<D:resourcetype/>';
          case 'getetag':
            return formatEtagXml(item.etag);
          case 'getcontenttype':
            return '<D:getcontenttype>text/calendar; charset=utf-8; component=vevent</D:getcontenttype>';
          case 'getcontentlength':
            return `<D:getcontentlength>${Buffer.byteLength(getIcs(), 'utf8')}</D:getcontentlength>`;
          case 'getlastmodified':
            return `<D:getlastmodified>${escapeXml(httpDate(rec.updatedAt))}</D:getlastmodified>`;
          default:
            return undefined;
        }
      }
      if (p.ns === CALDAV_NS && p.name === 'calendar-data') {
        return `<C:calendar-data>${escapeXml(getIcs())}</C:calendar-data>`;
      }
      return undefined;
    });
  }

  function addressbookHomeProps(auth: DavAuthenticatedUser, req: PropfindRequest): DavResponseEntry {
    const pHref = principalHref(auth.ownerId);
    const all: PropName[] = [
      { ns: DAV_NS, name: 'resourcetype' },
      { ns: DAV_NS, name: 'displayname' },
      { ns: DAV_NS, name: 'current-user-principal' },
      { ns: DAV_NS, name: 'current-user-privilege-set' },
    ];
    return buildPropEntry(addressbookHomeHref(auth.ownerId), req, all, (p) => {
      if (p.ns !== DAV_NS) return undefined;
      switch (p.name) {
        case 'resourcetype':
          return '<D:resourcetype><D:collection/></D:resourcetype>';
        case 'displayname':
          return '<D:displayname>Address Books</D:displayname>';
        case 'current-user-principal':
          return `<D:current-user-principal><D:href>${escapeXml(pHref)}</D:href></D:current-user-principal>`;
        case 'current-user-privilege-set':
          return PRIVILEGE_ALL_XML;
        default:
          return undefined;
      }
    });
  }

  function addressbookCollectionProps(
    auth: DavAuthenticatedUser,
    rev: number,
    req: PropfindRequest,
  ): DavResponseEntry {
    const ctag = formatCtag(ADDRESSBOOK_COL_KEY, rev);
    const token = formatSyncToken(ADDRESSBOOK_COL_KEY, rev);
    const pHref = principalHref(auth.ownerId);
    const all: PropName[] = [
      { ns: DAV_NS, name: 'resourcetype' },
      { ns: DAV_NS, name: 'displayname' },
      { ns: DAV_NS, name: 'current-user-principal' },
      { ns: DAV_NS, name: 'current-user-privilege-set' },
      { ns: DAV_NS, name: 'getetag' },
      { ns: DAV_NS, name: 'sync-token' },
      { ns: DAV_NS, name: 'supported-report-set' },
      { ns: CS_NS, name: 'getctag' },
      { ns: CARDDAV_NS, name: 'supported-address-data' },
    ];
    return buildPropEntry(addressbookHref(auth.ownerId), req, all, (p) => {
      if (p.ns === DAV_NS) {
        switch (p.name) {
          case 'resourcetype':
            return '<D:resourcetype><D:collection/><CARD:addressbook/></D:resourcetype>';
          case 'displayname':
            return '<D:displayname>Contacts</D:displayname>';
          case 'current-user-principal':
            return `<D:current-user-principal><D:href>${escapeXml(pHref)}</D:href></D:current-user-principal>`;
          case 'current-user-privilege-set':
            return PRIVILEGE_ALL_XML;
          case 'getetag':
            return formatEtagXml(ctag);
          case 'sync-token':
            return `<D:sync-token>${escapeXml(token)}</D:sync-token>`;
          case 'supported-report-set':
            return (
              '<D:supported-report-set>' +
              '<D:supported-report><D:report><CARD:addressbook-query/></D:report></D:supported-report>' +
              '<D:supported-report><D:report><CARD:addressbook-multiget/></D:report></D:supported-report>' +
              '<D:supported-report><D:report><D:sync-collection/></D:report></D:supported-report>' +
              '</D:supported-report-set>'
            );
          default:
            return undefined;
        }
      }
      if (p.ns === CS_NS && p.name === 'getctag') {
        return `<CS:getctag>${escapeXml(ctag)}</CS:getctag>`;
      }
      if (p.ns === CARDDAV_NS && p.name === 'supported-address-data') {
        return (
          '<CARD:supported-address-data>' +
          '<CARD:address-data-type content-type="text/vcard" version="3.0"/>' +
          '<CARD:address-data-type content-type="text/vcard" version="4.0"/>' +
          '</CARD:supported-address-data>'
        );
      }
      return undefined;
    });
  }

  function addressbookItemProps(
    ownerId: string,
    item: DavItemRow,
    contact: Contact,
    req: PropfindRequest,
    acceptHeader: string | undefined,
  ): DavResponseEntry {
    const cache = new Map<VcardVersion, string>();
    const getVcard = (version: VcardVersion): string => {
      let v = cache.get(version);
      if (v === undefined) {
        v = contactToVcardVersion(contact, version, item.uid);
        cache.set(version, v);
      }
      return v;
    };
    const defaultVersion = negotiateVcardVersion(acceptHeader);
    const all: PropName[] = [
      { ns: DAV_NS, name: 'resourcetype' },
      { ns: DAV_NS, name: 'getetag' },
      { ns: DAV_NS, name: 'getcontenttype' },
      { ns: DAV_NS, name: 'getcontentlength' },
      { ns: DAV_NS, name: 'getlastmodified' },
    ];
    return buildPropEntry(addressbookItemHref(ownerId, item.resourceName), req, all, (p) => {
      if (p.ns === DAV_NS) {
        switch (p.name) {
          case 'resourcetype':
            return '<D:resourcetype/>';
          case 'getetag':
            return formatEtagXml(item.etag);
          case 'getcontenttype':
            return defaultVersion === '4.0'
              ? '<D:getcontenttype>text/vcard; version=4.0; charset=utf-8</D:getcontenttype>'
              : '<D:getcontenttype>text/vcard; charset=utf-8</D:getcontenttype>';
          case 'getcontentlength':
            return `<D:getcontentlength>${Buffer.byteLength(getVcard(defaultVersion), 'utf8')}</D:getcontentlength>`;
          case 'getlastmodified':
            return `<D:getlastmodified>${escapeXml(httpDate(contact.updatedAt))}</D:getlastmodified>`;
          default:
            return undefined;
        }
      }
      if (p.ns === CARDDAV_NS && p.name === 'address-data') {
        const version = negotiateVcardVersion(acceptHeader, p.version);
        return `<CARD:address-data>${escapeXml(getVcard(version))}</CARD:address-data>`;
      }
      return undefined;
    });
  }

  // ---- Request body XML helper --------------------------------------------

  async function parseOptionalXml(req: IncomingMessage): Promise<XmlElement | null> {
    const raw = await readRequestBody(req);
    if (raw.trim() === '') return null;
    return parseXml(raw);
  }

  // ---- Calendar collection & object handlers ------------------------------

  async function handleCalendarCollection(
    req: IncomingMessage,
    res: ServerResponse,
    auth: DavAuthenticatedUser,
    method: string,
    calendarId: string,
  ): Promise<void> {
    if (!calendar.hasCalendar(auth.ownerId, calendarId)) {
      sendDav(res, 404, 'Calendar not found', { 'content-type': 'text/plain; charset=utf-8' });
      return;
    }
    const cal = calendar.getCalendar(auth.ownerId, calendarId);

    if (method === 'OPTIONS') {
      sendDav(res, 200, '', { allow: 'OPTIONS, PROPFIND, PROPPATCH, REPORT' });
      return;
    }

    if (method === 'PROPFIND') {
      const depth = parseDepthHeader(headerValue(req, 'depth'), '1');
      if (depth === 'infinity') {
        sendXml(res, 403, renderDavError('<D:propfind-finite-depth/>'));
        return;
      }
      if (depth === 'invalid') {
        sendDav(res, 400, 'Invalid Depth header', { 'content-type': 'text/plain; charset=utf-8' });
        return;
      }
      const doc = await parseOptionalXml(req);
      const pf = parsePropfind(doc);
      const { rev, items, recordsById } = reconcileCalendar(auth.ownerId, cal.id);
      const entries: DavResponseEntry[] = [calendarCollectionProps(auth, cal, rev, pf)];
      if (depth === '1') {
        for (const item of items) {
          const rec = recordsById.get(item.entityId);
          if (rec) entries.push(calendarItemProps(auth.ownerId, cal.id, item, rec, pf));
        }
      }
      sendXml(res, 207, renderMultistatus(entries));
      return;
    }

    if (method === 'PROPPATCH') {
      const doc = await parseOptionalXml(req);
      if (!doc || doc.ns !== DAV_NS || doc.name !== 'propertyupdate') {
        sendDav(res, 400, 'Expected DAV:propertyupdate', { 'content-type': 'text/plain; charset=utf-8' });
        return;
      }
      const found: string[] = [];
      for (const setEl of childrenOf(doc, DAV_NS, 'set')) {
        const propEl = child(setEl, DAV_NS, 'prop');
        const nameEl = child(propEl, DAV_NS, 'displayname');
        if (nameEl && nameEl.text.trim()) {
          calendar.updateCalendar(auth.ownerId, cal.id, { name: nameEl.text.trim() });
          found.push('<D:displayname/>');
        }
      }
      sendXml(
        res,
        207,
        renderMultistatus([{ href: calendarHref(auth.ownerId, cal.id), foundProps: found.length > 0 ? found : ['<D:displayname/>'] }]),
      );
      return;
    }

    if (method === 'REPORT') {
      const doc = await parseOptionalXml(req);
      if (!doc) {
        sendDav(res, 400, 'REPORT body is required', { 'content-type': 'text/plain; charset=utf-8' });
        return;
      }
      const { rev, items, recordsById } = reconcileCalendar(auth.ownerId, cal.id);
      const requestedProps = extractRequestedProps(doc);
      const pf: PropfindRequest =
        requestedProps.length > 0 ? { kind: 'prop', props: requestedProps } : { kind: 'allprop', include: [] };

      // 1. CalDAV calendar-query (RFC 4791 §7.8)
      if (doc.ns === CALDAV_NS && doc.name === 'calendar-query') {
        const filterEl = child(doc, CALDAV_NS, 'filter');
        const entries: DavResponseEntry[] = [];
        for (const item of items) {
          const rec = recordsById.get(item.entityId);
          if (!rec) continue;
          if (!matchesCalendarFilter(rec, filterEl)) continue;
          entries.push(calendarItemProps(auth.ownerId, cal.id, item, rec, pf));
        }
        sendXml(res, 207, renderMultistatus(entries));
        return;
      }

      // 2. CalDAV calendar-multiget (RFC 4791 §7.9)
      if (doc.ns === CALDAV_NS && doc.name === 'calendar-multiget') {
        const hrefEls = childrenOf(doc, DAV_NS, 'href');
        const itemsByName = new Map(items.map((it) => [it.resourceName, it]));
        const entries: DavResponseEntry[] = [];
        for (const hrefEl of hrefEls) {
          const rawHref = hrefEl.text.trim();
          const segs = parseHrefSegments(rawHref);
          // Strict owner isolation: reject any href targeting another owner!
          if (segs && segs[0] === 'dav' && segs[2] !== undefined && segs[2] !== auth.ownerId) {
            sendDav(res, 403, 'Forbidden', { 'content-type': 'text/plain; charset=utf-8' });
            return;
          }
          if (!segs || segs.length !== 5 || segs[0] !== 'dav' || segs[1] !== 'calendars' || segs[3] !== cal.id) {
            entries.push({ href: rawHref, status: 'HTTP/1.1 404 Not Found' });
            continue;
          }
          const resourceName = segs[4] ?? '';
          const item = itemsByName.get(resourceName);
          const rec = item ? recordsById.get(item.entityId) : undefined;
          if (!item || !rec) {
            entries.push({ href: calendarItemHref(auth.ownerId, cal.id, resourceName), status: 'HTTP/1.1 404 Not Found' });
            continue;
          }
          entries.push(calendarItemProps(auth.ownerId, cal.id, item, rec, pf));
        }
        sendXml(res, 207, renderMultistatus(entries));
        return;
      }

      // 3. WebDAV sync-collection (RFC 6578 §3.2)
      if (doc.ns === DAV_NS && doc.name === 'sync-collection') {
        const colKey = calCollectionKey(cal.id);
        const tokenEl = child(doc, DAV_NS, 'sync-token');
        const rawToken = tokenEl ? tokenEl.text.trim() : '';
        let sinceRev: number | null = null;
        if (rawToken !== '') {
          const parsedRev = parseSyncToken(rawToken, colKey);
          if (parsedRev === null || parsedRev > rev) {
            sendXml(res, 403, renderDavError('<D:valid-sync-token/>'));
            return;
          }
          sinceRev = parsedRev;
        }
        const delta = syncStore.getSyncDelta(auth.ownerId, colKey, sinceRev);
        const limit = extractLimit(doc, DAV_NS);
        const rows = limit !== null ? delta.changes.slice(0, limit) : delta.changes;
        const entries: DavResponseEntry[] = [];
        for (const item of rows) {
          if (item.deleted) {
            entries.push({
              href: calendarItemHref(auth.ownerId, cal.id, item.resourceName),
              status: 'HTTP/1.1 404 Not Found',
            });
            continue;
          }
          const rec = recordsById.get(item.entityId);
          if (!rec) {
            entries.push({
              href: calendarItemHref(auth.ownerId, cal.id, item.resourceName),
              status: 'HTTP/1.1 404 Not Found',
            });
            continue;
          }
          entries.push(calendarItemProps(auth.ownerId, cal.id, item, rec, pf));
        }
        sendXml(res, 207, renderMultistatus(entries, delta.syncToken));
        return;
      }

      sendXml(res, 403, renderDavError('<D:supported-report/>'));
      return;
    }

    sendDav(res, 405, 'Method not allowed', {
      'content-type': 'text/plain; charset=utf-8',
      allow: 'OPTIONS, PROPFIND, PROPPATCH, REPORT',
    });
  }

  async function handleCalendarObject(
    req: IncomingMessage,
    res: ServerResponse,
    auth: DavAuthenticatedUser,
    method: string,
    calendarId: string,
    resourceName: string,
  ): Promise<void> {
    if (!calendar.hasCalendar(auth.ownerId, calendarId)) {
      sendDav(res, 404, 'Calendar not found', { 'content-type': 'text/plain; charset=utf-8' });
      return;
    }
    if (method === 'OPTIONS') {
      sendDav(res, 200, '', { allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND' });
      return;
    }

    const colKey = calCollectionKey(calendarId);
    const { recordsById } = reconcileCalendar(auth.ownerId, calendarId);
    const existingRow = syncStore.getItem(auth.ownerId, colKey, resourceName);
    const liveItem = existingRow && !existingRow.deleted ? existingRow : null;
    const liveRec = liveItem ? recordsById.get(liveItem.entityId) ?? null : null;

    if (method === 'PROPFIND') {
      if (!liveItem || !liveRec) {
        sendDav(res, 404, 'Event not found', { 'content-type': 'text/plain; charset=utf-8' });
        return;
      }
      const doc = await parseOptionalXml(req);
      const pf = parsePropfind(doc);
      sendXml(res, 207, renderMultistatus([calendarItemProps(auth.ownerId, calendarId, liveItem, liveRec, pf)]));
      return;
    }

    if (method === 'GET' || method === 'HEAD') {
      if (!liveItem || !liveRec) {
        sendDav(res, 404, 'Event not found', { 'content-type': 'text/plain; charset=utf-8' });
        return;
      }
      const cond = evaluatePreconditions(
        headerValue(req, 'if-match'),
        headerValue(req, 'if-none-match'),
        liveItem.etag,
        true,
      );
      if (cond === 'precondition-failed') {
        sendDav(res, 412, 'Precondition failed', { 'content-type': 'text/plain; charset=utf-8' });
        return;
      }
      if (cond === 'not-modified') {
        sendDav(res, 304, '', { etag: formatEtag(liveItem.etag) });
        return;
      }
      const body = buildCalDavIcs(liveRec, nowFn());
      sendDav(
        res,
        200,
        body,
        {
          'content-type': 'text/calendar; charset=utf-8',
          etag: formatEtag(liveItem.etag),
          'last-modified': httpDate(liveRec.updatedAt),
        },
        method === 'HEAD',
      );
      return;
    }

    if (method === 'PUT') {
      const cond = evaluatePreconditions(
        headerValue(req, 'if-match'),
        headerValue(req, 'if-none-match'),
        liveItem ? liveItem.etag : null,
        false,
      );
      if (cond !== 'ok') {
        sendDav(res, 412, 'Precondition failed', { 'content-type': 'text/plain; charset=utf-8' });
        return;
      }

      const rawBody = await readRequestBody(req);
      const parsedList = parseIcs(rawBody);
      const parsed = parsedList[0];
      if (!parsed) {
        sendXml(res, 400, renderDavError('<C:valid-calendar-data/>'));
        return;
      }

      const selfIdentity = {
        organizer: { email: auth.email, ...(auth.displayName ? { name: auth.displayName } : {}) },
        emails: [auth.email, ...(auth.aliases ?? [])],
      };

      if (liveItem && liveRec) {
        if (parsed.uid !== liveRec.uid) {
          sendXml(res, 403, renderDavError('<C:no-uid-conflict/>'));
          return;
        }
        // Full replacement: explicitly clear omitted optional fields.
        const fullPatch: Record<string, unknown> = {
          calendarId,
          title: parsed.title || '(No title)',
          start: parsed.start,
          end: parsed.end,
          timeZone: parsed.timeZone ?? 'UTC',
          isAllDay: parsed.isAllDay ?? false,
          location: parsed.location ?? null,
          description: parsed.description ?? null,
          onlineMeetingUrl: parsed.onlineMeetingUrl ?? null,
          attendees: parsed.attendees ?? [],
          recurrence: parsed.recurrence ?? null,
          reminderMinutes: parsed.reminderMinutes ?? null,
          showAs: parsed.showAs ?? (parsed.isAllDay ? 'free' : 'busy'),
          categories: parsed.categories ?? [],
          sensitivity: parsed.sensitivity ?? 'normal',
          status: parsed.status ?? 'confirmed',
        };
        try {
          calendar.updateEvent(auth.ownerId, liveRec.id, fullPatch, 'all');
          if (parsed.exdates.length > 0 || parsed.overrides.length > 0 || parsed.organizer) {
            calendar.importEvents(auth.ownerId, [parsed], calendarId, selfIdentity);
          }
        } catch (err) {
          if (err instanceof RouteError && err.status === 400) {
            sendXml(res, 400, renderDavError('<C:valid-calendar-data/>'));
            return;
          }
          throw err;
        }
        const updated = calendar.getEventRecord(auth.ownerId, liveRec.id);
        const saved = syncStore.recordPut(
          auth.ownerId,
          colKey,
          resourceName,
          updated.id,
          updated.uid,
          computeFingerprint(calendarEventFingerprint(updated)),
          updated.updatedAt,
        );
        sendDav(res, 204, '', { etag: formatEtag(saved.etag) });
        return;
      }

      // Creating a new calendar object: enforce no-uid-conflict across the owner's calendars.
      const conflicting = calendar.listEventRecords(auth.ownerId).find((r) => r.uid === parsed.uid);
      if (conflicting) {
        sendXml(res, 403, renderDavError('<C:no-uid-conflict/>'));
        return;
      }

      const imported = calendar.importEvents(auth.ownerId, [parsed], calendarId, selfIdentity);
      if (imported.imported < 1) {
        sendXml(res, 400, renderDavError('<C:valid-calendar-data/>'));
        return;
      }
      const created = calendar.listEventRecords(auth.ownerId, calendarId).find((r) => r.uid === parsed.uid);
      if (!created) {
        sendXml(res, 400, renderDavError('<C:valid-calendar-data/>'));
        return;
      }
      const saved = syncStore.recordPut(
        auth.ownerId,
        colKey,
        resourceName,
        created.id,
        created.uid,
        computeFingerprint(calendarEventFingerprint(created)),
        created.updatedAt,
      );
      sendDav(res, 201, '', { etag: formatEtag(saved.etag) });
      return;
    }

    if (method === 'DELETE') {
      if (!liveItem || !liveRec) {
        sendDav(res, 404, 'Event not found', { 'content-type': 'text/plain; charset=utf-8' });
        return;
      }
      const cond = evaluatePreconditions(
        headerValue(req, 'if-match'),
        headerValue(req, 'if-none-match'),
        liveItem.etag,
        false,
      );
      if (cond !== 'ok') {
        sendDav(res, 412, 'Precondition failed', { 'content-type': 'text/plain; charset=utf-8' });
        return;
      }
      calendar.deleteEvent(auth.ownerId, liveRec.id, 'all');
      syncStore.recordDelete(auth.ownerId, colKey, resourceName, nowFn().toISOString());
      sendDav(res, 204, '');
      return;
    }

    sendDav(res, 405, 'Method not allowed', {
      'content-type': 'text/plain; charset=utf-8',
      allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND',
    });
  }

  // ---- Addressbook collection & object handlers ---------------------------

  async function handleAddressbookCollection(
    req: IncomingMessage,
    res: ServerResponse,
    auth: DavAuthenticatedUser,
    method: string,
  ): Promise<void> {
    if (method === 'OPTIONS') {
      sendDav(res, 200, '', { allow: 'OPTIONS, PROPFIND, REPORT' });
      return;
    }

    const accept = headerValue(req, 'accept');

    if (method === 'PROPFIND') {
      const depth = parseDepthHeader(headerValue(req, 'depth'), '1');
      if (depth === 'infinity') {
        sendXml(res, 403, renderDavError('<D:propfind-finite-depth/>'));
        return;
      }
      if (depth === 'invalid') {
        sendDav(res, 400, 'Invalid Depth header', { 'content-type': 'text/plain; charset=utf-8' });
        return;
      }
      const doc = await parseOptionalXml(req);
      const pf = parsePropfind(doc);
      const { rev, items, contactsById } = reconcileAddressbook(auth.ownerId);
      const entries: DavResponseEntry[] = [addressbookCollectionProps(auth, rev, pf)];
      if (depth === '1') {
        for (const item of items) {
          const contact = contactsById.get(item.entityId);
          if (contact) entries.push(addressbookItemProps(auth.ownerId, item, contact, pf, accept));
        }
      }
      sendXml(res, 207, renderMultistatus(entries));
      return;
    }

    if (method === 'REPORT') {
      const doc = await parseOptionalXml(req);
      if (!doc) {
        sendDav(res, 400, 'REPORT body is required', { 'content-type': 'text/plain; charset=utf-8' });
        return;
      }
      const { rev, items, contactsById } = reconcileAddressbook(auth.ownerId);
      const requestedProps = extractRequestedProps(doc);
      const pf: PropfindRequest =
        requestedProps.length > 0 ? { kind: 'prop', props: requestedProps } : { kind: 'allprop', include: [] };

      // 1. CardDAV addressbook-multiget (RFC 6352 §8.7)
      if (doc.ns === CARDDAV_NS && doc.name === 'addressbook-multiget') {
        const hrefEls = childrenOf(doc, DAV_NS, 'href');
        const itemsByName = new Map(items.map((it) => [it.resourceName, it]));
        const entries: DavResponseEntry[] = [];
        for (const hrefEl of hrefEls) {
          const rawHref = hrefEl.text.trim();
          const segs = parseHrefSegments(rawHref);
          // Strict owner isolation: reject any href targeting another owner!
          if (segs && segs[0] === 'dav' && segs[2] !== undefined && segs[2] !== auth.ownerId) {
            sendDav(res, 403, 'Forbidden', { 'content-type': 'text/plain; charset=utf-8' });
            return;
          }
          if (
            !segs ||
            segs.length !== 5 ||
            segs[0] !== 'dav' ||
            segs[1] !== 'addressbooks' ||
            segs[3] !== ADDRESSBOOK_ID
          ) {
            entries.push({ href: rawHref, status: 'HTTP/1.1 404 Not Found' });
            continue;
          }
          const resourceName = segs[4] ?? '';
          const item = itemsByName.get(resourceName);
          const contact = item ? contactsById.get(item.entityId) : undefined;
          if (!item || !contact) {
            entries.push({
              href: addressbookItemHref(auth.ownerId, resourceName),
              status: 'HTTP/1.1 404 Not Found',
            });
            continue;
          }
          entries.push(addressbookItemProps(auth.ownerId, item, contact, pf, accept));
        }
        sendXml(res, 207, renderMultistatus(entries));
        return;
      }

      // 2. CardDAV addressbook-query (RFC 6352 §8.6)
      if (doc.ns === CARDDAV_NS && doc.name === 'addressbook-query') {
        const filterEl = child(doc, CARDDAV_NS, 'filter');
        const limit = extractLimit(doc, CARDDAV_NS);
        const entries: DavResponseEntry[] = [];
        for (const item of items) {
          const contact = contactsById.get(item.entityId);
          if (!contact) continue;
          if (!matchesAddressbookFilter(contact, item.uid, filterEl)) continue;
          entries.push(addressbookItemProps(auth.ownerId, item, contact, pf, accept));
          if (limit !== null && entries.length >= limit) break;
        }
        sendXml(res, 207, renderMultistatus(entries));
        return;
      }

      // 3. WebDAV sync-collection (RFC 6578 §3.2)
      if (doc.ns === DAV_NS && doc.name === 'sync-collection') {
        const tokenEl = child(doc, DAV_NS, 'sync-token');
        const rawToken = tokenEl ? tokenEl.text.trim() : '';
        let sinceRev: number | null = null;
        if (rawToken !== '') {
          const parsedRev = parseSyncToken(rawToken, ADDRESSBOOK_COL_KEY);
          if (parsedRev === null || parsedRev > rev) {
            sendXml(res, 403, renderDavError('<D:valid-sync-token/>'));
            return;
          }
          sinceRev = parsedRev;
        }
        const delta = syncStore.getSyncDelta(auth.ownerId, ADDRESSBOOK_COL_KEY, sinceRev);
        const limit = extractLimit(doc, DAV_NS);
        const rows = limit !== null ? delta.changes.slice(0, limit) : delta.changes;
        const entries: DavResponseEntry[] = [];
        for (const item of rows) {
          if (item.deleted) {
            entries.push({
              href: addressbookItemHref(auth.ownerId, item.resourceName),
              status: 'HTTP/1.1 404 Not Found',
            });
            continue;
          }
          const contact = contactsById.get(item.entityId);
          if (!contact) {
            entries.push({
              href: addressbookItemHref(auth.ownerId, item.resourceName),
              status: 'HTTP/1.1 404 Not Found',
            });
            continue;
          }
          entries.push(addressbookItemProps(auth.ownerId, item, contact, pf, accept));
        }
        sendXml(res, 207, renderMultistatus(entries, delta.syncToken));
        return;
      }

      sendXml(res, 403, renderDavError('<D:supported-report/>'));
      return;
    }

    sendDav(res, 405, 'Method not allowed', {
      'content-type': 'text/plain; charset=utf-8',
      allow: 'OPTIONS, PROPFIND, REPORT',
    });
  }

  async function handleAddressbookObject(
    req: IncomingMessage,
    res: ServerResponse,
    auth: DavAuthenticatedUser,
    method: string,
    resourceName: string,
  ): Promise<void> {
    if (method === 'OPTIONS') {
      sendDav(res, 200, '', { allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND' });
      return;
    }

    const accept = headerValue(req, 'accept');
    const { contactsById } = reconcileAddressbook(auth.ownerId);
    const existingRow = syncStore.getItem(auth.ownerId, ADDRESSBOOK_COL_KEY, resourceName);
    const liveItem = existingRow && !existingRow.deleted ? existingRow : null;
    const liveContact = liveItem ? contactsById.get(liveItem.entityId) ?? null : null;

    if (method === 'PROPFIND') {
      if (!liveItem || !liveContact) {
        sendDav(res, 404, 'Contact not found', { 'content-type': 'text/plain; charset=utf-8' });
        return;
      }
      const doc = await parseOptionalXml(req);
      const pf = parsePropfind(doc);
      sendXml(res, 207, renderMultistatus([addressbookItemProps(auth.ownerId, liveItem, liveContact, pf, accept)]));
      return;
    }

    if (method === 'GET' || method === 'HEAD') {
      if (!liveItem || !liveContact) {
        sendDav(res, 404, 'Contact not found', { 'content-type': 'text/plain; charset=utf-8' });
        return;
      }
      const cond = evaluatePreconditions(
        headerValue(req, 'if-match'),
        headerValue(req, 'if-none-match'),
        liveItem.etag,
        true,
      );
      if (cond === 'precondition-failed') {
        sendDav(res, 412, 'Precondition failed', { 'content-type': 'text/plain; charset=utf-8' });
        return;
      }
      if (cond === 'not-modified') {
        sendDav(res, 304, '', { etag: formatEtag(liveItem.etag) });
        return;
      }
      const version = negotiateVcardVersion(accept);
      const body = contactToVcardVersion(liveContact, version, liveItem.uid);
      sendDav(
        res,
        200,
        body,
        {
          'content-type':
            version === '4.0' ? 'text/vcard; version=4.0; charset=utf-8' : 'text/vcard; charset=utf-8',
          etag: formatEtag(liveItem.etag),
          'last-modified': httpDate(liveContact.updatedAt),
        },
        method === 'HEAD',
      );
      return;
    }

    if (method === 'PUT') {
      const cond = evaluatePreconditions(
        headerValue(req, 'if-match'),
        headerValue(req, 'if-none-match'),
        liveItem ? liveItem.etag : null,
        false,
      );
      if (cond !== 'ok') {
        sendDav(res, 412, 'Precondition failed', { 'content-type': 'text/plain; charset=utf-8' });
        return;
      }

      const rawBody = await readRequestBody(req);
      const cards = parseVcard4(rawBody);
      const card = cards[0];
      if (!card) {
        sendXml(res, 400, renderDavError('<CARD:valid-address-data/>'));
        return;
      }

      if (liveItem && liveContact) {
        const uid = card.uid ?? liveItem.uid;
        if (uid !== liveItem.uid) {
          const conflict = syncStore.findLiveByUid(auth.ownerId, ADDRESSBOOK_COL_KEY, uid);
          if (conflict && conflict.resourceName !== resourceName) {
            sendXml(res, 403, renderDavError('<CARD:no-uid-conflict/>'));
            return;
          }
        }
        const f = card.fields;
        const fullUpdate: Record<string, unknown> = {
          displayName: f.displayName ?? null,
          givenName: f.givenName ?? null,
          surname: f.surname ?? null,
          nickname: f.nickname ?? null,
          company: f.company ?? null,
          jobTitle: f.jobTitle ?? null,
          department: f.department ?? null,
          website: f.website ?? null,
          notes: f.notes ?? null,
          birthday: f.birthday ?? null,
          emails: f.emails ?? [],
          phones: f.phones ?? [],
          addresses: f.addresses ?? [],
          categories: f.categories ?? [],
          favorite: f.favorite ?? false,
        };
        let updated: Contact;
        try {
          updated = people.update(auth.ownerId, liveContact.id, fullUpdate);
          if (card.photoDataUrl) {
            try {
              updated = people.setPhoto(auth.ownerId, updated.id, card.photoDataUrl);
            } catch {
              // Ignore unsupported/oversized inline photo without failing contact sync.
            }
          }
        } catch (err) {
          if (err instanceof RouteError && err.status === 400) {
            sendXml(res, 400, renderDavError('<CARD:valid-address-data/>'));
            return;
          }
          throw err;
        }
        const saved = syncStore.recordPut(
          auth.ownerId,
          ADDRESSBOOK_COL_KEY,
          resourceName,
          updated.id,
          uid,
          computeFingerprint(contactFingerprint(updated)),
          updated.updatedAt,
        );
        sendDav(res, 204, '', { etag: formatEtag(saved.etag) });
        return;
      }

      // Creating a new contact
      if (card.uid) {
        const conflict = syncStore.findLiveByUid(auth.ownerId, ADDRESSBOOK_COL_KEY, card.uid);
        if (conflict) {
          sendXml(res, 403, renderDavError('<CARD:no-uid-conflict/>'));
          return;
        }
      }

      let created: Contact;
      try {
        created = people.create(auth.ownerId, card.fields);
        if (card.photoDataUrl) {
          try {
            created = people.setPhoto(auth.ownerId, created.id, card.photoDataUrl);
          } catch {
            // Ignore invalid inline photo.
          }
        }
      } catch (err) {
        if (err instanceof RouteError && err.status === 400) {
          sendXml(res, 400, renderDavError('<CARD:valid-address-data/>'));
          return;
        }
        throw err;
      }
      const uid = card.uid ?? created.id;
      const saved = syncStore.recordPut(
        auth.ownerId,
        ADDRESSBOOK_COL_KEY,
        resourceName,
        created.id,
        uid,
        computeFingerprint(contactFingerprint(created)),
        created.updatedAt,
      );
      sendDav(res, 201, '', { etag: formatEtag(saved.etag) });
      return;
    }

    if (method === 'DELETE') {
      if (!liveItem || !liveContact) {
        sendDav(res, 404, 'Contact not found', { 'content-type': 'text/plain; charset=utf-8' });
        return;
      }
      const cond = evaluatePreconditions(
        headerValue(req, 'if-match'),
        headerValue(req, 'if-none-match'),
        liveItem.etag,
        false,
      );
      if (cond !== 'ok') {
        sendDav(res, 412, 'Precondition failed', { 'content-type': 'text/plain; charset=utf-8' });
        return;
      }
      people.delete(auth.ownerId, liveContact.id);
      syncStore.recordDelete(auth.ownerId, ADDRESSBOOK_COL_KEY, resourceName, nowFn().toISOString());
      sendDav(res, 204, '');
      return;
    }

    sendDav(res, 405, 'Method not allowed', {
      'content-type': 'text/plain; charset=utf-8',
      allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND',
    });
  }

  // ---- Main HTTP entry point ----------------------------------------------

  return {
    async handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
      if (!isDavPath(pathname)) return false;

      // RFC 6764 well-known discovery redirects (unauthenticated so clients discover /dav/).
      if (pathname === '/.well-known/caldav' || pathname === '/.well-known/carddav') {
        sendDav(res, 301, '', { location: '/dav/' }, req.method === 'HEAD');
        return true;
      }

      // Enforce TLS when configured (before accepting Basic credentials).
      if (requireTls && !isRequestTls(req, trustProxy)) {
        sendDav(res, 426, 'TLS is required for CalDAV/CardDAV authentication', {
          'content-type': 'text/plain; charset=utf-8',
          upgrade: 'TLS/1.2',
        });
        return true;
      }

      // Rate-limit failed auth attempts per client IP.
      const ip = clientIpOf(req, trustProxy);
      const retryAfter = rateLimiter.checkLocked(ip);
      if (retryAfter > 0) {
        sendDav(res, 429, 'Too many failed DAV authentication attempts', {
          'content-type': 'text/plain; charset=utf-8',
          'retry-after': String(retryAfter),
        });
        return true;
      }

      // Authenticate via HTTP Basic app password only (never web session cookies).
      const authHeader = headerValue(req, 'authorization');
      if (!authHeader) {
        sendDav(res, 401, 'Authentication required', {
          'content-type': 'text/plain; charset=utf-8',
          'www-authenticate': WWW_AUTH_BASIC,
        });
        return true;
      }

      const basic = parseBasicAuthHeader(authHeader);
      const auth = basic ? await options.authenticate(basic.username, basic.password) : null;
      if (!auth) {
        rateLimiter.recordFailure(ip);
        sendDav(res, 401, 'Invalid app password or username', {
          'content-type': 'text/plain; charset=utf-8',
          'www-authenticate': WWW_AUTH_BASIC,
        });
        return true;
      }
      rateLimiter.recordSuccess(ip);

      const method = (req.method ?? 'GET').toUpperCase();
      const rawSegments = pathname.split('/').filter(Boolean); // starts with 'dav'
      const segments: string[] = [];
      for (const raw of rawSegments) {
        const seg = decodePathSegment(raw);
        if (seg === null) {
          sendDav(res, 400, 'Malformed path segment', { 'content-type': 'text/plain; charset=utf-8' });
          return true;
        }
        segments.push(seg);
      }

      try {
        // /dav or /dav/
        if (segments.length === 1) {
          if (method === 'OPTIONS') {
            sendDav(res, 200, '', { allow: 'OPTIONS, PROPFIND' });
            return true;
          }
          if (method === 'PROPFIND') {
            const depth = parseDepthHeader(headerValue(req, 'depth'), '0');
            if (depth === 'infinity') {
              sendXml(res, 403, renderDavError('<D:propfind-finite-depth/>'));
              return true;
            }
            if (depth === 'invalid') {
              sendDav(res, 400, 'Invalid Depth header', { 'content-type': 'text/plain; charset=utf-8' });
              return true;
            }
            const doc = await parseOptionalXml(req);
            const pf = parsePropfind(doc);
            const entries: DavResponseEntry[] = [rootProps(auth, pf)];
            if (depth === '1') entries.push(principalProps(auth, pf));
            sendXml(res, 207, renderMultistatus(entries));
            return true;
          }
          sendDav(res, 405, 'Method not allowed', {
            'content-type': 'text/plain; charset=utf-8',
            allow: 'OPTIONS, PROPFIND',
          });
          return true;
        }

        const section = segments[1];
        const pathOwner = segments[2];

        // Mandatory owner isolation on every owner-scoped URL before touching any store.
        if (
          (section === 'principals' || section === 'calendars' || section === 'addressbooks') &&
          pathOwner !== undefined
        ) {
          if (pathOwner !== auth.ownerId) {
            sendDav(res, 403, 'Forbidden', { 'content-type': 'text/plain; charset=utf-8' });
            return true;
          }
        }

        // /dav/principals/<owner>/
        if (section === 'principals' && segments.length === 3) {
          if (method === 'OPTIONS') {
            sendDav(res, 200, '', { allow: 'OPTIONS, PROPFIND' });
            return true;
          }
          if (method === 'PROPFIND') {
            const depth = parseDepthHeader(headerValue(req, 'depth'), '0');
            if (depth === 'infinity') {
              sendXml(res, 403, renderDavError('<D:propfind-finite-depth/>'));
              return true;
            }
            if (depth === 'invalid') {
              sendDav(res, 400, 'Invalid Depth header', { 'content-type': 'text/plain; charset=utf-8' });
              return true;
            }
            const doc = await parseOptionalXml(req);
            const pf = parsePropfind(doc);
            sendXml(res, 207, renderMultistatus([principalProps(auth, pf)]));
            return true;
          }
          sendDav(res, 405, 'Method not allowed', {
            'content-type': 'text/plain; charset=utf-8',
            allow: 'OPTIONS, PROPFIND',
          });
          return true;
        }

        // /dav/calendars/<owner>/...
        if (section === 'calendars' && pathOwner !== undefined) {
          if (segments.length === 3) {
            if (method === 'OPTIONS') {
              sendDav(res, 200, '', { allow: 'OPTIONS, PROPFIND' });
              return true;
            }
            if (method === 'PROPFIND') {
              const depth = parseDepthHeader(headerValue(req, 'depth'), '1');
              if (depth === 'infinity') {
                sendXml(res, 403, renderDavError('<D:propfind-finite-depth/>'));
                return true;
              }
              if (depth === 'invalid') {
                sendDav(res, 400, 'Invalid Depth header', { 'content-type': 'text/plain; charset=utf-8' });
                return true;
              }
              const doc = await parseOptionalXml(req);
              const pf = parsePropfind(doc);
              const entries: DavResponseEntry[] = [calendarHomeProps(auth, pf)];
              if (depth === '1') {
                for (const cal of calendar.listCalendars(auth.ownerId)) {
                  const { rev } = reconcileCalendar(auth.ownerId, cal.id);
                  entries.push(calendarCollectionProps(auth, cal, rev, pf));
                }
              }
              sendXml(res, 207, renderMultistatus(entries));
              return true;
            }
            sendDav(res, 405, 'Method not allowed', {
              'content-type': 'text/plain; charset=utf-8',
              allow: 'OPTIONS, PROPFIND',
            });
            return true;
          }
          const calendarId = segments[3] ?? '';
          if (segments.length === 4) {
            await handleCalendarCollection(req, res, auth, method, calendarId);
            return true;
          }
          if (segments.length === 5) {
            await handleCalendarObject(req, res, auth, method, calendarId, segments[4] ?? '');
            return true;
          }
        }

        // /dav/addressbooks/<owner>/...
        if (section === 'addressbooks' && pathOwner !== undefined) {
          if (segments.length === 3) {
            if (method === 'OPTIONS') {
              sendDav(res, 200, '', { allow: 'OPTIONS, PROPFIND' });
              return true;
            }
            if (method === 'PROPFIND') {
              const depth = parseDepthHeader(headerValue(req, 'depth'), '1');
              if (depth === 'infinity') {
                sendXml(res, 403, renderDavError('<D:propfind-finite-depth/>'));
                return true;
              }
              if (depth === 'invalid') {
                sendDav(res, 400, 'Invalid Depth header', { 'content-type': 'text/plain; charset=utf-8' });
                return true;
              }
              const doc = await parseOptionalXml(req);
              const pf = parsePropfind(doc);
              const entries: DavResponseEntry[] = [addressbookHomeProps(auth, pf)];
              if (depth === '1') {
                const { rev } = reconcileAddressbook(auth.ownerId);
                entries.push(addressbookCollectionProps(auth, rev, pf));
              }
              sendXml(res, 207, renderMultistatus(entries));
              return true;
            }
            sendDav(res, 405, 'Method not allowed', {
              'content-type': 'text/plain; charset=utf-8',
              allow: 'OPTIONS, PROPFIND',
            });
            return true;
          }
          if (segments[3] !== ADDRESSBOOK_ID) {
            sendDav(res, 404, 'Addressbook not found', { 'content-type': 'text/plain; charset=utf-8' });
            return true;
          }
          if (segments.length === 4) {
            await handleAddressbookCollection(req, res, auth, method);
            return true;
          }
          if (segments.length === 5) {
            await handleAddressbookObject(req, res, auth, method, segments[4] ?? '');
            return true;
          }
        }

        sendDav(res, 404, 'DAV resource not found', { 'content-type': 'text/plain; charset=utf-8' });
        return true;
      } catch (err) {
        if (err instanceof XmlError) {
          sendDav(res, 400, err.message, { 'content-type': 'text/plain; charset=utf-8' });
          return true;
        }
        if (err instanceof RouteError) {
          sendDav(res, err.status, err.message, { 'content-type': 'text/plain; charset=utf-8' });
          return true;
        }
        throw err;
      }
    },

    close(): void {
      syncStore.close();
      if (ownsCalendar) calendar.close();
      if (ownsPeople) people.close();
    },
  };
}
