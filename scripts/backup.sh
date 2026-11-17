#!/usr/bin/env bash
#
# 4XBO Portal — full backup snapshot.
#
# Backs up:
#   * PostgreSQL database (pg_dump custom format — compressed, parallel-restorable)
#   * AUTH_DIR  (Baileys WhatsApp creds; losing this = re-scan QR)
#   * MEDIA_DIR (downloaded media files; ~14d Baileys URL TTL means lost files cannot be re-fetched)
#   * DLQ_DIR   (dead-letter queue — small unless DB has been down)
#   * the git repo itself, as a bundle (code + full history, ~5 MB) — the
#     working tree on the VPS is production, and local commits may not have
#     been pushed yet, so a disk loss would otherwise take them with it
#
# Output bundle:
#   $BACKUP_DIR/4xbo-YYYY-MM-DD-HHMM.tar.gz
#
# Two flavours, so a growing MEDIA_DIR can never starve the nightly DB backup
# (2026-08-25: 8 x 5.7 GB full snapshots filled the disk and the nightly run
# started failing at the bundling step — see docs/backup-restore.md):
#
#   BACKUP_INCLUDE_MEDIA=0  -> db + auth + dlq only, bundle 4xbo-<TS>-nomedia.tar.gz
#   BACKUP_INCLUDE_MEDIA=1  -> everything incl. media (default), bundle 4xbo-<TS>.tar.gz
#
# Retention (swept separately, since the two differ by ~50x in size):
#   $BACKUP_RETENTION_DAYS       (default 14) — nomedia bundles
#   $BACKUP_MEDIA_RETENTION_DAYS (default 90) — full bundles, never below
#   $BACKUP_MEDIA_KEEP_MIN       (default 2)  full bundles regardless of age
#
# Usage:
#   ENV_FILE=/srv/4xbo/backend/.env /srv/4xbo/scripts/backup.sh
#   BACKUP_INCLUDE_MEDIA=0 ENV_FILE=... /srv/4xbo/scripts/backup.sh
#
# Cron (see /etc/cron.d/4xbo-backup on the VPS, and docs/deploy.md):
#   0 2 * * *   BACKUP_INCLUDE_MEDIA=0 .../backup.sh >> /var/log/4xbo-backup.log 2>&1
#   0 3 1 * *                          .../backup.sh >> /var/log/4xbo-backup.log 2>&1
#
# Exit codes:
#   0 — success
#   1 — pg_dump / bundling failed, or preflight found too little free disk
#   2 — auth/media tar failed (partial snapshot kept)

set -euo pipefail

# ---------- config ----------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# Load backend/.env so DATABASE_URL / AUTH_DIR / MEDIA_DIR / DLQ_DIR /
# BACKUP_DIR overrides flow through.
ENV_FILE="${ENV_FILE:-$ROOT_DIR/backend/.env}"
if [ -f "$ENV_FILE" ]; then
  # Parse KEY=VALUE literally — never `source`: values like the Neon
  # DATABASE_URL carry `&`/`?`, which the shell treats as operators and
  # silently blank DATABASE_URL (dropping us to the PGHOST branch → line 77).
  while IFS= read -r _line || [ -n "$_line" ]; do
    _line="${_line%$'\r'}"                                 # strip CR (Windows checkout)
    case "$_line" in ''|'#'*) continue ;; esac             # skip blanks + comments
    _key="${_line%%=*}"
    _val="${_line#*=}"
    case "$_key" in ''|*[!A-Za-z0-9_]*) continue ;; esac   # valid var names only
    case "$_val" in
      \"*\") _val="${_val#\"}"; _val="${_val%\"}" ;;
      \'*\') _val="${_val#\'}"; _val="${_val%\'}" ;;
    esac
    export "$_key=$_val"
  done < "$ENV_FILE"
fi

BACKUP_DIR="${BACKUP_DIR:-/var/backups/4xbo}"
AUTH_DIR="${AUTH_DIR:-/srv/4xbo/auth}"
MEDIA_DIR="${MEDIA_DIR:-/srv/4xbo/media}"
DLQ_DIR="${DLQ_DIR:-/srv/4xbo/dlq}"
# Telegram inbox files (src/telegram). Default mirrors src/telegram/config.js.
TELEGRAM_MEDIA_DIR="${TELEGRAM_MEDIA_DIR:-$ROOT_DIR/backend/media-telegram}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
MEDIA_RETENTION_DAYS="${BACKUP_MEDIA_RETENTION_DAYS:-90}"
MEDIA_KEEP_MIN="${BACKUP_MEDIA_KEEP_MIN:-2}"
INCLUDE_MEDIA="${BACKUP_INCLUDE_MEDIA:-1}"

TS="$(date -u +%Y-%m-%d-%H%M)"
WORK_DIR="$BACKUP_DIR/$TS"
LOG_FILE="$BACKUP_DIR/backup.log"
if [ "$INCLUDE_MEDIA" = "1" ]; then
  BUNDLE="$BACKUP_DIR/4xbo-$TS.tar.gz"
else
  BUNDLE="$BACKUP_DIR/4xbo-$TS-nomedia.tar.gz"
fi

mkdir -p "$BACKUP_DIR" "$WORK_DIR"

# Never strand a half-built work dir (it can hold a full copy of MEDIA_DIR —
# the 2026-08-25 disk-full failure was made worse by exactly that).
cleanup() { rm -rf "$WORK_DIR"; }
trap cleanup EXIT

log()  { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" | tee -a "$LOG_FILE"; }
warn() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] WARN: $*" | tee -a "$LOG_FILE" >&2; }
fail() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] FAIL: $*" | tee -a "$LOG_FILE" >&2; exit "${2:-1}"; }

log "=== Backup start (4xbo-$TS) ==="
log "  BACKUP_DIR : $BACKUP_DIR"
log "  AUTH_DIR   : $AUTH_DIR"
log "  MEDIA_DIR  : $MEDIA_DIR"
log "  DLQ_DIR    : $DLQ_DIR"
log "  TG_MEDIA   : $TELEGRAM_MEDIA_DIR"
log "  MEDIA      : $([ "$INCLUDE_MEDIA" = "1" ] && echo included || echo "SKIPPED (BACKUP_INCLUDE_MEDIA=0)")"
log "  RETENTION  : ${RETENTION_DAYS}d nomedia / ${MEDIA_RETENTION_DAYS}d full (keep >=${MEDIA_KEEP_MIN})"

# ---------- 0. Preflight: enough free disk? ----------
# Peak usage is ~2x the source size: the per-source tars in WORK_DIR, then the
# bundle built from them. Fail loudly *before* writing gigabytes we can't finish.
need_kb=0
for d in "$AUTH_DIR" "$DLQ_DIR"; do
  [ -d "$d" ] && need_kb=$((need_kb + $(du -sk "$d" 2>/dev/null | cut -f1)))
done
if [ "$INCLUDE_MEDIA" = "1" ]; then
  for d in "$MEDIA_DIR" "$TELEGRAM_MEDIA_DIR"; do
    [ -d "$d" ] && need_kb=$((need_kb + $(du -sk "$d" 2>/dev/null | cut -f1)))
  done
fi
need_kb=$(( need_kb * 2 + 262144 ))                      # 2x + 256 MB headroom
free_kb=$(df -Pk "$BACKUP_DIR" | awk 'NR==2 {print $4}')
log "  DISK       : need ~$((need_kb / 1024)) MB, free $((free_kb / 1024)) MB"
if [ "$free_kb" -lt "$need_kb" ]; then
  fail "insufficient free disk in $BACKUP_DIR — need ~$((need_kb / 1024)) MB, have $((free_kb / 1024)) MB. Prune old bundles or run with BACKUP_INCLUDE_MEDIA=0" 1
fi

rc=0

# ---------- 1. PostgreSQL ----------
if [ -n "${DATABASE_URL:-}" ]; then
  log "pg_dump via DATABASE_URL"
  if ! pg_dump --no-owner --no-acl -Fc "$DATABASE_URL" > "$WORK_DIR/db.pgc"; then
    fail "pg_dump failed (DATABASE_URL)" 1
  fi
else
  : "${PGHOST:?DATABASE_URL or PGHOST required}"
  : "${PGUSER:?PGUSER required when no DATABASE_URL}"
  : "${PGDATABASE:?PGDATABASE required when no DATABASE_URL}"
  log "pg_dump via PGHOST=$PGHOST PGUSER=$PGUSER PGDATABASE=$PGDATABASE"
  if ! PGPASSWORD="${PGPASSWORD:-}" pg_dump --no-owner --no-acl -Fc \
       -h "$PGHOST" -U "$PGUSER" -d "$PGDATABASE" > "$WORK_DIR/db.pgc"; then
    fail "pg_dump failed (PGHOST)" 1
  fi
fi
log "  db.pgc: $(stat -c%s "$WORK_DIR/db.pgc" 2>/dev/null || stat -f%z "$WORK_DIR/db.pgc") bytes"

# ---------- 2. AUTH_DIR ----------
if [ -d "$AUTH_DIR" ]; then
  log "tar AUTH_DIR"
  if ! tar -czf "$WORK_DIR/auth.tar.gz" -C "$(dirname "$AUTH_DIR")" "$(basename "$AUTH_DIR")"; then
    warn "auth tar failed (continuing)"
    rc=2
  fi
else
  warn "AUTH_DIR missing — skipped ($AUTH_DIR)"
fi

# ---------- 3. MEDIA_DIR ----------
if [ "$INCLUDE_MEDIA" != "1" ]; then
  log "skip MEDIA_DIR (BACKUP_INCLUDE_MEDIA=0)"
elif [ -d "$MEDIA_DIR" ]; then
  log "tar MEDIA_DIR"
  if ! tar -czf "$WORK_DIR/media.tar.gz" -C "$(dirname "$MEDIA_DIR")" "$(basename "$MEDIA_DIR")"; then
    warn "media tar failed (continuing)"
    rc=2
  fi
else
  warn "MEDIA_DIR missing — skipped ($MEDIA_DIR)"
fi

# ---------- 3b. TELEGRAM_MEDIA_DIR (only when the Telegram inbox has stored files) ----------
if [ "$INCLUDE_MEDIA" = "1" ] && [ -d "$TELEGRAM_MEDIA_DIR" ]; then
  log "tar TELEGRAM_MEDIA_DIR"
  if ! tar -czf "$WORK_DIR/telegram-media.tar.gz" -C "$(dirname "$TELEGRAM_MEDIA_DIR")" "$(basename "$TELEGRAM_MEDIA_DIR")"; then
    warn "telegram media tar failed (continuing)"
    rc=2
  fi
fi

# ---------- 4. DLQ_DIR ----------
if [ -d "$DLQ_DIR" ]; then
  log "tar DLQ_DIR"
  if ! tar -czf "$WORK_DIR/dlq.tar.gz" -C "$(dirname "$DLQ_DIR")" "$(basename "$DLQ_DIR")"; then
    warn "dlq tar failed (non-fatal)"
  fi
fi

# ---------- 4b. Git repo (code + history) ----------
# Cheap insurance: the VPS working tree IS production and can hold commits that
# were never pushed. A bundle is a single self-contained file that `git clone`
# can restore from directly.
if [ -d "$ROOT_DIR/.git" ] && command -v git >/dev/null 2>&1; then
  log "git bundle repo"
  if ! git -C "$ROOT_DIR" bundle create "$WORK_DIR/repo.bundle" --all >/dev/null 2>&1; then
    warn "git bundle failed (non-fatal)"
  else
    log "  repo.bundle: $(stat -c%s "$WORK_DIR/repo.bundle" 2>/dev/null) bytes"
    git -C "$ROOT_DIR" log -1 --format='%H %s' > "$WORK_DIR/repo-head.txt" 2>/dev/null || true
    git -C "$ROOT_DIR" status --porcelain > "$WORK_DIR/repo-dirty.txt" 2>/dev/null || true
  fi
fi

# ---------- 5. Bundle ----------
log "Bundling → $BUNDLE"
if ! tar -czf "$BUNDLE" -C "$BACKUP_DIR" "$TS"; then
  fail "bundle tar failed" 1
fi
log "  bundle: $(stat -c%s "$BUNDLE" 2>/dev/null || stat -f%z "$BUNDLE") bytes"

# ---------- 6. Retention sweep ----------
# Swept per class: nomedia bundles are ~15 MB and kept for weeks; full bundles
# are GB-scale, so age alone isn't enough — we always keep the newest N.
prune() {                                   # $1 = find-name pattern, $2 = days, $3 = keep-min
  local pattern="$1" days="$2" keep="$3" removed=0 total
  total=$(find "$BACKUP_DIR" -maxdepth 1 -type f -name "$pattern" | wc -l)
  while IFS= read -r f; do
    [ "$total" -le "$keep" ] && break
    rm -f "$f"
    total=$((total - 1))
    removed=$((removed + 1))
    log "  removed: $f"
  done < <(find "$BACKUP_DIR" -maxdepth 1 -type f -name "$pattern" -mtime "+$days" | sort)
  log "Pruned $removed bundle(s) matching $pattern (older than ${days}d, keeping >=${keep})"
}

log "Pruning old bundles"
prune "4xbo-*-nomedia.tar.gz" "$RETENTION_DAYS" 3
prune "4xbo-2*-[0-9][0-9][0-9][0-9].tar.gz" "$MEDIA_RETENTION_DAYS" "$MEDIA_KEEP_MIN"

log "=== Backup OK: $BUNDLE ==="
exit "$rc"
