import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { connect as tlsConnectClient, type TLSSocket } from 'node:tls';
import {
  SmtpInboundServer,
  SovereignMailEngine,
  type InboundEnvelope,
} from '../src/sovereign-mail-engine.js';
import { SqliteRetryStore } from '../src/delivery-queue-store.js';
import {
  SubmissionGuard,
  createSubmissionServer,
  hashSubmissionPassword,
  headerFromProblem,
  isScryptHash,
  normalizeIp,
  submissionConfigFromEnv,
  type SubmissionConfig,
} from '../src/smtp-submission.js';

const USER = 'no-reply@quantmail.in';
const PASS = 'test-only-submission-pass';
const BODY_MARKER = 'BODY-MARKER-7f3a9c';

/** Minimal line-oriented SMTP client: send a command, wait for the final reply line. */
function smtpSession(socket: Socket | TLSSocket) {
  let buffer = '';
  let waiter: ((reply: string) => void) | null = null;
  const onData = (chunk: Buffer): void => {
    buffer += chunk.toString('utf8');
    const match = /(?:^|\r\n)(\d{3}) [^\r\n]*\r\n$/.exec(buffer);
    if (match && waiter) {
      const reply = buffer;
      buffer = '';
      const resolve = waiter;
      waiter = null;
      resolve(reply);
    }
  };
  socket.on('data', onData);
  const next = (): Promise<string> =>
    new Promise((resolve, reject) => {
      waiter = resolve;
      setTimeout(() => reject(new Error(`SMTP reply timeout; buffer=${JSON.stringify(buffer)}`)), 8000).unref();
      onData(Buffer.alloc(0));
    });
  return {
    next,
    send: (line: string): Promise<string> => {
      socket.write(`${line}\r\n`);
      return next();
    },
    detach: (): void => {
      socket.off('data', onData);
    },
  };
}

function findOpenssl(): string | null {
  for (const bin of ['openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe']) {
    const probe = spawnSync(bin, ['version'], { encoding: 'utf8' });
    if (probe.status === 0) return bin;
  }
  return null;
}

/** Throwaway self-signed localhost certificate generated at test time; nothing is committed. */
function makeSelfSignedCert(): { key: Buffer; cert: Buffer } | null {
  const openssl = findOpenssl();
  if (!openssl) return null;
  const dir = mkdtempSync(join(tmpdir(), 'qm-sub-tls-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  const result = spawnSync(
    openssl,
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=localhost'],
    { encoding: 'utf8' },
  );
  if (result.status !== 0) {
    rmSync(dir, { recursive: true, force: true });
    return null;
  }
  const material = { key: readFileSync(keyPath), cert: readFileSync(certPath) };
  rmSync(dir, { recursive: true, force: true });
  return material;
}

const tlsMaterial = makeSelfSignedCert();
const plain = (user: string, pass: string): string => Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64');

function message(from = USER, extra = ''): string {
  return [`From: QuantGit <${from}>`, 'To: dev@example.com', 'Subject: test', extra, '', `hello ${BODY_MARKER}`, '.']
    .filter((line, index) => line !== '' || index === 4)
    .join('\r\n');
}

describe('submission guard', () => {
  const makeGuard = async (now: { t: number }, limits = {}) =>
    new SubmissionGuard({
      username: USER,
      passwordHash: await hashSubmissionPassword(PASS),
      allowedFrom: USER,
      limits,
      now: () => now.t,
    });

  it('hashes in the scrypt format and refuses other formats', async () => {
    const hash = await hashSubmissionPassword(PASS);
    expect(isScryptHash(hash)).toBe(true);
    expect(hash).not.toContain(PASS);
    expect(isScryptHash('plain-text')).toBe(false);
    expect(() => new SubmissionGuard({ username: USER, passwordHash: 'x', allowedFrom: USER })).toThrow();
  });

  it('accepts only the exact credential (username case-insensitive)', async () => {
    const guard = await makeGuard({ t: 0 });
    expect(await guard.verify(USER.toUpperCase(), PASS, '1.1.1.1')).toBe(true);
    expect(await guard.verify(USER, `${PASS}x`, '1.1.1.1')).toBe(false);
    expect(await guard.verify('other@quantmail.in', PASS, '1.1.1.1')).toBe(false);
  });

  it('locks an IP out after repeated failures, per IP, and expires the lockout', async () => {
    const now = { t: 1_000 };
    const guard = await makeGuard(now, { maxFailures: 3, lockoutMs: 60_000 });
    for (let i = 0; i < 3; i += 1) expect(await guard.verify(USER, 'wrong', '9.9.9.9')).toBe(false);
    // Locked: even the right password gets 454 without being checked.
    await expect(guard.verify(USER, PASS, '9.9.9.9')).rejects.toMatchObject({ reply: expect.stringMatching(/^454 4\.7\.0 /) });
    // Another IP is unaffected.
    expect(await guard.verify(USER, PASS, '8.8.8.8')).toBe(true);
    now.t += 60_001;
    expect(await guard.verify(USER, PASS, '9.9.9.9')).toBe(true);
  });

  it('counts checks still running, so parallel guesses cannot pass the lockout', async () => {
    const guard = await makeGuard({ t: 0 }, { maxFailures: 3 });
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => guard.verify(USER, 'wrong', '6.6.6.6')));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(5);
    await expect(guard.verify(USER, PASS, '6.6.6.6')).rejects.toMatchObject({ reply: expect.stringMatching(/^454 /) });
  });

  it('a successful login resets the failure count', async () => {
    const guard = await makeGuard({ t: 0 }, { maxFailures: 2 });
    expect(await guard.verify(USER, 'wrong', '7.7.7.7')).toBe(false);
    expect(await guard.verify(USER, PASS, '7.7.7.7')).toBe(true);
    expect(await guard.verify(USER, 'wrong', '7.7.7.7')).toBe(false);
    expect(await guard.verify(USER, PASS, '7.7.7.7')).toBe(true);
  });

  it('enforces 100 recipients per hour and 500 per day by default', async () => {
    const now = { t: 0 };
    const guard = await makeGuard(now);
    for (let i = 0; i < 100; i += 1) guard.reserve(1);
    expect(() => guard.reserve(1)).toThrow(/451 4\.7\.1/);
    // Hour window rolls, the day total keeps counting.
    for (let hour = 1; hour <= 4; hour += 1) {
      now.t = hour * 3_600_000 + 1;
      for (let i = 0; i < 100; i += 1) guard.reserve(1);
    }
    now.t = 5 * 3_600_000 + 2;
    expect(() => guard.reserve(1)).toThrow(/451 4\.7\.1/);
    now.t = 24 * 3_600_000 + 1;
    expect(() => guard.reserve(1)).not.toThrow();
  });

  it('a released reservation gives the quota back', async () => {
    const guard = await makeGuard({ t: 0 }, { perHour: 2 });
    const release = guard.reserve(2);
    expect(() => guard.reserve(1)).toThrow(/451/);
    release();
    expect(() => guard.reserve(2)).not.toThrow();
  });

  it('pins the envelope sender to the authenticated credential', async () => {
    const guard = await makeGuard({ t: 0 });
    expect(guard.checkSender('No-Reply@QuantMail.in', USER)).toBe(true);
    expect(guard.checkSender('admin@quantmail.in', USER)).toBe(false);
    expect(guard.checkSender(USER, undefined)).toBe(false);
  });
});

describe('header From pinning', () => {
  const raw = (headers: string[]): string => `${headers.join('\r\n')}\r\n\r\nbody\r\n`;

  it('accepts exactly the pinned sender with or without a display name', () => {
    expect(headerFromProblem(raw([`From: ${USER}`]), USER)).toBeNull();
    expect(headerFromProblem(raw([`From: "QuantGit" <${USER}>`]), USER)).toBeNull();
    expect(headerFromProblem(raw([`From: QuantGit <NO-REPLY@quantmail.in>`]), USER)).toBeNull();
  });

  it.each([
    ['other address', ['From: admin@quantmail.in']],
    ['missing From', ['Subject: x']],
    ['two From headers', [`From: ${USER}`, 'From: admin@quantmail.in']],
    ['two mailboxes', [`From: ${USER}, admin@quantmail.in`]],
    ['address in display name', [`From: "${USER}" <admin@quantmail.in>`]],
    ['unquoted address-like name', [`From: ${USER} <admin@quantmail.in>`]],
    ['Sender mismatch', [`From: ${USER}`, 'Sender: admin@quantmail.in']],
    ['folded second mailbox', [`From: ${USER},`, ' admin@quantmail.in']],
    ['Resent-From mismatch', [`From: ${USER}`, 'Resent-From: admin@quantmail.in']],
    ['Resent-Sender mismatch', [`From: ${USER}`, 'Resent-Sender: admin@quantmail.in']],
  ])('refuses %s', (_label, headers) => {
    expect(headerFromProblem(raw(headers), USER)).not.toBeNull();
  });
});

describe('submission config', () => {
  it('is off unless enabled and fails closed on a bad hash', async () => {
    expect(submissionConfigFromEnv({})).toBeNull();
    expect(() => submissionConfigFromEnv({ QUANTMAIL_SUBMISSION_ENABLED: 'true' })).toThrow(/PASS_HASH/);
    const config = submissionConfigFromEnv({
      QUANTMAIL_SUBMISSION_ENABLED: 'true',
      QUANTMAIL_SUBMISSION_PASS_HASH: await hashSubmissionPassword(PASS),
    });
    expect(config).toMatchObject({ port: 587, host: '0.0.0.0', username: USER, allowedFrom: USER, perHour: 100, perDay: 500 });
  });

  it('normalizes IPv4-mapped addresses', () => {
    expect(normalizeIp('::ffff:130.210.46.18')).toBe('130.210.46.18');
    expect(normalizeIp('::1')).toBe('::1');
  });
});

describe.skipIf(!tlsMaterial)('port 587 submission over the wire', () => {
  const servers: SmtpInboundServer[] = [];
  const sockets: Array<Socket | TLSSocket> = [];

  afterEach(async () => {
    while (sockets.length) sockets.pop()?.destroy();
    while (servers.length) await servers.pop()?.close();
    vi.restoreAllMocks();
  });

  const start = async (overrides: Partial<SubmissionConfig> = {}, limits = {}) => {
    const config: SubmissionConfig = {
      port: 0,
      host: '127.0.0.1',
      username: USER,
      passwordHash: await hashSubmissionPassword(PASS),
      allowedFrom: USER,
      perHour: 100,
      perDay: 500,
      allowedIps: [],
      ...overrides,
    };
    const sent: Array<{ raw: string; envelopeFrom: string; recipients: string[] }> = [];
    const logs: string[] = [];
    const { server } = createSubmissionServer({
      config,
      tls: () => tlsMaterial ?? undefined,
      heloName: 'mail.test.local',
      limits,
      log: (line) => logs.push(line),
      send: async (input) => {
        sent.push(input);
        return { messageId: '<sent-1@quantmail.in>' };
      },
    });
    servers.push(server);
    const { port } = await server.listen();
    const socket = netConnect(port, '127.0.0.1');
    sockets.push(socket);
    const session = smtpSession(socket);
    expect(await session.next()).toMatch(/^220 /);
    return { socket, session, sent, logs };
  };

  const upgrade = async (socket: Socket, session: ReturnType<typeof smtpSession>) => {
    expect(await session.send('STARTTLS')).toMatch(/^220 /);
    session.detach();
    const secure = tlsConnectClient({ socket, rejectUnauthorized: false, servername: 'localhost' });
    sockets.push(secure);
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', () => resolve());
      secure.once('error', reject);
    });
    const tls = smtpSession(secure);
    return tls;
  };

  const login = async () => {
    const ctx = await start();
    await ctx.session.send('EHLO quantgit.local');
    const tls = await upgrade(ctx.socket, ctx.session);
    expect(await tls.send('EHLO quantgit.local')).toContain('AUTH PLAIN LOGIN');
    expect(await tls.send(`AUTH PLAIN ${plain(USER, PASS)}`)).toMatch(/^235 /);
    return { ...ctx, tls };
  };

  it('does not offer AUTH before TLS and refuses AUTH and MAIL on plaintext', async () => {
    const { session, sent } = await start();
    const ehlo = await session.send('EHLO quantgit.local');
    expect(ehlo).toContain('STARTTLS');
    expect(ehlo).not.toContain('AUTH');
    expect(await session.send(`AUTH PLAIN ${plain(USER, PASS)}`)).toMatch(/^538 5\.7\.11 /);
    expect(await session.send(`MAIL FROM:<${USER}>`)).toMatch(/^530 5\.7\.0 /);
    expect(sent).toHaveLength(0);
  });

  it('after TLS requires AUTH before MAIL and rejects a wrong password with 535', async () => {
    const { socket, session } = await start();
    await session.send('EHLO quantgit.local');
    const tls = await upgrade(socket, session);
    await tls.send('EHLO quantgit.local');
    expect(await tls.send(`MAIL FROM:<${USER}>`)).toMatch(/^530 5\.7\.0 Authentication required/);
    expect(await tls.send(`AUTH PLAIN ${plain(USER, 'wrong')}`)).toMatch(/^535 /);
    expect(await tls.send(`MAIL FROM:<${USER}>`)).toMatch(/^530 /);
  });

  it('supports AUTH LOGIN after TLS', async () => {
    const { socket, session } = await start();
    await session.send('EHLO quantgit.local');
    const tls = await upgrade(socket, session);
    await tls.send('EHLO quantgit.local');
    expect(await tls.send('AUTH LOGIN')).toMatch(/^334 /);
    expect(await tls.send(Buffer.from(USER).toString('base64'))).toMatch(/^334 /);
    expect(await tls.send(Buffer.from(PASS).toString('base64'))).toMatch(/^235 /);
  });

  it('delivers an authenticated message from the pinned sender', async () => {
    const { tls, sent, logs } = await login();
    expect(await tls.send(`MAIL FROM:<${USER}>`)).toMatch(/^250 /);
    expect(await tls.send('RCPT TO:<dev@example.com>')).toMatch(/^250 /);
    expect(await tls.send('DATA')).toMatch(/^354 /);
    expect(await tls.send(message())).toMatch(/^250 /);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ envelopeFrom: USER, recipients: ['dev@example.com'] });
    expect(logs.some((line) => line.includes('result=accepted') && line.includes('rcpt_domains=example.com'))).toBe(true);
  });

  it('answers 553 for another envelope sender and for another header From', async () => {
    const { tls, sent } = await login();
    expect(await tls.send('MAIL FROM:<admin@quantmail.in>')).toMatch(/^553 5\.7\.1 /);
    expect(await tls.send(`MAIL FROM:<${USER}>`)).toMatch(/^250 /);
    await tls.send('RCPT TO:<dev@example.com>');
    await tls.send('DATA');
    expect(await tls.send(message('admin@quantmail.in'))).toMatch(/^553 5\.7\.1 /);
    expect(sent).toHaveLength(0);
  });

  it('answers 451 4.7.1 once the hourly recipient limit is used up', async () => {
    const ctx = await start({ perHour: 1 });
    await ctx.session.send('EHLO quantgit.local');
    const tls = await upgrade(ctx.socket, ctx.session);
    await tls.send('EHLO quantgit.local');
    await tls.send(`AUTH PLAIN ${plain(USER, PASS)}`);
    for (const expected of [/^250 /, /^451 4\.7\.1 /]) {
      await tls.send(`MAIL FROM:<${USER}>`);
      await tls.send('RCPT TO:<dev@example.com>');
      await tls.send('DATA');
      expect(await tls.send(message())).toMatch(expected);
    }
    expect(ctx.sent).toHaveLength(1);
  });

  it('caps recipients per message with 452', async () => {
    const ctx = await start({}, { maxRecipients: 2 });
    await ctx.session.send('EHLO quantgit.local');
    const tls = await upgrade(ctx.socket, ctx.session);
    await tls.send('EHLO quantgit.local');
    await tls.send(`AUTH PLAIN ${plain(USER, PASS)}`);
    await tls.send(`MAIL FROM:<${USER}>`);
    expect(await tls.send('RCPT TO:<a@example.com>')).toMatch(/^250 /);
    expect(await tls.send('RCPT TO:<b@example.com>')).toMatch(/^250 /);
    expect(await tls.send('RCPT TO:<c@example.com>')).toMatch(/^452 4\.5\.3 /);
  });

  it('locks the client IP out with 454 after repeated failed AUTH', async () => {
    const ctx = await start({}, { maxFailures: 2 });
    await ctx.session.send('EHLO quantgit.local');
    const tls = await upgrade(ctx.socket, ctx.session);
    await tls.send('EHLO quantgit.local');
    expect(await tls.send(`AUTH PLAIN ${plain(USER, 'bad1')}`)).toMatch(/^535 /);
    expect(await tls.send(`AUTH PLAIN ${plain(USER, 'bad2')}`)).toMatch(/^535 /);
    expect(await tls.send(`AUTH PLAIN ${plain(USER, PASS)}`)).toMatch(/^454 4\.7\.0 /);
    expect(ctx.logs.some((line) => line.includes('result=lockout') && line.includes('ip=127.0.0.1'))).toBe(true);
  });

  it('refuses AUTH from an address outside the allow-list', async () => {
    const ctx = await start({ allowedIps: ['130.210.46.18'] });
    await ctx.session.send('EHLO quantgit.local');
    const tls = await upgrade(ctx.socket, ctx.session);
    await tls.send('EHLO quantgit.local');
    expect(await tls.send(`AUTH PLAIN ${plain(USER, PASS)}`)).toMatch(/^454 /);
  });

  it('refuses a message with a bare CR (header smuggling) with 550 5.6.0', async () => {
    const { tls, sent } = await login();
    await tls.send(`MAIL FROM:<${USER}>`);
    await tls.send('RCPT TO:<dev@example.com>');
    await tls.send('DATA');
    expect(await tls.send(message(USER, 'X-Note: a\rFrom: admin@quantmail.in'))).toMatch(/^550 5\.6\.0 /);
    expect(sent).toHaveLength(0);
  });

  it('refuses AUTH PLAIN that asks to act as another identity', async () => {
    const { socket, session } = await start();
    await session.send('EHLO quantgit.local');
    const tls = await upgrade(socket, session);
    await tls.send('EHLO quantgit.local');
    const proxy = Buffer.from(`admin@quantmail.in\0${USER}\0${PASS}`, 'utf8').toString('base64');
    expect(await tls.send(`AUTH PLAIN ${proxy}`)).toMatch(/^501 /);
    const extra = Buffer.from(`\0${USER}\0${PASS}\0x`, 'utf8').toString('base64');
    expect(await tls.send(`AUTH PLAIN ${extra}`)).toMatch(/^501 /);
    const self = Buffer.from(`${USER}\0${USER}\0${PASS}`, 'utf8').toString('base64');
    expect(await tls.send(`AUTH PLAIN ${self}`)).toMatch(/^235 /);
  });

  it('never logs the message body, the password or the username', async () => {
    const consoleLines: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        consoleLines.push(args.map(String).join(' '));
      });
    }
    const { tls, logs } = await login();
    await tls.send(`AUTH PLAIN ${plain(USER, 'wrong')}`);
    await tls.send(`MAIL FROM:<${USER}>`);
    await tls.send('RCPT TO:<dev@example.com>');
    await tls.send('DATA');
    await tls.send(message());
    await tls.send(`MAIL FROM:<${USER}>`);
    await tls.send('RCPT TO:<dev@example.com>');
    await tls.send('DATA');
    await tls.send(message('admin@quantmail.in'));
    const all = [...logs, ...consoleLines].join('\n');
    expect(logs.length).toBeGreaterThan(0);
    expect(all).not.toContain(BODY_MARKER);
    expect(all).not.toContain(PASS);
    expect(all).not.toContain('Subject: test');
    expect(all).not.toContain(USER);
  });
});

describe('engine sendRawMessage (submission path)', () => {
  const servers: SmtpInboundServer[] = [];
  const engines: SovereignMailEngine[] = [];

  afterEach(async () => {
    while (engines.length) engines.pop()?.close();
    while (servers.length) await servers.pop()?.close();
  });

  const startRelay = async () => {
    const received: InboundEnvelope[] = [];
    const relay = new SmtpInboundServer({
      port: 0,
      host: '127.0.0.1',
      heloName: 'relay.test.local',
      localDomains: ['example.com'],
      onMessage: (envelope) => {
        received.push(envelope);
      },
    });
    servers.push(relay);
    const { port } = await relay.listen();
    return { port, received };
  };

  const closedPort = async (): Promise<number> => {
    const probe = createNetServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
  };

  it('adds Message-ID and Date, drops Bcc and DKIM-signs before relaying', async () => {
    const { port, received } = await startRelay();
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const engine = new SovereignMailEngine({
      heloName: 'out.test.local',
      relay: { host: '127.0.0.1', port },
      starttls: 'off',
      timeoutMs: 5000,
      maxAttempts: 1,
      dkimLookup: (domain) =>
        domain === 'quantmail.in'
          ? { selector: 'qm', privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }
          : undefined,
    });
    engines.push(engine);
    const raw = `From: QuantGit <${USER}>\r\nTo: dev@example.com\r\nBcc: hidden@example.com\r\nSubject: hi\r\n\r\nbody\r\n`;
    const result = await engine.sendRawMessage({ raw, envelopeFrom: USER, recipients: ['dev@example.com'] });
    expect(result.status).toBe('ACCEPTED');
    expect(received).toHaveLength(1);
    const delivered = received[0]!.raw;
    expect(delivered).toMatch(/^DKIM-Signature: /m);
    expect(delivered).toMatch(/^Message-ID: <[^>]+@quantmail\.in>/m);
    expect(delivered).toMatch(/^Date: /m);
    expect(delivered).not.toMatch(/^Bcc:/im);
    expect(received[0]!.from).toBe(USER);
  });

  it('uses only the primary relay and reports a queued retry as accepted', async () => {
    const secondary = await startRelay();
    const engine = new SovereignMailEngine({
      heloName: 'out.test.local',
      relay: { host: '127.0.0.1', port: await closedPort() },
      secondaryRelay: { host: '127.0.0.1', port: secondary.port },
      starttls: 'off',
      timeoutMs: 3000,
      maxAttempts: 3,
      retryBaseMs: 600_000,
    });
    engines.push(engine);
    const raw = `From: ${USER}\r\nTo: dev@example.com\r\nSubject: hi\r\n\r\nbody\r\n`;
    const result = await engine.sendRawMessage({ raw, envelopeFrom: USER, recipients: ['dev@example.com'] });
    expect(result.status).toBe('ACCEPTED');
    expect(secondary.received).toHaveLength(0);
  });

  it('refuses when no relay is configured', async () => {
    const engine = new SovereignMailEngine({ heloName: 'out.test.local', starttls: 'off', maxAttempts: 1 });
    engines.push(engine);
    await expect(
      engine.sendRawMessage({ raw: `From: ${USER}\r\n\r\nx\r\n`, envelopeFrom: USER, recipients: ['dev@example.com'] }),
    ).rejects.toMatchObject({ code: 'SMTP_NO_RELAY' });
  });

  it('keeps the primary-relay-only flag on a retry restored after a restart', () => {
    const store = new SqliteRetryStore();
    const item = {
      messageId: 'm1',
      domain: 'example.com',
      envelopeFrom: USER,
      originalSender: USER,
      recipients: ['dev@example.com'],
      rawMessage: 'Subject: x\r\n\r\nhi',
      attempts: 2,
    };
    store.save({ key: 'm1:example.com', item: { ...item, primaryRelayOnly: true }, notify: true, dueAt: 1 });
    store.save({ key: 'm2:example.com', item: { ...item, messageId: 'm2' }, notify: true, dueAt: 2 });
    const [submitted, regular] = store.loadAll();
    expect(submitted?.item.primaryRelayOnly).toBe(true);
    expect(regular?.item.primaryRelayOnly).toBeUndefined();
    store.close();
  });
});
