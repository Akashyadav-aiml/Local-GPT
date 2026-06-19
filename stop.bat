@echo off
setlocal enableextensions
title Ollama Chat  -  Stop
cd /d "%~dp0"

echo Stopping Ollama Chat (anything listening on port 3000)...
echo.

set "killed="
for /f "tokens=5" %%P in ('netstat -ano ^| findstr ":3000 " ^| findstr LISTENING') do (
    echo  - stopping process id %%P
    taskkill /PID %%P /T /F >nul 2>nul
    set "killed=1"
)

if defined killed (
    echo.
    echo Ollama Chat stopped.
) else (
    echo No running server was found on port 3000.
)

echo.
echo This window closes in a few seconds...
timeout /t 3 /nobreak >nul
endlocal
