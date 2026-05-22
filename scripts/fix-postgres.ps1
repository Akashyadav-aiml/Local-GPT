# Run as ADMINISTRATOR (right-click PowerShell -> Run as administrator).
# Resets postgres user password to match backend/.env and creates whatsapp_demo DB.
# Uses temporary pg_hba trust flip, then restores original config. No data loss.

$ErrorActionPreference = 'Stop'

$PgRoot   = 'C:\Program Files\PostgreSQL\17'
$DataDir  = Join-Path $PgRoot 'data'
$Hba      = Join-Path $DataDir 'pg_hba.conf'
$HbaBak   = "$Hba.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
$Psql     = Join-Path $PgRoot 'bin\psql.exe'
$PgCtl    = Join-Path $PgRoot 'bin\pg_ctl.exe'
$Service  = 'postgresql-x64-17'
$NewPass  = '961696'
$DbName   = 'whatsapp_demo'

if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host '[ERROR] Must run as Administrator.' -ForegroundColor Red
    exit 1
}

Write-Host "[1/6] Backing up pg_hba.conf -> $HbaBak"
Copy-Item $Hba $HbaBak

Write-Host '[2/6] Writing temporary trust config (localhost only)'
@'
local   all             all                                     trust
host    all             all             127.0.0.1/32            trust
host    all             all             ::1/128                 trust
local   replication     all                                     trust
host    replication     all             127.0.0.1/32            trust
host    replication     all             ::1/128                 trust
'@ | Set-Content -Encoding ASCII -Path $Hba

Write-Host '[3/6] Reloading Postgres config'
Restart-Service $Service
Start-Sleep -Seconds 2

Write-Host '[4/6] Resetting postgres password and creating database'
$env:PGPASSWORD = ''
& $Psql -U postgres -h localhost -d postgres -c "ALTER USER postgres WITH PASSWORD '$NewPass';"
if ($LASTEXITCODE -ne 0) { Write-Host '[ERROR] ALTER USER failed' -ForegroundColor Red; Copy-Item $HbaBak $Hba -Force; Restart-Service $Service; exit 1 }

$exists = & $Psql -U postgres -h localhost -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='$DbName';"
if ($exists -ne '1') {
    & $Psql -U postgres -h localhost -d postgres -c "CREATE DATABASE $DbName;"
    if ($LASTEXITCODE -ne 0) { Write-Host '[ERROR] CREATE DATABASE failed' -ForegroundColor Red; Copy-Item $HbaBak $Hba -Force; Restart-Service $Service; exit 1 }
    Write-Host "    Created database $DbName"
} else {
    Write-Host "    Database $DbName already exists - skipping"
}

Write-Host '[5/6] Restoring original pg_hba.conf'
Copy-Item $HbaBak $Hba -Force

Write-Host '[6/6] Reloading Postgres config (final)'
Restart-Service $Service
Start-Sleep -Seconds 2

Write-Host ''
Write-Host '=== Verifying with new credentials ===' -ForegroundColor Green
$env:PGPASSWORD = $NewPass
& $Psql -U postgres -h localhost -d $DbName -c "SELECT current_database(), current_user, version();"
if ($LASTEXITCODE -eq 0) {
    Write-Host ''
    Write-Host '[DONE] Postgres ready. Password=961696, DB=whatsapp_demo' -ForegroundColor Green
    Write-Host '       backend/.env already points here. Run start.bat now.' -ForegroundColor Green
} else {
    Write-Host '[FAIL] Verification query failed. Restore from backup if needed:' -ForegroundColor Red
    Write-Host "       Copy-Item '$HbaBak' '$Hba' -Force; Restart-Service $Service" -ForegroundColor Red
}
