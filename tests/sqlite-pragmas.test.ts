import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuthSecurityStore } from '../src/auth-security-store.js';
import { CalendarStore } from '../src/calendar-engine.js';
import { SqliteRetryStore } from '../src/delivery-queue-store.js';
import { MailRulesStore } from '../src/mail-rules.js';
import { PeopleStore } from '../src/people-engine.js';
import { PushTokenStore } from '../src/push-notifications.js';
import { getPortalRecoveryEmail } from '../src/quant-id/account-portal.js';
import { openQuantIdDatabase } from '../src/quant-id/adapter.js';
import { TotpStore } from '../src/quant-id/totp.js';
import { configureSqliteConnection } from '../src/sqlite-pragmas.js';
import { SqliteMailStore } from '../src/sqlite-store.js';
import { UserDataStore } from '../src/user-data-store.js';

// SQLite's numeric codes for PRAGMA synchronous.
const NORMAL = 1;
const FULL = 2;

interface Pragmas {
  journal: string;
  synchronous: number;
  busy: number;
}

function read(db: DatabaseSync): Pragmas {
  const value = (sql: string): unknown => Object.values(db.prepare(sql).get() ?? {})[0];
  return {
    journal: String(value('PRAGMA journal_mode;')).toLowerCase(),
    synchronous: Number(value('PRAGMA synchronous;')),
    busy: Number(value('PRAGMA busy_timeout;')),
  };
}

/** The store's own connection. synchronous and busy_timeout are per connection, so read them there. */
function connectionOf(store: object): DatabaseSync {
  const db: unknown = Reflect.get(store, 'db');
  if (!(db instanceof DatabaseSync)) throw new Error('store has no DatabaseSync connection named db');
  return db;
}

let dir = '';
const closers: Array<() => void> = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qm-pragmas-'));
});

afterEach(() => {
  for (const close of closers.splice(0)) {
    try {
      close();
    } catch {
      // already closed
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

function open<T extends { close(): void }>(store: T): T {
  closers.push(() => store.close());
  return store;
}

describe('file-backed stores read back WAL, busy_timeout 5000 and the chosen synchronous level', () => {
  const normalStores: Array<[string, (path: string) => { close(): void }]> = [
    ['SqliteMailStore', (path) => new SqliteMailStore({ path })],
    ['UserDataStore', (path) => new UserDataStore({ dbPath: path })],
    ['CalendarStore', (path) => new CalendarStore({ dbPath: path })],
    ['MailRulesStore', (path) => new MailRulesStore({ dbPath: path })],
    ['PeopleStore', (path) => new PeopleStore({ dbPath: path })],
    ['PushTokenStore', (path) => new PushTokenStore({ dbPath: path })],
    ['TotpStore', (path) => new TotpStore({ dbPath: path, keySecret: 'test-secret-for-pragmas' })],
  ];

  for (const [name, make] of normalStores) {
    it(`${name}: WAL, NORMAL, 5000`, () => {
      const store = open(make(join(dir, `${name}.sqlite`)));
      expect(read(connectionOf(store))).toEqual({ journal: 'wal', synchronous: NORMAL, busy: 5000 });
    });
  }

  // These two keep FULL: a queued retry is an accepted send, and a revoked session must stay revoked
  // after a power loss.
  const fullStores: Array<[string, (path: string) => { close(): void }]> = [
    ['SqliteRetryStore', (path) => new SqliteRetryStore({ dbPath: path })],
    ['AuthSecurityStore', (path) => new AuthSecurityStore(path)],
  ];

  for (const [name, make] of fullStores) {
    it(`${name}: WAL, FULL, 5000`, () => {
      const store = open(make(join(dir, `${name}.sqlite`)));
      expect(read(connectionOf(store))).toEqual({ journal: 'wal', synchronous: FULL, busy: 5000 });
    });
  }

  it('openQuantIdDatabase: WAL, NORMAL, 5000', () => {
    const db = openQuantIdDatabase(join(dir, 'quantid.sqlite'));
    closers.push(() => db.close());
    expect(read(db)).toEqual({ journal: 'wal', synchronous: NORMAL, busy: 5000 });
  });

  it('QuantID portal database is created in WAL mode', () => {
    expect(getPortalRecoveryEmail(dir, 'acct-1')).toBeNull();
    // journal_mode=WAL is stored in the file, so a second connection sees it.
    const check = new DatabaseSync(join(dir, 'quantid-portal.sqlite'));
    closers.push(() => check.close());
    expect(read(check).journal).toBe('wal');
  });

  it('SqliteMailStore keeps its busyTimeoutMs option', () => {
    const store = open(new SqliteMailStore({ path: join(dir, 'busy.sqlite'), busyTimeoutMs: 1234 }));
    expect(read(connectionOf(store)).busy).toBe(1234);
  });
});

describe('in-memory stores keep their memory journal', () => {
  it('does not switch :memory: databases to WAL', () => {
    const stores = [
      open(new SqliteMailStore()),
      open(new UserDataStore()),
      open(new CalendarStore()),
      open(new SqliteRetryStore()),
      open(new MailRulesStore()),
      open(new PeopleStore()),
      open(new PushTokenStore()),
      open(new AuthSecurityStore()),
      open(new TotpStore()),
    ];
    for (const store of stores) {
      const pragmas = read(connectionOf(store));
      expect(pragmas.journal).toBe('memory');
      expect(pragmas.busy).toBe(5000);
    }
  });
});

describe('configureSqliteConnection', () => {
  it('applies busy_timeout, then WAL, then synchronous, and clamps the timeout', () => {
    const db = new DatabaseSync(join(dir, 'helper.sqlite'));
    closers.push(() => db.close());
    configureSqliteConnection(db, join(dir, 'helper.sqlite'), { busyTimeoutMs: 10_000_000 });
    expect(read(db)).toEqual({ journal: 'wal', synchronous: NORMAL, busy: 600_000 });
    configureSqliteConnection(db, join(dir, 'helper.sqlite'), { busyTimeoutMs: Number.NaN, synchronous: 'FULL' });
    expect(read(db)).toEqual({ journal: 'wal', synchronous: FULL, busy: 5000 });
  });

  it('leaves a shared PushTokenStore connection at its owner\'s synchronous level', () => {
    const shared = new DatabaseSync(join(dir, 'shared.sqlite'));
    closers.push(() => shared.close());
    shared.exec('PRAGMA synchronous = FULL;');
    open(new PushTokenStore({ db: shared }));
    expect(read(shared)).toEqual({ journal: 'wal', synchronous: FULL, busy: 5000 });
  });
});
