// @vitest-environment node

/**
 * What each engine of the chain sends to the audio route, when it is skipped,
 * and how the chain is read from Settings (16-oct-2026).
 */

import { describe, it, expect } from 'vitest'
import { engineRouteInput, engineUnavailableReason, type AvailabilityDeps } from '../transcription-engine-routing'
import {
  chainForRequest,
  chainSettingsFromConfig,
  DEFAULT_FALLBACK_ENGINES,
  formatEngineStep,
  parseEngineStep,
} from '../transcription-engine-chain'
import type { ModelHostHealth } from '../model-host-client'

const health = (state: ModelHostHealth['state'], reason?: string): ModelHostHealth =>
  ({ version: '0.4.0', state, capabilities: [], ...(reason ? { reason } : {}) })

function deps(overrides: Partial<AvailabilityDeps> = {}): AvailabilityDeps {
  return {
    hasGeminiKey: () => true,
    modelHost: () => ({ url: 'https://gamestation:8766', token: 't' }),
    checkHost: async () => health('ready'),
    ...overrides,
  }
}

describe('engineRouteInput', () => {
  it('sends a remote step to the paired host with its own model, whatever Settings selected', () => {
    expect(engineRouteInput({ provider: 'remote', model: 'Qwen/Qwen3-ASR-1.7B' }))
      .toEqual({ provider: 'remote-worker', remoteAsrModel: 'Qwen/Qwen3-ASR-1.7B' })
  })

  it('leaves a requested provider to the old path', () => {
    expect(engineRouteInput({ provider: 'gemini' })).toEqual({ provider: 'gemini' })
    expect(engineRouteInput({ provider: 'requested', model: 'remote-worker' })).toBeNull()
  })
})

describe('engineUnavailableReason', () => {
  it('skips Gemini without a key and a host that is not paired', async () => {
    expect(await engineUnavailableReason({ provider: 'gemini' }, deps({ hasGeminiKey: () => false })))
      .toBe('Gemini API key not configured')
    expect(await engineUnavailableReason({ provider: 'remote', model: 'm' }, deps({ modelHost: () => ({ url: '', token: '' }) })))
      .toBe('No Model Host is paired')
  })

  it('skips a host that is off or paused, and tries one that is busy', async () => {
    expect(await engineUnavailableReason({ provider: 'remote', model: 'm' }, deps({ checkHost: async () => null })))
      .toMatch(/not answering/)
    expect(await engineUnavailableReason({ provider: 'remote', model: 'm' }, deps({ checkHost: async () => health('paused', 'a game is running') })))
      .toBe('The Model Host is paused: a game is running')
    expect(await engineUnavailableReason({ provider: 'remote', model: 'm' }, deps({ checkHost: async () => health('busy') })))
      .toBeNull()
  })

  it('skips a model the host has not prepared, without uploading anything (27-nov-2026)', async () => {
    // Host 0.6.0 dropped Parakeet Ultra and Qwen 1.7B from its models; the chain uploaded to it anyway
    // and every recording failed with "The worker has not advertised the selected ASR engine".
    const prepared = { ...health('ready'), asrModels: ['nvidia/parakeet-tdt-0.6b-v3'] }
    expect(await engineUnavailableReason({ provider: 'remote', model: 'Qwen/Qwen3-ASR-1.7B' }, deps({ checkHost: async () => prepared })))
      .toBe('The Model Host has not prepared Qwen/Qwen3-ASR-1.7B')
    expect(await engineUnavailableReason({ provider: 'remote', model: 'nvidia/parakeet-tdt-0.6b-v3' }, deps({ checkHost: async () => prepared })))
      .toBeNull()
    // A host too old to list its models is still tried; the route's capability check decides.
    expect(await engineUnavailableReason({ provider: 'remote', model: 'Qwen/Qwen3-ASR-1.7B' }, deps())).toBeNull()
  })

})

describe('chain settings from config', () => {
  it('uses the measured default when nothing is saved', () => {
    const settings = chainSettingsFromConfig({})
    expect(settings.chain).toEqual([{ provider: 'configured', model: 'gemini' }, ...DEFAULT_FALLBACK_ENGINES])
    expect(settings.fallbackEnabled).toBe(true)
    expect(settings.retryPolicy.retries.quota).toBe(3)
  })

  it('reads the saved order, drops unreadable and repeated entries, and clamps retries', () => {
    const settings = chainSettingsFromConfig({
      engineChain: ['remote:Qwen/Qwen3-ASR-1.7B', 'nonsense', 'gemini', 'remote:Qwen/Qwen3-ASR-1.7B', 'local:'],
      engineRetries: { transient: 9, quota: -2, incomplete: 1.7 },
      engineFallbackEnabled: false,
    })
    expect(settings.chain.map(formatEngineStep)).toEqual(['remote:Qwen/Qwen3-ASR-1.7B', 'gemini'])
    expect(settings.retryPolicy.retries).toMatchObject({ transient: 5, quota: 0, incomplete: 1, input: 0 })
    expect(settings.fallbackEnabled).toBe(false)
  })

  it('starts with the engine chosen in Settings and does not repeat it as a fallback', () => {
    const settings = chainSettingsFromConfig({ provider: 'remote-worker', remoteAsrModel: 'moondream/parakeet-ultra' })
    expect(settings.chain).toEqual([
      { provider: 'configured', model: 'remote-worker' },
      { provider: 'remote', model: 'Qwen/Qwen3-ASR-1.7B' },
    ])
    expect(chainSettingsFromConfig({ provider: 'remote-worker' }).chain[0]).toEqual({ provider: 'configured', model: 'remote-worker' })
  })

  it('takes the default when every saved entry is unreadable', () => {
    expect(chainSettingsFromConfig({ engineChain: ['nonsense', 'remote:'] }).chain.map(formatEngineStep))
      .toEqual(['configured', ...DEFAULT_FALLBACK_ENGINES.map(formatEngineStep)])
  })

  it('round-trips every step form', () => {
    for (const text of ['gemini', 'configured', 'remote:moondream/parakeet-ultra']) {
      expect(formatEngineStep(parseEngineStep(text)!)).toBe(text)
    }
  })

  it('a row that named its provider runs only that engine, keeping the retries', () => {
    const settings = chainForRequest(chainSettingsFromConfig({}), 'remote-worker')
    expect(settings.chain).toEqual([{ provider: 'requested', model: 'remote-worker' }])
    expect(settings.fallbackEnabled).toBe(false)
    expect(settings.retryPolicy.retries.transient).toBe(2)
    expect(chainForRequest(chainSettingsFromConfig({}), null).chain.map(formatEngineStep))
      .toEqual(['configured', ...DEFAULT_FALLBACK_ENGINES.map(formatEngineStep)])
  })
})

it.each(['cpu', 'nvidia/parakeet-tdt-0.6b-v3', 'openai/whisper-large-v3'])(
  'retains the independent local slot %s without routing it in this build', async model => {
    const value = `local:${model}`
    const step = parseEngineStep(value)!
    expect(formatEngineStep(step)).toBe(value)
    expect(engineRouteInput(step)).toBeNull()
    expect(await engineUnavailableReason(step, deps())).toContain('independent HiDock runtime')
  }
)
