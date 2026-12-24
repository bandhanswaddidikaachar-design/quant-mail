#!/usr/bin/env bash
# =============================================================================
# QuantMail nightly backup (runs as the quant user from quantmail-backup.service).
#
#   quantmail-backup.sh [run]      back up every *.sqlite under QUANTMAIL_DATA_DIR
#   quantmail-backup.sh check-deps print missing tools and exit non-zero if any
#   quantmail-backup.sh plan-prune read archive names on stdin, print the ones retention deletes
#
# Every copy is taken with sqlite3 ".backup" (online and WAL-safe), never cp. Each copy must pass
# PRAGMA integrity_check before it is accepted. The archive is a dated tar.zst with a SHA-256
# manifest, kept in QUANTMAIL_BACKUP_DIR (default <data dir>/backups, mode 0700).
# Retention: the newest backup of each of the last 7 days that have one, plus the newest backup of
# each of the 4 most recent ISO weeks older than those days. The newest backup is never deleted,
# and nothing is pruned unless the current run succeeded.
#
# Optional off-VM copy to Cloudflare R2 (default bucket quantmail-backups), only when the operator's
# root-owned EnvironmentFile (/etc/quantmail/backup.env, loaded by systemd, never sourced here) sets:
#   R2_ACCESS_KEY_ID  R2_SECRET_ACCESS_KEY
#   QUANTMAIL_BACKUP_AGE_RECIPIENT   (age public key; the private key stays offline)
# and optionally R2_ACCOUNT_ID / QUANTMAIL_BACKUP_R2_BUCKET / QUANTMAIL_BACKUP_R2_PREFIX overrides.
# The archive is encrypted with age before upload and the upload is verified by size.
# The log contains paths, sizes and hashes only.
# =============================================================================

set -Eeuo pipefail
umask 077

DATA_DIR="${QUANTMAIL_DATA_DIR:-/var/lib/quantmail}"
DATA_DIR="${DATA_DIR%/}"
BACKUP_DIR="${QUANTMAIL_BACKUP_DIR:-${DATA_DIR}/backups}"
BACKUP_DIR="${BACKUP_DIR%/}"
KEEP_DAILY=7
KEEP_WEEKLY=4
ARCHIVE_RE='^quantmail-([0-9]{8})T([0-9]{6})Z\.tar\.zst$'
REQUIRED_TOOLS=(sqlite3 zstd tar sha256sum flock find sort date stat mktemp mv rm xargs cut basename dirname)
OFFSITE_TOOLS=(age aws)
# QuantMail's R2 target (private bucket, 35-day lifecycle). Not secrets; overridable in backup.env.
# Never the separate pre-existing "quant-backups" bucket.
DEFAULT_R2_ACCOUNT_ID=9af698848a5edd00e756c3a2c908ec8d
DEFAULT_R2_BUCKET=quantmail-backups
STAGE=""
ARCHIVE=""

log() { printf '[quantmail-backup] %s\n' "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

cleanup_partial() {
  if [[ -n "$STAGE" ]]; then rm -rf -- "$STAGE" "${STAGE}.manifest"; fi
  if [[ -n "$ARCHIVE" ]]; then rm -f -- "${ARCHIVE}.partial"; fi
}

missing_tools() {
  local t
  for t in "$@"; do
    command -v "$t" >/dev/null 2>&1 || printf '%s\n' "$t"
  done
}

require_tools() {
  local missing
  missing="$(missing_tools "$@")"
  if [[ -n "$missing" ]]; then
    die "required tools not installed or not on PATH: ${missing//$'\n'/ } (install them; this script never falls back to cp)"
  fi
}

# stdin: "YYYYMMDD" per line. stdout: ISO week "GGGG-Www" per line, in one date call (no per-line fork).
iso_weeks() {
  local d
  while IFS= read -r d; do
    printf '%s-%s-%s\n' "${d:0:4}" "${d:4:2}" "${d:6:2}"
  done | date -u -f - +%G-W%V
}

# stdin: archive basenames (other names are ignored and never deleted). stdout: names to delete.
plan_prune() {
  local -a names=() sorted=()
  local n day week oldest_daily="" daily=0 weekly=0
  while IFS= read -r n || [[ -n "$n" ]]; do
    n="${n%$'\r'}"
    [[ "$n" =~ $ARCHIVE_RE ]] && names+=("$n")
  done
  ((${#names[@]} > 0)) || return 0
  mapfile -t sorted < <(printf '%s\n' "${names[@]}" | LC_ALL=C sort -r -u)

  declare -A keep=() days=() weeks=()
  keep["${sorted[0]}"]=1 # the newest backup is always kept
  for n in "${sorted[@]}"; do
    ((daily < KEEP_DAILY)) || break
    day="${n:10:8}"
    if [[ -z "${days[$day]+x}" ]]; then
      days["$day"]=1
      keep["$n"]=1
      daily=$((daily + 1))
      oldest_daily="$day"
    fi
  done
  local -a older=() older_weeks=()
  for n in "${sorted[@]}"; do
    day="${n:10:8}"
    if [[ "$day" < "$oldest_daily" ]]; then older+=("$n"); fi
  done
  if ((${#older[@]} > 0)); then
    mapfile -t older_weeks < <(for n in "${older[@]}"; do printf '%s\n' "${n:10:8}"; done | iso_weeks)
    ((${#older_weeks[@]} == ${#older[@]})) || die "could not compute ISO weeks for retention"
  fi
  local i
  for ((i = 0; i < ${#older[@]}; i++)); do
    ((weekly < KEEP_WEEKLY)) || break
    n="${older[$i]}"
    week="${older_weeks[$i]}"
    if [[ -z "${weeks[$week]+x}" ]]; then
      weeks["$week"]=1
      keep["$n"]=1
      weekly=$((weekly + 1))
    fi
  done
  for n in "${sorted[@]}"; do
    [[ -n "${keep[$n]+x}" ]] || printf '%s\n' "$n"
  done
}

# Encrypts and uploads one archive. Returns non-zero on any failure; credentials never reach the log.
upload_offsite() {
  local archive="$1" name enc key endpoint local_size remote_size
  name="$(basename "$archive")"
  enc="${BACKUP_DIR}/.${name}.age.partial"
  key="${QUANTMAIL_BACKUP_R2_PREFIX:-quantmail}/${name}.age"
  endpoint="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"

  age -r "$QUANTMAIL_BACKUP_AGE_RECIPIENT" -o "$enc" "$archive" || { rm -f -- "$enc"; return 1; }
  local_size="$(stat -c %s "$enc")"
  log "offsite: encrypted ${name} (${local_size} bytes), uploading to r2://${QUANTMAIL_BACKUP_R2_BUCKET}/${key}"

  set +x
  (
    export AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID"
    export AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY"
    export AWS_DEFAULT_REGION=auto
    # Only send/verify the checksums R2 supports.
    export AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
    aws s3 cp --only-show-errors --endpoint-url "$endpoint" "$enc" "s3://${QUANTMAIL_BACKUP_R2_BUCKET}/${key}" >/dev/null
    aws s3api head-object --endpoint-url "$endpoint" --bucket "$QUANTMAIL_BACKUP_R2_BUCKET" --key "$key" \
      --query ContentLength --output text
  ) >"${enc}.size" 2>/dev/null || { rm -f -- "$enc" "${enc}.size"; log "offsite: upload command failed"; return 1; }
  remote_size="$(tr -d '[:space:]' <"${enc}.size")"
  rm -f -- "$enc" "${enc}.size"
  if [[ "$remote_size" != "$local_size" ]]; then
    log "offsite: size check failed (local ${local_size}, remote ${remote_size:-none})"
    return 1
  fi
  log "offsite: upload verified (${remote_size} bytes)"
}

run_backup() {
  require_tools "${REQUIRED_TOOLS[@]}"
  if [[ "${EUID:-$(id -u)}" -eq 0 && "${QUANTMAIL_BACKUP_ALLOW_ROOT:-}" != "1" ]]; then
    die "do not run as root (files would be root-owned); use: sudo -u quant $0"
  fi
  [[ -d "$DATA_DIR" ]] || die "data directory not found: ${DATA_DIR}"

  # Off-VM settings are checked before any work, so a half-configured upload fails loudly.
  # The account and bucket have defaults; the credentials and age key come only from the env file.
  local offsite=0 v
  R2_ACCOUNT_ID="${R2_ACCOUNT_ID:-$DEFAULT_R2_ACCOUNT_ID}"
  QUANTMAIL_BACKUP_R2_BUCKET="${QUANTMAIL_BACKUP_R2_BUCKET:-$DEFAULT_R2_BUCKET}"
  if [[ -n "${R2_ACCESS_KEY_ID:-}${R2_SECRET_ACCESS_KEY:-}${QUANTMAIL_BACKUP_AGE_RECIPIENT:-}" ]]; then
    for v in R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY; do
      [[ -n "${!v:-}" ]] || die "offsite is partly configured: ${v} is not set in /etc/quantmail/backup.env"
    done
    [[ -n "${QUANTMAIL_BACKUP_AGE_RECIPIENT:-}" ]] ||
      die "offsite refused: QUANTMAIL_BACKUP_AGE_RECIPIENT (age public key) is not set, and unencrypted uploads are not allowed"
    require_tools "${OFFSITE_TOOLS[@]}"
    offsite=1
  fi

  mkdir -p -- "$BACKUP_DIR"
  chmod 700 -- "$BACKUP_DIR"

  exec 9>"${BACKUP_DIR}/.lock"
  flock -n 9 || die "another backup is already running"

  # Globals (not local): the EXIT trap below runs after this function returns.
  local stamp name
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  name="quantmail-${stamp}.tar.zst"
  ARCHIVE="${BACKUP_DIR}/${name}"
  [[ ! -e "$ARCHIVE" ]] || die "archive already exists: ${ARCHIVE}"
  STAGE="$(mktemp -d "${BACKUP_DIR}/.stage-${stamp}-XXXXXX")"
  # Removes partial work on any exit; finished archives are never touched here.
  trap cleanup_partial EXIT
  local stage="$STAGE" archive="$ARCHIVE"

  local -a dbs=()
  mapfile -d '' -t dbs < <(find "$DATA_DIR" -path "$BACKUP_DIR" -prune -o -type f -name '*.sqlite' -print0 | LC_ALL=C sort -z)
  ((${#dbs[@]} > 0)) || die "no *.sqlite databases found under ${DATA_DIR}"

  local db rel dest tmp check
  for db in "${dbs[@]}"; do
    rel="${db#"$DATA_DIR"/}"
    case "$db" in *"'"* | *$'\n'*) die "unsupported character in database path: ${rel}" ;; esac
    dest="${stage}/${rel}"
    tmp="${dest}.partial"
    mkdir -p -- "$(dirname -- "$dest")"
    sqlite3 -bail -cmd '.timeout 15000' "$db" ".backup '${tmp}'" || die "sqlite3 .backup failed for ${rel}"
    # Single-file copy for restore; the app switches its own databases back to WAL on open.
    sqlite3 -bail "$tmp" 'PRAGMA journal_mode=DELETE;' >/dev/null || die "could not finalize copy of ${rel}"
    check="$(sqlite3 -bail "$tmp" 'PRAGMA integrity_check;')" || die "integrity_check could not run on ${rel}"
    [[ "$check" == "ok" ]] || die "integrity_check failed for ${rel}; keeping previous backups, not pruning"
    rm -f -- "${tmp}-wal" "${tmp}-shm" "${tmp}-journal"
    mv -- "$tmp" "$dest"
    log "copied ${rel} ($(stat -c %s "$dest") bytes, integrity ok)"
  done

  (
    cd "$stage"
    # Only the database copies; the manifest must not list itself or BACKUP-INFO.
    find . -type f -name '*.sqlite' -print0 | LC_ALL=C sort -z | xargs -0 sha256sum >../"$(basename "$stage")".manifest
  )
  mv -- "${stage}.manifest" "${stage}/MANIFEST.sha256"
  printf 'created_utc=%s\ndatabases=%s\nsource=%s\n' "$stamp" "${#dbs[@]}" "$DATA_DIR" >"${stage}/BACKUP-INFO"

  tar -C "$stage" -cf - . | zstd -q -10 -T0 -o "${archive}.partial"
  zstd -q -t "${archive}.partial" || die "archive verification failed"
  mv -- "${archive}.partial" "$archive"
  (cd "$BACKUP_DIR" && sha256sum -- "$name" >"${name}.sha256")
  log "archive ${archive} ($(stat -c %s "$archive") bytes) sha256 $(cut -d' ' -f1 <"${archive}.sha256")"

  # Prune only after this run produced a verified archive.
  local old
  while IFS= read -r old; do
    [[ -n "$old" && "$old" != "$name" ]] || continue
    rm -f -- "${BACKUP_DIR}/${old}" "${BACKUP_DIR}/${old}.sha256"
    log "pruned ${old}"
  done < <(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'quantmail-*.tar.zst' -printf '%f\n' | plan_prune)

  if ((offsite)); then
    upload_offsite "$archive" || die "offsite upload failed; the local backup ${name} is kept"
  else
    log "offsite skipped (no R2 settings in /etc/quantmail/backup.env)"
  fi
  log "done"
}

case "${1:-run}" in
  run) run_backup ;;
  plan-prune) plan_prune ;;
  check-deps)
    missing="$(missing_tools "${REQUIRED_TOOLS[@]}")"
    offsite_missing="$(missing_tools "${OFFSITE_TOOLS[@]}")"
    [[ -z "$offsite_missing" ]] || log "offsite tools missing (needed only for R2 upload): ${offsite_missing//$'\n'/ }"
    [[ -z "$missing" ]] || die "missing: ${missing//$'\n'/ }"
    log "all required tools present"
    ;;
  *)
    log "usage: $0 [run|check-deps|plan-prune]"
    exit 2
    ;;
esac
