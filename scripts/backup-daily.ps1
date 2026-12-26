$ErrorActionPreference = 'Stop'

# Daily local plaintext backup (D drive, no encryption). Keep last 30 days.
$sourceRoot = 'D:\sw-task-check'
$backupRoot = 'D:\sw-task-check-backup'
$stamp = Get-Date -Format 'yyyyMMdd'
$destination = Join-Path $backupRoot $stamp
$logFile = Join-Path $backupRoot 'backup.log'

if (-not (Test-Path 'D:\')) {
    throw 'D drive is not available.'
}

New-Item -ItemType Directory -Path $destination -Force | Out-Null

$rcOutput = & robocopy $sourceRoot $destination /E /COPY:DAT /R:1 /W:1 /NFL /NDL /NJH /NJS /NP /XD $backupRoot 2>&1
$rcCode = $LASTEXITCODE
if ($rcCode -ge 8) {
    $msg = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') FAILED robocopy code $rcCode"
    $msg | Out-File -FilePath $logFile -Append -Encoding utf8
    ($rcOutput | Out-String) | Out-File -FilePath (Join-Path $backupRoot 'robocopy-error.log') -Encoding utf8
    throw $msg
}

$cutoff = (Get-Date).AddDays(-30)
Get-ChildItem -Path $backupRoot -Directory | Where-Object {
    $_.Name -match '^\d{8}$' -and $_.LastWriteTime -lt $cutoff
} | ForEach-Object { Remove-Item -Path $_.FullName -Recurse -Force -Confirm:$false }

$manifest = @"
Backup created: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
Source: $sourceRoot
Destination: $destination
Encryption: none (local plaintext backup)
Retention: 30 days
"@
$manifest | Out-File -FilePath (Join-Path $destination 'BACKUP_MANIFEST.txt') -Encoding utf8
"$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') OK $destination" | Out-File -FilePath $logFile -Append -Encoding utf8
Write-Output "Daily backup completed: $destination"
