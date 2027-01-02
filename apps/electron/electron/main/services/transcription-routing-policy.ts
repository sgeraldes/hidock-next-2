import { fileAsrLanguageError } from '../../../src/shared/asr-models'
import { getConfig, updateConfig } from './config'
import { readProcessingTaskSettings } from '../../../src/shared/processing-task-settings'
import { isProcessingTimeout } from './transcription-errors'
import { checkModelHostDetailed } from './model-host-client'
import { modelHostFetch } from './model-host-transport'
import { remoteJobCheckpoints, unconfirmedTranscriptionJobs } from './remote-job-checkpoints'
import { evaluateTranscriptionRouting, matchingRoutingRule, RoutingPolicySchema, RoutingRulesSchema,
  type RoutingDecision, type RoutingRule, type RoutingFacts, type RoutingPolicy, type RoutingSample } from '../../../src/shared/transcription-routing'

export function getRoutingPolicy(): RoutingPolicy {
  const saved = getConfig().transcription.routingPolicy
  return saved === undefined ? { version: 1, rules: [] } : RoutingPolicySchema.parse(saved)
}

export async function saveRoutingPolicy(input: unknown): Promise<RoutingPolicy> {
  const routingPolicy: RoutingPolicy = { version: 1, rules: RoutingRulesSchema.parse(input) }
  await updateConfig('transcription', { routingPolicy })
  return routingPolicy
}

export function routingLanguage(hint: string | null | undefined): RoutingFacts['language'] {
  const code = hint?.toLowerCase().split(/[-_]/)[0]
  return code === 'en' || code === 'es' || code === 'zh' ? code : 'unknown'
}

/** A status check may confirm a lost response without recreating or uploading the job. */
export async function checkPreviousRoutingDelivery(recordingId: string): Promise<void> {
  const config = getConfig().transcription
  const base = config.modelHostUrl?.trim().replace(/\/+$/, '')
  if (!base || !config.modelHostToken) return
  const terminal = new Set(['failed', 'cancelled', 'interrupted', 'cleanup-failed', 'awaiting-upload'])
  const outstanding = unconfirmedTranscriptionJobs(recordingId)
  await Promise.all(outstanding.slice(0, 8).map(async ({ key, identity }) => {
    if (!identity?.id || !/^[a-f0-9-]{36}$/.test(identity.id) || identity.request?.base !== base) return
    try {
      const response = await modelHostFetch(`${base}/v1/jobs/${identity.id}`, { redirect: 'error',
        headers: { authorization: `Bearer ${config.modelHostToken}` }, signal: AbortSignal.timeout(5000) })
      if (!response.ok) return
      const job = await response.json() as { id?: string; audioHash?: string; status?: string }
      if (job.id !== identity.id || job.audioHash !== identity.request.audioHash || !job.status || !terminal.has(job.status)) return
      const store = remoteJobCheckpoints(recordingId)
      const current = store.load(key)
      if (current?.id === identity.id && current.key === identity.key && current.observedStatus === identity.observedStatus) {
        store.save(key, { ...current, observedStatus: job.status })
      }
    } catch { /* Preserve the unconfirmed identity if the host could not prove its state. */ }
  }))
}

function routingConstraints(input: RoutingFacts['input']) {
  const current = getConfig()
  const task = readProcessingTaskSettings(current.processingTasks, input === 'live' ? 'liveAudio' : 'fileTranscription')
  const destination = task.execution ?? current.transcription.processingDestination
  const preserve = input === 'live' ||
    readProcessingTaskSettings(current.processingTasks, 'fileTranscription').channelPolicy === 'preserve'
  return { destination, preserve }
}

export function previewRouting(rules: readonly RoutingRule[], sample: RoutingSample,
  constraints = routingConstraints(sample.input)): RoutingDecision {
  const { destination, preserve } = constraints
  if (destination === 'local') {
    const fallback = evaluateTranscriptionRouting([], sample)
    return sample.input === 'live'
      ? { ...fallback, action: 'capability-unavailable', reason: 'This computer has no qualified stereo live runtime.' }
      : { ...fallback, destination, reason: 'This computer only. Remote rules and cloud fallback are excluded.' }
  }
  const result = evaluateTranscriptionRouting(rules, sample)
  if (result.action === 'remote' && sample.input === 'recorded' && result.model) {
    const error = fileAsrLanguageError(result.model, sample.language)
    if (error) return { ...result, action: 'capability-unavailable', reason: error }
  }
  if (result.action === 'default' && destination) result.destination = destination
  if (destination === 'remote' && (result.action === 'cloud' || result.action === 'cloud-blocked')) {
    return { ...result, action: 'wait', reason: 'Remote only. Wait for the paired computer without using cloud.' }
  }
  return preserve && sample.audio === 'stereo' ? { ...result, preserveStereo: true } : result
}

export async function evaluateRuntimeRouting(policy: RoutingPolicy, facts: RoutingFacts, cloud: RoutingSample['cloud'],
  forceRefresh = false): Promise<RoutingDecision> {
  const sample: RoutingSample = { ...facts, cloud, host: 'unpaired', capabilityReady: false }
  const rule = matchingRoutingRule(policy.rules, facts)
  const constraints = routingConstraints(facts.input)
  if (!rule || constraints.destination === 'local') return previewRouting(policy.rules, sample, constraints)
  const current = getConfig()
  const config = current.transcription
  const preserveTracks = readProcessingTaskSettings(current.processingTasks, 'fileTranscription').channelPolicy === 'preserve'
  const url = config.modelHostUrl?.trim()
  const token = config.modelHostToken
  if (url && token) {
    const { health, failure } = await checkModelHostDetailed({ url, token }, undefined, { forceRefresh })
    if (failure?.kind === 'tls' || failure?.kind === 'http-auth') sample.host = 'trust-changed'
    else if (failure?.kind === 'timeout') sample.host = 'timeout'
    else if (health?.state === 'paused') sample.host = 'paused'
    else if (health?.state === 'ready' || health?.state === 'busy') sample.host = health.state
    else sample.host = 'offline'
    if (sample.host === 'ready' || sample.host === 'busy') {
      try {
        const response = await modelHostFetch(`${url.replace(/\/+$/, '')}/v1/capabilities`, {
          redirect: 'error', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000)
        })
        if (response.status === 401 || response.status === 403) sample.host = 'trust-changed'
        else if (response.status === 408 || response.status === 504) sample.host = 'timeout'
        else if (response.ok) {
          const caps = await response.json() as { protocolVersion?: number; stages?: string[]; models?: string[];
            realtimeAsrModels?: string[]; realtimeAsrStereoModels?: string[]; audioChannels?: { version?: number; separate?: boolean;
              maxChannels?: number; activeChannelSelection?: boolean } }
          const channels = caps.audioChannels
          const canPreserve = channels?.version === 1 && channels.separate === true && channels.maxChannels === 2 &&
            channels.activeChannelSelection === true
          const liveModels = facts.audio === 'stereo' ? caps.realtimeAsrStereoModels : caps.realtimeAsrModels
          sample.capabilityReady = caps.protocolVersion === 1 && (facts.input === 'live'
            ? facts.audio !== 'unknown' && Array.isArray(liveModels) && liveModels.includes(rule.model)
            : Array.isArray(caps.stages) && caps.stages.includes('transcription') &&
              Array.isArray(caps.models) && caps.models.includes(rule.model) &&
              Array.isArray(health?.asrModels) && health.asrModels.includes(rule.model) &&
              (facts.audio === 'mono' || (facts.audio === 'stereo' &&
                ((!rule.preserveStereo && !preserveTracks && config.recordedAudioChannelMode === 'mixed') || canPreserve))))
        }
      } catch (error) {
        if (isProcessingTimeout(error)) sample.host = 'timeout'
        sample.capabilityReady = false
      }
    }
  }
  return previewRouting(policy.rules, sample, constraints)
}
