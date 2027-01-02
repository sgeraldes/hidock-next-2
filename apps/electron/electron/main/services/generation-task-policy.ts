import { createHash } from 'node:crypto'
import type { getConfig } from './config'
import { GENERATION_PROCESSING_TASKS, sameGenerationBinding, type GenerationPreference, type GenerationSelection,
  type GenerationTask } from '../../../src/shared/generation-profiles'
import { readProcessingTaskSettings } from '../../../src/shared/processing-task-settings'

type Config = ReturnType<typeof getConfig>

export function generationTaskIntent(config: Config, task: GenerationTask) {
  const settings = readProcessingTaskSettings(config.processingTasks, GENERATION_PROCESSING_TASKS[task])
  const binding = config.generationProfiles?.[task]
  const routing = config.brains?.taskRouting
  const summary = routing?.summary ?? config.brains?.defaultBrain
  const current = task === 'graphExtract' ? routing?.graphExtract : task === 'actionable' ? routing?.suggestions ?? summary : summary

  if (settings.modelSelection === 'off') return { kind: 'blocked', reason: 'Text generation is disabled for this task.' } as const
  if (settings.execution === 'local') return { kind: 'blocked', reason: 'This task requires local execution. Paired generation is disabled.' } as const
  if (binding) return { kind: 'pinned', binding } as const
  if (settings.modelSelection === 'rules') {
    return { kind: 'blocked', reason: 'No generation model has been selected by a compatible rule.' } as const
  }
  const configuredRemote = current === 'model-host-generate'
  if (settings.preference && configuredRemote && settings.execution !== 'remote' &&
      config.brains?.enabled?.['model-host-generate'] !== true) {
    return { kind: 'blocked', reason: 'The configured Model Host route is disabled.' } as const
  }
  if (settings.execution === 'remote' || (settings.preference && configuredRemote)) {
    const preference: GenerationPreference = settings.preference ?? 'balanced'
    return { kind: 'preference', preference, limits: { contextTokens: settings.contextTokens, outputTokens: settings.outputTokens } } as const
  }
  return { kind: 'inherit' } as const
}

export function generationPolicyFingerprint(config: Config, task: GenerationTask): string {
  const { modelHostUrl, modelHostToken, modelHostCertificatePem } = config.transcription
  return createHash('sha256').update(JSON.stringify([
    modelHostUrl, modelHostToken, modelHostCertificatePem, generationTaskIntent(config, task)
  ])).digest('hex')
}

export function generationSelectionCurrent(config: Config, selection: GenerationSelection): boolean {
  const intent = generationTaskIntent(config, selection.task)
  return selection.preference
    ? intent.kind === 'preference' && intent.preference === selection.preference &&
      selection.policyFingerprint === generationPolicyFingerprint(config, selection.task)
    : intent.kind === 'pinned' && sameGenerationBinding(intent.binding, selection.binding)
}
