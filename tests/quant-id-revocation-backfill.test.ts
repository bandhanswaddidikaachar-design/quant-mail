import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthSecurityStore } from '../src/auth-security-store.js';
import { createQuantIdAdapterClass, openQuantIdDatabase } from '../src/quant-id/adapter.js';

const SCRIPT = fileURLToPath(new URL('../scripts/quantid-revocation-backfill.mjs', import.meta.url));
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

describe('QuantID revocation backfill script', { timeout: 30_000 }, () => {
  it('counts in a dry run, revokes only accounts with an unapplied cutoff, and is idempotent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qid-backfill-'));
    dirs.push(dir);
    const authPath = join(dir, 'auth.sqlite');
    const quantIdPath = join(dir, 'quantid.db');

    const auth = new AuthSecurityStore(authPath);
    auth.setSessionsValidAfter('revoked', 1_000_000);
    auth.close();

    const db = openQuantIdDatabase(quantIdPath);
    const Adapter = createQuantIdAdapterClass(db);
    for (const account of ['revoked', 'untouched']) {
      await new Adapter('Session').upsert(`s-${account}`, { accountId: account }, 3600);
      await new Adapter('Grant').upsert(`g-${account}`, { accountId: account }, 3600);
      await new Adapter('RefreshToken').upsert(`r-${account}`, { accountId: account, grantId: `g-${account}` }, 3600);
    }
    db.close();

    const run = (...extra: string[]) =>
      execFileSync(process.execPath, [SCRIPT, '--auth-db', authPath, '--quantid-db', quantIdPath, ...extra], {
        encoding: 'utf8',
      });
    const ids = () => {
      const reader = openQuantIdDatabase(quantIdPath);
      const found = reader.prepare('SELECT id FROM oidc_models ORDER BY id').all().map((row) => String(row['id']));
      reader.close();
      return found;
    };

    expect(run()).toContain('to revoke: 1; Quant ID rows to delete: 3');
    expect(ids()).toHaveLength(6);
    expect(run('--apply', '--backup', join(dir, 'backup.db'))).toContain('applied: 1 accounts, 3 rows deleted');
    expect(ids()).toEqual(['g-untouched', 'r-untouched', 's-untouched']);
    expect(run()).toContain('to revoke: 0; Quant ID rows to delete: 0');
  });
});
