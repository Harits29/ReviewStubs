@echo off
title ReviewStubs Server
echo Starting ReviewStubs...
start "" http://127.0.0.1:4444/
"C:\Users\harits\AppData\Roaming\uv\python\cpython-3.12.11-windows-x86_64-none\python.EXE" "%~dp0server.py"
