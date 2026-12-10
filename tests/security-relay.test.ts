import { createHmac } from 'node:crypto';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createQuantMailServer, InMemoryMoxClient, type QuantMailServerInstance } from '../src/index.js';
import {
  createMoxWebhookRequestVerifier,
  signMoxWebhookPayload,
  verifyMoxWebhookGatewayAuth,
  verifyMoxWebhookSignature,
} from '../src/mox-adapter.js';
import { pinnedFetch } from '../src/multi-account-sync.js';
import {
  SMTP_MAX_COMMAND_LINE_BYTES,
  SmtpInboundServer,
  SovereignMailEngine,
  resolvePublicMxAddress,
  type InboundEnvelope,
  type SmtpInboundServerOptions,
} from '../src/sovereign-mail-engine.js';

const SECRET = 'relay-test-webhook-secret-2026';
// Separate from SECRET: the bearer token is never an HMAC key.
const BEARER = 'relay-test-mox-bearer-token-2026';
const ENV_KEYS = [
  'QUANTMAIL_ALLOW_PRIVATE_HOSTS',
  'MOX_WEBHOOK_SECRET',
  'MOX_WEBHOOK_BEARER_TOKEN',
  'QUANTMAIL_AUTH_SECRET',
] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
const apps: QuantMailServerInstance[] = [];
const smtpServers: SmtpInboundServer[] = [];
const netServers: Array<NetServer | HttpServer> = [];
const clients: Socket[] = [];

beforeEach(() => {
  for (const key of ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) savedEnv[key] = value;
    delete process.env[key];
  }
});

afterEach(async () => {
  while (clients.length > 0) clients.pop()?.destroy();
  while (apps.length > 0) await apps.pop()?.close();
  while (smtpServers.length > 0) await smtpServers.pop()?.close();
  while (netServers.length > 0) {
    const srv = netServers.pop();
    if (srv) await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }
});

function signedHeaders(body: string, timestampSec = Math.floor(Date.now() / 1000)): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-mox-signature': signMoxWebhookPayload(body, SECRET, { timestampSec }),
    'x-mox-timestamp': String(timestampSec),
  };
}

async function bootApp(withSecret = true) {
  // The env vars are cleared in beforeEach, so withSecret=false really means "nothing configured".
  const app = createQuantMailServer({
    moxClient: new InMemoryMoxClient(),
    moxWebhookSecret: withSecret ? SECRET : undefined,
    moxWebhookBearerToken: withSecret ? BEARER : undefined,
  });
  apps.push(app);
  app.accountSync.connectAccount({
    ownerId: 'usr_founder',
    accountId: 'acc_relay',
    provider: 'QUANT_MOX',
    email: 'founder@quantmail.in',
    credentials: { moxApiKey: 'qm_mox_relay_test' },
  });
  const { url } = await app.listen(0, '127.0.0.1');
  return { app, url };
}

// ---------------------------------------------------------------------------
// Webhook verifier
// ---------------------------------------------------------------------------

describe('createMoxWebhookRequestVerifier', () => {
  const body = '{"Event":"delivered"}';
  const nowSec = 1_800_000_000;
  const now = () => nowSec * 1000;

  it('fails closed when no secret is configured', () => {
    for (const secret of [undefined, '', '   ', '\n\t']) {
      const verifier = createMoxWebhookRequestVerifier({ secret, now });
      const result = verifier.verify(body, {
        'x-mox-signature': signMoxWebhookPayload(body, 'anything', { timestampSec: nowSec }),
        'x-mox-timestamp': String(nowSec),
      });
      expect(result).toEqual({ valid: false, reason: 'WEBHOOK_SECRET_NOT_CONFIGURED' });
    }
  });

  it('requires a signature and a timestamp', () => {
    const verifier = createMoxWebhookRequestVerifier({ secret: SECRET, now });
    expect(verifier.verify(body, { 'x-mox-timestamp': String(nowSec) }).reason).toBe('MISSING_SIGNATURE');
    // A signature over the body alone (the old format) is refused without a timestamp.
    expect(verifier.verify(body, { 'x-mox-signature': signMoxWebhookPayload(body, SECRET) }).reason).toBe(
      'MISSING_TIMESTAMP',
    );
    expect(
      verifier.verify(body, { 'x-mox-signature': signMoxWebhookPayload(body, SECRET), 'x-mox-timestamp': 'soon' })
        .reason,
    ).toBe('INVALID_TIMESTAMP');
  });

  it('rejects a timestamp outside the 300 s skew window', () => {
    const verifier = createMoxWebhookRequestVerifier({ secret: SECRET, now });
    for (const ts of [nowSec - 301, nowSec + 301]) {
      const result = verifier.verify(body, {
        'x-mox-signature': signMoxWebhookPayload(body, SECRET, { timestampSec: ts }),
        'x-mox-timestamp': String(ts),
      });
      expect(result.valid).toBe(false);
      expect(result.reason).toBe('TIMESTAMP_OUT_OF_WINDOW');
    }
  });

  it('accepts a valid request in both signature formats and refuses a replay', () => {
    const verifier = createMoxWebhookRequestVerifier({ secret: SECRET, now });
    const ts = nowSec - 10;
    const prefixed = signMoxWebhookPayload(body, SECRET, { timestampSec: ts, prefix: 'sha256=' });
    expect(verifier.verify(body, { 'x-mox-signature': prefixed, 'x-mox-timestamp': String(ts) })).toEqual({
      valid: true,
    });
    expect(verifier.verify(body, { 'x-mox-signature': prefixed, 'x-mox-timestamp': String(ts) }).reason).toBe(
      'REPLAYED_SIGNATURE',
    );
    // The bare-hex form of the same digest is the same request and is a replay too.
    const bare = signMoxWebhookPayload(body, SECRET, { timestampSec: ts, prefix: '' });
    expect(verifier.verify(body, { 'x-mox-signature': bare, 'x-mox-timestamp': String(ts) }).reason).toBe(
      'REPLAYED_SIGNATURE',
    );
    // A fresh timestamp is a new request.
    const ts2 = nowSec - 5;
    const bare2 = signMoxWebhookPayload(body, SECRET, { timestampSec: ts2, prefix: '' });
    expect(verifier.verify(body, { 'x-mox-signature': bare2, 'x-mox-timestamp': String(ts2) }).valid).toBe(true);
  });

  it('rejects a body or timestamp that does not match the signature', () => {
    const verifier = createMoxWebhookRequestVerifier({ secret: SECRET, now });
    const sig = signMoxWebhookPayload(body, SECRET, { timestampSec: nowSec });
    expect(verifier.verify('{"Event":"failed"}', { 'x-mox-signature': sig, 'x-mox-timestamp': String(nowSec) }).valid).toBe(
      false,
    );
    expect(verifier.verify(body, { 'x-mox-signature': sig, 'x-mox-timestamp': String(nowSec - 1) }).valid).toBe(false);
  });

  it('keeps the replay cache bounded', () => {
    const verifier = createMoxWebhookRequestVerifier({ secret: SECRET, now, maxReplayEntries: 2 });
    const sign = (ts: number) => ({
      'x-mox-signature': signMoxWebhookPayload(body, SECRET, { timestampSec: ts }),
      'x-mox-timestamp': String(ts),
    });
    expect(verifier.verify(body, sign(nowSec - 3)).valid).toBe(true);
    expect(verifier.verify(body, sign(nowSec - 2)).valid).toBe(true);
    expect(verifier.verify(body, sign(nowSec - 1)).valid).toBe(true);
    // The newest entries are still remembered after eviction.
    expect(verifier.verify(body, sign(nowSec - 1)).reason).toBe('REPLAYED_SIGNATURE');
  });
});

// ---------------------------------------------------------------------------
// HTTP routes
// ---------------------------------------------------------------------------

// A distinct delivery per queue id: bearer deliveries are replay-checked, so a test that sends
// several accepted bearer requests to one server needs a different body for each.
const outgoingBodyFor = (queueMsgId: number): string =>
  JSON.stringify({
    Version: 0,
    Event: 'delivered',
    DSN: false,
    Suppressing: false,
    QueueMsgID: queueMsgId,
    FromID: 'from-1',
    MessageID: '<relay-test@quantmail.in>',
    Subject: 'Relay test',
    WebhookQueued: '2026-12-06T10:00:00Z',
    Error: '',
    Extra: {},
  });
const outgoingBody = outgoingBodyFor(7);

describe('webhook and ingest routes', () => {
  it('rejects an unsigned outgoing webhook with 401', async () => {
    const { url } = await bootApp();
    const res = await fetch(`${url}/v1/webhooks/mox/outgoing?ownerId=usr_victim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: outgoingBody,
    });
    expect(res.status).toBe(401);
    const json = (await res.json()) as { error: { code: string; reason: string } };
    expect(json.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');
    expect(json.error.reason).toBe('MISSING_SIGNATURE');
  });

  it('rejects every outgoing webhook when no secret is configured', async () => {
    const { url } = await bootApp(false);
    const res = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
      method: 'POST',
      headers: signedHeaders(outgoingBody),
      body: outgoingBody,
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('WEBHOOK_SECRET_NOT_CONFIGURED');
  });

  it('accepts a signed outgoing webhook once and refuses the replay', async () => {
    const { url } = await bootApp();
    const headers = signedHeaders(outgoingBody);
    const first = await fetch(`${url}/v1/webhooks/mox/outgoing`, { method: 'POST', headers, body: outgoingBody });
    expect(first.status).toBe(200);
    const replay = await fetch(`${url}/v1/webhooks/mox/outgoing`, { method: 'POST', headers, body: outgoingBody });
    expect(replay.status).toBe(401);
    expect(((await replay.json()) as { error: { reason: string } }).error.reason).toBe('REPLAYED_SIGNATURE');
  });

  it('rejects an unsigned inbound Mox webhook with 401', async () => {
    const { url } = await bootApp();
    const res = await fetch(`${url}/v1/webhooks/mox`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { reason: string } }).error.reason).toBe('MISSING_SIGNATURE');
  });

  it('refuses ingest into another owner with 403 OWNER_MISMATCH and allows the caller own mailbox', async () => {
    const { app, url } = await bootApp();
    const auth = `Bearer ${app.developerApi.createApiKey('usr_founder', { name: 'ingest test' }).token}`;
    const message = {
      accountId: 'acc_relay',
      from: 'Sender <sender@example.org>',
      to: ['founder@quantmail.in'],
      subject: 'Ingest owner check',
      body: 'hello',
    };

    const foreign = await fetch(`${url}/v1/mail/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: auth },
      body: JSON.stringify({ ...message, ownerId: 'usr_victim' }),
    });
    expect(foreign.status).toBe(403);
    expect(((await foreign.json()) as { error: { code: string } }).error.code).toBe('OWNER_MISMATCH');

    // A signed request does not lift the owner check for an authenticated caller.
    const signedBody = JSON.stringify({ ...message, ownerId: 'usr_victim' });
    const signedForeign = await fetch(`${url}/v1/mail/ingest`, {
      method: 'POST',
      headers: { ...signedHeaders(signedBody), authorization: auth },
      body: signedBody,
    });
    expect(signedForeign.status).toBe(403);

    const own = await fetch(`${url}/v1/mail/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: auth },
      body: JSON.stringify(message),
    });
    expect(own.status).toBe(201);
  });

  it('rejects a non-object ingest body with 400', async () => {
    const { app, url } = await bootApp();
    const auth = `Bearer ${app.developerApi.createApiKey('usr_founder', { name: 'ingest body test' }).token}`;
    for (const body of ['null', '[]', '"text"', '42']) {
      const res = await fetch(`${url}/v1/mail/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: auth },
        body,
      });
      expect(res.status, body).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code, body).toBe('INVALID_INGEST_BODY');
    }
  });

  it('shares one replay cache across webhook routes', async () => {
    const { url } = await bootApp();
    const body = JSON.stringify({
      Version: 0,
      From: [{ Name: 'Sender', Address: 'sender@example.org' }],
      To: [{ Address: 'founder@quantmail.in' }],
      CC: [],
      Subject: 'Shared replay cache',
      MessageID: '<shared-replay@example.org>',
      Text: 'hello',
      HTML: '',
      Structure: { ContentType: 'text/plain', Parts: [] },
      Meta: {
        MailFrom: 'sender@example.org',
        MailFromValidated: true,
        MsgFromValidated: true,
        RcptTo: 'founder@quantmail.in',
        DKIMVerifiedDomains: [],
        RemoteIP: '192.0.2.1',
        MailboxName: 'INBOX',
        Automated: false,
      },
    });
    const headers = signedHeaders(body);
    const first = await fetch(`${url}/v1/webhooks/mox`, { method: 'POST', headers, body });
    expect(first.status).toBe(201);
    const replay = await fetch(`${url}/v1/mail/ingest`, { method: 'POST', headers, body });
    expect(replay.status).toBe(401);
    expect(((await replay.json()) as { error: { reason: string } }).error.reason).toBe('REPLAYED_SIGNATURE');
  });
});

// Mox does not sign webhooks; its webhook config only adds a static Authorization header.
describe('Mox webhook Authorization header', () => {
  const inboundBody = JSON.stringify({
    Version: 0,
    From: [{ Name: 'Sender', Address: 'sender@example.org' }],
    To: [{ Address: 'founder@quantmail.in' }],
    CC: [],
    Subject: 'Bearer webhook',
    MessageID: '<bearer-webhook@example.org>',
    Text: 'hello',
    HTML: '',
    Structure: { ContentType: 'text/plain', Parts: [] },
    Meta: {
      MailFrom: 'sender@example.org',
      MailFromValidated: true,
      MsgFromValidated: true,
      RcptTo: 'founder@quantmail.in',
      DKIMVerifiedDomains: [],
      RemoteIP: '192.0.2.1',
      MailboxName: 'INBOX',
      Automated: false,
    },
  });
  const bearer = (token: string) => ({ 'content-type': 'application/json', authorization: `Bearer ${token}` });

  async function bootProdApp() {
    const app = createQuantMailServer({
      moxClient: new InMemoryMoxClient(),
      moxWebhookSecret: SECRET,
      moxWebhookBearerToken: BEARER,
      authSecret: 'relay-test-auth-secret-2026-long-enough',
      requireAuth: true,
    });
    apps.push(app);
    const { url } = await app.listen(0, '127.0.0.1');
    return { app, url };
  }

  it('accepts Bearer <MOX_WEBHOOK_BEARER_TOKEN> on the outgoing and inbound routes', async () => {
    const { url } = await bootApp();
    const outgoing = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
      method: 'POST',
      headers: bearer(BEARER),
      body: outgoingBody,
    });
    expect(outgoing.status).toBe(200);
    const inbound = await fetch(`${url}/v1/webhooks/mox`, { method: 'POST', headers: bearer(BEARER), body: inboundBody });
    expect(inbound.status).toBe(201);
  });

  it('accepts the bearer token when session auth is enforced (production mode)', async () => {
    const { url } = await bootProdApp();
    const res = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
      method: 'POST',
      headers: bearer(BEARER),
      body: outgoingBody,
    });
    expect(res.status).toBe(200);
  });

  it('rejects a wrong Bearer token with 401', async () => {
    const { url } = await bootProdApp();
    const res = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
      method: 'POST',
      headers: bearer(`${BEARER}-wrong`),
      body: outgoingBody,
    });
    expect(res.status).toBe(401);
    const json = (await res.json()) as { error: { code: string; reason: string } };
    expect(json.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');
    expect(json.error.reason).toBe('BEARER_TOKEN_MISMATCH');
  });

  it('does not accept a user session or API key in place of the webhook secret', async () => {
    const { app, url } = await bootApp();
    const apiKey = app.developerApi.createApiKey('usr_founder', { name: 'not a webhook secret' }).token;
    const res = await fetch(`${url}/v1/webhooks/mox`, { method: 'POST', headers: bearer(apiKey), body: inboundBody });
    expect(res.status).toBe(401);
  });

  it('rejects a Bearer request when no webhook secret is configured', async () => {
    const { url } = await bootApp(false);
    const res = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
      method: 'POST',
      headers: bearer(BEARER),
      body: outgoingBody,
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('WEBHOOK_SECRET_NOT_CONFIGURED');
  });

  it('holds a request that carries x-mox-signature to the HMAC check even with a valid Bearer', async () => {
    const { url } = await bootApp();
    const headers: Record<string, string> = {
      ...signedHeaders(outgoingBody),
      authorization: `Bearer ${BEARER}`,
      'x-mox-signature': 'sha256=' + '0'.repeat(64),
    };
    const res = await fetch(`${url}/v1/webhooks/mox/outgoing`, { method: 'POST', headers, body: outgoingBody });
    expect(res.status).toBe(401);
  });

  // Review additions (independent security review of 5aeb389).

  it('matches the Bearer scheme case-insensitively and trims surrounding whitespace', async () => {
    const { url } = await bootApp();
    const variants = [`bearer ${BEARER}`, `BEARER ${BEARER}`, `  Bearer   ${BEARER}  `];
    for (const [index, authorization] of variants.entries()) {
      const res = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization },
        body: outgoingBodyFor(100 + index),
      });
      expect(res.status, authorization).toBe(200);
    }
  });

  it('rejects an empty Bearer token, a bare secret without a scheme, and other schemes', async () => {
    const { url } = await bootApp();
    const basic = `Basic ${Buffer.from(`mox:${BEARER}`).toString('base64')}`;
    for (const authorization of ['Bearer', 'Bearer    ', BEARER, basic, `Token ${BEARER}`]) {
      const res = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization },
        body: outgoingBody,
      });
      expect(res.status, authorization).toBe(401);
      expect(((await res.json()) as { error: { code: string } }).error.code, authorization).toBe(
        'INVALID_WEBHOOK_SIGNATURE',
      );
    }
  });

  it('holds the inbound route to the HMAC check when a valid Bearer comes with a bad or empty signature', async () => {
    const { url } = await bootApp();
    for (const signature of ['sha256=' + '0'.repeat(64), '']) {
      const res = await fetch(`${url}/v1/webhooks/mox`, {
        method: 'POST',
        headers: {
          ...signedHeaders(inboundBody),
          authorization: `Bearer ${BEARER}`,
          'x-mox-signature': signature,
        },
        body: inboundBody,
      });
      expect(res.status, JSON.stringify(signature)).toBe(401);
    }
  });

  it('does not accept a valid user session JWT in place of the webhook secret', async () => {
    const authSecret = 'relay-test-auth-secret-2026-long-enough';
    const { url } = await bootProdApp();
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const nowSec = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(
      JSON.stringify({ sub: 'usr_founder', ownerId: 'usr_founder', iat: nowSec, exp: nowSec + 3600, jti: 'review-jti' }),
    ).toString('base64url');
    const sig = createHmac('sha256', authSecret).update(`${header}.${payload}`).digest('base64url');
    const session = `${header}.${payload}.${sig}`;

    // Control: the token is a real session on a protected route.
    const control = await fetch(`${url}/v1/accounts`, { headers: { authorization: `Bearer ${session}` } });
    expect(control.status).not.toBe(401);

    for (const path of ['/v1/webhooks/mox', '/v1/webhooks/mox/outgoing']) {
      const res = await fetch(`${url}${path}`, {
        method: 'POST',
        headers: bearer(session),
        body: path.endsWith('outgoing') ? outgoingBody : inboundBody,
      });
      expect(res.status, path).toBe(401);
    }
  });

  it('does not accept a valid API key sent as x-api-key on the webhook routes', async () => {
    const { app, url } = await bootProdApp();
    const apiKey = app.developerApi.createApiKey('usr_founder', { name: 'x-api-key is not a webhook secret' }).token;
    for (const path of ['/v1/webhooks/mox', '/v1/webhooks/mox/outgoing']) {
      const res = await fetch(`${url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
        body: path.endsWith('outgoing') ? outgoingBody : inboundBody,
      });
      expect(res.status, path).toBe(401);
    }
  });

  it('does not echo the Authorization value or the secret in the error response', async () => {
    const { url } = await bootApp();
    const attempt = `${BEARER.slice(0, -1)}X`;
    const res = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
      method: 'POST',
      headers: bearer(attempt),
      body: outgoingBody,
    });
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).not.toContain(attempt);
    expect(text).not.toContain(BEARER);
    expect(text).not.toContain(SECRET);
  });

  // Was a skipped repro on 5aeb389: a whitespace-only MOX_WEBHOOK_SECRET counted as configured
  // and an HMAC keyed with it was accepted. The secret is now trimmed where it is read.
  it('treats a whitespace-only webhook secret as not configured', async () => {
    const app = createQuantMailServer({ moxClient: new InMemoryMoxClient(), moxWebhookSecret: '   ' });
    apps.push(app);
    const { url } = await app.listen(0, '127.0.0.1');
    const ts = Math.floor(Date.now() / 1000);
    const signed = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-mox-signature': signMoxWebhookPayload(outgoingBody, '   ', { timestampSec: ts }),
        'x-mox-timestamp': String(ts),
      },
      body: outgoingBody,
    });
    expect(signed.status).toBe(401);
    expect(((await signed.json()) as { error: { code: string } }).error.code).toBe('WEBHOOK_SECRET_NOT_CONFIGURED');
    const bearerRes = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
      method: 'POST',
      headers: bearer('anything'),
      body: outgoingBody,
    });
    expect(((await bearerRes.json()) as { error: { code: string } }).error.code).toBe('WEBHOOK_SECRET_NOT_CONFIGURED');
  });

  async function bootWith(deps: { moxWebhookSecret?: string; moxWebhookBearerToken?: string }) {
    const app = createQuantMailServer({ moxClient: new InMemoryMoxClient(), ...deps });
    apps.push(app);
    const { url } = await app.listen(0, '127.0.0.1');
    return { app, url };
  }

  it('trims a trailing newline from both env values (HMAC and bearer paths still work)', async () => {
    process.env['MOX_WEBHOOK_SECRET'] = `${SECRET}\n`;
    process.env['MOX_WEBHOOK_BEARER_TOKEN'] = `${BEARER}\r\n`;
    const { url } = await bootWith({});
    // The HMAC is keyed with the trimmed secret.
    const signed = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
      method: 'POST',
      headers: signedHeaders(outgoingBody),
      body: outgoingBody,
    });
    expect(signed.status).toBe(200);
    const viaBearer = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
      method: 'POST',
      headers: bearer(BEARER),
      body: outgoingBody,
    });
    expect(viaBearer.status).toBe(200);
  });

  it('disables the bearer path when MOX_WEBHOOK_BEARER_TOKEN is whitespace-only', async () => {
    const { url } = await bootWith({ moxWebhookSecret: SECRET, moxWebhookBearerToken: ' \t\n ' });
    for (const token of [' ', 'anything', BEARER]) {
      const res = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: outgoingBody,
      });
      expect(res.status, token).toBe(401);
      const json = (await res.json()) as { error: { code: string; reason: string } };
      expect(json.error.code, token).toBe('INVALID_WEBHOOK_SIGNATURE');
      expect(json.error.reason, token).toBe('NO_GATEWAY_AUTH_CONFIGURED');
    }
    // The HMAC path is unaffected.
    const signed = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
      method: 'POST',
      headers: signedHeaders(outgoingBody),
      body: outgoingBody,
    });
    expect(signed.status).toBe(200);
  });

  it('rejects Bearer <MOX_WEBHOOK_SECRET> when MOX_WEBHOOK_BEARER_TOKEN is unset', async () => {
    process.env['MOX_WEBHOOK_SECRET'] = SECRET;
    const { url } = await bootWith({});
    for (const path of ['/v1/webhooks/mox', '/v1/webhooks/mox/outgoing']) {
      const res = await fetch(`${url}${path}`, {
        method: 'POST',
        headers: bearer(SECRET),
        body: path.endsWith('outgoing') ? outgoingBody : inboundBody,
      });
      expect(res.status, path).toBe(401);
      expect(((await res.json()) as { error: { code: string } }).error.code, path).toBe('INVALID_WEBHOOK_SIGNATURE');
    }
  });

  it('does not accept the bearer token as an HMAC key for /v1/mail/ingest', async () => {
    const { url } = await bootWith({ moxWebhookSecret: SECRET, moxWebhookBearerToken: BEARER });
    const ts = Math.floor(Date.now() / 1000);
    const res = await fetch(`${url}/v1/mail/ingest`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-mox-signature': signMoxWebhookPayload(inboundBody, BEARER, { timestampSec: ts }),
        'x-mox-timestamp': String(ts),
      },
      body: inboundBody,
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { reason: string } }).error.reason).toBe('SIGNATURE_MISMATCH');
  });

  it('accepts a bearer-only configuration and still fails closed for unsigned, unauthenticated requests', async () => {
    const { url } = await bootWith({ moxWebhookBearerToken: BEARER });
    const ok = await fetch(`${url}/v1/webhooks/mox/outgoing`, { method: 'POST', headers: bearer(BEARER), body: outgoingBody });
    expect(ok.status).toBe(200);
    const bare = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: outgoingBody,
    });
    expect(bare.status).toBe(401);
    // With no HMAC secret, no signature can verify.
    const signed = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
      method: 'POST',
      headers: signedHeaders(outgoingBody),
      body: outgoingBody,
    });
    expect(signed.status).toBe(401);
    expect(((await signed.json()) as { error: { code: string } }).error.code).toBe('WEBHOOK_SECRET_NOT_CONFIGURED');
  });

  it('rejects a length-mismatched bearer token', async () => {
    const { url } = await bootApp();
    for (const token of [BEARER.slice(0, -1), `${BEARER}x`, 'x', BEARER.repeat(4)]) {
      const res = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
        method: 'POST',
        headers: bearer(token),
        body: outgoingBody,
      });
      expect(res.status, token).toBe(401);
      expect(((await res.json()) as { error: { reason: string } }).error.reason, token).toBe('BEARER_TOKEN_MISMATCH');
    }
  });
});

describe('Mox webhook helpers', () => {
  it('verifyMoxWebhookSignature rejects a key that is empty after trimming', () => {
    const body = '{"x":1}';
    for (const key of ['   ', '\n', Buffer.from(' \t ')]) {
      const sig = signMoxWebhookPayload(body, key);
      expect(verifyMoxWebhookSignature(body, sig, key)).toEqual({
        valid: false,
        algorithm: 'hmac-sha256',
        reason: 'EMPTY_SECRET',
      });
    }
  });

  it('verifyMoxWebhookGatewayAuth compares bearer tokens of any length without throwing', () => {
    expect(verifyMoxWebhookGatewayAuth(`Bearer ${BEARER}`, { bearerToken: BEARER })).toEqual({
      valid: true,
      scheme: 'bearer',
    });
    expect(verifyMoxWebhookGatewayAuth(`Bearer ${BEARER}`, { bearerToken: `\n${BEARER}\n` }).valid).toBe(true);
    for (const token of ['a', BEARER.slice(1), `${BEARER}${BEARER}`]) {
      expect(verifyMoxWebhookGatewayAuth(`Bearer ${token}`, { bearerToken: BEARER }).reason).toBe(
        'BEARER_TOKEN_MISMATCH',
      );
    }
    // A whitespace-only configured token disables the bearer scheme.
    expect(verifyMoxWebhookGatewayAuth('Bearer x', { bearerToken: '   ' }).reason).toBe('NO_GATEWAY_AUTH_CONFIGURED');
  });

  it('verifyMoxWebhookGatewayAuth checks Basic credentials of mismatched lengths', () => {
    const basicAuth = { username: 'mox', password: 'pw-2026' };
    const encode = (value: string) => `Basic ${Buffer.from(value).toString('base64')}`;
    expect(verifyMoxWebhookGatewayAuth(encode('mox:pw-2026'), { basicAuth }).valid).toBe(true);
    for (const creds of ['mo:pw-2026', 'mox:pw', 'moxx:pw-2026x']) {
      expect(verifyMoxWebhookGatewayAuth(encode(creds), { basicAuth }).reason, creds).toBe('BASIC_CREDENTIALS_MISMATCH');
    }
  });
});

// ---------------------------------------------------------------------------
// pinnedFetch
// ---------------------------------------------------------------------------

describe('pinnedFetch', () => {
  it('refuses loopback and localhost targets', async () => {
    for (const target of ['http://127.0.0.1:1/api', 'http://localhost:1/api', 'http://[::1]:1/api', 'http://10.0.0.1:1/']) {
      await expect(pinnedFetch(target), target).rejects.toMatchObject({ code: 'HOST_NOT_ALLOWED' });
    }
  });

  it('returns a redirect as-is instead of following it', async () => {
    process.env['QUANTMAIL_ALLOW_PRIVATE_HOSTS'] = '1';
    let hits = 0;
    const server = createHttpServer((req, res) => {
      hits += 1;
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    });
    netServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;

    const res = await pinnedFetch(`http://127.0.0.1:${port}/start`);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('http://169.254.169.254/latest/meta-data/');
    expect(hits).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// MX address guard
// ---------------------------------------------------------------------------

describe('resolvePublicMxAddress', () => {
  it('refuses private, loopback, link-local and localhost MX targets', async () => {
    for (const host of ['127.0.0.1', '10.1.2.3', '192.168.0.10', '169.254.169.254', '[::1]', 'localhost', 'mx.localhost']) {
      await expect(resolvePublicMxAddress(host), host).rejects.toMatchObject({ code: 'SMTP_MX_NOT_ALLOWED' });
    }
  });

  it('returns a public IP literal unchanged without a DNS lookup', async () => {
    await expect(resolvePublicMxAddress('93.184.216.34')).resolves.toBe('93.184.216.34');
  });

  it('stops the engine from connecting to a private MX', async () => {
    let connections = 0;
    const listener = createNetServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    netServers.push(listener);
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', () => resolve()));
    const { port } = listener.address() as AddressInfo;

    const engine = new SovereignMailEngine({
      mxResolver: async () => ['127.0.0.1'],
      mxPorts: [port],
      mxAddressGuard: resolvePublicMxAddress,
      starttls: 'off',
      timeoutMs: 2000,
      maxAttempts: 1,
      retryBaseMs: 10,
    });
    try {
      await expect(
        engine.sendMessage({ from: 'alex@quantmail.in', to: ['victim@internal.example'], subject: 's', text: 'x' }),
      ).rejects.toThrow(/public address/);
      expect(connections).toBe(0);
    } finally {
      engine.close();
    }
  });

  it('connects to the address the guard checked, not a second lookup of the MX name', async () => {
    const received: InboundEnvelope[] = [];
    const inbound = new SmtpInboundServer({
      port: 0,
      host: '127.0.0.1',
      localDomains: ['pinned.example'],
      onMessage: (env) => {
        received.push(env);
      },
    });
    smtpServers.push(inbound);
    const { port } = await inbound.listen();
    const checked: string[] = [];

    const engine = new SovereignMailEngine({
      // .invalid never resolves (RFC 6761): delivery only works if the checked IP is used.
      mxResolver: async () => ['mx.pinned.invalid'],
      mxPorts: [port],
      mxAddressGuard: async (host) => {
        checked.push(host);
        return '127.0.0.1';
      },
      starttls: 'off',
      timeoutMs: 3000,
      maxAttempts: 1,
      retryBaseMs: 10,
    });
    try {
      const result = await engine.sendMessage({
        from: 'alex@quantmail.in',
        to: ['bob@pinned.example'],
        subject: 'pinned',
        text: 'x',
      });
      expect(result.status).toBe('ACCEPTED');
      expect(checked).toEqual(['mx.pinned.invalid']);
      expect(received).toHaveLength(1);
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// SMTP listener limits
// ---------------------------------------------------------------------------

interface SmtpClient {
  socket: Socket;
  lines: string[];
  closed: Promise<void>;
  waitFor(pattern: RegExp, timeoutMs?: number): Promise<string>;
}

async function startSmtp(options: Partial<SmtpInboundServerOptions> & Pick<SmtpInboundServerOptions, 'onMessage'>) {
  const server = new SmtpInboundServer({
    port: 0,
    host: '127.0.0.1',
    heloName: 'mx.test.local',
    localDomains: ['quantmail.in'],
    timeoutMs: 10_000,
    ...options,
  });
  smtpServers.push(server);
  const { port } = await server.listen();
  return port;
}

async function connectSmtp(port: number): Promise<SmtpClient> {
  const socket = netConnect({ port, host: '127.0.0.1' });
  clients.push(socket);
  const lines: string[] = [];
  let pending = '';
  let cursor = 0;
  const listeners = new Set<() => void>();
  socket.on('data', (chunk: Buffer) => {
    pending += chunk.toString('utf8');
    let index = pending.indexOf('\r\n');
    while (index !== -1) {
      lines.push(pending.slice(0, index));
      pending = pending.slice(index + 2);
      index = pending.indexOf('\r\n');
    }
    for (const notify of listeners) notify();
  });
  socket.on('error', () => undefined);
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));

  const waitFor = (pattern: RegExp, timeoutMs = 3000): Promise<string> =>
    new Promise((resolve, reject) => {
      const check = (): boolean => {
        while (cursor < lines.length) {
          const line = lines[cursor++]!;
          if (pattern.test(line)) {
            listeners.delete(onData);
            clearTimeout(timer);
            resolve(line);
            return true;
          }
        }
        return false;
      };
      const onData = (): void => {
        check();
      };
      const timer = setTimeout(() => {
        listeners.delete(onData);
        reject(new Error(`timed out waiting for ${pattern}; got ${JSON.stringify(lines)}`));
      }, timeoutMs);
      if (!check()) listeners.add(onData);
    });

  await waitFor(/^220 /);
  return { socket, lines, closed, waitFor };
}

describe('SMTP listener limits', () => {
  it('closes the session on a command line longer than 8 KB', async () => {
    const port = await startSmtp({ onMessage: () => undefined });
    const client = await connectSmtp(port);
    client.socket.write(`EHLO ${'a'.repeat(SMTP_MAX_COMMAND_LINE_BYTES + 100)}\r\n`);
    await expect(client.waitFor(/^500 /)).resolves.toBe('500 5.5.2 Line too long');
    await client.closed;
  });

  it('closes the session on an unterminated line past 8 KB', async () => {
    const port = await startSmtp({ onMessage: () => undefined });
    const client = await connectSmtp(port);
    client.socket.write('X'.repeat(SMTP_MAX_COMMAND_LINE_BYTES + 100));
    await expect(client.waitFor(/^500 /)).resolves.toBe('500 5.5.2 Line too long');
    await client.closed;
  });

  it('accepts a message under maxMessageBytes and refuses one over it with 552', async () => {
    const received: InboundEnvelope[] = [];
    const port = await startSmtp({
      maxMessageBytes: 1024,
      onMessage: (env) => {
        received.push(env);
      },
    });

    const ok = await connectSmtp(port);
    ok.socket.write('EHLO client.test\r\nMAIL FROM:<a@example.org>\r\nRCPT TO:<b@quantmail.in>\r\nDATA\r\n');
    await ok.waitFor(/^354 /);
    ok.socket.write('Subject: small\r\n\r\nshort body\r\n.\r\n');
    await expect(ok.waitFor(/^250 2\.0\.0 /)).resolves.toContain('accepted');
    expect(received).toHaveLength(1);

    const big = await connectSmtp(port);
    big.socket.write('EHLO client.test\r\nMAIL FROM:<a@example.org>\r\nRCPT TO:<b@quantmail.in>\r\nDATA\r\n');
    await big.waitFor(/^354 /);
    // Many short lines: the running byte counter, not one long line, trips the limit.
    big.socket.write(`${'0123456789012345678901234567890123456789\r\n'.repeat(40)}.\r\n`);
    await expect(big.waitFor(/^552 /)).resolves.toBe('552 5.3.4 Message exceeds maximum size');
    await big.closed;
    expect(received).toHaveLength(1);
  });

  it('processes pipelined commands strictly in order', async () => {
    const received: InboundEnvelope[] = [];
    const port = await startSmtp({
      isKnownRecipient: async (address) => {
        // The first recipient check is slow; a concurrent drain would answer the second first.
        if (address.startsWith('b@')) await new Promise((resolve) => setTimeout(resolve, 50));
        return true;
      },
      onMessage: (env) => {
        received.push(env);
      },
    });
    const client = await connectSmtp(port);
    const start = client.lines.length;
    client.socket.write('EHLO client.test\r\nMAIL FROM:<a@example.org>\r\nRCPT TO:<b@quantmail.in>\r\n');
    await new Promise((resolve) => setTimeout(resolve, 10));
    client.socket.write('RCPT TO:<c@quantmail.in>\r\nDATA\r\nSubject: order\r\n\r\nbody\r\n.\r\nQUIT\r\n');
    await client.waitFor(/^221 /);

    const replies = client.lines.slice(start).filter((line) => !line.startsWith('250-'));
    expect(replies.map((line) => line.slice(0, 9))).toEqual([
      expect.stringMatching(/^250 /),
      '250 2.1.0',
      '250 2.1.5',
      '250 2.1.5',
      '354 End d',
      '250 2.0.0',
      '221 2.0.0',
    ]);
    expect(received).toHaveLength(1);
    expect(received[0]!.recipients).toEqual(['b@quantmail.in', 'c@quantmail.in']);
  });

  it('closes a session that pipelines past the backlog cap while a line is pending', async () => {
    const port = await startSmtp({
      maxMessageBytes: 1024,
      isKnownRecipient: async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return true;
      },
      onMessage: () => undefined,
    });
    const client = await connectSmtp(port);
    client.socket.write('EHLO client.test\r\nMAIL FROM:<a@example.org>\r\nRCPT TO:<b@quantmail.in>\r\n');
    await new Promise((resolve) => setTimeout(resolve, 30));
    client.socket.write('NOOP\r\n'.repeat(2000));
    await expect(client.waitFor(/^421 /)).resolves.toBe('421 4.7.0 Too much pipelined input, closing connection');
    await client.closed;
  });
});
