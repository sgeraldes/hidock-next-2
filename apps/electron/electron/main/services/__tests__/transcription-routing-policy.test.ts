import { beforeEach, describe, expect, it, vi } from 'vitest'
import { evaluateTranscriptionRouting, LIVE_ROUTING_MODEL, ROUTING_MODELS,
  type RoutingFacts, type RoutingRule } from '../../../../src/shared/transcription-routing'
import { evaluateRuntimeRouting, previewRouting, getRoutingPolicy, saveRoutingPolicy } from '../transcription-routing-policy'

const { config, checkHealth, fetchCapabilities, updateConfig } = vi.hoisted(() => ({
  config: { processingTasks: {} as Record<string, unknown>, transcription: { processingDestination: undefined as string | undefined, modelHostUrl: 'https://paired.invalid', modelHostToken: 'mock',
    recordedAudioChannelMode: 'mixed', routingPolicy: undefined as unknown } },
  checkHealth: vi.fn(), fetchCapabilities: vi.fn(), updateConfig: vi.fn()
}))
vi.mock('../config', () => ({ getConfig: () => config, updateConfig }))
vi.mock('../model-host-client', () => ({ checkModelHostDetailed: checkHealth }))
vi.mock('../model-host-transport', () => ({ modelHostFetch: fetchCapabilities }))

const rule: RoutingRule = { id: 'stereo', name: 'Stereo meetings', input: 'recorded', audio: 'stereo',
  language: 'any', minDurationSeconds: 60, model: ROUTING_MODELS[0], busy: 'wait', allowCloudFallback: false,
  preserveStereo: true }
const facts: RoutingFacts = { input: 'recorded', audio: 'stereo', language: 'es', durationSeconds: 60 }
const policy = { version: 1 as const, rules: [rule] }
const caps = { protocolVersion: 1, stages: ['transcription'], models: [rule.model],
  audioChannels: { version: 1, separate: true, maxChannels: 2, activeChannelSelection: true } }

beforeEach(() => {
  vi.clearAllMocks()
  config.processingTasks = {}
  config.transcription.processingDestination = undefined
  config.transcription.routingPolicy = undefined
  checkHealth.mockResolvedValue({ health: { state: 'ready', asrModels: [rule.model] }, failure: null })
  fetchCapabilities.mockImplementation(async () => Response.json(caps))
  updateConfig.mockImplementation(async (_, changes) => { Object.assign(config.transcription, changes) })
})

describe('transcription routing', () => {
  it('keeps a local task private even when a remote rule matches', async () => {
    config.transcription.processingDestination = 'prefer-remote'
    config.processingTasks.fileTranscription = { execution: 'local' }
    const preview = previewRouting([rule], { ...facts, host: 'ready', cloud: 'ready', capabilityReady: true })
    expect(preview).toMatchObject({ action: 'default', model: null })
    expect(await evaluateRuntimeRouting(policy, facts, 'ready')).toEqual(preview)
    expect(checkHealth).not.toHaveBeenCalled()
    expect(fetchCapabilities).not.toHaveBeenCalled()
  })

  it('does not send an offline remote-only job to a paid fallback', async () => {
    config.transcription.processingDestination = 'remote'
    const rules = [{ ...rule, allowCloudFallback: true }]
    checkHealth.mockResolvedValue({ health: null })
    const preview = previewRouting(rules, { ...facts, host: 'offline', cloud: 'ready', capabilityReady: false })
    expect(preview.action).toBe('wait')
    expect(await evaluateRuntimeRouting({ ...policy, rules }, facts, 'ready')).toEqual(preview)
  })

  it.each(['health', 'capabilities', 'gateway'])('holds a %s timeout even with cloud permission', async source => {
    const rules = [{ ...rule, allowCloudFallback: true, busy: 'alternative' as const }]
    if (source === 'health') checkHealth.mockResolvedValue({ health: null, failure: { kind: 'timeout' } })
    else if (source === 'gateway') fetchCapabilities.mockResolvedValue(new Response(null, { status: 504 }))
    else fetchCapabilities.mockRejectedValue(new DOMException('Deadline', 'TimeoutError'))
    const preview = previewRouting(rules, { ...facts, host: 'timeout', capabilityReady: false, cloud: 'ready' })
    expect(preview.action).toBe('wait')
    expect(await evaluateRuntimeRouting({ ...policy, rules }, facts, 'ready')).toEqual(preview)
  })

  it('does not turn a pause into a cloud fallback', async () => {
    const rules = [{ ...rule, allowCloudFallback: true, busy: 'alternative' as const }]
    checkHealth.mockResolvedValue({ health: { state: 'paused' } })
    const preview = previewRouting(rules, { ...facts, host: 'paused', capabilityReady: false, cloud: 'ready' })
    expect(preview.action).toBe('wait')
    expect(await evaluateRuntimeRouting({ ...policy, rules }, facts, 'ready')).toEqual(preview)
    expect(fetchCapabilities).not.toHaveBeenCalled()
  })

  it('rejects incompatible Spanish before a matched Audio8 rule can start preflight', async () => {
    const model = 'Edge0/Audio8-ASR-Infinite' as const
    const rules = [{ ...rule, model }]
    checkHealth.mockResolvedValue({ health: { state: 'ready', asrModels: [model] } })
    fetchCapabilities.mockImplementation(async () => Response.json({ ...caps, models: [model] }))
    const preview = previewRouting(rules, { ...facts, host: 'ready', capabilityReady: true, cloud: 'ready' })
    expect(preview.action).toBe('capability-unavailable')
    expect(await evaluateRuntimeRouting({ ...policy, rules }, facts, 'ready')).toEqual(preview)
  })

  it('persists only published and validated rules', async () => {
    expect(getRoutingPolicy()).toEqual({ version: 1, rules: [] })
    await expect(saveRoutingPolicy([rule, rule])).rejects.toThrow()
    expect(updateConfig).not.toHaveBeenCalled()
    await expect(saveRoutingPolicy([rule])).resolves.toEqual(policy)
    expect(getRoutingPolicy()).toEqual(policy)
  })

  it('uses the same decision for preview and an authenticated runtime capability check', async () => {
    const preview = evaluateTranscriptionRouting(policy.rules,
      { ...facts, host: 'ready', capabilityReady: true, cloud: 'billing' })
    expect(fetchCapabilities).not.toHaveBeenCalled()
    await expect(evaluateRuntimeRouting(policy, facts, 'billing', true)).resolves.toEqual(preview)
    expect(preview).toMatchObject({ action: 'remote', preserveStereo: true })
    expect(checkHealth).toHaveBeenCalledWith(expect.anything(), undefined, { forceRefresh: true })
    expect(fetchCapabilities).toHaveBeenCalledWith('https://paired.invalid/v1/capabilities', expect.objectContaining({ redirect: 'error' }))
  })

  it('does not offer cloud or convert channels when a matching host capability is missing', async () => {
    fetchCapabilities.mockImplementation(async () => Response.json({ ...caps, audioChannels: { ...caps.audioChannels, activeChannelSelection: false } }))
    await expect(evaluateRuntimeRouting({ ...policy, rules: [{ ...rule, allowCloudFallback: true }] }, facts, 'ready'))
      .resolves.toMatchObject({ action: 'capability-unavailable' })
  })

  it('enforces a per-recording channel-minute budget before a paid alternative', () => {
    const sample = { ...facts, host: 'offline', capabilityReady: false, cloud: 'ready' } as const
    const paid = { ...rule, audio: 'any' as const, minDurationSeconds: 0, allowCloudFallback: true }
    const limited = { ...paid, cloudMinutesPerRecording: 1 }
    expect(evaluateTranscriptionRouting([paid], sample).action).toBe('cloud-blocked')
    expect(evaluateTranscriptionRouting([limited], sample).action).toBe('cloud-blocked')
    expect(evaluateTranscriptionRouting([limited], { ...sample, audio: 'mono' }).action).toBe('cloud')
    expect(evaluateTranscriptionRouting([limited], { ...sample, durationSeconds: 30 }).action).toBe('cloud')
    expect(evaluateTranscriptionRouting([limited], { ...sample, durationSeconds: null }).action).toBe('cloud-blocked')
    expect(evaluateTranscriptionRouting([limited], { ...sample, audio: 'unknown' }).action)
      .toBe('capability-unavailable')
  })

  it('uses the first matching rule while preserving defaults for missing duration evidence', () => {
    const sample = { ...facts, host: 'busy', capabilityReady: true, cloud: 'ready' } as const
    const other = { ...rule, id: 'other', cloudMinutesPerRecording: 2, busy: 'alternative' as const, allowCloudFallback: true }
    expect(evaluateTranscriptionRouting([rule, other], sample)).toMatchObject({ action: 'wait', ruleId: rule.id })
    expect(evaluateTranscriptionRouting([other, rule], sample)).toMatchObject({ action: 'cloud', ruleId: 'other' })
    expect(evaluateTranscriptionRouting([rule], { ...sample, durationSeconds: null }))
      .toMatchObject({ action: 'capability-unavailable', ruleId: rule.id })
    expect(evaluateTranscriptionRouting([other], { ...sample, durationSeconds: null })).toMatchObject({ action: 'capability-unavailable' })
  })

  it('blocks a lower cloud route for an uncertain no-cloud rule but skips a known mismatch', () => {
    const sample = { ...facts, language: 'unknown', host: 'offline', capabilityReady: false, cloud: 'ready' } as const
    const protectedRule = { ...rule, language: 'es' as const }
    const alternate = { ...rule, id: 'alternate', cloudMinutesPerRecording: 2, allowCloudFallback: true }
    expect(evaluateTranscriptionRouting([protectedRule, alternate], sample))
      .toMatchObject({ action: 'capability-unavailable', ruleId: rule.id })
    expect(evaluateTranscriptionRouting([protectedRule, alternate], { ...sample, language: 'en' }))
      .toMatchObject({ action: 'cloud', ruleId: alternate.id })
    expect(evaluateTranscriptionRouting([{ ...protectedRule, language: 'unknown' }, alternate], sample))
      .toMatchObject({ action: 'wait', ruleId: rule.id })
  })

  it('requires a live engine and qualified live stereo capability', () => {
    const live = { ...facts, input: 'live', host: 'ready', capabilityReady: true, cloud: 'ready' } as const
    const liveRule = { ...rule, input: 'live' as const }
    expect(evaluateTranscriptionRouting([liveRule], live)).toMatchObject({ action: 'capability-unavailable' })
    expect(evaluateTranscriptionRouting([{ ...liveRule, model: LIVE_ROUTING_MODEL }], live))
      .toMatchObject({ action: 'remote', preserveStereo: true })
    expect(evaluateTranscriptionRouting([{ ...liveRule, model: LIVE_ROUTING_MODEL }], { ...live, capabilityReady: false }))
      .toMatchObject({ action: 'capability-unavailable' })
    expect(evaluateTranscriptionRouting([{ ...liveRule, model: LIVE_ROUTING_MODEL, preserveStereo: false }], live))
      .toMatchObject({ action: 'remote', preserveStereo: true })
  })
})
