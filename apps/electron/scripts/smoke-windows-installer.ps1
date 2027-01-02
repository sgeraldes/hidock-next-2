param(
  [Parameter(Mandatory)][ValidateSet('fresh', 'upgrade')][string]$Mode
)
$ErrorActionPreference = 'Stop'
$installDir = Join-Path $env:RUNNER_TEMP 'Next'
$profileDir = Join-Path $env:RUNNER_TEMP 'NextProfile'
$env:HIDOCK_DEV_USERDATA = $profileDir
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes

function Install-Next([string]$Installer) {
  $process = Start-Process -FilePath $Installer -ArgumentList '/S', "/D=$installDir" -PassThru
  if (!$process.WaitForExit(180000) -or $process.ExitCode -ne 0) {
    throw "Installer failed: $Installer"
  }
}

function Test-NextWindow([string]$Version) {
  $exe = Join-Path $installDir 'HiDock Next.exe'
  $actual = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
  if ($actual.Trim() -notin @($Version, "$Version.0")) {
    throw "Expected version $Version, found $actual"
  }

  $process = Start-Process -FilePath $exe -PassThru
  try {
    $deadline = (Get-Date).AddMinutes(2)
    do {
      Start-Sleep -Seconds 2
      $process.Refresh()
      if ($process.HasExited) { throw "Next exited during startup: $($process.ExitCode)" }
      if ($process.MainWindowHandle -eq 0 -or $process.MainWindowTitle -ne 'HiDock Next') { continue }
      $window = [System.Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
      $configPath = Join-Path $profileDir 'config.json'
      if ($window.Current.BoundingRectangle.Width -lt 800 -or !(Test-Path -LiteralPath $configPath)) { continue }
      $settings = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
      if (Test-Path -LiteralPath (Join-Path $settings.storage.dataPath 'data/hidock.db')) {
        Write-Output "Next $Version opened its desktop window and initialized its profile."
        return
      }
    } while ((Get-Date) -lt $deadline)
    throw 'Next desktop window or profile did not initialize'
  } finally {
    $process.Refresh()
    if (!$process.HasExited) {
      [void]$process.CloseMainWindow()
      if (!$process.WaitForExit(30000)) {
        Stop-Process -Id $process.Id -Force
        throw 'Next did not shut down after the smoke test'
      }
    }
  }
}

$package = Get-Content 'apps/electron/package.json' -Raw | ConvertFrom-Json
$candidate = (Resolve-Path "candidate/$($package.name)-$($package.version)-setup.exe").Path
if ($Mode -eq 'upgrade') {
  $baseline = Join-Path $env:RUNNER_TEMP 'next-baseline.exe'
  Invoke-WebRequest -Uri 'https://github.com/sgeraldes/hidock-next-2/releases/download/v2.0.0/hidock-next-2.0.0-setup.exe' -OutFile $baseline
  Install-Next $baseline
  Test-NextWindow '2.0.0'
  $config = Join-Path $profileDir 'config.json'
  $settings = Get-Content -LiteralPath $config -Raw | ConvertFrom-Json
  $settings.ui.theme = 'light'
  $settings | ConvertTo-Json -Depth 50 | Set-Content -LiteralPath $config -Encoding utf8
  Install-Next $candidate
} else {
  Install-Next $candidate
}
Test-NextWindow $package.version
if ($Mode -eq 'upgrade') {
  $settings = Get-Content -LiteralPath $config -Raw | ConvertFrom-Json
  if ($settings.ui.theme -ne 'light') { throw 'Upgrade did not preserve the existing profile preference' }
}
