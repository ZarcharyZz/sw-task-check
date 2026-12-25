@echo off
REM Auto-start for the local task-check system (run at user logon from Startup folder).
REM Ensures Ollama runs in stable CPU mode and the web service is listening.
setlocal
set "APPDIR=D:\sw-task-check"
set "NODE=C:\Users\Administrator\.workbuddy\binaries\node\versions\22.23.4-6\node.exe"
if not exist "%NODE%" set "NODE=node"

cd /d "%APPDIR%"

REM 1) Verify web service; start if absent.
curl -s -o nul --max-time 3 http://127.0.0.1:8088/ >nul 2>&1
if errorlevel 1 start "" /MIN "%NODE%" "%APPDIR%\app\server.js"

REM 2) Verify Ollama generate works (GPU tray mode returns "exit status 5").
curl -s --max-time 8 http://127.0.0.1:11434/api/generate -H "Content-Type: application/json" -d "{\"model\":\"qwen3.5:4b\",\"prompt\":\"OK\",\"stream\":false}" | findstr /C:"\"response\"" >nul 2>&1
if errorlevel 1 (
  taskkill /F /IM ollama.exe >nul 2>&1
  set "CUDA_VISIBLE_DEVICES="
  set "OLLAMA_HOST=127.0.0.1:11434"
  set "OLLAMA_MAX_LOADED_MODELS=1"
  set "OLLAMA_NUM_PARALLEL=1"
  start "" /MIN "%LOCALAPPDATA%\Programs\Ollama\ollama.exe" serve
)
endlocal
