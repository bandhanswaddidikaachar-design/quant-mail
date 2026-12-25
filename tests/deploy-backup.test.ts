import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// Guards for deploy/backup/quantmail-backup.sh and its systemd units (#1247/#1248/#1250/#1251).
// The retention cases run the script's own plan-prune mode in bash when bash is available;
// the rest reads source text. No production modules are imported.
const read = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const scriptPath = new URL('../deploy/backup/quantmail-backup.sh', import.meta.url);
const script = read('../deploy/backup/quantmail-backup.sh');
const service = read('../deploy/systemd/quantmail-backup.service');
const timer = read('../deploy/systemd/quantmail-backup.timer');
const mainService = read('../deploy/systemd/quantmail.service');
const workflow = read('../.github/workflows/deploy-oci.yml');
const restore = read('../deploy/backup/RESTORE.md');

/** A working bash: QUANTMAIL_TEST_BASH, Git for Windows, or bash on PATH (WSL stubs fail the probe). */
function findBash(): string | null {
  const candidates = [
    process.env['QUANTMAIL_TEST_BASH'],
    process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : undefined,
    'bash',
  ].filter((c): c is string => Boolean(c));
  for (const bin of candidates) {
    if (bin.includes('\\') && !existsSync(bin)) continue;
    const probe = spawnSync(bin, ['-c', 'echo "${BASH_VERSINFO[0]}"; date -u -d 2025-01-06 +%G-W%V'], {
      encoding: 'utf8',
    });
    const [major, week] = (probe.stdout ?? '').trim().split(/\r?\n/);
    if (probe.status === 0 && Number(major) >= 4 && week === '2025-W02') {
      // Return an absolute path: the preflight test spawns bash with an empty PATH, and on POSIX
      // Node resolves a bare "bash" through that child PATH, so the spawn fails with ENOENT.
      if (bin.includes('\\') || bin.includes('/')) return bin;
      const abs = spawnSync(bin, ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout?.trim();
      return abs && abs.startsWith('/') ? abs : bin;
    }
  }
  return null;
}
const bash = findBash();
const scriptArg = (): string => {
  const p = decodeURIComponent(scriptPath.pathname);
  return process.platform === 'win32' ? p.replace(/^\/([A-Za-z]):/, '/$1') : p;
};

function planPrune(names: string[]): string[] {
  const res = spawnSync(bash as string, [scriptArg(), 'plan-prune'], { input: names.join('\n') + '\n', encoding: 'utf8' });
  expect(res.status, res.stderr).toBe(0);
  return res.stdout.split(/\r?\n/).filter(Boolean).sort();
}

const archive = (day: string, time = '210000'): string => `quantmail-${day}T${time}Z.tar.zst`;
/** Consecutive UTC days ending at `end` (inclusive), newest first, as YYYYMMDD. */
function days(end: string, count: number): string[] {
  const d = new Date(`${end.slice(0, 4)}-${end.slice(4, 6)}-${end.slice(6, 8)}T00:00:00Z`);
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    out.push(d.toISOString().slice(0, 10).replace(/-/g, ''));
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return out;
}

describe.skipIf(!bash)('backup retention (plan-prune, real bash)', { timeout: 30_000 }, () => {
  it('keeps exactly 7 daily and 4 weekly copies out of 60 nightly backups', () => {
    const all = days('20250302', 60).map((d) => archive(d)); // 2025-03-02 is a Sunday
    const deleted = planPrune(all);
    const kept = all.filter((n) => !deleted.includes(n)).sort();
    expect(kept).toHaveLength(11);
    // Daily: 2025-02-24..2025-03-02. Weekly: newest of each earlier ISO week (Sundays).
    expect(kept).toEqual(
      [
        ...days('20250302', 7),
        '20250223', // W08
        '20250216', // W07
        '20250209', // W06
        '20250202', // W05
      ]
        .map((d) => archive(d))
        .sort(),
    );
  });

  it('never deletes the newest backup and keeps the newest copy of a day with several runs', () => {
    const names = [archive('20250302', '010000'), archive('20250302', '230000'), archive('20250301')];
    const deleted = planPrune(names);
    expect(deleted).toEqual([archive('20250302', '010000')]);
    expect(planPrune([archive('20250302')])).toEqual([]);
  });

  it('deletes nothing when there are fewer than 7 days of backups', () => {
    expect(planPrune(days('20250302', 5).map((d) => archive(d)))).toEqual([]);
  });

  it('ignores files that are not backup archives', () => {
    const names = [...days('20250302', 60).map((d) => archive(d)), 'notes.txt', 'quantmail-20250101T000000Z.tar.zst.sha256'];
    const deleted = planPrune(names);
    expect(deleted).not.toContain('notes.txt');
    expect(deleted.every((n) => /^quantmail-\d{8}T\d{6}Z\.tar\.zst$/.test(n))).toBe(true);
  });
});

describe.skipIf(!bash)('backup preflight (real bash)', () => {
  const empty = mkdtempSync(join(tmpdir(), 'qm-backup-path-'));
  afterAll(() => rmSync(empty, { recursive: true, force: true }));

  it('fails loudly, naming the tools, when sqlite3 and zstd are missing', () => {
    const res = spawnSync(bash as string, [scriptArg(), 'run'], {
      encoding: 'utf8',
      env: { PATH: empty, QUANTMAIL_DATA_DIR: empty },
    });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/required tools not installed.*sqlite3.*zstd/);
    expect(res.stderr).toContain('never falls back to cp');
  });

  it('passes the bash syntax check', () => {
    expect(spawnSync(bash as string, ['-n', scriptArg()]).status).toBe(0);
  });
});

describe('backup script safety (source)', () => {
  const code = script
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n');

  it('copies databases only with sqlite3 .backup and never with cp', () => {
    expect(code).toMatch(/sqlite3 -bail -cmd '\.timeout 15000' "\$db" "\.backup '\$\{tmp\}'"/);
    // The only "cp" allowed is the R2 upload of the encrypted archive (aws s3 cp).
    expect(code.replace(/aws s3 cp /g, '')).not.toMatch(/(^|[\s;|&(])cp\s/m);
    expect(code.match(/aws s3 cp /g)).toHaveLength(1);
    expect(code).toContain('aws s3 cp --only-show-errors --endpoint-url "$endpoint" "$enc"');
    expect(code).toContain("-name '*.sqlite'");
  });

  it('accepts a copy only after integrity_check returns ok, then renames it', () => {
    const check = code.indexOf("PRAGMA integrity_check;");
    const okGuard = code.indexOf('[[ "$check" == "ok" ]] || die');
    const rename = code.indexOf('mv -- "$tmp" "$dest"');
    expect(check).toBeGreaterThan(code.indexOf('.backup'));
    expect(okGuard).toBeGreaterThan(check);
    expect(rename).toBeGreaterThan(okGuard);
  });

  it('prunes only after a verified archive exists, and never the current one', () => {
    const finalRename = code.indexOf('mv -- "${archive}.partial" "$archive"');
    const prune = code.indexOf('rm -f -- "${BACKUP_DIR}/${old}"');
    expect(code.indexOf('zstd -q -t "${archive}.partial"')).toBeLessThan(finalRename);
    expect(finalRename).toBeGreaterThan(-1);
    expect(prune).toBeGreaterThan(finalRename);
    expect(code).toContain('[[ -n "$old" && "$old" != "$name" ]] || continue');
  });

  it('keeps backups private and checks tools before work', () => {
    expect(code).toContain('umask 077');
    expect(code).toContain('chmod 700 -- "$BACKUP_DIR"');
    expect(code.indexOf('require_tools "${REQUIRED_TOOLS[@]}"')).toBeLessThan(code.indexOf('mkdir -p -- "$BACKUP_DIR"'));
    expect(script).toMatch(/REQUIRED_TOOLS=\(sqlite3 zstd /);
  });

  it('never sources the env file, encrypts with age, and refuses unencrypted upload', () => {
    expect(code).not.toMatch(/(^|\s)(source|\.)\s+\S*backup\.env/m);
    expect(code).toContain('age -r "$QUANTMAIL_BACKUP_AGE_RECIPIENT"');
    expect(code).not.toContain('openssl');
    expect(code).toMatch(/offsite refused: QUANTMAIL_BACKUP_AGE_RECIPIENT/);
    expect(code).toContain('set +x');
    expect(code).toContain('log "offsite skipped');
    // Upload verified by size before reporting success.
    expect(code).toContain('if [[ "$remote_size" != "$local_size" ]]');
    expect(code).not.toMatch(/log [^\n]*\$\{?R2_(ACCESS|SECRET)/);
  });

  it('defaults to the quantmail-backups R2 bucket and never the separate quant-backups bucket', () => {
    expect(code).toContain('DEFAULT_R2_BUCKET=quantmail-backups');
    expect(code).toContain('DEFAULT_R2_ACCOUNT_ID=9af698848a5edd00e756c3a2c908ec8d');
    expect(code).not.toMatch(/["'=\/]quant-backups/);
    expect(code).not.toMatch(/R2_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)=[^"$\s]/);
  });
});

describe('backup systemd units and deploy wiring', () => {
  it('runs as quant at low priority with the env file loaded by systemd', () => {
    expect(service).toContain('User=quant');
    expect(service).toContain('Type=oneshot');
    expect(service).toContain('EnvironmentFile=-/etc/quantmail/backup.env');
    expect(service).toMatch(/^Nice=\d+$/m);
    expect(service).toContain('IOSchedulingClass=idle');
    expect(service).toContain('ReadWritePaths=/var/lib/quantmail');
  });

  it('fires nightly at 02:30 IST and catches up after downtime', () => {
    expect(timer).toContain('OnCalendar=*-*-* 02:30:00 Asia/Kolkata');
    expect(timer).toContain('Persistent=true');
    expect(timer).toContain('WantedBy=timers.target');
  });

  it('only installs and enables the timer in the deploy, leaving quantmail.service as is', () => {
    expect(workflow).toContain('sudo systemctl enable --now quantmail-backup.timer');
    expect(workflow).not.toMatch(/systemctl (start|restart) quantmail-backup/);
    expect(mainService).toContain('ProtectSystem=full');
    expect(mainService).not.toContain('backup');
  });

  it('writes backup.env from secrets over stdin, root 0600 and atomic, skipping when a secret is empty', () => {
    const start = workflow.indexOf('- name: Configure off-VM backup (Cloudflare R2) on OCI VM');
    expect(start).toBeGreaterThan(-1);
    const step = workflow.slice(start);
    for (const s of [
      'QUANTMAIL_R2_ACCOUNT_ID',
      'QUANTMAIL_R2_ACCESS_KEY_ID',
      'QUANTMAIL_R2_SECRET_ACCESS_KEY',
      'QUANTMAIL_BACKUP_R2_BUCKET',
      'QUANTMAIL_BACKUP_AGE_RECIPIENT',
    ]) {
      expect(step).toContain(`&& secrets.${s} || '' }}`);
    }
    expect(step).toContain('set +x');
    expect(step).toMatch(/Skipping backup configuration: the secret for \$v is empty/);
    // Values reach the VM only through ssh stdin, then a temp file that is renamed into place.
    expect(step).toMatch(/printf 'R2_ACCOUNT_ID=%s\\n[^']*' \\\n\s+"\$R2_ACCOUNT_ID"/);
    expect(step).toContain('sudo tee "$tmp" >/dev/null');
    expect(step).toContain('sudo chmod 0600 "$tmp"');
    expect(step).toContain('sudo mv -f "$tmp" /etc/quantmail/backup.env');
    expect(step).not.toMatch(/echo[^\n]*\$\{?R2_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)/);
    expect(step).not.toMatch(/ssh [^\n]*\$R2_SECRET_ACCESS_KEY/);
    // Tools are installed when missing, then verified by the script's own preflight.
    expect(step).toContain('apt-get install -y -qq $missing');
    expect(step).toContain('quantmail-backup.sh check-deps');
  });

  it('writes the QuantDrive env through a drop-in before the deploy restart, and only warns on a missing auth secret', () => {
    const start = workflow.indexOf('- name: Configure QuantDrive env and check auth secret on OCI VM');
    const deploy = workflow.indexOf('- name: Deploy to Oracle Cloud VM via SSH');
    expect(start).toBeGreaterThan(-1);
    expect(start).toBeLessThan(deploy); // the deploy step's restart picks the env up
    const step = workflow.slice(start, deploy);
    for (const s of ['QUANTDRIVE_R2_ACCOUNT_ID', 'QUANTDRIVE_R2_ACCESS_KEY_ID', 'QUANTDRIVE_R2_SECRET_ACCESS_KEY', 'QUANTDRIVE_R2_BUCKET']) {
      expect(step).toContain(`&& secrets.${s} || '' }}`);
    }
    expect(step).toContain('set +x');
    expect(step).toContain('sudo mv -f "$tmp" /etc/quantmail/drive.env');
    expect(step).toContain('sudo chmod 0600 "$tmp"');
    expect(step).toContain('/etc/systemd/system/quantmail.service.d/quantdrive-env.conf');
    // The remote script is a quoted heredoc: no secret is expanded into the ssh command line.
    expect(step).toContain("REMOTE=$(cat <<'REMOTE_EOF'");
    expect(step).toMatch(/bash -c \$\(printf '%q' "\$REMOTE"\)/);
    // Presence check only: warns, never prints the value, never fails the deploy.
    expect(step).toContain('WARNING: QUANTMAIL_AUTH_SECRET is not set for quantmail.service.');
    expect(step).not.toMatch(/echo[^\n]*\$QUANTMAIL_AUTH_SECRET/);
    expect(step).not.toMatch(/QUANTMAIL_AUTH_SECRET[^\n]*exit 1/);
    expect(mainService).not.toContain('drive.env');
  });

  it('documents the off-VM limit and a scratch-directory restore drill', () => {
    expect(restore).toContain('`QUANTMAIL_R2_ROTATION_CONFIRMED` is exactly `true`');
    expect(restore).toMatch(/previous R2 API tokens are revoked/);
    expect(restore).toMatch(/Local backups do not protect against losing the VM/);
    expect(restore).toContain('mktemp -d /tmp/quantmail-restore-XXXXXX');
    expect(restore).toMatch(/Never restore over `\/var\/lib\/quantmail` during a drill/);
    expect(restore).toMatch(/delete objects 35 days after upload/);
    expect(restore).toMatch(/Object Read & Write/);
  });
});

// --- R2 rotation gate in deploy-oci.yml (#1357/#1369): parsed with the js-yaml already in node_modules,
// and the Drive step shell dry-run with a stub ssh in both gate states. No secrets or network.
const workflowText = workflow;
interface Step {
  name?: string;
  if?: string;
  env?: Record<string, string>;
  run?: string;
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

function steps(): Step[] {
  const doc = (yaml as YamlLib).load(workflowText) as { jobs: Record<string, { steps: Step[] }> };
  return doc.jobs['build-and-deploy']!.steps;
}
const step = (prefix: string): Step => {
  const found = steps().find((s) => s.name?.startsWith(prefix));
  if (!found) throw new Error(`step not found: ${prefix}`);
  return found;
};

const GATE = "vars.QUANTMAIL_R2_ROTATION_CONFIRMED == 'true'";
const R2_SECRET = /secrets\.(QUANTMAIL_R2_|QUANTDRIVE_R2_|QUANTMAIL_BACKUP_)/;

/**
 * Evaluates the only expression shapes these env values use, for a given gate state:
 * `${{ secrets.X }}`, `${{ <GATE> && secrets.X || '' }}`, `${{ <GATE> && 'true' || 'false' }}`.
 */
function resolve(value: string, gateOn: boolean): string {
  const m = /^\$\{\{\s*(.*?)\s*\}\}$/.exec(value.trim());
  if (!m) return value;
  const expr = m[1]!;
  const gated = new RegExp(`^${GATE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} && (.+?) \\|\\| '(.*)'$`).exec(expr);
  if (gated) {
    const [, onValue, offValue] = gated;
    if (!gateOn) return offValue!;
    return /^'.*'$/.test(onValue!) ? onValue!.slice(1, -1) : `<${onValue}>`;
  }
  return `<${expr}>`;
}

describe.skipIf(!yaml)('deploy workflow R2 rotation gate (parsed YAML)', () => {
  it('parses, and keeps the existing deploy step and local backup timer unconditional', () => {
    const deploy = step('Deploy to Oracle Cloud VM via SSH');
    expect(deploy.if).toBeUndefined();
    expect(deploy.run).toContain('sudo systemctl enable --now quantmail-backup.timer');
    expect(Object.values(deploy.env ?? {}).some((v) => R2_SECRET.test(v))).toBe(false);
  });

  it('skips the backup R2 step unless the variable is exactly true', () => {
    const backup = step('Configure off-VM backup (Cloudflare R2)');
    expect(backup.if?.replace(/^\$\{\{\s*|\s*\}\}$/g, '')).toBe(GATE);
  });

  it('maps no R2 secret into any step when the gate is off', () => {
    for (const s of steps()) {
      for (const [key, value] of Object.entries(s.env ?? {})) {
        if (!R2_SECRET.test(value)) continue;
        // Every R2 secret reference is gated inside the expression itself.
        expect(value, `${s.name} ${key}`).toContain(`${GATE} && secrets.`);
        expect(resolve(value, false), `${s.name} ${key}`).toBe('');
        expect(resolve(value, true), `${s.name} ${key}`).toMatch(/^<secrets\./);
      }
    }
  });

  it('tells the Drive step the gate state', () => {
    const drive = step('Configure QuantDrive env and check auth secret');
    expect(resolve(drive.env!['R2_ROTATION_CONFIRMED']!, false)).toBe('false');
    expect(resolve(drive.env!['R2_ROTATION_CONFIRMED']!, true)).toBe('true');
  });
});

describe.skipIf(!yaml || !bash)('Drive step shell in both gate states (stub ssh, no network)', () => {
  // ssh stub: report what would reach the VM. Values are replaced so nothing is echoed.
  const stub = [
    'ssh() {',
    '  local host="" a',
    '  while [ $# -gt 0 ]; do a="$1"; shift; case "$a" in -i|-o) shift ;; *@*) host="$a"; break ;; esac; done',
    '  printf "SSH_CMD=%s\\n" "${1%% *}"',
    '  printf "STDIN_LINES=%s\\n" "$(grep -c "=" || true)"',
    '}',
  ].join('\n');

  function runDrive(gate: 'true' | 'false'): { status: number | null; out: string } {
    const drive = step('Configure QuantDrive env and check auth secret');
    const script = `${stub}\n${(drive.run ?? '').replace(/^mkdir -p ~\/\.ssh[\s\S]*?^fi\n/m, '')}`;
    const res = spawnSync(bash as string, ['-c', script], {
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'] ?? '',
        SSH_KEY: 'test-key',
        VM_IP: '203.0.113.1',
        SSH_USER: 'ubuntu',
        R2_ROTATION_CONFIRMED: gate,
        // Values the runner would pass in each state.
        QUANTDRIVE_R2_ACCOUNT_ID: gate === 'true' ? 'acct' : '',
        QUANTDRIVE_R2_ACCESS_KEY_ID: gate === 'true' ? 'kid' : '',
        QUANTDRIVE_R2_SECRET_ACCESS_KEY: gate === 'true' ? 'value-x' : '',
        QUANTDRIVE_R2_BUCKET: '',
      },
    });
    return { status: res.status, out: `${res.stdout}${res.stderr}` };
  }

  it('gate off: writes nothing and sends no env lines, but still runs the auth-secret check', () => {
    const { status, out } = runDrive('false');
    expect(status, out).toBe(0);
    expect(out).toContain("R2 provisioning disabled: repo variable QUANTMAIL_R2_ROTATION_CONFIRMED is not 'true'");
    expect(out).toContain('SSH_CMD=WRITE_DRIVE=0');
    expect(out).toContain('STDIN_LINES=0');
  });

  it('gate on with values: writes the env file contents over stdin only', () => {
    const { status, out } = runDrive('true');
    expect(status, out).toBe(0);
    expect(out).not.toContain('R2 provisioning disabled');
    expect(out).toContain('SSH_CMD=WRITE_DRIVE=1');
    expect(out).toContain('STDIN_LINES=3');
    expect(out).not.toContain('value-x');
  });
});
