param([switch]$PrivateHost, [string]$ProjectRoot)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $PSScriptRoot 'start-server.ps1'
$startup = [Environment]::GetFolderPath('Startup')
$target = Join-Path $startup 'NovelWriterLAN.cmd'

if ($PrivateHost) {
  if ($ProjectRoot) { $root = (Resolve-Path -LiteralPath $ProjectRoot).Path }
  $privateRoot = Join-Path $root 'data/local-host'
  $source = Join-Path $PSScriptRoot 'start-private-login.ps1'
  $launcher = Join-Path $privateRoot 'start-private-login.ps1'
  $report = & $source -CheckOnly -ProjectRoot $root | ConvertFrom-Json
  if (!$report.localReady) { throw 'Check the active private host before enabling startup.' }
  $saved = Join-Path $privateRoot 'previous-login.cmd.bak'
  if ((Test-Path -LiteralPath $target) -and !(Test-Path -LiteralPath $saved)) {
    [IO.File]::Copy($target, $saved, $false)
    if ((Get-FileHash -LiteralPath $saved).Hash -ne (Get-FileHash -LiteralPath $target).Hash) { throw 'Startup backup verification failed.' }
  }
  $command = "& '" + $launcher.Replace("'", "''") + "' -ProjectRoot '" + $root.Replace("'", "''") + "'"
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
  Copy-Item -LiteralPath $source -Destination $launcher -Force
  if ((Get-FileHash -LiteralPath $launcher).Hash -ne (Get-FileHash -LiteralPath $source).Hash) { throw 'Startup file verification failed.' }
  $content = "@echo off`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand $encoded`r`n"
  $pending = Join-Path $startup ('NovelHarness-' + [guid]::NewGuid().ToString('N') + '.tmp')
  [IO.File]::WriteAllText($pending, $content, [Text.Encoding]::ASCII)
  if (Test-Path -LiteralPath $target) {
    [IO.File]::Replace($pending, $target, [NullString]::Value)
  } else { [IO.File]::Move($pending, $target) }
  if ([IO.File]::ReadAllText($target) -ne $content) { throw 'Startup command verification failed.' }
  Write-Output 'Verified private login startup enabled.'
  return
}
if ($ProjectRoot) { throw 'ProjectRoot requires -PrivateHost.' }

Push-Location -LiteralPath $root
try {
  $raw = & node.exe --max-old-space-size=96 cloud/selfhost/print-config.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Cannot read deployment configuration.' }
  $config = $raw | ConvertFrom-Json
  if (-not $config.prepared) { throw 'Run npm run build before installing startup. No automatic build was started.' }
  if ($config.mode -eq 'shared' -and -not $config.pinConfigured -and -not $config.canInitialize) {
    throw 'Run npm start once to set the private PIN before enabling startup.'
  }
} finally { Pop-Location }

$command = "& '" + $launcher.Replace("'", "''") + "'"
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
$content = "@echo off`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand $encoded`r`n"
Set-Content -LiteralPath $target -Value $content -Encoding ascii
Write-Host "Autostart enabled: $target"
