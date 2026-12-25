@echo off
chcp 65001 >nul
setlocal
set TS="C:\Program Files\Tailscale\tailscale.exe"

if not exist %TS% (
  echo Tailscale not found. Install from https://tailscale.com/download first.
  pause
  exit /b 1
)

%TS% status >nul 2>&1
if errorlevel 1 (
  echo Logging in to Tailscale. Finish authentication in the browser window.
  %TS% login
)

echo.
echo Tailscale status:
%TS% status
echo.
echo This machine's Tailscale IP (use this as LAN login address):
%TS% ip -4
echo.
echo Open on colleague machines: http://<above-ip>:8088
echo Keep this machine powered on and the service running.
pause
