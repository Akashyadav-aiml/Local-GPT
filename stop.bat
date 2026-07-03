@echo off
setlocal EnableDelayedExpansion
title 4XBO Portal - Stop

rem ============================================================
rem  stop.bat  -  Gracefully shut down the entire 4XBO Portal stack
rem
rem  Stops (in reverse order):
rem    1. Frontend   - PM2 "portal-frontend"   (or orphan node processes)
rem    2. Backend    - PM2 "whatsapp-backend"   (or orphan node processes)
rem    3. Postgres   - Docker container "wa-postgres" (data preserved)
rem
rem  Usage:
rem    stop.bat               stop everything
rem    stop.bat --keep-db     stop backend + frontend but leave Postgres running
rem    stop.bat --nuke        stop everything AND remove PM2 entries (pm2 delete)
rem ============================================================

rem ------------ Configuration ------------
set "ROOT=%~dp0"
set "BACKEND=%ROOT%backend"
set "BACKEND_PORT=4000"
set "FRONTEND_PORT=3000"
set "PG_CONTAINER=wa-postgres"
set "PM2_BACKEND=whatsapp-backend"
set "PM2_FRONTEND=portal-frontend"

rem ------------ Flags ------------
set "KEEP_DB=0"
set "NUKE=0"
if /I "%~1"=="--keep-db" set "KEEP_DB=1"
if /I "%~1"=="--nuke"    set "NUKE=1"

echo.
echo  ======================================
echo    4XBO Portal  -  Stopping
echo  ======================================
echo.

rem ------------ 1. Stop PM2-managed apps ------------
where pm2 >nul 2>&1
if errorlevel 1 goto :NoPm2

echo  [PM2]   Stopping managed apps...

pm2 describe %PM2_FRONTEND% >nul 2>&1
if not errorlevel 1 (
    if "%NUKE%"=="1" (
        pm2 delete %PM2_FRONTEND% >nul 2>&1
        echo          Deleted %PM2_FRONTEND%
    ) else (
        pm2 stop %PM2_FRONTEND% >nul 2>&1
        echo          Stopped %PM2_FRONTEND%
    )
) else (
    echo          %PM2_FRONTEND% not registered in PM2.
)

pm2 describe %PM2_BACKEND% >nul 2>&1
if not errorlevel 1 (
    if "%NUKE%"=="1" (
        pm2 delete %PM2_BACKEND% >nul 2>&1
        echo          Deleted %PM2_BACKEND%
    ) else (
        pm2 stop %PM2_BACKEND% >nul 2>&1
        echo          Stopped %PM2_BACKEND%
    )
) else (
    echo          %PM2_BACKEND% not registered in PM2.
)

pm2 save >nul 2>&1
goto :KillOrphans

:NoPm2
echo  [PM2]   PM2 not installed - skipping.

rem ------------ 2. Kill orphan node processes (non-PM2 fallback) ------------
:KillOrphans
echo  [PROC]  Checking for orphan node processes on ports %BACKEND_PORT% / %FRONTEND_PORT%...

rem Kill any process listening on the backend port
for /f "tokens=5" %%p in ('netstat -ano -p tcp ^| findstr ":%BACKEND_PORT% " ^| findstr LISTENING') do (
    if "%%p" NEQ "0" (
        taskkill /PID %%p /F >nul 2>&1
        if not errorlevel 1 echo          Killed PID %%p ^(backend port %BACKEND_PORT%^)
    )
)

rem Kill any process listening on the frontend port
for /f "tokens=5" %%p in ('netstat -ano -p tcp ^| findstr ":%FRONTEND_PORT% " ^| findstr LISTENING') do (
    if "%%p" NEQ "0" (
        taskkill /PID %%p /F >nul 2>&1
        if not errorlevel 1 echo          Killed PID %%p ^(frontend port %FRONTEND_PORT%^)
    )
)

echo.

rem ------------ 3. Stop Postgres container ------------
if "%KEEP_DB%"=="1" (
    echo  [PG]    --keep-db flag set - Postgres container left running.
    goto :Verify
)

where docker >nul 2>&1
if errorlevel 1 (
    echo  [PG]    Docker not found - skipping Postgres stop.
    goto :Verify
)

docker info >nul 2>&1
if errorlevel 1 (
    echo  [PG]    Docker daemon not running - skipping Postgres stop.
    goto :Verify
)

docker ps --format "{{.Names}}" | findstr /B /L "%PG_CONTAINER%" >nul
if errorlevel 1 (
    echo  [PG]    Container %PG_CONTAINER% is not running.
) else (
    echo  [PG]    Stopping %PG_CONTAINER%...
    docker stop %PG_CONTAINER% >nul 2>&1
    echo          Stopped. Data volume preserved - will resume on next start.bat.
)

echo.

rem ------------ 4. Verify everything is down ------------
:Verify
echo  Verifying...

powershell -NoProfile -Command "try { (New-Object Net.Sockets.TcpClient).Connect('127.0.0.1',%BACKEND_PORT%); Write-Host '  [WARN]  Backend port %BACKEND_PORT% still open' } catch { Write-Host '          Backend  : down' }"

powershell -NoProfile -Command "try { (New-Object Net.Sockets.TcpClient).Connect('127.0.0.1',%FRONTEND_PORT%); Write-Host '  [WARN]  Frontend port %FRONTEND_PORT% still open' } catch { Write-Host '          Frontend : down' }"

if "%KEEP_DB%"=="0" (
    where docker >nul 2>&1
    if not errorlevel 1 (
        powershell -NoProfile -Command "try { (New-Object Net.Sockets.TcpClient).Connect('127.0.0.1',5432); Write-Host '  [WARN]  Postgres port 5432 still open' } catch { Write-Host '          Postgres : down' }"
    )
)

echo.
echo  ======================================
echo    4XBO Portal stopped
echo  ======================================
echo.
echo   To restart:  start.bat
echo.

endlocal
exit /b 0
