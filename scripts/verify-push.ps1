# Web Push Verification Harness (Phase 1A)
#
# Two-device manual test for the mobile push pipeline.
#
#   Device A (laptop)  - install PWA, enable push, then close the browser.
#   Device B (other phone) - send a WhatsApp message to the paired company number.
#   EXPECT: push lands on Device A within 5s.
#
# This script automates the database-side assertions (subscription exists,
# stamps move when push is delivered, expired endpoints get purged) so the
# operator only owns the physical "send-from-other-phone" step.
#
# Read-only against everything except for an optional /api/push/test call.
# Safe to repeat.
#
# Usage:
#   pwsh scripts/verify-push.ps1
#   pwsh scripts/verify-push.ps1 -UserId 1 -DockerContainer wa-postgres
#   pwsh scripts/verify-push.ps1 -BackendLog C:\path\to\backend.log

param(
    [int]$UserId = 0,
    [string]$BackendLog = "",
    [string]$DockerContainer = "wa-postgres",
    [string]$PgUser = "postgres",
    [string]$PgDb = "wa"
)

$ErrorActionPreference = "Stop"

function Invoke-Sql {
    param([Parameter(Mandatory)][string]$Query)
    $out = docker exec $DockerContainer psql -U $PgUser -d $PgDb -At -F "|" -c $Query 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "psql failed (exit $LASTEXITCODE): $out"
    }
    return $out
}

function Write-Banner($msg) {
    Write-Host ""
    Write-Host "==================================================" -ForegroundColor Cyan
    Write-Host "  $msg" -ForegroundColor Cyan
    Write-Host "==================================================" -ForegroundColor Cyan
}

function Write-Pass($msg) { Write-Host "  [PASS] $msg" -ForegroundColor Green }
function Write-Fail($msg) { Write-Host "  [FAIL] $msg" -ForegroundColor Red }
function Write-Info($msg) { Write-Host "  [INFO] $msg" -ForegroundColor Gray }

# ---------- pre-flight ----------
Write-Banner "Pre-flight: schema + VAPID config"

$tableCheck = Invoke-Sql "SELECT to_regclass('push_subscriptions') IS NOT NULL"
if ($tableCheck -ne "t") {
    Write-Fail "push_subscriptions table does not exist. Restart the backend so initPushSchema() runs."
    exit 1
}
Write-Pass "push_subscriptions table exists"

# Confirm at least one auth user is around (the audience for push fan-out)
$userCount = [int](Invoke-Sql "SELECT COUNT(*) FROM auth_users WHERE enabled = TRUE")
if ($userCount -lt 1) {
    Write-Fail "no enabled auth_users — push has nobody to deliver to"
    exit 1
}
Write-Pass "auth audience: $userCount enabled user(s)"

# ---------- subscription snapshot ----------
Write-Banner "Subscriptions snapshot"

$subRows = Invoke-Sql @"
SELECT id::text, user_id::text, COALESCE(user_agent,'(none)'),
       to_timestamp(created_at/1000.0)::timestamp(0),
       COALESCE(to_timestamp(last_push_at/1000.0)::timestamp(0)::text,'never'),
       fail_count::text
  FROM push_subscriptions
 ORDER BY user_id, id
"@

if (-not $subRows) {
    Write-Info "No subscriptions yet."
    Write-Info "Open /settings/notifications in a logged-in browser, tap 'Enable push on this device',"
    Write-Info "then re-run this script."
    exit 0
}
Write-Host ""
Write-Host "  id | user_id | user_agent | created_at | last_push_at | fail_count" -ForegroundColor Gray
$subRows -split "`n" | ForEach-Object { Write-Host "  $_" -ForegroundColor Gray }

# ---------- delivery probe ----------
Write-Banner "Live delivery probe"

if (-not $UserId) {
    Write-Info "Pass -UserId <id> to fire a /api/push/test for that user from your own session."
    Write-Info "Otherwise, send a real WhatsApp message from another phone to the paired number now."
    Read-Host "Press Enter once the test push has been triggered (or after the WA send)"
} else {
    Write-Info "Sending a test push via /api/push/test (admin session cookie required)"
    try {
        $resp = Invoke-RestMethod -Uri "http://localhost:4000/api/push/test/$UserId" -Method POST -UseDefaultCredentials
        Write-Pass ("test push dispatched: sent=" + $resp.sent + " purged=" + $resp.purged + " failed=" + $resp.failed)
    } catch {
        Write-Fail "could not reach /api/push/test ($($_.Exception.Message))"
        Write-Info "Tip: cookie auth from PowerShell is fiddly. Easier path: trigger from the Settings page button."
    }
    Start-Sleep -Seconds 3
}

# ---------- post-send assertions ----------
Write-Banner "Post-delivery DB state"

$delivered = Invoke-Sql @"
SELECT COUNT(*)::text
  FROM push_subscriptions
 WHERE last_push_at IS NOT NULL
   AND last_push_at > (extract(epoch from now()) - 60) * 1000
"@
if ([int]$delivered -gt 0) {
    Write-Pass "$delivered subscription(s) had last_push_at bumped in the last 60s"
} else {
    Write-Fail "No subscriptions show a fresh last_push_at."
    Write-Info "Check backend logs for [PUSH_SENT] / [PUSH_SEND_FAILED] / [PUSH_SKIPPED]."
}

$purged = Invoke-Sql @"
SELECT COUNT(*)::text
  FROM push_subscriptions WHERE fail_count >= 5
"@
if ([int]$purged -gt 0) {
    Write-Fail "$purged subscription(s) have fail_count >= 5 — they should have been purged."
} else {
    Write-Pass "No stuck-failed subscriptions"
}

# ---------- log correlation ----------
if ($BackendLog -and (Test-Path $BackendLog)) {
    Write-Banner "Backend log correlation"
    $tail = Get-Content $BackendLog -Tail 200
    $sent = ($tail | Select-String '\[PUSH_SENT\]').Count
    $failed = ($tail | Select-String '\[PUSH_SEND_FAILED\]').Count
    $skipped = ($tail | Select-String '\[PUSH_SKIPPED\]').Count
    $purgedLogs = ($tail | Select-String '\[PUSH_SUB_PURGED\]').Count
    Write-Info "last 200 log lines: PUSH_SENT=$sent  PUSH_SEND_FAILED=$failed  PUSH_SKIPPED=$skipped  PUSH_SUB_PURGED=$purgedLogs"
}

Write-Banner "Done"
Write-Info "If push didn't land on the device:"
Write-Info "  * Check Notification.permission in browser DevTools ([Notification.permission]).
  * Confirm the service worker is registered (Application tab in DevTools).
  * For iOS: the PWA MUST be installed via 'Add to Home Screen'.
  * Confirm VAPID_PUBLIC / VAPID_PRIVATE / VAPID_SUBJECT are set in backend/.env."
