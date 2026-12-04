@echo off
setlocal
title Madden 27 to Madden 26 Roster Converter
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Node.js 22.18 or newer is required but was not found.
  echo  Install it from https://nodejs.org and run this file again.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo Installing dependencies - first run only...
  call npm install
  if errorlevel 1 goto :fail
)

if not exist "dist\server.js" (
  echo Building converter - first run only...
  call npm run build
  if errorlevel 1 goto :fail
)

echo.
echo  Starting converter at http://localhost:3456
echo  Leave this window open while you use it. Close it to stop.
echo.

start "" cmd /c "timeout /t 2 /nobreak >nul && start http://localhost:3456"
call npm start

echo.
echo  The converter has stopped.
pause
exit /b 0

:fail
echo.
echo  Setup failed. See the messages above.
pause
exit /b 1
