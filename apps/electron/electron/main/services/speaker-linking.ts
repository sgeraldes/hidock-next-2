import { spawn } from 'child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { dirname, join, isAbsolute } from 'path'
import { randomUUID } from 'crypto'
import { availableParallelism, constants as osConstants, setPriority, freemem, totalmem } from 'os'
import ffmpegPath from 'ffmpeg-static'
import { getConfig, getDataPath, updateConfig } from './config'
import { readProcessingTaskSettings } from '../../../src/shared/processing-task-settings'
import { queryAll, queryOne, runInTransaction, runNoSave, VOICE_CONFLICT_PREFIX } from './database'
import { recordDecisionNoSave, snapshotSpeakerNoSave, speakerSubjectKey, wasSpeakerUndoneFor } from './identity-decisions'
import { canUpgrade, methodConfidence } from './signal-tiers'
import { diarizeOnModelHost, ModelHostUnavailableError } from './model-host-client'
import { CANONICAL_VOICE_MODEL, resolveDiarizationEngine, resolveSpeakerEngine } from './speaker-engines'
import { detectHardware, gpuFingerprint } from './hardware-profile'
import { audioFingerprint, checkpointStage, stageFingerprint } from './stage-checkpoints'
import { inLocalComputeSlot, localMemoryReserveBytes } from './local-compute-slot'
import { hasRemoteJobIdentity } from './remote-job-checkpoints'

/** Default share of logical CPUs when the config does not say. */
const DEFAULT_DIARIZATION_CPU_PERCENT = 50

/**
 * Thread-count environment for the diarization worker.
 *
 * pyannote/torch size their thread pools from the machine's CPU count, so one
 * recording on a 24-thread box takes ~12 threads and the desktop stutters for
 * the whole run — with a backlog, for hours. Every one of these variables is
 * read by a different layer of the stack (OpenMP, Intel MKL, OpenBLAS, NumExpr,
 * and the worker's own torch.set_num_threads), and missing one is enough for
 * that layer to go back to using every core.
 *
 * Exported for tests: the arithmetic matters (a 0 or negative thread count
 * makes OpenMP fall back to "all cores", the exact thing this prevents).
 */
export function diarizationThreadEnv(cpuPercent?: number): Record<string, string> {
  // availableParallelism, not cpus().length: it honours the process's CPU
  // affinity, so a host pinned to a subset of cores (the perf harness does
  // exactly that) budgets against what it can actually run on. Same call the
  // embedder worker uses.
  const total = Math.max(1, availableParallelism())
  const pct = Number.isFinite(cpuPercent) && (cpuPercent as number) > 0
    ? Math.min(100, cpuPercent as number)
    : DEFAULT_DIARIZATION_CPU_PERCENT
  const threads = String(Math.max(1, Math.min(total, Math.floor((total * pct) / 100))))
  const policy = getConfig().transcription
  return {
    HIDOCK_WORKER_PRIORITY: policy.localComputePriority || 'below-normal',
    ...(policy.localComputeAccelerator === 'cpu' ? { CUDA_VISIBLE_DEVICES: '-1' } : {}),
    OMP_NUM_THREADS: threads,
    MKL_NUM_THREADS: threads,
    OPENBLAS_NUM_THREADS: threads,
    NUMEXPR_NUM_THREADS: threads,
    TORCH_NUM_THREADS: threads,
    HIDOCK_DIARIZATION_THREADS: threads
  }
}

export interface AcousticSegment {
  start: number
  end: number
  speaker: string
}

export interface AcousticSpeaker {
  label: string
  embedding: number[]
  speechSeconds: number
  qualityScore?: number
}

export interface AcousticWorkerResult {
  model: string
  modelVersion: string
  device: string
  resourcePolicy?: { cpuPercent?: number; threads?: number; runtimeThreads?: number; priority?: string; memoryMb?: number }
  segments: AcousticSegment[]
  speakers: AcousticSpeaker[]
  executionLocation?: 'local' | 'remote'
  host?: string
  hostJobId?: string
}

interface VoiceClusterRow {
  id: string
  model: string
  model_version: string
  embedding_dimension: number
  centroid_json: string
  observation_count: number
  total_speech_seconds: number
  contact_id: string | null
  contact_name: string | null
}

export interface VoiceMatch {
  localSpeakerLabel: string
  voiceClusterId: string
  stableLabel: string
  status: 'matched' | 'new' | 'needs_review'
  similarity: number | null
  runnerUpMargin: number | null
  contactId: string | null
  contactName: string | null
  speechSeconds: number
}

export interface SpeakerLinkingResult {
  available: boolean
  model: string
  modelVersion: string | null
  device: string | null
  resourcePolicy?: AcousticWorkerResult['resourcePolicy']
  segments: AcousticSegment[]
  matches: VoiceMatch[]
  reason?: string
  executionLocation?: 'local' | 'remote'
  host?: string
  hostJobId?: string
}

export interface MatchDecision {
  clusterId: string | null
  similarity: number | null
  runnerUpMargin: number | null
  status: 'matched' | 'new' | 'needs_review'
}

export interface VoiceMatchCandidate {
  id: string
  centroid: number[]
  /** Present only after independent manual/self-identification evidence. */
  contactId?: string | null
}

/**
 * An independently confirmed person anchor needs a deliberately stricter
 * absolute gate than an anonymous-cluster match. Anonymous near-duplicates of
 * that same person must not erase the identity by consuming the raw runner-up
 * margin, but a competing DIFFERENT anchored person still must.
 */
export const ANCHORED_VOICE_MATCH_THRESHOLD = 0.9

export class SpeakerLinkingUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SpeakerLinkingUnavailableError'
  }
}

/** Configured safety ceiling, never expanded to hours from audio duration. */
export function speakerLinkingTimeoutMs(
  configuredSeconds: number,
  _audioDurationSeconds?: number | null
): number {
  return Math.max(30, Math.min(3600, Number.isFinite(configuredSeconds) ? configuredSeconds : 600)) * 1000
}

/**
 * Local speaker linking is an optional enrichment stage. Environment/setup
 * failures must degrade to provider-managed diarization instead of preventing
 * the configured transcription provider from running.
 */
export function isSpeakerLinkingUnavailableDetail(detail: string): boolean {
  const unavailablePatterns = [
    /ModuleNotFoundError|No module named/i,
    /ImportError:|is required for a normal functioning/i,
    /FFmpeg is required .* not found/i,
    // The Windows py launcher cannot find the requested Python version.
    /No suitable Python runtime found/i,
    /GatedRepo|401|403|not authorized|cannot access gated/i,
    /out of memory|MemoryError|resource policy|memory budget|timed out/i
  ]
  return unavailablePatterns.some((pattern) => pattern.test(detail))
}

export function resolveSpeakerLinkingFfmpegPath(path: string | null): string | undefined {
  if (!path) return undefined
  // electron-builder unpacks native executables beside app.asar. Development
  // paths do not contain app.asar, so the replacement is harmless there.
  return path.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
}

export function normalizeEmbedding(values: number[]): number[] {
  if (!values.length || values.some((value) => !Number.isFinite(value))) return []
  const magnitude = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0))
  if (!Number.isFinite(magnitude) || magnitude <= 1e-12) return []
  return values.map((value) => value / magnitude)
}

export function cosineSimilarity(left: number[], right: number[]): number {
  if (left.length === 0 || left.length !== right.length) return -1
  const a = normalizeEmbedding(left)
  const b = normalizeEmbedding(right)
  if (!a.length || !b.length) return -1
  return a.reduce((sum, value, index) => sum + value * b[index], 0)
}

export function decideVoiceMatch(
  embedding: number[],
  candidates: VoiceMatchCandidate[],
  threshold: number,
  requiredMargin: number,
  excludedClusterIds: ReadonlySet<string> = new Set()
): MatchDecision {
  const ranked = candidates
    .filter((candidate) => !excludedClusterIds.has(candidate.id))
    .map((candidate) => ({ id: candidate.id, similarity: cosineSimilarity(embedding, candidate.centroid) }))
    .filter((candidate) => candidate.similarity >= -0.5)
    .sort((a, b) => b.similarity - a.similarity)
  if (!ranked.length) {
    return { clusterId: null, similarity: null, runnerUpMargin: null, status: 'new' }
  }
  const best = ranked[0]
  const margin = best.similarity - (ranked[1]?.similarity ?? -1)
  if (best.similarity >= threshold && margin >= requiredMargin) {
    return { clusterId: best.id, similarity: best.similarity, runnerUpMargin: margin, status: 'matched' }
  }

  // Once a voice has independent person evidence, compare its ambiguity
  // against OTHER known people rather than anonymous fragments. The previous
  // policy compared every near-duplicate UUID, so one false split made all
  // later observations ambiguous and minted another UUID on every call.
  const contactByCluster = new Map(candidates.map((candidate) => [candidate.id, candidate.contactId ?? null]))
  const bestByContact = new Map<string, { id: string; similarity: number }>()
  for (const candidate of ranked) {
    const contactId = contactByCluster.get(candidate.id)
    if (!contactId || bestByContact.has(contactId)) continue
    bestByContact.set(contactId, candidate)
  }
  const anchored = [...bestByContact.values()].sort((a, b) => b.similarity - a.similarity)
  const anchoredBest = anchored[0]
  if (anchoredBest) {
    const anchoredMargin = anchoredBest.similarity - (anchored[1]?.similarity ?? -1)
    if (
      anchoredBest.similarity >= Math.max(threshold, ANCHORED_VOICE_MATCH_THRESHOLD) &&
      anchoredMargin >= requiredMargin
    ) {
      return {
        clusterId: anchoredBest.id,
        similarity: anchoredBest.similarity,
        runnerUpMargin: anchoredMargin,
        status: 'matched'
      }
    }
  }
  return {
    clusterId: null,
    similarity: best.similarity,
    runnerUpMargin: margin,
    status: best.similarity >= threshold ? 'needs_review' : 'new'
  }
}

export function updateCentroid(
  previous: number[],
  previousWeight: number,
  observation: number[],
  observationWeight: number
): number[] {
  const a = normalizeEmbedding(previous)
  const b = normalizeEmbedding(observation)
  if (!a.length) return b
  if (!b.length || a.length !== b.length) return a
  const oldWeight = Math.max(0, previousWeight)
  const newWeight = Math.max(0.001, observationWeight)
  return normalizeEmbedding(a.map((value, index) =>
    ((value * oldWeight) + (b[index] * newWeight)) / (oldWeight + newWeight)
  ))
}

function resolveWorkerPath(configured: string): string {
  if (configured) return isAbsolute(configured) ? configured : join(process.cwd(), configured)
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    const packaged = join(resourcesPath, 'speaker-linking', 'worker.py')
    if (existsSync(packaged)) return packaged
  }
  return join(process.cwd(), 'resources', 'speaker-linking', 'worker.py')
}

export function supervisedRunnerPath(): string {
  return join(dirname(resolveWorkerPath('')), 'supervised_runner.py')
}

export function localModelEnvironment(cpuPercent?: number): Record<string, string> {
  const memoryMb = Math.floor(Math.min(8 * 1024 ** 3, totalmem() * 0.25, freemem() * 0.5) / 1024 ** 2)
  if (memoryMb < 1024) throw new SpeakerLinkingUnavailableError('Insufficient memory for local model; no worker started')
  return { ...diarizationThreadEnv(cpuPercent), HIDOCK_WORKER_MEMORY_MB: String(memoryMb) }
}

/**
 * Say the host is unavailable once, not once per recording.
 *
 * A backlog of two hundred recordings draining against a host that is switched
 * off would otherwise print two hundred identical lines and bury everything
 * else in the log.
 */
let lastModelHostComplaint = ''
/**
 * How many recordings are trying the host right now.
 *
 * Without this, one recording succeeding clears the complaint while another is
 * still failing, and the next failure prints the same line again. Two
 * recordings draining a backlog in parallel is the normal case, so the counter
 * is what makes "say it once" true rather than true-when-sequential.
 */
let remoteAttemptsInFlight = 0

/** Exported so a test can watch the same recording twice in one run. */
/** The model (and version) the library's voices were built with. */
export interface LibraryVoiceSpace {
  model: string
  modelVersion: string | null
  clusters: number
  anchored: number
  /** Voices from other models or versions: kept, but not matched until transferred. */
  otherModelClusters: number
  otherModelAnchored: number
}

/**
 * The embedding space of the existing voices: the model with the most
 * contact-anchored clusters, then the most clusters. Null for an empty library.
 *
 * Voice IDs match only within one model. Changing GPU or moving to the Model
 * Host does not change them (measured 24-sep: 35 voices matched across the
 * RTX 4090 and the CPU); changing the model does, silently. So the model that
 * writes voice evidence is pinned to this space.
 */
export function libraryVoiceSpace(): LibraryVoiceSpace | null {
  const row = queryOne<{ model: string; model_version: string | null; clusters: number; anchored: number }>(
    `SELECT model, model_version, COUNT(*) AS clusters,
            SUM(CASE WHEN contact_id IS NOT NULL THEN 1 ELSE 0 END) AS anchored
       FROM voice_clusters
      GROUP BY model, model_version
      ORDER BY anchored DESC, clusters DESC
      LIMIT 1`
  )
  if (!row) return null
  // Voices from any other model or version cannot match new recordings until a
  // model transfer brings them over (spec: canonical voice IDs). Counted so the
  // setup can say so instead of losing them silently.
  const other = queryOne<{ clusters: number; anchored: number }>(
    `SELECT COUNT(*) AS clusters, SUM(CASE WHEN contact_id IS NOT NULL THEN 1 ELSE 0 END) AS anchored
       FROM voice_clusters
      WHERE NOT (model = ? AND COALESCE(model_version, '') = COALESCE(?, ''))`,
    [row.model, row.model_version]
  )
  return {
    model: row.model,
    modelVersion: row.model_version,
    clusters: row.clusters,
    anchored: row.anchored ?? 0,
    otherModelClusters: other?.clusters ?? 0,
    otherModelAnchored: other?.anchored ?? 0
  }
}

/**
 * A result from a different model would start every voice from zero. Refuse it
 * rather than write it: the recording degrades to the transcriber's labels and
 * says why, and the library keeps its voices.
 */
export function assertInLibraryVoiceSpace(result: AcousticWorkerResult, space: LibraryVoiceSpace | null): void {
  if (!space) return
  if (result.model !== space.model) {
    throw new SpeakerLinkingUnavailableError(
      `voice model mismatch: this result came from ${result.model}, but the library's voices were built with ` +
        `${space.model}. Not writing it, so known voices keep matching.`
    )
  }
  if (space.modelVersion && result.modelVersion && result.modelVersion !== space.modelVersion) {
    console.warn(
      `[SpeakerLinking] voice model version changed: ${space.modelVersion} -> ${result.modelVersion}. ` +
        'New voices will not match voices from the old version until they are migrated.'
    )
  }
}

/** The model every engine must answer in: the library's, or the canonical default when it is empty. */
export function pinnedVoiceModel(): string {
  return libraryVoiceSpace()?.model ?? CANONICAL_VOICE_MODEL
}

export function resetModelHostComplaint(): void {
  lastModelHostComplaint = ''
  remoteAttemptsInFlight = 0
}

/**
 * Diarize on the model host when there is one, and here when there is not.
 *
 * Every reason the host does not produce a result — no host, not paired, off,
 * paused, busy, unreachable, the worker failed there — comes back as
 * ModelHostUnavailableError and ends in the local worker. The recording is
 * never failed because of the host.
 */
export async function diarize(
  audioPath: string,
  shouldContinue: () => boolean,
  audioDurationSeconds?: number | null,
  deps: {
    local?: typeof runWorker
    remote?: typeof diarizeOnModelHost
    /** Never ask the Model Host, even if one is paired (engine pyannote-local). */
    localOnly?: boolean
    recordingId?: string
  } = {}
): Promise<AcousticWorkerResult> {
  const local = deps.local || runWorker
  const remote = deps.remote || diarizeOnModelHost
  const snapshot = getConfig()
  const config = snapshot.transcription
  const policy = readProcessingTaskSettings(snapshot.processingTasks, 'speakerDiarization')
  if (resolveDiarizationEngine(config, policy.execution) === 'off') {
    throw new SpeakerLinkingUnavailableError('Speaker diarization is turned off.')
  }
  const localOnly = policy.execution !== 'remote' && (deps.localOnly || policy.execution === 'local')
  const url = config.modelHostUrl?.trim()
  const stillRemote = () => {
    const latest = getConfig()
    const updated = readProcessingTaskSettings(latest.processingTasks, 'speakerDiarization')
    return shouldContinue() && resolveDiarizationEngine(latest.transcription, updated.execution) !== 'off' &&
      updated.execution === policy.execution && updated.whenBusy === policy.whenBusy &&
      latest.transcription.modelHostUrl?.trim() === url && latest.transcription.modelHostToken === config.modelHostToken
  }
  const nativeDiarization = !localOnly && config.remoteDiarizationModel === 'nvidia/Nemotron-3-Diarization'
  const requestedModel = nativeDiarization ? 'nvidia/Nemotron-3-Diarization' : pinnedVoiceModel()
  // Recheck at the fallback boundary, after the remote await: that attempt may
  // have persisted an intent before losing its response. Unknown outcomes still
  // own the remote work, including an intent whose server ID was never received.
  const assertFallbackUnowned = () => {
    if (!stillRemote()) throw new SpeakerLinkingUnavailableError('Speaker policy changed. Local diarization was not started.')
    if (!deps.recordingId) {
      throw new SpeakerLinkingUnavailableError('A recording identity is required before local fallback. Local diarization was not started.')
    }
    try {
      if (!hasRemoteJobIdentity(deps.recordingId)) return
      const identities = queryAll<{ identity_json: string }>(
        'SELECT identity_json FROM remote_job_checkpoints WHERE recording_id = ?', [deps.recordingId])
      if (identities.length && identities.every(row =>
        ['completed', 'failed', 'cancelled', 'interrupted'].includes(JSON.parse(row.identity_json).observedStatus))) return
    } catch { /* An unreadable checkpoint cannot authorize duplicate local work. */ }
    throw new SpeakerLinkingUnavailableError('Remote work may still be running; reconcile its retained identity before local fallback. Local diarization was not started.')
  }
  const hostRequired = policy.execution === 'remote' || !localOnly && (
    nativeDiarization || (url ? config.modelHostLocalFallback !== true : resolveSpeakerEngine(config) === 'model-host')
  )
  if (!url && hostRequired) {
    throw new SpeakerLinkingUnavailableError('No model host is configured. Local diarization was not started.')
  }
  if (!url || localOnly) {
    if (!localOnly && deps.recordingId) assertFallbackUnowned()
    return { ...await local(audioPath, shouldContinue, audioDurationSeconds), executionLocation: 'local' }
  }

  remoteAttemptsInFlight += 1
  try {
    const result = await remote(
      audioPath,
      { url, token: config.modelHostToken || '' },
      {
        timeoutMs: speakerLinkingTimeoutMs(config.speakerLinkingTimeoutSeconds, audioDurationSeconds),
        shouldContinue: stillRemote,
        model: requestedModel,
        recordingId: deps.recordingId,
        ...(policy.whenBusy ? { waitWhileHostBusy: policy.whenBusy === 'wait' } : {})
      }
    )
    // Only the last one out clears it. Clearing while another recording is
    // still failing would make the next failure repeat a line already said.
    if (remoteAttemptsInFlight === 1) lastModelHostComplaint = ''
    if (!stillRemote()) throw new SpeakerLinkingUnavailableError('Speaker policy changed. The remote result was not applied.')
    const pinned = requestedModel
    if (result.model !== pinned) {
      if (hostRequired) {
        throw new SpeakerLinkingUnavailableError(`The host returned ${result.model}, not ${pinned}. Local diarization was not started.`)
      }
      // A host from before model pinning ignores the request and runs its own model.
      console.warn(
        `[SpeakerLinking] the Model Host used ${result.model}, not ${pinned} like the library's voices. Diarizing here instead.`
      )
      assertFallbackUnowned()
      return { ...await local(audioPath, shouldContinue, audioDurationSeconds), executionLocation: 'local' }
    }
    console.log(`[SpeakerLinking] diarized on the model host (${result.device})`)
    return { ...result, executionLocation: 'remote', host: url }
  } catch (error) {
    if (!(error instanceof ModelHostUnavailableError)) throw error
    if (hostRequired) {
      throw new SpeakerLinkingUnavailableError(`${error.message} Local diarization was not started.`)
    }
    assertFallbackUnowned()
    if (lastModelHostComplaint !== error.message) {
      lastModelHostComplaint = error.message
      console.warn(`[SpeakerLinking] ${error.message} Diarizing here instead.`)
    }
    return { ...await local(audioPath, shouldContinue, audioDurationSeconds), executionLocation: 'local' }
  } finally {
    remoteAttemptsInFlight -= 1
  }
}

function resolveVoicePython(): string {
  const configuredPython = getConfig().transcription.speakerLinkingPythonPath || (process.platform === 'win32' ? 'py' : 'python3')
  const localRuntime = process.platform === 'win32'
    ? join(process.cwd(), '.venv-speaker-linking', 'Scripts', 'python.exe')
    : join(process.cwd(), '.venv-speaker-linking', 'bin', 'python')
  return /^(py|python|python3)(\.exe)?$/i.test(configuredPython) && existsSync(localRuntime)
    ? localRuntime
    : configuredPython
}

/** Where the ONNX exports of the voice models live, next to the other local models. */
export function voiceOnnxDir(): string {
  return join(getDataPath(), 'models', 'voice-onnx-pyannote-3.1-v2')
}

const VOICE_ONNX_FILES = ['wespeaker-resnet34-lm-masked.onnx', 'segmentation-3.0.onnx']
/** Written last, after the exporter's own checks passed: its presence is what "ready" means. */
const VOICE_ONNX_MANIFEST = 'manifest.json'

/**
 * One local voice job at a time in this process, whatever asks for it: the two
 * queue lanes, the ONNX export and the DirectML probe. Two pyannote workers side
 * by side took 80% of the CPU; one at a time keeps the machine usable.
 */
export function inVoiceSlot<T>(job: () => Promise<T>, shouldContinue?: () => boolean): Promise<T> {
  return inLocalComputeSlot(job, shouldContinue,
    speakerLinkingTimeoutMs(getConfig().transcription.speakerLinkingTimeoutSeconds))
}

/** Voice jobs never compete with the desktop for the CPU. */
function lowerPriority(pid: number | undefined): void {
  if (!pid) return
  try {
    setPriority(pid, osConstants.priority.PRIORITY_BELOW_NORMAL)
  } catch {
    /* the worker also lowers its own priority at start */
  }
}

/** Ready means a manifest whose every file exists with the recorded size. */
export function voiceOnnxReady(dir: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, VOICE_ONNX_MANIFEST), 'utf8')) as { files?: Record<string, number> }
    const files = manifest.files ?? {}
    return VOICE_ONNX_FILES.every((f) => typeof files[f] === 'number' && existsSync(join(dir, f)) && statSync(join(dir, f)).size === files[f])
  } catch {
    return false
  }
}

/**
 * Stop a worker and everything it started. On Windows `kill()` ends only the
 * Python process; the FFmpeg it runs keeps decoding (SPEC-013).
 */
function killTree(child: { pid?: number; kill: () => boolean }): Promise<void> {
  if (process.platform !== 'win32' || !child.pid) {
    child.kill()
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    killer.on('error', () => {
      child.kill()
      resolve()
    })
    // 128: the process was already gone. Anything else: fall back to killing the parent.
    killer.on('close', (code) => {
      if (code !== 0 && code !== 128) child.kill()
      resolve()
    })
  })
}

let voiceOnnxExport: Promise<void> | null = null

/**
 * Export the voice models to ONNX once, with the same Python environment that
 * already holds the pyannote weights. The exporter writes into a staging folder
 * and exits non-zero if any export differs from PyTorch; only then is the folder
 * published under its final name with a manifest. A killed or failed export
 * leaves nothing that looks ready.
 */
export function ensureVoiceOnnxModels(): Promise<void> {
  const dir = voiceOnnxDir()
  if (voiceOnnxReady(dir)) return Promise.resolve()
  if (voiceOnnxExport) return voiceOnnxExport
  const exporter = join(dirname(resolveWorkerPath(getConfig().transcription.speakerLinkingWorkerPath)), 'export_voice_onnx.py')
  if (!existsSync(exporter)) {
    return Promise.reject(new SpeakerLinkingUnavailableError(`voice model exporter not found: ${exporter}`))
  }
  const staging = `${dir}.staging`
  voiceOnnxExport = inVoiceSlot(
    () =>
      new Promise<void>((resolve, reject) => {
        rmSync(staging, { recursive: true, force: true })
        mkdirSync(staging, { recursive: true })
        const config = getConfig().transcription
        console.log(`[SpeakerLinking] Exporting the voice models to ONNX (once), staging in ${staging}`)
        const child = spawn(resolveVoicePython(), [exporter, staging], {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            HF_HUB_OFFLINE: '1',
            HF_TOKEN: config.localAsrHfToken || process.env.HF_TOKEN,
            ...diarizationThreadEnv(config.speakerLinkingCpuPercent)
          }
        })
        lowerPriority(child.pid)
        let tail = ''
        const keep = (chunk: Buffer) => {
          tail = (tail + chunk.toString()).slice(-4000)
        }
        child.stdout.on('data', keep)
        child.stderr.on('data', keep)
        const timer = setTimeout(() => void killTree(child), 10 * 60 * 1000)
        child.on('error', (e) => {
          clearTimeout(timer)
          reject(new SpeakerLinkingUnavailableError(`voice model export could not start: ${e.message}`))
        })
        child.on('close', (code) => {
          clearTimeout(timer)
          try {
            if (code !== 0 || !VOICE_ONNX_FILES.every((f) => existsSync(join(staging, f)))) {
              throw new SpeakerLinkingUnavailableError(`voice model export failed (exit ${code}): ${tail.trim().slice(-600)}`)
            }
            const files = Object.fromEntries(VOICE_ONNX_FILES.map((f) => [f, statSync(join(staging, f)).size]))
            writeFileSync(join(staging, VOICE_ONNX_MANIFEST), JSON.stringify({ files, exportedAt: new Date().toISOString() }))
            // Publish: whatever sat under the final name without a manifest is not an export.
            rmSync(dir, { recursive: true, force: true })
            renameSync(staging, dir)
            console.log(`[SpeakerLinking] Voice models exported and checked:\n${tail.trim()}`)
            resolve()
          } catch (e) {
            rmSync(staging, { recursive: true, force: true })
            reject(e)
          }
        })
      })
  ).finally(() => {
    voiceOnnxExport = null
  })
  return voiceOnnxExport
}

/** Longest a single DirectML call may take; the display GPU cannot be preempted. */
export const DML_CALL_BUDGET_MS = 50

type DmlVerdict = { fingerprint: string; ok: boolean; maxMs: number | null; at: string; reason?: string }

function recordDmlVerdict(verdict: DmlVerdict): void {
  void updateConfig('transcription', { onnxDmlProbe: verdict }).catch((e) =>
    console.warn('[SpeakerLinking] could not store the DirectML verdict:', e)
  )
}

let hardwareOnce: ReturnType<typeof detectHardware> | null = null

/**
 * The ONNX Runtime provider for this run. DirectML only on an AMD, Intel or
 * NVIDIA GPU, and only after a probe on that exact GPU proved every single-chunk
 * call finishes under DML_CALL_BUDGET_MS. Unproven means the CPU: a GPU call
 * cannot be interrupted, so the proof has to come before the real work.
 */
async function onnxProvider(): Promise<'dml' | 'cpu'> {
  hardwareOnce ??= detectHardware()
  const hardware = await hardwareOnce.catch(() => null)
  if (!hardware || hardware.detectionFailed) return 'cpu'
  if (!hardware.gpus.some((g) => g.vendor === 'amd' || g.vendor === 'intel' || g.vendor === 'nvidia')) return 'cpu'
  // Driver versions are part of the evidence: a driver update means a new probe.
  const fingerprint = `${gpuFingerprint(hardware)}|${hardware.gpus.map((g) => g.driver ?? '?').sort().join(',')}`
  const known = getConfig().transcription.onnxDmlProbe
  if (known && known.fingerprint === fingerprint) return known.ok ? 'dml' : 'cpu'
  const verdict = await inVoiceSlot(() => probeDirectMl(fingerprint))
  recordDmlVerdict(verdict)
  console.log(`[SpeakerLinking] DirectML probe on ${fingerprint}: ${verdict.ok ? 'passed' : 'failed'} (max ${verdict.maxMs ?? '?'} ms)${verdict.reason ? `: ${verdict.reason}` : ''}`)
  return verdict.ok ? 'dml' : 'cpu'
}

function probeDirectMl(fingerprint: string): Promise<DmlVerdict> {
  const at = new Date().toISOString()
  const workerPath = resolveWorkerPath(getConfig().transcription.speakerLinkingWorkerPath)
  return new Promise((resolve) => {
    const child = spawn(resolveVoicePython(), [workerPath, '--probe-dml', '--onnx-dir', voiceOnnxDir()], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...diarizationThreadEnv(getConfig().transcription.speakerLinkingCpuPercent) }
    })
    lowerPriority(child.pid)
    let out = ''
    let err = ''
    child.stdout.on('data', (c: Buffer) => (out += c.toString()))
    child.stderr.on('data', (c: Buffer) => (err = (err + c.toString()).slice(-2000)))
    const timer = setTimeout(() => void killTree(child), 120_000)
    const fail = (reason: string) => resolve({ fingerprint, ok: false, maxMs: null, at, reason })
    child.on('error', (e) => {
      clearTimeout(timer)
      fail(e.message)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) return fail(err.trim().split('\n').slice(-3).join(' ') || `exit ${code}`)
      try {
        const r = JSON.parse(out) as { ok: boolean; maxMs: number }
        resolve({ fingerprint, ok: r.ok === true && r.maxMs <= DML_CALL_BUDGET_MS, maxMs: r.maxMs, at })
      } catch {
        fail('probe printed no result')
      }
    })
  })
}

/**
 * A failure of DirectML itself (provider, device, kernel), as opposed to a
 * timeout, a cancellation, unreadable audio or a broken worker contract: only
 * these get a CPU rerun, so a slow DirectML run cannot double the voice step.
 */
export function isDirectMlFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  if (/timed out|cancelled|ineligible|invalid speaker-linking worker output/i.test(message)) return false
  return /DirectML|DmlExecutionProvider|\bDML\b|D3D12|DXGI|MLOperatorAuthorImpl/i.test(message)
}

async function runOnnxWorker(
  audioPath: string,
  shouldContinue: () => boolean,
  audioDurationSeconds?: number | null
): Promise<AcousticWorkerResult> {
  await ensureVoiceOnnxModels()
  const provider = await onnxProvider()
  const args = (p: 'dml' | 'cpu') => ['--engine', 'onnx', '--onnx-dir', voiceOnnxDir(), '--onnx-provider', p]
  if (provider === 'cpu') return runWorker(audioPath, shouldContinue, audioDurationSeconds, args('cpu'))
  try {
    return await runWorker(audioPath, shouldContinue, audioDurationSeconds, args('dml'))
  } catch (error) {
    if (!shouldContinue() || !isDirectMlFailure(error)) throw error
    // DirectML failed on this machine: this recording goes to the CPU now, and
    // so does every later one until the GPU changes.
    const message = (error as Error).message
    console.warn(`[SpeakerLinking] DirectML run failed (${message.slice(0, 200)}); retrying on the CPU`)
    const hardware = await hardwareOnce?.catch(() => null)
    if (hardware) recordDmlVerdict({ fingerprint: `${gpuFingerprint(hardware)}|${hardware.gpus.map((g) => g.driver ?? '?').sort().join(',')}`, ok: false, maxMs: null, at: new Date().toISOString(), reason: message.slice(0, 300) })
    return runWorker(audioPath, shouldContinue, audioDurationSeconds, args('cpu'))
  }
}

/** Every local voice worker runs through the single voice slot. */
function runWorker(
  audioPath: string,
  shouldContinue: () => boolean,
  audioDurationSeconds?: number | null,
  engineArgs: string[] = []
): Promise<AcousticWorkerResult> {
  const stuckError = () =>
    new SpeakerLinkingUnavailableError('a stopped voice worker has not exited yet; continuing without voices')
  if (stuckWorkers > 0) return Promise.reject(stuckError())
  return new Promise((resolve, reject) => {
    let abandoned = false
    // If a worker gets stuck while this job waits for the slot, this job gives up
    // its voice step at once instead of waiting behind a process that may never end.
    const bail = () => {
      abandoned = true
      reject(stuckError())
    }
    onWorkerStuck.add(bail)
    inVoiceSlot(async () => {
      onWorkerStuck.delete(bail)
      if (abandoned) return
      const hold: WorkerHold = {}
      const result = spawnWorker(audioPath, shouldContinue, audioDurationSeconds, engineArgs, hold)
      result.then(resolve, reject)
      await result.catch(() => undefined)
      // The slot stays held until the worker process has really exited. A stop can
      // give up on the job after its 15 s ceiling (the recording then goes on
      // without voices), but the next voice job still waits for this process.
      if (hold.exited) await hold.exited
    }, shouldContinue).catch((error: unknown) => {
      onWorkerStuck.delete(bail)
      reject(error)
    })
  })
}

/** Workers stopped but not yet exited: while any exists, voice jobs are skipped, not queued. */
let stuckWorkers = 0
const onWorkerStuck = new Set<() => void>()

function markWorkerStuck(exited: Promise<void>): void {
  stuckWorkers += 1
  for (const bail of [...onWorkerStuck]) bail()
  onWorkerStuck.clear()
  void exited.then(() => {
    stuckWorkers -= 1
  })
}

/** Filled by spawnWorker: settles when the worker process has exited (or never started). */
type WorkerHold = { exited?: Promise<void> }

function spawnWorker(
  audioPath: string,
  shouldContinue: () => boolean,
  audioDurationSeconds?: number | null,
  engineArgs: string[] = [],
  hold: WorkerHold = {}
): Promise<AcousticWorkerResult> {
  const config = getConfig().transcription
  const workerPath = resolveWorkerPath(config.speakerLinkingWorkerPath)
  if (!existsSync(workerPath)) {
    return Promise.reject(new SpeakerLinkingUnavailableError(`speaker-linking worker not found: ${workerPath}`))
  }
  const python = resolveVoicePython()
  // The library's model, alone: a fallback to another model would not match its voices.
  const model = pinnedVoiceModel()
  const fallbackModel = model
  const memoryMb = Math.floor(Math.min(8 * 1024 ** 3, totalmem() * 0.25, freemem() * 0.5) / 1024 ** 2)
  if (memoryMb < 1024) {
    return Promise.reject(new SpeakerLinkingUnavailableError('Insufficient memory for local diarization; no worker started'))
  }
  const args = [
    ...(process.platform === 'win32' && /(^|[\\/])py(?:\.exe)?$/i.test(python) ? ['-3.11'] : []),
    workerPath,
    '--audio', audioPath,
    '--model', model,
    '--fallback-model', fallbackModel,
    '--min-speech-seconds', String(config.speakerLinkingMinSpeechSeconds),
    ...engineArgs
  ]
  return new Promise((resolve, reject) => {
    const child = spawn(python, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        FFMPEG_PATH: resolveSpeakerLinkingFfmpegPath(ffmpegPath) || process.env.FFMPEG_PATH,
        HF_TOKEN: config.localAsrHfToken || process.env.HF_TOKEN,
        HIDOCK_WORKER_MEMORY_MB: String(memoryMb),
        HUGGINGFACE_HUB_TOKEN: config.localAsrHfToken || process.env.HUGGINGFACE_HUB_TOKEN,
        ...diarizationThreadEnv(config.speakerLinkingCpuPercent)
      }
    })
    lowerPriority(child.pid)
    let stdout = ''
    let stderr = ''
    const cap = 25 * 1024 * 1024
    const timeoutMs = speakerLinkingTimeoutMs(config.speakerLinkingTimeoutSeconds, audioDurationSeconds)
    // The worker's own exit (or a failed start). runWorker holds the voice slot on
    // this, so no other voice job starts while this process still runs.
    const exited = new Promise<void>((resolve) => {
      child.once('close', () => resolve())
      child.once('error', () => resolve())
    })
    hold.exited = exited
    // Stopping ends the whole tree, then settles the job once the worker exited.
    // The 15 s ceiling bounds everything, taskkill included, so the job always settles.
    // If it has not exited 15 s later, the kill is repeated and the job settles
    // anyway (the recording continues without voices); the slot keeps waiting.
    let stopping: Promise<void> | null = null
    const stop = (error: Error) => {
      if (stopping) return
      clearTimeout(timeout)
      clearInterval(cancellation)
      let ceilingTimer: ReturnType<typeof setTimeout> | undefined
      const ceiling = new Promise<void>((resolve) => {
        ceilingTimer = setTimeout(() => {
          console.warn(`[SpeakerLinking] worker ${child.pid} still running 15 s after it was stopped; killing again`)
          markWorkerStuck(exited)
          void killTree(child)
          try {
            if (child.pid) process.kill(child.pid)
          } catch {
            /* already gone */
          }
          resolve()
        }, 15_000)
      })
      stopping = Promise.race([Promise.all([killTree(child), exited]).then(() => undefined), ceiling]).then(() => {
        clearTimeout(ceilingTimer)
        reject(error)
      })
    }
    const timeout = setTimeout(() => {
      // A timeout means the worker could not serve THIS recording in budget, not that the
      // audio is bad: degrade to provider-managed diarization instead of failing the
      // transcript (the transcript is the product, voice linking is the enhancement).
      stop(new SpeakerLinkingUnavailableError(
        `speaker-linking timed out after ${Math.round(timeoutMs / 1000)} seconds`
      ))
    }, timeoutMs)
    const cancellation = setInterval(() => {
      if (!shouldContinue()) stop(new Error('speaker-linking cancelled because recording became ineligible'))
        else if (freemem() < localMemoryReserveBytes()) {
          stop(new SpeakerLinkingUnavailableError('Local memory budget exhausted; optional speaker linking paused'))
        }
    }, 1000)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < cap) stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < cap) stderr += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timeout)
      clearInterval(cancellation)
      reject(new SpeakerLinkingUnavailableError(`failed to start speaker-linking worker: ${error.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timeout)
      clearInterval(cancellation)
      if (stopping) return // settled by stop() once the tree is gone
      if (code !== 0) {
        const detail = stderr.trim().split('\n').slice(-12).join('\n') || `speaker-linking exited with code ${code}`
        if (isSpeakerLinkingUnavailableDetail(detail)) {
          reject(new SpeakerLinkingUnavailableError(detail))
        } else {
          reject(new Error(detail))
        }
        return
      }
      try {
        const parsed = JSON.parse(stdout) as AcousticWorkerResult
        if (!parsed.model || !parsed.modelVersion || !Array.isArray(parsed.segments) || !Array.isArray(parsed.speakers)) {
          throw new Error('worker returned an incomplete result')
        }
        resolve(parsed)
      } catch (error) {
        reject(new Error(`invalid speaker-linking worker output: ${(error as Error).message}`))
      }
    })
  })
}

function parseCentroid(row: VoiceClusterRow): number[] {
  try {
    const parsed = JSON.parse(row.centroid_json)
    return Array.isArray(parsed) ? parsed.map(Number) : []
  } catch {
    return []
  }
}

function stableVoiceLabel(clusterId: string): string {
  return `Voice ${clusterId.replace(/-/g, '').slice(0, 6).toUpperCase()}`
}

function removeExistingRecordingEvidence(recordingId: string): void {
  const affected = queryAll<{ voice_cluster_id: string }>(
    'SELECT DISTINCT voice_cluster_id FROM voice_cluster_observations WHERE recording_id = ?',
    [recordingId]
  ).map((row) => row.voice_cluster_id)
  runNoSave('DELETE FROM recording_voice_clusters WHERE recording_id = ?', [recordingId])
  runNoSave('DELETE FROM voice_cluster_observations WHERE recording_id = ?', [recordingId])
  for (const clusterId of affected) {
    const observations = queryAll<{ embedding_json: string; speech_seconds: number }>(
      'SELECT embedding_json, speech_seconds FROM voice_cluster_observations WHERE voice_cluster_id = ?',
      [clusterId]
    )
    if (!observations.length) {
      runNoSave('DELETE FROM voice_clusters WHERE id = ?', [clusterId])
      continue
    }
    let centroid: number[] = []
    let totalWeight = 0
    for (const observation of observations) {
      let embedding: number[] = []
      try {
        const parsed = JSON.parse(observation.embedding_json)
        embedding = Array.isArray(parsed) ? parsed.map(Number) : []
      } catch { /* malformed evidence is ignored */ }
      if (!embedding.length) continue
      centroid = updateCentroid(centroid, totalWeight, embedding, observation.speech_seconds)
      totalWeight += Math.max(0.001, observation.speech_seconds)
    }
    if (!centroid.length) {
      runNoSave('DELETE FROM voice_clusters WHERE id = ?', [clusterId])
      continue
    }
    runNoSave(
      `UPDATE voice_clusters SET centroid_json = ?, observation_count = ?, total_speech_seconds = ?,
       updated_at = ? WHERE id = ?`,
      [JSON.stringify(centroid), observations.length, totalWeight, new Date().toISOString(), clusterId]
    )
  }
}

function persistMatches(recordingId: string, result: AcousticWorkerResult): VoiceMatch[] {
  const snapshot = getConfig()
  const config = snapshot.transcription
  const conservative = readProcessingTaskSettings(snapshot.processingTasks, 'speakerDiarization').matchThreshold === 'conservative'
  const threshold = conservative ? Math.max(config.speakerLinkingMatchThreshold, ANCHORED_VOICE_MATCH_THRESHOLD)
    : config.speakerLinkingMatchThreshold
  return runInTransaction(() => {
    removeExistingRecordingEvidence(recordingId)
    const dimension = result.speakers.find((speaker) => speaker.embedding.length > 0)?.embedding.length ?? 0
    if (!dimension) return []
    const clusters = queryAll<VoiceClusterRow>(
      `SELECT vc.*, c.name AS contact_name FROM voice_clusters vc
       LEFT JOIN contacts c ON c.id = vc.contact_id
       WHERE vc.model = ? AND vc.model_version = ? AND vc.embedding_dimension = ?`,
      [result.model, result.modelVersion, dimension]
    )
    const candidates: VoiceMatchCandidate[] = clusters.map((cluster) => ({
      id: cluster.id,
      centroid: parseCentroid(cluster),
      contactId: cluster.contact_id
    }))
    const rowsById = new Map(clusters.map((cluster) => [cluster.id, cluster]))
    const used = new Set<string>()
    const matches: VoiceMatch[] = []
    for (const speaker of result.speakers) {
      const embedding = normalizeEmbedding(speaker.embedding)
      if (!embedding.length || speaker.speechSeconds < config.speakerLinkingMinSpeechSeconds) continue
      const decision = decideVoiceMatch(
        embedding,
        candidates,
        threshold,
        config.speakerLinkingMatchMargin,
        used
      )
      const clusterId = decision.clusterId ?? randomUUID()
      let row = rowsById.get(clusterId)
      if (row) {
        const centroid = updateCentroid(
          parseCentroid(row),
          row.total_speech_seconds,
          embedding,
          speaker.speechSeconds
        )
        runNoSave(
          `UPDATE voice_clusters SET centroid_json = ?, observation_count = observation_count + 1,
           total_speech_seconds = total_speech_seconds + ?, updated_at = ? WHERE id = ?`,
          [JSON.stringify(centroid), speaker.speechSeconds, new Date().toISOString(), clusterId]
        )
      } else {
        runNoSave(
          `INSERT INTO voice_clusters
           (id, model, model_version, embedding_dimension, centroid_json, observation_count, total_speech_seconds)
           VALUES (?, ?, ?, ?, ?, 1, ?)`,
          [clusterId, result.model, result.modelVersion, dimension, JSON.stringify(embedding), speaker.speechSeconds]
        )
        row = {
          id: clusterId,
          model: result.model,
          model_version: result.modelVersion,
          embedding_dimension: dimension,
          centroid_json: JSON.stringify(embedding),
          observation_count: 1,
          total_speech_seconds: speaker.speechSeconds,
          contact_id: null,
          contact_name: null
        }
        rowsById.set(clusterId, row)
        candidates.push({ id: clusterId, centroid: embedding, contactId: null })
      }
      used.add(clusterId)
      const stableLabel = stableVoiceLabel(clusterId)
      runNoSave(
        `INSERT INTO voice_cluster_observations
         (id, voice_cluster_id, recording_id, local_speaker_label, embedding_json, speech_seconds,
          quality_score, similarity, runner_up_margin)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          randomUUID(), clusterId, recordingId, speaker.label, JSON.stringify(embedding), speaker.speechSeconds,
          speaker.qualityScore ?? null, decision.similarity, decision.runnerUpMargin
        ]
      )
      runNoSave(
        `INSERT INTO recording_voice_clusters
         (recording_id, local_speaker_label, transcript_speaker_label, voice_cluster_id,
          match_status, similarity, runner_up_margin)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [recordingId, speaker.label, stableLabel, clusterId, decision.status, decision.similarity, decision.runnerUpMargin]
      )
      matches.push({
        localSpeakerLabel: speaker.label,
        voiceClusterId: clusterId,
        stableLabel,
        status: decision.status,
        similarity: decision.similarity,
        runnerUpMargin: decision.runnerUpMargin,
        contactId: row.contact_id,
        contactName: row.contact_name,
        speechSeconds: speaker.speechSeconds
      })
    }
    return matches
  })
}

export async function runSpeakerLinkingPreflight(
  recordingId: string,
  audioPath: string,
  shouldContinue: () => boolean,
  audioDurationSeconds?: number | null
): Promise<SpeakerLinkingResult> {
  const current = getConfig()
  const config = current.transcription
  const policy = readProcessingTaskSettings(current.processingTasks, 'speakerDiarization')
  const engine = resolveDiarizationEngine(config, policy.execution)
  const skip = policy.speakerHandling === 'tracks' || policy.speakerHandling === 'remote'
  if (engine === 'off' || skip) {
    return {
      available: false,
      model: pinnedVoiceModel(),
      modelVersion: null,
      device: null,
      segments: [],
      matches: [],
      reason: skip ? 'Whole-file speaker analysis excluded by track policy'
        : 'voice recognition is turned off in Speakers & voices'
    }
  }
  // pyannote-local and onnx-local skip the host; model-host (and auto with a host) tries it first.
  const expectedSpeakers = engine === 'pyannote-local'
    ? readProcessingTaskSettings(current.processingTasks, 'speakerDiarization').expectedSpeakers
    : undefined
  const local = expectedSpeakers == null ? undefined : (
    path: string, eligible: () => boolean, duration?: number | null
  ) => runWorker(path, eligible, duration, [
    '--min-speakers', String(expectedSpeakers),
    ...(expectedSpeakers < 5 ? ['--max-speakers', String(expectedSpeakers)] : [])
  ])
  const continueDiarization = () => {
    const latest = getConfig()
    const updated = readProcessingTaskSettings(latest.processingTasks, 'speakerDiarization')
    return shouldContinue() && resolveDiarizationEngine(latest.transcription, updated.execution) === engine &&
      updated.execution === policy.execution && updated.whenBusy === policy.whenBusy &&
      updated.speakerHandling === policy.speakerHandling
  }
  const fingerprint = await audioFingerprint(audioPath, continueDiarization)
  const result = await checkpointStage(recordingId, 'acoustic-diarization', stageFingerprint(
    fingerprint, engine, pinnedVoiceModel(), config.remoteDiarizationModel || '', config.modelHostUrl || '',
    config.localComputeAccelerator, ...(policy.execution === 'remote' ? ['remote-only'] : []), ...(expectedSpeakers == null ? [] : [expectedSpeakers])
  ), async () => engine === 'onnx-local'
      ? await runOnnxWorker(audioPath, continueDiarization, audioDurationSeconds)
      : engine === 'pyannote-local'
        ? await diarize(audioPath, continueDiarization, audioDurationSeconds, { local, localOnly: true })
        : await diarize(audioPath, continueDiarization, audioDurationSeconds, { recordingId }), continueDiarization)
  if (!continueDiarization()) throw new Error('speaker-linking cancelled because recording became ineligible')
  const segmentationOnly = result.model === 'nvidia/Nemotron-3-Diarization' ||
    policy.voiceMatching === 'anonymous' ||
    readProcessingTaskSettings(getConfig().processingTasks, 'speakerDiarization').voiceMatching === 'anonymous'
  if (!segmentationOnly) assertInLibraryVoiceSpace(result, libraryVoiceSpace())
  // A diarizer without embeddings cannot replace or delete persistent voice evidence.
  const matches = segmentationOnly ? [] : persistMatches(recordingId, result)
  return {
    available: true,
    model: result.model,
    modelVersion: result.modelVersion,
    device: result.device,
    resourcePolicy: result.resourcePolicy,
    executionLocation: result.executionLocation ?? 'local',
    host: result.host,
    hostJobId: result.hostJobId,
    segments: result.segments,
    matches
  }
}

function overlapSeconds(a: AcousticSegment, b: AcousticSegment): number {
  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start))
}

/** Overlap fraction at/above which an acoustic voice confidently owns a turn. */
export const STRONG_SPEAKER_OVERLAP = 0.35
/** Below this, the acoustic evidence is too thin to name a voice at all. */
export const WEAK_SPEAKER_OVERLAP = 0.05

/** How a turn's final speaker label was decided (persisted per turn). */
export type SpeakerAttribution = 'acoustic' | 'acoustic-weak' | 'unresolved'

/** Label used when no acoustic voice can be attributed to a turn. */
export const UNRESOLVED_SPEAKER_LABEL = 'Unknown speaker'

/**
 * Re-label provider turns by maximum overlap with the independent local
 * acoustic segmentation. Provider text/timestamps stay intact; only the
 * anonymous speaker label is reconciled.
 *
 * Every turn ends up on the SAME label scheme. Previously a turn that missed
 * the overlap gate kept whatever the provider had called it, and the provider
 * had been shown the raw SPEAKER_NN local labels (see
 * buildSpeakerLinkingContext) - so one 1:1 call came out carrying
 * "Voice C5C45B", "Voice 72D115", "SPEAKER_00" AND "SPEAKER_01", which reads
 * downstream as four people and makes one speaker appear to change identity
 * mid-answer. Turns that cannot be attributed are now labelled explicitly as
 * unknown and carry speakerAttribution / speakerConfidence so a consumer can
 * drop exactly those turns instead of distrusting the whole file.
 */
export function reconcileProviderSpeakers(
  speakersJson: string | undefined,
  linking: SpeakerLinkingResult
): string | undefined {
  if (!speakersJson) return speakersJson
  try {
    const turns = JSON.parse(speakersJson) as Array<Record<string, unknown>>
    if (!Array.isArray(turns)) return speakersJson
    const stableByLocal = new Map(linking.matches.map((match) => [match.localSpeakerLabel, match.stableLabel]))
    const knownStable = new Set(stableByLocal.values())
    const rewritten = turns.map((turn) => {
      // These labels belong to independent source channels. Whole-recording
      // diarization has no channel-qualified evidence, so temporal overlap alone
      // cannot replace them (simultaneous speakers may occupy both channels).
      // Preserve all source metadata and the original overlapping turns.
      if (turn.sourceChannel !== undefined && turn.sourceChannel !== null) return turn
      // Contextual ASR windows may contain several acoustic speakers. Dominant
      // overlap cannot attribute every word in that window to a single voice.
      if (turn.speakerAssignment === 'unresolved-mixed-or-context') {
        return { ...turn, speaker: UNRESOLVED_SPEAKER_LABEL,
          speakerAttribution: 'unresolved', speakerConfidence: 0 }
      }
      if (!linking.available || !linking.matches.length) return turn
      const start = Number(turn.start)
      const end = Number(turn.end)
      const unresolvedSlice = turn.crossSliceIdentity === 'unresolved'
      const unresolved = (): Record<string, unknown> => ({
        ...turn,
        // Keep an already-stable label if the provider happened to echo one;
        // otherwise never leave a foreign scheme in place.
        speaker: unresolvedSlice || knownStable.has(String(turn.speaker)) ? turn.speaker : UNRESOLVED_SPEAKER_LABEL,
        speakerAttribution: 'unresolved',
        speakerConfidence: 0
      })
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return unresolved()
      const target = { start, end, speaker: '' }
      const overlapByLocal = new Map<string, number>()
      for (const segment of linking.segments) {
        const overlap = overlapSeconds(target, segment)
        if (overlap > 0) overlapByLocal.set(segment.speaker, (overlapByLocal.get(segment.speaker) ?? 0) + overlap)
      }
      const best = [...overlapByLocal.entries()].sort((a, b) => b[1] - a[1])[0]
      if (!best) return unresolved()
      const ratio = best[1] / (end - start)
      const stable = stableByLocal.get(best[0])
      if (!stable || ratio < WEAK_SPEAKER_OVERLAP || (unresolvedSlice && ratio < STRONG_SPEAKER_OVERLAP)) return unresolved()
      return {
        ...turn,
        speaker: stable,
        speakerAttribution: ratio >= STRONG_SPEAKER_OVERLAP ? 'acoustic' : 'acoustic-weak',
        ...(turn.crossSliceIdentity ? { crossSliceIdentity: ratio >= STRONG_SPEAKER_OVERLAP ? 'acoustic' : 'unresolved' } : {}),
        speakerConfidence: Math.round(Math.min(1, ratio) * 100) / 100
      }
    })
    return JSON.stringify(rewritten)
  } catch {
    return speakersJson
  }
}

export function buildSpeakerLinkingContext(linking: SpeakerLinkingResult): string {
  if (!linking.available) return `LOCAL SPEAKER LINKING: unavailable (${linking.reason ?? 'unknown reason'})`
  const identities = linking.matches.map((match) =>
    match.stableLabel +
    (match.contactName ? ` (known contact: ${match.contactName})` : ' (identity unknown)')
  )
  // Emit ONLY stable labels. Listing the raw SPEAKER_NN local labels here
  // taught the provider a second naming scheme, which it then mixed into
  // its own output alongside the stable one.
  const stableByLocal = new Map(linking.matches.map((match) => [match.localSpeakerLabel, match.stableLabel]))
  return `LOCAL ACOUSTIC SPEAKER EVIDENCE (authoritative for speaker boundaries; names remain evidence-bound):
Model: ${linking.model}@${linking.modelVersion}; device: ${linking.device ?? 'unknown'}
Voices: ${identities.join('; ') || 'none with enough speech'}
Use EXACTLY these voice labels; never invent a different speaker naming scheme.
Segments: ${linking.segments.map((segment) =>
    `${segment.start.toFixed(2)}-${segment.end.toFixed(2)}s ${stableByLocal.get(segment.speaker) ?? segment.speaker}`
  ).join(', ')}`
}

/** A voice that disagrees with a speaker binding it may not replace. */
export interface VoiceConflict {
  recordingId: string
  speakerLabel: string
  voiceClusterId: string | null
  similarity: number | null
  voiceContactId: string
  boundContactId: string
  boundSource: string | null
}

/**
 * Show a voice that disagrees with a speaker already named (spec 2026-10-03, 2d, the 28-sep
 * conflict rule): one pending 'voice-conflict' suggestion per recording and speaker, inside the
 * caller's transaction. The suggestion names the voice's person as target_id; candidate_name is
 * a key, `voice-conflict:<recording>:<label>`, so the queue's UNIQUE(kind, candidate_name,
 * target_id) keeps one row per speaker and person. Returns false when one is already pending.
 * The generic suggestion list leaves these rows out and its accept and reject refuse them
 * (isVoiceConflictSuggestion); People shows them on their own card (identity-review.ts).
 */
export function recordVoiceConflictNoSave(conflict: VoiceConflict): boolean {
  const candidateName = `${VOICE_CONFLICT_PREFIX}${conflict.recordingId}:${conflict.speakerLabel}`
  const pending = queryOne(
    "SELECT 1 FROM identity_suggestions WHERE kind = 'person' AND candidate_name = ? AND status = 'pending'",
    [candidateName]
  )
  if (pending) return false
  const nameOf = (id: string) => queryOne<{ name: string }>('SELECT name FROM contacts WHERE id = ?', [id])?.name ?? null
  const evidence = {
    type: 'voice-conflict',
    recordingId: conflict.recordingId,
    speakerLabel: conflict.speakerLabel,
    voiceClusterId: conflict.voiceClusterId,
    similarity: conflict.similarity,
    voiceContactId: conflict.voiceContactId,
    voiceContactName: nameOf(conflict.voiceContactId),
    boundContactId: conflict.boundContactId,
    boundContactName: nameOf(conflict.boundContactId),
    boundSource: conflict.boundSource
  }
  runNoSave(
    `INSERT OR IGNORE INTO identity_suggestions
       (id, kind, candidate_name, target_id, confidence, evidence, status, created_at, source_recording_ids)
     VALUES (?, 'person', ?, ?, ?, ?, 'pending', ?, ?)`,
    [
      randomUUID(),
      candidateName,
      conflict.voiceContactId,
      conflict.similarity ?? methodConfidence('voice'),
      JSON.stringify(evidence),
      new Date().toISOString(),
      JSON.stringify([conflict.recordingId])
    ]
  )
  return true
}

/**
 * Whether an automatic writer may replace a speaker binding made by `existingSource`. A
 * binding with no source was made before v65 and may be the owner's own pick, so it is
 * treated like manual: never replaced, only shown as a conflict.
 */
export function mayReplaceSpeaker(existingSource: string | null | undefined, method: string): boolean {
  if (!existingSource) return false
  return canUpgrade(existingSource, method)
}

/**
 * Bind only clusters already anchored to a contact. Unknown clusters stay anonymous.
 *
 * A speaker already named after someone else (spec 2026-10-03, 2d) is replaced only when the
 * voice matched at ANCHORED_VOICE_MATCH_THRESHOLD or more (or founded the cluster) and its
 * rank beats the binding's source; the replacement is journaled with the state before.
 * Otherwise a strong match leaves a 'voice-conflict' suggestion and a weak one changes nothing.
 */
export function applyKnownVoiceBindings(recordingId: string): number {
  return runInTransaction(() => {
    // similarity is the voice match that put this speaker in the cluster; NULL for a
    // speaker that founded its cluster, and then the binding's confidence stays NULL too.
    const rows = queryAll<{
      transcript_speaker_label: string
      contact_id: string
      similarity: number | null
      voice_cluster_id: string
    }>(
      `SELECT rvc.transcript_speaker_label, vc.contact_id, MAX(rvc.similarity) AS similarity,
              MIN(rvc.voice_cluster_id) AS voice_cluster_id
       FROM recording_voice_clusters rvc
       JOIN voice_clusters vc ON vc.id = rvc.voice_cluster_id
       WHERE rvc.recording_id = ? AND rvc.transcript_speaker_label IS NOT NULL AND vc.contact_id IS NOT NULL
       GROUP BY rvc.transcript_speaker_label, vc.contact_id`,
      [recordingId]
    )
    let written = 0
    for (const row of rows) {
      const label = row.transcript_speaker_label
      // The owner undid naming this speaker after this person: no method names it again.
      if (wasSpeakerUndoneFor(recordingId, label, row.contact_id)) continue
      const existing = queryOne<{ contact_id: string; source: string | null }>(
        'SELECT contact_id, source FROM transcript_speakers WHERE recording_id = ? AND speaker_label = ?',
        [recordingId, label]
      )
      if (!existing) {
        runNoSave(
          `INSERT INTO transcript_speakers (id, recording_id, speaker_label, contact_id, source, confidence)
           VALUES (?, ?, ?, ?, 'voice', ?)`,
          [randomUUID(), recordingId, label, row.contact_id, row.similarity]
        )
        written++
        continue
      }
      if (existing.contact_id === row.contact_id) continue
      const strong = row.similarity === null || row.similarity >= ANCHORED_VOICE_MATCH_THRESHOLD
      if (!strong) continue
      const subjectKey = speakerSubjectKey(recordingId, label)
      if (mayReplaceSpeaker(existing.source, 'voice')) {
        const before = snapshotSpeakerNoSave(recordingId, label)
        runNoSave(
          `INSERT OR REPLACE INTO transcript_speakers (id, recording_id, speaker_label, contact_id, source, confidence)
           VALUES (?, ?, ?, ?, 'voice', ?)`,
          [randomUUID(), recordingId, label, row.contact_id, row.similarity]
        )
        recordDecisionNoSave({
          kind: 'speaker',
          subjectKey,
          method: 'voice',
          contactId: row.contact_id,
          evidence: { voiceClusterId: row.voice_cluster_id, similarity: row.similarity, replacedSource: existing.source },
          before
        })
        written++
        continue
      }
      recordVoiceConflictNoSave({
        recordingId,
        speakerLabel: label,
        voiceClusterId: row.voice_cluster_id,
        similarity: row.similarity,
        voiceContactId: row.contact_id,
        boundContactId: existing.contact_id,
        boundSource: existing.source
      })
    }
    return written
  })
}

/** A manual/self-ID speaker binding becomes the evidence anchor for its voice cluster. */
export function anchorVoiceClusterForSpeaker(
  recordingId: string,
  speakerLabel: string,
  contactId: string,
  method: 'manual' | 'self-identification',
  confidence: number
): boolean {
  const mapping = queryOne<{ voice_cluster_id: string }>(
    `SELECT voice_cluster_id FROM recording_voice_clusters
     WHERE recording_id = ? AND transcript_speaker_label = ?`,
    [recordingId, speakerLabel]
  )
  if (!mapping) return false
  runNoSave(
    `UPDATE voice_clusters SET contact_id = ?, contact_link_method = ?,
     contact_link_confidence = ?, updated_at = ? WHERE id = ?`,
    [contactId, method, confidence, new Date().toISOString(), mapping.voice_cluster_id]
  )
  return true
}
