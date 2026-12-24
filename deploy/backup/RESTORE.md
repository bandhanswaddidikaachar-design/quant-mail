# QuantMail backup and restore

`deploy/backup/quantmail-backup.sh` runs nightly at 02:30 IST from `quantmail-backup.timer`,
as the `quant` user. It backs up every `*.sqlite` under `/var/lib/quantmail`: the mail DB
`quantmail.sqlite`, plus `user-data.sqlite`, `auth-security.sqlite`, `push-tokens.sqlite`,
`delivery-queue.sqlite` and any other store database.

How a backup is made:

1. Each database is copied with `sqlite3 <db> ".backup '<tmp>'"`. This is SQLite's online backup
   API, so it gives a consistent copy while the server keeps writing, including the WAL. Files are
   never copied with `cp`.
2. Each copy runs `PRAGMA integrity_check`. Anything but `ok` stops the run with a non-zero exit.
   Earlier backups are kept and nothing is pruned.
3. The copies, a `MANIFEST.sha256` and a `BACKUP-INFO` file go into
   `/var/lib/quantmail/backups/quantmail-YYYYMMDDTHHMMSSZ.tar.zst` (UTC time). A
   `<archive>.sha256` file sits next to it. The directory is mode 0700 and the files are 0600,
   owned by `quant`. The directory is not under the web-served `/var/lib/quantmail/releases`.
4. Retention keeps the newest backup of each of the last 7 days that have one, plus the newest
   backup of each of the 4 ISO weeks before those days. The newest backup is never deleted.
   Pruning only happens after a successful run.

> **Local backups do not protect against losing the VM or its disk.** They sit on the same disk
> as the live data. They cover bad deploys, bugs and accidental deletes. To survive losing the VM,
> turn on the encrypted R2 copy below. It is opt-in.

## Tools on the VM

The script checks for its tools before doing anything, and fails with the names of any that are
missing:

```bash
sudo apt-get install -y sqlite3 zstd       # required
sudo apt-get install -y age awscli         # only for the R2 copy (or install AWS CLI v2)
sudo -u quant bash /opt/quantmail/deploy/backup/quantmail-backup.sh check-deps
```

## Running and checking

```bash
sudo systemctl start quantmail-backup.service     # run one now
systemctl list-timers quantmail-backup.timer      # next run
journalctl -u quantmail-backup.service -n 50      # paths, sizes and hashes only
sudo ls -l /var/lib/quantmail/backups
```

## Off-VM copy to Cloudflare R2 (opt-in)

> [!IMPORTANT]
> **Rotation gate.** The deploy workflow sends R2 credentials to the VM only when the repository
> variable `QUANTMAIL_R2_ROTATION_CONFIRMED` is exactly `true`. This covers both the backup
> `backup.env` and the QuantDrive `drive.env`. If the variable is anything else, the backup R2 step
> is skipped and the Drive step writes nothing. The R2 secrets are not even passed into those
> steps. Nightly local backups keep running either way.
>
> Set the variable to `true` (Settings > Secrets and variables > Actions > Variables) only after
> all of these are done:
> 1. The previous R2 API tokens are revoked in Cloudflare.
> 2. New tokens are created: one with Object Read & Write on `quantmail-backups` only, and one on
>    `quantmail-drive` only.
> 3. The GitHub secrets `QUANTMAIL_R2_*`, `QUANTMAIL_BACKUP_*` and `QUANTDRIVE_R2_*` hold the new
>    values, and the age recipient is a public key whose private key is held offline.
>
> Turning the gate off does not remove files an earlier deploy already wrote. To fully stop R2
> use on the VM, remove `/etc/quantmail/backup.env`, `/etc/quantmail/drive.env` and
> `/etc/systemd/system/quantmail.service.d/quantdrive-env.conf`, then run
> `sudo systemctl daemon-reload` and restart `quantmail.service`. This deletes no mail data or
> backups.

The script uploads only when `/etc/quantmail/backup.env` sets the R2 credentials and the age
recipient. If none of them are set, it logs `offsite skipped` and keeps the local backups. If
only some are set, or the age recipient is missing, the run fails rather than upload without
encryption.

The target is already set up and is the script's default: account
`9af698848a5edd00e756c3a2c908ec8d`, bucket **`quantmail-backups`** (APAC, Standard), endpoint
`https://9af698848a5edd00e756c3a2c908ec8d.r2.cloudflarestorage.com`. Public r2.dev access is
off. A lifecycle rule deletes objects after 35 days and aborts incomplete multipart uploads after
1 day. The separate, older `quant-backups` bucket is not used. Do not point the backup at it.

To set up a bucket from scratch (or check the current one):

1. In Cloudflare, create a **private** R2 bucket. Do not connect a public domain or turn on
   r2.dev access.
2. Create an R2 API token with **Object Read & Write** on that bucket only. Note the access key
   ID and the secret.
3. Add an R2 lifecycle rule on the bucket: **delete objects 35 days after upload**.
4. On a trusted offline machine, not on the VM, run `age-keygen -o quantmail-backup.key`. Store
   the private key file in the team password manager and on one offline medium. The VM only
   gets the public key (`age1...`). Someone who takes over the VM then still cannot decrypt
   uploaded backups.
5. On the VM:

   ```bash
   sudo install -d -m 0700 -o root -g root /etc/quantmail
   sudo test -f /etc/quantmail/backup.env || sudo install -m 0600 -o root -g root /dev/null /etc/quantmail/backup.env
   sudoedit /etc/quantmail/backup.env
   ```

   ```ini
   R2_ACCESS_KEY_ID=<token access key id>
   R2_SECRET_ACCESS_KEY=<token secret>
   QUANTMAIL_BACKUP_AGE_RECIPIENT=age1...
   # optional overrides (defaults shown):
   # R2_ACCOUNT_ID=9af698848a5edd00e756c3a2c908ec8d
   # QUANTMAIL_BACKUP_R2_BUCKET=quantmail-backups
   # QUANTMAIL_BACKUP_R2_PREFIX=quantmail
   ```

   systemd reads this file through `EnvironmentFile=` as root, before it switches to `quant`. The
   script never sources it, and it never prints credentials.
6. Start one run with `sudo systemctl start quantmail-backup.service` and check that the journal
   shows `offsite: upload verified`. The script checks that the object's size in R2 matches the
   encrypted file.

Each object is `<prefix>/quantmail-<stamp>.tar.zst.age`. Never put these values in the repo, the
workflow, or GitHub secrets that the deploy prints.

## Restore drill (run it monthly, and after changing the backup)

Restore into a scratch directory. **Never restore over `/var/lib/quantmail` during a drill.**

```bash
SCRATCH=$(mktemp -d /tmp/quantmail-restore-XXXXXX)   # or a scratch VM
cd "$SCRATCH"

# 1. Pick an archive (local), or download one from R2 and decrypt it on the offline machine:
#    aws s3 cp --endpoint-url https://9af698848a5edd00e756c3a2c908ec8d.r2.cloudflarestorage.com \
#      s3://quantmail-backups/quantmail/quantmail-<stamp>.tar.zst.age .
#    age -d -i quantmail-backup.key -o quantmail-<stamp>.tar.zst quantmail-<stamp>.tar.zst.age
sudo cp /var/lib/quantmail/backups/quantmail-<stamp>.tar.zst* .   # archive files, not live DBs
sudo chown "$USER" quantmail-*

# 2. Check the archive hash, unpack, and check every file against the manifest.
sha256sum -c quantmail-<stamp>.tar.zst.sha256
zstd -dc quantmail-<stamp>.tar.zst | tar -xf -
sha256sum -c MANIFEST.sha256
cat BACKUP-INFO

# 3. Every database must pass integrity_check and have data.
for db in $(find . -name '*.sqlite'); do echo "$db: $(sqlite3 "$db" 'PRAGMA integrity_check;')"; done
sqlite3 quantmail.sqlite 'SELECT COUNT(*) FROM users; SELECT COUNT(*) FROM messages;'

# 4. Optional: boot a throwaway server on the restored data, on another port.
QUANTMAIL_DATA_DIR="$SCRATCH" QUANTMAIL_DB_PATH="$SCRATCH/quantmail.sqlite" PORT=4299 \
  node /opt/quantmail/dist/src/server.js &
curl -fsS http://127.0.0.1:4299/health; kill %1

rm -rf "$SCRATCH"
```

Record the date, the archive name, and the counts from step 3.

## Real restore (data loss on the live VM)

1. `sudo systemctl stop quantmail.service quantmail-backup.timer`
2. Move the damaged data aside. Do not delete it:
   `sudo mv /var/lib/quantmail /var/lib/quantmail.broken-$(date -u +%Y%m%dT%H%M%SZ)`
3. Do steps 1 to 3 of the drill. When every check passes, create the data directory and copy in
   the restored `*.sqlite` files. Keep the `.backup` directory layout and leave out any `-wal`
   or `-shm` files:
   `sudo install -d -o quant -g quant -m 0750 /var/lib/quantmail`, then
   `sudo install -o quant -g quant -m 0600 <restored>.sqlite /var/lib/quantmail/`.
   Also copy back `/var/lib/quantmail/releases` from the moved-aside directory.
4. `sudo systemctl start quantmail.service`, check `/health`, then
   `sudo systemctl start quantmail-backup.timer`.

Mail that arrived after the backup was taken is not in the restore. Plan for up to 24 hours of
loss with nightly backups.
