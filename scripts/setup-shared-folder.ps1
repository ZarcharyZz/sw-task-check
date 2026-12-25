# 共享文件夹投递目录建权脚本
# 用法（以管理员身份运行）：
#   powershell -ExecutionPolicy Bypass -File D:\sw-task-check\scripts\setup-shared-folder.ps1
# 作用：把 D:\sw-task-check\shared-inbox 建为 SMB 共享，incoming 可写，其余子目录只读。

param(
  [string]$Root = 'D:\sw-task-check\shared-inbox',
  [string]$ShareName = 'TaskIntake',
  [string]$EveryoneGroup = 'Everyone'
)

$ErrorActionPreference = 'Stop'

function Ensure-Dir([string]$p) { if (-not (Test-Path $p)) { New-Item -ItemType Directory -Path $p -Force | Out-Null } }

$subs = @('incoming','processing','done','rejected','results')
Ensure-Dir $Root
foreach ($s in $subs) { Ensure-Dir (Join-Path $Root $s) }

# 基础 NTFS 权限：清理继承，仅授权 Administrators 完全控制 + Everyone 读取
icacls $Root /inheritance:r /grant:r "Administrators:(OI)(CI)F" "$EveryoneGroup:(OI)(CI)RX" | Out-Null
foreach ($s in @('processing','done','rejected','results')) {
  $p = Join-Path $Root $s
  icacls $p /inheritance:r /grant:r "Administrators:(OI)(CI)F" "$EveryoneGroup:(OI)(CI)RX" | Out-Null
}
# incoming：Everyone 可写（含创建子目录与写入文件），但不给删除他人目录的权限
$incoming = Join-Path $Root 'incoming'
icacls $incoming /inheritance:r /grant:r "Administrators:(OI)(CI)F" "$EveryoneGroup:(OI)(CI)(RX,W,AD)" | Out-Null

# 创建/更新 SMB 共享
$existing = Get-SmbShare -Name $ShareName -ErrorAction SilentlyContinue
if ($existing) {
  Set-SmbShare -Name $ShareName -Path $Root -Force | Out-Null
  Write-Host "已更新共享 $ShareName -> $Root"
} else {
  New-SmbShare -Name $ShareName -Path $Root -FullAccess 'Administrators' -ChangeAccess $EveryoneGroup | Out-Null
  Write-Host "已创建共享 $ShareName -> $Root"
}

Write-Host "目录结构："
Get-ChildItem $Root | Select-Object Name, Mode | Format-Table -AutoSize
Write-Host "完成。同事可通过 \\<本机IP>\$ShareName\incoming 投递文件。"
Write-Host "提示：如需更细粒度权限，把 Everyone 替换为指定 AD 组或本机用户组。"
