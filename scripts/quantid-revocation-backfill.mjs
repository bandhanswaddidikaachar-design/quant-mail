/**
 * One-time backfill: a password reset, "sign out everywhere" or "sign out other sessions" made
 * before Quant ID honoured them left that account's Quant ID sessions and grants alive. This
 * applies QuantMail's recorded cutoffs to the Quant ID database.
 *
 *   node quantid-revocation-backfill.mjs --auth-db <auth-security.sqlite> --quantid-db <quantid.db>
 *       Dry run: opens both read-only and prints counts.
 *   ... --apply --backup <new file>
 *       Copies the Quant ID database to <new file>, then revokes.
 *
 * Safe to run again: an applied account has a Quant ID cutoff newer than QuantMail's, so it is
 * skipped. Prints counts only, never account ids.
 */
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    'auth-db': { type: 'string' },
    'quantid-db': { type: 'string' },
    apply: { type: 'boolean', default: false },
    backup: { type: 'string' },
  },
});

function fail(message) {
  console.error(message);
  process.exit(1);
}

const authPath = values['auth-db'];
const quantIdPath = values['quantid-db'];
if (!authPath || !existsSync(authPath)) fail('--auth-db must name an existing file');
if (!quantIdPath || !existsSync(quantIdPath)) fail('--quantid-db must name an existing file');
if (values.apply && (!values.backup || existsSync(values.backup))) fail('--apply needs --backup naming a file that does not exist');

const auth = new DatabaseSync(authPath, { readOnly: true });
const db = new DatabaseSync(quantIdPath, { readOnly: !values.apply });
db.exec('PRAGMA busy_timeout = 10000');
const hasTable = (name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
if (!hasTable('oidc_models')) fail('the Quant ID database has no oidc_models table: wrong file?');

const cutoffs = auth.prepare('SELECT owner_id, sessions_valid_after FROM as_owner_state WHERE sessions_valid_after > 0').all();
const applied = hasTable('quantid_sso_state')
  ? db.prepare('SELECT sessions_valid_after FROM quantid_sso_state WHERE account_id = ?')
  : null;
const pending = cutoffs.filter(
  (row) => Number(applied?.get(row.owner_id)?.sessions_valid_after ?? 0) <= Number(row.sessions_valid_after),
);

// The same rows revokeAccountEverywhere (src/quant-id/adapter.ts) removes.
const OWNED = `grant_id IN (SELECT id FROM oidc_models WHERE model = 'Grant' AND json_extract(payload, '$.accountId') = ?1)
  OR json_extract(payload, '$.accountId') = ?1
  OR (model = 'Interaction' AND (json_extract(payload, '$.session.accountId') = ?1
    OR json_extract(payload, '$.result.login.accountId') = ?1))`;
const count = db.prepare(`SELECT COUNT(*) AS n FROM oidc_models WHERE ${OWNED}`);
const rows = pending.reduce((total, row) => total + Number(count.get(row.owner_id).n), 0);
console.log(`accounts with a cutoff: ${cutoffs.length}; to revoke: ${pending.length}; Quant ID rows to delete: ${rows}`);

if (!values.apply) {
  console.log('dry run: nothing changed');
} else if (pending.length === 0) {
  console.log('nothing to do');
} else {
  db.prepare('VACUUM INTO ?').run(values.backup);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('CREATE TABLE IF NOT EXISTS quantid_sso_state (account_id TEXT PRIMARY KEY, sessions_valid_after INTEGER NOT NULL)');
    const remove = db.prepare(`DELETE FROM oidc_models WHERE ${OWNED}`);
    const mark = db.prepare(`INSERT INTO quantid_sso_state (account_id, sessions_valid_after) VALUES (?, ?)
      ON CONFLICT(account_id) DO UPDATE SET sessions_valid_after = MAX(sessions_valid_after, excluded.sessions_valid_after)`);
    let deleted = 0;
    for (const row of pending) {
      deleted += Number(remove.run(row.owner_id).changes);
      // Cut off at now, not at QuantMail's cutoff: "sign out others" records an earlier time than the click.
      mark.run(row.owner_id, Math.max(Math.floor(Date.now() / 1000), Number(row.sessions_valid_after)) + 1);
    }
    db.exec('COMMIT');
    console.log(`applied: ${pending.length} accounts, ${deleted} rows deleted; backup at ${values.backup}`);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
auth.close();
db.close();
