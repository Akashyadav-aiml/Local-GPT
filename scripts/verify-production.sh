#!/usr/bin/env bash
#
# 4XBO Portal — production smoke + readiness check.
#
# Runs every check independently. One failed check does not abort the
# run; the final exit code is non-zero if ANY check failed so cron /
# CI can treat the script as a pass/fail gate.
#
# Usage:
#   /srv/4xbo/scripts/verify-production.sh
#
# Env (with sensible prod defaults):
#   BACKEND_URL  default http://localhost:4000
#   FRONTEND_URL default http://localhost:3000
#   AUTH_DIR     default /srv/4xbo/auth
#   MEDIA_DIR    default /srv/4xbo/media
#   DLQ_DIR      default /srv/4xbo/dlq
#   BACKUP_DIR   default /var/backups/4xbo
#   PM2_APPS     default "whatsapp-backend portal-frontend"
#
# Exit codes:
#   0 — every check PASS
#   1 — at least one check FAIL
#   2 — usage/environment error

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# Load backend/.env if present.
ENV_FILE="${ENV_FILE:-$ROOT_DIR/backend/.env}"
if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi

BACKEND_URL="${BACKEND_URL:-http://localhost:4000}"
FRONTEND_URL="${FRONTEND_URL:-http://localhost:3000}"
AUTH_DIR="${AUTH_DIR:-/srv/4xbo/auth}"
MEDIA_DIR="${MEDIA_DIR:-/srv/4xbo/media}"
DLQ_DIR="${DLQ_DIR:-/srv/4xbo/dlq}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/4xbo}"
PM2_APPS="${PM2_APPS:-whatsapp-backend portal-frontend}"

# ---- table accounting ----
declare -a NAMES
declare -a STATES
declare -a NOTES
FAILS=0

record() {
  local name="$1" state="$2" note="${3:-}"
  NAMES+=("$name")
  STATES+=("$state")
  NOTES+=("$note")
  if [ "$state" = "FAIL" ]; then FAILS=$((FAILS + 1)); fi
}

# ---- helpers ----
http_code() {
  curl -s -o /dev/null -w "%{http_code}" --max-time 5 "$1"
}
json_at() {
  # $1 url, $2 jq filter — returns body or "" on error
  curl -s --max-time 5 "$1" | jq -r "$2" 2>/dev/null
}

# ---------- 1. /healthz ----------
code=$(http_code "$BACKEND_URL/healthz")
if [ "$code" = "200" ]; then
  record "/healthz reachable" PASS "200"
else
  record "/healthz reachable" FAIL "got $code"
fi

# ---------- 2. /readyz ----------
ready=$(json_at "$BACKEND_URL/readyz" '.ready')
db_ok=$(json_at "$BACKEND_URL/readyz" '.checks.db')
wa_ok=$(json_at "$BACKEND_URL/readyz" '.checks.whatsapp')
if [ "$ready" = "true" ]; then
  record "/readyz ready"        PASS "db=$db_ok wa=$wa_ok"
else
  record "/readyz ready"        FAIL "ready=$ready db=$db_ok wa=$wa_ok"
fi
if [ "$db_ok" = "true" ]; then
  record "PostgreSQL reachable" PASS
else
  record "PostgreSQL reachable" FAIL "db=$db_ok"
fi
if [ "$wa_ok" = "true" ]; then
  record "WhatsApp session"     PASS
else
  record "WhatsApp session"     FAIL "wa=$wa_ok"
fi

# ---------- 3. PM2 apps online ----------
if ! command -v pm2 >/dev/null 2>&1; then
  record "PM2 installed" FAIL "pm2 not in PATH"
else
  pm2_json=$(pm2 jlist 2>/dev/null || echo "[]")
  for app in $PM2_APPS; do
    status=$(echo "$pm2_json" | jq -r --arg n "$app" '.[] | select(.name==$n) | .pm2_env.status' 2>/dev/null | head -1)
    if [ "$status" = "online" ]; then
      record "PM2 $app online" PASS
    else
      record "PM2 $app online" FAIL "status=${status:-missing}"
    fi
  done
fi

# ---------- 4. Frontend reachable ----------
code=$(http_code "$FRONTEND_URL/")
if [ "$code" = "200" ] || [ "$code" = "307" ] || [ "$code" = "302" ]; then
  record "Frontend reachable"  PASS "HTTP $code"
else
  record "Frontend reachable"  FAIL "HTTP $code"
fi

# ---------- 5. Socket.IO handshake ----------
sio_url="$BACKEND_URL/socket.io/?EIO=4&transport=polling"
sio_body=$(curl -s --max-time 5 "$sio_url" || true)
# Successful handshake returns an open-frame like `0{"sid":"...","upgrades":[...]}`
# An auth-rejected handshake returns `40{"message":"unauthenticated"}` (still proves the
# Socket.IO engine is mounted; the message field is auth-layer rejection, expected for
# an unauthenticated probe). We accept either as "engine alive". A 404 or empty body is
# real failure.
case "$sio_body" in
  0\{*sid*) record "Socket.IO engine" PASS "handshake accepted" ;;
  40*)      record "Socket.IO engine" PASS "engine up (auth rejected — expected)" ;;
  *)        record "Socket.IO engine" FAIL "unexpected body: ${sio_body:0:60}" ;;
esac

# ---------- 6. CSP header present ----------
csp=$(curl -sI --max-time 5 "$BACKEND_URL/" | awk -F': ' 'tolower($1)=="content-security-policy"{print $2}' | tr -d '\r')
if [ -n "$csp" ]; then
  record "CSP header"          PASS "${csp:0:40}..."
else
  record "CSP header"          FAIL "missing"
fi

# ---------- 7. /media auth gate ----------
code=$(http_code "$BACKEND_URL/media/__probe-no-cookie.jpg")
if [ "$code" = "401" ]; then
  record "/media auth-gated"   PASS "401 without cookie"
else
  record "/media auth-gated"   FAIL "got $code (expected 401)"
fi

# ---------- 8. AUTH_DIR persistence ----------
if [ -d "$AUTH_DIR" ] && [ -w "$AUTH_DIR" ]; then
  cred_count=$(find "$AUTH_DIR" -mindepth 2 -maxdepth 2 -name creds.json 2>/dev/null | wc -l | tr -d ' ')
  if [ "$cred_count" -gt 0 ]; then
    record "AUTH_DIR + creds"  PASS "$cred_count session(s)"
  else
    record "AUTH_DIR + creds"  FAIL "dir exists but no creds.json (re-pair needed?)"
  fi
else
  record "AUTH_DIR + creds"    FAIL "not writable: $AUTH_DIR"
fi

# ---------- 9. MEDIA_DIR ----------
if [ -d "$MEDIA_DIR" ] && [ -w "$MEDIA_DIR" ]; then
  record "MEDIA_DIR writable"  PASS "$MEDIA_DIR"
else
  record "MEDIA_DIR writable"  FAIL "not writable: $MEDIA_DIR"
fi

# ---------- 10. DLQ_DIR ----------
if [ -d "$DLQ_DIR" ] && [ -w "$DLQ_DIR" ]; then
  dlq_lines=0
  if [ -f "$DLQ_DIR/inbound.jsonl" ]; then
    dlq_lines=$(wc -l < "$DLQ_DIR/inbound.jsonl" | tr -d ' ')
  fi
  if [ "$dlq_lines" -eq 0 ]; then
    record "DLQ empty"         PASS "0 pending"
  else
    record "DLQ empty"         FAIL "$dlq_lines pending — replay stuck?"
  fi
else
  record "DLQ_DIR writable"    FAIL "not writable: $DLQ_DIR"
fi

# ---------- 11. BACKUP_DIR + latest bundle ----------
if [ -d "$BACKUP_DIR" ]; then
  latest=$(find "$BACKUP_DIR" -maxdepth 1 -type f -name "4xbo-*.tar.gz" -printf "%T@ %p\n" 2>/dev/null \
           | sort -n | tail -1 | awk '{print $2}')
  if [ -n "$latest" ]; then
    age_sec=$(( $(date +%s) - $(stat -c%Y "$latest" 2>/dev/null || stat -f%m "$latest") ))
    age_h=$(( age_sec / 3600 ))
    # Daily cron @ 02:00 → bundle ≤ 25h old should always exist.
    if [ "$age_h" -le 25 ]; then
      record "Backup bundle fresh" PASS "${age_h}h old: $(basename "$latest")"
    else
      record "Backup bundle fresh" FAIL "${age_h}h old (cron not running?)"
    fi
  else
    record "Backup bundle present" FAIL "no 4xbo-*.tar.gz in $BACKUP_DIR"
  fi
else
  record "BACKUP_DIR exists"   FAIL "missing: $BACKUP_DIR"
fi

# ---------- 12. DLQ replay smoke (in-process via Node) ----------
if command -v node >/dev/null 2>&1; then
  node_out=$(cd "$ROOT_DIR" && DLQ_DIR="${DLQ_DIR}" node --experimental-vm-modules scripts/dlq-recovery-test.mjs --self-check 2>&1 || true)
  if echo "$node_out" | grep -q "DLQ_SELF_CHECK_OK"; then
    record "DLQ module integrity" PASS
  else
    record "DLQ module integrity" FAIL "self-check output: $(echo "$node_out" | tail -2 | head -1)"
  fi
fi

# ---- print table ----
echo
printf "%-32s  %-6s  %s\n" "CHECK" "STATE" "NOTE"
printf "%-32s  %-6s  %s\n" "--------------------------------" "------" "----"
for i in "${!NAMES[@]}"; do
  printf "%-32s  %-6s  %s\n" "${NAMES[$i]}" "${STATES[$i]}" "${NOTES[$i]}"
done

echo
if [ "$FAILS" -eq 0 ]; then
  echo "RESULT: PASS (${#NAMES[@]}/${#NAMES[@]})"
  exit 0
else
  echo "RESULT: FAIL ($FAILS of ${#NAMES[@]} check(s) failed)"
  exit 1
fi
