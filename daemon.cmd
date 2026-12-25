@echo off
cd /d D:\sw-task-check\app
:loop
rem ---守护 Ollama（本地模型服务）---
netstat -ano | findstr /C:":11434" | findstr /I "LISTENING" >nul 2>&1
if errorlevel 1 (
  start /min "Ollama" "C:\Users\Administrator\AppData\Local\Programs\Ollama\ollama.exe" serve
)
rem ---守护校核平台服务（8088）---
netstat -ano | findstr /C:":8088" | findstr /I "LISTENING" >nul 2>&1
if errorlevel 1 (
  start /min "SWTaskCheck" node server.js
)
timeout /t 30 /nobreak >nul
goto loop
