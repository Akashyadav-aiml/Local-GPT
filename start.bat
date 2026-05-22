@echo off
setlocal EnableDelayedExpansion
title 4XBO Portal Launcher

rem ============================================================
rem  4XBO Portal launcher
rem
rem  Brings up the full local stack:
rem    1. Postgres   -- Docker container `wa-postgres` (postgres:14 UTF8)
rem    2. Backend    -- PM2-managed `whatsapp-sync`   (NODE_ENV=development)
rem    3. Frontend   -- PM2-managed `portal-frontend` (next dev -p 3000)
rem
rem  Both PM2 apps are declared in ecosystem.config.cjs. We always pass
rem  --env development locally so cookies stay SameSite=Lax (plain HTTP);
rem  in prod the env block flips to NODE_ENV=production and cookies switch
rem  to SameSite=None;Secure (requires TLS). See CLAUDE.md "Gotchas".
rem
rem  Falls back to detached `npm run dev` windows if PM2 isn't installed.
rem
rem  Usage:
rem    start.bat                 full bring-up (default)
rem    start.bat stop            stop frontend + backend + postgres
rem    start.bat restart         pm2 restart both apps (re-reads env)
rem    start.bat logs            tail PM2 logs (both apps)
rem    start.bat logs backend    tail just whatsapp-sync
rem    start.bat logs frontend   tail just portal-frontend
rem    start.bat status          report state of all layers
rem ============================================================

set "ROOT=%~dp0"
set "BACKEND=%ROOT%backend"
set "FRONTEND=%ROOT%frontend"
set "BRAND=#9A8678"
set "BACKEND_PORT=4000"
set "FRONTEND_PORT=3000"
set "PG_CONTAINER=wa-postgres"
set "PG_PASSWORD=Admin12345678"
set "PG_DB=wa"
set "PM2_BACKEND=whatsapp-sync"
set "PM2_FRONTEND=portal-frontend"

set "ACTION=%~1"
if /I "%ACTION%"=="stop"     goto :Stop
if /I "%ACTION%"=="restart"  goto :Restart
if /I "%ACTION%"=="logs"     goto :Logs
if /I "%ACTION%"=="status"   goto :Status

echo ======================================
echo   4XBO Portal  -  Theme %BRAND%
echo ======================================
echo Root: %ROOT%
echo.

rem ---------- Prereqs ----------
where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js not found in PATH. Install Node 20.x first.
    pause & exit /b 1
)
where docker >nul 2>&1
if errorlevel 1 (
    echo [WARN] Docker not found in PATH. Postgres auto-start will be skipped.
    echo        Either install Docker Desktop or run Postgres yourself.
    set "NO_DOCKER=1"
) else (
    rem CLI on PATH but daemon may be stopped. Probe it.
    docker info >nul 2>&1
    if errorlevel 1 (
        echo [WARN] Docker CLI found but daemon not running. Skipping container auto-start.
        echo        Start Docker Desktop OR run native Postgres on :5432 yourself.
        set "NO_DOCKER=1"
    )
)
where pm2 >nul 2>&1
if errorlevel 1 (
    echo [WARN] PM2 not in PATH. Backend + frontend will run in new windows.
    echo        Install for prod-parity + survives shell exit: npm install -g pm2
    set "NO_PM2=1"
)

rem ---------- Env files ----------
if not exist "%BACKEND%\.env" (
    echo [WARN] backend\.env missing.
    if exist "%BACKEND%\.env.example" (
        copy /Y "%BACKEND%\.env.example" "%BACKEND%\.env" >nul
        echo        Created backend\.env from .env.example - edit secrets now.
    )
)
if not exist "%FRONTEND%\.env.local" (
    echo [WARN] frontend\.env.local missing.
    if exist "%FRONTEND%\.env.example" (
        copy /Y "%FRONTEND%\.env.example" "%FRONTEND%\.env.local" >nul
        echo        Created frontend\.env.local from .env.example.
    )
)

rem ---------- Validate critical secrets ----------
call :CheckEnvVar "%BACKEND%\.env" AUTH_PEPPER
call :CheckEnvVar "%BACKEND%\.env" BOOTSTRAP_ADMIN_PASSWORD
call :CheckEnvVar "%BACKEND%\.env" DATABASE_URL

rem ---------- Port pre-check ----------
call :CheckPort %BACKEND_PORT% Backend
call :CheckPort %FRONTEND_PORT% Frontend

rem ---------- Postgres (Docker) ----------
if defined NO_DOCKER goto :SkipPostgres

echo Ensuring Postgres container ^(%PG_CONTAINER%^)...
docker ps -a --format "{{.Names}}" | findstr /B /L "%PG_CONTAINER%" >nul
if errorlevel 1 (
    echo        Creating new container postgres:14 ^(UTF8^)...
    docker run -d --name %PG_CONTAINER% -p 5432:5432 ^
        -e POSTGRES_PASSWORD=%PG_PASSWORD% ^
        -e POSTGRES_DB=%PG_DB% ^
        -e POSTGRES_INITDB_ARGS="--encoding=UTF8 --lc-collate=C --lc-ctype=C" ^
        postgres:14 >nul
    if errorlevel 1 (
        echo [ERROR] Failed to create Postgres container. Is Docker Desktop running?
        pause & exit /b 1
    )
) else (
    docker ps --format "{{.Names}}" | findstr /B /L "%PG_CONTAINER%" >nul
    if errorlevel 1 (
        echo        Starting stopped container...
        docker start %PG_CONTAINER% >nul
    ) else (
        echo        Container already running.
    )
)
echo Waiting for Postgres to accept connections...
set /a PG_TRIES=0
:PgWait
set /a PG_TRIES+=1
docker exec %PG_CONTAINER% pg_isready -U postgres -d %PG_DB% >nul 2>&1
if not errorlevel 1 goto :PgReady
if %PG_TRIES% GEQ 20 (
    echo [ERROR] Postgres did not become ready in time. Check `docker logs %PG_CONTAINER%`.
    pause & exit /b 1
)
timeout /t 1 /nobreak >nul
goto :PgWait
:PgReady
echo        Postgres ready.
goto :PostgresDone

:SkipPostgres
echo Skipping Postgres auto-start. Probing TCP 5432...
powershell -NoProfile -Command "try { (New-Object Net.Sockets.TcpClient).Connect('localhost',5432); 'OK' } catch { Write-Host '[ERROR] Postgres NOT reachable on 5432 - backend will crash on boot' }"

:PostgresDone

rem ---------- Pre-pair detection ----------
if exist "%BACKEND%\auth" (
    powershell -NoProfile -Command "$n = (Get-ChildItem '%BACKEND%\auth' -Directory -ErrorAction SilentlyContinue ^| Where-Object { Test-Path (Join-Path $_.FullName 'creds.json') }).Count; if ($n -gt 0) { Write-Host \"       Detected $n paired WhatsApp session(s) - Phase 4 will auto-resume.\" } else { Write-Host '       No paired sessions yet - admin will need to scan QR after login.' }"
)

rem ---------- Install deps if needed ----------
if not exist "%BACKEND%\node_modules" (
    echo Installing backend deps...
    pushd "%BACKEND%" & call npm install
    if errorlevel 1 ( popd & echo [ERROR] backend npm install failed. & pause & exit /b 1 )
    popd
)
if not exist "%FRONTEND%\node_modules" (
    echo Installing frontend deps...
    pushd "%FRONTEND%" & call npm install
    if errorlevel 1 ( popd & echo [ERROR] frontend npm install failed. & pause & exit /b 1 )
    popd
)

rem ---------- PM2 launch (backend + frontend together) ----------
if defined NO_PM2 goto :StartPlain

echo Starting backend + frontend via PM2 ^(--env development^)...
pushd "%ROOT%"
pm2 describe %PM2_BACKEND% >nul 2>&1
set "BACK_EXISTS=%errorlevel%"
pm2 describe %PM2_FRONTEND% >nul 2>&1
set "FRONT_EXISTS=%errorlevel%"

if "%BACK_EXISTS%"=="0" if "%FRONT_EXISTS%"=="0" (
    pm2 restart %PM2_BACKEND% %PM2_FRONTEND% --update-env >nul
    echo        PM2 restarted both apps ^(env reloaded^).
    goto :PmSave
)

pm2 start ecosystem.config.cjs --env development >nul
if errorlevel 1 (
    popd
    echo [ERROR] PM2 start failed. Falling back to detached npm windows...
    goto :StartPlain
)
echo        PM2 launched %PM2_BACKEND% + %PM2_FRONTEND%.

:PmSave
pm2 save >nul 2>&1
popd
goto :WaitForUp

:StartPlain
echo Starting backend + frontend in new windows ^(no PM2^)...
start "4XBO Backend (dev)"  /D "%BACKEND%"  cmd /k npm run dev
start "4XBO Frontend (dev)" /D "%FRONTEND%" cmd /k npm run dev

:WaitForUp
echo.
echo Waiting for backend ^(:%BACKEND_PORT%^) + frontend ^(:%FRONTEND_PORT%^) to come up...
set /a TRIES=0
:WaitLoop
set /a TRIES+=1
set "BACK_OK=0"
set "FRONT_OK=0"
powershell -NoProfile -Command "try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 http://127.0.0.1:%BACKEND_PORT%/ ^| Out-Null; exit 0 } catch { exit 1 }" >nul 2>&1
if not errorlevel 1 set "BACK_OK=1"
powershell -NoProfile -Command "try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 http://127.0.0.1:%FRONTEND_PORT%/ ^| Out-Null; exit 0 } catch { exit 1 }" >nul 2>&1
if not errorlevel 1 set "FRONT_OK=1"
if "%BACK_OK%"=="1" if "%FRONT_OK%"=="1" goto :Ready
if %TRIES% GEQ 60 goto :ReadyTimeout
timeout /t 1 /nobreak >nul
goto :WaitLoop

:ReadyTimeout
echo [WARN] Timed out waiting. Backend=%BACK_OK% Frontend=%FRONT_OK%
echo        Inspect logs:  start.bat logs   ^|   start.bat status

:Ready
echo        Backend=%BACK_OK%  Frontend=%FRONT_OK%
echo Opening portal in browser...
start "" "http://localhost:%FRONTEND_PORT%"

echo.
echo ======================================
echo Portal up.
echo ======================================
echo  - Login:           admin / value of BOOTSTRAP_ADMIN_PASSWORD in backend\.env
echo  - Portal:          http://localhost:%FRONTEND_PORT%
echo  - System health:   http://localhost:%FRONTEND_PORT%/admin/system-health
echo  - WhatsApp status: http://localhost:%FRONTEND_PORT%/admin/whatsapp-status
echo.
echo Useful commands:
echo  - Tail logs ^(both^):         start.bat logs
echo  - Tail backend logs only:   start.bat logs backend
echo  - Tail frontend logs only:  start.bat logs frontend
echo  - Restart both PM2 apps:    start.bat restart
echo  - State of all layers:      start.bat status
echo  - Stop everything:          start.bat stop
echo  - 24x7 acceptance harness:  pwsh scripts\verify-24x7.ps1
echo  - Per-message DEBUG logs:   set LOG_LEVEL=debug in backend\.env then start.bat restart
echo.
echo 24x7 sync notes:
echo  - Backend persists messages 24x7 via Baileys; frontend lifecycle does
echo    not affect inbound recording.
echo  - Media eagerly downloaded under backend\media\^<yyyy-MM^>\ so files
echo    survive Baileys' ~14-day URL TTL.
echo  - PM2 always launched here with --env development so cookies stay HTTP-
echo    compatible. Prod hosts behind TLS run plain `pm2 start ecosystem.config.cjs`.
echo.
pause
endlocal
exit /b 0


rem ============================================================
rem  Subcommands
rem ============================================================

:Stop
echo Stopping 4XBO Portal stack...
where pm2 >nul 2>&1
if not errorlevel 1 (
    pm2 stop %PM2_FRONTEND% >nul 2>&1
    pm2 stop %PM2_BACKEND%  >nul 2>&1
    echo        PM2 %PM2_FRONTEND% + %PM2_BACKEND% stopped.
)
rem Kill any detached `next dev` / backend `node` left over from the fallback path.
powershell -NoProfile -Command "Get-Process node -ErrorAction SilentlyContinue ^| ForEach-Object { $cmd = (Get-CimInstance Win32_Process -Filter ('ProcessId=' + $_.Id)).CommandLine; if ($cmd -match 'Whatapp demo integration' -and $cmd -notmatch 'pm2') { Stop-Process -Id $_.Id -Force; Write-Host ('       Killed pid=' + $_.Id) } }"
where docker >nul 2>&1
if not errorlevel 1 (
    docker stop %PG_CONTAINER% >nul 2>&1
    echo        Postgres container stopped ^(data preserved^).
)
echo Done.
endlocal
exit /b 0

:Restart
where pm2 >nul 2>&1
if errorlevel 1 (
    echo [ERROR] PM2 not installed; cannot restart. Use `start.bat stop` then `start.bat`.
    endlocal & exit /b 1
)
echo Restarting PM2 apps ^(env reloaded^)...
pm2 restart %PM2_BACKEND% %PM2_FRONTEND% --update-env
endlocal
exit /b 0

:Logs
where pm2 >nul 2>&1
if errorlevel 1 (
    echo [ERROR] PM2 not installed; logs not centrally captured.
    echo         If running via npm run dev, check the backend/frontend windows.
    endlocal & exit /b 1
)
set "WHICH=%~2"
if /I "%WHICH%"=="backend"  ( pm2 logs %PM2_BACKEND%  & endlocal & exit /b 0 )
if /I "%WHICH%"=="frontend" ( pm2 logs %PM2_FRONTEND% & endlocal & exit /b 0 )
pm2 logs %PM2_BACKEND% %PM2_FRONTEND%
endlocal
exit /b 0

:Status
echo ======================================
echo   4XBO Portal Status
echo ======================================
where docker >nul 2>&1
if not errorlevel 1 (
    echo Docker container ^(%PG_CONTAINER%^):
    docker ps -a --filter "name=%PG_CONTAINER%" --format "  name={{.Names}}  status={{.Status}}  ports={{.Ports}}"
)
where pm2 >nul 2>&1
if not errorlevel 1 (
    echo.
    echo PM2 processes:
    pm2 list 2>&1 | findstr /R "%PM2_BACKEND% %PM2_FRONTEND% online stopped errored"
)
echo.
echo HTTP probes:
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 http://127.0.0.1:%BACKEND_PORT%/; Write-Host ('  backend  :' + $r.StatusCode) } catch { Write-Host '  backend  :DOWN' }"
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 http://127.0.0.1:%FRONTEND_PORT%/; Write-Host ('  frontend :' + $r.StatusCode) } catch { Write-Host '  frontend :DOWN' }"
endlocal
exit /b 0


rem ============================================================
rem  Helpers
rem ============================================================

:CheckPort
netstat -ano -p tcp | findstr ":%~1 " | findstr LISTENING >nul
if not errorlevel 1 (
    echo [WARN] Port %~1 ^(%~2^) already in use. Existing process will be reused or block fresh start.
)
exit /b 0

:CheckEnvVar
rem  Usage: call :CheckEnvVar <env-file> <VAR_NAME>
rem  Warns if file missing OR variable absent / empty. Never prints the value.
set "EnvFile=%~1"
set "EnvVar=%~2"
if not exist "%EnvFile%" goto :CheckEnvVarEnd
findstr /R "^%EnvVar%=..*" "%EnvFile%" >nul 2>&1
if errorlevel 1 (
    echo [WARN] %EnvVar% is empty or missing in %EnvFile% - backend auth/bootstrap will not work.
)
:CheckEnvVarEnd
exit /b 0
