$ErrorActionPreference = 'Stop'

$taskName = 'SW-TaskCheck-MonthlyBackup'
$scriptPath = 'D:\sw-task-check\scripts\backup-core.ps1'

if (-not (Test-Path $scriptPath)) {
    throw "Backup script not found: $scriptPath"
}

$command = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$scriptPath`""

& schtasks.exe /Create /SC MONTHLY /D 1 /TN $taskName /TR $command /ST 02:00 /F | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "Failed to register scheduled task, exit code $LASTEXITCODE"
}

Write-Output "Scheduled task registered: $taskName (monthly day 1 at 02:00)"
