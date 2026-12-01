# 夜の自動作業のタスク（\AgentPWA\night-work）を登録する。毎日 0:30 に、本番の AgentPWA-hub の run-night.mjs を動かす。
# 止めるときは、タスクを無効にするか（schtasks /Change /TN "\AgentPWA\night-work" /DISABLE）、~/.agentpwa/nightly/PAUSED.txt を置く。
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\nightly\install-task.ps1 [-At 00:30] [-Unregister]
param(
  [string]$At = '00:30',
  [string]$HubTree = (Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) ''),
  [string]$NodeExe = 'C:\Program Files\nodejs\node.exe',
  [switch]$Unregister
)
$ErrorActionPreference = 'Stop'
$name = 'night-work'
$path = '\AgentPWA\'
if ($Unregister) {
  Unregister-ScheduledTask -TaskPath $path -TaskName $name -Confirm:$false
  "削除した: $path$name"
  exit 0
}
$script = Join-Path $HubTree 'scripts\nightly\run-night.mjs'
if (-not (Test-Path $script)) { throw "run-night.mjs が無い: $script" }
if (-not (Test-Path $NodeExe)) { $NodeExe = (Get-Command node.exe).Source }
$log = Join-Path $env:USERPROFILE '.agentpwa\nightly\task.log'
New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null
# 画面を出さずに動かし、標準出力は task.log に足す
$arg = "/d /s /c `"`"$NodeExe`" `"$script`" >> `"$log`" 2>&1`""
$action = New-ScheduledTaskAction -Execute $env:ComSpec -Argument $arg -WorkingDirectory $HubTree
$trigger = New-ScheduledTaskTrigger -Daily -At $At
# PC が止まっていて時刻を過ぎたら、起きたときに動かす。電源につながっていなくても動かす。最長 9 時間
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 9) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskPath $path -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
"登録した: $path$name（毎日 $At、$script）"
