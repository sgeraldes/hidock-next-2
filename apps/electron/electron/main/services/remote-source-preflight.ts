import { stat } from 'node:fs/promises'
import type { RecordedAudioLayout } from '../../../src/shared/recorded-audio-layout'
import type { AudioNullEvidence } from './audio-null-signal'
import type { AudioPreflightReport } from './audio-preflight'
import { isProcessingTimeout } from './transcription-errors'
import { modelHostFetch } from './model-host-transport'
import { runRemoteWorkerJob, validateRemoteResult, type RemoteJobStore } from './remote-worker-jobs'
import { remotePreflightContainer } from './stored-audio-channels'

export const SOURCE_PREFLIGHT_MODEL = 'source-preflight-v1'
const thresholds = [-70, -60, -50, -40, -30, -20]
type Verdict = AudioNullEvidence | null

export interface RemoteSourcePreflight {
  layout: RecordedAudioLayout
  evidence: Verdict
  tracks: AudioPreflightReport[]
}

export function permitsRemoteSourcePreflight(input: {
  explicitRemote: boolean
  provider: string
  location?: string
  localVad: boolean
  offlinePilot?: boolean
}): boolean {
  return !input.localVad && !input.offlinePilot &&
    (input.explicitRemote || input.provider === 'remote-worker' ||
      (['local-asr', 'vibevoice'].includes(input.provider) && input.location === 'remote'))
}

function validateEvidence(value: unknown, layout: RecordedAudioLayout, decodedSeconds: number, contradicted: boolean): Verdict {
  if (value === null) return null
  const evidence = value as AudioNullEvidence | null
  const validCounts = (values: number[]) => Array.isArray(values) && values.length === thresholds.length &&
    values.every(value => Number.isSafeInteger(value) && value >= 0 && value <= Math.ceil(decodedSeconds * 100))
  if (!evidence || !['silent', 'quiet-floor', 'noise'].includes(evidence.category) ||
      evidence.duration !== decodedSeconds || evidence.windowMs !== 10 ||
      JSON.stringify(evidence.thresholds) !== JSON.stringify(thresholds) ||
      !Array.isArray(evidence.channels) || evidence.channels.length !== layout.channels ||
      evidence.channels.some(channel => !channel || !['silent', 'noise', 'quiet', 'activity'].includes(channel.kind) ||
        !Number.isSafeInteger(channel.peak) || channel.peak < 0 || channel.peak > 32768 ||
        !validCounts(channel.counts) || !validCounts(channel.longest) ||
        (channel.kind === 'silent' && channel.peak !== 0) ||
        (channel.kind !== 'silent' && channel.peak === 0) ||
        (channel.noiseFloor !== null && (!channel.noiseFloor || !Object.values(channel.noiseFloor).every(Number.isFinite))))) {
    throw new Error('Model Host returned inconsistent source silence measurements')
  }
  const allSilent = evidence.channels.every(channel => channel.kind === 'silent')
  const allAtFloor = !allSilent && evidence.channels.every(channel => channel.kind === 'silent' || channel.noiseFloor)
  if (evidence.category !== (allSilent ? 'silent' : allAtFloor ? 'quiet-floor' : 'noise') ||
      (evidence.category === 'noise' && evidence.channels.some(channel => channel.kind === 'activity')) ||
      (evidence.category === 'quiet-floor' && layout.sampleRate !== 16000)) {
    throw new Error('Model Host returned inconsistent source silence verdict')
  }
  // Only the local persisted validity report can authorize rejecting a quiet
  // category as noise. The host never receives the previous transcript evidence.
  if (evidence.category === 'noise' && !contradicted && evidence.channels.some(channel => channel.kind === 'quiet')) return null
  return { ...evidence, contradicted }
}

export function validateRemoteSourcePreflight(
  raw: unknown,
  audioHash: string | undefined,
  container: RecordedAudioLayout['container'],
  contradicted: boolean
): RemoteSourcePreflight {
  const result = raw as Record<string, unknown>
  const layout = result?.layout as RecordedAudioLayout | undefined
  const decodedSeconds = Number(result?.decodedFrames) / 16000
  if (!result || result.model !== SOURCE_PREFLIGHT_MODEL || result.modelVersion !== '1' || result.sourcePreflightVersion !== 1 ||
      !audioHash || !/^[a-f0-9]{64}$/.test(audioHash) ||
      result.sourceAudioSha256 !== audioHash || !layout || layout.originalSha256 !== audioHash || layout.container !== container ||
      typeof layout.codec !== 'string' || !layout.codec || layout.codec.length > 80 ||
      ![1, 2].includes(layout.channels) || !Number.isSafeInteger(layout.sampleRate) || layout.sampleRate <= 0 ||
      !Number.isFinite(layout.durationSeconds) || layout.durationSeconds <= 0 || layout.durationSeconds > 21600 ||
      layout.durationSource !== 'decoder-probe' || !Number.isSafeInteger(result.decodedFrames) ||
      decodedSeconds <= 0 || result.decodedSampleRate !== 16000 || Math.abs(layout.durationSeconds - decodedSeconds) > 0.1 ||
      !Array.isArray(result.tracks) || result.tracks.length !== layout.channels ||
      result.tracks.some((track, i) => !track || track.sourceChannel !== i || track.durationSeconds !== layout.durationSeconds)) {
    throw new Error('Model Host returned a preflight for a different or incomplete original audio source')
  }
  for (const track of result.tracks) validateRemoteResult(track, 'vad', 'energy-vad-safety-v1')
  return { layout, evidence: validateEvidence(result.nullSignal, layout, decodedSeconds, contradicted), tracks: result.tracks }
}

export async function inspectRemoteSource(input: {
  path: string; recordingId: string; base?: string; token?: string; shouldContinue: () => boolean
  contradicted: boolean; store: RemoteJobStore; signal: AbortSignal; waitWhileHostBusy?: boolean
}): Promise<RemoteSourcePreflight | undefined> {
  if (!input.base || !input.token || !input.shouldContinue()) return undefined
  const container = await remotePreflightContainer(input.path, input.signal)
  if (!container || !input.shouldContinue()) return undefined
  const url = new URL(input.base)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    return undefined
  }
  const base = input.base.replace(/\/+$/, '')
  try {
    const response = await modelHostFetch(base + '/v1/capabilities', {
      headers: { authorization: 'Bearer ' + input.token },
      signal: AbortSignal.any([input.signal, AbortSignal.timeout(5000)])
    })
    if (response.status === 408 || response.status === 504) throw new Error('Remote preflight timed out')
    if (!response.ok) return undefined
    const caps = await response.json()
    if (caps.protocolVersion !== 1 || caps.sourcePreflight !== 1 || !Array.isArray(caps.models) ||
        !caps.models.includes(SOURCE_PREFLIGHT_MODEL)) return undefined
  } catch (error) {
    if (isProcessingTimeout(error)) throw error
    // Discovery is read-only. No upload or remote work has started here.
    input.signal.throwIfAborted()
    return undefined
  }
  input.signal.throwIfAborted()
  if (!input.shouldContinue()) return undefined
  const before = await stat(input.path, { bigint: true })
  let audioHash: string | undefined
  const store: RemoteJobStore = {
    ...input.store,
    load(key) {
      const identity = input.store.load(key)
      audioHash = identity?.request?.audioHash
      return identity
    },
    save(key, identity) {
      audioHash = identity.request?.audioHash
      input.store.save(key, identity)
    }
  }
  const result = await runRemoteWorkerJob({
    path: input.path, recordingId: input.recordingId, base, token: input.token,
    model: SOURCE_PREFLIGHT_MODEL, stage: 'vad', timeoutMs: 600000, waitWhileHostBusy: input.waitWhileHostBusy,
    shouldContinue: () => !input.signal.aborted && input.shouldContinue(), store,
  })
  const after = await stat(input.path, { bigint: true })
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || !input.shouldContinue()) {
    throw new Error('Original recording revision changed during remote source preflight')
  }
  return validateRemoteSourcePreflight(result, audioHash, container, input.contradicted)
}
