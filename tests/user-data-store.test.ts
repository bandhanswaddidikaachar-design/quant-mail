import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UserDataError, UserDataStore, DEFAULT_PREFS } from '../src/user-data-store.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function expectUserDataError(fn: () => unknown, code: string, status: number): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(UserDataError);
  const err = caught as UserDataError;
  expect(err.code).toBe(code);
  expect(err.status).toBe(status);
  expect(typeof err.message).toBe('string');
}

describe('UserDataStore', () => {
  let now: Date;
  let store: UserDataStore;
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };

  beforeEach(() => {
    now = new Date('2026-12-01T10:00:00.000Z');
    store = new UserDataStore({ dbPath: ':memory:', now: () => now });
  });

  afterEach(() => {
    store.close();
  });

  it('defaults to an in-memory database when dbPath is omitted', () => {
    const s = new UserDataStore();
    expect(s.listLabels('u1')).toEqual([]);
    s.close();
  });

  describe('labels', () => {
    it('creates, lists, updates and deletes labels per owner', () => {
      const label = store.createLabel('u1', { name: 'Work', color: '#ff0000' });
      expect(label.id).toMatch(UUID_RE);
      expect(label.createdAt).toMatch(ISO_RE);
      expect(label).toMatchObject({ ownerId: 'u1', name: 'Work', color: '#ff0000' });
      store.createLabel('u1', { name: 'alpha' });

      expect(store.listLabels('u1').map((l) => l.name)).toEqual(['alpha', 'Work']);
      expect(store.listLabels('u2')).toEqual([]);

      advance(1000);
      const updated = store.updateLabel('u1', label.id, { name: 'Office' });
      expect(updated).toMatchObject({ name: 'Office', color: '#ff0000' });
      expect(updated.updatedAt).not.toBe(label.updatedAt);

      expect(store.deleteLabel('u2', label.id)).toBe(false);
      expect(store.deleteLabel('u1', label.id)).toBe(true);
      expect(store.listLabels('u1').map((l) => l.name)).toEqual(['alpha']);
    });

    it('rejects duplicate names case-insensitively within an owner only', () => {
      store.createLabel('u1', { name: 'Work' });
      expectUserDataError(() => store.createLabel('u1', { name: '  WORK ' }), 'LABEL_EXISTS', 409);
      expect(store.createLabel('u2', { name: 'work' }).ownerId).toBe('u2');

      const other = store.createLabel('u1', { name: 'Home' });
      expectUserDataError(() => store.updateLabel('u1', other.id, { name: 'work' }), 'LABEL_EXISTS', 409);
      // Renaming a label to a different case of its own name is allowed.
      expect(store.updateLabel('u1', other.id, { name: 'HOME' }).name).toBe('HOME');
    });

    it('does not let another owner update a label and validates input', () => {
      const label = store.createLabel('u1', { name: 'Work' });
      expectUserDataError(() => store.updateLabel('u2', label.id, { name: 'x' }), 'NOT_FOUND', 404);
      expectUserDataError(() => store.createLabel('u1', { name: '   ' }), 'INVALID_INPUT', 400);
    });
  });

  describe('views', () => {
    it('creates, updates and deletes saved views', () => {
      const view = store.createView('u1', {
        name: 'Unread from boss',
        icon: 'star',
        filters: { from: 'boss@example.com', unread: true, hasAttachment: false },
      });
      expect(view.id).toMatch(UUID_RE);
      expect(store.listViews('u1')).toEqual([view]);
      expect(store.listViews('u2')).toEqual([]);

      const updated = store.updateView('u1', view.id, { filters: { q: 'invoice', label: 'Finance' } });
      expect(updated.filters).toEqual({ q: 'invoice', label: 'Finance' });
      expect(updated.name).toBe('Unread from boss');
      expect(store.listViews('u1')[0]?.filters).toEqual({ q: 'invoice', label: 'Finance' });

      expectUserDataError(() => store.updateView('u2', view.id, { name: 'x' }), 'NOT_FOUND', 404);
      expect(store.deleteView('u1', view.id)).toBe(true);
      expect(store.listViews('u1')).toEqual([]);
    });

    it('rejects unknown filters and bad filter types', () => {
      expectUserDataError(
        () => store.createView('u1', { name: 'v', filters: { bogus: 1 } as never }),
        'INVALID_INPUT',
        400,
      );
      expectUserDataError(
        () => store.createView('u1', { name: 'v', filters: { unread: 'yes' } as never }),
        'INVALID_INPUT',
        400,
      );
    });
  });

  describe('prefs', () => {
    it('returns defaults and merges stored values', () => {
      expect(store.getPrefs('u1')).toEqual(DEFAULT_PREFS);
      const saved = store.putPrefs('u1', { theme: 'dark', undoSendSeconds: 10, swipeActions: { left: 'delete', right: 'snooze' } });
      expect(saved.theme).toBe('dark');
      store.putPrefs('u1', { highContrast: true });

      const prefs = store.getPrefs('u1');
      expect(prefs).toMatchObject({
        theme: 'dark',
        highContrast: true,
        undoSendSeconds: 10,
        swipeActions: { left: 'delete', right: 'snooze' },
        language: DEFAULT_PREFS.language,
      });
      expect(store.getPrefs('u2')).toEqual(DEFAULT_PREFS);
    });

    it('migrates legacy-only, typed-only and previously default-filled swipe rows on read', () => {
      // Seed the isolated SQLite database as an older version, without going through today's writer.
      const db: DatabaseSync = store['db'];
      const seed = db.prepare('INSERT INTO ud_prefs (owner_id, prefs_json, updated_at) VALUES (?, ?, ?)');
      seed.run('legacy', JSON.stringify({ swipeActions: { left: ['star', 'snooze'], right: [] } }), now.toISOString());
      seed.run('typed', JSON.stringify({ swipeLeft: 'move', swipeRight: 'delete' }), now.toISOString());
      seed.run('mixed', JSON.stringify({
        ...DEFAULT_PREFS, swipeRight: 'flag', swipeActions: { left: 'trash', right: 'markRead' },
      }), now.toISOString());
      expect(store.getPrefs('legacy')).toMatchObject({ swipeLeft: 'flag', swipeRight: 'none' });
      expect(store.getPrefs('typed').swipeActions).toEqual({ left: 'move', right: 'trash' });
      expect(store.getPrefs('mixed')).toMatchObject({
        swipeLeft: 'delete', swipeRight: 'flag', swipeActions: { left: 'trash', right: 'star' },
      });
      expect(store.putPrefs('legacy', { theme: 'dark' }).swipeActions).toEqual({ left: ['star', 'snooze'], right: [] });
    });

    it('mirrors edits in either direction, preserving the secondary action and caller input', () => {
      const swipeActions = { left: ['mark_read', 'pin'], right: ['star', 'trash'] };
      const original = store.putPrefs('u1', { swipeActions });
      expect(original).toMatchObject({ swipeLeft: 'read', swipeRight: 'flag' });
      const saved = store.putPrefs('u1', { swipeLeft: 'delete', swipeRight: 'none' });
      expect(saved.swipeActions).toEqual({ left: ['trash', 'pin'], right: ['none', 'trash'] });
      expect(store.getPrefs('u1')).toEqual(saved);
      expect(swipeActions).toEqual({ left: ['mark_read', 'pin'], right: ['star', 'trash'] });
      expect(store.putPrefs('u1', { swipeRight: 'read' }).swipeActions.right).toEqual(['markRead', 'trash']);
      expect(store.putPrefs('u1', { swipeActions: { left: 'archive', right: 'toggleRead' } })).toMatchObject({
        swipeLeft: 'archive', swipeRight: 'read', swipeActions: { left: 'archive', right: 'toggleRead' },
      });
      expect(store.getPrefs('u2')).toEqual(DEFAULT_PREFS);
    });

    it('preserves disabled and unsupported legacy actions without falling through to a second action', () => {
      for (const left of ['', 'off', [], ['none', 'trash'], ['pin', 'star'], 'future-action']) {
        const saved = store.putPrefs('u1', { swipeActions: { left, right: 'markUnread' } });
        expect(saved).toMatchObject({ swipeLeft: 'none', swipeRight: 'read' });
        expect(store.getPrefs('u1').swipeActions.left).toEqual(left);
      }
    });

    it('allows a typed disable to turn off a mobile-only primary without losing its secondary', () => {
      store.putPrefs('u1', { swipeActions: { left: ['pin', 'archive'], right: 'star' } });
      expect(store.getPrefs('u1').swipeActions.left).toEqual(['pin', 'archive']);
      store.putPrefs('u1', { swipeLeft: 'none' });
      expect(store.getPrefs('u1').swipeActions.left).toEqual(['none', 'archive']);
    });

    it('applies explicit typed changes over a stale alias and validates both before writing', () => {
      const saved = store.putPrefs('u1', {
        swipeLeft: 'snooze', swipeActions: { left: ['archive', 'star'], right: 'delete' },
      });
      expect(saved.swipeActions.left).toEqual(['snooze', 'star']);
      expect(saved.swipeRight).toBe('delete');
      expectUserDataError(() => store.putPrefs('u1', { swipeLeft: 'trash' } as never), 'INVALID_PREFS', 400);
      expectUserDataError(() => store.putPrefs('u1', { swipeRight: 'markRead' } as never), 'INVALID_PREFS', 400);
      expect(store.getPrefs('u1')).toEqual(saved);
    });

    it('does not let callers mutate the defaults', () => {
      const prefs = store.getPrefs('u1');
      prefs.swipeActions.left = 'mutated';
      expect(store.getPrefs('u1').swipeActions.left).toBe(DEFAULT_PREFS.swipeActions.left);
    });

    it.each([
      [{ nope: true }],
      [{ theme: 'blue' }],
      [{ highContrast: 'true' }],
      [{ language: '' }],
      [{ undoSendSeconds: 61 }],
      [{ undoSendSeconds: -1 }],
      [{ undoSendSeconds: 2.5 }],
      [{ swipeActions: { left: 'archive' } }],
      [{ swipeActions: { left: 'a', right: 'b', up: 'c' } }],
      [{ notifications: [] }],
      [{ shortcuts: 1 }],
    ])('rejects invalid prefs %j', (partial) => {
      expectUserDataError(() => store.putPrefs('u1', partial as never), 'INVALID_PREFS', 400);
      expect(store.getPrefs('u1')).toEqual(DEFAULT_PREFS);
    });

    it('accepts boundary values', () => {
      expect(store.putPrefs('u1', { undoSendSeconds: 0 }).undoSendSeconds).toBe(0);
      expect(store.putPrefs('u1', { undoSendSeconds: 30 }).undoSendSeconds).toBe(30);
      expect(store.putPrefs('u1', { notifications: { push: false } }).notifications).toEqual({ push: false });
    });

    it('accepts list-shaped hover, swipe and shortcut prefs', () => {
      const saved = store.putPrefs('u1', {
        hoverActions: ['archive', 'trash', 'read'],
        swipeActions: { left: ['archive', 'trash'], right: 'snooze' },
        shortcuts: { archive: 'e', reply: 'r' },
      });
      expect(saved.hoverActions).toEqual(['archive', 'trash', 'read']);
      expect(saved.swipeActions).toEqual({ left: ['archive', 'trash'], right: 'snooze' });
      expect(saved.shortcuts).toEqual({ archive: 'e', reply: 'r' });
      expect(store.putPrefs('u1', { hoverActions: false }).hoverActions).toBe(false);
    });

    it.each([
      [{ hoverActions: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }],
      [{ hoverActions: ['ok', 'not ok'] }],
      [{ hoverActions: [1] }],
      [{ swipeActions: { left: ['a', 'b', 'c'], right: 'x' } }],
      [{ shortcuts: { archive: 1 } }],
    ])('rejects invalid list prefs %j', (partial) => {
      expectUserDataError(() => store.putPrefs('u1', partial as never), 'INVALID_PREFS', 400);
    });
  });

  describe('blocked senders', () => {
    it('stores lowercased emails and checks per owner', () => {
      store.addBlockedSender('u1', 'Spam@Example.COM');
      store.addBlockedSender('u1', 'spam@example.com');
      expect(store.listBlockedSenders('u1').map((b) => b.email)).toEqual(['spam@example.com']);
      expect(store.isBlocked('u1', 'SPAM@example.com')).toBe(true);
      expect(store.isBlocked('u2', 'spam@example.com')).toBe(false);

      expect(store.removeBlockedSender('u1', 'SPAM@EXAMPLE.COM')).toBe(true);
      expect(store.isBlocked('u1', 'spam@example.com')).toBe(false);
      expectUserDataError(() => store.addBlockedSender('u1', 'not-an-email'), 'INVALID_INPUT', 400);
    });
  });

  describe('feedback', () => {
    it('stores feedback and validates rating', () => {
      const fb = store.addFeedback('u1', { kind: 'bug', message: 'Broken', rating: 4 });
      expect(fb.id).toMatch(UUID_RE);
      expect(fb).toMatchObject({ kind: 'bug', message: 'Broken', rating: 4 });
      expect(store.addFeedback('u1', { kind: 'idea', message: 'More' }).rating).toBeNull();
      expect(store.listFeedback('u1')).toHaveLength(2);
      expectUserDataError(() => store.addFeedback('u1', { kind: 'bug', message: 'x', rating: 6 }), 'INVALID_INPUT', 400);
      expectUserDataError(() => store.addFeedback('u1', { kind: 'bug', message: '' }), 'INVALID_INPUT', 400);
    });
  });

  describe('token denylist', () => {
    it('revokes tokens and prunes expired entries', () => {
      store.revokeToken('jti-short', new Date(now.getTime() + 60_000));
      store.revokeToken('jti-long', new Date(now.getTime() + 3_600_000).toISOString());
      expect(store.isTokenRevoked('jti-short')).toBe(true);
      expect(store.isTokenRevoked('jti-long')).toBe(true);
      expect(store.isTokenRevoked('other')).toBe(false);

      expect(store.pruneExpired()).toBe(0);
      advance(120_000);
      expect(store.pruneExpired()).toBe(1);
      expect(store.isTokenRevoked('jti-short')).toBe(false);
      expect(store.isTokenRevoked('jti-long')).toBe(true);
    });

    it('keeps the later expiry when revoked twice and rejects bad dates', () => {
      store.revokeToken('j', new Date(now.getTime() + 3_600_000));
      store.revokeToken('j', new Date(now.getTime() + 1_000));
      advance(10_000);
      store.pruneExpired();
      expect(store.isTokenRevoked('j')).toBe(true);
      expectUserDataError(() => store.revokeToken('j2', 'not a date'), 'INVALID_INPUT', 400);
    });
  });

  describe('announcements', () => {
    it('lists published announcements with a per-owner seen flag', () => {
      const a = store.createAnnouncement({ title: 'New', body: 'Dark mode', publishedAt: '2026-11-30T00:00:00.000Z' });
      store.createAnnouncement({ title: 'Future', body: 'Soon', publishedAt: '2027-01-01T00:00:00.000Z' });

      expect(store.listAnnouncements('u1')).toEqual([{ ...a, seen: false }]);
      store.markAnnouncementSeen('u1', a.id);
      store.markAnnouncementSeen('u1', a.id);
      expect(store.listAnnouncements('u1')[0]?.seen).toBe(true);
      expect(store.listAnnouncements('u2')[0]?.seen).toBe(false);
      expectUserDataError(() => store.markAnnouncementSeen('u1', 'missing'), 'NOT_FOUND', 404);
    });
  });

  describe('push devices', () => {
    it('registers, upserts by token and unregisters', () => {
      const d = store.registerDevice('u1', { token: 'tok-1', platform: 'ios' });
      expect(d.id).toMatch(UUID_RE);
      const again = store.registerDevice('u1', { token: 'tok-1', platform: 'ios' });
      expect(again.id).toBe(d.id);
      expect(store.listDevices('u1')).toHaveLength(1);

      // Token handed to a new owner (e.g. re-login on the same phone) moves.
      store.registerDevice('u2', { token: 'tok-1', platform: 'ios' });
      expect(store.listDevices('u1')).toHaveLength(0);
      expect(store.unregisterDevice('u1', 'tok-1')).toBe(false);
      expect(store.unregisterDevice('u2', 'tok-1')).toBe(true);
      expect(store.listDevices('u2')).toHaveLength(0);

      expectUserDataError(() => store.registerDevice('u1', { token: 't', platform: 'symbian' as never }), 'INVALID_INPUT', 400);
    });
  });

  describe('referrals', () => {
    it('returns a stable code and counts invites', () => {
      const first = store.getReferral('u1');
      expect(first.code).toMatch(/^[A-Z2-9]{8}$/);
      expect(first.invitedCount).toBe(0);
      expect(store.getReferral('u1').code).toBe(first.code);
      expect(store.getReferral('u2').code).not.toBe(first.code);

      store.addReferralInvite('u1', 'a@example.com');
      store.addReferralInvite('u1', 'A@example.com');
      expect(store.addReferralInvite('u1', 'b@example.com').invitedCount).toBe(2);
      expect(store.findReferralOwner(first.code.toLowerCase())).toBe('u1');
      expect(store.findReferralOwner('NOPE')).toBeNull();
    });
  });

  describe('support chat', () => {
    it('stores messages per owner in order and validates sender', () => {
      store.addSupportMessage('u1', { body: 'Help', from: 'user' });
      advance(1000);
      store.addSupportMessage('u1', { body: 'Hi, how can I help?', from: 'agent' });
      store.addSupportMessage('u2', { body: 'Other', from: 'user' });

      const msgs = store.listSupportMessages('u1');
      expect(msgs.map((m) => [m.from, m.body])).toEqual([
        ['user', 'Help'],
        ['agent', 'Hi, how can I help?'],
      ]);
      expect(msgs[0]?.id).toMatch(UUID_RE);
      expect(msgs[0]?.createdAt).toMatch(ISO_RE);
      expectUserDataError(() => store.addSupportMessage('u1', { body: 'x', from: 'bot' as never }), 'INVALID_INPUT', 400);
      expectUserDataError(() => store.addSupportMessage('u1', { body: '', from: 'user' }), 'INVALID_INPUT', 400);
    });
  });

  it('persists across instances when given a file path', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'uds-'));
    try {
      const path = join(dir, 'user-data.db');
      const a = new UserDataStore({ dbPath: path });
      a.createLabel('u1', { name: 'Kept' });
      a.putPrefs('u1', { theme: 'light' });
      const code = a.getReferral('u1').code;
      a.close();

      const b = new UserDataStore({ dbPath: path });
      expect(b.listLabels('u1').map((l) => l.name)).toEqual(['Kept']);
      expect(b.getPrefs('u1').theme).toBe('light');
      expect(b.getReferral('u1').code).toBe(code);
      b.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
