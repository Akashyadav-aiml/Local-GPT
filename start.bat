@echo off
setlocal EnableDelayedExpansion
title 4XBO Portal - Start

rem ============================================================
rem  start.bat  -  Bring up the full 4XBO Portal local stack
rem
rem  Layers started (in order):
rem    1. Postgres  - Docker container "wa-postgres" (postgres:14, UTF8)
rem    2. Backend   - PM2 "whatsapp-backend"   (node server.js)
rem    3. Frontend  - PM2 "portal-frontend"    (next dev -p 3000)
rem
rem  Falls back to detached cmd windows if PM2 is not installed.
rem
rem  Extra subcommands:
rem    start.bat restart          PM2 restart both apps
rem    start.bat logs [be|fe]     tail PM2 logs
rem    start.bat status           report state of all layers
rem
rem  To stop everything, run:  stop.bat
rem ============================================================

rem ------------ Configuration ------------
set "ROOT=%~dp0"
set "BACKEND=%ROOT%backend"
set "FRONTEND=%ROOT%frontend"
set "BACKEND_PORT=4000"
set "FRONTEND_PORT=3000"
set "PG_CONTAINER=wa-postgres"
set "PG_PASSWORD=Admin12345678"
set "PG_DB=wa"
set "PM2_BACKEND=whatsapp-backend"
set "PM2_FRONTEND=portal-frontend"

rem ------------ Sub-command routing ------------
set "ACTION=%~1"
if /I "%ACTION%"=="restart" goto :Restart
if /I "%ACTION%"=="logs"    goto :Logs
if /I "%ACTION%"=="status"  goto :Status

rem ============================================================
echo.
echo  ======================================
echo    4XBO Portal  -  Starting
echo  ======================================
echo.
echo  Root: %ROOT%
echo.

rem ------------ 1. Prerequisites ------------
where node >nul 2>&1
if errorlevel 1 (
    echo  [ERROR] Node.js not found in PATH. Install Node 20.x first.
    pause & exit /b 1
)
for /f "tokens=*" %%v in ('node -v') do echo  Node: %%v

where docker >nul 2>&1
if errorlevel 1 (
    echo  [WARN]  Docker not found - Postgres auto-start skipped.
    echo          Run Postgres yourself on :5432.
    set "NO_DOCKER=1"
) else (
    docker info >nul 2>&1
    if errorlevel 1 (
        echo  [WARN]  Docker CLI found but daemon not running - skipping container start.
        set "NO_DOCKER=1"
    )
)

where pm2 >nul 2>&1
if errorlevel 1 (
    echo  [WARN]  PM2 not found - will use detached cmd windows instead.
    echo          Install for resilience: npm install -g pm2
    set "NO_PM2=1"
)

echo.

rem ------------ 2. Seed env files if missing ------------
if not exist "%BACKEND%\.env" (
    if exist "%BACKEND%\.env.example" (
        copy /Y "%BACKEND%\.env.example" "%BACKEND%\.env" >nul
        echo  [ENV]   Created backend\.env from .env.example - edit secrets before first real use.
    ) else (
        echo  [WARN]  backend\.env missing and no .env.example found.
    )
)
if not exist "%FRONTEND%\.env.local" (
    if exist "%FRONTEND%\.env.example" (
        copy /Y "%FRONTEND%\.env.example" "%FRONTEND%\.env.local" >nul
        echo  [ENV]   Created frontend\.env.local from .env.example.
    ) else (
        echo  [WARN]  frontend\.env.local missing and no .env.example found.
    )
)

rem ------------ 3. Validate critical backend secrets ------------
call :CheckEnvVar "%BACKEND%\.env" AUTH_PEPPER
call :CheckEnvVar "%BACKEND%\.env" BOOTSTRAP_ADMIN_PASSWORD
call :CheckEnvVar "%BACKEND%\.env" DATABASE_URL

rem ------------ 4. Port pre-check ------------
call :CheckPort %BACKEND_PORT% Backend
call :CheckPort %FRONTEND_PORT% Frontend

rem ------------ 5. Postgres (Docker) ------------
if defined NO_DOCKER goto :SkipPostgres

echo  [PG]    Ensuring Postgres container ^(%PG_CONTAINER%^)...
docker ps -a --format "{{.Names}}" | findstr /B /L "%PG_CONTAINER%" >nul
if errorlevel 1 (
    echo          Creating new container postgres:14 ^(UTF8^)...
    docker run -d --name %PG_CONTAINER% -p 5432:5432 ^
        -e POSTGRES_PASSWORD=%PG_PASSWORD% ^
        -e POSTGRES_DB=%PG_DB% ^
        -e POSTGRES_INITDB_ARGS="--encoding=UTF8 --lc-collate=C --lc-ctype=C" ^
        postgres:14 >nul
    if errorlevel 1 (
        echo  [ERROR] Failed to create Postgres container.
        pause & exit /b 1
    )
) else (
    docker ps --format "{{.Names}}" | findstr /B /L "%PG_CONTAINER%" >nul
    if errorlevel 1 (
        echo          Starting stopped container...
        docker start %PG_CONTAINER% >nul
    ) else (
        echo          Already running.
    )
)

echo          Waiting for Postgres to accept connections...
set /a PG_TRIES=0
:PgWait
set /a PG_TRIES+=1
docker exec %PG_CONTAINER% pg_isready -U postgres -d %PG_DB% >nul 2>&1
if not errorlevel 1 goto :PgReady
if %PG_TRIES% GEQ 20 (
    echo  [ERROR] Postgres did not become ready in time.
    echo          Check: docker logs %PG_CONTAINER%
    pause & exit /b 1
)
timeout /t 1 /nobreak >nul
goto :PgWait
:PgReady
echo          Postgres ready.
goto :PostgresDone

:SkipPostgres
echo  [PG]    Skipping auto-start. Probing TCP 5432...
powershell -NoProfile -Command "try { (New-Object Net.Sockets.TcpClient).Connect('localhost',5432); Write-Host '          Postgres reachable.' } catch { Write-Host '  [ERROR] Postgres NOT reachable on 5432 - backend will crash.' }"

:PostgresDone
echo.

rem ------------ 6. Paired session detection ------------
if exist "%BACKEND%\auth" (
    powershell -NoProfile -Command "$n = (Get-ChildItem '%BACKEND%\auth' -Directory -EA SilentlyContinue | Where-Object { Test-Path (Join-Path $_.FullName 'creds.json') }).Count; if ($n -gt 0) { Write-Host \"  [WA]    $n paired session(s) detected - will auto-resume.\" } else { Write-Host '  [WA]    No paired sessions - admin must scan QR after login.' }"
)

rem ------------ 7. Install dependencies if needed ------------
if not exist "%BACKEND%\node_modules" (
    echo  [DEPS]  Installing backend dependencies...
    pushd "%BACKEND%" & call npm install
    if errorlevel 1 ( popd & echo  [ERROR] backend npm install failed. & pause & exit /b 1 )
    popd
)
if not exist "%FRONTEND%\node_modules" (
    echo  [DEPS]  Installing frontend dependencies...
    pushd "%FRONTEND%" & call npm install
    if errorlevel 1 ( popd & echo  [ERROR] frontend npm install failed. & pause & exit /b 1 )
    popd
)

echo.

rem ------------ 8. Launch backend + frontend ------------
if defined NO_PM2 goto :StartPlain

echo  [PM2]   Starting via PM2 ^(ecosystem.config.cjs^)...
pushd "%ROOT%"

rem If both apps already exist in PM2, restart them; otherwise cold-start.
pm2 describe %PM2_BACKEND% >nul 2>&1
set "BACK_EXISTS=%errorlevel%"
pm2 describe %PM2_FRONTEND% >nul 2>&1
set "FRONT_EXISTS=%errorlevel%"

if "%BACK_EXISTS%"=="0" if "%FRONT_EXISTS%"=="0" (
    pm2 restart %PM2_BACKEND% %PM2_FRONTEND% --update-env >nul
    echo          Restarted both apps ^(env reloaded^).
    goto :PmSave
)

pm2 start ecosystem.config.cjs --env development >nul
if errorlevel 1 (
    popd
    echo  [WARN]  PM2 start failed - falling back to detached windows.
    goto :StartPlain
)
echo          Launched %PM2_BACKEND% + %PM2_FRONTEND%.

:PmSave
pm2 save >nul 2>&1
popd
goto :WaitForUp

:StartPlain
echo  [DEV]   Starting in new cmd windows ^(no PM2^)...
start "4XBO Backend"  /D "%BACKEND%"  cmd /k "title 4XBO Backend & npm run dev"
start "4XBO Frontend" /D "%FRONTEND%" cmd /k "title 4XBO Frontend & npm run dev"

rem ------------ 9. Wait for services ------------
:WaitForUp
echo.
echo  Waiting for services to come online...
set /a TRIES=0
:WaitLoop
set /a TRIES+=1
set "BACK_OK=0"
set "FRONT_OK=0"
powershell -NoProfile -Command "try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 http://127.0.0.1:%BACKEND_PORT%/ | Out-Null; exit 0 } catch { exit 1 }" >nul 2>&1
if not errorlevel 1 set "BACK_OK=1"
powershell -NoProfile -Command "try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 http://127.0.0.1:%FRONTEND_PORT%/ | Out-Null; exit 0 } catch { exit 1 }" >nul 2>&1
if not errorlevel 1 set "FRONT_OK=1"
if "%BACK_OK%"=="1" if "%FRONT_OK%"=="1" goto :Ready
if %TRIES% GEQ 60 goto :ReadyTimeout
timeout /t 1 /nobreak >nul
goto :WaitLoop

:ReadyTimeout
echo  [WARN]  Timed out. Backend=%BACK_OK%  Frontend=%FRONT_OK%
echo          Run: start.bat logs   or   start.bat status
goto :Banner

:Ready
echo          Backend: UP   Frontend: UP

rem ------------ 10. Open browser ------------
start "" "http://localhost:%FRONTEND_PORT%"

:Banner
echo.
echo  ======================================
echo    4XBO Portal is running
echo  ======================================
echo.
echo   Portal:    http://localhost:%FRONTEND_PORT%
echo   Backend:   http://localhost:%BACKEND_PORT%
echo   Health:    http://localhost:%FRONTEND_PORT%/admin/system-health
echo   WhatsApp:  http://localhost:%FRONTEND_PORT%/admin/whatsapp-status
echo.
echo   Commands:
echo     start.bat restart        Restart PM2 apps ^(re-reads env^)
echo     start.bat logs           Tail logs ^(both^)
echo     start.bat logs backend   Tail backend only
echo     start.bat logs frontend  Tail frontend only
echo     start.bat status         Show state of all layers
echo     stop.bat                 Stop everything
echo.
pause
endlocal
exit /b 0


rem ============================================================
rem  Sub-commands
rem ============================================================

:Restart
where pm2 >nul 2>&1
if errorlevel 1 (
    echo  [ERROR] PM2 not installed. Run stop.bat then start.bat instead.
    endlocal & exit /b 1
)
echo  Restarting PM2 apps ^(env reloaded^)...
pm2 restart %PM2_BACKEND% %PM2_FRONTEND% --update-env
endlocal
exit /b 0

:Logs
where pm2 >nul 2>&1
if errorlevel 1 (
    echo  [ERROR] PM2 not installed - check the detached cmd windows for logs.
    endlocal & exit /b 1
)
set "WHICH=%~2"
if /I "%WHICH%"=="backend"  ( pm2 logs %PM2_BACKEND%  & endlocal & exit /b 0 )
if /I "%WHICH%"=="be"       ( pm2 logs %PM2_BACKEND%  & endlocal & exit /b 0 )
if /I "%WHICH%"=="frontend" ( pm2 logs %PM2_FRONTEND% & endlocal & exit /b 0 )
if /I "%WHICH%"=="fe"       ( pm2 logs %PM2_FRONTEND% & endlocal & exit /b 0 )
pm2 logs %PM2_BACKEND% %PM2_FRONTEND%
endlocal
exit /b 0

:Status
echo.
echo  ======================================
echo    4XBO Portal  -  Status
echo  ======================================
echo.
where docker >nul 2>&1
if not errorlevel 1 (
    echo  Docker ^(%PG_CONTAINER%^):
    docker ps -a --filter "name=%PG_CONTAINER%" --format "    name={{.Names}}  status={{.Status}}  ports={{.Ports}}"
    echo.
)
where pm2 >nul 2>&1
if not errorlevel 1 (
    echo  PM2 processes:
    pm2 list 2>&1 | findstr /R "%PM2_BACKEND% %PM2_FRONTEND% online stopped errored"
    echo.
)
echo  HTTP probes:
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 http://127.0.0.1:%BACKEND_PORT%/; Write-Host ('    Backend  : ' + $r.StatusCode + ' OK') } catch { Write-Host '    Backend  : DOWN' }"
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 http://127.0.0.1:%FRONTEND_PORT%/; Write-Host ('    Frontend : ' + $r.StatusCode + ' OK') } catch { Write-Host '    Frontend : DOWN' }"
echo.
endlocal
exit /b 0


rem ============================================================
rem  Helpers
rem ============================================================

:CheckPort
netstat -ano -p tcp | findstr ":%~1 " | findstr LISTENING >nul
if not errorlevel 1 (
    echo  [WARN]  Port %~1 ^(%~2^) already in use.
)
exit /b 0

:CheckEnvVar
set "EnvFile=%~1"
set "EnvVar=%~2"
if not exist "%EnvFile%" goto :CheckEnvVarEnd
findstr /R "^%EnvVar%=..*" "%EnvFile%" >nul 2>&1
if errorlevel 1 (
    echo  [WARN]  %EnvVar% is empty/missing in %EnvFile%
)
:CheckEnvVarEnd
exit /b 0
