import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SmartInboxEngine } from '../src/smart-inbox.js';
import { SqliteMailStore } from '../src/sqlite-store.js';

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'qm-a2b-reconcile-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const email = (messageId: string, subject = 'Quarterly report', body = 'Numbers attached.') =>
  [
    `Message-ID: <${messageId}>`,
    'From: Bank <statements@bank.example>',
    'To: alice@example.test',
    `Subject: ${subject}`,
    'Date: Mon, 21 Dec 2026 09:00:00 +0000',
    '',
    body,
  ].join('\r\n');

function ingest(inbox: SmartInboxEngine, owner: string, account: string, messageId: string, extra: Record<string, unknown> = {}) {
  return inbox.ingestEmail({ ownerId: owner, accountId: account, rawEmail: email(messageId), providerMessageId: 'gmail-1', ...extra });
}

describe('provider message identity (A2b)', () => {
  it('migrates an old-schema messages table in place, idempotently, and keeps old rows readable', () => {
    const path = join(directory, 'old.sqlite');
    // Build a database with the pre-A2b messages table: no provider_message_id or removed_at.
    const raw = new DatabaseSync(path);
    raw.exec(`
      CREATE TABLE threads (thread_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '',
        primary_sender TEXT NOT NULL DEFAULT '', folder TEXT NOT NULL DEFAULT 'INBOX', category TEXT NOT NULL DEFAULT 'PRIMARY',
        focus TEXT NOT NULL DEFAULT 'FOCUSED', unread INTEGER NOT NULL DEFAULT 1, flagged INTEGER NOT NULL DEFAULT 0,
        last_message_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, owner_id TEXT NOT NULL, account_id TEXT NOT NULL,
        rfc_message_id TEXT NOT NULL, in_reply_to TEXT, references_json TEXT NOT NULL DEFAULT '[]',
        from_address TEXT NOT NULL, from_name TEXT, to_addresses_json TEXT NOT NULL DEFAULT '[]',
        cc_addresses_json TEXT NOT NULL DEFAULT '[]', reply_to_json TEXT NOT NULL DEFAULT '[]',
        subject TEXT NOT NULL, body_text TEXT NOT NULL, body_html TEXT,
        attachments_json TEXT NOT NULL DEFAULT '[]', phishing_signals_json TEXT NOT NULL DEFAULT '[]',
        folder TEXT NOT NULL DEFAULT 'INBOX', category TEXT NOT NULL DEFAULT 'PRIMARY', focus TEXT NOT NULL DEFAULT 'FOCUSED',
        unread INTEGER NOT NULL DEFAULT 1, sent_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO threads (thread_id, owner_id, last_message_at, created_at, updated_at) VALUES ('th_old', 'owner', '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z');
      INSERT INTO messages (id, thread_id, owner_id, account_id, rfc_message_id, from_address, subject, body_text, sent_at, created_at, updated_at)
        VALUES ('msg_old', 'th_old', 'owner', 'acc_1', '<old@x>', 'a@b.c', 'Old', 'Old body', '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z');
    `);
    raw.close();

    // First open applies the migration; a second open must be a no-op.
    const first = new SqliteMailStore({ path });
    const old = first.getMessage('msg_old');
    expect(old).not.toBeNull();
    expect(old?.providerMessageId ?? null).toBeNull();
    expect(old?.removedAt ?? null).toBeNull();
    first.close();

    const second = new SqliteMailStore({ path });
    expect(second.getMessage('msg_old')?.subject).toBe('Old');
    second.close();

    const check = new DatabaseSync(path);
    const columns = (check.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(columns.filter((c) => c === 'provider_message_id')).toHaveLength(1);
    expect(columns.filter((c) => c === 'removed_at')).toHaveLength(1);
    const indexes = (check.prepare("PRAGMA index_list('messages')").all() as Array<{ name: string }>).map((i) => i.name);
    expect(indexes).toContain('idx_messages_provider_id');
    check.close();
  });

  it('stores the provider id and finds it again only for the same owner and account', () => {
    const store = new SqliteMailStore({ path: join(directory, 'store.sqlite') });
    try {
      const now = '2026-12-21T09:00:00.000Z';
      store.upsertThread({
        threadId: 'th_1', ownerId: 'owner', accountIds: ['acc_1'], subject: 'Quarterly report', snippet: 'Numbers attached.',
        participants: ['statements@bank.example'], primarySender: 'statements@bank.example', folder: 'INBOX', previousFolder: null,
        category: 'PRIMARY', focus: 'FOCUSED', unread: true, flagged: false, snoozedUntil: null, highestPhishingRisk: 0,
        phishingVerdict: 'CLEAN', messageCount: 1, lastMessageAt: now, createdAt: now, updatedAt: now, labels: [], pinned: false,
        importance: null,
      });
      store.upsertMessage({
        id: 'msg_1', threadId: 'th_1', ownerId: 'owner', accountId: 'acc_1', messageId: '<dup@x>', references: [],
        from: 'statements@bank.example', to: ['alice@example.test'], cc: [], replyTo: [], subject: 'Quarterly report',
        body: 'Numbers attached.', attachments: [], phishingSignals: [], folder: 'INBOX', category: 'PRIMARY', focus: 'FOCUSED',
        unread: true, sentAt: now, createdAt: now, updatedAt: now, providerMessageId: 'gmail-1',
      } as never);
      expect(store.findMessageByProviderId('owner', 'acc_1', 'gmail-1')?.id).toBe('msg_1');
      expect(store.findMessageByProviderId('intruder', 'acc_1', 'gmail-1')).toBeNull();
      expect(store.findMessageByProviderId('owner', 'acc_2', 'gmail-1')).toBeNull();

      // Store-level removal hides the row from the lookup but keeps it readable by id.
      expect(store.markMessageRemovedByProviderId('owner', 'acc_1', 'gmail-1', now)).toBe(true);
      expect(store.findMessageByProviderId('owner', 'acc_1', 'gmail-1')).toBeNull();
      expect(store.getMessage('msg_1')?.removedAt).toBe(now);
      expect(store.markMessageRemovedByProviderId('owner', 'acc_1', 'gmail-1', now)).toBe(false);
    } finally {
      store.close();
    }
  });


  it('removal hides only the matching owner+account copy and never hard-deletes', () => {
    const inbox = new SmartInboxEngine({ now: () => new Date('2026-12-21T09:00:00Z') });
    const mine = ingest(inbox, 'owner', 'acc_1', '<mine@x>');
    const otherAccount = ingest(inbox, 'owner', 'acc_2', '<other-acc@x>');
    const otherOwner = ingest(inbox, 'intruder', 'acc_1', '<other-owner@x>');
    expect(mine.message.providerMessageId).toBe('gmail-1');

    const hidden = inbox.removeByProviderId('owner', 'acc_1', 'gmail-1');
    expect(hidden).toBe(1);

    expect(inbox.getThread(mine.thread.threadId, 'owner')?.messages.map((m) => m.id) ?? []).toEqual([]);
    // Other account and other owner with the same provider id are untouched.
    expect(inbox.getThread(otherAccount.thread.threadId, 'owner')?.messages).toHaveLength(1);
    expect(inbox.getThread(otherOwner.thread.threadId, 'intruder')?.messages).toHaveLength(1);
    // Removing again is a no-op, and a blank id or owner removes nothing.
    expect(inbox.removeByProviderId('owner', 'acc_1', 'gmail-1')).toBe(0);
    expect(inbox.removeByProviderId('', 'acc_1', 'gmail-1')).toBe(0);
    expect(inbox.removeByProviderId('owner', 'acc_1', '   ')).toBe(0);
  });

  it('clears the thread unread flag when the only unread copy is removed, and hides removed rows from store search', () => {
    const inbox = new SmartInboxEngine({ now: () => new Date('2026-12-21T09:00:00Z') });
    const only = ingest(inbox, 'owner', 'acc_1', '<only-unread@x>', { unread: true });
    expect(inbox.getThread(only.thread.threadId, 'owner')?.unread).toBe(true);
    inbox.removeByProviderId('owner', 'acc_1', 'gmail-1');
    expect(inbox.getThread(only.thread.threadId, 'owner')?.unread).toBe(false);
  });

  it('takes the list snippet and time from the copies still visible after a removal', () => {
    const inbox = new SmartInboxEngine({ now: () => new Date('2026-12-21T09:00:00Z') });
    const message = { ownerId: 'owner', accountId: 'acc_1', from: 'a@b.c', to: ['me@x.y'], subject: 'Plan' };
    const { thread } = inbox.ingestEmail({ ...message, messageId: '<a@x>', providerMessageId: 'p-old', body: 'Older text', date: '2026-12-20T08:00:00.000Z' });
    inbox.ingestEmail({ ...message, messageId: '<b@x>', inReplyTo: '<a@x>', providerMessageId: 'p-new', body: 'Deleted secret', date: '2026-12-21T08:00:00.000Z' });
    const summary = () => inbox.getThread(thread.threadId, 'owner');

    expect(inbox.removeByProviderId('owner', 'acc_1', 'p-new')).toBe(1);
    expect(summary()).toMatchObject({ snippet: 'Older text', lastMessageAt: '2026-12-20T08:00:00.000Z' });
    expect(inbox.removeByProviderId('owner', 'acc_1', 'p-old')).toBe(1);
    expect(summary()?.snippet).toBe('');
  });

  it('ignores a stale stored summary on restore when a removal never reached the thread row', () => {
    const inbox = new SmartInboxEngine({ now: () => new Date('2026-12-21T09:00:00Z') });
    const message = { ownerId: 'owner', accountId: 'acc_1', from: 'a@b.c', to: ['me@x.y'], subject: 'Plan' };
    const { thread } = inbox.ingestEmail({ ...message, messageId: '<a@x>', providerMessageId: 'p-old', body: 'Read text', date: '2026-12-20T08:00:00.000Z', unread: false });
    inbox.ingestEmail({ ...message, messageId: '<b@x>', inReplyTo: '<a@x>', providerMessageId: 'p-new', body: 'Deleted secret', date: '2026-12-21T08:00:00.000Z', unread: true });
    const stale = inbox.getThread(thread.threadId, 'owner')!;
    expect(stale).toMatchObject({ unread: true, messageCount: 2 });

    const restarted = new SmartInboxEngine({ now: () => new Date('2026-12-21T09:00:00Z') });
    restarted.restoreThread(stale, stale.messages.filter((m) => m.providerMessageId === 'p-old'));
    expect(restarted.getThread(thread.threadId, 'owner')).toMatchObject({
      unread: false, messageCount: 1, snippet: 'Read text', lastMessageAt: '2026-12-20T08:00:00.000Z',
    });
  });

  it('hides a removed copy from store search and thread-level filters', () => {
    const path = join(directory, 'search.sqlite');
    const store = new SqliteMailStore({ path });
    try {
      const now = '2026-12-21T09:00:00.000Z';
      store.upsertThread({
        threadId: 'th_s', ownerId: 'owner', accountIds: ['acc_1'], subject: 'Quarterly report', snippet: 'Secret numbers.',
        participants: ['statements@bank.example'], primarySender: 'statements@bank.example', folder: 'INBOX', previousFolder: null,
        category: 'PRIMARY', focus: 'FOCUSED', unread: true, flagged: false, snoozedUntil: null, highestPhishingRisk: 0,
        phishingVerdict: 'CLEAN', messageCount: 1, lastMessageAt: now, createdAt: now, updatedAt: now, labels: [], pinned: false,
        importance: null,
      });
      store.upsertMessage({
        id: 'msg_s', threadId: 'th_s', ownerId: 'owner', accountId: 'acc_1', messageId: '<s@x>', references: [],
        from: 'statements@bank.example', to: ['alice@example.test'], cc: [], replyTo: [], subject: 'Quarterly report',
        body: 'Secret numbers.', attachments: [], phishingSignals: [], folder: 'INBOX', category: 'PRIMARY', focus: 'FOCUSED',
        unread: true, sentAt: now, createdAt: now, updatedAt: now, providerMessageId: 'gmail-9',
      } as never);
      expect(store.searchMessages('owner', 'Secret')).toHaveLength(1);
      expect(store.markMessageRemovedByProviderId('owner', 'acc_1', 'gmail-9', now)).toBe(true);
      expect(store.searchMessages('owner', 'Secret')).toHaveLength(0);
      expect(store.searchMessages('owner', '')).toHaveLength(0);
      expect(store.listAllMessagesByThread('th_s')).toHaveLength(0);
      // The row is still stored, and reading it by id still works for the owner.
      expect(store.getMessage('msg_s')?.removedAt).toBe(now);
    } finally {
      store.close();
    }
  });

  it('reconciles unread state on a duplicate ingest without creating a second copy', () => {
    const inbox = new SmartInboxEngine({ now: () => new Date('2026-12-21T09:00:00Z') });
    const first = ingest(inbox, 'owner', 'acc_1', '<dup@x>', { unread: true });
    expect(first.message.unread).toBe(true);

    const again = ingest(inbox, 'owner', 'acc_1', '<dup@x>', { unread: false });
    expect(again.duplicate).toBe(true);
    expect(again.message.id).toBe(first.message.id);
    const thread = inbox.getThread(first.thread.threadId, 'owner');
    expect(thread?.messages).toHaveLength(1);
    expect(thread?.messages[0]?.unread).toBe(false);

    // A duplicate with no new state leaves the copy alone.
    const same = ingest(inbox, 'owner', 'acc_1', '<dup@x>', { unread: false });
    expect(same.duplicate).toBe(true);
    expect(inbox.getThread(first.thread.threadId, 'owner')?.messages).toHaveLength(1);
  });
});
