import { getConfig } from './config'
import { generationTaskIntent, generationSelectionCurrent, generationPolicyFingerprint } from './generation-task-policy'
import { readVerifiedGenerationProfiles } from './brains/model-host-generate-brain'
import { preferredGenerationBinding, type GenerationSelection, type GenerationTask } from '../../../src/shared/generation-profiles'

/** Resolve once before any source-bearing request. An unavailable remote preference waits. */
export async function resolveGenerationTaskSelection(task: GenerationTask): Promise<GenerationSelection | undefined> {
  const config = getConfig()
  const intent = generationTaskIntent(config, task)
  if (intent.kind === 'inherit') return undefined
  if (intent.kind === 'blocked') throw new Error(intent.reason)
  if (intent.kind === 'pinned') return { task, binding: intent.binding }
  const policyFingerprint = generationPolicyFingerprint(config, task)
  const offers = await readVerifiedGenerationProfiles()
  const binding = preferredGenerationBinding(task, intent.preference, offers, intent.limits)
  if (!binding) throw new Error('No verified model on the paired computer meets this task’s generation settings')
  const latest = getConfig()
  const selection = { task, binding, preference: intent.preference, policyFingerprint }
  if (!generationSelectionCurrent(latest, selection)) {
    throw new Error('Paired generation settings changed during profile discovery')
  }
  return selection
}
