$ErrorActionPreference = 'Stop'

$sourceRoot = 'D:\sw-task-check'
$backupRoot = 'H:\Backup\sw-task-check'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$destination = Join-Path $backupRoot $stamp

if (-not (Test-Path 'H:\')) {
    throw 'H drive is not available.'
}

New-Item -ItemType Directory -Path $destination -Force | Out-Null

$robocopyArgs = @('/E', '/COPY:DAT', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP')
$targets = @(
    @{ Source = (Join-Path $sourceRoot 'data'); Target = (Join-Path $destination 'data') },
    @{ Source = (Join-Path $sourceRoot 'uploads'); Target = (Join-Path $destination 'uploads') },
    @{ Source = (Join-Path $sourceRoot 'logs'); Target = (Join-Path $destination 'logs') }
)

foreach ($item in $targets) {
    if (Test-Path $item.Source) {
        & robocopy $item.Source $item.Target @robocopyArgs | Out-Null
        if ($LASTEXITCODE -ge 8) {
            throw "Robocopy failed for $($item.Source), code $LASTEXITCODE"
        }
    }
}

$manifest = @"
Backup created: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
Source: $sourceRoot
Destination: $destination
Contents: data (including audit HMAC key), uploads, logs (including append-only audit chain and anchors)
"@
$manifest | Out-File -FilePath (Join-Path $destination 'BACKUP_MANIFEST.txt') -Encoding utf8

Write-Output "Backup completed: $destination"
