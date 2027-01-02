import { createHash } from 'crypto'
import { TranscriptionCancelledError } from '@hidock/transcription'
import type { RecordedAudioChannel, RecordedAudioRoleMapping } from '../../../src/shared/recorded-audio-layout'
import { diarizeOnModelHost } from './model-host-client'
import { readStageCheckpoint, saveStageCheckpoint } from './stage-checkpoints'
import { prepareStoredAudioChannels, STORED_AUDIO_TRANSFORM_VERSION } from './stored-audio-channels'
import { withAudioEligibility } from './recorded-audio-routing'
import { CANONICAL_VOICE_MODEL, resolveDiarizationEngine } from './speaker-engines'
import { speakerLinkingTimeoutMs } from './speaker-linking'

/**
 * Channel-scoped acoustic diarization for remote separate-channel ASR.
 *
 * The remote ASR job returns turns per source channel with no acoustic speaker
 * identity. This stage runs the configured diarizer on each physically split
 * mono track (one job per active channel, through the authenticated durable
 * remote worker path, never locally) and labels ASR turns using evidence from
 * the SAME channel only. Whole-recording identity matching stays bypassed:
 * nothing here reads or writes voice clusters, embeddings or contacts.
 */

export type ChannelIndex = 0 | 1
type Turn = Record<string, unknown>
type Interval = [number, number]

/** Share of a turn one cluster must cover to own it, and the most any other cluster may cover. */
export const CHANNEL_OWN_SHARE_MIN = 0.6
export const CHANNEL_OTHER_SHARE_MAX = 0.15
/** Below this share of the turn covered by any cluster, the turn is uncovered. */
export const CHANNEL_COVERAGE_MIN = 0.5

const CHECKPOINT_VERSION = 'channel-diarization-v1'
const MAX_REPORTED_CASES = 20

export interface ChannelDiarizationSettings {
  localAsrDiarize?: boolean
  speakerLinkingEnabled?: boolean
  speakerEngine?: string
  modelHostUrl?: string
  modelHostToken?: string
  remoteDiarizationModel?: string
  speakerLinkingTimeoutSeconds?: number
}

export type ChannelDiarizationPlan =
  | { enabled: true; url: string; token: string; model: string; timeoutMs: number; waitWhileHostBusy?: boolean }
  | { enabled: false; reason: string }

/** Composition happens only when the owner configured the Model Host as the speaker engine. No local fallback exists. */
export function planChannelDiarization(settings: ChannelDiarizationSettings, policy: { execution?: string | null; whenBusy?: string | null } = {}): ChannelDiarizationPlan {
  if (settings.localAsrDiarize === false) return { enabled: false, reason: 'Diarization is turned off (localAsrDiarize)' }
  const engine = resolveDiarizationEngine(settings, policy.execution)
  if (engine !== 'model-host') return { enabled: false, reason: `Speaker engine is ${engine}; channel diarization runs on the Model Host only` }
  const url = settings.modelHostUrl?.trim()
  const token = settings.modelHostToken?.trim()
  if (!url || !token) return { enabled: false, reason: 'Model Host is not configured or this machine is not paired' }
  return {
    enabled: true, url, token,
    model: settings.remoteDiarizationModel?.trim() || CANONICAL_VOICE_MODEL,
    timeoutMs: speakerLinkingTimeoutMs(settings.speakerLinkingTimeoutSeconds ?? 600),
    ...(policy.whenBusy ? { waitWhileHostBusy: policy.whenBusy === 'wait' } : {})
  }
}

export interface ChannelSegment { start: number; end: number; speaker: string }

export interface ChannelEvidence {
  sourceChannel: ChannelIndex
  model: string
  segments: ChannelSegment[]
}

type UnresolvedReason = 'uncovered' | 'mixed' | 'ambiguous' | 'invalid-interval' | 'provider-mixed' | 'no-evidence'

export interface ChannelCase {
  sourceChannel: ChannelIndex
  start: number
  end: number
  reason: UnresolvedReason
  topShare: number
  runnerShare: number
  coverage: number
}

export interface ComposeSummary {
  resolved: number
  /** Turns that were divided on real word timestamps (resolved counts their pieces). */
  split: number
  alreadyAttributed: number
  noChannel: number
  unresolved: Record<UnresolvedReason, number>
  /** Bounded sample of unresolved turns with the measured shares; never transcript text. */
  cases: ChannelCase[]
}

const emptySummary = (): ComposeSummary => ({
  resolved: 0, split: 0, alreadyAttributed: 0, noChannel: 0,
  unresolved: { uncovered: 0, mixed: 0, ambiguous: 0, 'invalid-interval': 0, 'provider-mixed': 0, 'no-evidence': 0 },
  cases: []
})

const round2 = (value: number) => Math.round(value * 100) / 100
const normalizeText = (value: string) => value.replace(/\s+/g, ' ').trim()

function mergeIntervals(list: Interval[]): Interval[] {
  const sorted = list.map(([a, b]) => [a, b] as Interval).sort((x, y) => x[0] - y[0] || x[1] - y[1])
  const merged: Interval[] = []
  for (const interval of sorted) {
    const last = merged.at(-1)
    if (last && interval[0] <= last[1]) last[1] = Math.max(last[1], interval[1])
    else merged.push(interval)
  }
  return merged
}

function overlapSeconds(merged: Interval[], start: number, end: number): number {
  let total = 0
  for (const [a, b] of merged) total += Math.max(0, Math.min(end, b) - Math.max(start, a))
  return total
}

function buildClusters(segments: ChannelSegment[]): Map<string, Interval[]> {
  const raw = new Map<string, Interval[]>()
  for (const segment of segments) {
    const list = raw.get(segment.speaker) ?? []
    list.push([segment.start, segment.end])
    raw.set(segment.speaker, list)
  }
  return new Map([...raw].map(([name, list]) => [name, mergeIntervals(list)]))
}

type Verdict =
  | { kind: 'resolved'; cluster: string; share: number; topShare: number; runnerShare: number; coverage: number }
  | { kind: 'uncovered' | 'mixed' | 'ambiguous'; topShare: number; runnerShare: number; coverage: number }

/** Never picks the largest cluster blindly: the owner must clearly dominate and no other cluster may be present. */
function assess(clusters: Map<string, Interval[]>, start: number, end: number): Verdict {
  const duration = end - start
  const ranked = [...clusters]
    .map(([name, intervals]) => [name, overlapSeconds(intervals, start, end)] as const)
    .filter(([, seconds]) => seconds > 0)
    .sort((a, b) => b[1] - a[1])
  const coverage = overlapSeconds(mergeIntervals([...clusters.values()].flat()), start, end) / duration
  const topShare = (ranked[0]?.[1] ?? 0) / duration
  const runnerShare = (ranked[1]?.[1] ?? 0) / duration
  const measured = { topShare: round2(topShare), runnerShare: round2(runnerShare), coverage: round2(coverage) }
  if (!ranked.length || coverage < CHANNEL_COVERAGE_MIN) return { kind: 'uncovered', ...measured }
  if (runnerShare > CHANNEL_OTHER_SHARE_MAX) return { kind: 'mixed', ...measured }
  if (topShare < CHANNEL_OWN_SHARE_MIN) return { kind: 'ambiguous', ...measured }
  return { kind: 'resolved', cluster: ranked[0][0], share: topShare, ...measured }
}

function isUnresolved(turn: Turn): boolean {
  if (turn.speakerAttribution === 'unresolved') return true
  if (typeof turn.speakerAttribution === 'string') return false
  if (typeof turn.speakerAssignment === 'string' && turn.speakerAssignment.startsWith('unresolved')) return true
  return turn.speakerAttribution === undefined && /unresolved|unknown/i.test(String(turn.speaker ?? ''))
}

function resolvedTurn(turn: Turn, channel: ChannelIndex, cluster: string, share: number, model: string, scopeId: string): Turn {
  const { diarizationStatus, speakerAssignment, ...rest } = turn
  return {
    ...rest,
    ...(diarizationStatus !== undefined ? { providerDiarizationStatus: diarizationStatus } : {}),
    ...(speakerAssignment !== undefined ? { providerSpeakerAssignment: speakerAssignment } : {}),
    speaker: `ch${channel}:${cluster}`,
    speakerAttribution: 'acoustic',
    speakerConfidence: round2(share),
    speakerAssignment: 'channel-acoustic-cluster',
    speakerScope: 'recording-channel',
    speakerScopeId: `${scopeId}:ch${channel}`,
    modelSpeakerLabel: cluster,
    diarizationModel: model
  }
}

interface TimedWord { word: string; start: number; end: number }

/** Real model word timestamps whose tokens reproduce the turn text exactly; anything else cannot be split. */
function timedWords(turn: Turn, start: number, end: number): TimedWord[] | null {
  if (turn.timestampSource !== 'model-word-timestamps' || !Array.isArray(turn.words) || turn.words.length < 2) return null
  if (typeof turn.text !== 'string') return null
  let previous = -Infinity
  let previousEnd = -Infinity
  for (const word of turn.words as TimedWord[]) {
    if (!word || typeof word.word !== 'string' || !word.word.trim() || !Number.isFinite(word.start) ||
        !Number.isFinite(word.end) || word.end <= word.start || word.start < previous || word.end < previousEnd) return null
    previous = word.start
    previousEnd = word.end
  }
  const words = turn.words as TimedWord[]
  if (words.some(word => word.start < start - 0.05 || word.end > end + 0.05)) return null
  if (words.map(word => word.word.trim()).join(' ') !== normalizeText(turn.text)) return null
  return words
}

const NONE = Symbol('no-cluster')
const MULTI = Symbol('overlapping-clusters')

/**
 * Divides a turn only when every word falls inside exactly one cluster of this
 * channel (a silent word between two words of one cluster is bridged) and each
 * resulting piece independently passes the ownership rule. Pieces are built from
 * the original word tokens; no text is interpolated.
 */
function splitTurn(turn: Turn, channel: ChannelIndex, clusters: Map<string, Interval[]>, start: number, end: number,
  model: string, scopeId: string): Turn[] | null {
  const words = timedWords(turn, start, end)
  if (!words) return null
  const marks: Array<string | typeof NONE | typeof MULTI> = words.map(word => {
    const middle = (word.start + word.end) / 2
    const covering = [...clusters].filter(([, intervals]) => intervals.some(([a, b]) => middle >= a && middle <= b)).map(([name]) => name)
    return covering.length === 1 ? covering[0] : covering.length === 0 ? NONE : MULTI
  })
  if (marks.includes(MULTI)) return null
  for (let index = 0; index < marks.length; index++) {
    if (marks[index] !== NONE) continue
    const before = marks[index - 1]
    const after = marks.slice(index + 1).find(mark => mark !== NONE)
    if (typeof before !== 'string' || typeof after !== 'string' || before !== after) return null
    marks[index] = before
  }
  const groups: Array<{ cluster: string; words: TimedWord[] }> = []
  words.forEach((word, index) => {
    const cluster = marks[index] as string
    const last = groups.at(-1)
    if (last && last.cluster === cluster) last.words.push(word)
    else groups.push({ cluster, words: [word] })
  })
  if (groups.length < 2) return null
  const pieces: Turn[] = []
  for (const [index, group] of groups.entries()) {
    const pieceStart = group.words[0].start
    const pieceEnd = group.words[group.words.length - 1].end
    if (!(pieceEnd > pieceStart)) return null
    const verdict = assess(clusters, pieceStart, pieceEnd)
    if (verdict.kind !== 'resolved' || verdict.cluster !== group.cluster) return null
    pieces.push({
      ...resolvedTurn(turn, channel, group.cluster, verdict.share, model, scopeId),
      text: group.words.map(word => word.word.trim()).join(' '),
      start: pieceStart, end: pieceEnd, words: group.words,
      speakerSplit: { kind: 'word-aligned', index, parts: groups.length, originalStart: turn.start, originalEnd: turn.end }
    })
  }
  return pieces
}

export interface ComposeResult { speakers: string; changed: boolean; summary: ComposeSummary }

/**
 * Pure composition of ASR turns with per-channel diarization. Text, times,
 * source channel and channel provenance are preserved; only unresolved turns
 * can gain a channel-scoped anonymous label. Turns from different channels are
 * never compared with each other, so simultaneous speech stays simultaneous.
 */
export function composeChannelSpeakers(speakersJson: string, evidence: ReadonlyMap<number, ChannelEvidence>,
  scopeId: string): ComposeResult {
  const summary = emptySummary()
  let parsed: unknown
  try { parsed = JSON.parse(speakersJson) } catch { return { speakers: speakersJson, changed: false, summary } }
  if (!Array.isArray(parsed)) return { speakers: speakersJson, changed: false, summary }
  const clusters = new Map<number, Map<string, Interval[]>>()
  for (const [channel, item] of evidence) clusters.set(channel, buildClusters(item.segments))
  const output: unknown[] = []
  let changed = false
  let divided = false
  const note = (reason: UnresolvedReason, channel: ChannelIndex, start: number, end: number, measured?: Verdict) => {
    summary.unresolved[reason]++
    if (summary.cases.length < MAX_REPORTED_CASES) {
      summary.cases.push({ sourceChannel: channel, start, end, reason, topShare: measured?.topShare ?? 0,
        runnerShare: measured?.runnerShare ?? 0, coverage: measured?.coverage ?? 0 })
    }
  }
  for (const raw of parsed) {
    if (!raw || typeof raw !== 'object') { output.push(raw); continue }
    const turn = raw as Turn
    const channel = turn.sourceChannel
    if (channel !== 0 && channel !== 1) { summary.noChannel++; output.push(turn); continue }
    if (!isUnresolved(turn)) { summary.alreadyAttributed++; output.push(turn); continue }
    const start = typeof turn.start === 'number' ? turn.start : NaN
    const end = typeof turn.end === 'number' ? turn.end : NaN
    if (turn.speakerAssignment === 'unresolved-mixed-or-context') {
      note('provider-mixed', channel, start, end)
      output.push(turn)
      continue
    }
    const channelClusters = clusters.get(channel)
    const model = evidence.get(channel)?.model
    if (!channelClusters || !model) { note('no-evidence', channel, start, end); output.push(turn); continue }
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      note('invalid-interval', channel, start, end)
      output.push(turn)
      continue
    }
    // Real word timestamps are checked first: a dominant or even uncovered whole-turn interval can hide a speaker switch.
    const pieces = splitTurn(turn, channel, channelClusters, start, end, model, scopeId)
    if (pieces) {
      output.push(...pieces)
      summary.split++
      summary.resolved += pieces.length
      changed = divided = true
      continue
    }
    const verdict = assess(channelClusters, start, end)
    const words = timedWords(turn, start, end)
    const wordClusters = new Set((words ?? []).flatMap(word => [...channelClusters]
      .filter(([, intervals]) => overlapSeconds(intervals, word.start, word.end) > 0).map(([cluster]) => cluster)))
    // If a switch is measured but cannot be divided safely, do not overwrite
    // the minority voice with the whole-turn majority.
    if (wordClusters.size > 1) {
      note('mixed', channel, start, end, verdict)
      output.push(turn)
      continue
    }
    if (verdict.kind === 'resolved') {
      output.push(resolvedTurn(turn, channel, verdict.cluster, verdict.share, model, scopeId))
      summary.resolved++
      changed = true
      continue
    }
    note(verdict.kind, channel, start, end, verdict)
    output.push(turn)
  }
  if (divided && output.every(row => row && typeof row === 'object' && Number.isFinite(Number((row as Turn).start)))) {
    output.sort((a, b) => Number((a as Turn).start) - Number((b as Turn).start) ||
      Number((a as Turn).sourceChannel ?? 0) - Number((b as Turn).sourceChannel ?? 0))
  }
  return { speakers: changed ? JSON.stringify(output) : speakersJson, changed, summary }
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

interface CachedChannelDiarization {
  version: 1
  sourceChannel: ChannelIndex
  model: string
  modelVersion?: string
  device?: string
  host?: string
  hostJobId?: string
  trackSeconds: number
  /** Anonymous time spans only. Embeddings are never stored here. */
  segments: ChannelSegment[]
}

export interface ChannelDiarizationStore {
  read(recordingId: string, stage: string, fingerprint: string): unknown
  save(recordingId: string, stage: string, fingerprint: string, value: unknown): void
}

/** The slice of diarizeOnModelHost this stage depends on; the segment list is validated here, not trusted. */
export type ChannelDiarizeFn = (
  audioPath: string,
  settings: { url: string; token: string },
  options: { timeoutMs: number; shouldContinue?: () => boolean; model?: string; recordingId?: string }
) => Promise<{ model: string; modelVersion?: string; device?: string; host?: string; hostJobId?: string; segments: unknown }>

export interface ChannelDiarizationDeps {
  diarize?: ChannelDiarizeFn
  prepare?: typeof prepareStoredAudioChannels
  store?: ChannelDiarizationStore
}

export interface ChannelDiarizationInput {
  recordingId: string
  filePath: string
  /** Hash of the source the ASR ran on. A different source at prepare time fails closed. */
  audioSha256: string
  speakersJson: string | undefined
  activeChannels: ReadonlyArray<number>
  plan: Extract<ChannelDiarizationPlan, { enabled: true }>
  shouldContinue: () => boolean
  tmpRoot: string
  mapping?: RecordedAudioRoleMapping
  /** Already-split mono tracks owned by the caller (legacy wrapped sources); never cleaned here. */
  preparedTracks?: RecordedAudioChannel[]
}

export interface ChannelReport {
  sourceChannel: number
  status: 'completed' | 'unavailable'
  source?: 'checkpoint' | 'remote'
  reason?: string
  segmentCount?: number
  clusterCount?: number
  hostJobId?: string
}

export interface ChannelDiarizationOutcome {
  status: 'completed' | 'partial' | 'unavailable' | 'skipped'
  reason?: string
  model: string
  speakers: string | undefined
  changed: boolean
  channels: ChannelReport[]
  summary: ComposeSummary
}

const defaultStore: ChannelDiarizationStore = {
  read: (recordingId, stage, fingerprint) => readStageCheckpoint<unknown>(recordingId, stage, fingerprint),
  save: (recordingId, stage, fingerprint, value) => saveStageCheckpoint(recordingId, stage, fingerprint, value)
}

const stageName = (channel: number) => `channel-diarization-${channel}`

/** Audio hash, channel, diarizer model and split transform: the ASR checkpoint is never part of this key. */
export function channelDiarizationFingerprint(audioSha256: string, channel: number, model: string): string {
  return createHash('sha256')
    .update(JSON.stringify([CHECKPOINT_VERSION, audioSha256, channel, model, STORED_AUDIO_TRANSFORM_VERSION]))
    .digest('hex')
}

function validSegments(value: unknown, trackSeconds: number): ChannelSegment[] | string {
  if (!Number.isFinite(trackSeconds) || trackSeconds <= 0) return 'Channel audio duration is invalid'
  if (!Array.isArray(value)) return 'Diarizer returned no segment list'
  const segments: ChannelSegment[] = []
  for (const row of value as Array<Record<string, unknown>>) {
    const speaker = typeof row?.speaker === 'string' ? row.speaker.trim() : ''
    const start = row?.start
    const end = row?.end
    if (!speaker || typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start) || !Number.isFinite(end) ||
        start < 0 || end <= start || (Number.isFinite(trackSeconds) && end > trackSeconds + 0.5)) {
      return 'Diarizer returned a segment outside its channel audio'
    }
    segments.push({ start, end, speaker })
  }
  return segments
}

function readCached(store: ChannelDiarizationStore, recordingId: string, channel: ChannelIndex, model: string,
  fingerprint: string): CachedChannelDiarization | undefined {
  let value: unknown
  try { value = store.read(recordingId, stageName(channel), fingerprint) } catch { return undefined }
  const cached = value as CachedChannelDiarization | undefined
  if (!cached || cached.version !== 1 || cached.sourceChannel !== channel || cached.model !== model) return undefined
  const segments = validSegments(cached.segments, cached.trackSeconds)
  return typeof segments === 'string' ? undefined : { ...cached, segments }
}

const cancelled = () => new TranscriptionCancelledError('Channel diarization cancelled')

/**
 * Runs after the ASR transcript is durable. Reuses per-channel checkpoints,
 * prepares the physically split tracks only when a channel is missing, uploads
 * each active channel once, and labels turns from same-channel evidence. A
 * missing or failing diarizer degrades with a reason and leaves the transcript
 * untouched; there is no local fallback. Cancellation throws after cleaning
 * the temporary tracks this call created.
 */
export async function runChannelDiarization(input: ChannelDiarizationInput,
  deps: ChannelDiarizationDeps = {}): Promise<ChannelDiarizationOutcome> {
  const diarize = deps.diarize ?? diarizeOnModelHost
  const prepare = deps.prepare ?? prepareStoredAudioChannels
  const store = deps.store ?? defaultStore
  const { plan } = input
  const base = { model: plan.model, speakers: input.speakersJson, changed: false, channels: [] as ChannelReport[], summary: emptySummary() }
  const unavailable = (reason: string, channels: ChannelReport[] = []): ChannelDiarizationOutcome =>
    ({ ...base, status: 'unavailable', reason, channels })

  const active = [...input.activeChannels]
  if (!active.length || active.length > 2 || new Set(active).size !== active.length ||
      active.some(channel => channel !== 0 && channel !== 1)) {
    return unavailable('Unknown source-channel scope; no audio was prepared or sent')
  }
  if (!input.speakersJson) return { ...base, status: 'skipped', reason: 'The transcript has no speaker turns' }
  try {
    const turns: unknown = JSON.parse(input.speakersJson)
    if (!Array.isArray(turns) || !turns.length) return { ...base, status: 'skipped', reason: 'Invalid or empty transcript turns' }
  } catch { return { ...base, status: 'skipped', reason: 'Invalid transcript JSON' } }
  if (!input.shouldContinue()) throw cancelled()

  const channels: ChannelReport[] = []
  const evidence = new Map<number, ChannelEvidence>()
  const missing: ChannelIndex[] = []
  for (const channel of active as ChannelIndex[]) {
    const cached = readCached(store, input.recordingId, channel, plan.model,
      channelDiarizationFingerprint(input.audioSha256, channel, plan.model))
    if (cached) {
      evidence.set(channel, { sourceChannel: channel, model: cached.model, segments: cached.segments })
      channels.push({ sourceChannel: channel, status: 'completed', source: 'checkpoint', segmentCount: cached.segments.length,
        clusterCount: new Set(cached.segments.map(row => row.speaker)).size, hostJobId: cached.hostJobId })
    } else missing.push(channel)
  }

  if (missing.length) {
    let cleanup: (() => Promise<void>) | undefined
    try {
      let tracks = input.preparedTracks
      let blocked: string | undefined
      if (!tracks) {
        // The cleanup is captured inside the action: the eligibility wrapper throws after a late
        // cancellation and would otherwise drop the handle to the temporary directory.
        const prepared = await withAudioEligibility(input.shouldContinue, async signal => {
          const result = await prepare(input.filePath, input.tmpRoot, { signal, mapping: input.mapping })
          cleanup = result.cleanup
          return result
        })
        if (prepared.layout.originalSha256 !== input.audioSha256) {
          blocked = 'The audio source changed since the transcript was made; no audio was sent'
        } else tracks = prepared.tracks
      }
      let hostDown: string | undefined
      for (const channel of missing) {
        const fail = (reason: string) => channels.push({ sourceChannel: channel, status: 'unavailable', reason })
        if (blocked) { fail(blocked); continue }
        if (hostDown) { fail(hostDown); continue }
        const track = tracks?.find(row => row.channelIndex === channel)
        if (!track?.path) { fail('The split audio for this channel is unavailable'); continue }
        try {
          if (!input.shouldContinue()) throw cancelled()
          const result = await diarize(track.path, { url: plan.url, token: plan.token }, {
            timeoutMs: plan.timeoutMs, shouldContinue: input.shouldContinue, model: plan.model, recordingId: input.recordingId,
            ...(plan.waitWhileHostBusy === undefined ? {} : { waitWhileHostBusy: plan.waitWhileHostBusy })
          })
          if (!input.shouldContinue()) throw cancelled()
          if (result.model !== plan.model) { fail(`The host returned ${result.model}, not ${plan.model}; its labels were discarded`); continue }
          const segments = validSegments(result.segments, track.durationSeconds)
          if (typeof segments === 'string') { fail(segments); continue }
          const cached: CachedChannelDiarization = {
            version: 1, sourceChannel: channel, model: result.model, modelVersion: result.modelVersion, device: result.device,
            host: result.host, hostJobId: result.hostJobId, trackSeconds: track.durationSeconds, segments
          }
          store.save(input.recordingId, stageName(channel), channelDiarizationFingerprint(input.audioSha256, channel, plan.model), cached)
          evidence.set(channel, { sourceChannel: channel, model: result.model, segments })
          channels.push({ sourceChannel: channel, status: 'completed', source: 'remote', segmentCount: segments.length,
            clusterCount: new Set(segments.map(row => row.speaker)).size, hostJobId: result.hostJobId })
        } catch (error) {
          if (error instanceof TranscriptionCancelledError || !input.shouldContinue()) throw cancelled()
          const reason = error instanceof Error ? error.message : String(error)
          if (error instanceof Error && error.name === 'ModelHostUnavailableError') hostDown = reason
          fail(reason)
        }
      }
    } finally {
      await cleanup?.()
    }
  }

  channels.sort((a, b) => a.sourceChannel - b.sourceChannel)
  const failed = channels.filter(row => row.status === 'unavailable')
  const reason = failed.length ? failed.map(row => `channel ${row.sourceChannel}: ${row.reason}`).join('; ') : undefined
  if (!evidence.size) return unavailable(reason ?? 'No channel produced diarization', channels)
  const composed = composeChannelSpeakers(input.speakersJson, evidence, `${input.recordingId}:${input.audioSha256.slice(0, 16)}`)
  return {
    status: failed.length ? 'partial' : 'completed', ...(reason ? { reason } : {}), model: plan.model,
    speakers: composed.speakers, changed: composed.changed, channels, summary: composed.summary
  }
}
