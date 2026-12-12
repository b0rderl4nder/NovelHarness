# For a verified private migration only. Never provision an empty database or
# fall back to a new visitor server when the activated runtime is unavailable.
param(
  [string]$ProjectRoot = (Split-Path -Parent $PSScriptRoot),
  [switch]$CheckOnly
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath $ProjectRoot).Path
$homeDir = Join-Path $root 'data/local-host'
$runtime = Join-Path $homeDir 'official-runtime'
$dataDir = Join-Path $runtime 'data/official-validation/integration/formal-promotion'
$stateFile = Join-Path $homeDir 'login-readiness.json'
function Read-PrivateHostRecord([string]$Path) {
  return (Get-Content -LiteralPath $Path -Encoding UTF8 -Raw | ConvertFrom-Json)
}
function Test-PrivateHostVersion([string]$Origin) {
  try {
    $info = Invoke-RestMethod -UseBasicParsing -Uri ($Origin + '/api/health') -TimeoutSec 6
    return ($info.runtime -eq 'deepseek-harness' -and $info.published -eq $true -and $info.revision -eq $active.assetsRevision)
  } catch { return $false }
}
function Write-PrivateHostReadiness {
  $status.at = [DateTime]::UtcNow.ToString('o')
  $json = $status | ConvertTo-Json -Compress
  if (!$CheckOnly) { [IO.File]::WriteAllText($stateFile,$json,[Text.UTF8Encoding]::new($false)) }
  Write-Output $json
}
$mutex = [System.Threading.Mutex]::new($false,'Local\NovelHarnessPrivateLogin')
try { $locked = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $locked = $true }
if (!$locked) { $mutex.Dispose(); throw 'Private host startup already in progress.' }
$status = [ordered]@{localReady=$false; connectorReady=$false; publicVerified=$false; at=$null}
Push-Location -LiteralPath $root
try {
  $active = Read-PrivateHostRecord (Join-Path $homeDir 'active.json')
  if ($active.runtime -ne 'official-dsh' -or !$active.verifiedReady -or
      [IO.Path]::GetFullPath($active.runtimeRoot) -ne $runtime -or
      [IO.Path]::GetFullPath($active.candidate) -ne $dataDir -or
      ([uri]$active.publicOrigin).Scheme -ne 'https' -or
      $active.publicOrigin -ne ([uri]$active.publicOrigin).GetLeftPart([System.UriPartial]::Authority)) {
    throw 'No verified private activation. Refusing to create a new space.'
  }
  $manifest = Read-PrivateHostRecord (Join-Path $runtime 'production-runtime.json')
  $control = Read-PrivateHostRecord (Join-Path $runtime 'production-control.json')
  $baseline = Read-PrivateHostRecord (Join-Path $runtime 'data/official-validation/integration/baseline.json')
  if (!$control.published -or $manifest.sourceRevision -ne $active.baseRevision -or
      $baseline.novelAssetsRevision -ne $active.assetsRevision -or $control.revision -ne $active.baseRevision -or
      !(Test-Path -LiteralPath (Join-Path $dataDir 'main.sqlite') -PathType Leaf)) {
    throw 'Activation, published revision or private data is unavailable.'
  }
  $local = 'http://127.0.0.1:3211'
  $listener = Get-NetTCPConnection -LocalPort 3211 -State Listen -ErrorAction SilentlyContinue
  if (!$listener -and !$CheckOnly) {
    & node.exe --max-old-space-size=96 cloud/scripts/launch-official-host.mjs --owner-requested
    if ($LASTEXITCODE -ne 0) { throw 'Private activation failed.' }
    $active = Read-PrivateHostRecord (Join-Path $homeDir 'active.json')
    $listener = Get-NetTCPConnection -LocalPort 3211 -State Listen -ErrorAction SilentlyContinue
  }
  if (!$listener -or @($listener | Where-Object { $_.OwningProcess -ne $active.pid }).Count -or
      !(Test-PrivateHostVersion $local)) { throw 'Port 3211 is not the active private version.' }
  $status.localReady = $true
  $attempts = if ($CheckOnly) { 1 } else { 8 }
  for ($i=0; $i -lt $attempts; $i++) {
    if ($i) { Start-Sleep -Seconds 5 }
    try {
      $probe = Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:3219/ready' -TimeoutSec 2
      $status.connectorReady = ($probe.StatusCode -eq 200)
    } catch { $status.connectorReady = $false }
    if (!$status.connectorReady -and !$CheckOnly) {
      # The original launcher verifies the binary and refuses duplicate processes.
      if (!(Test-PrivateHostVersion $local)) { throw 'Private version changed while starting.' }
      try { & (Join-Path $root 'scripts/start-host.ps1') } catch { if ($i -eq $attempts-1) { throw } }
      continue
    }
    if ($status.connectorReady) {
      $status.publicVerified = Test-PrivateHostVersion $active.publicOrigin
      if ($status.publicVerified) { break }
    }
  }
} finally {
  Pop-Location
  $mutex.ReleaseMutex()
  $mutex.Dispose()
  Write-PrivateHostReadiness
}
