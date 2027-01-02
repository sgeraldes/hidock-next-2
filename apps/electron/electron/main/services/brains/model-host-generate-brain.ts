import { setTimeout as delay } from 'node:timers/promises'
import { getConfig } from '../config'
import { readProcessingTaskSettings } from '../../../../src/shared/processing-task-settings'
import {
  GENERATION_PROCESSING_TASKS, GENERATION_PROFILE_MODELS, GENERATION_PROFILES, type GenerationBinding, type GenerationProfile,
  type GenerationProfileOffer
} from '../../../../src/shared/generation-profiles'
import { modelHostFetch } from '../model-host-transport'
import { generationSelectionCurrent } from '../generation-task-policy'
import { caps, type HarnessDescriptor } from './descriptor'
import { eligibleToGenerate } from './eligibility'
import { recordHarnessUsage } from './harness-usage'
import type { AIBrain, BrainAuthStatus, BrainCapability, BrainMessage, GenerateOptions } from './types'

export interface RemoteGenerationCapability {
  ready: true
  model: string
  modelVersion: string
  maxContextTokens: number
  maxOutputTokens: number
}

function connection() {
  const config = getConfig().transcription
  const url = new URL(config.modelHostUrl || '')
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Managed generation requires HTTPS')
  if (!config.modelHostToken) throw new Error('Model host is not paired')
  return { base: url.href.replace(/\/+$/, ''), token: config.modelHostToken, certificate: config.modelHostCertificatePem }
}

async function readGenerationHealth(target = connection()) {
  const response = await modelHostFetch(`${target.base}/health`, {
    headers: { authorization: `Bearer ${target.token}` }, signal: AbortSignal.timeout(5000)
  })
  if (!response.ok) throw new Error(`Managed generation health unavailable (${response.status})`)
  return response.json()
}

function readyCapability(capability: RemoteGenerationCapability | undefined): capability is RemoteGenerationCapability {
  return capability?.ready === true && typeof capability.model === 'string' && !!capability.model
    && typeof capability.modelVersion === 'string' && !!capability.modelVersion
    && Number.isSafeInteger(capability.maxContextTokens) && capability.maxContextTokens > 0
    && Number.isSafeInteger(capability.maxOutputTokens) && capability.maxOutputTokens > 0
}

export async function readRemoteGenerationCapability(
  profile?: GenerationProfile,
  admission?: { whenBusy?: 'stop' | 'wait' | null; signal?: AbortSignal; current: () => boolean }
): Promise<RemoteGenerationCapability> {
  const until = performance.now() + 120_000
  let health = await readGenerationHealth()
  while (admission?.whenBusy && (health.state === 'busy' || health.state === 'paused' ||
    health.hostSettings?.admissionPaused === true)) {
    if (admission.whenBusy === 'stop') throw new Error('Managed generation is busy or paused')
    await delay(1500, undefined, { signal: admission.signal })
    if (performance.now() >= until) throw new Error('Managed generation availability timed out')
    if (!admission.current()) throw new Error('Managed generation request changed while waiting')
    health = await readGenerationHealth()
  }
  const capability = profile ? health.generationProfiles?.[profile] : health.textGeneration
  if (!readyCapability(capability) || (profile && capability.model !== GENERATION_PROFILE_MODELS[profile])) {
    throw new Error('Managed generation model is not ready')
  }
  return capability
}

export async function readVerifiedGenerationProfiles(): Promise<Partial<Record<GenerationProfile, GenerationProfileOffer>>> {
  const health = await readGenerationHealth()
  const available: Partial<Record<GenerationProfile, GenerationProfileOffer>> = {}
  for (const profile of Object.keys(GENERATION_PROFILES) as GenerationProfile[]) {
    const capability = health.generationProfiles?.[profile]
    if (readyCapability(capability) && capability.model === GENERATION_PROFILE_MODELS[profile]) {
      available[profile] = { profile, model: capability.model, modelVersion: capability.modelVersion,
        maxContextTokens: capability.maxContextTokens, maxOutputTokens: capability.maxOutputTokens }
    }
  }
  return available
}

export async function readAvailableGenerationProfiles(): Promise<Partial<Record<GenerationProfile, GenerationBinding>>> {
  return Object.fromEntries(Object.values(await readVerifiedGenerationProfiles()).map(offer => [offer.profile,
    { profile: offer.profile, model: offer.model, modelVersion: offer.modelVersion }]))
}

const HOST_GENERATION_FAILURE_PHASE = {
  'runtime-unavailable': 'preflight',
  'insufficient-resources': 'preflight',
  'runtime-start-failed': 'startup',
  'cuda-attribution-unavailable': 'startup',
  'context-check-failed': 'context',
  'context-limit-exceeded': 'context',
  'native-request-failed': 'inference',
  'runtime-timeout': 'runtime',
  'invalid-result': 'output',
  'invalid-json': 'output',
  'truncated-json': 'output',
  'runtime-cleanup-failed': 'teardown',
} as const

type HostGenerationFailureCode = keyof typeof HOST_GENERATION_FAILURE_PHASE
type HostGenerationFailureReason = `host ${typeof HOST_GENERATION_FAILURE_PHASE[HostGenerationFailureCode]}/${HostGenerationFailureCode}` | 'host HTTP 502 (no failure detail)'

export class ModelHostGenerationError extends Error {
  readonly reason: HostGenerationFailureReason
  constructor(readonly code?: HostGenerationFailureCode) {
    const reason: HostGenerationFailureReason = code
      ? `host ${HOST_GENERATION_FAILURE_PHASE[code]}/${code}`
      : 'host HTTP 502 (no failure detail)'
    super(code ? `Managed generation failed (502, ${reason}); no fallback` : 'Managed generation failed (502); no fallback')
    this.reason = reason
  }
}

async function readGenerationFailure(response: Response): Promise<ModelHostGenerationError | null> {
  const reader = response.body?.getReader()
  if (!reader) return null
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > 4096) {
        await reader.cancel()
        return null
      }
      text += decoder.decode(value, { stream: true })
    }
    const failure: unknown = JSON.parse(text + decoder.decode())?.failure
    if (!failure || typeof failure !== 'object' || !('code' in failure) || !('phase' in failure) ||
        typeof failure.code !== 'string' || !Object.hasOwn(HOST_GENERATION_FAILURE_PHASE, failure.code)) return null
    const code = failure.code as HostGenerationFailureCode
    return failure.phase === HOST_GENERATION_FAILURE_PHASE[code] ? new ModelHostGenerationError(code) : null
  } catch {
    return null
  } finally {
    reader.releaseLock()
  }
}

export class ModelHostGenerateBrain implements AIBrain {
  readonly id = 'model-host-generate' as const
  readonly label = 'Model Host — text generation'
  capabilities(): ReadonlySet<BrainCapability> { return new Set(['generate', 'chat']) }
  descriptor(): HarnessDescriptor {
    return { id: this.id, label: this.label, kind: 'special', vendor: 'model-host', dataLeavesMachine: true,
      latency: 'medium', capabilities: caps('text'), effort: { kind: 'none' },
      needs: 'running-server', modelSelectable: false }
  }
  async authStatus(): Promise<BrainAuthStatus> {
    try {
      const capability = await readRemoteGenerationCapability()
      const bound = getConfig().brains.modelHostGeneration?.modelVersion
      return { configured: !!bound && bound === capability.modelVersion, method: 'api-key',
        detail: !bound ? 'Select and bind the managed generation model first'
          : bound !== capability.modelVersion ? 'Managed generation model changed; select it again'
            : 'Managed generation model ready' }
    } catch { return { configured: false, method: 'api-key', detail: 'Managed generation unavailable' } }
  }
  chat(messages: BrainMessage[], opts: GenerateOptions = {}): Promise<string | null> {
    return this.generate(messages, opts)
  }
  async generate(messages: BrainMessage[], opts: GenerateOptions = {}): Promise<string | null> {
    if (!eligibleToGenerate(opts.shouldGenerate)) return null
    opts.signal?.throwIfAborted()
    const config = getConfig().brains
    const selection = opts.generationSelection
    const binding = selection?.binding
    const profile = binding?.profile
    const readSettings = () => selection
      ? readProcessingTaskSettings(getConfig().processingTasks, GENERATION_PROCESSING_TASKS[selection.task])
      : {}
    const taskSettings = readSettings()
    const expectedModelVersion = binding?.modelVersion ?? config.modelHostGeneration?.modelVersion
    const stillSelected = () => selection
      ? taskSettings.modelSelection !== 'off' &&
        JSON.stringify(readSettings()) === JSON.stringify(taskSettings) &&
        generationSelectionCurrent(getConfig(), selection)
      : getConfig().brains.enabled[this.id] && getConfig().brains.modelHostGeneration?.modelVersion === expectedModelVersion
    if (!expectedModelVersion || !stillSelected()) throw new Error('Enable and bind managed generation first')
    const input = opts.systemPrompt ? [{ role: 'system' as const, content: opts.systemPrompt }, ...messages] : messages
    if (!input.length || input.length > 64 || input.some(m => !['system', 'user', 'assistant'].includes(m.role)
        || typeof m.content !== 'string') || Buffer.byteLength(JSON.stringify(input), 'utf8') > 65536) {
      throw new Error('Managed generation messages exceed bounded input')
    }
    const target = connection()
    const unchanged = () => stillSelected() && JSON.stringify(connection()) === JSON.stringify(target)
    const capability = await readRemoteGenerationCapability(profile, {
      whenBusy: taskSettings.whenBusy, signal: opts.signal,
      current: () => unchanged() && eligibleToGenerate(opts.shouldGenerate)
    })
    if (capability.modelVersion !== expectedModelVersion || (binding && capability.model !== binding.model)) {
      throw new Error('Managed model changed; refused before text upload')
    }
    if (opts.model && opts.model !== capability.model) throw new Error('Requested model is not the validated managed model')
    const maxCapabilityOutput = Math.min(2048, capability.maxOutputTokens)
    const callOutputBudget = opts.maxTokens ?? Math.min(1024, capability.maxOutputTokens)
    if ((taskSettings.outputTokens != null && taskSettings.outputTokens > maxCapabilityOutput) ||
        (taskSettings.contextTokens != null && taskSettings.contextTokens !== capability.maxContextTokens)) {
      throw new Error('Managed generation options exceed validated limits')
    }
    const maxOutputTokens = Math.min(callOutputBudget, taskSettings.outputTokens ?? callOutputBudget)
    const temperature = taskSettings.variation === 'deterministic' ? 0
      : taskSettings.variation === 'creative' ? 0.7 : opts.temperature ?? 0.2
    if (!Number.isSafeInteger(callOutputBudget) || callOutputBudget < 1
        || maxOutputTokens > maxCapabilityOutput
        || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
      throw new Error('Managed generation options exceed validated limits')
    }
    if (!eligibleToGenerate(opts.shouldGenerate)) return null
    if (!unchanged()) throw new Error('Managed generation selection changed before upload')
    const started = Date.now()
    const deadline = AbortSignal.timeout(120000)
    const response = await modelHostFetch(`${target.base}/v1/generate`, {
      method: 'POST', headers: { authorization: `Bearer ${target.token}`, 'content-type': 'application/json' },
      signal: opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline,
      body: JSON.stringify({ expectedModelVersion, ...(profile ? { profile } : {}), messages: input, temperature,
        maxOutputTokens, jsonMode: !!opts.json })
    })
    if (!response.ok) {
      if (response.status === 502) throw (await readGenerationFailure(response)) ?? new ModelHostGenerationError()
      throw new Error(`Managed generation failed (${response.status}); no fallback`)
    }
    const result = await response.json()
    if ((profile && result.profile !== profile) || result.model !== capability.model || result.modelVersion !== expectedModelVersion
        || typeof result.text !== 'string' || !result.text.trim() || result.text.length > 262144) {
      throw new Error('Managed generation response failed validation')
    }
    if (opts.json) { try { JSON.parse(result.text) } catch { throw new Error('Managed generation returned invalid JSON') } }
    if (!unchanged()) throw new Error('Managed generation selection changed during inference')
    if (!eligibleToGenerate(opts.shouldGenerate)) return null
    // The shared collector treats absent tokens as zero. Do not submit partial/unknown usage to it.
    if ([result.inputTokens, result.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
      recordHarnessUsage({ harness: this.id, model: result.model, inputTokens: result.inputTokens,
        outputTokens: result.outputTokens, durationMs: Date.now() - started, reportedCostUsd: 0 })
    }
    return result.text
  }
}

