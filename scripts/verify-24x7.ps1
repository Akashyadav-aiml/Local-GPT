# 24x7 Persistence Verification Harness
#
# Proves the user's acceptance scenario:
#   1pm  -- employee closes browser
#   1:10 -- client sends N messages + image to paired number
#   2pm  -- employee reopens portal
#   THEN -- all messages visible, no duplicates, no manual refresh
#
# This script automates the SQL-side assertions. The human steps (close
# browser, send messages from another phone) are interactive prompts.
#
# Read-only against the running database. Safe to run repeatedly.
#
# Usage:
#   pwsh scripts/verify-24x7.ps1
#   pwsh scripts/verify-24x7.ps1 -SessionId company-mpd1v79k
#   pwsh scripts/verify-24x7.ps1 -SessionId [id] -BackendLog C:\path\to\backend.log
#
# Requires:
#   - Docker container `wa-postgres` running (or PG_HOST/PG_PORT/PG_USER/PG_PASS env override)
#   - Backend running with LOG_LEVEL=debug so `wa_message_persisted` lines emit
#   - At least one paired WhatsApp session

param(
    [string]$SessionId = "",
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
function Write-Info($msg) { Write-Host "  [info] $msg" -ForegroundColor DarkGray }

# --- discover session id if not provided ---
if (-not $SessionId) {
    Write-Banner "Discovering paired session"
    $rows = Invoke-Sql "SELECT id, label, status FROM whatsapp_sessions ORDER BY created_at"
    if (-not $rows) {
        Write-Fail "No whatsapp_sessions rows. Pair the WhatsApp number first via the portal."
        exit 1
    }
    $first = ($rows -split "`n")[0]
    $SessionId = ($first -split "\|")[0]
    Write-Info "Auto-selected session: $SessionId"
}

# --- 0. Baseline DB state ---
Write-Banner "Step 0: Baseline snapshot"
$preMsgCount = [int](Invoke-Sql "SELECT COUNT(*) FROM messages WHERE session_id='$SessionId'")
$preMaxTs = [long](Invoke-Sql "SELECT COALESCE(MAX(ts), 0) FROM messages WHERE session_id='$SessionId'")
$preUnread = [int](Invoke-Sql "SELECT COALESCE(SUM(unread), 0) FROM chats WHERE session_id='$SessionId'")
$dupQuery = "SELECT COUNT(*) FROM (SELECT id, chat_id FROM messages WHERE session_id='$SessionId' GROUP BY id, chat_id HAVING COUNT(*) > 1) d"
$dupesBefore = [int](Invoke-Sql $dupQuery)
$snapshotStart = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

$preMaxTsLocal = if ($preMaxTs -gt 0) { [DateTimeOffset]::FromUnixTimeMilliseconds($preMaxTs).LocalDateTime } else { "n/a" }
Write-Info "Messages: $preMsgCount"
Write-Info "Max ts: $preMaxTs  [$preMaxTsLocal]"
Write-Info "Total unread: $preUnread"
Write-Info "Pre-existing duplicates: $dupesBefore  expected 0"

if ($dupesBefore -ne 0) {
    Write-Fail "Pre-existing duplicates detected -- PK enforcement broken before test even started. Investigate."
    exit 1
}

# --- 1. Close browser ---
Write-Banner "Step 1: Close browser windows"
Write-Host "Close ALL browser tabs / windows showing http://localhost:3000."
Write-Host "Verify by checking the Network tab is empty + the WhatsApp panel is gone."
Read-Host "Press Enter when done"

# --- 2. Send messages externally ---
Write-Banner "Step 2: Send messages from another phone"
Write-Host "From a different WhatsApp account, send:"
Write-Host "  - 3 text messages"
Write-Host "  - 1 image (so eager-media path is exercised)"
Write-Host "  - 1 PDF document (optional)"
Write-Host ""
Write-Host "to the paired number associated with session: $SessionId"
Read-Host "Press Enter ONLY after every send was confirmed delivered on the sender phone"

# Give the backend a beat to settle (Baileys upsert + persist + chat bump)
Start-Sleep -Seconds 3

# --- 3. Re-snapshot ---
Write-Banner "Step 3: Re-snapshot DB"
$postMsgCount = [int](Invoke-Sql "SELECT COUNT(*) FROM messages WHERE session_id='$SessionId'")
$postMaxTs = [long](Invoke-Sql "SELECT COALESCE(MAX(ts), 0) FROM messages WHERE session_id='$SessionId'")
$postUnread = [int](Invoke-Sql "SELECT COALESCE(SUM(unread), 0) FROM chats WHERE session_id='$SessionId'")
$dupesAfter = [int](Invoke-Sql "SELECT COUNT(*) FROM (SELECT id, chat_id FROM messages WHERE session_id='$SessionId' GROUP BY id, chat_id HAVING COUNT(*) > 1) d")

$deltaMsgs = $postMsgCount - $preMsgCount
$deltaUnread = $postUnread - $preUnread

Write-Info "Messages: $preMsgCount -> $postMsgCount (delta +$deltaMsgs)"
Write-Info "Max ts: $preMaxTs -> $postMaxTs"
Write-Info "Total unread: $preUnread -> $postUnread (delta +$deltaUnread)"
Write-Info "Duplicates after: $dupesAfter (expected: 0)"

# --- 4. Assertions ---
Write-Banner "Step 4: Assertions"

$pass = $true

if ($deltaMsgs -gt 0) {
    Write-Pass "messages.count grew by $deltaMsgs while frontend was disconnected"
} else {
    Write-Fail "messages.count did not grow. Either nothing was sent, or backend lost the messages."
    $pass = $false
}

if ($postMaxTs -gt $preMaxTs) {
    Write-Pass "messages.max(ts) advanced from $preMaxTs to $postMaxTs"
} else {
    Write-Fail "messages.max(ts) did not advance. New messages may have stale timestamps."
    $pass = $false
}

if ($dupesAfter -eq 0) {
    Write-Pass "no duplicates detected; PK + ON CONFLICT DO NOTHING working"
} else {
    Write-Fail "$dupesAfter duplicate id+chat_id groups found. Dedup pipeline broken."
    $pass = $false
}

if ($deltaUnread -gt 0) {
    Write-Pass "chats.unread grew by $deltaUnread (incoming messages flagged unread correctly)"
} else {
    Write-Info "unread did not grow. Acceptable only if all sent messages were fromMe or in an open chat."
}

# --- 5. Optional log correlation ---
if ($BackendLog -and (Test-Path $BackendLog)) {
    Write-Banner "Step 5: Backend log correlation"
    $logPersistCount = (Select-String -Path $BackendLog -Pattern 'wa_message_persisted' | Measure-Object).Count
    Write-Info "wa_message_persisted lines in log: $logPersistCount"
    if ($logPersistCount -ge $deltaMsgs) {
        Write-Pass "log emitted at least $deltaMsgs persist events (matches DB delta)"
    } else {
        Write-Fail "log emitted only $logPersistCount persist events but DB grew by $deltaMsgs. Some inserts bypassed _persistIncomingMessage?"
        $pass = $false
    }
    $upsertBatches = (Select-String -Path $BackendLog -Pattern 'wa_messages_upsert' | Measure-Object).Count
    Write-Info "wa_messages_upsert batches in log: $upsertBatches"
} else {
    Write-Info "Skipping log correlation. Pass -BackendLog [path] to enable."
}

# --- 6. Reopen browser, confirm UI ---
Write-Banner "Step 6: Reopen browser (manual)"
Write-Host "Open http://localhost:3000 again."
Write-Host "Confirm:"
Write-Host "  - chat list shows the new unread count without you clicking refresh"
Write-Host "  - opening the chat shows all $deltaMsgs new messages in order"
Write-Host "  - images render without spinner (eager-download did its job)"
Read-Host "Press Enter when verified"

Write-Banner "Result"
if ($pass) {
    Write-Host "  ALL DB ASSERTIONS PASSED" -ForegroundColor Green
    Write-Host "  Acceptance scenario verified: backend persisted while frontend was closed." -ForegroundColor Green
    exit 0
} else {
    Write-Host "  ONE OR MORE ASSERTIONS FAILED" -ForegroundColor Red
    Write-Host "  Do not ship until each FAIL line above is resolved." -ForegroundColor Red
    exit 1
}
