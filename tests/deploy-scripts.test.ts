import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';

// Offline guards for the deploy tooling (P9-fix): every shell block in deploy-oci.yml parses,
// the units and Caddy blocks the workflow relies on exist, and the nightly backup script produces
// a restorable copy. Nothing here touches a network, ssh, systemd or a server.
const root = fileURLToPath(new URL('..', import.meta.url));
const rel = (p: string): string => join(root, p);
const read = (p: string): string => readFileSync(rel(p), 'utf8').replace(/\r\n/g, '\n');
const posix = (p: string): string => p.replace(/\\/g, '/');

const workflowText = read('.github/workflows/deploy-oci.yml');
const caddyfile = read('deploy/Caddyfile');
const mainUnit = read('deploy/systemd/quantmail.service');

interface Step {
  name?: string;
  run?: string;
}
interface Workflow {
  on?: { push?: { paths?: string[] } };
  true?: { push?: { paths?: string[] } };
  jobs: Record<string, { steps: Step[] }>;
}
type YamlLib = { load(text: string): unknown };

function loadYaml(): YamlLib | null {
  try {
    const lib = createRequire(import.meta.url)('js-yaml') as Partial<YamlLib>;
    return typeof lib.load === 'function' ? (lib as YamlLib) : null;
  } catch {
    return null;
  }
}
const yaml = loadYaml();

/** A working bash 4+ (QUANTMAIL_TEST_BASH, Git for Windows, or bash on PATH; WSL stubs fail the probe). */
function findBash(): string | null {
  const candidates = [
    process.env['QUANTMAIL_TEST_BASH'],
    process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : undefined,
    'bash',
  ].filter((c): c is string => Boolean(c));
  for (const bin of candidates) {
    if (bin.includes('\\') && !existsSync(bin)) continue;
    const probe = spawnSync(bin, ['-c', 'echo "${BASH_VERSINFO[0]}"'], { encoding: 'utf8' });
    if (probe.status === 0 && Number((probe.stdout ?? '').trim()) >= 4) return bin;
  }
  return null;
}
const bash = findBash();

function workflowDoc(): Workflow {
  return (yaml as YamlLib).load(workflowText) as Workflow;
}
function runBlocks(): Array<{ name: string; run: string }> {
  const out: Array<{ name: string; run: string }> = [];
  for (const job of Object.values(workflowDoc().jobs)) {
    for (const s of job.steps) if (s.run) out.push({ name: s.name ?? '(unnamed)', run: s.run.replace(/\r\n/g, '\n') });
  }
  return out;
}
/** `bash -n` on text read from stdin; GitHub expressions are replaced by a plain word. */
function syntaxCheck(text: string): { status: number | null; err: string } {
  const res = spawnSync(bash as string, ['-n'], {
    input: text.replace(/\$\{\{[^}]*\}\}/g, 'EXPR'),
    encoding: 'utf8',
  });
  return { status: res.status, err: res.stderr ?? '' };
}

describe.skipIf(!yaml)('deploy-oci.yml structure (parsed YAML)', () => {
  it('triggers on deploy/** changes as well as src and web', () => {
    const doc = workflowDoc();
    const paths = (doc.on ?? doc.true)?.push?.paths ?? [];
    expect(paths).toEqual(expect.arrayContaining(['src/**', 'apps/web/**', 'deploy/**', '.github/workflows/deploy-oci.yml']));
  });

  it('keeps every heredoc terminator at column 0 after YAML indentation is removed', () => {
    const drive = runBlocks().find((b) => b.name.startsWith('Configure QuantDrive env'));
    expect(drive).toBeDefined();
    const lines = drive!.run.split('\n');
    expect(lines.some((l) => l.endsWith("<<'REMOTE_EOF'"))).toBe(true);
    expect(lines).toContain('REMOTE_EOF');
  });

  it('only restarts, enables or reads logs of units that are tracked in deploy/systemd', () => {
    const text = runBlocks()
      .map((b) => b.run)
      .join('\n');
    const units = new Set([...text.matchAll(/\b(quantmail[a-z-]*\.(?:service|timer))\b/g)].map((m) => m[1]!));
    expect(units.size).toBeGreaterThan(0);
    for (const unit of units) expect(existsSync(rel(`deploy/systemd/${unit}`)), unit).toBe(true);
    expect(units.has('quantmail-web.service')).toBe(true);
  });

  it('verifies the backup timer is active after enabling it', () => {
    const deploy = runBlocks().find((b) => b.name.startsWith('Deploy to Oracle Cloud VM'));
    expect(deploy!.run).toContain('systemctl enable --now quantmail-backup.timer');
    expect(deploy!.run).toContain('systemctl is-active --quiet quantmail-backup.timer');
  });
});

describe.skipIf(!yaml || !bash)('shell syntax (bash -n, real bash)', { timeout: 120_000 }, () => {
  it('parses every run: block of deploy-oci.yml', () => {
    const blocks = runBlocks();
    expect(blocks.length).toBeGreaterThan(5);
    for (const b of blocks) {
      const res = syntaxCheck(b.run);
      expect(res.status, `${b.name}: ${res.err}`).toBe(0);
    }
  });

  it('parses the backup and cloud deploy scripts', () => {
    for (const p of ['deploy/backup/quantmail-backup.sh', 'deploy/deploy-cloud.sh']) {
      const res = syntaxCheck(read(p));
      expect(res.status, `${p}: ${res.err}`).toBe(0);
    }
  });

  it('parses the remote scripts that the ssh steps build (ssh and scp stubbed, nothing leaves the machine)', () => {
    const home = mkdtempSync(join(tmpdir(), 'qm-ssh-home-'));
    try {
      for (const prefix of ['Configure QuantDrive env', 'Deploy to Oracle Cloud VM', 'Configure off-VM backup']) {
        const block = runBlocks().find((b) => b.name.startsWith(prefix));
        expect(block, prefix).toBeDefined();
        const out = posix(join(home, `captured-${prefix.split(' ')[0]}-${prefix.length}.txt`));
        // The stub keeps the last argument (the remote command) and drains stdin.
        const stubs = [
          'ssh() { local last="" a; for a in "$@"; do last="$a"; done; printf "%s" "$last" > "$CAPTURE"; cat >/dev/null 2>&1 || true; }',
          'scp() { :; }',
        ].join('\n');
        const res = spawnSync(bash as string, ['-c', `${stubs}\n${block!.run}`], {
          encoding: 'utf8',
          env: {
            ...process.env,
            HOME: posix(home),
            CAPTURE: out,
            SSH_KEY: 'test-key',
            VM_IP: '203.0.113.1',
            SSH_USER: 'ubuntu',
            TARGET_DOMAIN: 'quantmail.in',
            R2_ROTATION_CONFIRMED: 'false',
            R2_ACCOUNT_ID: 'acct',
            R2_ACCESS_KEY_ID: 'kid',
            R2_SECRET_ACCESS_KEY: 'sec',
            QUANTMAIL_BACKUP_R2_BUCKET: 'bucket',
            QUANTMAIL_BACKUP_AGE_RECIPIENT: 'age1abc',
          },
        });
        expect(res.status, `${prefix}: ${res.stdout}${res.stderr}`).toBe(0);
        const remote = readFileSync(join(home, out.split('/').pop() as string), 'utf8');
        expect(remote.length, prefix).toBeGreaterThan(20);
        const parsed = syntaxCheck(remote);
        expect(parsed.status, `${prefix} remote script: ${parsed.err}`).toBe(0);
        if (prefix.startsWith('Deploy')) {
          expect(remote).toContain('sudo systemctl restart quantmail-web.service');
          expect(remote).toContain('quantmail-web.service');
        }
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('Caddyfile and systemd units', () => {
  function block(header: string): string {
    const lines = caddyfile.split('\n');
    const start = lines.findIndex((l) => l.startsWith(`${header} {`));
    expect(start, header).toBeGreaterThanOrEqual(0);
    const end = lines.findIndex((l, i) => i > start && l === '}');
    return lines.slice(start, end + 1).join('\n');
  }

  it('applies the same 30 MiB request body limit to api.quantmail.in as to the quantmail.in API paths', () => {
    expect(block('api.quantmail.in')).toMatch(/request_body\s*\{\s*max_size 30MiB\s*\}/);
    expect(block('quantmail.in, mail.quantrinity.in')).toMatch(/request_body\s*\{\s*max_size 30MiB\s*\}/);
  });

  it('redirects the :80 catch-all to HTTPS without serving releases or proxying to the legacy backend', () => {
    const b = block(':80')
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');
    expect(b).toContain('redir https://{host}{uri} permanent');
    expect(b).not.toContain('file_server');
    expect(b).not.toContain('/var/lib/quantmail/releases');
    expect(b).not.toContain('reverse_proxy');
  });

  it('loads /etc/quantmail/env into quantmail.service after the inline defaults, so the file wins', () => {
    const lines = mainUnit.split('\n');
    const envFile = lines.indexOf('EnvironmentFile=-/etc/quantmail/env');
    expect(envFile).toBeGreaterThan(-1);
    const lastInline = Math.max(...lines.map((l, i) => (l.startsWith('Environment=') ? i : -1)));
    expect(envFile).toBeGreaterThan(lastInline);
    expect(mainUnit).toContain('Environment=HOST=127.0.0.1');
    expect(mainUnit).not.toContain('HOST=0.0.0.0');
  });

  it('ships a quantmail-web.service that runs next on :4201 as the quant user', () => {
    const unit = read('deploy/systemd/quantmail-web.service');
    expect(unit).toContain('User=quant');
    expect(unit).toContain('WorkingDirectory=/opt/quantmail-web/current');
    expect(unit).toMatch(/ExecStart=\/usr\/bin\/node \S+\/next start -p 4201 -H 127\.0\.0\.1/);
    // The web app gets no backend secrets.
    expect(unit).not.toMatch(/^EnvironmentFile=/m);
  });
});

// --- Backup script against a real SQLite fixture --------------------------------------------------
// Uses the real sqlite3, tar, find, sha256sum and (when installed) zstd and flock. Where zstd or flock
// are not installed (a Windows dev box) a tiny shim stands in: zstd via node:zlib (same zstd format),
// flock as a no-op for the single-process run. Tests skip when sqlite3 or GNU find/stat are missing.
function probeTools(): { ok: boolean; missing: string[] } {
  if (!bash) return { ok: false, missing: [] };
  const script = [
    'command -v sqlite3 >/dev/null 2>&1 || { echo NOSQLITE; exit 0; }',
    'find . -maxdepth 0 -printf x >/dev/null 2>&1 || { echo NOFIND; exit 0; }',
    'stat -c %s . >/dev/null 2>&1 || { echo NOSTAT; exit 0; }',
    'for t in tar sha256sum mktemp xargs cut; do command -v $t >/dev/null 2>&1 || { echo NO$t; exit 0; }; done',
    'for t in zstd flock; do command -v $t >/dev/null 2>&1 || echo MISSING:$t; done',
  ].join('\n');
  const res = spawnSync(bash, ['-c', script], { encoding: 'utf8' });
  const lines = (res.stdout ?? '').split(/\r?\n/).filter(Boolean);
  const missing = lines.filter((l) => l.startsWith('MISSING:')).map((l) => l.slice(8));
  const fatal = lines.some((l) => /^NO/.test(l));
  const needsZstdShim = missing.includes('zstd');
  const zstdShimable = typeof (zlib as unknown as Record<string, unknown>)['zstdCompressSync'] === 'function';
  return { ok: res.status === 0 && !fatal && (!needsZstdShim || zstdShimable), missing };
}
const tools = probeTools();

const tmpRoots: string[] = [];
afterAll(() => {
  for (const d of tmpRoots) rmSync(d, { recursive: true, force: true });
});

function makeShims(missing: string[]): string | null {
  if (missing.length === 0) return null;
  const dir = mkdtempSync(join(tmpdir(), 'qm-shims-'));
  tmpRoots.push(dir);
  if (missing.includes('flock')) {
    writeFileSync(join(dir, 'flock'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  }
  if (missing.includes('zstd')) {
    const js = join(dir, 'zstd-shim.cjs');
    writeFileSync(
      js,
      [
        "const fs = require('fs'), z = require('zlib');",
        'const a = process.argv.slice(2);',
        "if (a.includes('-t')) {",
        '  try { z.zstdDecompressSync(fs.readFileSync(a[a.length - 1])); process.exit(0); }',
        '  catch (e) { console.error(String(e)); process.exit(1); }',
        '}',
        "const oi = a.indexOf('-o');",
        'fs.writeFileSync(a[oi + 1], z.zstdCompressSync(fs.readFileSync(0)));',
      ].join('\n'),
    );
    writeFileSync(join(dir, 'zstd'), `#!/usr/bin/env bash\nexec node "${posix(js)}" "$@"\n`, { mode: 0o755 });
  }
  return dir;
}

function backupEnv(dataDir: string, shimDir: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(R2_|QUANTMAIL_|AWS_)/.test(k)) continue; // never inherit real offsite settings
    env[k] = v;
  }
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  if (shimDir) env[pathKey] = `${shimDir}${delimiter}${env[pathKey] ?? ''}`;
  env['QUANTMAIL_DATA_DIR'] = posix(dataDir);
  env['QUANTMAIL_BACKUP_ALLOW_ROOT'] = '1';
  return env;
}

function sql(dbFile: string, statement: string): string {
  const res = spawnSync('sqlite3', ['-bail', dbFile, statement], { encoding: 'utf8' });
  expect(res.status, `sqlite3 ${statement}: ${res.stderr}`).toBe(0);
  return (res.stdout ?? '').trim();
}

describe.skipIf(!tools.ok)('quantmail-backup.sh against a SQLite fixture (real bash, temp dirs)', { timeout: 180_000 }, () => {
  const scriptFile = posix(rel('deploy/backup/quantmail-backup.sh'));

  function runScript(dataDir: string, mode = 'run'): { status: number | null; out: string } {
    const res = spawnSync(bash as string, [scriptFile, mode], {
      encoding: 'utf8',
      env: backupEnv(dataDir, makeShims(tools.missing)),
    });
    return { status: res.status, out: `${res.stdout}${res.stderr}` };
  }

  it('backs up two databases and the restored copy returns the same row counts', () => {
    const base = mkdtempSync(join(tmpdir(), 'qm-backup-'));
    tmpRoots.push(base);
    const data = join(base, 'data');
    mkdirSync(join(data, 'sub'), { recursive: true });
    const main = join(data, 'quantmail.sqlite');
    const other = join(data, 'sub', 'drive.sqlite');

    // WAL mode like the app; rows are written after the switch so part of the data lives in the -wal file.
    sql(main, 'PRAGMA journal_mode=WAL; CREATE TABLE messages(id INTEGER PRIMARY KEY, body TEXT);');
    sql(main, "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<500) INSERT INTO messages(body) SELECT 'row ' || i FROM n;");
    sql(other, 'CREATE TABLE files(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO files(name) VALUES (\'a\'),(\'b\'),(\'c\');');
    const mainCount = sql(main, 'SELECT count(*) FROM messages;');
    const otherCount = sql(other, 'SELECT count(*) FROM files;');
    expect(mainCount).toBe('500');

    const run = runScript(data);
    expect(run.status, run.out).toBe(0);
    expect(run.out).toContain('integrity ok');
    expect(run.out).toContain('offsite skipped');

    const backups = join(data, 'backups');
    const names = readdirSync(backups);
    const archive = names.filter((n) => /^quantmail-\d{8}T\d{6}Z\.tar\.zst$/.test(n));
    expect(archive).toHaveLength(1);
    expect(names).toContain(`${archive[0]}.sha256`);
    expect(names.filter((n) => n.startsWith('.stage-') || n.endsWith('.partial'))).toEqual([]);

    // Restore into a scratch directory (never over the source), as RESTORE.md describes.
    const restore = join(base, 'restore');
    mkdirSync(join(restore, 'out'), { recursive: true });
    const tarBytes = zlib.zstdDecompressSync(readFileSync(join(backups, archive[0]!)));
    writeFileSync(join(restore, 'backup.tar'), tarBytes);
    const untar = spawnSync(bash as string, ['-c', 'tar -xf backup.tar -C out'], { cwd: restore, encoding: 'utf8' });
    expect(untar.status, untar.stderr).toBe(0);
    const check = spawnSync(bash as string, ['-c', 'sha256sum -c MANIFEST.sha256'], { cwd: join(restore, 'out'), encoding: 'utf8' });
    expect(check.status, `${check.stdout}${check.stderr}`).toBe(0);

    const restoredMain = join(restore, 'out', 'quantmail.sqlite');
    const restoredOther = join(restore, 'out', 'sub', 'drive.sqlite');
    expect(sql(restoredMain, 'PRAGMA integrity_check;')).toBe('ok');
    expect(sql(restoredMain, 'SELECT count(*) FROM messages;')).toBe(mainCount);
    expect(sql(restoredOther, 'SELECT count(*) FROM files;')).toBe(otherCount);
    expect(sql(restoredMain, "SELECT body FROM messages WHERE id=500;")).toBe('row 500');
    // The restored copy is a single file (journal_mode=DELETE), no -wal to carry along.
    expect(existsSync(`${restoredMain}-wal`)).toBe(false);
  });

  it('fails without leaving an archive when the data directory has no database', () => {
    const base = mkdtempSync(join(tmpdir(), 'qm-backup-empty-'));
    tmpRoots.push(base);
    const data = join(base, 'data');
    mkdirSync(data, { recursive: true });
    const run = runScript(data);
    expect(run.status).not.toBe(0);
    expect(run.out).toContain('no *.sqlite databases found');
    const backups = join(data, 'backups');
    const left = existsSync(backups) ? readdirSync(backups).filter((n) => n.includes('.tar.zst')) : [];
    expect(left).toEqual([]);
  });

  it('refuses a corrupt database and keeps earlier backups', () => {
    const base = mkdtempSync(join(tmpdir(), 'qm-backup-bad-'));
    tmpRoots.push(base);
    const data = join(base, 'data');
    mkdirSync(data, { recursive: true });
    const good = join(data, 'good.sqlite');
    sql(good, "CREATE TABLE t(x); INSERT INTO t VALUES (1);");
    const first = runScript(data);
    expect(first.status, first.out).toBe(0);
    const before = readdirSync(join(data, 'backups')).filter((n) => n.endsWith('.tar.zst'));
    expect(before).toHaveLength(1);

    writeFileSync(join(data, 'broken.sqlite'), Buffer.from('this is not a sqlite database '.repeat(40)));
    const second = runScript(data);
    expect(second.status).not.toBe(0);
    const after = readdirSync(join(data, 'backups')).filter((n) => n.endsWith('.tar.zst'));
    expect(after).toEqual(before);
    expect(readdirSync(join(data, 'backups')).filter((n) => n.startsWith('.stage-'))).toEqual([]);
  });
});
