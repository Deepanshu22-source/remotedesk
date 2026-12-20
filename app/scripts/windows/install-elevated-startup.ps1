#Requires -RunAsAdministrator
param(
  [string]$ExePath = "$env:LOCALAPPDATA\Programs\RemoteDesk\RemoteDesk.exe"
)

if (-not (Test-Path $ExePath)) {
  Write-Error "RemoteDesk.exe not found at: $ExePath. Pass -ExePath '<full path>' if installed elsewhere."
  exit 1
}

$TaskName = "RemoteDeskElevatedAutostart"
$Action = New-ScheduledTaskAction -Execute $ExePath
$Trigger = New-ScheduledTaskTrigger -AtLogOn
$Principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Highest
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Principal $Principal -Settings $Settings -Force | Out-Null
Write-Host "Registered '$TaskName' to launch RemoteDesk elevated at logon ($ExePath)."
