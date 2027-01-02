// @vitest-environment node

/**
 * What each engine of the chain sends to the audio route, when it is skipped,
 * and how the chain is read from Settings (16-oct-2026).
 */

import { describe, it, expect, vi } from 'vitest'
import { engineRouteInput, engineUnavailableReason, type AvailabilityDeps } from '../transcription-engine-routing'
import {
  applyDefaultProcessingDestination,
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
    localAsrPath: () => 'C:/asr',
    fileExists: () => true,
    ...overrides,
  }
}

describe('engineRouteInput', () => {
  it('sends a remote step to the paired host with its own model, whatever Settings selected', () => {
    expect(engineRouteInput({ provider: 'remote', model: 'Qwen/Qwen3-ASR-1.7B' }))
      .toEqual({ provider: 'remote-worker', location: 'remote', remoteAsrModel: 'Qwen/Qwen3-ASR-1.7B' })
  })

  it('keeps local VibeVoice and local Cohere apart', () => {
    expect(engineRouteInput({ provider: 'local', model: 'microsoft/VibeVoice-ASR' })?.provider).toBe('vibevoice')
    expect(engineRouteInput({ provider: 'local', model: 'CohereLabs/cohere-transcribe-03-2026' }))
      .toEqual({ provider: 'local-asr', location: 'local' })
  })

  it('distinguishes the local GPU model from the CPU fallback', () => {
    expect(engineRouteInput({ provider: 'local', model: 'nvidia/parakeet-tdt-0.6b-v3' }))
      .toMatchObject({ provider: 'local-asr', location: 'local', localVulkanModel: 'nvidia/parakeet-tdt-0.6b-v3' })
    expect(engineRouteInput({ provider: 'local', model: 'cpu' }))
      .toMatchObject({ provider: 'local-asr', location: 'local', forceCpu: true })
  })

  it('leaves a requested provider to the old path', () => {
    expect(engineRouteInput({ provider: 'gemini' })).toEqual({ provider: 'gemini' })
    expect(engineRouteInput({ provider: 'requested', model: 'local-asr' })).toBeNull()
  })
})

describe('engineUnavailableReason', () => {
  it('skips Gemini without a key and a host that is not paired', async () => {
    expect(await engineUnavailableReason({ provider: 'gemini' }, deps({ hasGeminiKey: () => false })))
      .toBe('Gemini API key not configured')
    expect(await engineUnavailableReason({ provider: 'remote', model: 'm' }, deps({ modelHost: () => ({ url: '', token: '' }) })))
      .toBe('No Model Host is paired')
  })

  it('reports an unknown health failure without guessing that the host is paused or busy', async () => {
    expect(await engineUnavailableReason({ provider: 'remote', model: 'm' }, deps({ checkHost: async () => null })))
      .toBe('The Model Host did not return a health response.')
    expect(await engineUnavailableReason({ provider: 'remote', model: 'm' }, deps({ checkHost: async () => health('paused', 'a game is running') })))
      .toBe('The Model Host is paused: a game is running')
    expect(await engineUnavailableReason({ provider: 'remote', model: 'm' }, deps({ checkHost: async () => health('busy') })))
      .toBeNull()
  })

  it('uses the detailed health failure and handles a throwing probe', async () => {
    expect(await engineUnavailableReason({ provider: 'remote', model: 'm' }, deps({
      checkHostDetailed: async () => ({
        health: null,
        failure: { kind: 'timeout', message: 'The Model Host health check timed out after 2000 ms.' },
      }),
    }))).toBe('The Model Host health check timed out after 2000 ms.')

    expect(await engineUnavailableReason({ provider: 'remote', model: 'm' }, deps({
      checkHostDetailed: async () => { throw Object.assign(new Error('do not expose'), { cause: { code: 'ECONNREFUSED' } }) },
    }))).toBe('The Model Host connection failed (ECONNREFUSED).')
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

  it('skips local Cohere when the runner is missing, never asks the host for it', async () => {
    const checkHost = vi.fn()
    expect(await engineUnavailableReason({ provider: 'local', model: 'CohereLabs/cohere-transcribe-03-2026' },
      deps({ fileExists: () => false, checkHost }))).toMatch(/Local ASR runner not found: .*mcp_runner\.py/)
    expect(await engineUnavailableReason({ provider: 'local' }, deps({ localAsrPath: () => undefined })))
      .toBe('Local ASR path not configured')
    expect(checkHost).not.toHaveBeenCalled()
  })

  it('skips an unconfigured local GPU even when the CPU runner exists', async () => {
    const gpu = { provider: 'local' as const, model: 'nvidia/parakeet-tdt-0.6b-v3' }
    expect(await engineUnavailableReason(gpu, deps())).toBe('Local Vulkan ASR is not configured')
    expect(await engineUnavailableReason(gpu, deps({ localVulkanUnavailable: () => null }))).toBeNull()
  })
})

describe('chain settings from config', () => {
  it('applies the explicit default destination without introducing cloud engines', () => {
    const legacy = chainSettingsFromConfig({})
    expect(applyDefaultProcessingDestination(legacy, {})).toBe(legacy)
    const remoteOnly = applyDefaultProcessingDestination(legacy, { processingDestination: 'remote', modelHostLocalFallback: true })
    expect(remoteOnly.chain.map(step => step.provider)).toEqual(['remote'])
    expect(remoteOnly.fallbackEnabled).toBe(false)
    const preferRemote = applyDefaultProcessingDestination(legacy, { processingDestination: 'prefer-remote' })
    expect(preferRemote.chain.map(step => step.provider)).toEqual(['remote'])
    const preferWithFallback = applyDefaultProcessingDestination(legacy, {
      processingDestination: 'prefer-remote', modelHostLocalFallback: true,
    })
    expect(preferWithFallback.chain[0].provider).toBe('remote')
    expect(preferWithFallback.chain.slice(1).every(step => step.provider === 'local')).toBe(true)
    const local = applyDefaultProcessingDestination(legacy, { processingDestination: 'local' })
    expect(local.chain.length).toBeGreaterThan(0)
    expect(local.chain.every(step => step.provider === 'local')).toBe(true)
  })

  it('uses the measured default when nothing is saved', () => {
    const settings = chainSettingsFromConfig({})
    expect(settings.chain).toEqual([{ provider: 'configured', model: 'gemini' }, ...DEFAULT_FALLBACK_ENGINES])
    expect(settings.fallbackEnabled).toBe(true)
    expect(settings.retryPolicy.retries.quota).toBe(3)
  })

  it('applies explicit manual and transient retry policies', () => {
    const manual = chainSettingsFromConfig({}, 'manual')
    expect(manual.fallbackEnabled).toBe(false)
    expect(Object.values(manual.retryPolicy.retries).every(count => count === 0)).toBe(true)

    const transient = chainSettingsFromConfig({ engineRetries: { transient: 2, quota: 4 } }, 'transient')
    expect(transient.retryPolicy.retries).toMatchObject({ transient: 2, quota: 0, incomplete: 0 })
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
      { provider: 'local', model: 'nvidia/parakeet-tdt-0.6b-v3' },
      { provider: 'local', model: 'cpu' },
    ])
    expect(chainSettingsFromConfig({ provider: 'local-asr' }).chain[0]).toEqual({ provider: 'configured', model: 'local-asr' })
  })

  it('keeps saved preferences in order with CPU last', () => {
    const preferences = ['remote:moondream/parakeet-ultra', 'local:nvidia/parakeet-tdt-0.6b-v3']
    expect(chainSettingsFromConfig({ engineChain: preferences }).chain.map(formatEngineStep))
      .toEqual(preferences)
    expect(chainSettingsFromConfig({ engineChain: ['local:cpu', ...preferences] }).chain.map(formatEngineStep))
      .toEqual([...preferences, 'local:cpu'])
  })

  it('takes the default when every saved entry is unreadable', () => {
    expect(chainSettingsFromConfig({ engineChain: ['nonsense', 'remote:'] }).chain.map(formatEngineStep))
      .toEqual(['configured', ...DEFAULT_FALLBACK_ENGINES.map(formatEngineStep)])
  })

  it('round-trips every step form', () => {
    for (const text of ['gemini', 'configured', 'remote:moondream/parakeet-ultra', 'local:microsoft/VibeVoice-ASR']) {
      expect(formatEngineStep(parseEngineStep(text)!)).toBe(text)
    }
  })

  it('a row that named its provider runs only that engine, keeping the retries', () => {
    const settings = chainForRequest(chainSettingsFromConfig({}), 'local-asr')
    expect(settings.chain).toEqual([{ provider: 'requested', model: 'local-asr' }])
    expect(settings.fallbackEnabled).toBe(false)
    expect(settings.retryPolicy.retries.transient).toBe(2)
    expect(chainForRequest(chainSettingsFromConfig({}), null).chain.map(formatEngineStep))
      .toEqual(['configured', ...DEFAULT_FALLBACK_ENGINES.map(formatEngineStep)])
  })
})
