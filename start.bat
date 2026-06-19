@echo off
setlocal enableextensions
title Ollama Chat
cd /d "%~dp0"

echo ===============================================
echo            Ollama Chat  -  Launcher
echo ===============================================
echo.

REM --- Require Node.js ---
where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js was not found on your PATH.
    echo         Install Node.js 22.5 or newer from https://nodejs.org
    echo.
    pause
    exit /b 1
)

REM --- Install dependencies on first run ---
if not exist "node_modules\" (
    echo [setup] Installing dependencies. This happens once and may take a few minutes...
    call npm install
    if errorlevel 1 (
        echo [ERROR] "npm install" failed. See the messages above.
        echo.
        pause
        exit /b 1
    )
    echo.
)

REM --- Heads-up if the Ollama daemon isn't reachable ---
curl -s -m 2 -o nul http://localhost:11434/api/tags
if errorlevel 1 (
    echo [warning] Ollama is not responding on http://localhost:11434
    echo           Open another terminal and run:   ollama serve
    echo           Then pull a model, for example:  ollama pull llama3.2:3b
    echo.
)

echo Starting the app at http://localhost:3000
echo A browser tab opens automatically once it is ready.
echo Keep this window open while you use the app.
echo To stop: close this window, press Ctrl+C, or run stop.bat
echo.

REM --- Open the browser ~5s after the server starts (in a side window) ---
start "Ollama Chat (opening browser)" /min cmd /c "ping -n 6 127.0.0.1 >nul & explorer http://localhost:3000"

REM --- Run the server in this window (blocks until stopped) ---
call npm run dev

endlocal
