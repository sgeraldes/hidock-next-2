import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const script = fileURLToPath(new URL('../installer/Prepare-Realtime.ps1', import.meta.url))
const fixture = String.raw`
param([string] $Preparation, [string] $HostRoot, [string] $Scenario)
$ErrorActionPreference = 'Stop'
$calls = [Collections.Generic.List[object]]::new()
function Get-CimInstance { param($ClassName,$Filter) return $null }
function Invoke-RestMethod { param($Uri,$TimeoutSec) throw 'fixture host stopped' }
function Start-Process {
  param($FilePath,$ArgumentList,$WindowStyle,[switch] $PassThru,$RedirectStandardOutput,$RedirectStandardError)
  $leaf = [IO.Path]::GetFileName($FilePath)
  $exit = 0
  switch ($leaf) {
    'powershell.exe' {
      $speech = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($ArgumentList[-1]))
      $null = $speech -match "SetOutputToWaveFile\('([^']+)'\)"
      Set-Content -LiteralPath $Matches[1] -Value 'speech fixture'
      $null = $speech -match "\.Speak\('([^']+)'\)"
      $calls.Add(@{role='phrase'; value=$Matches[1]})
    }
    'ffmpeg.exe' {
      Set-Content -LiteralPath $ArgumentList[-1].Trim('"') -Value 'pcm fixture'
      $calls.Add(@{role='convert'})
    }
    'node.exe' {
      $role = if ($ArgumentList.Count -eq 6) { 'stereo' } else { 'mono' }
      $calls.Add(@{role=$role; args=@($ArgumentList)})
      if ($role -eq 'stereo' -and $Scenario -eq 'stereo-memory') {
        Set-Content -LiteralPath $RedirectStandardError -Value 'Fixture: insufficient memory for second CUDA context'
        $exit = 1
      } elseif ($role -eq 'mono' -and $Scenario -eq 'mono-failure') {
        Set-Content -LiteralPath $RedirectStandardError -Value 'Fixture: mono validation failed'
        $exit = 1
      } else {
        Set-Content -LiteralPath (Join-Path $HostRoot "$role.proof") -Value 'verified'
      }
    }
  }
  $process = [pscustomobject]@{ Handle=1; Id=42; ExitCode=$exit }
  $process | Add-Member ScriptMethod WaitForExit { return $true }
  $process | Add-Member ScriptMethod Refresh { }
  $process | Add-Member ScriptMethod Dispose { }
  return $process
}
try { & $Preparation -HostRoot $HostRoot }
catch { Write-Output $_.Exception.Message; exit 1 }
finally {
  ConvertTo-Json -InputObject @($calls.ToArray()) -Depth 4 -Compress | Set-Content -LiteralPath (Join-Path $HostRoot 'calls.json')
}
`

function runFixture(scenario, verify) {
  const dir = mkdtempSync(join(tmpdir(), 'next-prepare-realtime-'))
  try {
    mkdirSync(join(dir, 'src'))
    const installed = join(dir, 'Prepare-Realtime.ps1')
    copyFileSync(script, installed)
    for (const path of ['node.exe', 'ffmpeg.exe', join('src', 'validate-native-realtime.mjs')]) writeFileSync(join(dir, path), '')
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ port: 41775 }))
    const runner = join(dir, 'fixture.ps1')
    writeFileSync(runner, fixture)
    const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runner,
      '-Preparation', installed, '-HostRoot', dir, '-Scenario', scenario],
    { encoding: 'utf8', windowsHide: true, timeout: 10000 })
    const calls = JSON.parse(readFileSync(join(dir, 'calls.json'), 'utf8'))
    const proof = role => existsSync(join(dir, `${role}.proof`))
    expect(readdirSync(dir).filter(file => file.endsWith('.wav'))).toEqual([])
    verify({ result, calls, proof })
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

it.runIf(process.platform === 'win32')('prepares mono and distinct simultaneous stereo fixtures, in order', () => {
  runFixture('success', ({ result, calls, proof }) => {
    expect(result.status, result.stderr).toBe(0)
    expect(calls.map(call => call.role)).toEqual(['phrase', 'convert', 'mono', 'phrase', 'convert', 'stereo'])
    const [first, second] = calls.filter(call => call.role === 'phrase')
    expect(first.value).not.toBe(second.value)
    const [mono, stereo] = calls.filter(call => ['mono', 'stereo'].includes(call.role))
    expect(stereo.args.slice(0, -1)).toEqual(mono.args)
    expect(stereo.args.at(-1)).not.toBe(mono.args[2])
    expect(proof('mono')).toBe(true)
    expect(proof('stereo')).toBe(true)
  })
})

it.runIf(process.platform === 'win32')('keeps a verified mono result and records why stereo could not qualify', () => {
  runFixture('stereo-memory', ({ result, calls, proof }) => {
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toMatch(/Mono realtime is ready/)
    expect(result.stdout).toMatch(/insufficient memory for second CUDA context/)
    expect(proof('mono')).toBe(true)
    expect(proof('stereo')).toBe(false)
    expect(calls.at(-1).role).toBe('stereo')
  })
})

it.runIf(process.platform === 'win32')('fails before stereo if mono does not qualify', () => {
  runFixture('mono-failure', ({ result, calls, proof }) => {
    expect(result.status).toBe(1)
    expect(proof('mono')).toBe(false)
    expect(calls.map(call => call.role)).toEqual(['phrase', 'convert', 'mono'])
  })
})
