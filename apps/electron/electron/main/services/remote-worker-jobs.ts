import { AsyncLocalStorage } from 'node:async_hooks'
import { modelHostFetch } from './model-host-transport'
import { createHash, randomUUID } from 'crypto'
import { createReadStream } from 'fs'
import { stat } from 'fs/promises'
import { extname } from 'path'

type InputScope = { id: string; recordingId: string; path: string; held?: {
  base: string; hash: string; id: string; release: () => Promise<void>
} }
const pipeline = new AsyncLocalStorage<InputScope>()

/** Never reuse another attempt's source, including an identical file in a different recording. */
export async function withRemoteInput<T>(recordingId: string, path: string, run: () => Promise<T>): Promise<T> {
  const scope: InputScope = { id: randomUUID(), recordingId, path }
  try { return await pipeline.run(scope, run) }
  finally { await scope.held?.release() }
}

export const REMOTE_ASR_WINDOW_MODE = 'silero-windows-v1' as const
export type RemoteAsrWindowPolicy = Partial<Record<'paddingMs' | 'silenceMs' | 'minSpeechMs', number>>
export interface RemoteAsrSegmentation {
  segmentation?: typeof REMOTE_ASR_WINDOW_MODE
  speechWindowPolicy?: RemoteAsrWindowPolicy
}

function normalizeWindowPolicy(policy: RemoteAsrWindowPolicy = {}): RemoteAsrWindowPolicy {
  const normalized: RemoteAsrWindowPolicy = {}
  for (const key of ['paddingMs', 'silenceMs', 'minSpeechMs'] as const) {
    const value = policy[key]
    if (value === undefined) continue
    if (!Number.isSafeInteger(value) || value < 0 || value > 2000) throw new Error('Invalid ASR speech window timing')
    normalized[key] = value
  }
  return normalized
}

export interface RemoteJobIdentity {
  key: string; id?: string; restartTerminal?: boolean;
  request?: { base: string; audioHash: string; bytes?: number; model: string; stage: 'diarization' | 'vad' | 'transcription' | 'alignment'; language?: string; recordingId?: string; channelMode?: 'separate'; channelMap?: RemoteAudioChannelMap; activeChannels?: Array<0 | 1>; sourceContext?: RemoteJobSourceContext } & RemoteAsrSegmentation;
  observedStatus?: string
}
export interface RemoteJobSourceContext {
  localRecordingId?: string
  remoteRecordingId?: string
  sourceAudioHash: string
  sourceTrackId: string
  sourceChannelIndex: 0 | 1
  transformVersion: string
  activeChannels: Array<0 | 1>
}
export interface RemoteJobStore {
  load(key: string): RemoteJobIdentity | undefined
  save(key: string, identity: RemoteJobIdentity): void
  loadResult?(key: string): unknown
  saveResult?(key: string, result: unknown): void
}
type Job = { pipelineMismatch?: boolean; id: string; status: string; audioHash: string; result?: unknown; resultHash?: string; error?: string }

const canRestartTerminal = (status?: string) => status === 'failed' || status === 'cancelled' || status === 'interrupted'

export class RemoteWorkerNotFoundError extends Error {
  readonly automaticRetryAllowed = false
  readonly remoteJobNeedsReconciliation: boolean

  constructor(readonly resource: 'capabilities' | 'admission' | 'job', hasUnconfirmedAudio: boolean) {
    const detail = resource === 'capabilities' ? 'The paired Model Host does not expose job capabilities (HTTP 404). Check its address and version.'
      : resource === 'admission' ? 'The paired Model Host refused job creation (HTTP 404). Check its address and version.'
        : 'The paired Model Host cannot find the saved job (HTTP 404). Check the host and pairing used for this job.'
    super(detail + (hasUnconfirmedAudio ? ' Reconcile the saved job before trying another engine.' : '') +
      ' Automatic retry disabled')
    this.name = 'RemoteWorkerNotFoundError'
    this.remoteJobNeedsReconciliation = hasUnconfirmedAudio
  }
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
/** How long to wait before offering the upload again to a host busy with another job. */
const HOST_BUSY_RETRY_MS = 1000
export type RemoteAudioChannelMap = Array<{ sourceChannel: 0 | 1; role: 'unknown' | 'microphone' | 'system'; evidence: 'unverified' | 'firmware-manifest' | 'user-confirmed' }>

/** Shared key for normal jobs and verified imports of an already-created job. */
export function remoteWorkerRequestKey(input: {
  base: string; audioHash: string; model: string; stage: 'diarization' | 'vad' | 'transcription' | 'alignment';
  language?: string; channelMode?: 'separate'; channelMap?: RemoteAudioChannelMap; activeChannels?: Array<0 | 1>;
  /** Local-only namespace salt. It is hashed into the lookup key and never sent to the host. */
  identitySalt?: string
} & RemoteAsrSegmentation): string {
  const base = input.base.replace(/\/+$/, '')
  const channelMap = input.channelMap?.map(row => ({ ...row })).sort((a, b) => a.sourceChannel - b.sourceChannel)
  const activeChannels = input.activeChannels?.slice().sort()
  return digest(JSON.stringify([base, input.audioHash, input.model, input.stage,
    ...(input.stage === 'transcription' ? [input.language || 'es'] : []),
    ...(input.channelMode ? ['channels-v1', input.channelMode, channelMap ?? [], activeChannels ?? null] : []),
    ...(input.segmentation ? [input.segmentation, normalizeWindowPolicy(input.speechWindowPolicy)] : []),
    ...(input.identitySalt === undefined ? [] : ['local-identity-salt-v1', input.identitySalt])]))
}

/** No local fallback or duplicate execution after an uncertain network outcome. */
export async function runRemoteWorkerJob(input: {
  path: string; base: string; token: string; model: string; timeoutMs: number;
  stage?: 'diarization' | 'vad' | 'transcription' | 'alignment'; language?: string; recordingId?: string;
  channelMode?: 'separate'; channelMap?: RemoteAudioChannelMap; activeChannels?: Array<0 | 1>;
  /** Local checkpoint namespace only; never copied into a request or host source context. */
  identitySalt?: string;
  sensitivity?: 'high' | 'standard' | 'low' | 'adaptive' | null
  shouldContinue?: () => boolean; store: RemoteJobStore; fetchFn?: typeof fetch;
  /**
   * The host runs one job at a time and refuses an upload with 429 while another runs,
   * leaving this job awaiting-upload. With this set, the upload is tried again until the
   * host takes it or the timeout passes; without it, the caller gets the refusal at once.
   */
  waitWhileHostBusy?: boolean
} & RemoteAsrSegmentation): Promise<unknown> {
  if (input.recordingId !== undefined && (typeof input.recordingId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(input.recordingId))) {
    throw new Error('Invalid recording identity')
  }
  const url = new URL(input.base)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('Remote worker requires HTTPS outside loopback. Configure a trusted host certificate before sending audio.')
  }
  const base = input.base.replace(/\/+$/, '')
  const stage = input.stage ?? 'diarization'
  if ((input.segmentation && (input.segmentation !== REMOTE_ASR_WINDOW_MODE || stage !== 'transcription')) ||
      (input.speechWindowPolicy && !input.segmentation)) throw new Error('Invalid remote ASR speech window mode')
  const windowing = input.segmentation ? { segmentation: input.segmentation,
    speechWindowPolicy: normalizeWindowPolicy(input.speechWindowPolicy) } : {}
  const language = stage === 'transcription' ? input.language || 'es' : input.language
  if (input.channelMode && (input.channelMode !== 'separate' || stage !== 'transcription')) throw new Error('Invalid remote channel mode')
  const channelMap = input.channelMap?.map(row => ({ ...row })).sort((a, b) => a.sourceChannel - b.sourceChannel)
  const activeChannels = input.activeChannels?.slice().sort()
  if (activeChannels && (!input.channelMode || !activeChannels.length || activeChannels.length > 2 ||
    new Set(activeChannels).size !== activeChannels.length || activeChannels.some(index => ![0, 1].includes(index)))) throw new Error('Invalid active source channels')
  if (channelMap && (!input.channelMode || channelMap.length > 2 || new Set(channelMap.map(row => row.sourceChannel)).size !== channelMap.length ||
      channelMap.some(row => ![0, 1].includes(row.sourceChannel) || !['unknown', 'microphone', 'system'].includes(row.role) ||
        !['unverified', 'firmware-manifest', 'user-confirmed'].includes(row.evidence) || (row.role !== 'unknown' && row.evidence === 'unverified')))) {
    throw new Error('Invalid remote channel map')
  }
  const fetchFn = input.fetchFn || fetch
  const headers = { authorization: `Bearer ${input.token}` }
  const cancelled = () => input.shouldContinue?.() === false
  const deadline = Date.now() + input.timeoutMs
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(input.path)) {
    if (cancelled()) throw new Error('Local processing cancelled')
    hash.update(chunk)
  }
  const audioHash = hash.digest('hex')
  const bytes = (await stat(input.path)).size
  const identitySalt = input.sensitivity ? JSON.stringify([input.identitySalt, 'silero', input.sensitivity]) : input.identitySalt
  const lookup = remoteWorkerRequestKey({ base, audioHash, model: input.model, stage, language: input.language, ...windowing,
    ...(input.channelMode ? { channelMode: input.channelMode, channelMap, activeChannels } : {}),
    ...(identitySalt === undefined ? {} : { identitySalt }) })
  let identity = input.store.load(lookup)
  if (identity?.request?.recordingId && identity.request.recordingId !== input.recordingId) {
    throw new Error('Remote worker recording identity mismatch; retained original job')
  }
  if (identity?.request && (identity.request.base !== base || identity.request.audioHash !== audioHash ||
      identity.request.model !== input.model || identity.request.stage !== stage ||
      (stage === 'transcription' && (identity.request.language || 'es') !== language) ||
      (identity.request.bytes !== undefined && identity.request.bytes !== bytes) ||
      identity.request.segmentation !== input.segmentation ||
      JSON.stringify(normalizeWindowPolicy(identity.request.speechWindowPolicy)) !== JSON.stringify(windowing.speechWindowPolicy ?? {}))) {
    throw new Error('Remote worker request identity mismatch; retained original job')
  }
  const savedResult = input.store.loadResult?.(lookup)
  if (savedResult) {
    const result = savedResult as Record<string, unknown>
    validateRemoteResult(result, stage, input.model, input.sensitivity)
    validateChannelResult(result, input.channelMode, audioHash, channelMap, activeChannels)
    validateRemoteAsrWindows(result, input.segmentation, input.channelMode)
    return savedResult
  }
  const request = async (path: string, init: RequestInit = {}) => {
    const response = await modelHostFetch(base + path, { ...init, redirect: 'error', headers: { ...headers, ...init.headers },
      signal: init.signal || AbortSignal.timeout(10000) }, fetchFn)
    if (response.status === 404) {
      const resource = path === '/v1/capabilities' ? 'capabilities' : path === '/v1/jobs' ? 'admission' : 'job'
      // A different valid pairing can receive the same 404 as a missing job.
      // Preserve its identity and block another engine unless its prior terminal state was observed.
      throw new RemoteWorkerNotFoundError(resource, Boolean(identity?.id && !canRestartTerminal(identity.observedStatus)))
    }
    if (!response.ok) throw new Error(`Remote worker HTTP ${response.status}; retained job identity for resume`)
    return response.json()
  }
  const capability = await request('/v1/capabilities')
  if (input.sensitivity && capability.sileroSensitivity !== true) throw Error('Update the paired service for Silero sensitivity')
  const current = pipeline.getStore()
  const scope = capability.pipelineInputSeconds === 60 && current && current.recordingId === input.recordingId &&
    current.path === input.path && (stage === 'vad' || stage === 'transcription') ? current : undefined
  if (capability.protocolVersion !== 1 || !capability.stages?.includes(stage) ||
      !capability.models?.includes(input.model)) throw new Error('Remote worker does not support the selected stage/model')
  if (input.channelMode && (capability.audioChannels?.version !== 1 || capability.audioChannels?.separate !== true || capability.audioChannels?.maxChannels !== 2)) {
    throw new Error('Remote host does not support preserved audio channels; no upload or mono fallback was started')
  }
  if (input.segmentation && !capability.asrSegmentation?.includes(input.segmentation)) {
    throw new Error('Remote host has not qualified speech window ASR; no upload was started')
  }
  if (activeChannels && capability.audioChannels?.activeChannelSelection !== true) throw new Error('Remote host cannot preserve quiet-channel selection; no upload was started')
  // The readiness check is read-only. A failed capability fetch must not
  // leave a new identity that looks like an attempted upload.
  const recordingId = identity ? identity.request?.recordingId : input.recordingId
  identity ??= { key: randomUUID() }
  identity.request = { base, audioHash, bytes, model: input.model, stage, language, ...windowing, ...(recordingId ? { recordingId } : {}),
    ...(identity.request?.sourceContext ? { sourceContext: identity.request.sourceContext } : {}),
    ...(input.channelMode ? { channelMode: input.channelMode, channelMap: channelMap ?? [], ...(activeChannels ? { activeChannels } : {}) } : {}) }
  input.store.save(lookup, identity) // Durable intent precedes every network mutation.
  let initialJob: Job | undefined
  if (identity.id) {
    try {
      initialJob = await request(`/v1/jobs/${identity.id}`) as Job
    } catch (error) {
      // The stored terminal receipt is required when a successful GET can no
      // longer establish it. A 404 by itself never authorizes replacement.
      if (!(error instanceof RemoteWorkerNotFoundError && error.resource === 'job' &&
          identity.restartTerminal && canRestartTerminal(identity.observedStatus))) throw error
    }
    if (identity.restartTerminal) {
      if (!initialJob || canRestartTerminal(initialJob.status)) {
        identity = { key: randomUUID(), request: { ...identity.request, ...(input.recordingId ? { recordingId: input.recordingId } : {}) } }
      } else identity = { ...identity, restartTerminal: false }
      input.store.save(lookup, identity)
    }
  }
  const freshInput = !identity.id && !identity.observedStatus
  if (!identity.id) {
    initialJob = await request('/v1/jobs', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idempotencyKey: identity.key, ...(scope && { pipelineId: scope.id }), ...(identity.request?.recordingId ? { recordingId: identity.request.recordingId } : {}), audioHash, bytes, model: input.model,
        stage, ...windowing, ...(input.sensitivity && { sensitivity: input.sensitivity }), ...(stage === 'transcription' ? { language: input.language || 'es' } : {}),
        ...(input.channelMode ? { channelMode: input.channelMode, channelMap: channelMap ?? [], ...(activeChannels ? { activeChannels } : {}) } : {}), extension: extname(input.path) || '.wav' }) }) as Job
    if (!/^[a-f0-9-]{36}$/.test(initialJob.id)) throw new Error('Remote worker returned an invalid job identity')
    identity.id = initialJob.id
    input.store.save(lookup, identity)
  }
  if (!initialJob) throw new Error('Remote worker did not return a job')
  const currentPipeline = freshInput && !initialJob.pipelineMismatch
  let job: Job = initialJob
  const cancel = async () => {
    await request(`/v1/jobs/${identity.id}/cancel`, { method: 'POST' })
    const cancelDeadline = Date.now() + 10000
    while (Date.now() < cancelDeadline) {
      const observed = await request(`/v1/jobs/${identity.id}`) as Job
      if (['completed', 'failed', 'cancelled', 'interrupted'].includes(observed.status)) {
        if (observed.status !== 'completed') input.store.save(lookup, { ...identity, observedStatus: observed.status })
        throw new Error(`Remote worker stopped (${observed.status}); automatic retry disabled`)
      }
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    throw new Error('Remote cancellation not confirmed; retained job identity for reconciliation; automatic retry disabled')
  }
  if (cancelled()) return cancel()
  const admissionDeadline = Math.min(deadline, Date.now() + 60_000)
  for (let attempt = 0; job.status === 'awaiting-upload'; attempt++) {
    if (attempt > 0) {
      // Only reached with waitWhileHostBusy, after the host said this job still has no input.
      // The host refuses a second upload with 409 once it accepted one, so trying again is safe.
      if (Date.now() + HOST_BUSY_RETRY_MS >= admissionDeadline) {
        throw new Error('Remote worker timeout: the host stayed busy with another job; retained job identity for resume')
      }
      await new Promise(resolve => setTimeout(resolve, HOST_BUSY_RETRY_MS))
      if (cancelled()) return cancel()
    }
    if (identity.observedStatus) {
      delete identity.observedStatus
      input.store.save(lookup, identity)
    }
    const controller = new AbortController()
    const watch = setInterval(() => { if (cancelled() || Date.now() >= deadline) controller.abort() }, 250)
    let body: ReturnType<typeof createReadStream> | undefined
    let hostBusy = false
    try {
      if (currentPipeline && scope?.held && scope.held.base === base && scope.held.hash === audioHash) {
        job = await request(`/v1/jobs/${identity.id}/reuse`, { method: 'POST', signal: controller.signal,
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceId: scope.held.id }) })
        scope.held = undefined
        if (job.status !== 'awaiting-upload') break
      }
      body = createReadStream(input.path)
      // Node streams the file; no full recording Buffer is retained in Electron.
      job = await request(`/v1/jobs/${identity.id}/audio`, { method: 'PUT',
        body: body as unknown as BodyInit, duplex: 'half', signal: controller.signal,
        headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes) } } as RequestInit)
    } catch (error) {
      if (cancelled()) return cancel()
      // Only the host's busy refusal is worth waiting for; any other refusal ends here as before.
      hostBusy = /Remote worker HTTP 429[^0-9]/.test(error instanceof Error ? error.message : String(error))
      // The PUT may have committed even if its response was lost. Observe, never re-upload blindly.
      if (Date.now() >= deadline) throw new Error('Remote worker timeout; retained job identity for resume', { cause: error })
      job = await request(`/v1/jobs/${identity.id}`)
      if (job.status === 'awaiting-upload' && (!input.waitWhileHostBusy || !hostBusy)) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new Error(`Remote worker awaiting-upload: ${detail}; automatic retry disabled`, { cause: error })
      }
    } finally { clearInterval(watch); body?.destroy() }
    if (!input.waitWhileHostBusy || !hostBusy) break
  }
  for (;;) {
    if (cancelled()) return cancel()
    if (job.audioHash !== audioHash) throw new Error('Remote worker audio hash mismatch')
    if (job.status === 'completed') {
      if (!job.result || digest(JSON.stringify(job.result)) !== job.resultHash) throw new Error('Remote worker result hash mismatch')
      const result = job.result as Record<string, unknown>
      validateRemoteResult(result, stage, input.model, input.sensitivity)
      validateChannelResult(result, input.channelMode, audioHash, channelMap, activeChannels)
      validateRemoteAsrWindows(result, input.segmentation, input.channelMode)
      if (scope && currentPipeline && stage === 'vad') {
        const id = job.id
        scope.held = { base, hash: audioHash, id, release: async () => {
          try { await request(`/v1/jobs/${id}/release`, { method: 'POST', signal: AbortSignal.timeout(3000) }) }
          catch { /* The host also expires the scoped input independently. */ }
        } }
      }
      const verified = { ...result, hostJobId: job.id }
      input.store.saveResult?.(lookup, verified)
      identity.observedStatus = 'completed'
      input.store.save(lookup, identity)
      return verified
    }
    if (['failed', 'cancelled', 'interrupted', 'cleanup-failed', 'awaiting-upload'].includes(job.status)) {
      input.store.save(lookup, { ...identity, observedStatus: job.status })
      const detail = typeof job.error === 'string' ? job.error.trim().slice(-2000) : ''
      throw new Error(`Remote worker ${job.status}${detail ? `: ${detail}` : ''}; automatic retry disabled`)
    }
    if (Date.now() >= deadline) throw new Error('Remote worker timeout; retained job identity for resume')
    await new Promise(resolve => setTimeout(resolve, 1000))
    try { job = await request(`/v1/jobs/${identity.id}`) }
    catch (error) {
      if (error instanceof RemoteWorkerNotFoundError) throw error
      // Reconnect only to this durable job; the deadline still bounds waiting.
    }
  }
}

/** A host cannot satisfy a separate-channel request by silently returning a mixed transcript. */
export function validateChannelResult(result: Record<string, unknown>, mode?: 'separate', audioHash?: string,
  mapping: RemoteAudioChannelMap = [], activeChannels?: Array<0 | 1>): void {
  if (!mode) return
  const channels = Number(result.sourceChannels)
  const summaries = Array.isArray(result.channelResults) ? result.channelResults : []
  const segments = Array.isArray(result.segments) ? result.segments : []
  const seconds = Number(result.audioSeconds)
  const frames = Number(result.decodedFrames)
  if (result.channelMode !== 'separate' || ![1, 2].includes(channels) || summaries.length !== channels ||
      !Number.isFinite(seconds) || seconds <= 0 || !/^[a-f0-9]{64}$/.test(String(result.sourceAudioSha256)) ||
      (audioHash && result.sourceAudioSha256 !== audioHash) || result.decodedSampleRate !== 16000 ||
      !Number.isInteger(frames) || frames < 1 || Math.abs(frames / 16000 - seconds) > 0.00001 ||
      (activeChannels && JSON.stringify(result.activeChannels) !== JSON.stringify(activeChannels))) throw new Error('Remote worker did not preserve the requested audio channels')
  for (let channel = 0; channel < channels; channel++) {
    const summary = summaries.find(row => row?.sourceChannel === channel)
    const rows = segments.filter(row => row?.sourceChannel === channel)
    const expected = mapping.find(row => row.sourceChannel === channel) ?? { role: 'unknown', evidence: 'unverified' }
    if (activeChannels && !activeChannels.includes(channel as 0 | 1) && (rows.length || summary?.status !== 'no-activity-skip')) throw new Error('Remote worker processed an excluded quiet source channel')
    if (!summary || summary.segmentCount !== rows.length || rows.some(row => row.channelRole !== expected.role ||
        row.channelProvenance !== expected.evidence || !Number.isFinite(row.start) || !Number.isFinite(row.end) ||
        row.start < 0 || row.end <= row.start || row.end > seconds + 0.05)) {
      throw new Error('Remote worker returned inconsistent audio channel provenance')
    }
  }
  if (new Set(summaries.map(row => row?.sourceChannel)).size !== channels ||
      segments.some(row => !Number.isInteger(row?.sourceChannel) || row.sourceChannel < 0 || row.sourceChannel >= channels)) {
    throw new Error('Remote worker returned invalid audio channel indexes')
  }
}

export function validateRemoteResult(result: Record<string, unknown>, stage: string, model: string, sensitivity?: string | null): void {
  if (sensitivity && result.sensitivity !== sensitivity) throw Error('Unconfirmed Silero sensitivity')
  if (stage === 'transcription' && result.diarizationStatus === 'degraded') {
    const segments = Array.isArray(result.segments) ? result.segments : []
    const missing = segments.filter(s => s?.diarizationStatus === 'unavailable')
    if (!Number.isInteger(result.diarizationUnavailableSegments) || missing.length < 1
      || result.diarizationUnavailableSegments !== missing.length || result.speakerEmbeddingsAvailable !== false
      || missing.some(s => s.speaker !== 'Speaker unresolved' || s.speakerAttribution !== 'unresolved'
        || s.speakerConfidence !== 0 || s.modelSpeakerLabel !== undefined || s.speakerScope !== undefined)) {
      throw new Error('Remote worker returned inconsistent unavailable diarization metadata; automatic retry disabled')
    }
  }
  const silero = model === 'silero-6.2-stereo'
  if (stage === 'vad' && (model === 'energy-vad-stereo-v2' || silero)) {
    const tracks = result.tracks
    if (result.model !== model || result.modelVersion !== (silero ? '6.2' : '2') || !Array.isArray(tracks) || tracks.length !== 2 ||
        tracks.some((track, i) => track?.sourceChannel !== i || track.durationSeconds !== result.durationSeconds)) {
      throw new Error('Remote worker returned inconsistent VAD tracks')
    }
    for (const track of tracks) validateRemoteResult(track, 'vad', silero ? 'silero-6.2-mono' : 'energy-vad-safety-v1', sensitivity)
    return
  }
  if (stage === 'vad') {
    const duration = Number(result.durationSeconds)
    let cursor = 0
    let active = 0
    const valid = Array.isArray(result.activityIntervals) && result.activityIntervals.every(span => {
      if (!span || !Number.isFinite(span.start) || !Number.isFinite(span.end) || span.start < cursor ||
          span.end <= span.start || span.end > duration || !Number.isFinite(span.duration) ||
          Math.abs(span.duration - (span.end - span.start)) > 0.0001) return false
      cursor = span.end
      active += span.duration
      return true
    })
    if (!valid || !Number.isFinite(result.nonSilentSeconds) || !Number.isFinite(result.nonSilentRatio) ||
        Math.abs(active - Number(result.nonSilentSeconds)) > 0.001 ||
        Math.abs(active / duration - Number(result.nonSilentRatio)) > 0.0001 ||
        (result.status === 'speech_present' && active === 0) ||
        (model === 'silero-6.2-mono' && (result.modelVersion !== '6.2' ||
          (result.status === 'no_speech' && active > 0)))) {
      throw new Error('Remote worker returned inconsistent VAD intervals')
    }
  }
  const words = result.words
  const validStage = stage === 'diarization'
    ? Array.isArray(result.speakers) && Array.isArray(result.segments)
    : stage === 'alignment' ? Array.isArray(words) && words.every((w) => w && typeof w.word === 'string' &&
      Number.isFinite(w.start) && Number.isFinite(w.end) && w.start >= 0 && w.end >= w.start)
    : stage === 'transcription' ? typeof result.text === 'string' && Array.isArray(result.segments) &&
      result.segments.every(s => s && typeof s.text === 'string' && typeof s.speaker === 'string' &&
    Number.isFinite(s.start) && Number.isFinite(s.end) && s.start >= 0 && s.end > s.start)
    : ['speech_present', 'no_speech'].includes(String(result.status)) &&
      Number.isFinite(result.durationSeconds) && Number(result.durationSeconds) > 0 &&
      Array.isArray(result.activityIntervals)
  if (result.model !== model || typeof result.modelVersion !== 'string' || !validStage) {
    throw new Error(`Remote worker returned an incomplete ${stage} result; automatic retry disabled`)
  }
}

export function validateRemoteAsrWindows(result: Record<string, unknown>, segmentation?: typeof REMOTE_ASR_WINDOW_MODE,
  channelMode?: 'separate'): void {
  if (!segmentation) return
  if (result.segmentation !== segmentation) throw new Error('Remote worker did not verify the requested speech window policy')
  const lanes = channelMode === 'separate'
    ? (result.channelResults as Array<{ sourceChannel?: number; status?: string; speechWindows?: unknown }>)
      .filter(lane => lane.status === 'completed')
    : [{ sourceChannel: undefined, speechWindows: result.speechWindows }]
  for (const lane of lanes) {
    const proof = lane.speechWindows as { mode?: string; ranges?: Array<{ start: number; end: number }>;
      omittedDigitalSilenceSeconds?: number } | undefined
    if (proof?.mode === 'full-lane') continue
    if (proof?.mode !== 'windows' || !Array.isArray(proof.ranges) || !proof.ranges.length || proof.ranges.length > 4 ||
        !Number.isFinite(proof.omittedDigitalSilenceSeconds) || proof.omittedDigitalSilenceSeconds! <= 0 ||
        proof.ranges.some((range, index, all) => !Number.isFinite(range.start) || !Number.isFinite(range.end) ||
          range.start < (all[index - 1]?.end ?? 0) || range.end <= range.start || range.end > Number(result.audioSeconds))) {
      throw new Error('Remote worker speech window coverage could not be verified')
    }
    const seconds = Number(result.audioSeconds)
    const processedSeconds = proof.ranges.reduce((sum, range) => sum + range.end - range.start, 0)
    const segments = (result.segments as Array<{ start: number; end: number; sourceChannel?: number }>)
      .filter(segment => lane.sourceChannel === undefined || segment.sourceChannel === lane.sourceChannel)
    if (!Number.isFinite(seconds) || Math.abs(seconds - processedSeconds - proof.omittedDigitalSilenceSeconds!) > 0.002 ||
        segments.some(segment => !proof.ranges!.some(range => segment.start >= range.start - 0.002 &&
          segment.end <= range.end + 0.002))) {
      throw new Error('Remote worker speech window timestamps do not match the original source clock')
    }
  }
}
