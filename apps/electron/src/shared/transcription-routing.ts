import { z } from 'zod'

import { REMOTE_ASR_MODELS } from './asr-models'

export const ROUTING_MODELS = REMOTE_ASR_MODELS
export type RoutingModel = (typeof ROUTING_MODELS)[number]
export const LIVE_ROUTING_MODEL = 'nvidia/nemotron-3.5-asr-streaming-0.6b' satisfies RoutingModel

export const RoutingRuleSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  name: z.string().trim().min(1).max(120),
  input: z.enum(['recorded', 'live']),
  audio: z.enum(['any', 'stereo', 'mono']),
  language: z.enum(['any', 'es', 'en', 'zh', 'unknown']),
  minDurationSeconds: z.number().int().min(0).max(604800),
  model: z.enum(ROUTING_MODELS),
  busy: z.enum(['wait', 'alternative', 'stop']),
  allowCloudFallback: z.boolean(),
  cloudMinutesPerRecording: z.number().int().positive().max(10080).optional(),
  preserveStereo: z.boolean()
}).strict()
export const RoutingRulesSchema = z.array(RoutingRuleSchema).max(20)
  .refine(rules => new Set(rules.map(rule => rule.id)).size === rules.length, 'Rule IDs must be unique')
export const RoutingPolicySchema = z.object({ version: z.literal(1), rules: RoutingRulesSchema }).strict()
export const RoutingSampleSchema = z.object({
  input: z.enum(['recorded', 'live']),
  audio: z.enum(['stereo', 'mono', 'unknown']),
  language: z.enum(['es', 'en', 'zh', 'unknown']),
  durationSeconds: z.number().finite().nonnegative().nullable(),
  host: z.enum(['ready', 'busy', 'paused', 'timeout', 'offline', 'trust-changed', 'unpaired']),
  capabilityReady: z.boolean(),
  cloud: z.enum(['ready', 'billing', 'unavailable'])
}).strict()

export type RoutingRule = z.infer<typeof RoutingRuleSchema>
export type RoutingPolicy = z.infer<typeof RoutingPolicySchema>
export type RoutingSample = z.infer<typeof RoutingSampleSchema>
export type RoutingFacts = Pick<RoutingSample, 'input' | 'audio' | 'language' | 'durationSeconds'>
export type RoutingAction = 'default' | 'remote' | 'cloud' | 'wait' | 'stop' | 'repair-trust' |
  'capability-unavailable' | 'cloud-blocked' | 'reconcile-remote'
export interface RoutingDecision {
  action: RoutingAction
  destination?: 'local' | 'remote' | 'prefer-remote'
  ruleId: string | null
  ruleName: string | null
  model: RoutingModel | null
  preserveStereo: boolean
  reason: string
}
export interface RecordingRoutingCheck {
  recordingId: string
  decision: RoutingDecision
  canRetry: boolean
  completedRemote?: import('./remote-recovery').CompletedRemoteRecoveryOffer
}
export interface RoutingRetryReceipt {
  recordingId: string
  queueItemId?: string
  status: string
  replayed?: boolean
}

export function matchingRoutingRule(rules: readonly RoutingRule[], facts: RoutingFacts): RoutingRule | undefined {
  return rules.find(rule => rule.input === facts.input &&
    (rule.audio === 'any' || rule.audio === facts.audio) &&
    (rule.language === 'any' || rule.language === facts.language) &&
    (rule.minDurationSeconds === 0 ||
      (facts.durationSeconds !== null && facts.durationSeconds >= rule.minDurationSeconds)))
}

export function evaluateTranscriptionRouting(rules: readonly RoutingRule[], sample: RoutingSample): RoutingDecision {
  const match = matchingRoutingRule(rules, sample)
  const preceding = match ? rules.slice(0, rules.indexOf(match)) : rules
  const uncertain = preceding.find(rule => rule.input === sample.input &&
    (rule.audio === 'any' || sample.audio === 'unknown' || rule.audio === sample.audio) &&
    (rule.language === 'any' || sample.language === 'unknown' || rule.language === sample.language) &&
    (rule.minDurationSeconds === 0 || sample.durationSeconds === null || sample.durationSeconds >= rule.minDurationSeconds))
  const rule = uncertain ?? match
  const decision = (action: RoutingAction, reason: string): RoutingDecision => ({
    action, ruleId: rule?.id ?? null, ruleName: rule?.name ?? null, model: rule?.model ?? null,
    preserveStereo: (rule?.input === 'live' || rule?.preserveStereo === true) && sample.audio !== 'mono', reason
  })
  if (uncertain) {
    return decision('capability-unavailable', 'A higher priority rule may apply. Confirm the missing recording characteristics before using a different route.')
  }
  if (!rule) return decision('default', 'No saved condition matches. Use the configured default.')
  if (sample.host === 'trust-changed' || sample.host === 'unpaired') {
    return decision('repair-trust', 'Pair or repair trust with the paired computer before sending audio.')
  }
  const live = sample.input === 'live'
  if ((rule.model === LIVE_ROUTING_MODEL) !== live ||
      (!live && rule.preserveStereo && sample.audio === 'unknown') ||
      (live && (sample.language === 'unknown' || sample.language === 'zh' || sample.audio === 'unknown'))) {
    return decision('capability-unavailable', 'The selected model cannot run this input with the requested language or channel policy.')
  }
  if (sample.host === 'timeout') {
    return decision(rule.busy === 'stop' ? 'stop' : 'wait',
      'The paired computer did not respond in time. Keep the current destination and check its status.')
  }
  if (sample.host === 'paused') {
    return decision(rule.busy === 'stop' ? 'stop' : 'wait', 'The paired computer is paused. Cloud fallback is suspended.')
  }
  if (sample.host === 'ready' || sample.host === 'busy') {
    if (!sample.capabilityReady) return decision('capability-unavailable', 'Validate this capability on the paired computer before sending audio.')
    if (sample.host === 'ready') return decision('remote', 'Use the validated model on the paired computer.')
    if (rule.busy === 'stop') return decision('stop', 'The rule requires stopping while the paired computer is busy.')
  }
  if (!live && rule.allowCloudFallback && (sample.host === 'offline' || rule.busy === 'alternative')) {
    if (!rule.cloudMinutesPerRecording) {
      return decision('cloud-blocked', 'Set a cloud audio limit for this rule before sending a recording.')
    }
    if (!sample.durationSeconds || sample.audio === 'unknown') {
      return decision('cloud-blocked', 'Confirm the duration and channel count before using cloud audio.')
    }
    const seconds = sample.durationSeconds * (sample.audio === 'stereo' ? 2 : 1)
    if (seconds > rule.cloudMinutesPerRecording * 60) {
      return decision('cloud-blocked', 'This recording exceeds the cloud audio limit for the rule.')
    }
    if (sample.cloud === 'ready') return decision('cloud', 'Use the cloud alternative permitted by this rule.')
    return decision('cloud-blocked', sample.cloud === 'billing'
      ? 'Gemini reported depleted prepaid credit.' : 'The permitted cloud alternative is unavailable.')
  }
  return decision('wait', live ? 'The paired computer is unavailable for this live session.'
    : 'Wait for the paired computer and retain the original recording and job identity.')
}
