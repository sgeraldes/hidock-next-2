import { readStageCheckpoint, saveStageCheckpoint } from './stage-checkpoints'
import { remoteDiarizationQuality, remoteTranscriptFields } from './remote-diarization-quality'
import { remoteWorkerRequestKey, type RemoteJobIdentity, validateRemoteResult, validateChannelResult, validateRemoteAsrWindows } from './remote-worker-jobs'
import { recordedAudioRemoteMap, recordedAudioStageFingerprint, remoteAsrCheckpointFingerprint } from './recorded-audio-routing'
import { addActiveTranscription, getActiveTranscriptionCount, removeActiveTranscription } from './transcription-activity'
import { createHash, randomUUID } from 'crypto'
import { createReadStream } from 'fs'
import { stat } from 'fs/promises'
import { tmpdir } from 'os'
import { modelHostFetch } from './model-host-transport'
import { listRecoverableRemoteJobs, remoteJobCheckpoints } from './remote-job-checkpoints'
import { createProcessingRun, completeProcessingRun, failProcessingRun, getTranscriptByRecordingId, queryOne, acquireTranscriptionLock, releaseTranscriptionLock, isRecordingProcessable, saveDatabase, insertTranscript,
  runInTransaction, updateRecordingStatus, updateRecordingTranscriptionStatus } from './database'
import { RecordedAudioState } from './recorded-audio-state'
import { getConfig } from './config'
import { prepareStoredAudioChannels, STORED_AUDIO_TRANSFORM_VERSION } from './stored-audio-channels'
import { analyzeAudioPreflight } from './audio-preflight'
import { resolveRemoteWorkerLanguage } from './remote-worker-language'
import { isRecordingEligible } from './recording-eligibility'
import type { CompletedRemoteRecoveryOffer, CompletedRemoteRecoveryReceipt, InterruptedRemoteJob, RemoteRecoveryReceipt } from '../../../src/shared/remote-recovery'

type RecoveryObserver = { recordingId: string; cancel: boolean; stop: boolean; registered: boolean }
const observers = new Map<string, RecoveryObserver>()
const recoveringFromActivity = new Set<string>()

class RecoveryOwnershipLostError extends Error {
  constructor() {
    super('A local transcription pipeline took ownership; remote recovery stopped')
    this.name = 'RecoveryOwnershipLostError'
  }
}

class RecoveryStoppedError extends Error {
  constructor() {
    super('Remote recovery stopped; durable identity retained')
    this.name = 'RecoveryStoppedError'
  }
}

class RecoveryCancelledError extends Error {
  constructor() {
    super('Remote job cancelled by explicit request')
    this.name = 'RecoveryCancelledError'
  }
}

function registeredRecoveryOwners(recordingId: string): number {
  let count = 0
  for (const observer of observers.values()) {
    if (observer.recordingId === recordingId && observer.registered) count++
  }
  return count
}

function assertRecoveryOwnership(observer: RecoveryObserver, allowCancel = false): void {
  if (getActiveTranscriptionCount(observer.recordingId) > registeredRecoveryOwners(observer.recordingId)) {
    observer.stop = true
    throw new RecoveryOwnershipLostError()
  }
  if (observer.stop) throw new RecoveryStoppedError()
  if (observer.cancel && !allowCancel) throw new RecoveryCancelledError()
}

export interface CompletedRemoteJobReceipt {
  localRecordingId: string
  expectedRemoteRecordingId: string
  base: string
  jobId: string
  idempotencyKey: string
  sourceAudioHash: string
  sourceTrackId: string
  sourceChannelIndex: 1
  transformVersion: typeof STORED_AUDIO_TRANSFORM_VERSION
}

export interface CompletedOriginalStereoReceipt {
  kind: 'original-stereo-v1'
  localRecordingId: string
  expectedRemoteRecordingId: string
  base: string
  jobId: string
  sourceAudioHash: string
  sourceBytes: number
  model: string
  language: string
}

export function validateOriginalStereoJob(job: CompletedRemoteJob, receipt: CompletedOriginalStereoReceipt): Record<string, unknown> {
  if (job.id !== receipt.jobId || job.status !== 'completed' || job.recordingId !== receipt.expectedRemoteRecordingId ||
      job.audioHash !== receipt.sourceAudioHash || job.bytes !== receipt.sourceBytes || job.model !== receipt.model ||
      job.language !== receipt.language || job.stage !== 'transcription' || job.channelMode !== 'separate' ||
      (job.activeChannels != null && JSON.stringify(job.activeChannels) !== '[0,1]') ||
      (job.channelMap != null && (!Array.isArray(job.channelMap) || job.channelMap.length !== 0)) ||
      !job.result || digest(JSON.stringify(job.result)) !== job.resultHash) throw new Error('Remote stereo receipt mismatch')
  const result = job.result
  validateRemoteResult(result, 'transcription', receipt.model)
  validateChannelResult(result, 'separate', receipt.sourceAudioHash, [], [0, 1])
  if (result.sourceChannels !== 2 || !(result.text as string).trim() ||
      !Array.isArray(result.channelResults) || result.channelResults.some((row: any) => row.status !== 'completed')) {
    throw new Error('Both original channels must have completed results')
  }
  return result
}

/** Strictly imports a completed, original stereo job into a checkpoint. Never creates a remote job. */
export async function importCompletedOriginalStereoReceipt(receipt: CompletedOriginalStereoReceipt,
  fetchFn: typeof fetch = fetch): Promise<{ recordingId: string; hostJobId: string; audioHash: string; bytes: number }> {
  if (receipt.kind !== 'original-stereo-v1' || receipt.localRecordingId !== receipt.expectedRemoteRecordingId ||
      !/^[a-f0-9]{64}$/.test(receipt.sourceAudioHash) || !Number.isSafeInteger(receipt.sourceBytes) || receipt.sourceBytes < 1 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(receipt.jobId) ||
      !receipt.model || !/^(auto|[a-z]{2,3})$/.test(receipt.language)) throw new Error('Invalid original stereo receipt')
  const config = getConfig().transcription
  const base = config.modelHostUrl?.replace(/\/+$/, '')
  if (!base || !config.modelHostToken || receipt.base.replace(/\/+$/, '') !== base) throw new Error('Receipt host is not paired')
  const url = new URL(base)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('Configured model host is not a valid trusted origin')
  }
  const owner = `receipt-${randomUUID()}`
  if (!acquireTranscriptionLock(owner)) throw new Error('Transcription processor is busy; receipt not imported')
  try {
    const recording = queryOne<{ id: string; file_path: string }>(
      'SELECT id, file_path FROM recordings WHERE id = ? AND deleted_at IS NULL', [receipt.localRecordingId])
    if (!recording?.file_path || !isRecordingProcessable(recording.id) || getTranscriptByRecordingId(recording.id)) throw new Error('Source missing, ineligible or existing transcript preserved')
    const audioState = new RecordedAudioState()
    if (audioState.getMapping(recording.id, receipt.sourceAudioHash)) throw new Error('Mapped channel roles require separate review')
    const prepared = await prepareStoredAudioChannels(recording.file_path, tmpdir())
    try {
      if (prepared.layout.channels !== 2 || prepared.tracks.length !== 2 || prepared.layout.originalSha256 !== receipt.sourceAudioHash ||
          (await stat(recording.file_path)).size !== receipt.sourceBytes) throw new Error('Original stereo source does not match receipt')
      const fingerprint = recordedAudioStageFingerprint(receipt.sourceAudioHash, true, [])
      const prior = readStageCheckpoint<Record<string, any>>(recording.id, 'transcription', fingerprint)
      const priorReceipt = prior?.remoteQuality?.completionReceipt
      if (prior && (priorReceipt?.kind !== receipt.kind || priorReceipt.hostJobId !== receipt.jobId ||
          priorReceipt.localRecordingId !== recording.id || priorReceipt.sourceAudioHash !== receipt.sourceAudioHash ||
          priorReceipt.bytes !== receipt.sourceBytes || priorReceipt.model !== receipt.model || priorReceipt.language !== receipt.language)) {
        throw new Error('Existing transcription checkpoint preserved')
      }
      const result = validateOriginalStereoJob(await getCompletedRemoteJob(base, config.modelHostToken, receipt.jobId, fetchFn), receipt)
      const current = queryOne<{ id: string; file_path: string }>(
        'SELECT id, file_path FROM recordings WHERE id = ? AND deleted_at IS NULL', [recording.id])
      if (!current || !isRecordingProcessable(recording.id) || current.file_path !== recording.file_path || getTranscriptByRecordingId(recording.id) ||
          audioState.getMapping(recording.id, receipt.sourceAudioHash) || (await stat(current.file_path)).size !== receipt.sourceBytes ||
          JSON.stringify(readStageCheckpoint(recording.id, 'transcription', fingerprint) ?? null) !== JSON.stringify(prior ?? null)) {
        throw new Error('Source or checkpoint changed during recovery')
      }
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(current.file_path)) hash.update(chunk)
      if (hash.digest('hex') !== receipt.sourceAudioHash) throw new Error('Source changed during recovery')
      const segments = (result.segments as Array<Record<string, unknown>>).map(segment => {
        const { modelSpeakerLabel: _label, speakerScope: _scope, speakerId: _id, ...neutral } = segment
        return { ...neutral, speaker: 'Speaker unresolved', speakerAttribution: 'unresolved',
          speakerAssignment: 'unresolved', speakerConfidence: 0 }
      })
      const transcript = { ...remoteTranscriptFields({ text: result.text as string, segments }), provider: 'local-asr',
        model: receipt.model, language: result.language || receipt.language,
        audioChannels: { sourceHash: receipt.sourceAudioHash, sourceChannels: 2, channelMode: 'separate', activeChannels: [0, 1],
          sourceTrackIds: prepared.tracks.map(track => track.id), sourceRoles: ['unknown', 'unknown'],
          transformVersion: prepared.transformVersion, remoteInput: { audioHash: receipt.sourceAudioHash, bytes: receipt.sourceBytes } },
        remoteQuality: { executionLocation: 'remote', host: url.host, hostJobId: receipt.jobId,
          completionReceipt: { kind: receipt.kind, localRecordingId: recording.id, hostJobId: receipt.jobId, sourceAudioHash: receipt.sourceAudioHash,
            bytes: receipt.sourceBytes, model: receipt.model, language: receipt.language } } }
      if (prior && JSON.stringify(prior) !== JSON.stringify(transcript)) throw new Error('Existing imported checkpoint content differs')
      audioState.saveLayout(recording.id, prepared.layout)
      audioState.saveTracks(recording.id, prepared.layout.originalSha256, prepared.transformVersion, prepared.tracks)
      saveStageCheckpoint(recording.id, 'transcription', fingerprint, transcript)
      return { recordingId: recording.id, hostJobId: receipt.jobId, audioHash: receipt.sourceAudioHash, bytes: receipt.sourceBytes }
    } finally { await prepared.cleanup() }
  } finally { releaseTranscriptionLock(owner) }
}

export interface CompletedRemoteJob {
  id: string
  status: string
  recordingId?: string | null
  audioHash: string
  bytes: number
  model: string
  stage: string
  language?: string
  channelMode?: 'mixed' | 'separate'
  channelMap?: unknown[]
  activeChannels?: unknown[]
  result?: Record<string, unknown>
  resultHash?: string
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex')

/** GET the exact retained job only. There is deliberately no create/upload branch in receipt recovery. */
export async function getCompletedRemoteJob(base: string, token: string, jobId: string,
  fetchFn: typeof fetch = fetch): Promise<CompletedRemoteJob> {
  const response = await modelHostFetch(`${base}/v1/jobs/${encodeURIComponent(jobId)}`, {
    method: 'GET', redirect: 'error', headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10000)
  }, fetchFn)
  if (!response.ok) throw new Error(`Remote job recovery GET failed (HTTP ${response.status})`)
  return await response.json() as CompletedRemoteJob
}

export function validateCompletedRemoteJob(job: CompletedRemoteJob, expected: {
  jobId: string; remoteRecordingId: string; audioHash: string; bytes: number; model: string; language: string
}): Record<string, unknown> {
  if (job.id !== expected.jobId || job.status !== 'completed' ||
      job.recordingId !== expected.remoteRecordingId || job.audioHash !== expected.audioHash ||
      job.bytes !== expected.bytes || job.model !== expected.model || job.stage !== 'transcription' ||
      job.language !== expected.language || (job.channelMode !== undefined && job.channelMode !== 'mixed') ||
      (job.channelMap !== undefined && (!Array.isArray(job.channelMap) || job.channelMap.length !== 0)) ||
      (job.activeChannels != null && (!Array.isArray(job.activeChannels) || job.activeChannels.length !== 0))) {
    throw new Error('Completed remote job receipt does not match the local source, remote identity, or selected ASR request')
  }
  if (!job.result || digest(JSON.stringify(job.result)) !== job.resultHash) {
    throw new Error('Completed remote job result hash mismatch')
  }
  validateRemoteResult(job.result, 'transcription', expected.model)
  if (!(job.result.text as string).trim()) throw new Error('Completed remote ASR result contains no transcript text')
  if (typeof job.result.language === 'string' && job.result.language !== expected.language) {
    throw new Error('Completed remote result language differs from the selected request')
  }
  return job.result
}

/**
 * Import a completed host result into the existing recorded-audio checkpoint path.
 * It authenticates with the currently paired host token and observes one existing
 * job by GET; this method cannot create a job, upload audio, or start inference.
 */
export async function importCompletedRemoteJobReceipt(receipt: CompletedRemoteJobReceipt,
  fetchFn: typeof fetch = fetch): Promise<{ recordingId: string; hostJobId: string; audioHash: string; bytes: number }> {
  const config = getConfig().transcription
  const configuredBase = config.modelHostUrl?.replace(/\/+$/, '')
  if (!configuredBase || !config.modelHostToken) throw new Error('Pair the configured model host before recovering a completed job')
  const baseUrl = new URL(configuredBase)
  if (baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash || baseUrl.pathname !== '/' ||
      (baseUrl.protocol !== 'https:' && !(baseUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(baseUrl.hostname)))) {
    throw new Error('Configured model host is not a valid trusted origin')
  }
  const base = baseUrl.origin
  if (receipt.base.replace(/\/+$/, '') !== base) throw new Error('Receipt host differs from the currently configured host')
  const model = config.remoteAsrModel?.trim()
  const language = config.language || 'auto'
  if (config.provider !== 'remote-worker' || !model || language === 'auto' || !/^[a-z]{2,3}$/.test(language) ||
      config.recordedAudioChannelMode === 'mixed') {
    throw new Error('Selected provider, model, language, or channel policy differs from the completed job receipt')
  }
  if (!receipt.localRecordingId || receipt.localRecordingId.length > 200 ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(receipt.expectedRemoteRecordingId) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(receipt.jobId) ||
      !/^[a-zA-Z0-9_-]{16,128}$/.test(receipt.idempotencyKey) ||
      !/^[a-f0-9]{64}$/.test(receipt.sourceAudioHash) || !/^[a-f0-9]{64}$/.test(receipt.sourceTrackId) ||
      receipt.sourceChannelIndex !== 1 || receipt.transformVersion !== STORED_AUDIO_TRANSFORM_VERSION) {
    throw new Error('Invalid completed remote job receipt')
  }
  const recording = queryOne<{ id: string; file_path: string }>(
    'SELECT id, file_path FROM recordings WHERE id = ? AND deleted_at IS NULL', [receipt.localRecordingId])
  if (!recording?.file_path) throw new Error('Local library recording or its source file was not found')
  const audioState = new RecordedAudioState()
  if (audioState.getMapping(recording.id, receipt.sourceAudioHash)) {
    throw new Error('Recorded channel roles are mapped; neutral receipt import requires unmapped source channels')
  }
  if (getTranscriptByRecordingId(recording.id)) {
    throw new Error('An existing transcript is preserved; completed job receipt was not imported')
  }
  const prepared = await prepareStoredAudioChannels(recording.file_path, tmpdir())
  try {
    if (prepared.transformVersion !== STORED_AUDIO_TRANSFORM_VERSION || prepared.layout.channels !== 2 ||
        prepared.layout.originalSha256 !== receipt.sourceAudioHash || prepared.tracks.length !== 2) {
      throw new Error('Local source does not match the original audio hash and preserved stereo layout in the receipt')
    }
    const sourceTrack = prepared.tracks[1]
    if (!sourceTrack || sourceTrack.channelIndex !== 1 || sourceTrack.id !== receipt.sourceTrackId ||
        sourceTrack.sourceRole !== 'unknown' || sourceTrack.mappingEvidence !== null) {
      throw new Error('Channel-1 source track does not match the neutral derived-track receipt')
    }
    const channelActivity = await Promise.all(prepared.tracks.map(track =>
      analyzeAudioPreflight(track.path, track.durationSeconds, () => true)))
    const activeChannels = prepared.tracks
      .filter(track => channelActivity[track.channelIndex]?.status === 'speech_present')
      .map(track => track.channelIndex)
    if (activeChannels.length !== 1 || activeChannels[0] !== receipt.sourceChannelIndex) {
      throw new Error('Local channel preflight does not confirm channel 1 active and channel 0 silent; receipt was not imported')
    }
    const sourceStats = await stat(sourceTrack.path)
    const inputHash = createHash('sha256')
    for await (const chunk of createReadStream(sourceTrack.path)) inputHash.update(chunk)
    const audioHash = inputHash.digest('hex')
    const bytes = sourceStats.size
    const mapping = [] as Array<{ sourceChannel: 0 | 1; role: 'unknown' | 'microphone' | 'system'; evidence: 'unverified' | 'firmware-manifest' | 'user-confirmed' }>
    const fingerprint = recordedAudioStageFingerprint(prepared.layout.originalSha256, true, mapping)
    const priorCheckpoint = readStageCheckpoint<Record<string, any>>(recording.id, 'transcription', fingerprint)
    const priorReceipt = priorCheckpoint?.remoteQuality?.completionReceipt
    if (priorCheckpoint && (priorReceipt?.kind !== 'completed-remote-job-import-v1' || priorReceipt.hostJobId !== receipt.jobId)) {
      throw new Error('A different transcription checkpoint already exists and will be preserved')
    }

    const result = validateCompletedRemoteJob(await getCompletedRemoteJob(base, config.modelHostToken, receipt.jobId, fetchFn), {
      jobId: receipt.jobId, remoteRecordingId: receipt.expectedRemoteRecordingId, audioHash, bytes,
      model, language
    })
    if (getTranscriptByRecordingId(recording.id)) {
      throw new Error('An existing transcript is preserved; completed job receipt was not imported')
    }
    const currentRecording = queryOne<{ id: string; file_path: string }>(
      'SELECT id, file_path FROM recordings WHERE id = ? AND deleted_at IS NULL', [recording.id])
    if (!currentRecording || currentRecording.file_path !== recording.file_path ||
        audioState.getMapping(recording.id, receipt.sourceAudioHash)) {
      throw new Error('Local source or channel attribution changed during receipt recovery; no result was imported')
    }
    const currentSourceHash = createHash('sha256')
    for await (const chunk of createReadStream(currentRecording.file_path)) currentSourceHash.update(chunk)
    if (currentSourceHash.digest('hex') !== receipt.sourceAudioHash) {
      throw new Error('Local source audio changed during receipt recovery; no result was imported')
    }
    const requestKey = remoteWorkerRequestKey({ base, audioHash, model, stage: 'transcription', language })
    const store = remoteJobCheckpoints(recording.id)
    const priorIdentity = store.load(requestKey)
    if (priorIdentity && (priorIdentity.id !== receipt.jobId || priorIdentity.key !== receipt.idempotencyKey ||
        priorIdentity.request?.recordingId !== receipt.expectedRemoteRecordingId)) {
      throw new Error('A different remote job identity already owns this exact audio request')
    }
    const verifiedResult = { ...result, hostJobId: receipt.jobId }
    const priorResult = store.loadResult?.(requestKey) as Record<string, unknown> | undefined
    if (priorResult && JSON.stringify(priorResult) !== JSON.stringify(verifiedResult)) {
      throw new Error('A different cached remote result already owns this exact audio request')
    }
    const channelSegments = (result.segments as Array<Record<string, unknown>>).map(segment => {
      if ((segment.sourceChannel !== undefined && segment.sourceChannel !== 1) ||
          (segment.channelRole !== undefined && segment.channelRole !== 'unknown')) {
        throw new Error('Mono job result contains conflicting source-channel attribution')
      }
      return { ...segment, sourceChannel: 1, channelRole: 'unknown', channelProvenance: 'unverified' }
    })

    const identity: RemoteJobIdentity = {
      key: receipt.idempotencyKey,
      id: receipt.jobId,
      observedStatus: 'completed',
      request: {
        base, audioHash, bytes, model, stage: 'transcription', language,
        recordingId: receipt.expectedRemoteRecordingId,
        sourceContext: { localRecordingId: recording.id, remoteRecordingId: receipt.expectedRemoteRecordingId,
          sourceAudioHash: prepared.layout.originalSha256, sourceTrackId: sourceTrack.id,
          sourceChannelIndex: 1, transformVersion: prepared.transformVersion, activeChannels: [1] }
      }
    }
    const transcript = {
      ...remoteTranscriptFields({ text: result.text as string, segments: channelSegments }),
      provider: (model.startsWith('microsoft/VibeVoice') ? 'vibevoice' : 'local-asr') as 'local-asr' | 'vibevoice',
      model,
      language: typeof result.language === 'string' ? result.language : language,
      audioChannels: {
        sourceHash: prepared.layout.originalSha256,
        sourceChannels: prepared.layout.channels,
        channelMode: 'separate',
        activeChannels,
        sourceTrackIds: prepared.tracks.map(track => track.id),
        sourceRoles: prepared.tracks.map(track => track.sourceRole),
        channelActivity: channelActivity.map((report, sourceChannel) => ({ sourceChannel,
          status: report.status, nonSilentSeconds: report.nonSilentSeconds, nonSilentRatio: report.nonSilentRatio,
          activityIntervals: report.activityIntervals })),
        completedSourceChannelIndex: 1,
        transformVersion: prepared.transformVersion,
        remoteInput: { audioHash, bytes }
      },
      remoteQuality: {
        executionLocation: 'remote', host: baseUrl.host, hostJobId: receipt.jobId,
        ...remoteDiarizationQuality(result),
        completionReceipt: {
          kind: 'completed-remote-job-import-v1', localRecordingId: recording.id,
          remoteRecordingId: receipt.expectedRemoteRecordingId, hostJobId: receipt.jobId,
          base, audioHash, bytes, sourceAudioHash: prepared.layout.originalSha256,
          sourceTrackId: sourceTrack.id, sourceChannelIndex: 1, transformVersion: prepared.transformVersion,
          model, stage: 'transcription', language
        }
      }
    }
    const savedTranscript = readStageCheckpoint<Record<string, any>>(recording.id, 'transcription', fingerprint)
    if (savedTranscript && JSON.stringify(savedTranscript) !== JSON.stringify(transcript)) {
      throw new Error('Imported checkpoint content differs from the already retained completed result')
    }

    audioState.saveLayout(recording.id, prepared.layout)
    audioState.saveTracks(recording.id, prepared.layout.originalSha256, prepared.transformVersion, prepared.tracks)
    store.save(requestKey, identity)
    store.saveResult?.(requestKey, verifiedResult)
    saveStageCheckpoint(recording.id, 'transcription', fingerprint, transcript)
    return { recordingId: recording.id, hostJobId: receipt.jobId, audioHash, bytes }
  } finally {
    await prepared.cleanup()
  }
}
export function cancelRecoveredRemote(recordingId?: string): void {
  for (const observer of observers.values()) if (!recordingId || observer.recordingId === recordingId) observer.cancel = true
}
export function stopRemoteRecovery(): void { for (const observer of observers.values()) observer.stop = true }
export function recoveredRemoteRecordings(): string[] { return [...new Set([...observers.values()].map(value => value.recordingId))] }

/** Reattach by persisted identity. This path never creates a job or uploads audio. */
export async function recoverRemoteJobs(config: { modelHostUrl?: string; modelHostToken?: string },
  onComplete: (recordingId: string, model: string, stage: string) => void): Promise<void> {
  const base = config.modelHostUrl?.replace(/\/+$/, '')
  if (!base || !config.modelHostToken) return
  const url = new URL(base)
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) return
  for (const saved of listRecoverableRemoteJobs()) {
    const request = saved.identity.request!
    // Fix times keeps its alignment jobs in memory; one that reached this store anyway
    // belongs to a click that is long gone, and recovering it would start a pipeline run.
    if (request.stage === 'alignment') continue
    const stage = request.stage
    // Never forward a current credential to an old/different host.
    const observerKey = saved.recordingId + ':' + saved.key
    if (request.base !== base || !saved.identity.id || observers.has(observerKey) || recoveringFromActivity.has(saved.recordingId) ||
        getActiveTranscriptionCount(saved.recordingId) > registeredRecoveryOwners(saved.recordingId)) continue
    const originalHost = stage === 'transcription' && matchesActivityJob(saved, base) ? activityHost() : undefined
    const observer: RecoveryObserver = { recordingId: saved.recordingId, cancel: false, stop: false, registered: false }
    observers.set(observerKey, observer)
    void (async () => {
      let runId: string | undefined
      let cancellationConfirmed = false
      // One accepted POST /cancel is the request; later polls only wait for the
      // host to report `cancelled`, which can take longer than one poll.
      let cancellationSent = false
      let networkFailures = 0
      const store = remoteJobCheckpoints(saved.recordingId)
      const path = base + '/v1/jobs/' + encodeURIComponent(saved.identity.id!)
      const headers = { authorization: `Bearer ${config.modelHostToken}` }
      const deadline = Date.now() + 60 * 60 * 1000
      try {
        while (!observer.stop && Date.now() < deadline) {
          // An explicit cancel is allowed to reach its POST before the next GET.
          assertRecoveryOwnership(observer, true)
          if (observer.cancel && !cancellationSent) {
            assertRecoveryOwnership(observer, true)
            let response: Response
            try {
              response = await modelHostFetch(path + '/cancel', {
                method: 'POST', headers, signal: AbortSignal.timeout(10000)
              })
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error)
              throw new Error(`Remote cancellation not confirmed; ownership retained: ${reason}`, { cause: error })
            }
            assertRecoveryOwnership(observer, true)
            if (!response.ok) throw new Error('Remote cancellation not confirmed; ownership retained')
            cancellationSent = true
          }
          let response: Response
          try {
            response = await modelHostFetch(path, { headers, redirect: 'error', signal: AbortSignal.timeout(10000) })
            networkFailures = 0
          } catch (error) {
            assertRecoveryOwnership(observer, true)
            if (observer.cancel) {
              await new Promise(resolve => setTimeout(resolve, 1500))
              continue
            }
            if (runId) { failProcessingRun(runId, 'Remote connection lost; reconnecting by retained identity'); runId = undefined }
            if (observer.registered) {
              removeActiveTranscription(saved.recordingId)
              observer.registered = false
            }
            if (++networkFailures >= 3) throw error
            await new Promise(resolve => setTimeout(resolve, 1500))
            continue
          }
          assertRecoveryOwnership(observer, true)
          if (!response.ok) {
            if (observer.cancel) {
              await new Promise(resolve => setTimeout(resolve, 1500))
              continue
            }
            throw new Error(`Remote observation interrupted (HTTP ${response.status}); ownership retained`)
          }
          let job: any
          try {
            job = await response.json()
          } catch (error) {
            assertRecoveryOwnership(observer, true)
            if (observer.cancel) {
              await new Promise(resolve => setTimeout(resolve, 1500))
              continue
            }
            throw error
          }
          // Cancellation can arrive while fetch or JSON parsing is pending. A
          // late completion is discarded, then the next iteration sends the
          // explicit cancellation request before observing the job again.
          assertRecoveryOwnership(observer, true)
          if (job.id !== saved.identity.id || job.audioHash !== request.audioHash) {
            throw new Error('Recovered remote identity mismatch')
          }
          if (observer.cancel && job.status === 'cancelled') {
            cancellationConfirmed = true
            throw new RecoveryCancelledError()
          }
          if (observer.cancel) {
            await new Promise(resolve => setTimeout(resolve, 1500))
            continue
          }
          assertRecoveryOwnership(observer)
          if (job.status === 'completed') {
            if (stage === 'transcription' && matchesActivityJob(saved, base)) {
              const host = originalHost
              if (!host || host.base !== base || host.token !== config.modelHostToken ||
                  JSON.stringify(host) !== JSON.stringify(activityHost())) {
                throw new Error('The paired host changed during recovery')
              }
              const result = retainedCompletedResult(saved, job)
              const owner = 'completed-remote-' + randomUUID()
              if (!acquireTranscriptionLock(owner)) throw new Error('Transcription is busy; completed result retained')
              try {
                await publishCompletedRemoteRecovery(saved, host, result, () => assertRecoveryOwnership(observer))
              } finally { releaseTranscriptionLock(owner) }
              if (runId) {
                completeProcessingRun(runId, { quality: { executionLocation: 'remote', host: url.host, hostJobId: job.id } })
                runId = undefined
              }
              assertRecoveryOwnership(observer)
              onComplete(saved.recordingId, request.model, stage)
              return
            }
            if ((saved.identity as ActivityRecoveryIdentity).activityRecoveryRevision !== undefined) {
              try {
                await verifyActivitySource(saved)
                assertRecoveryOwnership(observer)
                if (!activitySource(saved.recordingId)) throw new Error('Current source is no longer eligible for recovery')
              } catch (error) {
                assertRecoveryOwnership(observer)
                // The host completed its execution, but Next must not apply it to a changed source.
                store.save(saved.key, { ...saved.identity, observedStatus: 'completed' })
                throw error
              }
            }
            if (!job.result || createHash('sha256').update(JSON.stringify(job.result)).digest('hex') !== job.resultHash ||
                job.result.model !== request.model || typeof job.result.modelVersion !== 'string') throw new Error('Recovered remote result failed verification')
            validateRemoteResult(job.result, stage, request.model)
            validateChannelResult(job.result, request.channelMode, request.audioHash, request.channelMap, request.activeChannels)
            validateRemoteAsrWindows(job.result, request.segmentation, request.channelMode)
            if (request.channelMode === 'separate') {
              const audioState = new RecordedAudioState()
              const layout = audioState.getLayout(saved.recordingId, request.audioHash)
              if (!layout || layout.channels !== job.result.sourceChannels) {
                throw new Error('Recovered channel result has no matching stored source layout')
              }
              const transformVersion = 'host-channel-pcm16-16k-v1'
              const mappingEvidence = audioState.getMapping(saved.recordingId, request.audioHash)
              assertRecoveryOwnership(observer)
              audioState.saveTracks(saved.recordingId, request.audioHash, transformVersion,
                job.result.channelResults.map((row: { sourceChannel: 0 | 1 }) => {
                  const mapping = request.channelMap?.find(item => item.sourceChannel === row.sourceChannel)
                  return { id: createHash('sha256').update(`${request.audioHash}:${row.sourceChannel}:${transformVersion}`).digest('hex'),
                    channelIndex: row.sourceChannel, path: '', sampleRate: 16000 as const,
                    frames: job.result.decodedFrames, durationSeconds: job.result.audioSeconds,
                    sourceRole: mapping?.role ?? 'unknown', timelineOffsetSeconds: 0 as const,
                    mappingEvidence }
                }))
            }
            assertRecoveryOwnership(observer)
            store.saveResult!(saved.key, { ...job.result, hostJobId: job.id })
            if (stage === 'transcription' && job.result.text.trim()) {
              const language = resolveRemoteWorkerLanguage(job.result.language, request.language)
              assertRecoveryOwnership(observer)
              const audioFingerprint = recordedAudioStageFingerprint(request.audioHash,
                request.channelMode === 'separate', request.channelMap)
              saveStageCheckpoint(saved.recordingId, 'transcription', remoteAsrCheckpointFingerprint(audioFingerprint, request), {
                fullText: job.result.text, speakers: JSON.stringify(job.result.segments),
                provider: request.model.startsWith('microsoft/VibeVoice') ? 'vibevoice' : 'local-asr',
                model: request.model, language: language.language,
                ...(request.channelMode ? { audioChannels: { sourceHash: request.audioHash, channelMode: 'separate',
                  decodedFrames: job.result.decodedFrames, decodedSampleRate: job.result.decodedSampleRate,
                  activeChannels: job.result.activeChannels, channelResults: job.result.channelResults } } : {}),
                remoteQuality: { executionLocation: 'remote', host: url.host, hostJobId: job.id,
                  device: job.result.device, resourcePolicy: job.result.resourcePolicy,
                  outputTokens: job.result.outputTokens, wallSeconds: job.result.wallSeconds,
                  ...remoteDiarizationQuality(job.result), requestedLanguage: language.requestedLanguage,
                  reportedLanguage: language.reportedLanguage, languageSource: language.languageSource }
              })
            }
            assertRecoveryOwnership(observer)
            store.save(saved.key, { ...saved.identity, observedStatus: 'completed' })
            if (runId) {
              assertRecoveryOwnership(observer)
              completeProcessingRun(runId, { quality: { executionLocation: 'remote', host: url.host, hostJobId: job.id } })
            }
            runId = undefined
            if (!observer.cancel) {
              assertRecoveryOwnership(observer)
              onComplete(saved.recordingId, request.model, stage)
            }
            return
          }
          if (!['running', 'queued'].includes(job.status)) {
            assertRecoveryOwnership(observer)
            store.save(saved.key, { ...saved.identity, observedStatus: job.status })
            throw new Error(`Remote job ${job.status}; resume explicitly`)
          }
          if (!observer.registered) {
            assertRecoveryOwnership(observer)
            addActiveTranscription(saved.recordingId)
            observer.registered = true
          }
          if (!runId) {
            assertRecoveryOwnership(observer)
            runId = createProcessingRun({ recordingId: saved.recordingId, stage,
              provider: 'remote-worker', tool: 'remote-recovery', model: request.model, execution: 'provider-managed' }).id
          }
          await new Promise(resolve => setTimeout(resolve, 1500))
        }
        throw new Error('Remote observation ended; durable identity retained')
      } catch (error) {
        if (runId) {
          // Close only this observer's processing run; never let a stale recovery
          // result overwrite or restart a pipeline that now owns the recording.
          const ownershipLost = getActiveTranscriptionCount(saved.recordingId) > registeredRecoveryOwners(saved.recordingId)
          failProcessingRun(runId, ownershipLost ? new RecoveryOwnershipLostError().message :
            error instanceof Error ? error.message : String(error), !ownershipLost && cancellationConfirmed)
        }
      } finally {
        if (observer.registered) {
          removeActiveTranscription(saved.recordingId)
          observer.registered = false
        }
        observers.delete(observerKey)
      }
    })()
  }
}

type ActivityRecoveryIdentity = RemoteJobIdentity & { activityRecoveryRevision?: number }
type SavedRemoteJob = ReturnType<typeof listRecoverableRemoteJobs>[number]
type ActivitySource = { file_path: string; filename: string }
type HostRecoveryJob = { revision: number; status: string; recoveryExpiresAt?: number | null }

function activitySource(recordingId: string): ActivitySource | undefined {
  if (!isRecordingEligible(recordingId) || getTranscriptByRecordingId(recordingId)) return undefined
  return queryOne<ActivitySource>("SELECT filename, file_path FROM recordings WHERE id = ? AND file_path IS NOT NULL " +
    "AND COALESCE(transcription_status, 'none') <> 'no_speech'",
    [recordingId]) ?? undefined
}

function activityHost() {
  const config = getConfig().transcription
  if (!config.modelHostUrl || !config.modelHostToken) return undefined
  const url = new URL(config.modelHostUrl)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) return undefined
  return { base: url.origin, token: config.modelHostToken, certificate: config.modelHostCertificatePem }
}

function matchesActivityJob(saved: SavedRemoteJob, base: string): boolean {
  const { id, request, restartTerminal } = saved.identity
  return Boolean(id && /^[a-f0-9-]{36}$/i.test(id) && request && request.base === base &&
    request.recordingId === saved.recordingId && request.stage === 'transcription' && !request.sourceContext &&
    !restartTerminal && /^[a-f0-9]{64}$/.test(request.audioHash) &&
    Number.isSafeInteger(request.bytes) && request.bytes! > 0)
}

function validateHostRecoveryJob(saved: SavedRemoteJob, raw: unknown): HostRecoveryJob {
  if (!raw || typeof raw !== 'object') throw new Error('Model Host returned an invalid recovery identity')
  const job = raw as Record<string, unknown>
  const request = saved.identity.request!
  if (job.id !== saved.identity.id || job.recordingId !== saved.recordingId || job.audioHash !== request.audioHash ||
      job.stage !== request.stage || job.model !== request.model || job.bytes !== request.bytes ||
      job.language !== (request.language || 'es') || (job.channelMode || 'mixed') !== (request.channelMode || 'mixed') ||
      JSON.stringify(job.channelMap || []) !== JSON.stringify(request.channelMap || []) ||
      JSON.stringify(job.activeChannels ?? null) !== JSON.stringify(request.activeChannels ?? null) ||
      job.segmentation !== request.segmentation ||
      JSON.stringify(job.speechWindowPolicy ?? {}) !== JSON.stringify(request.speechWindowPolicy ?? {}) ||
      !Number.isSafeInteger(job.revision) || Number(job.revision) < 1 || typeof job.status !== 'string') {
    throw new Error('Model Host job does not match the saved recording identity')
  }
  return { revision: Number(job.revision), status: job.status,
    recoveryExpiresAt: Number.isSafeInteger(job.recoveryExpiresAt) ? Number(job.recoveryExpiresAt) : null }
}

function activityJobRequest(host: NonNullable<ReturnType<typeof activityHost>>, jobId: string, revision?: number) {
  const resume = revision !== undefined
  return modelHostFetch(host.base + '/v1/jobs/' + encodeURIComponent(jobId) + (resume ? '/recover' : ''), {
    redirect: 'error',
    headers: { authorization: 'Bearer ' + host.token, ...(resume ? { 'content-type': 'application/json' } : {}) },
    signal: AbortSignal.timeout(10000),
    ...(resume ? { method: 'POST', body: JSON.stringify({ expectedRevision: revision }) } : {})
  })
}

const activityRecoveryWindow = (job: HostRecoveryJob) =>
  job.status === 'interrupted' && job.recoveryExpiresAt != null && job.recoveryExpiresAt > Date.now()

export async function listInterruptedRemoteJobs(): Promise<InterruptedRemoteJob[]> {
  const host = activityHost()
  if (!host) return []
  const candidates = listRecoverableRemoteJobs(true).filter(saved => matchesActivityJob(saved, host.base)).slice(0, 10)
  const rows = await Promise.all(candidates.map(async saved => {
    const source = activitySource(saved.recordingId)
    if (!source) return null
    const jobId = saved.identity.id!
    const row = { recordingId: saved.recordingId, recordingName: source.filename, model: saved.identity.request!.model,
      jobId, revision: null, recoveryExpiresAt: null }
    if (recoveringFromActivity.has(saved.recordingId) || getActiveTranscriptionCount(saved.recordingId)) {
      return { ...row, unavailableReason: 'This recording already has an active operation.' }
    }
    try {
      const response = await activityJobRequest(host, jobId)
      if (!response.ok) return { ...row, unavailableReason: 'This pairing could not verify the retained job.' }
      const observed = validateHostRecoveryJob(saved, await response.json())
      if (JSON.stringify(activityHost()) !== JSON.stringify(host) || !activitySource(saved.recordingId)) return null
      if (observed.status !== 'interrupted') return null
      const identity = saved.identity as ActivityRecoveryIdentity
      if (identity.activityRecoveryRevision === observed.revision) {
        return { ...row, unavailableReason: 'A previous recovery request is awaiting reconciliation.' }
      }
      if (!activityRecoveryWindow(observed)) {
        return { ...row, unavailableReason: 'The host has no recoverable audio for this job.' }
      }
      return { ...row, revision: observed.revision, recoveryExpiresAt: observed.recoveryExpiresAt ?? null }
    } catch {
      return { ...row, unavailableReason: 'The Model Host could not verify recovery availability.' }
    }
  }))
  return rows.filter(row => row !== null)
}

const activityFileRevision = (info: Awaited<ReturnType<typeof stat>>) =>
  [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':')

async function verifyActivitySource(saved: SavedRemoteJob): Promise<{ path: string; revision: string }> {
  const source = activitySource(saved.recordingId)
  const request = saved.identity.request!
  if (!source) throw new Error('Current source is missing, ineligible or already transcribed')
  const fingerprint = async () => {
    const info = await stat(source.file_path)
    if (!info.isFile() || info.size !== request.bytes) throw new Error('Current source size differs from the saved job')
    return activityFileRevision(info)
  }
  const before = await fingerprint()
  const checksum = createHash('sha256')
  for await (const chunk of createReadStream(source.file_path)) checksum.update(chunk)
  if (checksum.digest('hex') !== request.audioHash || await fingerprint() !== before ||
      activitySource(saved.recordingId)?.file_path !== source.file_path) {
    throw new Error('Current source revision differs from the saved job')
  }
  if (request.channelMode === 'separate') {
    const currentMap = recordedAudioRemoteMap(new RecordedAudioState().getMapping(saved.recordingId, request.audioHash))
    if (JSON.stringify(currentMap) !== JSON.stringify(request.channelMap ?? [])) {
      throw new Error('Current source track mapping differs from the saved job')
    }
  }
  return { path: source.file_path, revision: before }
}

function retainedCompletedResult(saved: SavedRemoteJob, raw: unknown): {
  revision: number; text: string; segments: unknown[]; language: string; version: string; hash: string
} {
  const observed = validateHostRecoveryJob(saved, raw)
  const job = raw as CompletedRemoteJob
  const request = saved.identity.request!
  if (observed.status !== 'completed' || !job.result ||
      typeof job.resultHash !== 'string' || digest(JSON.stringify(job.result)) !== job.resultHash) {
    throw new Error('No verified completed result for the retained job')
  }
  validateRemoteResult(job.result, 'transcription', request.model)
  validateChannelResult(job.result, request.channelMode, request.audioHash, request.channelMap, request.activeChannels)
  validateRemoteAsrWindows(job.result, request.segmentation, request.channelMode)
  const text = job.result.text as string
  if (!text.trim()) throw new Error('Completed remote result contains no transcript text')
  return {
    revision: observed.revision, text, segments: job.result.segments as unknown[],
    language: resolveRemoteWorkerLanguage(job.result.language, request.language).language,
    version: job.result.modelVersion as string, hash: job.resultHash,
  }
}

function completedCandidates(recordingId: string, base: string) {
  return listRecoverableRemoteJobs().filter(saved => saved.recordingId === recordingId && matchesActivityJob(saved, base))
}

export async function findCompletedRemoteRecovery(recordingId: string): Promise<CompletedRemoteRecoveryOffer | null> {
  const host = activityHost()
  if (!host || !activitySource(recordingId) || recoveringFromActivity.has(recordingId) ||
      getActiveTranscriptionCount(recordingId)) return null
  // More than one retained attempt is ambiguous. Leave it to explicit job inspection.
  const candidates = completedCandidates(recordingId, host.base)
  if (candidates.length !== 1) return null
  const saved = candidates[0]
  try {
    const response = await activityJobRequest(host, saved.identity.id!)
    if (!response.ok) return null
    const result = retainedCompletedResult(saved, await response.json())
    if (JSON.stringify(activityHost()) !== JSON.stringify(host) || !activitySource(recordingId)) return null
    return { jobId: saved.identity.id!, expectedRevision: result.revision, model: saved.identity.request!.model }
  } catch { return null }
}

const completedReceiptStage = 'completed-remote-recovery'
const completedReceiptFingerprint = (jobId: string, revision: number) => digest(JSON.stringify([jobId, revision]))

async function publishCompletedRemoteRecovery(saved: SavedRemoteJob, host: NonNullable<ReturnType<typeof activityHost>>,
  result: ReturnType<typeof retainedCompletedResult>, assertOwnership: () => void): Promise<void> {
  const recordingId = saved.recordingId
  const jobId = saved.identity.id!
  const receipt: CompletedRemoteRecoveryReceipt = { recordingId, jobId, status: 'recovered' }
  const fingerprint = completedReceiptFingerprint(jobId, result.revision)
  const source = await verifyActivitySource(saved)
  const currentStat = await stat(source.path)
  const store = remoteJobCheckpoints(recordingId)
  const remoteRequest = saved.identity.request!
  runInTransaction(() => {
    assertOwnership()
    if (JSON.stringify(activityHost()) !== JSON.stringify(host) || activitySource(recordingId)?.file_path !== source.path ||
        activityFileRevision(currentStat) !== source.revision ||
        JSON.stringify(store.load(saved.key)) !== JSON.stringify(saved.identity)) {
      throw new Error('The pairing, recording or retained job changed before publication')
    }
    const provider = remoteRequest.model.startsWith('microsoft/VibeVoice') ? 'vibevoice' : 'local-asr'
    const run = createProcessingRun({ recordingId, stage: 'transcription', provider: 'remote-worker',
      tool: 'retained-result-recovery', model: remoteRequest.model, version: result.version, execution: 'provider-managed' })
    insertTranscript({
      id: 'trans_' + recordingId, recording_id: recordingId, language: result.language,
      full_text: result.text, speakers: JSON.stringify(result.segments),
      word_count: result.text.trim().split(/\s+/).length, transcription_provider: provider,
      transcription_model: remoteRequest.model, transcription_run_id: run.id,
    })
    updateRecordingTranscriptionStatus(recordingId, 'complete')
    updateRecordingStatus(recordingId, 'complete')
    completeProcessingRun(run.id, { quality: { executionLocation: 'remote', host: new URL(host.base).host,
      hostJobId: jobId, resultHash: result.hash }, outputRefs: { transcriptId: 'trans_' + recordingId } })
    store.save(saved.key, { ...saved.identity, observedStatus: 'completed' })
    saveStageCheckpoint(recordingId, completedReceiptStage, fingerprint, receipt)
  })
}

/** Publish a previously uploaded source's verified result. This operation uses GET and local database writes. */
export async function requestCompletedRemoteRecovery(input: {
  recordingId: string; jobId: string; expectedRevision: number
}): Promise<CompletedRemoteRecoveryReceipt> {
  const { recordingId, jobId, expectedRevision } = input
  const receipt: CompletedRemoteRecoveryReceipt = { recordingId, jobId, status: 'recovered' }
  if (readStageCheckpoint(recordingId, completedReceiptStage, completedReceiptFingerprint(jobId, expectedRevision))) {
    return { ...receipt, replayed: true }
  }
  const host = activityHost()
  const candidates = host ? completedCandidates(recordingId, host.base) : []
  const saved = candidates.length === 1 ? candidates[0] : undefined
  if (!host || saved?.identity.id !== jobId || !activitySource(recordingId)) {
    throw new Error('No matching completed job for this untranscribed recording and pairing')
  }
  if (recoveringFromActivity.has(recordingId) || getActiveTranscriptionCount(recordingId) ||
      [...observers.values()].some(observer => observer.recordingId === recordingId)) {
    throw new Error('This recording already has an active recovery or transcription')
  }
  const owner = 'completed-remote-' + randomUUID()
  if (!acquireTranscriptionLock(owner)) throw new Error('Transcription is busy. Check again when it finishes.')
  recoveringFromActivity.add(recordingId)
  try {
    const response = await activityJobRequest(host, jobId)
    if (!response.ok) throw new Error('The paired host no longer recognizes the retained job')
    const result = retainedCompletedResult(saved, await response.json())
    if (result.revision !== expectedRevision) throw new Error('The job revision changed. Check the route again.')
    await publishCompletedRemoteRecovery(saved, host, result, () => {
      if (getActiveTranscriptionCount(recordingId)) throw new Error('A new transcription took ownership before publication')
    })
    return receipt
  } finally {
    recoveringFromActivity.delete(recordingId)
    releaseTranscriptionLock(owner)
  }
}

export async function requestInterruptedRemoteRecovery(input: {
  recordingId: string; jobId: string; expectedRevision: number
}): Promise<RemoteRecoveryReceipt> {
  const host = activityHost()
  const saved = host && listRecoverableRemoteJobs(true).find(candidate =>
    candidate.recordingId === input.recordingId && candidate.identity.id === input.jobId &&
    matchesActivityJob(candidate, host.base))
  if (!saved || !host) throw new Error('No matching retained job for the current recording and pairing')
  if (recoveringFromActivity.has(saved.recordingId) || getActiveTranscriptionCount(saved.recordingId) ||
      [...observers.values()].some(observer => observer.recordingId === saved.recordingId)) {
    throw new Error('This recording already has an active operation')
  }
  const owner = 'activity-recovery-' + randomUUID()
  if (!acquireTranscriptionLock(owner)) throw new Error('Transcription is busy. Check Activity again when it finishes.')
  recoveringFromActivity.add(saved.recordingId)
  try {
    const response = await activityJobRequest(host, input.jobId)
    if (!response.ok) throw new Error('The paired host no longer recognizes this saved job')
    const observed = validateHostRecoveryJob(saved, await response.json())
    if (!activityRecoveryWindow(observed) || observed.revision !== input.expectedRevision ||
        (saved.identity as ActivityRecoveryIdentity).activityRecoveryRevision === observed.revision) {
      throw new Error('Recovery eligibility or revision changed. Refresh Activity.')
    }
    const source = await verifyActivitySource(saved)
    const currentStat = await stat(source.path)
    const statRevision = [currentStat.dev, currentStat.ino, currentStat.size, currentStat.mtimeMs, currentStat.ctimeMs].join(':')
    const store = remoteJobCheckpoints(saved.recordingId)
    const current = store.load(saved.key) as ActivityRecoveryIdentity | undefined
    if (JSON.stringify(activityHost()) !== JSON.stringify(host) ||
        statRevision !== source.revision || activitySource(saved.recordingId)?.file_path !== source.path ||
        JSON.stringify(current) !== JSON.stringify(saved.identity) || getActiveTranscriptionCount(saved.recordingId) ||
        !activityRecoveryWindow(observed)) throw new Error('The owner, job or source revision changed before recovery')
    const pending: ActivityRecoveryIdentity = { ...saved.identity, observedStatus: 'recovery-uncertain',
      activityRecoveryRevision: observed.revision }
    store.save(saved.key, pending)
    saveDatabase()
    try {
      const recovered = await activityJobRequest(host, input.jobId, observed.revision)
      if (recovered.status !== 202) {
        if ([404, 429].includes(recovered.status)) {
          store.save(saved.key, saved.identity)
          const reason = recovered.status === 429 ? 'The host is busy or paused.'
            : 'The host refused recovery. Refresh Activity to see the current state.'
          return Promise.reject(new Error(reason))
        }
        return { jobId: input.jobId, status: 'reconciling' }
      }
      const job = validateHostRecoveryJob(saved, await recovered.json())
      if (job.revision <= observed.revision || (job.status !== 'running' && job.status !== 'completed')) {
        return { jobId: input.jobId, status: 'reconciling' }
      }
      store.save(saved.key, { ...pending, observedStatus: 'running' })
      return { jobId: input.jobId, status: job.status }
    } catch {
      // The retained intent is observed through GET by the existing supervisor.
      // An uncertain response never repeats POST or uploads local audio.
      return { jobId: input.jobId, status: 'reconciling' }
    }
  } finally {
    recoveringFromActivity.delete(saved.recordingId)
    releaseTranscriptionLock(owner)
  }
}
