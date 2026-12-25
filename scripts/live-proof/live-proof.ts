/**
 * QuantMail live proof (package B1).
 *
 * Starts the real server (src/server.ts, compiled to a temp dir) on a free port with a fresh temp data
 * directory, signs a throw-away local user up and in through the real auth routes, imports a mailbox
 * fixture through POST /v1/mail/ingest, then calls the real HTTP routes for threads, drafts, calendar,
 * files and drive. It writes a JSON report with status codes and counts and exits 0 only when every
 * check passes. Nothing is mocked and no OAuth or provider credentials are involved.
 *
 * Run: npm/pnpm script "live-proof", or `node scripts/live-proof/live-proof.ts [--out report.json]`.
 * This file only uses erasable TypeScript syntax and node: imports so Node can run it directly.
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Ports other agents use for the shared dev servers. The proof never binds them. */
export const RESERVED_PORTS: readonly number[] = [4200, 4201];

export interface FixtureMessage {
  label: string;
  rawEmail: string;
  icsFilename?: string;
  icsText?: string;
}

export interface MailboxFixture {
  description?: string;
  minThreads?: number;
  messages: FixtureMessage[];
}

export interface StepRecord {
  name: string;
  method: string;
  path: string;
  status: number;
  expected: number[];
  ok: boolean;
  note?: string;
}

export interface CheckRecord {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ProofCounts {
  ingested: number;
  threads: number;
  threadMessages: number;
  drafts: number;
  calendars: number;
  calendarEvents: number;
  calendarEventsFromInvite: number;
  mailAttachmentFiles: number;
  driveFiles: number;
}

export interface ProofResult {
  steps: StepRecord[];
  checks: CheckRecord[];
  counts: ProofCounts;
  ok: boolean;
  error?: string;
}

export interface ProofOptions {
  baseUrl: string;
  fixture: MailboxFixture;
  /** True when the server under test has R2 variables, so uploads can be presigned. */
  driveConfigured: boolean;
  handle?: string;
  password?: string;
  requestTimeoutMs?: number;
}

type Json = Record<string, unknown>;

export function isJson(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function arrayAt(value: unknown, key: string): unknown[] {
  if (!isJson(value)) return [];
  const inner = value[key];
  return Array.isArray(inner) ? inner : [];
}

function stringAt(value: unknown, ...path: string[]): string | undefined {
  let cursor: unknown = value;
  for (const key of path) {
    if (!isJson(cursor)) return undefined;
    cursor = cursor[key];
  }
  return typeof cursor === 'string' && cursor !== '' ? cursor : undefined;
}

/** Replaces known secret values and long token-like strings so a report is safe to share. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('[redacted]');
  }
  return out.replace(/\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted-jwt]');
}

export function loadFixture(path: string): MailboxFixture {
  return validateFixture(JSON.parse(readFileSync(path, 'utf8')) as unknown);
}

export function validateFixture(value: unknown): MailboxFixture {
  if (!isJson(value) || !Array.isArray(value['messages']) || value['messages'].length === 0) {
    throw new Error('Fixture must be an object with a non-empty "messages" array');
  }
  const messages: FixtureMessage[] = [];
  for (const raw of value['messages']) {
    if (!isJson(raw) || typeof raw['label'] !== 'string' || typeof raw['rawEmail'] !== 'string') {
      throw new Error('Each fixture message needs string "label" and "rawEmail"');
    }
    const message: FixtureMessage = { label: raw['label'], rawEmail: raw['rawEmail'] };
    if (typeof raw['icsText'] === 'string') {
      message.icsText = raw['icsText'];
      message.icsFilename = typeof raw['icsFilename'] === 'string' ? raw['icsFilename'] : 'invite.ics';
    }
    messages.push(message);
  }
  const fixture: MailboxFixture = { messages };
  if (typeof value['description'] === 'string') fixture.description = value['description'];
  if (typeof value['minThreads'] === 'number') fixture.minThreads = value['minThreads'];
  return fixture;
}

export function emptyCounts(): ProofCounts {
  return {
    ingested: 0,
    threads: 0,
    threadMessages: 0,
    drafts: 0,
    calendars: 0,
    calendarEvents: 0,
    calendarEventsFromInvite: 0,
    mailAttachmentFiles: 0,
    driveFiles: 0,
  };
}

/** Asks the OS for a free port on 127.0.0.1 and never returns one of `avoid`. */
export async function pickFreePort(avoid: readonly number[] = RESERVED_PORTS): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await new Promise<number>((resolvePort, reject) => {
      const probe = createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const address = probe.address();
        const value = typeof address === 'object' && address ? address.port : 0;
        probe.close(() => resolvePort(value));
      });
    });
    if (port > 0 && !avoid.includes(port)) return port;
  }
  throw new Error('Could not find a free port');
}

/**
 * Runs the whole proof flow against a running QuantMail server. Every call is a real HTTP request.
 * Never throws for a failed check; a thrown/aborted flow is reported in `error`.
 */
export async function runProof(options: ProofOptions): Promise<ProofResult> {
  const base = options.baseUrl.replace(/\/+$/, '');
  const timeoutMs = options.requestTimeoutMs ?? 30_000;
  const handle = options.handle ?? `liveproof${randomBytes(3).toString('hex')}`;
  const password = options.password ?? `Lp-${randomBytes(12).toString('base64url')}-9a`;
  const steps: StepRecord[] = [];
  const checks: CheckRecord[] = [];
  const counts = emptyCounts();
  const secrets: string[] = [password];

  const check = (name: string, ok: boolean, detail: string): void => {
    checks.push({ name, ok, detail: redact(detail, secrets) });
  };

  interface CallOptions {
    token?: string;
    body?: unknown;
    expect?: number[];
    note?: string;
  }
  interface CallResult {
    status: number;
    json: unknown;
    text: string;
    ok: boolean;
  }

  const call = async (name: string, method: string, path: string, opts: CallOptions = {}): Promise<CallResult> => {
    const expected = opts.expect ?? [200];
    const headers: Record<string, string> = {};
    if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    let status = 0;
    let text = '';
    let note = opts.note;
    try {
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = res.status;
      text = await res.text();
    } catch (error) {
      note = `request failed: ${(error as Error).message}`;
    }
    let json: unknown = undefined;
    try {
      json = text ? (JSON.parse(text) as unknown) : undefined;
    } catch {
      json = undefined;
    }
    const ok = expected.includes(status);
    if (!ok && !note && isJson(json) && isJson(json['error'])) {
      note = `${String(json['error']['code'] ?? '')}: ${String(json['error']['message'] ?? '')}`;
    }
    const record: StepRecord = { name, method, path: path.split('?')[0] ?? path, status, expected, ok };
    if (note) record.note = redact(note, secrets);
    steps.push(record);
    return { status, json, text, ok };
  };

  const finish = (error?: string): ProofResult => {
    const ok = !error && steps.every((s) => s.ok) && checks.every((c) => c.ok);
    return { steps, checks, counts, ok, ...(error ? { error: redact(error, secrets) } : {}) };
  };

  try {
    // --- health and auth through the real routes -------------------------------------------------
    const health = await call('health', 'GET', '/health');
    if (!health.ok) return finish('Server did not answer /health with 200');

    const email = `${handle}@example.test`;
    const start = await call('signup start', 'POST', '/v1/auth/signup/start', { body: { email } });
    const code = stringAt(start.json, 'code');
    if (!code) return finish('signup/start did not return a code (server must not run with NODE_ENV=production)');
    secrets.push(code);
    const verify = await call('signup verify', 'POST', '/v1/auth/signup/verify', { body: { email, code } });
    const verificationToken = stringAt(verify.json, 'verificationToken');
    if (!verificationToken) return finish('signup/verify did not return a verificationToken');
    secrets.push(verificationToken);
    const complete = await call('signup complete', 'POST', '/v1/auth/signup/complete', {
      body: { verificationToken, handle, displayName: 'Live Proof', password },
      expect: [200, 201],
    });
    const userId = stringAt(complete.json, 'user', 'id');
    if (!userId) return finish('signup/complete did not return a user id');

    const login = await call('login', 'POST', '/v1/auth/login', { body: { identifier: handle, password } });
    const token = stringAt(login.json, 'token');
    if (!token) return finish('login did not return a token');
    secrets.push(token);
    const me = await call('auth me', 'GET', '/v1/auth/me', { token });
    check('auth me returns the signed-up user', stringAt(me.json, 'user', 'id') === userId || stringAt(me.json, 'id') === userId, `status ${me.status}`);

    // --- mailbox import through the real ingest route ---------------------------------------------
    const accounts = await call('accounts list', 'GET', '/v1/accounts', { token });
    const account = arrayAt(accounts.json, 'accounts').find(isJson);
    const accountId = stringAt(account, 'accountId');
    if (!accountId) return finish('No sovereign account found after signup');

    for (const message of options.fixture.messages) {
      const body: Json = { ownerId: userId, accountId, rawEmail: message.rawEmail };
      if (message.icsText !== undefined) {
        body['attachments'] = [
          {
            id: `lp_${randomBytes(4).toString('hex')}`,
            filename: message.icsFilename ?? 'invite.ics',
            contentType: 'text/calendar; method=REQUEST; charset=utf-8',
            contentBase64: Buffer.from(message.icsText, 'utf8').toString('base64'),
          },
        ];
      }
      const res = await call(`ingest ${message.label}`, 'POST', '/v1/mail/ingest', { token, body, expect: [201] });
      if (res.ok) counts.ingested += 1;
    }
    check('every fixture message was ingested', counts.ingested === options.fixture.messages.length, `${counts.ingested}/${options.fixture.messages.length}`);

    // --- threads ----------------------------------------------------------------------------------
    const threads = await call('threads list', 'GET', '/v1/mail/threads?limit=100', { token });
    const threadList = arrayAt(threads.json, 'threads');
    counts.threads = threadList.length;
    const minThreads = options.fixture.minThreads ?? 1;
    check('thread list reaches the fixture minimum', counts.threads >= minThreads, `${counts.threads} threads, need ${minThreads}`);

    const multi = threadList.filter(isJson).find((t) => String(t['subject'] ?? '').includes('Quarterly roadmap review'));
    const multiId = stringAt(multi, 'threadId');
    if (multiId) {
      const detail = await call('thread detail', 'GET', `/v1/mail/threads/${encodeURIComponent(multiId)}`, { token });
      const messages = isJson(detail.json) && isJson(detail.json['thread']) ? arrayAt(detail.json['thread'], 'messages') : [];
      counts.threadMessages = messages.length;
      check('reply was threaded with its original', messages.length >= 2, `${messages.length} messages in the thread`);
    } else {
      check('roadmap thread is listed', false, 'no thread with subject "Quarterly roadmap review"');
    }

    const search = await call('threads search', 'GET', '/v1/mail/threads?q=roadmap', { token });
    check('search finds the roadmap thread', arrayAt(search.json, 'threads').length >= 1, `${arrayAt(search.json, 'threads').length} results`);

    // --- drafts -----------------------------------------------------------------------------------
    const created = await call('draft create', 'POST', '/v1/mail/drafts', {
      token,
      body: { to: ['alice.peer@example.test'], subject: 'Live proof draft', body: 'Draft written by the live proof.' },
      expect: [201],
    });
    const draftObj = isJson(created.json) ? created.json['draft'] : undefined;
    const draftId = stringAt(draftObj, 'id') ?? stringAt(draftObj, 'draftId') ?? stringAt(draftObj, 'messageId');
    const drafts = await call('drafts list', 'GET', '/v1/mail/drafts', { token });
    counts.drafts = arrayAt(drafts.json, 'drafts').length;
    check('draft appears in the drafts list', counts.drafts >= 1, `${counts.drafts} drafts`);
    if (draftId) await call('draft get', 'GET', `/v1/mail/drafts/${encodeURIComponent(draftId)}`, { token });
    else check('draft id returned', false, 'draft create response had no id');

    // --- calendar ---------------------------------------------------------------------------------
    const calendars = await call('calendars list', 'GET', '/v1/calendar/calendars', { token });
    counts.calendars = arrayAt(calendars.json, 'calendars').length;
    check('a default calendar exists', counts.calendars >= 1, `${counts.calendars} calendars`);

    await call('event create', 'POST', '/v1/calendar/events', {
      token,
      body: { title: 'Live proof planning', start: '2026-12-30T10:00:00Z', end: '2026-12-30T11:00:00Z' },
      expect: [201],
    });
    const events = await call('events list', 'GET', '/v1/calendar/events?start=2026-12-01T00:00:00Z&end=2027-01-31T00:00:00Z', { token });
    const eventList = arrayAt(events.json, 'events');
    counts.calendarEvents = eventList.length;
    counts.calendarEventsFromInvite = eventList.filter(isJson).filter((e) => String(e['title'] ?? '') === 'Live Proof Sync').length;
    const hasInviteFixture = options.fixture.messages.some((m) => m.icsText !== undefined);
    check('created event is listed', eventList.filter(isJson).some((e) => String(e['title'] ?? '') === 'Live proof planning'), `${counts.calendarEvents} events`);
    if (hasInviteFixture) {
      check('emailed invitation became a calendar event', counts.calendarEventsFromInvite >= 1, `${counts.calendarEventsFromInvite} invite events`);
    }
    const exported = await call('calendar export', 'GET', '/v1/calendar/export.ics', { token });
    check('ics export is a VCALENDAR', exported.text.includes('BEGIN:VCALENDAR'), `${exported.text.length} bytes`);

    // --- files (mail attachments) and drive -------------------------------------------------------
    const files = await call('files list', 'GET', '/v1/files?limit=50', { token });
    counts.mailAttachmentFiles = arrayAt(files.json, 'files').length;
    if (hasInviteFixture) check('invite attachment is listed as a file', counts.mailAttachmentFiles >= 1, `${counts.mailAttachmentFiles} files`);

    if (options.driveConfigured) {
      const upload = await call('drive upload reserve', 'POST', '/v1/drive/uploads', {
        token,
        body: { name: 'live-proof.txt', size: 11, mime: 'text/plain' },
        expect: [201],
        note: 'presign only: the proof never uploads to R2',
      });
      const url = stringAt(upload.json, 'url') ?? '';
      check('drive upload URL is presigned', /X-Amz-Signature=/i.test(url), url ? 'signature present' : 'no url returned');
    } else {
      const disabled = await call('drive upload reserve (R2 unset)', 'POST', '/v1/drive/uploads', {
        token,
        body: { name: 'live-proof.txt', size: 11, mime: 'text/plain' },
        expect: [503],
      });
      check('drive reports DRIVE_DISABLED without R2', stringAt(disabled.json, 'error', 'code') === 'DRIVE_DISABLED', `status ${disabled.status}`);
    }
    if (options.driveConfigured) {
      const driveList = await call('drive files list', 'GET', '/v1/drive/files', { token });
      counts.driveFiles = arrayAt(driveList.json, 'files').length;
      check('drive list returns quota', isJson(driveList.json) && isJson(driveList.json['quota']), `${counts.driveFiles} ready files`);
    }
    return finish();
  } catch (error) {
    return finish(`Proof aborted: ${(error as Error).message}`);
  }
}

// ---------------------------------------------------------------------------------------------------
// Process orchestration (only used by the CLI)
// ---------------------------------------------------------------------------------------------------

export interface CliArgs {
  out?: string;
  port?: number;
  fixture?: string;
  driveDisabled: boolean;
  keep: boolean;
  dist?: string;
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = { driveDisabled: false, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      return value;
    };
    if (arg === '--out') args.out = next();
    else if (arg === '--fixture') args.fixture = next();
    else if (arg === '--dist') args.dist = next();
    else if (arg === '--port') {
      const port = Number(next());
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port must be 1-65535');
      if (RESERVED_PORTS.includes(port)) throw new Error(`--port ${port} is reserved for the shared dev servers`);
      args.port = port;
    } else if (arg === '--drive-disabled') args.driveDisabled = true;
    else if (arg === '--keep') args.keep = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function repoRootFrom(scriptUrl: string): string {
  return resolve(dirname(fileURLToPath(scriptUrl)), '..', '..');
}

function buildServer(repoRoot: string, workDir: string): string {
  const buildDir = join(workDir, 'build');
  const tsc = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
  const project = join(repoRoot, 'scripts', 'live-proof', 'tsconfig.build.json');
  const result = spawnSync(process.execPath, [tsc, '-p', project, '--outDir', buildDir], { cwd: repoRoot, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`tsc build failed (exit ${result.status}):\n${result.stdout}${result.stderr}`);
  }
  writeFileSync(join(buildDir, 'package.json'), JSON.stringify({ type: 'module' }));
  symlinkSync(join(repoRoot, 'node_modules'), join(buildDir, 'node_modules'), 'junction');
  const entry = join(buildDir, 'src', 'server.js');
  if (!existsSync(entry)) throw new Error(`Build did not produce ${entry}`);
  return entry;
}

async function waitForHealth(baseUrl: string, child: ChildProcess, logs: () => string): Promise<void> {
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Server exited early (code ${child.exitCode}):\n${logs()}`);
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2_000) });
      if (res.status === 200) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Server did not become healthy in 40s:\n${logs()}`);
}

export async function main(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  const repoRoot = repoRootFrom(import.meta.url);
  const fixturePath = args.fixture ? resolve(args.fixture) : join(repoRoot, 'scripts', 'live-proof', 'fixtures', 'mailbox.json');
  const outPath = resolve(args.out ?? join(tmpdir(), 'quantmail-live-proof', 'report.json'));
  const fixture = loadFixture(fixturePath);
  const workDir = mkdtempSync(join(tmpdir(), 'qm-live-proof-'));
  const dataDir = join(workDir, 'data');
  mkdirSync(dataDir, { recursive: true });

  let child: ChildProcess | undefined;
  let logBuffer = '';
  const startedAt = new Date().toISOString();
  let result: ProofResult;
  let port = 0;
  try {
    const entry = args.dist ? resolve(args.dist) : buildServer(repoRoot, workDir);
    port = args.port ?? (await pickFreePort());
    const authSecret = randomBytes(32).toString('hex');
    const env: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'],
      SystemRoot: process.env['SystemRoot'],
      TEMP: process.env['TEMP'],
      TMP: process.env['TMP'],
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: String(port),
      QUANTMAIL_DATA_DIR: dataDir,
      QUANTMAIL_DB_PATH: join(dataDir, 'quantmail.sqlite'),
      QUANTMAIL_AUTH_SECRET: authSecret,
    };
    if (!args.driveDisabled) {
      // Local placeholders only. They let the server presign URLs; the proof never contacts R2.
      env['QUANTDRIVE_R2_ACCOUNT_ID'] = 'liveproof-local';
      env['QUANTDRIVE_R2_ACCESS_KEY_ID'] = 'LIVEPROOFLOCALKEY';
      env['QUANTDRIVE_R2_SECRET_ACCESS_KEY'] = 'liveproof-local-secret-not-real';
    }
    child = spawn(process.execPath, [entry], { cwd: workDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const append = (chunk: Buffer): void => {
      logBuffer = (logBuffer + chunk.toString('utf8')).slice(-4000);
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(baseUrl, child, () => logBuffer);
    result = await runProof({ baseUrl, fixture, driveConfigured: !args.driveDisabled });
  } catch (error) {
    result = { steps: [], checks: [], counts: emptyCounts(), ok: false, error: (error as Error).message };
  } finally {
    if (child && child.exitCode === null) {
      child.kill();
      await new Promise((r) => setTimeout(r, 500));
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }

  const report = {
    tool: 'quantmail-live-proof',
    startedAt,
    finishedAt: new Date().toISOString(),
    node: process.version,
    server: { entry: 'src/server.ts (compiled)', port, host: '127.0.0.1', dataDir: 'fresh temp dir, removed after the run', nodeEnv: 'test' },
    fixture: { path: fixturePath, messages: fixture.messages.length },
    driveMode: args.driveDisabled ? 'R2 unset (expects 503)' : 'R2 placeholders (presign only)',
    ok: result.ok,
    counts: result.counts,
    steps: result.steps,
    checks: result.checks,
    ...(result.error ? { error: result.error } : {}),
    ...(result.ok ? {} : { serverLogTail: logBuffer.slice(-2000) }),
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);

  if (!args.keep) {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // best effort: a junction or locked sqlite file must not fail the proof
    }
  }
  const failed = result.steps.filter((s) => !s.ok).length + result.checks.filter((c) => !c.ok).length;
  console.log(`[live-proof] ${result.ok ? 'PASS' : 'FAIL'}: ${result.steps.length} requests, ${result.checks.length} checks, ${failed} failed. Report: ${outPath}`);
  if (result.error) console.log(`[live-proof] error: ${result.error}`);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error('[live-proof] fatal:', error instanceof Error ? error.message : error);
      process.exitCode = 1;
    },
  );
}
