@echo off
rem Throwaway: run the Tauri build inside the MSVC developer environment so the
rem MSVC link.exe comes before Git's coreutils link.exe on PATH.
call "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul || exit /b 1
cd /d "%~dp0"
npm run build
