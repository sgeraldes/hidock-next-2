# Explicit native realtime verification. No downloads, external audio, or client configuration changes.
[CmdletBinding()]
param(
  [string] $HostRoot = (Join-Path $env:LOCALAPPDATA 'HiDock Model Host'),
  [switch] $RestartTray
)
$ErrorActionPreference = 'Stop'
$InstallDir = Split-Path -Parent $PSCommandPath
$transcriptStarted = $false
$samples = @()

function Invoke-BoundedChild([string] $Executable, [string[]] $Arguments, [int] $TimeoutSeconds) {
  $childLog = Join-Path $logDir ('realtime-child-' + [guid]::NewGuid().ToString())
  $child = Start-Process -FilePath $Executable -ArgumentList $Arguments -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput ($childLog + '.out.log') -RedirectStandardError ($childLog + '.err.log')
  # Windows PowerShell 5.1 can lose fast-child exit status unless the native
  # process handle is retained before waiting (observed with real child exits).
  $null = $child.Handle
  try {
    if (-not $child.WaitForExit($TimeoutSeconds * 1000)) {
      # Only the process tree created by this invocation; the Python supervisor's
      # kill-on-close Job supplies a second boundary for native descendants.
      & "$env:SystemRoot\System32\taskkill.exe" /PID $child.Id /T /F | Out-Null
      $child.WaitForExit(5000) | Out-Null
      throw "Realtime preparation child exceeded $TimeoutSeconds seconds."
    }
    $child.WaitForExit() # drain redirected output after the bounded wait completed
    $child.Refresh()
    if ($null -eq $child.ExitCode) { throw "Realtime preparation child exit status unavailable; see $childLog.err.log." }
    if ($child.ExitCode -ne 0) {
      $detail = Get-Content -LiteralPath ($childLog + '.err.log') -Tail 1 -ErrorAction SilentlyContinue
      $suffix = ''
      if ($detail -and $detail.Trim()) { $suffix = ' ' + $detail.Trim() }
      throw "Realtime preparation child failed (exit $($child.ExitCode)).$suffix See $childLog.err.log."
    }
  } finally { $child.Dispose() }
}

function New-RealtimeFixture([string] $Raw, [string] $Sample, [string] $Phrase) {
  # Always use Windows PowerShell System.Speech, even when launched by pwsh.
  # The synthesis and conversion each run in an owned bounded child.
  $escapedRaw = $Raw.Replace("'", "''")
  $escapedPhrase = $Phrase.Replace("'", "''")
  $speechScript = @"
`$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
`$speech = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  `$speech.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::NotSet, [System.Speech.Synthesis.VoiceAge]::NotSet, 0, [Globalization.CultureInfo]::GetCultureInfo('en-US'))
  `$speech.SetOutputToWaveFile('$escapedRaw')
  `$speech.Speak('$escapedPhrase')
} finally { `$speech.Dispose() }
"@
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($speechScript))
  Invoke-BoundedChild "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" @('-NoProfile', '-NonInteractive', '-EncodedCommand', $encoded) 30
  Invoke-BoundedChild $ffmpeg @('-nostdin', '-hide_banner', '-loglevel', 'error', '-threads', '1', '-i', ('"' + $Raw + '"'),
    '-t', '15', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', ('"' + $Sample + '"')) 30
}

try {
  if ($RestartTray) { Start-Sleep -Seconds 2 }
  $logDir = Join-Path $HostRoot 'logs'
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  Start-Transcript -LiteralPath (Join-Path $logDir 'prepare-realtime.log') -Append | Out-Null
  $transcriptStarted = $true
  $config = Get-Content -LiteralPath (Join-Path $HostRoot 'config.json') -Raw | ConvertFrom-Json
  $running = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
    $_.CommandLine -and $_.CommandLine.Contains($InstallDir) -and $_.CommandLine.Contains('main.mjs')
  }
  if ($running) { throw 'Quit the host tray before verifying realtime transcription.' }
  $health = $null
  try { $health = Invoke-RestMethod "http://127.0.0.1:$($config.port)/health" -TimeoutSec 3 } catch { }
  if ($health) { throw 'The host daemon must be stopped before realtime verification.' }
  if (Test-Path -LiteralPath (Join-Path $HostRoot 'asr-preparing.lock')) { throw 'Another model preparation is active.' }
  $node = Join-Path $InstallDir 'node.exe'
  $ffmpeg = Join-Path $InstallDir 'ffmpeg.exe'
  $helper = Join-Path $InstallDir 'src\validate-native-realtime.mjs'
  foreach ($path in @($node, $ffmpeg, $helper)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw 'Install the complete model host package first.' }
  }
  $id = [guid]::NewGuid().ToString()
  $primary = Join-Path $HostRoot ("realtime-test-$id-primary.wav")
  $secondary = Join-Path $HostRoot ("realtime-test-$id-secondary.wav")
  $primaryRaw = Join-Path $HostRoot ("realtime-test-$id-primary-raw.wav")
  $secondaryRaw = Join-Path $HostRoot ("realtime-test-$id-secondary-raw.wav")
  $samples = @($primary, $secondary, $primaryRaw, $secondaryRaw)
  New-RealtimeFixture $primaryRaw $primary 'This is a live transcription test. We are checking the microphone stream. The meeting starts tomorrow morning.'
  $monoArguments = @(('"' + $helper + '"'), ('"' + $HostRoot + '"'), ('"' + $primary + '"'), 'en', '--already-stopped')
  # Persist mono immediately. A failure in the independent stereo stage must
  # never discard a successful mono check.
  Invoke-BoundedChild $node $monoArguments 150
  Write-Host 'Mono realtime verified with a partial, a final, cancellation and clean teardown.'

  $stage = 'synthesizing the second track'
  try {
    New-RealtimeFixture $secondaryRaw $secondary 'Bright yellow flowers grow beside the mountain path. This afternoon I bought three apples, some bread, and an orange.'
    $stage = 'validating two concurrent CUDA contexts'
    Invoke-BoundedChild $node ($monoArguments + ('"' + $secondary + '"')) 150
    Write-Host 'Stereo realtime verified with independent partials and finals on both tracks, clean drain and teardown.'
  } catch {
    Write-Warning "Mono realtime is ready. Stereo qualification did not pass while ${stage}: $($_.Exception.Message)"
  }
} finally {
  foreach ($path in $samples) {
    Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
  }
  if ($transcriptStarted) { Stop-Transcript | Out-Null }
  if ($RestartTray) {
    Start-Process -FilePath (Join-Path $InstallDir 'HiDockModelHost.exe') -ArgumentList '--root', ('"' + $HostRoot + '"') -WindowStyle Hidden
  }
}
