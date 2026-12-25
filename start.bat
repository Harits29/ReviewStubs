@echo off
title ReviewStubs Server
echo Starting ReviewStubs...
start "" http://127.0.0.1:4444/
where py >nul 2>nul
if %errorlevel%==0 (
  py -3 "%~dp0server.py"
) else (
  python "%~dp0server.py"
)
if errorlevel 1 pause
