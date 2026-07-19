#!/usr/bin/env bash
#
# 4XBO Portal — full backup snapshot.
#
# Backs up:
#   * PostgreSQL database (pg_dump custom format — compressed, parallel-restorable)
#   * AUTH_DIR  (Baileys WhatsApp creds; losing this = re-scan QR)
#   * MEDIA_DIR (downloaded media files; ~14d Baileys URL TTL means lost files cannot be re-fetched)
#   * DLQ_DIR   (dead-letter queue — small unless DB has been down)
#
# Output bundle:
#   $BACKUP_DIR/4xbo-YYYY-MM-DD-HHMM.tar.gz
#
# Retention:
#   $BACKUP_RETENTION_DAYS (default 14)
#
# Usage:
#   ENV_FILE=/srv/4xbo/backend/.env /srv/4xbo/scripts/backup.sh
#
# Cron (daily at 02:00 — see docs/deploy.md):
#   0 2 * * * /srv/4xbo/scripts/backup.sh >> /var/log/4xbo-backup.log 2>&1
#
# Exit codes:
#   0 — success
#   1 — pg_dump failed (critical — no snapshot taken)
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
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"

TS="$(date -u +%Y-%m-%d-%H%M)"
WORK_DIR="$BACKUP_DIR/$TS"
LOG_FILE="$BACKUP_DIR/backup.log"
BUNDLE="$BACKUP_DIR/4xbo-$TS.tar.gz"

mkdir -p "$BACKUP_DIR" "$WORK_DIR"

log()  { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" | tee -a "$LOG_FILE"; }
warn() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] WARN: $*" | tee -a "$LOG_FILE" >&2; }
fail() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] FAIL: $*" | tee -a "$LOG_FILE" >&2; exit "${2:-1}"; }

log "=== Backup start (4xbo-$TS) ==="
log "  BACKUP_DIR : $BACKUP_DIR"
log "  AUTH_DIR   : $AUTH_DIR"
log "  MEDIA_DIR  : $MEDIA_DIR"
log "  DLQ_DIR    : $DLQ_DIR"
log "  RETENTION  : ${RETENTION_DAYS}d"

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
if [ -d "$MEDIA_DIR" ]; then
  log "tar MEDIA_DIR"
  if ! tar -czf "$WORK_DIR/media.tar.gz" -C "$(dirname "$MEDIA_DIR")" "$(basename "$MEDIA_DIR")"; then
    warn "media tar failed (continuing)"
    rc=2
  fi
else
  warn "MEDIA_DIR missing — skipped ($MEDIA_DIR)"
fi

# ---------- 4. DLQ_DIR ----------
if [ -d "$DLQ_DIR" ]; then
  log "tar DLQ_DIR"
  if ! tar -czf "$WORK_DIR/dlq.tar.gz" -C "$(dirname "$DLQ_DIR")" "$(basename "$DLQ_DIR")"; then
    warn "dlq tar failed (non-fatal)"
  fi
fi

# ---------- 5. Bundle ----------
log "Bundling → $BUNDLE"
if ! tar -czf "$BUNDLE" -C "$BACKUP_DIR" "$TS"; then
  fail "bundle tar failed" 1
fi
rm -rf "$WORK_DIR"
log "  bundle: $(stat -c%s "$BUNDLE" 2>/dev/null || stat -f%z "$BUNDLE") bytes"

# ---------- 6. Retention sweep ----------
log "Pruning bundles older than ${RETENTION_DAYS}d"
removed=0
while IFS= read -r f; do
  rm -f "$f"
  log "  removed: $f"
  removed=$((removed + 1))
done < <(find "$BACKUP_DIR" -maxdepth 1 -type f -name "4xbo-*.tar.gz" -mtime "+$RETENTION_DAYS")
log "Pruned $removed old bundle(s)"

log "=== Backup OK: $BUNDLE ==="
exit "$rc"
