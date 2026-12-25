import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createQuantMailServer, type QuantMailServerInstance } from '../src/index.js';

// A2b persistence across a real SQLite file and a full server restart. The inbox is in memory
// until restart, so each assertion after a restart proves the row was written and hydrated.

const OWNER = 'usr_restart';
const ACCOUNT = 'acc_restart';
const active: QuantMailServerInstance[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (active.length > 0) await active.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function boot(dbPath: string): Promise<QuantMailServerInstance> {
  const app = createQuantMailServer({ dbPath, authSecret: 'a2b-restart-test-secret', quantId: false });
  active.push(app);
  await app.listen(0, '127.0.0.1');
  return app;
}

async function stop(app: QuantMailServerInstance): Promise<void> {
  const index = active.indexOf(app);
  if (index >= 0) active.splice(index, 1);
  await app.close();
}

function raw(messageId: string, subject: string, body: string): string {
  return [
    `Message-ID: <${messageId}>`,
    'From: Bank <statements@bank.example>',
    'To: alice@example.test',
    `Subject: ${subject}`,
    'Date: Mon, 21 Dec 2026 09:00:00 +0000',
    '',
    body,
  ].join('\r\n');
}

function freshDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qm-a2b-restart-'));
  dirs.push(dir);
  return join(dir, 'quantmail.sqlite');
}

describe('provider removal and identity across a server restart (A2b)', () => {
  it('keeps a provider-removed copy hidden, its thread unread state correct, and its tombstone durable', async () => {
    const dbPath = freshDb();
    const first = await boot(dbPath);
    const gone = first.inbox.ingestEmail({
      ownerId: OWNER, accountId: ACCOUNT, rawEmail: raw('gone@x', 'Gone soon', 'Gone body zebrafish'),
      providerMessageId: 'gmail-gone', unread: true,
    });
    const kept = first.inbox.ingestEmail({
      ownerId: OWNER, accountId: ACCOUNT, rawEmail: raw('kept@x', 'Kept', 'Kept body narwhal'),
      providerMessageId: 'gmail-kept', unread: false,
    });
    const goneThread = gone.thread.threadId;
    const keptThread = kept.thread.threadId;

    expect(first.inbox.removeByProviderId(OWNER, ACCOUNT, 'gmail-gone')).toBe(1);
    expect(first.inbox.getThread(goneThread, OWNER)?.messages).toEqual([]);
    expect(first.inbox.getThread(goneThread, OWNER)?.unread).toBe(false);
    await stop(first);

    const second = await boot(dbPath);
    // Removed stays removed after restart: hidden from the thread, the list and search.
    expect(second.inbox.getThread(goneThread, OWNER)?.messages).toEqual([]);
    expect(second.sqliteStore!.listMessagesByThread(goneThread)).toEqual([]);
    expect(second.sqliteStore!.searchMessages(OWNER, 'zebrafish')).toEqual([]);
    expect(second.sqliteStore!.searchMessages(OWNER, '')).toEqual([expect.objectContaining({ id: kept.message.id })]);
    // The tombstone is written: the row still exists, with removedAt set, and is never hard-deleted.
    const tombstone = second.sqliteStore!.getMessage(gone.message.id);
    expect(tombstone?.removedAt).toEqual(expect.any(String));
    expect(tombstone?.providerMessageId).toBe('gmail-gone');
    expect(second.inbox.getThread(goneThread, OWNER)?.unread).toBe(false);

    // Provider identity and the kept copy survive hydration.
    const keptCopy = second.inbox.getThread(keptThread, OWNER)?.messages[0];
    expect(keptCopy).toMatchObject({ id: kept.message.id, providerMessageId: 'gmail-kept', unread: false });
    expect(second.sqliteStore!.getMessage(kept.message.id)?.providerMessageId).toBe('gmail-kept');

    // Other owners never see the kept copy, and a repeated removal after restart is a no-op.
    expect(second.inbox.getThread(keptThread, 'usr_other')).toBeNull();
    expect(second.inbox.removeByProviderId(OWNER, ACCOUNT, 'gmail-gone')).toBe(0);
    await stop(second);
  });

  it('keeps unread state reconciled by a duplicate ingest after a restart', async () => {
    const dbPath = freshDb();
    const first = await boot(dbPath);
    const original = first.inbox.ingestEmail({
      ownerId: OWNER, accountId: ACCOUNT, rawEmail: raw('dup@x', 'Duplicate', 'Dup body okapi'),
      providerMessageId: 'gmail-dup', unread: true,
    });
    expect(original.thread.unread).toBe(true);
    const again = first.inbox.ingestEmail({
      ownerId: OWNER, accountId: ACCOUNT, rawEmail: raw('dup@x', 'Duplicate', 'Dup body okapi'),
      providerMessageId: 'gmail-dup-renamed', unread: false,
    });
    expect(again.duplicate).toBe(true);
    expect(first.inbox.getThread(original.thread.threadId, OWNER)).toMatchObject({ unread: false, messageCount: 1 });
    await stop(first);

    const second = await boot(dbPath);
    const thread = second.inbox.getThread(original.thread.threadId, OWNER);
    expect(thread).toMatchObject({ unread: false, messageCount: 1 });
    expect(thread?.messages).toEqual([expect.objectContaining({ id: original.message.id, unread: false, providerMessageId: 'gmail-dup-renamed' })]);
    expect(second.sqliteStore!.getMessage(original.message.id)).toMatchObject({ unread: false, providerMessageId: 'gmail-dup-renamed' });
    await stop(second);
  });
});
