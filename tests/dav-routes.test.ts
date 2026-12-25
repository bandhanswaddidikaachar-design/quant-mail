import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { CalendarStore } from '../src/calendar-engine.js';
import { DeveloperApiEngine } from '../src/developer-api.js';
import { PeopleStore } from '../src/people-engine.js';
import {
  createAppPasswordAuthenticator,
  createDavRoutes,
  type DavRoutes,
  type DavRoutesOptions,
} from '../src/dav-routes.js';
import { CALDAV_NS, CARDDAV_NS, CS_NS, DAV_NS, child, childrenOf, parseXml } from '../src/dav/xml.js';

interface TestHarness {
  baseUrl: string;
  calendar: CalendarStore;
  people: PeopleStore;
  developerApi: DeveloperApiEngine;
  aliceKey: string;
  aliceSendingKey: string;
  bobKey: string;
  advanceTime(ms: number): void;
  req(
    method: string,
    path: string,
    opts?: {
      auth?: [string, string] | null;
      headers?: Record<string, string>;
      body?: string;
    },
  ): Promise<{ status: number; headers: Headers; text: string }>;
  close(): Promise<void>;
}

const activeHarnesses: TestHarness[] = [];

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()?.close();
  }
});

const ALICE_ID = 'user_alice';
const ALICE_EMAIL = 'alice@quantmail.in';
const BOB_ID = 'user_bob';
const BOB_EMAIL = 'bob@quantmail.in';

async function createHarness(extra: Partial<DavRoutesOptions> = {}): Promise<TestHarness> {
  let clockMs = Date.parse('2027-03-01T08:00:00.000Z');
  const now = (): Date => new Date(clockMs);

  const calendar = new CalendarStore({ dbPath: ':memory:', now });
  const people = new PeopleStore({ dbPath: ':memory:', now });
  const developerApi = new DeveloperApiEngine();

  const aliceFull = developerApi.createApiKey(ALICE_ID, { name: 'Apple Calendar', permission: 'full_access' });
  const aliceSend = developerApi.createApiKey(ALICE_ID, { name: 'Send Only', permission: 'sending_access' });
  const bobFull = developerApi.createApiKey(BOB_ID, { name: 'Thunderbird', permission: 'full_access' });

  const owners: Record<string, { ownerId: string; email: string; handle: string; displayName: string; aliases: string[] }> = {
    [ALICE_ID]: {
      ownerId: ALICE_ID,
      email: ALICE_EMAIL,
      handle: 'alice',
      displayName: 'Alice Quant',
      aliases: ['alice.alias@example.com'],
    },
    [BOB_ID]: {
      ownerId: BOB_ID,
      email: BOB_EMAIL,
      handle: 'bob',
      displayName: 'Bob Quant',
      aliases: [],
    },
  };

  const authenticate = createAppPasswordAuthenticator({
    verifyApiKey: (token) => developerApi.verifyApiKey(token),
    resolveOwner: (ownerId) => owners[ownerId] ?? null,
  });

  const dav: DavRoutes = createDavRoutes({
    calendar,
    people,
    davDbPath: ':memory:',
    authenticate,
    now,
    ...extra,
  });

  const server: Server = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const handled = await dav.handle(req, res, pathname);
    if (!handled) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const harness: TestHarness = {
    baseUrl,
    calendar,
    people,
    developerApi,
    aliceKey: aliceFull.token,
    aliceSendingKey: aliceSend.token,
    bobKey: bobFull.token,
    advanceTime(ms: number): void {
      clockMs += ms;
    },
    async req(method, path, opts = {}) {
      const headers: Record<string, string> = { ...(opts.headers ?? {}) };
      if (opts.auth) {
        const [u, p] = opts.auth;
        headers['authorization'] = `Basic ${Buffer.from(`${u}:${p}`, 'utf8').toString('base64')}`;
      }
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: opts.body,
        redirect: 'manual',
      });
      const text = await response.text();
      return { status: response.status, headers: response.headers, text };
    },
    async close() {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      dav.close();
      calendar.close();
      people.close();
    },
  };

  activeHarnesses.push(harness);
  return harness;
}

function sampleEventIcs(overrides: {
  uid?: string;
  summary?: string;
  dtstart?: string;
  dtend?: string;
  location?: string;
  rrule?: string;
} = {}): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Client//Test//EN',
    'BEGIN:VEVENT',
    `UID:${overrides.uid ?? 'ev-standup-1@client.test'}`,
    'DTSTAMP:20270301T080000Z',
    `DTSTART:${overrides.dtstart ?? '20270310T090000Z'}`,
    `DTEND:${overrides.dtend ?? '20270310T100000Z'}`,
    `SUMMARY:${overrides.summary ?? 'Team Standup'}`,
  ];
  if (overrides.location) lines.push(`LOCATION:${overrides.location}`);
  if (overrides.rrule) lines.push(`RRULE:${overrides.rrule}`);
  lines.push('END:VEVENT', 'END:VCALENDAR', '');
  return lines.join('\r\n');
}

function sampleVcard4(overrides: {
  uid?: string;
  fn?: string;
  email?: string;
  tel?: string;
  org?: string;
} = {}): string {
  const lines = [
    'BEGIN:VCARD',
    'VERSION:4.0',
    `UID:urn:uuid:${overrides.uid ?? 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'}`,
    `FN:${overrides.fn ?? 'Ada Lovelace'}`,
    'N:Lovelace;Ada;;;',
    `EMAIL;TYPE=work:${overrides.email ?? 'ada@example.com'}`,
    `TEL;VALUE=uri;TYPE="cell":tel:${overrides.tel ?? '+1-555-0100'}`,
  ];
  if (overrides.org) lines.push(`ORG:${overrides.org}`);
  lines.push('BDAY:18151210', 'END:VCARD', '');
  return lines.join('\r\n');
}

describe('CalDAV & CardDAV discovery, auth, and security', () => {
  it('redirects /.well-known/caldav and /.well-known/carddav to /dav/ without requiring auth', async () => {
    const h = await createHarness();
    const cal = await h.req('PROPFIND', '/.well-known/caldav');
    expect(cal.status).toBe(301);
    expect(cal.headers.get('location')).toBe('/dav/');

    const card = await h.req('GET', '/.well-known/carddav');
    expect(card.status).toBe(301);
    expect(card.headers.get('location')).toBe('/dav/');
  });

  it('returns 401 with WWW-Authenticate for missing, bad, revoked, sending_access, cookie or mismatched credentials', async () => {
    const h = await createHarness();

    // Missing Authorization header
    const noAuth = await h.req('PROPFIND', '/dav/');
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get('www-authenticate')).toContain('Basic realm="QuantMail DAV"');

    // Web session cookie alone must NOT authenticate DAV
    const cookieOnly = await h.req('PROPFIND', '/dav/', {
      headers: { cookie: 'qm_session=fake-session-token' },
    });
    expect(cookieOnly.status).toBe(401);
    expect(cookieOnly.headers.get('www-authenticate')).toContain('Basic');

    // Wrong app password
    const badPass = await h.req('PROPFIND', '/dav/', { auth: [ALICE_EMAIL, 'qm_live_wrong_secret'] });
    expect(badPass.status).toBe(401);
    expect(badPass.headers.get('www-authenticate')).toContain('Basic');

    // sending_access API key is refused
    const sendKey = await h.req('PROPFIND', '/dav/', { auth: [ALICE_EMAIL, h.aliceSendingKey] });
    expect(sendKey.status).toBe(401);

    // Mismatched username (Alice email + Bob key) is refused
    const crossUser = await h.req('PROPFIND', '/dav/', { auth: [ALICE_EMAIL, h.bobKey] });
    expect(crossUser.status).toBe(401);

    // Valid app password succeeds, including with alias
    const ok = await h.req('PROPFIND', '/dav/', { auth: ['alice.alias@example.com', h.aliceKey] });
    expect(ok.status).toBe(207);

    // Revoking the app password immediately blocks access
    const keys = h.developerApi.listApiKeys(ALICE_ID);
    const fullKey = keys.find((k) => k.permission === 'full_access')!;
    h.developerApi.revokeApiKey(ALICE_ID, fullKey.keyId);
    const revoked = await h.req('PROPFIND', '/dav/', { auth: [ALICE_EMAIL, h.aliceKey] });
    expect(revoked.status).toBe(401);
    expect(revoked.headers.get('www-authenticate')).toContain('Basic');
  });

  it('rate-limits repeated bad app passwords without penalizing unauthenticated discovery probes', async () => {
    const h = await createHarness({ rateLimit: { maxFailures: 3, windowMs: 60_000, lockoutMs: 60_000 } });

    // Unauthenticated probes (no Authorization header) must not trigger lockout
    for (let i = 0; i < 5; i++) {
      expect((await h.req('PROPFIND', '/dav/')).status).toBe(401);
    }

    // 3 bad credential attempts trigger lockout
    for (let i = 0; i < 3; i++) {
      expect((await h.req('PROPFIND', '/dav/', { auth: [ALICE_EMAIL, 'qm_live_bad'] })).status).toBe(401);
    }
    const locked = await h.req('PROPFIND', '/dav/', { auth: [ALICE_EMAIL, h.aliceKey] });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);

    // After lockout window expires, valid login succeeds
    h.advanceTime(61_000);
    const recovered = await h.req('PROPFIND', '/dav/', { auth: [ALICE_EMAIL, h.aliceKey] });
    expect(recovered.status).toBe(207);
  });

  it('enforces TLS when requireTls is enabled and rejects XXE / Depth: infinity', async () => {
    const h = await createHarness({ requireTls: true, trustProxy: true });
    const plain = await h.req('PROPFIND', '/dav/', { auth: [ALICE_EMAIL, h.aliceKey] });
    expect(plain.status).toBe(426);

    const proxied = await h.req('PROPFIND', '/dav/', {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(proxied.status).toBe(207);

    // Reject Depth: infinity
    const inf = await h.req('PROPFIND', '/dav/', {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { 'x-forwarded-proto': 'https', depth: 'infinity' },
    });
    expect(inf.status).toBe(403);
    expect(inf.text).toContain('propfind-finite-depth');

    // Reject DOCTYPE / XXE
    const xxe = await h.req('PROPFIND', '/dav/', {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { 'x-forwarded-proto': 'https', depth: '0' },
      body: '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><D:propfind xmlns:D="DAV:"><D:allprop/></D:propfind>',
    });
    expect(xxe.status).toBe(400);
  });
});

describe('PROPFIND discovery chain (principal, home-sets, collections)', () => {
  it('walks /.well-known -> /dav/ -> principal -> calendar-home & addressbook-home -> collections', async () => {
    const h = await createHarness();
    const workCal = h.calendar.createCalendar(ALICE_ID, { name: 'Work', color: 'green' });

    // OPTIONS advertises calendar-access & addressbook
    const opt = await h.req('OPTIONS', '/dav/', { auth: [ALICE_EMAIL, h.aliceKey] });
    expect(opt.status).toBe(200);
    expect(opt.headers.get('dav')).toContain('calendar-access');
    expect(opt.headers.get('dav')).toContain('addressbook');

    // 1. Root PROPFIND -> current-user-principal
    const rootRes = await h.req('PROPFIND', '/dav/', {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { depth: '0' },
      body: '<D:propfind xmlns:D="DAV:"><D:prop><D:current-user-principal/><D:unknown-prop/></D:prop></D:propfind>',
    });
    expect(rootRes.status).toBe(207);
    const rootDoc = parseXml(rootRes.text);
    const rootResp = child(rootDoc, DAV_NS, 'response')!;
    const propstats = childrenOf(rootResp, DAV_NS, 'propstat');
    expect(propstats.some((ps) => child(ps, DAV_NS, 'status')?.text.includes('200'))).toBe(true);
    expect(propstats.some((ps) => child(ps, DAV_NS, 'status')?.text.includes('404'))).toBe(true);
    const principalUrl = child(
      child(child(propstats[0]!, DAV_NS, 'prop')!, DAV_NS, 'current-user-principal')!,
      DAV_NS,
      'href',
    )!.text;
    expect(principalUrl).toBe(`/dav/principals/${ALICE_ID}/`);

    // 2. Principal PROPFIND -> calendar-home-set + addressbook-home-set + calendar-user-address-set
    const prinRes = await h.req('PROPFIND', principalUrl, {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { depth: '0' },
      body:
        '<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CARD="urn:ietf:params:xml:ns:carddav">' +
        '<D:prop><D:resourcetype/><D:displayname/><C:calendar-home-set/><C:calendar-user-address-set/><CARD:addressbook-home-set/></D:prop>' +
        '</D:propfind>',
    });
    expect(prinRes.status).toBe(207);
    const prinProp = child(child(child(parseXml(prinRes.text), DAV_NS, 'response')!, DAV_NS, 'propstat')!, DAV_NS, 'prop')!;
    const calHomeUrl = child(child(prinProp, CALDAV_NS, 'calendar-home-set')!, DAV_NS, 'href')!.text;
    const abHomeUrl = child(child(prinProp, CARDDAV_NS, 'addressbook-home-set')!, DAV_NS, 'href')!.text;
    expect(calHomeUrl).toBe(`/dav/calendars/${ALICE_ID}/`);
    expect(abHomeUrl).toBe(`/dav/addressbooks/${ALICE_ID}/`);
    expect(prinRes.text).toContain(`mailto:${ALICE_EMAIL}`);

    // 3. Calendar home PROPFIND Depth: 1 lists default + Work calendars with ctag & sync-token
    const calHomeRes = await h.req('PROPFIND', calHomeUrl, {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { depth: '1' },
      body:
        '<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CS="http://calendarserver.org/ns/">' +
        '<D:prop><D:resourcetype/><D:displayname/><CS:getctag/><D:sync-token/><C:supported-calendar-component-set/></D:prop>' +
        '</D:propfind>',
    });
    expect(calHomeRes.status).toBe(207);
    const calResponses = childrenOf(parseXml(calHomeRes.text), DAV_NS, 'response');
    expect(calResponses.length).toBe(3); // home + default + Work
    const workResp = calResponses.find((r) => child(r, DAV_NS, 'href')?.text === `/dav/calendars/${ALICE_ID}/${workCal.id}/`);
    expect(workResp).toBeDefined();
    const workProp = child(child(workResp!, DAV_NS, 'propstat')!, DAV_NS, 'prop')!;
    expect(child(workProp, DAV_NS, 'displayname')?.text).toBe('Work');
    expect(child(workProp, CS_NS, 'getctag')?.text).toContain(workCal.id);
    expect(child(workProp, DAV_NS, 'sync-token')?.text).toContain('https://quantmail.in/ns/sync/');

    // 4. Addressbook home PROPFIND Depth: 1 lists default addressbook with supported-address-data (3.0 & 4.0)
    const abHomeRes = await h.req('PROPFIND', abHomeUrl, {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { depth: '1' },
      body:
        '<D:propfind xmlns:D="DAV:" xmlns:CARD="urn:ietf:params:xml:ns:carddav" xmlns:CS="http://calendarserver.org/ns/">' +
        '<D:prop><D:resourcetype/><D:displayname/><CS:getctag/><D:sync-token/><CARD:supported-address-data/></D:prop>' +
        '</D:propfind>',
    });
    expect(abHomeRes.status).toBe(207);
    expect(abHomeRes.text).toContain(`/dav/addressbooks/${ALICE_ID}/default/`);
    expect(abHomeRes.text).toContain('version="3.0"');
    expect(abHomeRes.text).toContain('version="4.0"');
  });
});

describe('CalDAV GET/PUT/DELETE, ETags, calendar-query, calendar-multiget & sync-collection', () => {
  it('handles full CRUD with strong ETags, If-None-Match, If-Match 412 conflicts, and UID conflicts', async () => {
    const h = await createHarness();
    const cal = h.calendar.getDefaultCalendar(ALICE_ID);
    const itemPath = `/dav/calendars/${ALICE_ID}/${cal.id}/standup.ics`;

    // PUT new event with If-None-Match: *
    const put1 = await h.req('PUT', itemPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { 'content-type': 'text/calendar; charset=utf-8', 'if-none-match': '*' },
      body: sampleEventIcs({ uid: 'ev-1@test', summary: 'Morning Standup', location: 'Room A' }),
    });
    expect(put1.status).toBe(201);
    const etag1 = put1.headers.get('etag');
    expect(etag1).toMatch(/^"[0-9a-f]+"$/);

    // Second PUT with If-None-Match: * fails with 412
    const dupCreate = await h.req('PUT', itemPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { 'if-none-match': '*' },
      body: sampleEventIcs({ uid: 'ev-1@test', summary: 'Overwrite' }),
    });
    expect(dupCreate.status).toBe(412);

    // GET returns RFC 4791 VCALENDAR without METHOD property + matching ETag
    const get1 = await h.req('GET', itemPath, { auth: [ALICE_EMAIL, h.aliceKey] });
    expect(get1.status).toBe(200);
    expect(get1.headers.get('etag')).toBe(etag1);
    expect(get1.headers.get('content-type')).toContain('text/calendar');
    expect(get1.text).toContain('SUMMARY:Morning Standup');
    expect(get1.text).toContain('LOCATION:Room A');
    expect(get1.text).not.toMatch(/^METHOD:/m);

    // Conditional GET with matching If-None-Match -> 304 Not Modified
    const notMod = await h.req('GET', itemPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { 'if-none-match': etag1! },
    });
    expect(notMod.status).toBe(304);

    // PUT with stale If-Match -> 412 Precondition Failed
    const stalePut = await h.req('PUT', itemPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { 'if-match': '"stale-etag"' },
      body: sampleEventIcs({ uid: 'ev-1@test', summary: 'Should Not Apply' }),
    });
    expect(stalePut.status).toBe(412);

    // PUT with weak ETag in If-Match -> 412 (strong comparison required by RFC 7232)
    const weakPut = await h.req('PUT', itemPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { 'if-match': `W/${etag1!}` },
      body: sampleEventIcs({ uid: 'ev-1@test', summary: 'Weak Should Fail' }),
    });
    expect(weakPut.status).toBe(412);

    // PUT with matching If-Match succeeds, updates content, clears omitted LOCATION, and returns a new ETag
    h.advanceTime(5_000);
    const put2 = await h.req('PUT', itemPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { 'if-match': etag1! },
      body: sampleEventIcs({ uid: 'ev-1@test', summary: 'Renamed Standup' }),
    });
    expect(put2.status).toBe(204);
    const etag2 = put2.headers.get('etag');
    expect(etag2).toMatch(/^"[0-9a-f]+"$/);
    expect(etag2).not.toBe(etag1);

    const get2 = await h.req('GET', itemPath, { auth: [ALICE_EMAIL, h.aliceKey] });
    expect(get2.text).toContain('SUMMARY:Renamed Standup');
    expect(get2.text).not.toContain('LOCATION:Room A');

    // Duplicate UID at a different URL -> 403 no-uid-conflict
    const uidConflict = await h.req('PUT', `/dav/calendars/${ALICE_ID}/${cal.id}/other.ics`, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body: sampleEventIcs({ uid: 'ev-1@test', summary: 'Dup UID' }),
    });
    expect(uidConflict.status).toBe(403);
    expect(uidConflict.text).toContain('no-uid-conflict');

    // Invalid ICS -> 400 valid-calendar-data
    const invalidPut = await h.req('PUT', `/dav/calendars/${ALICE_ID}/${cal.id}/bad.ics`, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body: 'NOT AN ICS DOCUMENT',
    });
    expect(invalidPut.status).toBe(400);
    expect(invalidPut.text).toContain('valid-calendar-data');

    // DELETE with stale If-Match -> 412, event still present
    const staleDel = await h.req('DELETE', itemPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { 'if-match': etag1! },
    });
    expect(staleDel.status).toBe(412);
    expect((await h.req('GET', itemPath, { auth: [ALICE_EMAIL, h.aliceKey] })).status).toBe(200);

    // DELETE with current If-Match -> 204, subsequent GET -> 404
    const del = await h.req('DELETE', itemPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { 'if-match': etag2! },
    });
    expect(del.status).toBe(204);
    expect((await h.req('GET', itemPath, { auth: [ALICE_EMAIL, h.aliceKey] })).status).toBe(404);
  });

  it('supports REPORT calendar-query (time-range + recurrence + prop-filter) and calendar-multiget', async () => {
    const h = await createHarness();
    const cal = h.calendar.getDefaultCalendar(ALICE_ID);
    const colPath = `/dav/calendars/${ALICE_ID}/${cal.id}/`;

    // Event 1: March 10
    await h.req('PUT', `${colPath}march.ics`, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body: sampleEventIcs({
        uid: 'ev-march@test',
        summary: 'March Review',
        dtstart: '20270310T100000Z',
        dtend: '20270310T110000Z',
      }),
    });
    // Event 2: May 20
    await h.req('PUT', `${colPath}may.ics`, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body: sampleEventIcs({
        uid: 'ev-may@test',
        summary: 'May Summit',
        dtstart: '20270520T100000Z',
        dtend: '20270520T110000Z',
      }),
    });
    // Event 3: Weekly recurring starting Feb 1 -> overlaps April window!
    await h.req('PUT', `${colPath}weekly.ics`, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body: sampleEventIcs({
        uid: 'ev-weekly@test',
        summary: 'Weekly Sync',
        dtstart: '20270201T140000Z',
        dtend: '20270201T150000Z',
        rrule: 'FREQ=WEEKLY;COUNT=20',
      }),
    });

    // Query April window -> should match Weekly Sync only
    const aprilQuery = await h.req('REPORT', colPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body:
        '<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' +
        '<D:prop><D:getetag/><C:calendar-data/></D:prop>' +
        '<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT">' +
        '<C:time-range start="20270401T000000Z" end="20270501T000000Z"/>' +
        '</C:comp-filter></C:comp-filter></C:filter></C:calendar-query>',
    });
    expect(aprilQuery.status).toBe(207);
    const aprilResponses = childrenOf(parseXml(aprilQuery.text), DAV_NS, 'response');
    expect(aprilResponses).toHaveLength(1);
    expect(child(aprilResponses[0]!, DAV_NS, 'href')?.text).toBe(`${colPath}weekly.ics`);
    expect(aprilQuery.text).toContain('SUMMARY:Weekly Sync');

    // Query with SUMMARY prop-filter
    const summaryQuery = await h.req('REPORT', colPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body:
        '<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' +
        '<D:prop><D:getetag/></D:prop>' +
        '<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT">' +
        '<C:prop-filter name="SUMMARY"><C:text-match collation="i;unicode-casemap">summit</C:text-match></C:prop-filter>' +
        '</C:comp-filter></C:comp-filter></C:filter></C:calendar-query>',
    });
    expect(summaryQuery.status).toBe(207);
    const sumResponses = childrenOf(parseXml(summaryQuery.text), DAV_NS, 'response');
    expect(sumResponses).toHaveLength(1);
    expect(child(sumResponses[0]!, DAV_NS, 'href')?.text).toBe(`${colPath}may.ics`);

    // calendar-multiget with one existing + one missing href
    const multiget = await h.req('REPORT', colPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body:
        '<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' +
        '<D:prop><D:getetag/><C:calendar-data/></D:prop>' +
        `<D:href>${colPath}march.ics</D:href>` +
        `<D:href>${colPath}missing.ics</D:href>` +
        '</C:calendar-multiget>',
    });
    expect(multiget.status).toBe(207);
    const mgResponses = childrenOf(parseXml(multiget.text), DAV_NS, 'response');
    expect(mgResponses).toHaveLength(2);
    const found = mgResponses.find((r) => child(r, DAV_NS, 'href')?.text === `${colPath}march.ics`)!;
    expect(child(child(found, DAV_NS, 'propstat')!, DAV_NS, 'status')?.text).toContain('200');
    expect(multiget.text).toContain('SUMMARY:March Review');
    const missing = mgResponses.find((r) => child(r, DAV_NS, 'href')?.text === `${colPath}missing.ics`)!;
    expect(child(missing, DAV_NS, 'status')?.text).toContain('404');
  });

  it('tracks incremental deltas and 404 tombstones via RFC 6578 sync-collection', async () => {
    const h = await createHarness();
    const cal = h.calendar.getDefaultCalendar(ALICE_ID);
    const colPath = `/dav/calendars/${ALICE_ID}/${cal.id}/`;

    // Seed two events via PUT
    await h.req('PUT', `${colPath}e1.ics`, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body: sampleEventIcs({ uid: 'sync-1@test', summary: 'Event One' }),
    });
    const put2 = await h.req('PUT', `${colPath}e2.ics`, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body: sampleEventIcs({ uid: 'sync-2@test', summary: 'Event Two' }),
    });

    // Initial full sync (empty sync-token)
    const sync1 = await h.req('REPORT', colPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body:
        '<D:sync-collection xmlns:D="DAV:">' +
        '<D:sync-token/>' +
        '<D:sync-level>1</D:sync-level>' +
        '<D:prop><D:getetag/></D:prop>' +
        '</D:sync-collection>',
    });
    expect(sync1.status).toBe(207);
    const doc1 = parseXml(sync1.text);
    const token1 = child(doc1, DAV_NS, 'sync-token')!.text;
    expect(childrenOf(doc1, DAV_NS, 'response')).toHaveLength(2);

    // Mutate: update e2 via DAV, delete e1 via DAV, create e3 out-of-band via CalendarStore (REST)
    h.advanceTime(2_000);
    await h.req('PUT', `${colPath}e2.ics`, {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { 'if-match': put2.headers.get('etag')! },
      body: sampleEventIcs({ uid: 'sync-2@test', summary: 'Event Two Edited' }),
    });
    await h.req('DELETE', `${colPath}e1.ics`, { auth: [ALICE_EMAIL, h.aliceKey] });
    const restCreated = h.calendar.createEvent(ALICE_ID, {
      calendarId: cal.id,
      title: 'Created Via Web',
      start: '2027-03-15T12:00:00.000Z',
      end: '2027-03-15T13:00:00.000Z',
    });

    // Incremental sync using token1 -> returns e1 (404 tombstone), e2 (updated), e3 (new)
    const sync2 = await h.req('REPORT', colPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body:
        '<D:sync-collection xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' +
        `<D:sync-token>${token1}</D:sync-token>` +
        '<D:sync-level>1</D:sync-level>' +
        '<D:prop><D:getetag/><C:calendar-data/></D:prop>' +
        '</D:sync-collection>',
    });
    expect(sync2.status).toBe(207);
    const doc2 = parseXml(sync2.text);
    const token2 = child(doc2, DAV_NS, 'sync-token')!.text;
    expect(token2).not.toBe(token1);

    const deltaResponses = childrenOf(doc2, DAV_NS, 'response');
    expect(deltaResponses).toHaveLength(3);
    const deletedEntry = deltaResponses.find((r) => child(r, DAV_NS, 'href')?.text === `${colPath}e1.ics`)!;
    expect(child(deletedEntry, DAV_NS, 'status')?.text).toContain('404');

    const updatedEntry = deltaResponses.find((r) => child(r, DAV_NS, 'href')?.text === `${colPath}e2.ics`)!;
    expect(child(child(updatedEntry, DAV_NS, 'propstat')!, DAV_NS, 'status')?.text).toContain('200');
    expect(sync2.text).toContain('SUMMARY:Event Two Edited');

    const restEntry = deltaResponses.find((r) => child(r, DAV_NS, 'href')?.text.includes(restCreated.id))!;
    expect(restEntry).toBeDefined();
    expect(sync2.text).toContain('SUMMARY:Created Via Web');

    // Syncing again with token2 returns empty delta
    const sync3 = await h.req('REPORT', colPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body:
        '<D:sync-collection xmlns:D="DAV:">' +
        `<D:sync-token>${token2}</D:sync-token>` +
        '<D:sync-level>1</D:sync-level>' +
        '<D:prop><D:getetag/></D:prop>' +
        '</D:sync-collection>',
    });
    expect(sync3.status).toBe(207);
    const doc3 = parseXml(sync3.text);
    expect(childrenOf(doc3, DAV_NS, 'response')).toHaveLength(0);
    expect(child(doc3, DAV_NS, 'sync-token')?.text).toBe(token2);

    // Bogus or future sync-token -> 403 valid-sync-token
    const badToken = await h.req('REPORT', colPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body:
        '<D:sync-collection xmlns:D="DAV:">' +
        '<D:sync-token>https://quantmail.in/ns/sync/invalid/999</D:sync-token>' +
        '<D:sync-level>1</D:sync-level>' +
        '<D:prop><D:getetag/></D:prop>' +
        '</D:sync-collection>',
    });
    expect(badToken.status).toBe(403);
    expect(badToken.text).toContain('valid-sync-token');
  });
});

describe('CardDAV CRUD, vCard 3.0/4.0 negotiation, multiget, query & sync-collection', () => {
  it('supports PUT/GET/DELETE with ETags, vCard 3.0/4.0 negotiation, addressbook-multiget, query, and sync-collection', async () => {
    const h = await createHarness();
    const abPath = `/dav/addressbooks/${ALICE_ID}/default/`;
    const adaPath = `${abPath}ada.vcf`;
    const gracePath = `${abPath}grace.vcf`;

    // PUT vCard 4.0 contact
    const putAda = await h.req('PUT', adaPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { 'content-type': 'text/vcard; version=4.0; charset=utf-8', 'if-none-match': '*' },
      body: sampleVcard4({ uid: '11111111-1111-4111-8111-111111111111', fn: 'Ada Lovelace', email: 'ada@engines.example', org: 'Analytical Engines' }),
    });
    expect(putAda.status).toBe(201);
    const etag1 = putAda.headers.get('etag')!;
    expect(etag1).toMatch(/^"[0-9a-f]+"$/);

    // Default GET returns vCard 3.0 with preserved client UID and stable ETag
    const get3 = await h.req('GET', adaPath, { auth: [ALICE_EMAIL, h.aliceKey] });
    expect(get3.status).toBe(200);
    expect(get3.headers.get('etag')).toBe(etag1);
    expect(get3.headers.get('content-type')).toBe('text/vcard; charset=utf-8');
    expect(get3.text).toContain('VERSION:3.0');
    expect(get3.text).toContain('UID:11111111-1111-4111-8111-111111111111');
    expect(get3.text).toContain('FN:Ada Lovelace');

    // Negotiated GET returns vCard 4.0 with the same stable ETag
    const get4 = await h.req('GET', adaPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { accept: 'text/vcard; version=4.0' },
    });
    expect(get4.status).toBe(200);
    expect(get4.headers.get('etag')).toBe(etag1);
    expect(get4.headers.get('content-type')).toContain('version=4.0');
    expect(get4.text).toContain('VERSION:4.0');
    expect(get4.text).toContain('UID:urn:uuid:11111111-1111-4111-8111-111111111111');

    // Stale If-Match on PUT -> 412
    const stalePut = await h.req('PUT', adaPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { 'if-match': '"wrong"' },
      body: sampleVcard4({ uid: '11111111-1111-4111-8111-111111111111', fn: 'Should Fail' }),
    });
    expect(stalePut.status).toBe(412);

    // Valid If-Match updates contact and clears omitted ORG
    h.advanceTime(1_000);
    const putAda2 = await h.req('PUT', adaPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      headers: { 'if-match': etag1 },
      body: sampleVcard4({ uid: '11111111-1111-4111-8111-111111111111', fn: 'Augusta Ada King', email: 'ada@engines.example' }),
    });
    expect(putAda2.status).toBe(204);
    const etag2 = putAda2.headers.get('etag')!;
    expect(etag2).not.toBe(etag1);

    // Add second contact
    await h.req('PUT', gracePath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body: sampleVcard4({ uid: '22222222-2222-4222-8222-222222222222', fn: 'Grace Hopper', email: 'grace@navy.example' }),
    });

    // REPORT addressbook-multiget requesting vCard 4.0 + one missing href
    const multiget = await h.req('REPORT', abPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body:
        '<CARD:addressbook-multiget xmlns:D="DAV:" xmlns:CARD="urn:ietf:params:xml:ns:carddav">' +
        '<D:prop><D:getetag/><CARD:address-data version="4.0"/></D:prop>' +
        `<D:href>${adaPath}</D:href>` +
        `<D:href>${abPath}does-not-exist.vcf</D:href>` +
        '</CARD:addressbook-multiget>',
    });
    expect(multiget.status).toBe(207);
    const mgDoc = parseXml(multiget.text);
    const mgResps = childrenOf(mgDoc, DAV_NS, 'response');
    expect(mgResps).toHaveLength(2);
    expect(multiget.text).toContain('VERSION:4.0');
    expect(multiget.text).toContain('FN:Augusta Ada King');
    expect(multiget.text).not.toContain('Analytical Engines');
    const missingResp = mgResps.find((r) => child(r, DAV_NS, 'href')?.text.endsWith('does-not-exist.vcf'))!;
    expect(child(missingResp, DAV_NS, 'status')?.text).toContain('404');

    // REPORT addressbook-query filtering by EMAIL
    const query = await h.req('REPORT', abPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body:
        '<CARD:addressbook-query xmlns:D="DAV:" xmlns:CARD="urn:ietf:params:xml:ns:carddav">' +
        '<D:prop><D:getetag/><CARD:address-data/></D:prop>' +
        '<CARD:filter><CARD:prop-filter name="EMAIL"><CARD:text-match>navy.example</CARD:text-match></CARD:prop-filter></CARD:filter>' +
        '</CARD:addressbook-query>',
    });
    expect(query.status).toBe(207);
    const qResps = childrenOf(parseXml(query.text), DAV_NS, 'response');
    expect(qResps).toHaveLength(1);
    expect(child(qResps[0]!, DAV_NS, 'href')?.text).toBe(gracePath);

    // sync-collection initial -> delete Grace -> incremental delta returns 404 tombstone
    const s1 = await h.req('REPORT', abPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body:
        '<D:sync-collection xmlns:D="DAV:"><D:sync-token/><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>',
    });
    expect(s1.status).toBe(207);
    const s1Doc = parseXml(s1.text);
    const tok1 = child(s1Doc, DAV_NS, 'sync-token')!.text;
    expect(childrenOf(s1Doc, DAV_NS, 'response')).toHaveLength(2);

    // Delete Ada with stale ETag -> 412
    expect((await h.req('DELETE', adaPath, { auth: [ALICE_EMAIL, h.aliceKey], headers: { 'if-match': etag1 } })).status).toBe(412);
    // Delete Grace
    expect((await h.req('DELETE', gracePath, { auth: [ALICE_EMAIL, h.aliceKey] })).status).toBe(204);

    const s2 = await h.req('REPORT', abPath, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body:
        `<D:sync-collection xmlns:D="DAV:"><D:sync-token>${tok1}</D:sync-token><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`,
    });
    expect(s2.status).toBe(207);
    const s2Doc = parseXml(s2.text);
    const s2Resps = childrenOf(s2Doc, DAV_NS, 'response');
    expect(s2Resps).toHaveLength(1);
    expect(child(s2Resps[0]!, DAV_NS, 'href')?.text).toBe(gracePath);
    expect(child(s2Resps[0]!, DAV_NS, 'status')?.text).toContain('404');
  });
});

describe('Mandatory owner isolation across CalDAV and CardDAV', () => {
  it('blocks one owner from reading, mutating, or multiget-probing another owner collections', async () => {
    const h = await createHarness();
    const aliceCal = h.calendar.getDefaultCalendar(ALICE_ID);
    const bobCal = h.calendar.getDefaultCalendar(BOB_ID);

    // Alice creates an event and a contact
    const aliceEvPath = `/dav/calendars/${ALICE_ID}/${aliceCal.id}/secret.ics`;
    const aliceContactPath = `/dav/addressbooks/${ALICE_ID}/default/secret.vcf`;
    expect(
      (
        await h.req('PUT', aliceEvPath, {
          auth: [ALICE_EMAIL, h.aliceKey],
          body: sampleEventIcs({ uid: 'alice-secret@test', summary: 'Alice Board Meeting' }),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await h.req('PUT', aliceContactPath, {
          auth: [ALICE_EMAIL, h.aliceKey],
          body: sampleVcard4({ uid: '99999999-9999-4999-8999-999999999999', fn: 'Alice Secret Contact' }),
        })
      ).status,
    ).toBe(201);

    // Capture Alice's sync-token to test cross-owner token replay
    const aliceSync = await h.req('REPORT', `/dav/calendars/${ALICE_ID}/${aliceCal.id}/`, {
      auth: [ALICE_EMAIL, h.aliceKey],
      body: '<D:sync-collection xmlns:D="DAV:"><D:sync-token/><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>',
    });
    const aliceToken = child(parseXml(aliceSync.text), DAV_NS, 'sync-token')!.text;

    // Bob attempts every direct path against Alice -> all 403 Forbidden
    const bobAuth: [string, string] = [BOB_EMAIL, h.bobKey];
    const forbiddenChecks = [
      ['PROPFIND', `/dav/principals/${ALICE_ID}/`],
      ['PROPFIND', `/dav/calendars/${ALICE_ID}/`],
      ['PROPFIND', `/dav/calendars/${ALICE_ID}/${aliceCal.id}/`],
      ['GET', aliceEvPath],
      ['PUT', aliceEvPath],
      ['DELETE', aliceEvPath],
      ['PROPFIND', `/dav/addressbooks/${ALICE_ID}/`],
      ['PROPFIND', `/dav/addressbooks/${ALICE_ID}/default/`],
      ['GET', aliceContactPath],
      ['PUT', aliceContactPath],
      ['DELETE', aliceContactPath],
    ] as const;

    for (const [method, path] of forbiddenChecks) {
      const res = await h.req(method, path, {
        auth: bobAuth,
        body: method === 'PUT' ? sampleEventIcs({ uid: 'hijack@test' }) : undefined,
      });
      expect(res.status, `${method} ${path} must be 403`).toBe(403);
      expect(res.text).not.toContain('Alice Board Meeting');
      expect(res.text).not.toContain('Alice Secret Contact');
    }

    // Bob tries calendar-multiget on Bob's calendar with Alice's event href -> 403 Forbidden
    const calCrossMg = await h.req('REPORT', `/dav/calendars/${BOB_ID}/${bobCal.id}/`, {
      auth: bobAuth,
      body:
        '<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' +
        '<D:prop><D:getetag/><C:calendar-data/></D:prop>' +
        `<D:href>${aliceEvPath}</D:href>` +
        '</C:calendar-multiget>',
    });
    expect(calCrossMg.status).toBe(403);
    expect(calCrossMg.text).not.toContain('Alice Board Meeting');

    // Bob tries addressbook-multiget on Bob's addressbook with Alice's contact href -> 403 Forbidden
    const abCrossMg = await h.req('REPORT', `/dav/addressbooks/${BOB_ID}/default/`, {
      auth: bobAuth,
      body:
        '<CARD:addressbook-multiget xmlns:D="DAV:" xmlns:CARD="urn:ietf:params:xml:ns:carddav">' +
        '<D:prop><D:getetag/><CARD:address-data/></D:prop>' +
        `<D:href>${aliceContactPath}</D:href>` +
        '</CARD:addressbook-multiget>',
    });
    expect(abCrossMg.status).toBe(403);
    expect(abCrossMg.text).not.toContain('Alice Secret Contact');

    // Bob tries replaying Alice's sync-token on Bob's calendar -> 403 valid-sync-token
    const tokenReplay = await h.req('REPORT', `/dav/calendars/${BOB_ID}/${bobCal.id}/`, {
      auth: bobAuth,
      body:
        `<D:sync-collection xmlns:D="DAV:"><D:sync-token>${aliceToken}</D:sync-token><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`,
    });
    expect(tokenReplay.status).toBe(403);
    expect(tokenReplay.text).toContain('valid-sync-token');

    // Verify Alice's event and contact are completely intact
    const verifyEv = await h.req('GET', aliceEvPath, { auth: [ALICE_EMAIL, h.aliceKey] });
    expect(verifyEv.status).toBe(200);
    expect(verifyEv.text).toContain('Alice Board Meeting');
    const verifyContact = await h.req('GET', aliceContactPath, { auth: [ALICE_EMAIL, h.aliceKey] });
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.text).toContain('Alice Secret Contact');
  });
});
