/** Quant ID access tokens of the `quanty-mail` client on the REST API: scoped, deny by default. */
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createQuantMailServer, InMemoryMoxClient, type QuantMailServerInstance } from '../src/index.js';

const ALL = ['openid', 'email', 'mail.read', 'mail.draft', 'mail.send', 'calendar.read', 'calendar.write', 'contacts.read'];
const mail = { to: ['other@example.com'], subject: 'Review', body: 'Payload' };
const meeting = { title: 'Review', start: '2027-08-01T10:00:00Z', end: '2027-08-01T11:00:00Z', attendees: mail.to };

let app: QuantMailServerInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function setup() {
  const moxClient = new InMemoryMoxClient();
  const tokens = new Map<string, string[]>();
  let userId = '';
  app = createQuantMailServer({
    authSecret: 'test-auth-secret-oauth-2026',
    requireAuth: true,
    moxClient,
    verifyOAuthToken: (token) => {
      const scopes = tokens.get(token);
      return scopes ? { ownerId: userId, clientId: 'quanty-mail', scopes } : null;
    },
  });
  await app.listen(0, '127.0.0.1');
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const call = async (token: string, path: string, method = 'GET', body?: unknown) => {
    const res = await fetch(url + path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text.startsWith('{') ? (JSON.parse(text) as Record<string, any>) : {} };
  };
  const start = await call('', '/v1/auth/signup/start', 'POST', { email: 'oauth@example.com' });
  const verify = await call('', '/v1/auth/signup/verify', 'POST', { email: 'oauth@example.com', code: start.body['code'] });
  const done = await call('', '/v1/auth/signup/complete', 'POST', {
    verificationToken: verify.body['verificationToken'],
    handle: 'oauthuser',
    displayName: 'OAuth User',
    password: 'Correct-Horse-Battery-Staple-2026',
  });
  userId = done.body['user'].id as string;
  const issue = (scopes: string[] = ALL) => {
    const token = `opaque_${tokens.size}_abcdefghijklmnopqrstuvwxyz`;
    tokens.set(token, scopes);
    return token;
  };
  return { call, issue, moxClient };
}

describe('Quant ID access tokens on the REST API', () => {
  it('allows the sender routes and refuses everything else', async () => {
    const { call, issue } = await setup();
    const token = issue();
    const draft = await call(token, '/v1/mail/drafts', 'POST', mail);
    expect(draft.status).toBe(201);
    const draftPath = `/v1/mail/drafts/${draft.body['draft'].draftId}`;
    const events = `/v1/calendar/events?start=${meeting.start}&end=${meeting.end}`;
    for (const path of ['/v1/auth/me', '/v1/mail/threads', draftPath, events, '/v1/people']) {
      expect((await call(token, path)).status, path).toBe(200);
    }
    for (const [method, path] of [
      ['PATCH', draftPath], ['DELETE', draftPath], ['GET', '/v1/mail/drafts'], ['GET', '/v1/mcp/approvals'],
      ['GET', '/v1/api-keys'], ['POST', '/v1/api-keys'], ['POST', '/v1/emails'], ['POST', '/mcp'], ['POST', '/mcp/invoke'],
      ['POST', '/v1/auth/password'], ['POST', '/v1/auth/logout'], ['GET', '/v1/accounts'], ['POST', '/v1/mail/rules'],
      ['POST', '/v1/ai/chat'], ['GET', '/v1/drive/files'], ['DELETE', '/v1/calendar/events/x'],
    ] as const) {
      expect((await call(token, path, method, method === 'GET' ? undefined : {})).status, `${method} ${path}`).toBe(403);
    }
    expect((await call('opaque_unknown_token', '/v1/mail/threads')).status).toBe(401);
  });

  it('limits each route and approval to its scope', async () => {
    const { call, issue } = await setup();
    const reader = issue(['openid', 'mail.read']);
    expect((await call(reader, '/v1/mail/threads')).status).toBe(200);
    for (const [method, path, body] of [
      ['POST', '/v1/mail/drafts', mail], ['POST', '/v1/mail/send', mail], ['GET', '/v1/people', undefined],
      ['POST', '/v1/mcp/approvals', { toolName: 'mail_send', arguments: mail }],
    ] as const) {
      expect((await call(reader, path, method, body)).status, path).toBe(403);
    }
    const mailer = issue(['openid', 'mail.send']);
    for (const body of [
      { toolName: 'calendar_create_event', arguments: meeting },
      { approvalId: 'card_pending' },
      { arguments: mail },
    ]) {
      expect((await call(mailer, '/v1/mcp/approvals', 'POST', body)).status).toBe(403);
    }
  });

  it('needs an approval of the exact payload to send or invite, with no agent header', async () => {
    const { call, issue, moxClient } = await setup();
    const token = issue();
    for (const [path, toolName, payload] of [
      ['/v1/mail/send', 'mail_send', mail],
      ['/v1/calendar/events', 'calendar_create_event', meeting],
    ] as const) {
      const refused = await call(token, path, 'POST', payload);
      expect([refused.status, refused.body['error']?.code]).toEqual([403, 'APPROVAL_REQUIRED']);
      const approved = await call(token, '/v1/mcp/approvals', 'POST', { toolName, arguments: payload });
      expect(approved.status).toBe(201);
      const approvalGrantId = approved.body['grant'].approvalGrantId as string;
      expect((await call(token, path, 'POST', { ...payload, approvalGrantId })).status).toBe(201);
    }
    expect(moxClient.deliveries).toHaveLength(2);
  });
});
