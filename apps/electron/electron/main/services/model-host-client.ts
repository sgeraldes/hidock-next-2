import { modelHostFetch } from './model-host-transport'
/**
 * Borrow the diarization worker from the machine that has the GPU.
 *
 * This client machine has an AMD card, so every `cuda:0` in the local worker
 * quietly runs on the CPU. The Model Host runs the SAME worker.py on the
 * gamestation and returns the same object, so nothing downstream can tell which
 * machine produced a result.
 *
 * An unavailable host pauses remote work by default. Local fallback requires
 * an explicit setting and remains bounded by the local resource policy.
 */

import { readFile } from 'fs/promises'
import { basename, extname } from 'path'
import type { AcousticWorkerResult } from './speaker-linking'
import { runRemoteWorkerJob, type RemoteJobStore } from './remote-worker-jobs'
import type { JevQuestion, JevResponse, JevStructured } from './jev-client'
import type {
  ModelHostDiagnostics,
  ModelHostHealthReport,
  ModelHostSetupReport,
  ModelHostStepAside,
} from '../../../src/shared/model-host-status'

export type { ModelHostDiagnostics }

/** The host answers health in well under a second on a LAN. */
const HEALTH_TIMEOUT_MS = 2000

/**
 * A 15 s answer covers a burst of backlog jobs without making pause changes wait
 * through a diarization: cancellation is checked every second, while every job
 * has at least a 30 s budget. The job endpoint remains authoritative between
 * refreshes and returns its own pause/busy reason.
 */
export const MODEL_HOST_HEALTH_CACHE_MS = 15_000

type CachedHealth = {
  key: string
  expiresAt: number
  health: ModelHostHealth | null
}

let cachedHealth: CachedHealth | null = null
let pendingHealth: { key: string; result: Promise<ModelHostCheckResult> } | null = null

/** Clear the process-wide health answer after a host job proves it is stale. */
function invalidateModelHostHealthCache(): void {
  cachedHealth = null
}

/** Exported for tests, which must not retain a prior host's answer. */
export function resetModelHostHealthCache(): void {
  cachedHealth = null
  pendingHealth = null
}

export interface ModelHostSettings {
  /** Empty means there is no host and none of this runs. */
  url: string
  token: string
}

/**
 * What /health says. `gpu` null means the host looked and found no NVIDIA
 * driver; absent means this machine is not paired yet and was not told. Those
 * are different sentences to the person. From host 0.3.0, a paired client also
 * hears how setup is going, when it steps aside, and the pairing window.
 */
export type ModelHostHealth = ModelHostHealthReport

export type ModelHostCheckFailureKind =
  | 'timeout'
  | 'dns'
  | 'connection'
  | 'tls'
  | 'http-auth'
  | 'http-server'
  | 'http'
  | 'invalid-json'
  | 'invalid-response'
  | 'invalid-url'
  | 'network'

export interface ModelHostCheckFailure {
  kind: ModelHostCheckFailureKind
  message: string
  /** An allowlisted transport code or HTTP status, never raw error text. */
  code?: string
  status?: number
}

export interface ModelHostCheckResult {
  health: ModelHostHealth | null
  failure: ModelHostCheckFailure | null
}

const HEALTH_STATES = ['stopped', 'ready', 'paused', 'busy'] as const
const SAFE_TRANSPORT_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED',
  'ECONN_TIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'UND_ERR_CONNECT', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
])

/** Convert fetch/undici failures to a safe, stable reason without exposing URLs or credentials. */
export function modelHostCheckFailureFromError(error: unknown): ModelHostCheckFailure {
  const codes: string[] = []
  const names: string[] = []
  let current: unknown = error
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    const item = current as { code?: unknown; name?: unknown; cause?: unknown }
    if (typeof item.code === 'string' && (SAFE_TRANSPORT_CODES.has(item.code) ||
        /^(ERR_TLS_|ERR_SSL_|ERR_OSSL_)[A-Z0-9_]+$/.test(item.code))) codes.push(item.code)
    if (typeof item.name === 'string') names.push(item.name)
    current = item.cause
  }
  const code = codes[0]
  if (names.some((name) => name === 'TimeoutError' || name === 'AbortError') ||
      ['ETIMEDOUT', 'ECONNABORTED', 'ECONN_TIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'ERR_TLS_HANDSHAKE_TIMEOUT'].includes(code ?? '')) {
    return { kind: 'timeout', code, message: `The Model Host health check timed out after ${HEALTH_TIMEOUT_MS} ms.` }
  }
  if (['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL'].includes(code ?? '')) {
    return { kind: 'dns', code, message: `The Model Host name could not be resolved (${code}).` }
  }
  if (code?.startsWith('CERT_') || code?.startsWith('ERR_TLS_') || code?.startsWith('ERR_SSL_') || code?.startsWith('ERR_OSSL_') ||
      ['DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN'].includes(code ?? '')) {
    return { kind: 'tls', code, message: `The Model Host TLS certificate or secure connection could not be verified (${code}).` }
  }
  if (['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'UND_ERR_CONNECT', 'UND_ERR_SOCKET'].includes(code ?? '')) {
    return { kind: 'connection', code, message: `The Model Host connection failed (${code}).` }
  }
  return { kind: 'network', ...(code ? { code } : {}), message: 'The Model Host health check failed because of a network error.' }
}

function parseHealth(value: unknown): ModelHostHealth | null {
  if (!value || typeof value !== 'object') return null
  const candidate = value as Partial<ModelHostHealth>
  if (typeof candidate.version !== 'string' ||
      !HEALTH_STATES.includes(candidate.state as typeof HEALTH_STATES[number]) ||
      !Array.isArray(candidate.capabilities) || !candidate.capabilities.every((item) => typeof item === 'string')) {
    return null
  }
  return candidate as ModelHostHealth
}

/** Why the recording is not going to the host. Always a sentence for a person. */
export class ModelHostUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ModelHostUnavailableError'
  }
}

function normalizeBase(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname))) {
    throw new Error('Remote worker requires HTTPS outside loopback; configure a trusted host certificate.')
  }
  if (parsed.username || parsed.password) throw new Error('Model host credentials must use pairing, not URL credentials.')
  return parsed.href.replace(/\/+$/, '')
}

export async function revokeOwnPairing(settings: ModelHostSettings): Promise<boolean> {
  try {
    const base = normalizeBase(settings.url)
    const response = await modelHostFetch(base + '/v1/pairing/self', {
      method: 'DELETE', headers: { authorization: 'Bearer ' + settings.token }, signal: AbortSignal.timeout(5000)
    })
    return response.ok && (await response.json()).revoked === true
  } catch {
    return false
  }
}

/** Is the host there and willing, with the reason a missing health answer is missing. */
export async function checkModelHostDetailed(
  settings: ModelHostSettings,
  fetchFn: typeof fetch = fetch,
  options: { forceRefresh?: boolean } = {}
): Promise<ModelHostCheckResult> {
  let base: string
  try { base = normalizeBase(settings.url) } catch {
    return { health: null, failure: { kind: 'invalid-url', message: 'The Model Host address is invalid or must use HTTPS.' } }
  }
  if (!base) return { health: null, failure: null }

  const key = `${base}\n${settings.token}`
  const now = Date.now()
  if (!options.forceRefresh && cachedHealth?.key === key && cachedHealth.expiresAt > now) {
    return { health: cachedHealth.health, failure: null }
  }
  if (!options.forceRefresh && pendingHealth?.key === key) return pendingHealth.result

  const result: Promise<ModelHostCheckResult> = (async () => {
    const failed = (failure: ModelHostCheckFailure): ModelHostCheckResult => {
      if (cachedHealth?.key === key) cachedHealth = null
      return { health: null, failure }
    }
    try {
      const response = await ((url: string, init: RequestInit) => modelHostFetch(url, init, fetchFn))(`${base}/health`, {
        redirect: 'error',
        // A stranger gets only the version and the state. The GPU, its driver
        // and how many clients are paired are reconnaissance, so the host hands
        // them to a paired client and nobody else.
        headers: settings.token ? { authorization: `Bearer ${settings.token}` } : {},
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      })
      if (!response.ok) {
        const status = response.status
        if (status === 408 || status === 504) {
          return failed({ kind: 'timeout', status, message: `The Model Host health check timed out (HTTP ${status}).` })
        }
        if (status === 401 || status === 403) {
          return failed({
              kind: 'http-auth',
              status,
              message: status === 401
                ? 'The Model Host rejected this pairing token (HTTP 401). Pair this computer again.'
                : 'The Model Host denied this paired request (HTTP 403). Check its pairing permissions.',
            })
        }
        if (status >= 500) {
          return failed({ kind: 'http-server', status, message: `The Model Host returned an HTTP ${status} server error.` })
        }
        return failed({ kind: 'http', status, message: `The Model Host returned HTTP ${status}.` })
      }
      let payload: unknown
      try {
        payload = await response.json()
      } catch {
        return failed({ kind: 'invalid-json', status: response.status, message: 'The Model Host returned invalid JSON for its health check.' })
      }
      const health = parseHealth(payload)
      if (!health) {
        return failed({ kind: 'invalid-response', status: response.status, message: 'The Model Host health response does not match its protocol.' })
      }
      cachedHealth = { key, health, expiresAt: Date.now() + MODEL_HOST_HEALTH_CACHE_MS }
      return { health, failure: null }
    } catch (error) {
      return failed(modelHostCheckFailureFromError(error))
    }
  })()

  pendingHealth = { key, result }
  void result.finally(() => {
    if (pendingHealth?.result === result) pendingHealth = null
  })
  return result
}

/**
 * Is the host there and willing?
 *
 * Returns null rather than throwing, preserving the long-standing caller
 * contract. Callers that need to explain unavailability can use the detailed
 * variant above.
 */
export async function checkModelHost(
  settings: ModelHostSettings,
  fetchFn: typeof fetch = fetch,
  options: { forceRefresh?: boolean } = {}
): Promise<ModelHostHealth | null> {
  return (await checkModelHostDetailed(settings, fetchFn, options)).health
}

/** Trade a code shown on the host for a token this machine keeps. */
export async function pairWithModelHost(
  url: string,
  code: string,
  fetchFn: typeof fetch = fetch
): Promise<{ token: string }> {
  const base = normalizeBase(url)
  if (!base) throw new Error('Enter the host address first.')
  const response = await ((url: string, init: RequestInit) => modelHostFetch(url, init, fetchFn))(`${base}/pair`, {
    redirect: 'error',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: String(code).trim() }),
    signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS * 5),
  })
  const body = (await response.json().catch(() => ({}))) as { token?: string; error?: string }
  if (!response.ok || !body.token) {
    throw new Error(body.error || `The host refused the code (HTTP ${response.status}).`)
  }
  return { token: body.token }
}

async function putToHost<T>(
  settings: ModelHostSettings,
  path: string,
  body: unknown,
  fetchFn: typeof fetch
): Promise<T> {
  const base = normalizeBase(settings.url)
  if (!base) throw new Error('No model host is configured.')
  const response = await ((url: string, init: RequestInit) => modelHostFetch(url, init, fetchFn))(`${base}${path}`, {
    redirect: 'error',
    method: 'PUT',
    headers: { authorization: `Bearer ${settings.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS * 5),
  })
  const answer = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (!response.ok) throw new Error(answer.error || `The model host refused it (HTTP ${response.status}).`)
  invalidateModelHostHealthCache()
  return answer
}

/**
 * Hand the host this computer's Hugging Face token. HiDock is in charge: the
 * person never looks for a token on the gamestation. The host keeps it, runs
 * the voice model once, and only then offers to diarize.
 */
export async function sendHfTokenToModelHost(
  settings: ModelHostSettings,
  hfToken: string,
  fetchFn: typeof fetch = fetch
): Promise<ModelHostSetupReport> {
  const answer = await putToHost<{ setup: ModelHostSetupReport }>(settings, '/secrets/hf-token', { token: hfToken }, fetchFn)
  return answer.setup
}

/** When the gamestation's tray icon stops the service: any use, games, or never. */
export async function setModelHostStepAside(
  settings: ModelHostSettings,
  value: ModelHostStepAside,
  fetchFn: typeof fetch = fetch
): Promise<void> {
  await putToHost(settings, '/settings/step-aside', { value }, fetchFn)
}

export async function manageModelHost(
  settings: ModelHostSettings,
  request?: import('../../../src/shared/model-host-status').ModelHostSettingsPatch |
    { action: import('../../../src/shared/model-host-status').ModelHostControl },
  fetchFn: typeof fetch = fetch
): Promise<import('../../../src/shared/model-host-status').ModelHostControlReport> {
  const action = request && 'action' in request
  try {
    return await callHost(settings, action ? 'POST' : request ? 'PUT' : 'GET',
      action ? '/v1/host-control' : '/v1/host-settings',
      request ? JSON.stringify(request) : undefined, fetchFn, HEALTH_TIMEOUT_MS * 5)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('The host is older')) {
      throw new Error('Update the Model Host to a version supporting backend and admission controls.', { cause: error })
    }
    throw error
  }
}

async function callHost<T>(
  settings: ModelHostSettings,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  body: BodyInit | undefined,
  fetchFn: typeof fetch,
  timeoutMs = HEALTH_TIMEOUT_MS * 30
): Promise<T> {
  const base = normalizeBase(settings.url)
  if (!base) throw new Error('No model host is configured.')
  const response = await ((url: string, init: RequestInit) => modelHostFetch(url, init, fetchFn))(`${base}${path}`, {
    method,
    redirect: 'error',
    headers: { authorization: `Bearer ${settings.token}` },
    ...(body !== undefined ? { body } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const answer = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (response.status === 404) {
    throw new Error('The host is older than 0.3.1 and cannot do this. Install 0.3.1 on it once; after that HiDock updates it.')
  }
  if (!response.ok) throw new Error(answer.error || `The model host refused it (HTTP ${response.status}).`)
  invalidateModelHostHealthCache()
  return answer
}

/** The host's logs and CUDA check, read over the paired connection. */
export async function getModelHostDiagnostics(
  settings: ModelHostSettings,
  fetchFn: typeof fetch = fetch
): Promise<ModelHostDiagnostics> {
  return callHost<ModelHostDiagnostics>(settings, 'GET', '/diagnostics', undefined, fetchFn)
}

/** Ask the host to reinstall the CUDA build of torch; it answers at once and tests the model after. */
export async function repairModelHostRuntime(
  settings: ModelHostSettings,
  fetchFn: typeof fetch = fetch
): Promise<ModelHostSetupReport> {
  const answer = await callHost<{ setup: ModelHostSetupReport }>(settings, 'POST', '/runtime/repair', undefined, fetchFn)
  return answer.setup
}

/**
 * Send the host a new version of itself. Only a Model Host installer: the host
 * runs what it receives, which is why only its paired HiDock may send it.
 */
export async function sendModelHostUpdate(
  settings: ModelHostSettings,
  installerPath: string,
  fetchFn: typeof fetch = fetch
): Promise<void> {
  if (!/^HiDock-Model-Host-\d+\.\d+\.\d+-Setup\.exe$/.test(basename(installerPath))) {
    throw new Error('That is not a Model Host installer (HiDock-Model-Host-<version>-Setup.exe).')
  }
  const installer = await readFile(installerPath)
  await callHost(settings, 'PUT', '/update', installer, fetchFn, 5 * 60 * 1000)
}

export type ModelHostRole = 'semantic' | 'realtime' | 'generation'
/** Explicit fixed maintenance actions only: never accepts a command or arbitrary route. */
export async function prepareModelHostRole(settings: ModelHostSettings, role: ModelHostRole,
  fetchFn: typeof fetch = fetch): Promise<void> {
  if (!['semantic', 'realtime', 'generation'].includes(role)) throw new Error('Choose a supported model-host role.')
  const base = normalizeBase(settings.url)
  if (!base || new URL(base).protocol !== 'https:') throw new Error('Remote role preparation requires HTTPS.')
  if (!settings.token) throw new Error('Pair with the model host before preparing a role.')
  try { await callHost(settings, 'POST', `/runtime/prepare-${role}`, undefined, fetchFn) }
  catch (error) {
    if (error instanceof Error && error.message.startsWith('The host is older'))
      throw new Error('Update the Model Host to a version supporting managed role preparation.', { cause: error })
    throw error
  }
}

export async function prepareModelHostAsr(settings: ModelHostSettings, model: string): Promise<void> {
  if (new URL(settings.url).protocol !== 'https:') throw new Error('Remote model preparation requires HTTPS.')
  await callHost(settings, 'POST', '/runtime/prepare-asr', JSON.stringify({ model }), fetch)
}

/** The decision models the host can run: Cloudflare's Clef (27B, 4-bit) and Clef-Flash (9B). */
export type ModelHostDecisionModel = 'clef' | 'clef-flash'

export interface ModelHostDecisionRequest {
  model: ModelHostDecisionModel
  state: JevStructured
  questions: Record<string, JevQuestion>
}

/** A decision the host did not answer, with its HTTP status and, for 503, where each model is. */
export class ModelHostDecisionError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly decide?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'ModelHostDecisionError'
  }
}

/**
 * Ask Clef or Clef-Flash on the host. The body and the answer are Jev's (`/v1/systemone`), so a
 * caller can send the same questions to either. The first request for a model starts its
 * download on the host and comes back 503 with the progress; the first one after a download, or
 * after the host let the model go, waits while it loads, which is why the timeout is long.
 */
export async function decideOnModelHost(
  settings: ModelHostSettings,
  request: ModelHostDecisionRequest,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 15 * 60 * 1000
): Promise<JevResponse> {
  const base = normalizeBase(settings.url)
  if (!base) throw new ModelHostDecisionError('No model host is configured.', 0)
  const response = await ((url: string, init: RequestInit) => modelHostFetch(url, init, fetchFn))(`${base}/v1/systemone`, {
    redirect: 'error',
    method: 'POST',
    headers: { authorization: `Bearer ${settings.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const answer = (await response.json().catch(() => ({}))) as JevResponse & {
    error?: string
    decide?: Record<string, unknown>
  }
  if (response.status === 404) {
    throw new ModelHostDecisionError(
      'The host has no decision models: it is older than 0.4.0, or its setup did not install them (see its diagnostics).',
      404
    )
  }
  if (!response.ok) {
    throw new ModelHostDecisionError(
      answer.error || `The model host refused it (HTTP ${response.status}).`,
      response.status,
      answer.decide
    )
  }
  return answer
}

/**
 * Run diarization on the host.
 *
 * Throws ModelHostUnavailableError for every reason the caller should answer by
 * running locally, and a plain Error only for a result that came back and was
 * wrong, which is a bug worth seeing rather than hiding behind a fallback.
 */
export async function diarizeOnModelHost(
  audioPath: string,
  settings: ModelHostSettings,
  options: {
    timeoutMs: number
    shouldContinue?: () => boolean
    waitWhileHostBusy?: boolean
    /** The voice model the library needs; the host runs this one, with no fallback. */
    model?: string
    recordingId?: string
  },
  fetchFn: typeof fetch = fetch
): Promise<AcousticWorkerResult> {
  const base = normalizeBase(settings.url)
  if (!base) throw new ModelHostUnavailableError('No model host is configured.')
  if (!settings.token) {
    throw new ModelHostUnavailableError('This machine is not paired with the model host.')
  }

  const health = await checkModelHost(settings, fetchFn)
  if (!health) throw new ModelHostUnavailableError('The model host did not answer.')
  if (health.protocolVersion === 1) {
    if (!options.recordingId) throw new Error('Remote worker requires a recording identity for durable resume')
    const { remoteJobCheckpoints } = await import('./remote-job-checkpoints')
    return await runRemoteWorkerJob({ recordingId: options.recordingId, path: audioPath, base, token: settings.token,
      model: options.model || 'pyannote/speaker-diarization-3.1', timeoutMs: options.timeoutMs,
      shouldContinue: options.shouldContinue, store: remoteJobCheckpoints(options.recordingId), fetchFn,
      waitWhileHostBusy: options.waitWhileHostBusy }) as AcousticWorkerResult
  }
  if (!health.capabilities.includes('diarize')) {
    throw new ModelHostUnavailableError('The model host cannot diarize; its setup has not finished.')
  }
  if (health.state === 'busy' && options.waitWhileHostBusy === false) {
    throw new ModelHostUnavailableError('The model host is busy; this task does not wait.')
  }
  // `busy` passes: it may be a cached answer from a job that has finished (the backlog sends
  // the next recording two seconds after the last one), and the job endpoint answers 429 when
  // the host is really still busy.
  if (health.state !== 'ready' && health.state !== 'busy') {
    throw new ModelHostUnavailableError(
      health.reason || `The model host is ${health.state}.`
    )
  }

  if (options.shouldContinue && !options.shouldContinue()) throw new ModelHostUnavailableError('Diarization cancelled before upload.')
  const audio = await readFile(audioPath)
  if (options.shouldContinue && !options.shouldContinue()) throw new ModelHostUnavailableError('Diarization cancelled before upload.')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs)
  // An exclusion committed while the upload is in flight has to stop it: the
  // audio is leaving this machine, and "cancelled" must mean cancelled.
  const watch = options.shouldContinue
    ? setInterval(() => {
        if (!options.shouldContinue?.()) controller.abort()
      }, 1000)
    : null

  try {
    const response = await ((url: string, init: RequestInit) => modelHostFetch(url, init, fetchFn))(
      `${base}/jobs/diarize?ext=${encodeURIComponent(extname(audioPath) || '.wav')}` +
        (options.model ? `&model=${encodeURIComponent(options.model)}` : ''),
      {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${settings.token}`,
          'content-type': 'application/octet-stream',
          ...(options.recordingId ? { 'x-hidock-recording-id': options.recordingId } : {}),
        },
        body: audio,
        signal: controller.signal,
      }
    )

    if (response.status === 401) {
      throw new ModelHostUnavailableError('The model host no longer recognises this machine. Pair it again.')
    }
    if (response.status === 429 || response.status === 503) {
      const body = (await response.json().catch(() => ({}))) as { error?: string }
      throw new ModelHostUnavailableError(body.error || 'The model host is not free right now.')
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error?: string }
      // The host ran the worker and it failed. Locally it would most likely
      // fail the same way, but the local run costs nothing but time, so this
      // is still a reason to fall back rather than to fail the recording.
      throw new ModelHostUnavailableError(
        body.error || `The model host failed the job (HTTP ${response.status}).`
      )
    }

    const result = (await response.json()) as AcousticWorkerResult
    if (
      !result.model ||
      !result.modelVersion ||
      !Array.isArray(result.segments) ||
      !Array.isArray(result.speakers)
    ) {
      throw new Error('the model host returned an incomplete diarization result')
    }
    return result
  } catch (error) {
    // The job is the current authority on the host. Its failure can mean a pause,
    // a new busy worker, or a revoked token, so the next recording refreshes health.
    invalidateModelHostHealthCache()
    if (error instanceof ModelHostUnavailableError) throw error
    if (error instanceof Error && error.name === 'AbortError') {
      throw new ModelHostUnavailableError('The model host took too long, or the recording was cancelled.')
    }
    if (error instanceof Error && /incomplete diarization result/.test(error.message)) throw error
    throw new ModelHostUnavailableError(
      `The model host could not be reached: ${(error as Error).message}`
    )
  } finally {
    clearTimeout(timer)
    if (watch) clearInterval(watch)
  }
}

/** Parakeet TDT on the host: its word timestamps put Fix times' lines on the words actually heard. */
export const ALIGN_MODEL = 'nvidia/parakeet-tdt-0.6b-v3'

/** A paired durable host that offers word alignment (host 0.6.0 with Parakeet prepared). */
export function modelHostCanAlign(health: ModelHostHealth | null): boolean {
  return health?.protocolVersion === 1 && Array.isArray(health.alignmentModels) && health.alignmentModels.includes(ALIGN_MODEL)
}

export interface HostAlignmentAnswer {
  words: Array<{ word: string; start: number; end: number }>
  modelVersion: string
}

/**
 * Send one short section of audio (never the transcript) to the host and get
 * back when each word Parakeet heard starts and ends, on the section's clock.
 * Every way the host can fail to answer becomes ModelHostUnavailableError, so
 * Fix times falls back to the speech-stretch aligner on this machine.
 */
export async function alignWordsOnModelHost(
  clipPath: string,
  settings: ModelHostSettings,
  options: { timeoutMs: number; recordingId: string; shouldContinue?: () => boolean; store: RemoteJobStore },
  fetchFn: typeof fetch = fetch
): Promise<HostAlignmentAnswer> {
  let base: string
  try { base = normalizeBase(settings.url) } catch (error) { throw new ModelHostUnavailableError((error as Error).message) }
  if (!base) throw new ModelHostUnavailableError('No model host is configured.')
  if (!settings.token) throw new ModelHostUnavailableError('This machine is not paired with the model host.')
  const health = await checkModelHost(settings, fetchFn)
  if (!health) throw new ModelHostUnavailableError('The model host did not answer.')
  if (!modelHostCanAlign(health)) {
    throw new ModelHostUnavailableError('The model host cannot place words yet: it needs version 0.6.0 and Parakeet prepared.')
  }
  // The job id, as the durable client saves it, so a job that ran out of time can be stopped.
  let jobId: string | undefined
  const store: typeof options.store = {
    ...options.store,
    load: (key) => options.store.load(key),
    save: (key, identity) => { if (identity.id) jobId = identity.id; options.store.save(key, identity) }
  }
  try {
    const result = await runRemoteWorkerJob({ path: clipPath, base, token: settings.token, model: ALIGN_MODEL, stage: 'alignment',
      timeoutMs: options.timeoutMs, recordingId: options.recordingId, shouldContinue: options.shouldContinue,
      // A host busy with a queued recording takes the section once its slot frees, within the timeout.
      store, fetchFn, waitWhileHostBusy: true }) as { words: HostAlignmentAnswer['words']; modelVersion: string }
    return { words: result.words, modelVersion: result.modelVersion }
  } catch (error) {
    invalidateModelHostHealthCache()
    const message = (error as Error).message
    // Nobody will read a timed-out alignment: the identity lives only for this click.
    // Stop it so the host does not keep Parakeet busy for nothing (Kiro review of #198).
    if (jobId && /timeout/i.test(message)) {
      try {
        await modelHostFetch(`${base}/v1/jobs/${jobId}/cancel`, { method: 'POST', redirect: 'error',
          headers: { authorization: `Bearer ${settings.token}` }, signal: AbortSignal.timeout(5000) }, fetchFn)
      } catch (cancelError) {
        console.warn('[ModelHost] Could not cancel the timed-out alignment job:', (cancelError as Error).message)
      }
    }
    throw new ModelHostUnavailableError(`The model host could not place the words: ${message}`)
  }
}
