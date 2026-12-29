/**
 * What each engine of the chain means for the audio route, and whether it can
 * run right now. Kept apart from transcription.ts so both are tested without
 * a recording, a network or a Model Host.
 */

import type { ModelHostHealth } from './model-host-client'
import type { EngineStep } from './transcription-engine-chain'

/** The resolveAudioRoute inputs one chain step replaces. Null for `configured` and `requested` steps. */
export interface EngineRouteInput {
  provider: string
  remoteAsrModel?: string
}

export function engineRouteInput(step: EngineStep): EngineRouteInput | null {
  switch (step.provider) {
    case 'gemini':
      return { provider: 'gemini' }
    case 'remote':
      return { provider: 'remote-worker', ...(step.model ? { remoteAsrModel: step.model } : {}) }
    case 'local':
    case 'configured':
    case 'requested':
      return null
  }
}

export interface AvailabilityDeps {
  hasGeminiKey(): boolean
  modelHost(): { url?: string; token?: string }
  checkHost(settings: { url: string; token: string }): Promise<ModelHostHealth | null>
}

/**
 * Null when the engine can be tried now, otherwise a sentence for the attempt
 * log. A host that answers busy is still tried (its queue takes the job). A
 * model missing from the host's asrModels is skipped here, before any upload.
 */
export async function engineUnavailableReason(step: EngineStep, deps: AvailabilityDeps): Promise<string | null> {
  // The configured engine keeps its own checks.
  if (step.provider === 'requested' || step.provider === 'configured') return null
  if (step.provider === 'local') return 'This local engine requires its independent HiDock runtime'
  if (step.provider === 'gemini') return deps.hasGeminiKey() ? null : 'Gemini API key not configured'
  if (step.provider === 'remote') {
    const { url, token } = deps.modelHost()
    if (!url?.trim() || !token) return 'No Model Host is paired'
    const health = await deps.checkHost({ url, token })
    if (!health) return 'The Model Host is not answering: paused, in use or off'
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
  return null
}
