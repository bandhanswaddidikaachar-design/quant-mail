import { afterEach, describe, expect, it } from 'vitest';
import { createQuantMailServer, InMemoryMoxClient, type QuantMailServerInstance } from '../src/index.js';
import {
  DEFAULT_SEND_LIMIT_PER_DAY,
  DEFAULT_SEND_LIMIT_PER_HOUR,
  createSendRateLimiter,
  parseSendLimit,
} from '../src/send-rate-limit.js';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

describe('send rate limiter', () => {
  it('defaults to 60 per hour and 300 per day', () => {
    const limiter = createSendRateLimiter();
    expect(limiter.perHour).toBe(DEFAULT_SEND_LIMIT_PER_HOUR);
    expect(limiter.perDay).toBe(DEFAULT_SEND_LIMIT_PER_DAY);
    expect([limiter.perHour, limiter.perDay]).toEqual([60, 300]);
  });

  it('parses env values and falls back on anything that is not a positive integer', () => {
    expect(parseSendLimit('25', 60)).toBe(25);
    expect(parseSendLimit(undefined, 60)).toBe(60);
    for (const bad of ['', '0', '-3', '1.5', 'abc', 'NaN']) expect(parseSendLimit(bad, 60)).toBe(60);
  });

  it('blocks the send after the hourly limit and reports the wait until the window resets', () => {
    let now = 1_000_000;
    const limiter = createSendRateLimiter({ perHour: 2, perDay: 100, now: () => now });
    expect(limiter.consume('u1').ok).toBe(true);
    expect(limiter.consume('u1').ok).toBe(true);
    now += 10 * 60_000;
    const blocked = limiter.consume('u1');
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.window).toBe('hour');
      expect(blocked.max).toBe(2);
      expect(blocked.retryAfterSeconds).toBe(50 * 60);
    }
    now += 50 * 60_000;
    expect(limiter.consume('u1').ok).toBe(true);
  });

  it('enforces the daily limit across hourly windows', () => {
    let now = 0;
    const limiter = createSendRateLimiter({ perHour: 10, perDay: 3, now: () => now });
    for (let i = 0; i < 3; i += 1) {
      expect(limiter.consume('u1').ok).toBe(true);
      now += HOUR;
    }
    const blocked = limiter.consume('u1');
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.window).toBe('day');
      expect(blocked.max).toBe(3);
      expect(blocked.retryAfterSeconds).toBe((DAY - 3 * HOUR) / 1000);
    }
  });

  it('keeps owners separate and ignores case and padding in the owner id', () => {
    const limiter = createSendRateLimiter({ perHour: 1, perDay: 5 });
    expect(limiter.consume('Alice').ok).toBe(true);
    expect(limiter.consume(' alice ').ok).toBe(false);
    expect(limiter.consume('bob').ok).toBe(true);
  });

  it('reserves a batch all-or-nothing', () => {
    const limiter = createSendRateLimiter({ perHour: 5, perDay: 50 });
    expect(limiter.consume('u1', 3).ok).toBe(true);
    expect(limiter.consume('u1', 3).ok).toBe(false);
    // The rejected batch used nothing: two more still fit.
    expect(limiter.consume('u1', 2).ok).toBe(true);
    expect(limiter.consume('u1').ok).toBe(false);
  });

  it('refunds units that were not sent, and never more than were reserved', () => {
    const limiter = createSendRateLimiter({ perHour: 3, perDay: 50 });
    const batch = limiter.consume('u1', 3);
    expect(batch.ok).toBe(true);
    if (batch.ok) {
      batch.refund(2);
      batch.refund(5);
      batch.refund();
    }
    expect(limiter.consume('u1', 3).ok).toBe(true);
    expect(limiter.consume('u1').ok).toBe(false);
  });

  it('does not refund into a window that has already rolled over', () => {
    let now = 0;
    const limiter = createSendRateLimiter({ perHour: 2, perDay: 50, now: () => now });
    const first = limiter.consume('u1');
    now += HOUR;
    expect(limiter.consume('u1').ok).toBe(true);
    if (first.ok) first.refund();
    // The new hour holds one send; the stale refund did not take it back.
    expect(limiter.consume('u1').ok).toBe(true);
    expect(limiter.consume('u1').ok).toBe(false);
  });

  it('treats zero or invalid units as a no-op', () => {
    const limiter = createSendRateLimiter({ perHour: 1, perDay: 1 });
    expect(limiter.consume('u1', 0).ok).toBe(true);
    expect(limiter.consume('u1', -2).ok).toBe(true);
    expect(limiter.consume('u1').ok).toBe(true);
    expect(limiter.consume('u1').ok).toBe(false);
  });
});

describe('POST send routes are rate limited per owner', () => {
  const apps: QuantMailServerInstance[] = [];
  afterEach(async () => {
    while (apps.length > 0) await apps.pop()?.close();
  });

  const json = { 'content-type': 'application/json' };

  async function boot(perHour: number, perDay = 100) {
    const moxClient = new InMemoryMoxClient();
    const app = createQuantMailServer({ moxClient, sendLimits: { perHour, perDay } });
    apps.push(app);
    const { url } = await app.listen(0, '127.0.0.1');
    return { app, url, moxClient };
  }

  const mailBody = (ownerId: string, n = 1) =>
    JSON.stringify({
      ownerId,
      from: `${ownerId}@quantmail.in`,
      to: [`friend${n}@example.com`],
      subject: `Hello ${n}`,
      body: 'Hi',
    });

  const sendMail = (url: string, body: string, headers: Record<string, string> = {}) =>
    fetch(`${url}/v1/mail/send`, { method: 'POST', headers: { ...json, ...headers }, body });

  it('returns 429 RATE_LIMITED with Retry-After once the owner is over the hourly limit', async () => {
    const { url, moxClient } = await boot(2);
    expect((await sendMail(url, mailBody('usr_a', 1))).status).toBe(201);
    expect((await sendMail(url, mailBody('usr_a', 2))).status).toBe(201);
    const limited = await sendMail(url, mailBody('usr_a', 3));
    expect(limited.status).toBe(429);
    const retryAfter = Number(limited.headers.get('retry-after'));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(3600);
    const body = (await limited.json()) as { error: { code: string; retryAfterSeconds: number } };
    expect(body.error.code).toBe('RATE_LIMITED');
    expect(body.error.retryAfterSeconds).toBe(retryAfter);
    expect(moxClient.deliveries).toHaveLength(2);
  });

  it('does not limit one owner because another used the quota', async () => {
    const { url, moxClient } = await boot(1);
    expect((await sendMail(url, mailBody('usr_a'))).status).toBe(201);
    expect((await sendMail(url, mailBody('usr_a'))).status).toBe(429);
    expect((await sendMail(url, mailBody('usr_b'))).status).toBe(201);
    expect(moxClient.deliveries).toHaveLength(2);
  });

  it('does not count an idempotent retry twice', async () => {
    const { url, moxClient } = await boot(2);
    const headers = { 'idempotency-key': 'retry-key-1' };
    const body = mailBody('usr_a', 1);
    expect((await sendMail(url, body, headers)).status).toBe(201);
    for (let i = 0; i < 3; i += 1) {
      const replay = await sendMail(url, body, headers);
      expect(replay.status).toBe(201);
      expect(replay.headers.get('idempotent-replayed')).toBe('true');
    }
    // Only one unit was used, so one more distinct send is still allowed.
    expect((await sendMail(url, mailBody('usr_a', 2))).status).toBe(201);
    expect((await sendMail(url, mailBody('usr_a', 3))).status).toBe(429);
    expect(moxClient.deliveries).toHaveLength(2);
  });

  it('answers a replay of a stored send even after the owner is over quota', async () => {
    const { url } = await boot(1);
    const headers = { 'idempotency-key': 'retry-key-2' };
    const body = mailBody('usr_a', 1);
    expect((await sendMail(url, body, headers)).status).toBe(201);
    expect((await sendMail(url, mailBody('usr_a', 2))).status).toBe(429);
    const replay = await sendMail(url, body, headers);
    expect(replay.status).toBe(201);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
  });

  it('does not use quota for invalid or unapproved requests', async () => {
    const { url, moxClient } = await boot(1);
    expect((await sendMail(url, JSON.stringify({ ownerId: 'usr_a', to: [] }))).status).toBe(400);
    const unapproved = await sendMail(url, mailBody('usr_a'), { 'x-quant-mcp-caller': 'true' });
    expect(unapproved.status).toBe(403);
    expect(moxClient.deliveries).toHaveLength(0);
    expect((await sendMail(url, mailBody('usr_a'))).status).toBe(201);
  });

  it('does not use quota for a request rejected by importance or undo-send validation', async () => {
    const { url, moxClient } = await boot(1);
    const withExtras = (extras: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(mailBody('usr_a')), ...extras });

    const badImportance = await sendMail(url, withExtras({ importance: 'urgent' }));
    expect(badImportance.status).toBe(400);
    expect(((await badImportance.json()) as { error: { code: string } }).error.code).toBe('INVALID_IMPORTANCE');

    const badUndo = await sendMail(url, withExtras({ undoSendSeconds: 500 }));
    expect(badUndo.status).toBe(400);
    expect(((await badUndo.json()) as { error: { code: string } }).error.code).toBe('INVALID_UNDO_WINDOW');

    const undoWithSchedule = await sendMail(
      url,
      withExtras({ undoSendSeconds: 5, scheduledAt: new Date(Date.now() + 3_600_000).toISOString() }),
    );
    expect(undoWithSchedule.status).toBe(400);
    expect(((await undoWithSchedule.json()) as { error: { code: string } }).error.code).toBe('INVALID_UNDO_WINDOW');

    expect(moxClient.deliveries).toHaveLength(0);
    // The limit is 1, and none of the three rejected requests used it.
    expect((await sendMail(url, mailBody('usr_a'))).status).toBe(201);
    expect((await sendMail(url, mailBody('usr_a', 2))).status).toBe(429);
  });

  it('gives the quota back when the send itself fails', async () => {
    const { url, moxClient } = await boot(1);
    const original = moxClient.sendMessage.bind(moxClient);
    let failNext = true;
    moxClient.sendMessage = async (message) => {
      if (failNext) {
        failNext = false;
        throw new Error('relay down');
      }
      return original(message);
    };
    const failed = await sendMail(url, mailBody('usr_a'));
    expect(failed.status).not.toBe(201);
    expect(failed.status).not.toBe(429);
    expect((await sendMail(url, mailBody('usr_a'))).status).toBe(201);
  });

  it('limits POST /v1/emails with the same owner quota as /v1/mail/send', async () => {
    const { app, url } = await boot(2);
    const key = app.developerApi.createApiKey('usr_dev', { name: 'limit' }).token;
    const headers = { ...json, authorization: `Bearer ${key}` };
    const email = (n: number) =>
      JSON.stringify({ from: 'usr_dev@quantmail.in', to: [`u${n}@example.com`], subject: `S${n}`, text: 'x' });
    const post = (n: number) => fetch(`${url}/v1/emails`, { method: 'POST', headers, body: email(n) });
    expect((await post(1)).status).toBe(201);
    expect((await post(2)).status).toBe(201);
    const third = await post(3);
    expect(third.status).toBe(429);
    expect(third.headers.get('retry-after')).not.toBeNull();
  });

  it('counts /v1/emails/batch per message and rejects a batch that does not fit, sending none', async () => {
    const { app, url, moxClient } = await boot(3);
    const key = app.developerApi.createApiKey('usr_dev', { name: 'batch' }).token;
    app.accountSync.connectAccount({
      ownerId: 'usr_dev',
      accountId: 'acc_dev',
      provider: 'QUANT_MOX',
      email: 'founder@quantmail.in',
      credentials: { moxApiKey: 'qm_mox_test' },
    });
    const headers = { ...json, authorization: `Bearer ${key}` };
    const item = (n: number) => ({ from: 'founder@quantmail.in', to: [`b${n}@example.com`], subject: `B${n}`, text: 'x' });
    const post = (items: unknown[]) => fetch(`${url}/v1/emails/batch`, { method: 'POST', headers, body: JSON.stringify(items) });

    const tooBig = await post([item(1), item(2), item(3), item(4)]);
    expect(tooBig.status).toBe(429);
    expect(moxClient.deliveries).toHaveLength(0);

    const fits = await post([item(1), item(2)]);
    expect(fits.status).toBe(201);
    expect(moxClient.deliveries).toHaveLength(2);

    expect((await post([item(3), item(4)])).status).toBe(429);
    expect((await post([item(5)])).status).toBe(201);
    expect(moxClient.deliveries).toHaveLength(3);
  });

  it('limits MCP mail_send through /mcp/invoke and shares the quota with /v1/mail/send', async () => {
    const { app, url, moxClient } = await boot(2);
    const auth = `Bearer ${app.developerApi.createApiKey('usr_mcp', { name: 'mcp' }).token}`;
    const invoke = (n: number) => {
      const grant = app.issueApprovalGrant({ toolName: 'mail_send', ownerId: 'usr_mcp', approvedBy: 'usr_mcp', ttlMs: 60_000 });
      return fetch(`${url}/mcp/invoke`, {
        method: 'POST',
        headers: { ...json, authorization: auth },
        body: JSON.stringify({
          tool: 'mail_send',
          approvalGrantId: grant.approvalGrantId,
          arguments: { from: 'usr_mcp@quantmail.in', to: [`m${n}@example.com`], subject: `M${n}`, body: 'x' },
        }),
      });
    };
    expect((await invoke(1)).status).toBe(200);
    expect((await sendMail(url, mailBody('usr_mcp', 2), { authorization: auth })).status).toBe(201);
    const limited = await invoke(3);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).not.toBeNull();
    expect(moxClient.deliveries).toHaveLength(2);
  });

  it('reports the limit as a RATE_LIMITED tool error on the POST /mcp JSON-RPC route', async () => {
    const { app, url, moxClient } = await boot(1);
    const auth = `Bearer ${app.developerApi.createApiKey('usr_rpc', { name: 'rpc' }).token}`;
    const call = (n: number) => {
      const grant = app.issueApprovalGrant({ toolName: 'mail_send', ownerId: 'usr_rpc', approvedBy: 'usr_rpc', ttlMs: 60_000 });
      return fetch(`${url}/mcp`, {
        method: 'POST',
        headers: { ...json, authorization: auth },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: n,
          method: 'tools/call',
          params: {
            name: 'mail_send',
            arguments: {
              from: 'usr_rpc@quantmail.in',
              to: [`r${n}@example.com`],
              subject: `R${n}`,
              body: 'x',
              approvalGrantId: grant.approvalGrantId,
            },
          },
        }),
      });
    };
    type Rpc = { result?: { isError: boolean; structuredContent: { ok?: boolean; error?: { code: string } } } };
    const first = (await (await call(1)).json()) as Rpc;
    expect(first.result?.isError).toBe(false);
    const second = (await (await call(2)).json()) as Rpc;
    expect(second.result?.isError).toBe(true);
    expect(second.result?.structuredContent.error?.code).toBe('RATE_LIMITED');
    expect(moxClient.deliveries).toHaveLength(1);
  });
});
