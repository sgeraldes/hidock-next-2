/**
 * What each engine of the chain means for the audio route, and whether it can
 * run right now. Kept apart from transcription.ts so both are tested without
 * a recording, a network or a Model Host.
 */

import { existsSync } from 'fs'
import { join } from 'path'
import { modelHostCheckFailureFromError, type ModelHostCheckResult, type ModelHostHealth } from './model-host-client'
import type { EngineStep } from './transcription-engine-chain'
import { CPU_TRANSCRIPTION_ENTRY } from '../../../src/shared/transcription-engines'
import { VULKAN_ASR_MODEL, VULKAN_PARAKEET_MODEL } from './audio-execution-route'

function localVulkanModel(model?: string) {
  return model === VULKAN_ASR_MODEL || model === VULKAN_PARAKEET_MODEL ? model : undefined
}

/** The resolveAudioRoute inputs one chain step replaces. Null for `configured` and `requested` steps. */
export interface EngineRouteInput {
  provider: string
  /** Absent for cloud engines, which ignore it. */
  location?: 'local' | 'remote'
  remoteAsrModel?: string
  localVulkanModel?: ReturnType<typeof localVulkanModel>
  forceCpu?: boolean
}

export function engineRouteInput(step: EngineStep): EngineRouteInput | null {
  switch (step.provider) {
    case 'gemini':
      return { provider: 'gemini' }
    case 'remote':
      return { provider: 'remote-worker', location: 'remote', ...(step.model ? { remoteAsrModel: step.model } : {}) }
    case 'local': {
      const vulkan = localVulkanModel(step.model)
      return { provider: step.model?.startsWith('microsoft/VibeVoice') ? 'vibevoice' : 'local-asr', location: 'local',
        ...(vulkan ? { localVulkanModel: vulkan } : {}),
        ...(`local:${step.model}` === CPU_TRANSCRIPTION_ENTRY ? { forceCpu: true } : {}) }
    }
    case 'configured':
    case 'requested':
      return null
  }
}

export interface AvailabilityDeps {
  hasGeminiKey(): boolean
  modelHost(): { url?: string; token?: string }
  checkHost(settings: { url: string; token: string }): Promise<ModelHostHealth | null>
  /** Optional detail-aware probe. Existing health-only callers remain supported. */
  checkHostDetailed?(settings: { url: string; token: string }): Promise<ModelHostCheckResult>
  localAsrPath(): string | undefined
  localVulkanUnavailable?(model: string): string | null
  fileExists?(path: string): boolean
}

/**
 * Null when the engine can be tried now, otherwise a sentence for the attempt
 * log. A host that answers busy is still tried (its queue takes the job). A
 * model missing from the host's asrModels is skipped here, before any upload.
 */
export async function engineUnavailableReason(step: EngineStep, deps: AvailabilityDeps): Promise<string | null> {
  // The configured engine keeps its own checks (and its own local fallback setting).
  if (step.provider === 'requested' || step.provider === 'configured') return null
  if (step.provider === 'gemini') return deps.hasGeminiKey() ? null : 'Gemini API key not configured'
  if (step.provider === 'remote') {
    const { url, token } = deps.modelHost()
    if (!url?.trim() || !token) return 'No Model Host is paired'
    let health: ModelHostHealth | null
    try {
      if (deps.checkHostDetailed) {
        const result = await deps.checkHostDetailed({ url, token })
        health = result.health
        if (!health) return result.failure?.message ?? 'The Model Host did not return a valid health response.'
      } else {
        health = await deps.checkHost({ url, token })
        if (!health) return 'The Model Host did not return a health response.'
      }
    } catch (error) {
      return modelHostCheckFailureFromError(error).message
    }
    if (health.state === 'paused' || health.state === 'stopped') {
      return `The Model Host is ${health.state}${health.reason ? `: ${health.reason}` : ''}`
    }
    // Hosts since 0.3 list the ASR models whose spoken test passed. One not listed would be
    // refused at the route's capability check; skipping it here records why (27-nov-2026).
    if (step.model && Array.isArray(health.asrModels) && !health.asrModels.includes(step.model)) {
      return `The Model Host has not prepared ${step.model}`
    }
    return null
  }
  const vulkan = localVulkanModel(step.model)
  if (vulkan) return deps.localVulkanUnavailable ? deps.localVulkanUnavailable(vulkan) : 'Local Vulkan ASR is not configured'
  if (step.model?.startsWith('microsoft/VibeVoice')) return null
  const asrPath = deps.localAsrPath()
  if (!asrPath) return 'Local ASR path not configured'
  const runner = join(asrPath, 'mcp_runner.py')
  return (deps.fileExists ?? existsSync)(runner) ? null : `Local ASR runner not found: ${runner}`
}
