@echo off
rem Aurora Christmas Tree - one-click launcher for Windows.
rem Starts the local server, then opens the app in Chrome (or the default browser).
rem The app cannot be opened by double-clicking index.html: browsers do not let a page
rem load its scripts from a local file, and the camera only works on a local server.
setlocal
cd /d "%~dp0"
title Aurora Christmas Tree - local server

where node >nul 2>nul
if errorlevel 1 (
    echo Node.js was not found on this computer.
    echo Install it from https://nodejs.org/ and double-click this file again.
    pause
    exit /b 1
)

rem The server is already running: just open the browser.
netstat -ano | findstr /r /c:":5173 .*LISTENING" >nul
if not errorlevel 1 (
    start "" powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "scripts\open-when-ready.ps1"
    exit /b 0
)

if not exist "node_modules\vite\bin\vite.js" (
    echo Installing dependencies. This only happens the first time...
    call npm install
    if errorlevel 1 (
        echo.
        echo npm install failed. Check the network connection and try again.
        pause
        exit /b 1
    )
)
if not exist "public\models\hand_landmarker.task" (
    echo Downloading the hand tracking model...
    call npm run assets
)

rem A small helper waits until the server answers, then opens the browser.
start "" powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "scripts\open-when-ready.ps1"

echo.
echo   Local server: http://127.0.0.1:5173/
echo   Keep this window open while using the app. Press Ctrl+C to stop.
echo.
call npm run dev
pause
