export const GENERATION_TASKS = {
  summary: 'Recording summaries',
  graphExtract: 'Knowledge graph extraction',
  actionable: 'Actionable detection',
  timeline: 'Timeline scoring',
} as const

export type GenerationTask = keyof typeof GENERATION_TASKS

export const GENERATION_PROCESSING_TASKS = {
  summary: 'summary',
  graphExtract: 'graph',
  actionable: 'actions',
  timeline: 'timeline',
} as const satisfies Record<GenerationTask, import('./processing-task-settings').ProcessingTaskId>

export const GENERATION_PROFILES = {
  speed: 'Speed · Qwen4',
  precision: 'Precision · Muse-Glimmer',
} as const

export type GenerationProfile = keyof typeof GENERATION_PROFILES

export const GENERATION_PROFILE_MODELS: Record<GenerationProfile, string> = {
  speed: 'SC117/Qwen4-35B-A3B-abliterated-UD-GGUF',
  precision: 'mrfakename/Muse-Glimmer-1.5-30B-abliterated-GGUF',
}

export interface GenerationBinding {
  profile: GenerationProfile
  model: string
  modelVersion: string
}

export type GenerationPreference = 'balanced' | 'latency' | 'accuracy' | 'memory'

export interface GenerationProfileOffer extends GenerationBinding {
  maxContextTokens: number
  maxOutputTokens: number
}

export function preferredGenerationBinding(
  task: GenerationTask,
  preference: GenerationPreference,
  offers: Partial<Record<GenerationProfile, GenerationProfileOffer>>,
  limits: { contextTokens?: number | null; outputTokens?: number | null } = {}
): GenerationBinding | undefined {
  const precisionFirst = preference === 'accuracy' ||
    (preference === 'balanced' && (task === 'graphExtract' || task === 'actionable'))
  const order: GenerationProfile[] = precisionFirst ? ['precision', 'speed'] : ['speed', 'precision']
  for (const profile of order) {
    const offer = offers[profile]
    if (!offer || offer.profile !== profile || offer.model !== GENERATION_PROFILE_MODELS[profile] ||
        !offer.modelVersion || (limits.contextTokens != null && limits.contextTokens !== offer.maxContextTokens) ||
        (limits.outputTokens ?? 1) > Math.min(2048, offer.maxOutputTokens)) continue
    return { profile, model: offer.model, modelVersion: offer.modelVersion }
  }
  return undefined
}

export interface GenerationSelection {
  task: GenerationTask
  binding: GenerationBinding
  preference?: GenerationPreference
  policyFingerprint?: string
}

export type GenerationTaskSelections = Partial<Record<GenerationTask, GenerationBinding>>

export interface GenerationProfilesState {
  selections: GenerationTaskSelections
  available: Partial<Record<GenerationProfile, GenerationBinding>>
  offers?: Partial<Record<GenerationProfile, GenerationProfileOffer>>
  preferred?: Partial<Record<GenerationTask, { preference: GenerationPreference; binding?: GenerationBinding }>>
  blocked?: Partial<Record<GenerationTask, string>>
}

export function sameGenerationBinding(a: GenerationBinding | undefined, b: GenerationBinding | undefined): boolean {
  return a?.profile === b?.profile && a?.model === b?.model && a?.modelVersion === b?.modelVersion
}
