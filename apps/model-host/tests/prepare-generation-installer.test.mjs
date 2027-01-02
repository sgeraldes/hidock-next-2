import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const script = fileURLToPath(new URL('../installer/Prepare-Generation.ps1', import.meta.url))
const fixture = String.raw`
param([string] $Preparation, [string] $HostRoot, [int] $QualifyExit)
$ErrorActionPreference = 'Stop'
$calls = [Collections.Generic.List[object]]::new()
function Get-CimInstance { param($ClassName,$Filter) return $null }
function Invoke-RestMethod { param($Uri,$TimeoutSec) throw 'fixture host stopped' }
function Start-Sleep { param($Seconds) }
function Start-Process {
  param($FilePath,$ArgumentList,$WindowStyle,[switch] $PassThru,$RedirectStandardOutput,$RedirectStandardError)
  $leaf = [IO.Path]::GetFileName($FilePath)
  $locked = Test-Path -LiteralPath (Join-Path $HostRoot 'asr-preparing.lock')
  $calls.Add(@{exe=$leaf; args=@($ArgumentList); locked=$locked })
  $exit = if ($ArgumentList -contains '--configured') { $QualifyExit } else { 0 }
  $process = [pscustomobject]@{ Handle=1; Id=42; ExitCode=$exit }
  $process | Add-Member ScriptMethod WaitForExit { return $true }
  $process | Add-Member ScriptMethod Refresh { }
  $process | Add-Member ScriptMethod Dispose { }
  return $process
}
try { & $Preparation -HostRoot $HostRoot -RestartTray }
catch {
  Set-Content -LiteralPath (Join-Path $HostRoot 'failure.txt') -Value $_.Exception.Message -Encoding UTF8
  exit 1
}
finally {
  ConvertTo-Json -InputObject @($calls.ToArray()) -Depth 4 -Compress |
    Set-Content -LiteralPath (Join-Path $HostRoot 'calls.json') -Encoding UTF8
}
`

function runFixture(configured, qualifyExit, verify) {
  const dir = mkdtempSync(join(tmpdir(), 'next generation preparation-'))
  try {
    const hostRoot = join(dir, 'Grabación QA')
    mkdirSync(hostRoot)
    const installed = join(dir, 'Prepare-Generation.ps1')
    copyFileSync(script, installed)
    const config = {
      port: 41775, pythonPath: join(dir, 'Instalación', 'python.exe'),
      ...(configured ? { generationBenchmarkRoot: join(dir, 'Modelos parametrizados') } : {}),
    }
    const configPath = join(hostRoot, 'config.json')
    const serialized = JSON.stringify(config, null, 2)
    writeFileSync(configPath, serialized)
    const runner = join(dir, 'fixture.ps1')
    writeFileSync(runner, fixture)
    const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const result = spawnSync(shell, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runner,
      '-Preparation', installed, '-HostRoot', hostRoot, '-QualifyExit', String(qualifyExit),
    ], { encoding: 'utf8', windowsHide: true, timeout: 12000 })
    const calls = JSON.parse(readFileSync(join(hostRoot, 'calls.json'), 'utf8').replace(/^\uFEFF/, ''))
    expect(readFileSync(configPath, 'utf8')).toBe(serialized)
    expect(existsSync(join(hostRoot, 'asr-preparing.lock'))).toBe(false)
    expect(calls.at(-1)).toMatchObject({ exe: 'HiDockModelHost.exe', locked: false })
    const failurePath = join(hostRoot, 'failure.txt')
    const failure = existsSync(failurePath) ? readFileSync(failurePath, 'utf8') : ''
    verify({ result, calls: calls.slice(0, -1), hostRoot, failure })
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

it.runIf(process.platform === 'win32')('requalifies the configured local root through the tray script', () => {
  runFixture(true, 0, ({ result, calls, hostRoot }) => {
    expect(result.status, result.stderr).toBe(0)
    expect(calls).toEqual([{
      exe: 'node.exe', locked: false,
      args: [expect.stringMatching(/qualify-generation-profiles\.mjs"$/), '--root', '"' + hostRoot + '"', '--configured'],
    }])
    expect(result.stdout).toMatch(/Speed and Precision requalification passed/)
  })
})

it.runIf(process.platform === 'win32')('preserves the legacy preparation for a host without a configured root', () => {
  runFixture(false, 0, ({ result, calls }) => {
    expect(result.status, result.stderr).toBe(0)
    expect(calls.map(call => call.exe)).toEqual(['python.exe', 'node.exe'])
    expect(calls.every(call => call.locked)).toBe(true)
    expect(calls[0].args[1]).toMatch(/prepare_generation\.py"$/)
    expect(calls[1].args[0]).toMatch(/validate-generation\.mjs"$/)
  })
})

it.runIf(process.platform === 'win32')('surfaces a configured profile failure without attempting a download', () => {
  runFixture(true, 1, ({ result, calls, failure }) => {
    expect(result.status).toBe(1)
    expect(calls.map(call => call.exe)).toEqual(['node.exe'])
    expect(failure).toMatch(/Generation preparation child failed/)
    expect(result.stdout).not.toMatch(/requalification passed/)
  })
})
