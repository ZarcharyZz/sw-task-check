@echo off
REM Stable CPU-mode Ollama launcher for the local task-check system.
REM GPU (CUDA/Vulkan) driver on this machine returns "exit status 5" on model load,
REM so we force CPU to keep local model inference working reliably.
setlocal
set "CUDA_VISIBLE_DEVICES="
set "OLLAMA_HOST=127.0.0.1:11434"
set "OLLAMA_MAX_LOADED_MODELS=1"
set "OLLAMA_NUM_PARALLEL=1"
start "" /B "%LOCALAPPDATA%\Programs\Ollama\ollama.exe" serve
endlocal
