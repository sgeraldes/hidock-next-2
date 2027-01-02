import { createHash } from 'node:crypto'

/** Source and route identity for one bounded transcription probe. */
export interface TranscriptionProbeContext {
  /** SHA-256 of the original source audio, before channel extraction or slicing. */
  readonly sourceSha256: string
  /** Original interleaved channel index represented by this mono sample. */
  readonly channelIndex: number
  /** Sample rate of the prepared mono track. */
  readonly sampleRate: number
  /** Absolute prepared-track frame bounds; end is exclusive. */
  readonly sampleStart: number
  readonly sampleEnd: number
  /** Absolute recording timeline window bounds, in seconds. */
  readonly windowStart: number
  readonly windowEnd: number
  /** Selected configured provider, model, execution path, language and contract version. */
  readonly provider: string
  readonly model: string
  readonly execution: string
  readonly language: string
  readonly version: number
}

/** Response schemas accepted by the route adapters that currently validate probes. */
export type ProbeNoWordsSchema =
  | 'gemini-interactions-transcript-v1'
  | 'gemini-generate-content-transcript-v1'
  | 'local-asr-cli-transcript-v1'
  | 'vibevoice-cli-transcript-v1'
  | 'remote-worker-transcription-result-v1'
  | 'muse-voice-validated-transcript-v1'
  | 'mai-transcribe-2-validated-transcript-v1'

/** Proof emitted only after a provider's explicit no-words response shape is validated. */
export interface ProbeNoWordsProof {
  readonly kind: 'validated-provider-no-words'
  readonly provider: string
  readonly model: string
  /** Provider response schema actually validated by the route adapter. */
  readonly schema: ProbeNoWordsSchema
  /** Exact local source/window/route identity to which this empty response belongs. */
  readonly contextIdentity: string
}

export type ProbeProviderOutcome =
  | { readonly kind: 'words' }
  | { readonly kind: 'valid-no-words'; readonly proof: ProbeNoWordsProof }

/** A probe result that cannot safely establish either words or no words. */
export class ProbeInconclusiveError extends Error {
  readonly automaticRetryAllowed = false

  constructor(message = 'Provider probe was inconclusive', options?: ErrorOptions) {
    super(message, options)
    this.name = 'ProbeInconclusiveError'
  }
}

/**
 * Stable, local-only identity for a probe request. The result is intentionally
 * opaque so the context is not copied into a provider payload or checkpoint row.
 */
export function probeContextIdentity(context: TranscriptionProbeContext): string {
  validateProbeContext(context)
  const identity = [
    'hidock-transcription-probe',
    context.version,
    context.sourceSha256.toLowerCase(),
    context.channelIndex,
    context.sampleRate,
    context.sampleStart,
    context.sampleEnd,
    context.windowStart,
    context.windowEnd,
    context.provider,
    context.model,
    context.execution,
    context.language,
  ]
  return `probe:${context.version}:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`
}

/**
 * Create negative-response evidence only after a route adapter has validated a
 * completed, provider-specific canonical response whose explicit no-words
 * representation is present. This helper binds that evidence to the exact
 * local probe context; it does not validate a provider payload itself.
 */
export function createValidatedNoWordsProof(
  context: TranscriptionProbeContext,
  schema: ProbeNoWordsSchema
): ProbeNoWordsProof {
  validateProbeContext(context)
  if (!isSchemaCompatibleWithContext(schema, context)) {
    throw new TypeError(`Provider response schema ${schema} does not match the selected probe route`)
  }
  return {
    kind: 'validated-provider-no-words',
    provider: context.provider.trim().toLowerCase(),
    model: context.model,
    schema,
    contextIdentity: probeContextIdentity(context),
  }
}

/** Exact empty transcript object accepted by the Gemini schema adapter. */
export function isExplicitNoWordsTranscriptJson(rawText: string): boolean {
  try {
    const parsed: unknown = JSON.parse(rawText)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    const response = parsed as Record<string, unknown>
    const keys = Object.keys(response).sort()
    return keys.length === 2 && keys[0] === 'hasSpeech' && keys[1] === 'segments' &&
      response.hasSpeech === false && Array.isArray(response.segments) && response.segments.length === 0
  } catch {
    return false
  }
}

/**
 * Classify a fully consumed provider result without returning sample text.
 * Empty output is negative only when the engine attached strict provider proof;
 * generic empty results and all request/parse errors remain inconclusive.
 */
export function classifyProbeProviderResult(
  segmentsOrText: readonly unknown[] | string | null | undefined,
  error: unknown,
  context: TranscriptionProbeContext
): ProbeProviderOutcome {
  try {
    validateProbeContext(context)
  } catch (cause) {
    throw new ProbeInconclusiveError('Provider probe context is invalid', { cause })
  }

  if (error !== undefined && error !== null) {
    const proof = readNoWordsProof(error)
    if (isEmptyResult(segmentsOrText) && proof && proof.provider === context.provider.trim().toLowerCase() &&
        proof.model === context.model && proof.contextIdentity === probeContextIdentity(context) &&
        isSchemaCompatibleWithContext(proof.schema, context)) {
      return { kind: 'valid-no-words', proof }
    }
    throw new ProbeInconclusiveError('Provider probe did not complete with a classifiable result', {
      cause: error instanceof Error ? error : new Error(String(error)),
    })
  }

  if (typeof segmentsOrText === 'string') {
    if (/[\p{L}\p{N}]/u.test(segmentsOrText)) return { kind: 'words' }
    throw new ProbeInconclusiveError('Provider probe returned empty text without explicit no-words proof')
  }

  if (!Array.isArray(segmentsOrText) || segmentsOrText.length === 0) {
    throw new ProbeInconclusiveError('Provider probe returned no segments without explicit no-words proof')
  }

  if (!segmentsOrText.every(isValidWordSegment)) {
    throw new ProbeInconclusiveError('Provider probe returned malformed or empty segments')
  }
  return { kind: 'words' }
}

function validateProbeContext(context: TranscriptionProbeContext): void {
  if (!context || typeof context !== 'object') throw new TypeError('Probe context must be an object')
  if (!/^[a-f0-9]{64}$/i.test(context.sourceSha256)) throw new TypeError('Probe source SHA-256 is invalid')
  if (!Number.isInteger(context.channelIndex) || context.channelIndex < 0) {
    throw new TypeError('Probe channel index is invalid')
  }
  if (!Number.isInteger(context.sampleRate) || context.sampleRate <= 0) {
    throw new TypeError('Probe sample rate is invalid')
  }
  if (!Number.isInteger(context.sampleStart) || context.sampleStart < 0 ||
      !Number.isInteger(context.sampleEnd) || context.sampleEnd <= context.sampleStart) {
    throw new TypeError('Probe sample bounds are invalid')
  }
  if (!Number.isFinite(context.windowStart) || !Number.isFinite(context.windowEnd) ||
      context.windowEnd <= context.windowStart) {
    throw new TypeError('Probe window bounds are invalid')
  }
  for (const field of ['provider', 'model', 'execution', 'language'] as const) {
    if (typeof context[field] !== 'string' || context[field].trim().length === 0) {
      throw new TypeError(`Probe ${field} is invalid`)
    }
  }
  if (!Number.isInteger(context.version) || context.version <= 0) throw new TypeError('Probe version is invalid')
}

function isValidWordSegment(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const segment = value as Record<string, unknown>
  if (typeof segment.text !== 'string' || !/[\p{L}\p{N}]/u.test(segment.text)) return false
  const hasStart = Object.prototype.hasOwnProperty.call(segment, 'startTime') ||
    Object.prototype.hasOwnProperty.call(segment, 'start')
  const hasEnd = Object.prototype.hasOwnProperty.call(segment, 'endTime') ||
    Object.prototype.hasOwnProperty.call(segment, 'end')
  const start = Object.prototype.hasOwnProperty.call(segment, 'startTime') ? segment.startTime : segment.start
  const end = Object.prototype.hasOwnProperty.call(segment, 'endTime') ? segment.endTime : segment.end
  if (!hasStart && !hasEnd) return true
  return typeof start === 'number' && Number.isFinite(start) && start >= 0 &&
    typeof end === 'number' && Number.isFinite(end) && end >= start
}

function isEmptyResult(value: readonly unknown[] | string | null | undefined): boolean {
  if (typeof value === 'string') return value.trim().length === 0
  if (Array.isArray(value)) return value.length === 0
  return value == null
}

function readNoWordsProof(error: unknown): ProbeNoWordsProof | undefined {
  if (!(error instanceof Error) || error.name !== 'NoSpeechDetectedError') return undefined
  const candidate = (error as Error & { probeNoWordsProof?: unknown }).probeNoWordsProof
  if (!candidate || typeof candidate !== 'object') return undefined
  const proof = candidate as Partial<ProbeNoWordsProof>
  if (proof.kind !== 'validated-provider-no-words' || typeof proof.provider !== 'string' ||
      proof.provider.length === 0 ||
      typeof proof.model !== 'string' || proof.model.length === 0 ||
      typeof proof.contextIdentity !== 'string' || !/^probe:\d+:[a-f0-9]{64}$/.test(proof.contextIdentity) ||
      typeof proof.schema !== 'string' || !PROBE_NO_WORDS_SCHEMAS.has(proof.schema)) return undefined
  return proof as ProbeNoWordsProof
}

const PROBE_NO_WORDS_SCHEMAS = new Set<ProbeNoWordsSchema>([
  'gemini-interactions-transcript-v1',
  'gemini-generate-content-transcript-v1',
  'local-asr-cli-transcript-v1',
  'vibevoice-cli-transcript-v1',
  'remote-worker-transcription-result-v1',
  'muse-voice-validated-transcript-v1',
  'mai-transcribe-2-validated-transcript-v1',
])

function isSchemaCompatibleWithContext(
  schema: ProbeNoWordsSchema,
  context: TranscriptionProbeContext
): boolean {
  const provider = context.provider.trim().toLowerCase()
  const execution = context.execution.trim().toLowerCase()
  switch (schema) {
    case 'gemini-interactions-transcript-v1':
    case 'gemini-generate-content-transcript-v1':
      return provider === 'gemini' && execution === 'cloud'
    case 'local-asr-cli-transcript-v1':
      return provider === 'local-asr' && execution === 'local'
    case 'vibevoice-cli-transcript-v1':
      return provider === 'vibevoice' && execution === 'local'
    case 'remote-worker-transcription-result-v1':
      return (provider === 'local-asr' || provider === 'vibevoice') && execution === 'remote'
    case 'muse-voice-validated-transcript-v1':
      return provider === 'muse-voice' && execution === 'cloud'
    case 'mai-transcribe-2-validated-transcript-v1':
      return provider === 'mai-transcribe-2' && execution === 'cloud'
  }
}
