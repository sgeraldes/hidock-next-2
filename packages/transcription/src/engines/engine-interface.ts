import type { ProbeNoWordsProof, TranscriptionProbeContext } from '../probe-contract.js'

export interface TranscriptSegment {
  speaker: string
  text: string
  startTime: number
  endTime: number
  confidence: number
  source: 'mic' | 'system'
}

export type TranscriptionTracePhase = 'chunk' | 'upload' | 'provider-transcription' | 'parse' | 'cleanup'

export interface TranscriptionTraceEvent {
  phase: TranscriptionTracePhase
  status: 'started' | 'completed' | 'failed'
  chunkIndex: number
  chunkCount: number
  audioStartSec: number
  audioEndSec: number
  elapsedMs?: number
  detail?: string
}

/** The usage block of one provider response, with the model that produced it. */
export interface TranscriptionUsageEvent {
  model: string
  /** As the provider returned it (usageMetadata or an Interactions usage); the caller reads it. */
  usage: unknown
}

export interface TranscribeOptions {
  source: 'mic' | 'system'
  /** Opt-in probe identity. Normal transcription must leave this unset. */
  probeContext?: TranscriptionProbeContext
  /** Aborts the active SDK request when the owner stops this queue item. */
  signal?: AbortSignal
  language?: string
  timeOffset?: number
  vocabulary?: string[]
  diarize?: boolean
  /** Known recording duration, used to keep provider output below model limits. */
  durationSeconds?: number
  /**
   * Where the local voice-activity check heard sound in this audio, in seconds
   * from its start. When given to an engine that can cut its input, only the
   * stretches with voice are sent, and a short answer is judged against where
   * the voice ends instead of where the interval ends. An empty array means
   * no voice at all: nothing is sent.
   */
  speechIntervals?: ReadonlyArray<{ start: number; end: number }>
  /** Reports completion of bounded provider ranges/chunks. */
  onProgress?: (done: number, total: number) => void
  /** Structured provider-boundary timing for diagnostics. */
  onTrace?: (event: TranscriptionTraceEvent) => void
  /**
   * Called for every provider response, including the ones a retry or a
   * subdivision throws away: they were billed. Never affects the transcription.
   */
  onUsage?: (event: TranscriptionUsageEvent) => void
  /** Optional free-text context passed to the engine's prompt (e.g. meeting context for Gemini). */
  context?: string
  /**
   * ADV43-1 (round-45) — FAIL-CLOSED eligibility gate re-evaluated SYNCHRONOUSLY
   * INSIDE the engine immediately before EACH concrete provider call (Files API
   * upload + each processing poll, every per-chunk generation, and every retry
   * attempt), NOT just once at the top. Returns EXACTLY `true` ⇒ the source
   * recording is still eligible; a `false` return OR any thrown error ⇒ treat the
   * source as INELIGIBLE and ABORT the pipeline by throwing
   * TranscriptionCancelledError (no further upload / generateContent). Threaded
   * down from transcription.ts's isRecordingEligible check so an owner exclusion
   * (soft-delete / mark-personal / value-exclude) committed while the file read,
   * an upload, an earlier chunk, or a retry is in flight stops every subsequent
   * provider call. Absent ⇒ no gate configured (legacy behaviour, unchanged).
   */
  shouldGenerate?: () => boolean
}

/**
 * Thrown by an engine when its `shouldGenerate` gate reports the source is no
 * longer eligible mid-pipeline. Distinct from a provider/API error so callers
 * (transcribeRecording) can map it to a `cancelled` outcome — persisting nothing
 * — instead of surfacing it as a transcription failure.
 */
export class TranscriptionCancelledError extends Error {
  constructor(message = 'Transcription cancelled: source is no longer eligible for AI processing') {
    super(message)
    this.name = 'TranscriptionCancelledError'
  }
}

/** A terminal content outcome returned when no intelligible speech exists. */
export class NoSpeechDetectedError extends Error {
  readonly probeNoWordsProof?: ProbeNoWordsProof

  constructor(
    message = 'No intelligible speech was detected in the recording',
    probeNoWordsProof?: ProbeNoWordsProof
  ) {
    super(message)
    this.name = 'NoSpeechDetectedError'
    this.probeNoWordsProof = probeNoWordsProof
  }
}

export interface TranscriptionEngine {
  transcribe(audio: Buffer, options: TranscribeOptions): AsyncIterable<TranscriptSegment>
  readonly isStreaming: boolean
  readonly isLocal: boolean
  isAvailable?(): Promise<boolean>
}
