# GCS 운용 서버를 윈도우 로그온 때 자동으로 띄우도록 등록한다 (작업 스케줄러, 관리자 권한 불필요).
#   powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1            실기체·SITL
#   powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Sim       내장 시뮬레이션 기체 포함
#   powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Remove    등록 해제 (돌고 있으면 멈춘다)
# 기록: D:\gcs-twin-data\logs\gcs.log (TWIN_DATA_DIR 을 따른다). 먼저 npm run build 를 해 둔다.
param([switch]$Sim, [switch]$Remove, [string]$BindHost = '127.0.0.1', [int]$Port = 5173)
$name = 'GCS-Twin'
$root = Split-Path -Parent $PSScriptRoot
$existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if ($existing) {
  Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $name -Confirm:$false
}
if ($Remove) { Write-Output "등록 해제: $name"; exit 0 }
if (-not (Test-Path (Join-Path $root 'dist\index.html'))) { Write-Error 'dist 가 없습니다. 먼저 npm run build'; exit 1 }
$node = (Get-Command node).Source
$data = if ($env:TWIN_DATA_DIR) { $env:TWIN_DATA_DIR } else { 'D:\gcs-twin-data' }
$log = Join-Path $data 'logs\gcs.log'
$envs = "`$env:GCS_LOG_FILE='$log'; `$env:HOST='$BindHost'; `$env:PORT='$Port';"
# 시뮬레이션 기체 위치·대수는 지금 셸의 값을 그대로 옮겨 적는다
foreach ($k in 'GCS_SIM_LAT', 'GCS_SIM_LON', 'GCS_SIM_ALT', 'GCS_SIM_COUNT', 'GCS_SIM_TYPES') {
  $v = [Environment]::GetEnvironmentVariable($k)
  if ($Sim -and $v) { $envs += " `$env:$k='$v';" }
}
$simArg = if ($Sim) { ' --sim' } else { '' }
$cmd = "$envs & '$node' scripts\serve.mjs$simArg"
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -Command `"$cmd`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Description 'GCS 운용 서버 (화면 + 기체 링크 + 디지털 트윈 자료)' | Out-Null
Start-ScheduledTask -TaskName $name
Write-Output "등록하고 시작함: $name  (http://localhost:$Port/ , 기록 $log)"
