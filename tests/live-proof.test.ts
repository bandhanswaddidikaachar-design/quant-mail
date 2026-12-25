import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createQuantMailServer, type QuantMailServerInstance } from '../src/index.js';
import {
  RESERVED_PORTS,
  loadFixture,
  parseArgs,
  pickFreePort,
  redact,
  runProof,
  validateFixture,
} from '../scripts/live-proof/live-proof.js';

const FIXTURE_PATH = join(import.meta.dirname, '..', 'scripts', 'live-proof', 'fixtures', 'mailbox.json');
const servers: QuantMailServerInstance[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.close();
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('live proof helpers', () => {
  it('loads the shipped fixture and rejects malformed ones', () => {
    const fixture = loadFixture(FIXTURE_PATH);
    expect(fixture.messages.length).toBeGreaterThanOrEqual(4);
    expect(fixture.messages.some((m) => m.icsText?.includes('BEGIN:VEVENT'))).toBe(true);
    expect(() => validateFixture({})).toThrow(/messages/);
    expect(() => validateFixture({ messages: [{ label: 'x' }] })).toThrow(/rawEmail/);
  });

  it('parses CLI arguments and refuses the shared dev ports', () => {
    expect(parseArgs(['--out', 'r.json', '--drive-disabled', '--keep'])).toMatchObject({
      out: 'r.json',
      driveDisabled: true,
      keep: true,
    });
    expect(() => parseArgs(['--port', '4200'])).toThrow(/reserved/);
    expect(() => parseArgs(['--port', '4201'])).toThrow(/reserved/);
    expect(() => parseArgs(['--bogus'])).toThrow(/Unknown argument/);
    expect(() => parseArgs(['--out'])).toThrow(/needs a value/);
  });

  it('picks a free port that is not reserved', async () => {
    const port = await pickFreePort();
    expect(port).toBeGreaterThan(0);
    expect(RESERVED_PORTS).not.toContain(port);
  });

  it('redacts secrets and JWT-like tokens from report text', () => {
    const text = 'password hunter2-secret and token aaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbb.cccccccccccc';
    const out = redact(text, ['hunter2-secret']);
    expect(out).not.toContain('hunter2-secret');
    expect(out).not.toContain('aaaaaaaaaaaaaaaaaaaaaaaa');
  });
});

describe('live proof against the real server code', () => {
  it('signs up, imports the fixture and reads threads, drafts, calendar, files and drive over HTTP', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qm-live-proof-test-'));
    dirs.push(dir);
    const app = createQuantMailServer({
      authSecret: 'live-proof-test-secret-2026-abcdefghijklmnop',
      dbPath: join(dir, 'quantmail.sqlite'),
    });
    servers.push(app);
    const { url, port } = await app.listen(0, '127.0.0.1');
    expect(RESERVED_PORTS).not.toContain(port);

    const result = await runProof({ baseUrl: url, fixture: loadFixture(FIXTURE_PATH), driveConfigured: false });

    const failures = [...result.steps.filter((s) => !s.ok), ...result.checks.filter((c) => !c.ok)];
    expect(failures).toEqual([]);
    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.counts.ingested).toBe(4);
    expect(result.counts.threads).toBeGreaterThanOrEqual(3);
    expect(result.counts.threadMessages).toBeGreaterThanOrEqual(2);
    expect(result.counts.drafts).toBe(1);
    expect(result.counts.calendarEventsFromInvite).toBeGreaterThanOrEqual(1);
    const driveStep = result.steps.find((s) => s.path === '/v1/drive/uploads');
    expect(driveStep?.status).toBe(503);
    // The report must not carry the generated password or the session token.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toMatch(/Bearer /);
  });

  it('reports a failed run instead of throwing when the server is unreachable', async () => {
    const port = await pickFreePort();
    const result = await runProof({
      baseUrl: `http://127.0.0.1:${port}`,
      fixture: loadFixture(FIXTURE_PATH),
      driveConfigured: false,
      requestTimeoutMs: 2000,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBeDefined();
  });
});
