@echo off
chcp 65001 >nul
setlocal
set BIN=%~dp0cloudflared.exe
set URL=http://127.0.0.1:8088

if not exist "%BIN%" (
  echo Downloading cloudflared.exe ...
  curl -L --fail -o "%BIN%" https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe
  if errorlevel 1 (
    echo Download failed. Check network or download manually from:
    echo https://github.com/cloudflare/cloudflared/releases/latest
    pause
    exit /b 1
  )
)

echo.
echo WARNING: Quick Tunnel exposes the service on the public Internet.
echo Confirm all accounts have changed their initial passwords before sharing.
echo Stop with Ctrl+C when finished.
echo.
"%BIN%" tunnel --url %URL%
