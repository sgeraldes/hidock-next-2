import {
  FileState,
  GoogleGenAI,
  ThinkingLevel,
  Type,
  type GenerateContentConfig,
  type Part,
} from '@google/genai'
import { extname } from 'node:path'
import { createHash } from 'node:crypto'
import type {
  TranscriptionEngine,
  TranscriptSegment,
  TranscribeOptions,
  TranscriptionTraceEvent,
} from './engine-interface.js'
import { TurnDeduper } from './dedupe-turns.js'
import { groupWordsIntoLines, planSpeechSpans, sliceWavSpan, speechCoverageShortfall } from './native-speech.js'
import { NoSpeechDetectedError, TranscriptionCancelledError } from './engine-interface.js'
import {
  createValidatedNoWordsProof,
  isExplicitNoWordsTranscriptJson,
  probeContextIdentity,
} from '../probe-contract.js'
import type { ProbeNoWordsProof, TranscriptionProbeContext } from '../probe-contract.js'

/**
 * ADV43-1 (round-45) — FAIL-CLOSED evaluation of a `shouldGenerate` gate,
 * invoked SYNCHRONOUSLY immediately before EVERY concrete provider call inside
 * the engine. Eligible ONLY when the callback returns EXACTLY `true`; a `false`
 * return OR any thrown error ⇒ abort the pipeline by throwing
 * TranscriptionCancelledError (never upload / generate further). A missing
 * callback ⇒ eligible (no gate configured — legacy behaviour).
 */
function assertStillEligible(shouldGenerate?: () => boolean): void {
  if (!shouldGenerate) return
  let ok = false
  try {
    ok = shouldGenerate() === true
  } catch {
    ok = false
  }
  if (!ok) throw new TranscriptionCancelledError()
}

/**
 * Seconds to wait before sending a request the provider refused for its rate
 * limit, or null when the error is not a rate limit. The free tier allows
 * 10,000 audio tokens per minute and one 360 s span is ~9,000 (27-oct-2026).
 * The provider's own "retry in Ns" plus one second; 30 s when it gives none.
 */
export function quotaRetrySeconds(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status
  const message = error instanceof Error ? error.message : String(error)
  // A depleted prepayment balance is a terminal billing refusal, not a rate
  // limit. Google's response can carry RESOURCE_EXHAUSTED in its JSON status,
  // so inspect the payment signal before applying the broader quota matcher.
  const paymentCode = /\b402\s+Payment Required\b|"(?:code|status)"\s*:\s*402\b/i.test(message)
  const depletedCredits = /prepayment credits?\s+(?:are\s+)?depleted/i.test(message)
  if (status === 402 || status === '402' || paymentCode || depletedCredits) {
    return null
  }
  const isQuota = status === 429 || /^\s*429\b|RESOURCE_EXHAUSTED|rate limit exceeded/i.test(message)
  if (!isQuota) return null
  const asked = retryAfterSeconds(message)
  return asked !== null ? asked + 1 : 30
}

/**
 * The wait a provider asks for, in seconds: "retry in 52s", "1m30s",
 * "18h17m50s" (a daily quota, 27-oct-2026), "250ms", or a JSON retryDelay.
 * Null when the message gives none.
 */
export function retryAfterSeconds(message: string): number | null {
  const phrase = /retry in\s+((?:\d+(?:\.\d+)?\s*(?:h|ms|m|s)\s*)+)/i.exec(message)?.[1]
    ?? /"retryDelay"\s*:\s*"([\d.]+s)"/.exec(message)?.[1]
  if (!phrase) return null
  const unit: Record<string, number> = { h: 3600, m: 60, s: 1, ms: 0.001 }
  let total = 0
  for (const [, value, name] of phrase.matchAll(/(\d+(?:\.\d+)?)\s*(h|ms|m|s)/gi)) total += Number(value) * unit[name.toLowerCase()]
  return total
}

/** Sleep for a rate limit, checking every second that the recording is still wanted. */
async function waitForQuota(seconds: number, shouldGenerate?: () => boolean): Promise<void> {
  const until = Date.now() + seconds * 1000
  while (Date.now() < until) {
    assertStillEligible(shouldGenerate)
    await new Promise((resolve) => setTimeout(resolve, Math.min(1000, Math.max(0, until - Date.now()))))
  }
  assertStillEligible(shouldGenerate)
}

export interface GeminiEngineOptions {
  apiKey: string
  model?: string
  language?: string
  /**
   * Model for the chunked generateContent path when the Transcribe model gets
   * audio it cannot cut. The Transcribe model itself only speaks Interactions,
   * so falling through with it would call an API it does not serve.
   */
  fallbackModel?: string
  /** Durable response boundary supplied by the application, before parsing. */
  checkpoints?: { execute<T>(key: string, request: () => Promise<T>): Promise<T> }
  /** Resending audio after a response requires explicit opt-in. */
  allowAudioRetries?: boolean
}

/**
 * Smallest interval worth asking the model for. Below it, halving again cannot
 * change the answer, so a chunk the model still cannot finish is a failure to
 * surface rather than a reason to keep splitting.
 */
const MIN_NATIVE_SPLIT_SECONDS = 60

/**
 * Why a `completed` native transcript is still treated as incomplete.
 *
 * `gemini-3.5-transcribe` can return `status: 'completed'` with word timings
 * that stop well before the audio does. Two recordings hit this on 2026-09-21:
 * one ended 964 s early, one covered under 55%, and the app's own audio
 * grounding rejected both. The thresholds mirror that grounding check so the
 * engine notices before the app has to fail the recording: under 55% coverage,
 * or more than five minutes of audio after the last timed word. Returns null
 * when the transcript reaches the end or the duration is unknown.
 *
 * Both thresholds also require at least MIN_NATIVE_SPLIT_SECONDS of audio after
 * the last timed word. Coverage is a ratio, and a ratio says nothing on a short
 * interval: a speaker who says one sentence and then goes quiet leaves the same
 * 30% coverage in a 20-minute chunk and in the 40-second chunk it halves down
 * to, so without the absolute floor the caller recursed to the split floor and
 * failed a recording whose transcript was complete (measured 2026-09-22: a
 * 1200 s interval with speech only in its first 20 s threw after six paid
 * calls). A tail shorter than the smallest interval we would ever request
 * cannot be recovered by splitting, so it is not a shortfall.
 */
/**
 * The native path gave up because the AUDIO cannot be cut, not because the
 * model cannot finish the interval.
 *
 * The splitters understand WAV and MP3. An imported .m4a/.ogg/.flac arrives
 * whole, so when the Transcribe model returns something incomplete there is no
 * smaller interval to retry with. `main` sent those recordings to the chunked
 * generateContent path, and removing that left them permanently unusable —
 * which was never the point: the point was to stop routing around a model that
 * could be fixed. This error is what lets `transcribe()` tell the two cases
 * apart.
 */
export class NativeAudioNotSplittableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NativeAudioNotSplittableError'
  }
}

export function nativeCoverageShortfall(
  segments: ReadonlyArray<{ endTime: number }>,
  durationSeconds: number | undefined,
  startSec = 0
): string | null {
  if (!durationSeconds || !Number.isFinite(durationSeconds) || durationSeconds <= 0) return null
  if (segments.length === 0) return null
  const offset = Number.isFinite(startSec) ? startSec : 0
  // Segment times are absolute in the recording; `startSec` brings them back to
  // the interval being judged, so one chunk can be checked on its own.
  let lastEnd = offset
  for (const segment of segments) if (segment.endTime > lastEnd) lastEnd = segment.endTime
  // Clamp into the interval: a segment before it contributes nothing, and one
  // past its end does not buy extra coverage.
  lastEnd = Math.min(Math.max(lastEnd - offset, 0), durationSeconds)
  const missing = durationSeconds - lastEnd
  if (missing <= MIN_NATIVE_SPLIT_SECONDS) return null
  const coverage = lastEnd / durationSeconds
  if (coverage < 0.55) return `covers ${Math.round(coverage * 100)}% of the ${Math.round(durationSeconds)}s recording`
  if (missing > 300) return `ends ${Math.round(missing)}s before the end of the recording`
  return null
}

interface NativeWordInfo {
  type?: string
  text?: string
  speaker?: string
  start_offset?: string
  end_offset?: string
}

/** Passes one response's usage to the caller; a failing sink never affects the transcription. */
function reportUsage(sink: TranscribeOptions['onUsage'], model: string, usage: unknown): void {
  if (!sink || usage == null) return
  try {
    sink({ model, usage })
  } catch {
    // Accounting must never change provider behavior.
  }
}

interface NativeTranscriptionInteraction {
  status: string
  usage?: unknown
  output_text?: string
  steps?: Array<{
    content?: Array<{
      text?: string
      annotations?: NativeWordInfo[]
    }>
  }>
}

/** Convert the app's language setting into the BCP-47 hints accepted by STT. */
export function toGeminiLanguageCodes(language: string | undefined): string[] {
  const normalized = (language ?? '').trim()
  if (!normalized || /^(auto|unknown)$/i.test(normalized)) return []
  if (/^es$/i.test(normalized)) return ['es-419']
  if (/^en$/i.test(normalized)) return ['en-US']
  return [normalized]
}

function offsetSeconds(value: string | undefined): number {
  if (!value) return 0
  const parsed = Number.parseFloat(value.replace(/s$/i, ''))
  return Number.isFinite(parsed) ? parsed : 0
}

function joinNativeWord(text: string, word: string): string {
  const next = word.trim()
  if (!next) return text
  if (!text || /^[,.;:!?%\])}»”’]/u.test(next) || /[(\[{«“‘]$/u.test(text)) return `${text}${next}`
  return `${text} ${next}`
}

/** Parse word_info annotations and coalesce adjacent words by speaker. */
export function parseNativeTranscription(
  interaction: NativeTranscriptionInteraction,
  chunkStartSec: number,
  chunkDurationSec: number,
  defaultSpeaker: string,
  source: 'mic' | 'system',
  speakerNames: Map<string, string> = new Map()
): TranscriptSegment[] {
  const words = (interaction.steps ?? [])
    .flatMap((step) => step.content ?? [])
    .flatMap((content) => content.annotations ?? [])
    .filter((annotation) => annotation.type === 'word_info' && Boolean(annotation.text?.trim()))

  // Until 16-oct-2026 words were joined while the speaker stayed the same, so a
  // channel with one speaker came back as one line per chunk (Rec14: 29 lines
  // for 82 minutes) and the validity check could not place the text in time.
  // A pause or a long line now starts a new line; each keeps its words' times.
  const timed = words.map((word) => {
    const providerSpeaker = word.speaker || defaultSpeaker
    if (!speakerNames.has(providerSpeaker)) {
      speakerNames.set(
        providerSpeaker,
        providerSpeaker === defaultSpeaker ? defaultSpeaker : `Speaker ${speakerNames.size + 1}`
      )
    }
    return {
      speaker: speakerNames.get(providerSpeaker) ?? defaultSpeaker,
      text: word.text ?? '',
      startTime: chunkStartSec + offsetSeconds(word.start_offset),
      endTime: chunkStartSec + offsetSeconds(word.end_offset),
    }
  })
  const segments: TranscriptSegment[] = groupWordsIntoLines(timed, joinNativeWord).map((line) => ({
    ...line,
    confidence: 1,
    source,
  }))

  if (segments.length > 0) return segments
  const fallbackText = (interaction.output_text ?? '').trim()
  if (!fallbackText) return []
  return [{
    speaker: defaultSpeaker,
    text: fallbackText,
    startTime: chunkStartSec,
    endTime: chunkStartSec + Math.max(0, chunkDurationSec),
    confidence: 1,
    source,
  }]
}

const MIME_TYPES: Record<string, string> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mp3',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.hda': 'audio/mp3',
}

/**
 * Determine the MIME type to send to Gemini from the audio bytes themselves.
 *
 * HiDock records MP3 but saves it with a `.wav`/`.hda` extension (saveRecording
 * only renames the extension, it does not transcode), so trusting the extension
 * alone sends MP3 bytes labelled `audio/wav` — a container/MIME mismatch that
 * degrades the model's input and hurts diarization. Sniff the leading magic
 * bytes (the same signatures the chunk splitters rely on) and emit the correct,
 * DOCUMENTED Gemini audio MIME type (audio/wav, audio/mp3, audio/ogg,
 * audio/flac per https://ai.google.dev/gemini-api/docs/audio). Falls back to the
 * extension map, then `audio/wav`, when the content is unrecognised.
 */
export function detectAudioMimeType(audio: Buffer, ext: string): string {
  if (
    audio.length >= 12 &&
    audio.toString('ascii', 0, 4) === 'RIFF' &&
    audio.toString('ascii', 8, 12) === 'WAVE'
  ) {
    return 'audio/wav'
  }
  if (audio.length >= 3 && audio.toString('ascii', 0, 3) === 'ID3') return 'audio/mp3'
  // MPEG audio frame sync (0xFF 0xEx) — HiDock's MP3-in-.wav starts here.
  if (audio.length >= 2 && audio[0] === 0xff && (audio[1] & 0xe0) === 0xe0) return 'audio/mp3'
  if (audio.length >= 4 && audio.toString('ascii', 0, 4) === 'OggS') return 'audio/ogg'
  if (audio.length >= 4 && audio.toString('ascii', 0, 4) === 'fLaC') return 'audio/flac'
  return MIME_TYPES[ext] ?? 'audio/wav'
}

/** One transcribable slice of audio plus its position in the whole recording. */
export interface AudioChunk {
  /** Independent, self-contained audio buffer (a valid WAV or a run of MP3 frames). */
  data: Buffer
  /** MIME type to send to Gemini for this chunk. */
  mimeType: string
  /** Start time of this chunk within the whole recording, in seconds. */
  startSec: number
  /** Duration of this chunk, in seconds. */
  durationSec: number
}

/**
 * Split a PCM WAV buffer into independent, playable WAV chunks of roughly
 * TARGET_CHUNK_SECONDS each (capped so each chunk stays inline-safe after
 * base64 inflation). Returns null when the buffer is not a plain PCM WAV or
 * would be a single chunk — callers must fall back to MP3 splitting or
 * whole-file transcription.
 */
export function splitWavIntoChunks(audio: Buffer, targetSeconds = 600): AudioChunk[] | null {
  if (audio.length < 44 || audio.toString('ascii', 0, 4) !== 'RIFF' || audio.toString('ascii', 8, 12) !== 'WAVE') {
    return null
  }

  // Walk RIFF chunks to find fmt and data
  let offset = 12
  let fmt: {
    audioFormat: number
    channels: number
    sampleRate: number
    byteRate: number
    blockAlign: number
    bitsPerSample: number
  } | null = null
  let dataOffset = -1
  let dataSize = 0
  while (offset + 8 <= audio.length) {
    const id = audio.toString('ascii', offset, offset + 4)
    const size = audio.readUInt32LE(offset + 4)
    if (id === 'fmt ' && size >= 16) {
      fmt = {
        audioFormat: audio.readUInt16LE(offset + 8),
        channels: audio.readUInt16LE(offset + 10),
        sampleRate: audio.readUInt32LE(offset + 12),
        byteRate: audio.readUInt32LE(offset + 16),
        blockAlign: audio.readUInt16LE(offset + 20),
        bitsPerSample: audio.readUInt16LE(offset + 22),
      }
    } else if (id === 'data') {
      dataOffset = offset + 8
      dataSize = Math.min(size, audio.length - dataOffset)
    }
    offset += 8 + size + (size % 2)
  }

  if (!fmt || fmt.audioFormat !== 1 || dataOffset < 0 || fmt.byteRate <= 0 || fmt.blockAlign <= 0) {
    return null // compressed / malformed WAV — do not slice blindly
  }

  // Chunk size: target duration, but never exceed the inline base64 budget.
  let chunkBytes = Math.min(fmt.byteRate * targetSeconds, GeminiEngine.INLINE_LIMIT_BYTES - 1024 * 1024)
  chunkBytes = Math.max(fmt.blockAlign, chunkBytes - (chunkBytes % fmt.blockAlign))
  if (dataSize <= chunkBytes) return null // single chunk — no point splitting

  const buildHeader = (sliceLen: number): Buffer => {
    const h = Buffer.alloc(44)
    h.write('RIFF', 0, 'ascii')
    h.writeUInt32LE(36 + sliceLen, 4)
    h.write('WAVE', 8, 'ascii')
    h.write('fmt ', 12, 'ascii')
    h.writeUInt32LE(16, 16)
    h.writeUInt16LE(1, 20) // PCM
    h.writeUInt16LE(fmt!.channels, 22)
    h.writeUInt32LE(fmt!.sampleRate, 24)
    h.writeUInt32LE(fmt!.byteRate, 28)
    h.writeUInt16LE(fmt!.blockAlign, 32)
    h.writeUInt16LE(fmt!.bitsPerSample, 34)
    h.write('data', 36, 'ascii')
    h.writeUInt32LE(sliceLen, 40)
    return h
  }

  // pos walks [0, dataSize) in chunkBytes steps; the final iteration covers the
  // trailing partial chunk (pos + chunkBytes may exceed dataSize — the slice is
  // clamped to dataSize), so the whole recording including its tail is covered.
  const chunks: AudioChunk[] = []
  for (let pos = 0; pos < dataSize; pos += chunkBytes) {
    const sliceLen = Math.min(pos + chunkBytes, dataSize) - pos
    const slice = audio.subarray(dataOffset + pos, dataOffset + pos + sliceLen)
    chunks.push({
      data: Buffer.concat([buildHeader(slice.length), slice]),
      mimeType: 'audio/wav',
      startSec: pos / fmt.byteRate,
      durationSec: sliceLen / fmt.byteRate,
    })
  }
  return chunks
}

// --- MPEG audio (MP3) frame parsing ---------------------------------------
// HiDock devices record MP3-encoded audio, stored with a `.wav`/`.hda`
// extension (saveRecording only renames the extension, it does not transcode).
// splitWavIntoChunks rejects these (no RIFF header), so without a dedicated
// MP3 splitter the whole hour-long file was sent to Gemini as ONE call and
// truncated at the output-token cap. splitMp3IntoChunks slices the stream on
// frame boundaries — a run of MP3 frames is itself a valid MP3 — so each chunk
// is small, inline-safe, and covers the recording end-to-end (including the tail).

const MP3_BITRATES_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, -1]
const MP3_BITRATES_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, -1]
const MP3_SAMPLERATES: Record<number, number[]> = {
  3: [44100, 48000, 32000], // MPEG1
  2: [22050, 24000, 16000], // MPEG2
  0: [11025, 12000, 8000], // MPEG2.5
}

interface Mp3FrameHeader {
  frameLen: number
  frameDurationSec: number
}

/** Remove a device PCM wrapper only when its data starts with consistent MP3 frames. */
export function stripLyingWavHeader(audio: Buffer): { audio: Buffer; stripped: boolean; headerBytes: number } {
  const unchanged = { audio, stripped: false, headerBytes: 0 }
  if (audio.length < 12 || audio.toString('ascii', 0, 4) !== 'RIFF' || audio.toString('ascii', 8, 12) !== 'WAVE') return unchanged
  for (let offset = 12; offset + 8 <= audio.length;) {
    const size = audio.readUInt32LE(offset + 4)
    const start = offset + 8
    if (audio.toString('ascii', offset, offset + 4) === 'data') {
      // Old device headers sometimes declare zero or more bytes than exist.
      const payload = audio.subarray(start, size === 0 ? audio.length : Math.min(audio.length, start + size))
      let position = 0
      const first = parseMp3FrameHeader(payload, 0)
      if (!first) return unchanged
      let frames = 0
      while (frames < 16 && position + 4 <= payload.length) {
        const header = parseMp3FrameHeader(payload, position)
        if (frames >= 3 && payload.length - position < (header?.frameLen ?? first.frameLen)) break
        // Version, layer, sample rate and channel mode must agree. Bitrate and
        // padding may vary in a valid MPEG stream.
        if (!header || position + header.frameLen > payload.length ||
            (payload[position + 1] & 0x1e) !== (payload[1] & 0x1e) ||
            (payload[position + 2] & 0x0c) !== (payload[2] & 0x0c) ||
            (payload[position + 3] & 0xc0) !== (payload[3] & 0xc0)) return unchanged
        const body = payload.subarray(position + 4, position + header.frameLen)
        // Zero-filled frame bodies occur in device streams. Other constant
        // bodies are insufficient evidence that PCM bytes are MPEG audio.
        if (body.length === 0 || (body[0] !== 0 && body.every((byte) => byte === body[0]))) return unchanged
        position += header.frameLen
        frames++
      }
      if (frames < 3 || (frames < 16 && payload.length - position >= first.frameLen)) return unchanged
      return { audio: payload, stripped: true, headerBytes: start }
    }
    offset = start + size + (size % 2)
  }
  return unchanged
}

/** Parse an MPEG-1/2/2.5 Layer III frame header at `p`, or null if invalid. */
function parseMp3FrameHeader(audio: Buffer, p: number): Mp3FrameHeader | null {
  if (p + 4 > audio.length) return null
  if (audio[p] !== 0xff || (audio[p + 1] & 0xe0) !== 0xe0) return null
  const versionBits = (audio[p + 1] >> 3) & 0x3
  const layerBits = (audio[p + 1] >> 1) & 0x3
  if (versionBits === 1 || layerBits !== 0x1) return null // reserved version, or not Layer III
  const brIndex = (audio[p + 2] >> 4) & 0xf
  const srIndex = (audio[p + 2] >> 2) & 0x3
  const padding = (audio[p + 2] >> 1) & 0x1
  if (brIndex === 0 || brIndex === 15 || srIndex === 3) return null // free/bad bitrate or reserved sample rate
  const mpeg1 = versionBits === 3
  const bitrate = (mpeg1 ? MP3_BITRATES_V1 : MP3_BITRATES_V2)[brIndex] * 1000
  const sampleRate = MP3_SAMPLERATES[versionBits][srIndex]
  if (!sampleRate || bitrate <= 0) return null
  const frameLen = mpeg1
    ? Math.floor((144 * bitrate) / sampleRate) + padding
    : Math.floor((72 * bitrate) / sampleRate) + padding
  if (frameLen < 4) return null
  const samplesPerFrame = mpeg1 ? 1152 : 576
  return { frameLen, frameDurationSec: samplesPerFrame / sampleRate }
}

/**
 * Halve one chunk, reusing whichever splitter its bytes support.
 *
 * The splitters cut on container boundaries (RIFF data for WAV, frame headers
 * for MP3) and report `startSec` relative to the buffer they were given, so
 * the parent's offset is added back. Returns null when the bytes cannot be cut
 * — an unsplittable chunk has to fail rather than be retried identically.
 */
export function halveChunk(chunk: AudioChunk): AudioChunk[] | null {
  // A duration we cannot trust makes the target meaningless: with 0 or a
  // fraction the target floors to 1 and the splitters return one part PER
  // SECOND (measured: 600 parts out of a 600 s chunk), each one a paid upload
  // and a paid request. Refuse instead.
  if (!Number.isFinite(chunk.durationSec) || chunk.durationSec < 2) return null
  // Round the target UP. Rounding down leaves a runt third part — 601 s split
  // at 300 s gives 300/300/1, and that 1-second part costs an upload and a
  // request to transcribe nothing. Rounding up gives exactly two parts for any
  // duration, and the larger one is still strictly shorter than the parent, so
  // the caller's recursion keeps shrinking.
  const target = Math.ceil(chunk.durationSec / 2)
  const parts =
    splitWavIntoChunks(chunk.data, target) ?? splitMp3IntoChunks(chunk.data, target)
  if (!parts || parts.length < 2) return null
  return parts.map((part) => ({
    ...part,
    startSec: chunk.startSec + part.startSec,
  }))
}

/**
 * Split an MP3 byte stream into independent chunks of ~targetSeconds each,
 * cutting only on frame boundaries. Returns null when the buffer is not a
 * parseable MP3, when parsing derails before reaching the end (returning
 * partial chunks would silently drop the tail — the exact bug this fixes), or
 * when it would be a single chunk.
 */
export function splitMp3IntoChunks(audio: Buffer, targetSeconds = 600): AudioChunk[] | null {
  let start = 0
  // Skip an ID3v2 tag if present (syncsafe 28-bit size at bytes 6..9).
  if (audio.length > 10 && audio.toString('ascii', 0, 3) === 'ID3') {
    const size =
      ((audio[6] & 0x7f) << 21) | ((audio[7] & 0x7f) << 14) | ((audio[8] & 0x7f) << 7) | (audio[9] & 0x7f)
    start = 10 + size
  }
  if (start >= audio.length || !parseMp3FrameHeader(audio, start)) {
    // Not positioned at a frame; try to find the first sync within the head.
    let q = start
    const limit = Math.min(audio.length - 1, start + 8192)
    while (q < limit && !parseMp3FrameHeader(audio, q)) q++
    if (!parseMp3FrameHeader(audio, q)) return null
    start = q
  }

  const maxChunkBytes = GeminiEngine.INLINE_LIMIT_BYTES - 1024 * 1024
  const boundaries: Array<{ start: number; end: number; startSec: number; durationSec: number }> = []
  let chunkStart = start
  let chunkStartSec = 0
  let chunkDur = 0
  let totalSec = 0
  let p = start
  let derailed = false

  while (p + 4 <= audio.length) {
    const hdr = parseMp3FrameHeader(audio, p)
    if (!hdr) {
      // Try to resync to the next frame within a bounded window.
      let q = p + 1
      const limit = Math.min(audio.length - 1, p + 4096)
      while (q < limit && !parseMp3FrameHeader(audio, q)) q++
      if (!parseMp3FrameHeader(audio, q)) {
        // Can't resync. Trailing non-frame bytes at EOF (padding / a stray tag,
        // less than one frame) are a clean end; only a large unparsed region
        // means we genuinely lost sync mid-stream and must bail.
        if (audio.length - p > 8192) derailed = true
        break
      }
      p = q
      continue
    }
    const nextP = p + hdr.frameLen
    if (nextP > audio.length) break // truncated final frame — stop cleanly
    chunkDur += hdr.frameDurationSec
    totalSec += hdr.frameDurationSec
    if (chunkDur >= targetSeconds || nextP - chunkStart >= maxChunkBytes) {
      boundaries.push({ start: chunkStart, end: nextP, startSec: chunkStartSec, durationSec: chunkDur })
      chunkStart = nextP
      chunkStartSec = totalSec
      chunkDur = 0
    }
    p = nextP
  }
  // Flush the trailing partial chunk so the recording tail is never dropped.
  if (chunkStart < p) {
    boundaries.push({ start: chunkStart, end: p, startSec: chunkStartSec, durationSec: chunkDur })
  }

  if (boundaries.length === 0) return null
  // If parsing derailed and left a meaningful trailing region unparsed, bail to
  // the single-call fallback rather than silently returning a truncated set.
  const lastEnd = boundaries[boundaries.length - 1].end
  if (derailed || audio.length - lastEnd > 8192) return null
  if (boundaries.length < 2) return null // single chunk — let the caller do one call

  return boundaries.map((b) => ({
    data: audio.subarray(b.start, b.end),
    mimeType: 'audio/mp3',
    startSec: b.startSec,
    durationSec: b.durationSec,
  }))
}

/** `[MM:SS] Speaker N:` (or `[HH:MM:SS] …`) turn marker, matched ANYWHERE in the
 * text — not just at a line start. Gemini sometimes returns a whole chunk as one
 * paragraph with dozens of embedded markers; splitting on line starts alone left
 * them all glued into a single 0–600s segment (ISSUE-7, seen live on Rec43). */
const INLINE_TURN_RE = /\[(\d{1,3}):(\d{2})(?::(\d{2}))?\]\s*(Speaker\s*\d+)\s*:/g

/**
 * Split `text` on every `[ts] Speaker N:` marker, wherever it occurs. Returns
 * one segment per marker (plus a leading default-speaker segment for any prose
 * before the first marker, so nothing is dropped), or null when the text has no
 * such marker — in which case the caller falls back to the line-based parser.
 */
function parseInlineTurns(
  text: string,
  chunkStartSec: number,
  defaultSpeaker: string,
  source: 'mic' | 'system'
): TranscriptSegment[] | null {
  const markers: Array<{ contentStart: number; markerStart: number; tsSec: number; speaker: string }> = []
  INLINE_TURN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = INLINE_TURN_RE.exec(text)) !== null) {
    const min = Number(m[1])
    const sec = Number(m[2])
    const hasHours = m[3] != null
    const tsSec = hasHours ? min * 3600 + sec * 60 + Number(m[3]) : min * 60 + sec
    markers.push({
      markerStart: m.index,
      contentStart: m.index + m[0].length,
      tsSec,
      speaker: m[4].replace(/\s+/g, ' ').trim()
    })
  }
  if (markers.length === 0) return null

  const segments: TranscriptSegment[] = []
  const push = (speaker: string, raw: string, startTime: number) => {
    // Collapse the newlines/whitespace that join continuation lines within a turn.
    const body = raw.replace(/\s+/g, ' ').trim()
    if (body) {
      segments.push({ speaker, text: body, startTime, endTime: startTime, confidence: 1, source })
    }
  }

  // Any text before the first marker is a leading turn with the default speaker.
  push(defaultSpeaker, text.slice(0, markers[0].markerStart), chunkStartSec)

  for (let i = 0; i < markers.length; i++) {
    const contentEnd = i + 1 < markers.length ? markers[i + 1].markerStart : text.length
    push(markers[i].speaker, text.slice(markers[i].contentStart, contentEnd), chunkStartSec + markers[i].tsSec)
  }

  return segments.length > 0 ? segments : null
}

/** `Speaker N:` turn marker WITHOUT a leading timestamp, matched anywhere. The
 * exact "Speaker <number>" label the prompt requests — narrow enough that it
 * won't fire on the word "speaker" appearing in ordinary prose. */
const INLINE_SPEAKER_RE = /(Speaker\s*\d+)\s*:/g

/** A clock token returned by Gemini without the requested square brackets.
 * The model occasionally puts the timestamp at the END of each turn instead
 * of the beginning (`Speaker 1: Hello. 00:09`). */
const BARE_CLOCK_RE = /^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/
const TRAILING_CLOCK_RE = /(?:^|\s)(\d{1,3}):([0-5]\d)(?::([0-5]\d))?\s*$/

function clockMatchToSeconds(match: RegExpMatchArray): number {
  const first = Number(match[1])
  const second = Number(match[2])
  return match[3] == null ? first * 60 + second : first * 3600 + second * 60 + Number(match[3])
}

function formatTimestamp(seconds: number): string {
  // A duration the caller could not determine reaches here as NaN, and
  // `NaN:NaN` in an error message the user reads is worse than saying unknown.
  if (!Number.isFinite(seconds)) return '??:??'
  const whole = Math.max(0, Math.floor(seconds))
  const hours = Math.floor(whole / 3600)
  const minutes = Math.floor((whole % 3600) / 60)
  const secs = whole % 60
  return hours > 0
    ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

const TRANSCRIPT_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    hasSpeech: {
      type: Type.BOOLEAN,
      description: 'True only when the audio contains intelligible spoken words.'
    },
    segments: {
      type: Type.ARRAY,
      description: 'Chronological speaker turns. Each item covers at most about 30 seconds of speech.',
      items: {
        type: Type.OBJECT,
        properties: {
          timestamp: {
            type: Type.STRING,
            description: 'Turn start relative to this audio input, formatted MM:SS or HH:MM:SS.'
          },
          speaker: {
            type: Type.STRING,
            description: 'Stable anonymous voice label such as Speaker 1 or Speaker 2.'
          },
          content: {
            type: Type.STRING,
            description: 'Verbatim speech from this speaker turn only.'
          }
        },
        required: ['timestamp', 'speaker', 'content']
      }
    }
  },
  required: ['hasSpeech', 'segments']
}

// Interactions uses ordinary JSON Schema wire values (lower-case), unlike the
// GenerateContent `Type` enum used above.
const INTERACTIONS_TRANSCRIPT_SCHEMA = {
  type: 'object',
  properties: {
    hasSpeech: { type: 'boolean' },
    segments: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          timestamp: { type: 'string' },
          speaker: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['timestamp', 'speaker', 'content'],
      },
    },
  },
  required: ['hasSpeech', 'segments'],
}

interface StructuredTranscriptResponse {
  hasSpeech?: boolean
  segments?: Array<{ timestamp?: unknown; speaker?: unknown; content?: unknown }>
}

/** Gemini may return the documented timestamp field as either a start clock
 * (`00:07`) or a bounded interval (`00:07 - 00:13`). The transcript model only
 * needs the turn's start time, so preserve the first provider-supplied clock
 * instead of rejecting an otherwise valid diarized response. */
function timestampStartClock(timestamp: string): string {
  return timestamp.match(/\d{1,3}:[0-5]\d(?::[0-5]\d)?/)?.[0] ?? timestamp.replace(/^\[|\]$/g, '')
}

/** Convert schema-constrained Gemini JSON into the canonical text consumed by
 * the existing turn parser. Plain text remains accepted for compatibility with
 * legacy models and tests, but Gemini 3.5 is requested with the schema above. */
export function normalizeGeminiTranscriptResponse(text: string): string {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return trimmed

  try {
    const parsed = JSON.parse(trimmed) as StructuredTranscriptResponse
    if (parsed.hasSpeech === false) return '[NO_SPEECH]'
    if (!Array.isArray(parsed.segments)) return trimmed

    const lines = parsed.segments.flatMap((segment) => {
      const timestamp = typeof segment.timestamp === 'string' ? segment.timestamp.trim() : ''
      const speaker = typeof segment.speaker === 'string' ? segment.speaker.trim() : ''
      const content = typeof segment.content === 'string' ? segment.content.trim() : ''
      if (!timestamp || !speaker || !content) return []
      return [`[${timestampStartClock(timestamp)}] ${speaker}: ${content}`]
    })
    return lines.length > 0 ? lines.join('\n') : trimmed
  } catch {
    return trimmed
  }
}

/**
 * Recognize only the provider's complete schema-constrained empty shape. Plain
 * `[NO_SPEECH]`, malformed JSON, missing fields, contradictory flags, and
 * nonempty segments do not prove a negative result.
 */
function validatedGeminiNoWordsProof(
  rawText: string,
  model: string,
  schema: ProbeNoWordsProof['schema'],
  context?: TranscriptionProbeContext
): ProbeNoWordsProof | undefined {
  if (!context || context.provider.trim().toLowerCase() !== 'gemini') return undefined
  if (!isExplicitNoWordsTranscriptJson(rawText)) return undefined
  return model === context.model ? createValidatedNoWordsProof(context, schema) : undefined
}

interface InteractionRangeResult {
  segments: TranscriptSegment[]
  interactionId: string
  noWordsProof?: ProbeNoWordsProof
}

function trailingClock(raw: string): { body: string; seconds: number } | null {
  const match = raw.trim().match(TRAILING_CLOCK_RE)
  if (!match) return null
  return {
    body: raw.slice(0, raw.trimEnd().length - match[0].length).replace(/\s+/g, ' ').trim(),
    seconds: clockMatchToSeconds(match)
  }
}

/**
 * Fallback splitter for when Gemini diarized the audio (it labelled the turns
 * "Speaker 1", "Speaker 2", …) but dropped the `[MM:SS]` prefix the prompt asks
 * for, returning a run like `Speaker 1: … Speaker 2: … Speaker 1: …`. Without
 * this, `parseInlineTurns` (which requires the timestamp) skips it and the
 * line-based parser cannot split markers that sit mid-line, so the whole thing
 * collapses into a single first-speaker wall — the exact one-speaker-blob
 * symptom. Split on every bare `Speaker N:` marker so the distinct speakers are
 * recovered. No per-turn time is available, so all turns share `chunkStartSec`
 * (nothing is fabricated). Returns null when fewer than two markers are present
 * (a single `Speaker 1:` wall or unlabelled prose is left to the line parser).
 */
function parseInlineSpeakerTurns(
  text: string,
  chunkStartSec: number,
  defaultSpeaker: string,
  source: 'mic' | 'system'
): TranscriptSegment[] | null {
  const markers: Array<{ markerStart: number; contentStart: number; speaker: string }> = []
  INLINE_SPEAKER_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = INLINE_SPEAKER_RE.exec(text)) !== null) {
    markers.push({
      markerStart: m.index,
      contentStart: m.index + m[0].length,
      speaker: m[1].replace(/\s+/g, ' ').trim()
    })
  }
  if (markers.length < 2) return null

  const leadingRaw = text.slice(0, markers[0].markerStart).trim()
  const leadingClockMatch = leadingRaw.match(BARE_CLOCK_RE)
  const trailing = markers.map((marker, index) => {
    const contentEnd = index + 1 < markers.length ? markers[index + 1].markerStart : text.length
    return trailingClock(text.slice(marker.contentStart, contentEnd))
  })
  const timedTurnCount = trailing.filter((value) => value !== null).length

  // Gemini's observed malformed format is a standalone initial boundary followed
  // by trailing turn boundaries. Recover those provider-supplied times instead of
  // creating a bogus default-speaker `00:00` turn and anchoring every real turn at
  // the chunk start. Require at least two timed turns so ordinary spoken clock
  // references at the end of one sentence are never stripped as metadata.
  if (timedTurnCount >= 2 && (leadingClockMatch !== null || timedTurnCount === markers.length)) {
    const segments: TranscriptSegment[] = []
    let nextStart = chunkStartSec + (leadingClockMatch ? clockMatchToSeconds(leadingClockMatch) : 0)
    for (let i = 0; i < markers.length; i++) {
      const value = trailing[i]
      const contentEnd = i + 1 < markers.length ? markers[i + 1].markerStart : text.length
      const raw = text.slice(markers[i].contentStart, contentEnd)
      const body = (value?.body ?? raw.replace(/\s+/g, ' ').trim()).trim()
      if (!body) continue
      const suppliedEnd = value ? chunkStartSec + value.seconds : nextStart
      // A malformed/decreasing provider boundary remains visibly invalid and is
      // caught by the quality gate; never fabricate a plausible timestamp.
      const endTime = suppliedEnd >= nextStart ? suppliedEnd : nextStart
      segments.push({
        speaker: markers[i].speaker,
        text: body,
        startTime: nextStart,
        endTime,
        confidence: 1,
        source
      })
      if (value && suppliedEnd >= nextStart) nextStart = suppliedEnd
    }
    return segments.length > 0 ? segments : null
  }

  const segments: TranscriptSegment[] = []
  const push = (speaker: string, raw: string) => {
    const body = raw.replace(/\s+/g, ' ').trim()
    if (body) {
      segments.push({ speaker, text: body, startTime: chunkStartSec, endTime: chunkStartSec, confidence: 1, source })
    }
  }
  // Any text before the first marker is a leading turn with the default speaker.
  push(defaultSpeaker, text.slice(0, markers[0].markerStart))
  for (let i = 0; i < markers.length; i++) {
    const contentEnd = i + 1 < markers.length ? markers[i + 1].markerStart : text.length
    push(markers[i].speaker, text.slice(markers[i].contentStart, contentEnd))
  }
  return segments.length > 0 ? segments : null
}

/**
 * Parse a chunk's transcription text into speaker turns. Recognises turns of the
 * form `[MM:SS] Speaker N: text` (the format the prompt requests), where the
 * timestamp is relative to the chunk start and is offset by `chunkStartSec` to
 * become an absolute recording time.
 *
 * Markers are recognised wherever they appear, not only at the start of a line:
 * when a chunk comes back as one long paragraph with the markers inline, it is
 * still split into one segment per turn. Well-formed line-per-turn output is a
 * special case of the same split, so it keeps working. When the chunk has no
 * `[..] Speaker N:` markers at all, the fallback line parser handles bare
 * timestamps, `Speaker N:`/name labels, and continuation lines; failing that,
 * the whole chunk becomes a single turn — content is preserved verbatim either
 * way, nothing is dropped.
 */
export function parseTurns(
  text: string,
  chunkStartSec: number,
  defaultSpeaker: string,
  source: 'mic' | 'system'
): TranscriptSegment[] {
  // Fast path: split on every inline `[ts] Speaker N:` marker across the whole
  // text. This covers both the one-paragraph-with-inline-markers case and the
  // clean line-per-turn case (newlines inside a turn collapse to spaces).
  const inlineSegments = parseInlineTurns(text, chunkStartSec, defaultSpeaker, source)
  if (inlineSegments) return inlineSegments

  // Second fallback: the model diarized with `Speaker N:` labels but omitted the
  // `[MM:SS]` prefix. Split on the bare speaker markers so a multi-speaker
  // paragraph doesn't collapse into a single first-speaker wall.
  const speakerSegments = parseInlineSpeakerTurns(text, chunkStartSec, defaultSpeaker, source)
  if (speakerSegments) return speakerSegments

  const segments: TranscriptSegment[] = []
  const tsRe = /^\[?(\d{1,3}):(\d{2})(?::(\d{2}))?\]?\s+(.*)$/
  const speakerRe = /^(Speaker\s*\d+|[A-Z][^:\n]{0,40}?):\s+(.*)$/

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue

    let rest = line
    let tsSec: number | null = null
    const tm = rest.match(tsRe)
    if (tm) {
      const a = Number(tm[1])
      const b = Number(tm[2])
      const c = tm[3] != null ? Number(tm[3]) : null
      tsSec = c != null ? a * 3600 + b * 60 + c : a * 60 + b
      rest = tm[4].trim()
    }

    let speaker: string | undefined
    const sm = rest.match(speakerRe)
    if (sm) {
      speaker = sm[1].replace(/\s+/g, ' ').trim()
      rest = sm[2].trim()
    }

    if (!rest) continue

    // A line with no timestamp and no speaker label continues the current turn.
    if (tsSec == null && speaker == null && segments.length > 0) {
      segments[segments.length - 1].text += ` ${rest}`
      continue
    }

    const startTime = tsSec != null ? chunkStartSec + tsSec : chunkStartSec
    segments.push({
      speaker: speaker ?? defaultSpeaker,
      text: rest,
      startTime,
      endTime: startTime,
      confidence: 1,
      source,
    })
  }

  return segments
}

/** A multi-turn response must carry at least two distinct provider timestamps.
 * Otherwise every line would render at the chunk boundary (0:00, 10:00,
 * 20:00...) and must be retried or rejected rather than persisted as accurate. */
/**
 * A range whose transcript stops this far short of its end is treated as
 * truncated. Generous on purpose: a meeting legitimately ends with some
 * trailing quiet, and a false positive costs a wasted provider call.
 */
export const RANGE_COVERAGE_TOLERANCE_SECONDS = 90
/** …or this share of the range, whichever is larger. */
export const RANGE_COVERAGE_TOLERANCE_RATIO = 0.1

/**
 * True when a range came back covering materially less audio than it was asked
 * for — the model stopped early rather than transcribing through to the end.
 *
 * This is the failure that lost the last 10.4 minutes of a 56-minute interview
 * (turns ended at 2715s of a 3341s file). Every other reliability check passed:
 * the timestamps were in range, increasing and well-structured — they simply
 * stopped. Nothing asked whether the range had actually been COVERED.
 *
 * An empty result is not truncation; a genuinely silent range is legitimate and
 * is handled by the NO_SPEECH path before this.
 */
export function isRangeCoverageShort(
  segments: Array<{ startTime: number }>,
  startSec: number,
  endSec: number
): boolean {
  if (segments.length === 0) return false
  const span = endSec - startSec
  if (span <= 0) return false
  const lastStart = segments.reduce((latest, s) => Math.max(latest, s.startTime), startSec)
  const tolerance = Math.max(
    RANGE_COVERAGE_TOLERANCE_SECONDS,
    span * RANGE_COVERAGE_TOLERANCE_RATIO
  )
  return endSec - lastStart > tolerance
}

export function hasReliableTurnTiming(text: string): boolean {
  const turns = parseTurns(text, 0, 'you', 'mic')
  if (turns.length < 2) return true
  if (new Set(turns.map((turn) => turn.startTime)).size < 2) return false
  return turns.every((turn, index) => index === 0 || turn.startTime >= turns[index - 1].startTime)
}

/** Gemini occasionally emits valid-looking timing for a handful of turns and
 * then collapses several minutes of a two-person conversation into one giant
 * speaker block. The prompt requires a boundary on every speaker change and at
 * least every ~30 seconds; allow generous model variance, but never accept the
 * 1,130-word / 578-second wall observed in the live Sync Arturo-Seba result. */
export function hasReliableTurnStructure(text: string): boolean {
  const turns = parseTurns(text, 0, 'you', 'mic')
  if (turns.length === 0) return false

  return turns.every((turn) => {
    const body = turn.text.trim()
    const words = body ? body.split(/\s+/u).length : 0
    return words <= 180 && body.length <= 1600
  })
}

/**
 * GeminiEngine transcribes audio using Google Gemini. The dedicated
 * gemini-3.5-transcribe path uses native Interactions transcription,
 * diarization, word timestamps, and 20-minute physical WAV/MP3 chunks (below
 * the API's 30-minute diarization/timestamp limit). Legacy configured models
 * retain the older generateContent compatibility path.
 *
 * A chunk that returns empty, or is truncated at MAX_TOKENS after a retry,
 * throws rather than being silently dropped — a truncated transcript must
 * surface as a failure, not be stored as a complete-but-incomplete result.
 *
 * This engine is not streaming (isStreaming = false) and is not local
 * (isLocal = false) — it requires an internet connection and a Gemini API key.
 */
export class GeminiEngine implements TranscriptionEngine {
  readonly isStreaming = false
  readonly isLocal = false

  /** Raw-audio size above which the Files API is used instead of inline base64. */
  static readonly INLINE_LIMIT_BYTES = 14 * 1024 * 1024

  /** The Interactions client defaults to 60 seconds, which is too short for a
   * twenty-minute audio range and surfaces only `Request timed out.`. Bound each
   * range generously, while leaving retries to the app queue so a timed-out
   * interaction POST is not silently duplicated by the SDK. */
  static readonly INTERACTION_REQUEST_TIMEOUT_MS = 10 * 60 * 1000

  /** Rolling request size for stored recordings. Twenty minutes leaves a very
   * wide margin below Gemini's output ceiling, while recent timestamped turns
   * are carried forward to preserve speaker-label and conversational context. */
  static readonly ROLLING_CHUNK_SECONDS = 20 * 60
  /**
   * Longest speech span per request: about 9,000 audio tokens at 25 per second,
   * under the free tier's 10,000 input tokens per minute that answered 429 on
   * 15-oct-2026 (a 426 s chunk was already 10,650).
   */
  static readonly NATIVE_SPEECH_SPAN_SECONDS = 360

  /**
   * Floor for splitting a native-transcription chunk. Below this, a chunk the
   * model still cannot finish is a failure worth surfacing rather than a
   * reason to keep halving. Same value the prompt-based range path uses.
   */
  static readonly NATIVE_MIN_SPLIT_SECONDS = MIN_NATIVE_SPLIT_SECONDS

  /**
   * Hard stop on how deep the native subdivision may recurse. The floor above
   * is what normally ends the descent; this bounds the damage if a splitter
   * ever returns a part that is not shorter than its parent. 20 min halved to
   * the 60 s floor is five levels, so ten leaves room without hiding a bug.
   */
  static readonly NATIVE_MAX_SPLIT_DEPTH = 10

  private readonly apiKey: string
  private readonly model: string
  private readonly language: string
  private readonly fallbackModel: string
  private readonly checkpoints: GeminiEngineOptions['checkpoints']
  private readonly allowAudioRetries: boolean
  private audioHash = ''

  constructor(options: GeminiEngineOptions) {
    this.apiKey = options.apiKey
    // Electron config supplies the dedicated Transcribe model. Keep the
    // package fallback compatible for callers that have not migrated yet.
    this.model = options.model ?? 'gemini-3.8-flash'
    this.fallbackModel = options.fallbackModel ?? 'gemini-3.8-flash'
    this.language = options.language ?? 'unknown'
    this.checkpoints = options.checkpoints
    this.allowAudioRetries = options.allowAudioRetries === true
  }

  /** Waits for one request's rate limit before it is sent again; then the error stands. */
  static readonly QUOTA_WAITS_PER_REQUEST = 3
  /** Longest single wait honoured for a rate limit. */
  static readonly QUOTA_WAIT_CAP_SECONDS = 90

  /**
   * Send one provider request through its checkpoint. A rate limit is waited
   * out and the same request sent again, so one 429 on a span does not fail
   * the recording (Rec14 and Rec16, 27-oct-2026). The checkpoint forgets a
   * refused request, so sending it again is not a second charge.
   */
  private async response<T>(
    key: unknown,
    request: () => Promise<T>,
    shouldGenerate?: () => boolean,
    probeContext?: TranscriptionProbeContext
  ): Promise<T> {
    const requestIdentity = [this.audioHash, this.model, key]
    const identity = JSON.stringify(probeContext
      ? [...requestIdentity, probeContextIdentity(probeContext)]
      : requestIdentity)
    for (let waits = 0; ; waits++) {
      try {
        return await (this.checkpoints ? this.checkpoints.execute(identity, request) : request())
      } catch (error) {
        const seconds = quotaRetrySeconds(error)
        // A wait longer than the cap is a daily or hourly quota: waiting here
        // would only hold the queue, so the error goes up and the next engine runs.
        if (seconds === null || seconds > GeminiEngine.QUOTA_WAIT_CAP_SECONDS ||
            waits >= GeminiEngine.QUOTA_WAITS_PER_REQUEST) throw error
        console.warn(`[GeminiEngine] rate limit; waiting ${Math.round(seconds)} s before sending the same request again`)
        await waitForQuota(seconds, shouldGenerate)
      }
    }
  }

  async isAvailable(): Promise<boolean> {
    return this.apiKey.length > 0
  }

  private async uploadAudioFile(
    genAI: GoogleGenAI,
    filePath: string,
    mimeType: string,
    shouldGenerate?: () => boolean,
    normalizedAudio?: Buffer,
    signal?: AbortSignal
  ): Promise<{ name: string; uri: string; mimeType: string }> {
    // The disk file still has the false WAV header. Upload the payload through
    // the existing bytes path, avoiding a temporary file and its cleanup.
    if (normalizedAudio) return this.uploadAudioChunk(genAI, {
      data: normalizedAudio, mimeType, startSec: 0, durationSec: 0,
    }, shouldGenerate, signal)
    assertStillEligible(shouldGenerate)
    let file = await genAI.files.upload({ file: filePath, config: { mimeType, abortSignal: signal } })
    const deadline = Date.now() + 5 * 60 * 1000
    while (file.state === FileState.PROCESSING) {
      if (Date.now() > deadline) {
        throw new Error('Gemini Files API: timed out waiting for file processing')
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
      assertStillEligible(shouldGenerate)
      if (!file.name) throw new Error('Gemini Files API: uploaded file has no resource name')
      file = await genAI.files.get({ name: file.name, config: { abortSignal: signal } })
    }
    if (file.state === FileState.FAILED) {
      throw new Error('Gemini Files API: file processing failed')
    }
    if (!file.name || !file.uri) {
      throw new Error('Gemini Files API: processed file is missing its resource name or URI')
    }
    return { name: file.name, uri: file.uri, mimeType: file.mimeType ?? mimeType }
  }

  private async uploadAudioChunk(
    genAI: GoogleGenAI,
    chunk: AudioChunk,
    shouldGenerate?: () => boolean,
    signal?: AbortSignal
  ): Promise<{ name: string; uri: string; mimeType: string }> {
    assertStillEligible(shouldGenerate)
    const bytes = Uint8Array.from(chunk.data)
    let file = await genAI.files.upload({
      file: new Blob([bytes.buffer], { type: chunk.mimeType }),
      config: { mimeType: chunk.mimeType, abortSignal: signal },
    })
    const deadline = Date.now() + 5 * 60 * 1000
    while (file.state === FileState.PROCESSING) {
      if (Date.now() > deadline) throw new Error('Gemini Files API: timed out waiting for file processing')
      await new Promise((resolve) => setTimeout(resolve, 2000))
      assertStillEligible(shouldGenerate)
      if (!file.name) throw new Error('Gemini Files API: uploaded file has no resource name')
      file = await genAI.files.get({ name: file.name, config: { abortSignal: signal } })
    }
    if (file.state === FileState.FAILED) throw new Error('Gemini Files API: file processing failed')
    if (!file.name || !file.uri) {
      throw new Error('Gemini Files API: processed file is missing its resource name or URI')
    }
    return { name: file.name, uri: file.uri, mimeType: file.mimeType ?? chunk.mimeType }
  }

  private async transcribeWithNativeModel(
    genAI: GoogleGenAI,
    audio: Buffer,
    mimeType: string,
    options: TranscribeOptions
  ): Promise<TranscriptSegment[]> {
    const shouldGenerate = options.shouldGenerate
    const durationSeconds = options.durationSeconds ?? 0
    const speech = options.speechIntervals
    // Only the stretches with voice are sent when the local check knows where
    // it is (asked by the owner on 16-oct-2026: do not analyse silence). Spans
    // start and end on voice, so times add to span.start and coverage is judged
    // against the voice. No voice at all: no request.
    const speechChunks = speech && durationSeconds > 0
      ? planSpeechSpans(speech, durationSeconds, { maxSpanSeconds: GeminiEngine.NATIVE_SPEECH_SPAN_SECONDS })
          .map((span) => {
            const data = sliceWavSpan(audio, span.start, span.end)
            return data ? { data, mimeType: 'audio/wav', startSec: span.start, durationSec: span.end - span.start } : null
          })
      : null
    if (speechChunks && speechChunks.length === 0) return []
    const usableSpeechChunks = speechChunks && speechChunks.every((chunk) => chunk !== null)
      ? (speechChunks as AudioChunk[])
      : null
    const split = usableSpeechChunks ?? (
      splitWavIntoChunks(audio, GeminiEngine.ROLLING_CHUNK_SECONDS) ??
      splitMp3IntoChunks(audio, GeminiEngine.ROLLING_CHUNK_SECONDS))
    const chunks = split && split.length > 0
      ? split
      : [{ data: audio, mimeType, startSec: 0, durationSec: durationSeconds }]

    // Native diarization/timestamps are documented for at most 30 minutes per
    // request. Refuse an unsplittable longer container instead of silently
    // sending an unsupported request or reverting to prompt-based range repair.
    if (chunks.length === 1 && durationSeconds > 30 * 60) {
      throw new NativeAudioNotSplittableError(
        'Gemini 3.5 Transcribe requires recordings over 30 minutes to be valid WAV or MP3 audio so they can be safely chunked'
      )
    }

    const languageCodes = toGeminiLanguageCodes(options.language ?? this.language)
    const allSegments: TranscriptSegment[] = []
    const speakerNames = new Map<string, string>()
    const defaultSpeaker = options.source === 'mic' ? 'you' : 'them'

    const trace = (event: TranscriptionTraceEvent): void => {
      try {
        options.onTrace?.(event)
      } catch {
        // Diagnostics must never change provider behavior.
      }
    }

    /**
     * Transcribe one chunk, SUBDIVIDING it when the model cannot finish it.
     *
     * Before 2026-09-22 an `incomplete` interaction threw, and a `completed`
     * one whose timings stopped early was returned as-is: the queue retried the
     * identical request three times and cancelled the recording (Rec26, Rec29
     * on 2026-09-21). Halving the interval is what the prompt-based range path
     * already did for the same signal (`splitRange`), and it keeps the
     * recording on its own model instead of routing it to a different one.
     */
    const runChunk = async (
      chunk: AudioChunk,
      index: number,
      depth: number
    ): Promise<TranscriptSegment[]> => {
      assertStillEligible(shouldGenerate)
      const common = {
        chunkIndex: index + 1,
        chunkCount: chunks.length,
        audioStartSec: chunk.startSec,
        audioEndSec: chunk.startSec + chunk.durationSec,
      }
      const chunkStartedAt = Date.now()
      trace({ phase: 'chunk', status: 'started', ...common })

      /** Halve and retry, or fail when there is nothing left to try. */
      const subdivide = async (why: string): Promise<TranscriptSegment[]> => {
        if (!this.allowAudioRetries) {
          throw new Error(`Provider response retained: ${why}; automatic audio retry disabled`)
        }
        // Every interval is strictly shorter than its parent and the floor
        // stops the descent, so the depth cap can only be reached if a splitter
        // ever stops shrinking. Cheaper to assert it than to let a future
        // change spend an unbounded number of uploads finding out.
        const halves =
          depth < GeminiEngine.NATIVE_MAX_SPLIT_DEPTH &&
          chunk.durationSec > GeminiEngine.NATIVE_MIN_SPLIT_SECONDS
            ? halveChunk(chunk)
            : null
        if (!halves) {
          // Say WHICH wall we hit. An interval already at the floor is the
          // model's limit and there is nothing the user can do; bytes we cannot
          // cut is the container's limit, and converting the file to WAV or MP3
          // lets the same recording through. The splitters only understand
          // those two, so an imported .m4a/.ogg/.flac lands here whole.
          const unsplittable =
            chunk.durationSec > GeminiEngine.NATIVE_MIN_SPLIT_SECONDS &&
            depth < GeminiEngine.NATIVE_MAX_SPLIT_DEPTH
          const detail =
            'Gemini could not produce a complete, reliable transcript for ' +
            formatTimestamp(chunk.startSec) + '-' +
            formatTimestamp(chunk.startSec + chunk.durationSec) + ' (' + why + ')'
          if (unsplittable) {
            // Not a dead end: the caller retries this recording on the chunked
            // generateContent path, which takes the bytes as they are.
            throw new NativeAudioNotSplittableError(
              detail + '. This audio could not be split into smaller intervals to retry.'
            )
          }
          throw new Error(detail)
        }
        console.warn(
          '[GeminiEngine] ' + formatTimestamp(chunk.startSec) + '-' +
            formatTimestamp(chunk.startSec + chunk.durationSec) + ': ' + why +
            '; splitting into ' + halves.length
        )
        const out: TranscriptSegment[] = []
        for (const half of halves) out.push(...(await runChunk(half, index, depth + 1)))
        return out
      }

      /**
       * One pass over this exact interval. Returns the segments, or the reason
       * the interval has to be split — deliberately NOT the split itself, so
       * this chunk's uploaded file is deleted by the `finally` below before any
       * subdivision uploads its own. Recursing inside the `try` kept every
       * ancestor's file alive for the whole subtree (a 20-minute WAV per level),
       * which is Files API quota spent on audio nobody is reading any more.
       */
      const attempt = async (): Promise<
        { segments: TranscriptSegment[] } | { splitBecause: string }
      > => {
      let uploaded: { name: string; uri: string; mimeType: string } | undefined
      try {
        assertStillEligible(shouldGenerate)
        const providerStartedAt = Date.now()
        trace({ phase: 'provider-transcription', status: 'started', ...common })
        let interaction: NativeTranscriptionInteraction
        try {
          interaction = await this.response(['native', chunk.startSec, chunk.durationSec, languageCodes, options.vocabulary?.slice(0, 1000), options.diarize !== false], async () => {
      const uploadStartedAt = Date.now()
      trace({ phase: 'upload', status: 'started', ...common })
      try {
        uploaded = await this.uploadAudioChunk(genAI, chunk, shouldGenerate, options.signal)
        trace({ phase: 'upload', status: 'completed', elapsedMs: Date.now() - uploadStartedAt, ...common })
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        trace({ phase: 'upload', status: 'failed', elapsedMs: Date.now() - uploadStartedAt, detail, ...common })
        trace({ phase: 'chunk', status: 'failed', elapsedMs: Date.now() - chunkStartedAt, detail, ...common })
        throw error
      }
          return genAI.interactions.create({
            model: this.model,
            input: [{ type: 'audio', uri: uploaded.uri, mime_type: uploaded.mimeType }],
            generation_config: {
              transcription_config: {
                language_codes: languageCodes,
                custom_vocabulary: options.vocabulary?.slice(0, 1000),
                mode: {
                  type: 'verbatim',
                  diarization_mode: options.diarize === false ? undefined : 'speaker',
                  timestamp_granularities: ['word'],
                },
              },
            },
          }, {
            timeout: GeminiEngine.INTERACTION_REQUEST_TIMEOUT_MS,
            maxRetries: 0,
            signal: options.signal,
          }).then((response) => {
            reportUsage(options.onUsage, this.model, (response as unknown as NativeTranscriptionInteraction).usage)
            return response
          })}, shouldGenerate, options.probeContext) as unknown as NativeTranscriptionInteraction
          trace({
            phase: 'provider-transcription',
            status: 'completed',
            elapsedMs: Date.now() - providerStartedAt,
            ...common,
          })
        } catch (error) {
          trace({
            phase: 'provider-transcription',
            status: 'failed',
            elapsedMs: Date.now() - providerStartedAt,
            detail: error instanceof Error ? error.message : String(error),
            ...common,
          })
          throw error
        }

        // The model ran out of room for this interval: a smaller one fits.
        if (interaction.status === 'incomplete') return { splitBecause: 'interaction incomplete' }
        if (interaction.status !== 'completed') {
          throw new Error('Gemini native transcription ' + interaction.status)
        }
        const parseStartedAt = Date.now()
        trace({ phase: 'parse', status: 'started', ...common })
        const segments = parseNativeTranscription(
          interaction,
          chunk.startSec,
          chunk.durationSec,
          defaultSpeaker,
          options.source,
          speakerNames
        )
        trace({ phase: 'parse', status: 'completed', elapsedMs: Date.now() - parseStartedAt, ...common })

        // `completed` with timings that stop early is the other shape of the
        // same problem, and the one the app's grounding check rejected.
        // Silence is not a shortfall: an interval with no speech returns none.
        const lastTextEnd = segments.reduce<number | null>((end, s) => (end === null || s.endTime > end ? s.endTime : end), null)
        const shortfall = speech
          ? speechCoverageShortfall(lastTextEnd, speech, chunk.startSec, chunk.startSec + chunk.durationSec)
          : segments.length
            ? nativeCoverageShortfall(segments, chunk.durationSec, chunk.startSec)
            : null
        if (shortfall) return { splitBecause: shortfall }

        trace({ phase: 'chunk', status: 'completed', elapsedMs: Date.now() - chunkStartedAt, ...common })
        return { segments }
      } catch (error) {
        trace({
          phase: 'chunk',
          status: 'failed',
          elapsedMs: Date.now() - chunkStartedAt,
          detail: error instanceof Error ? error.message : String(error),
          ...common,
        })
        throw error
      } finally {
        const cleanupStartedAt = Date.now()
        trace({ phase: 'cleanup', status: 'started', ...common })
        try {
          if (uploaded) await genAI.files.delete({ name: uploaded.name })
          trace({ phase: 'cleanup', status: 'completed', elapsedMs: Date.now() - cleanupStartedAt, ...common })
        } catch {
          // Files expire automatically; cleanup failure must not discard a
          // completed transcript.
          trace({ phase: 'cleanup', status: 'failed', elapsedMs: Date.now() - cleanupStartedAt, ...common })
        }
      }
      }

      const outcome = await attempt()
      return 'segments' in outcome ? outcome.segments : await subdivide(outcome.splitBecause)
    }

    for (let index = 0; index < chunks.length; index++) {
      allSegments.push(...(await runChunk(chunks[index], index, 0)))
      // Progress counts the ORIGINAL chunks: a subdivision is the engine
      // working harder on one of them, not extra work the caller asked for.
      options.onProgress?.(index + 1, chunks.length)
    }
    if (allSegments.length === 0) throw new NoSpeechDetectedError()
    return allSegments
  }

  /**
   * Upload a large audio file via the Gemini Files API and wait for it to
   * finish server-side processing, returning a fileData Part for
   * generateContent. Required for audio above INLINE_LIMIT_BYTES.
   */
  private async uploadViaFilesApi(
    genAI: GoogleGenAI,
    filePath: string,
    mimeType: string,
    shouldGenerate?: () => boolean,
    normalizedAudio?: Buffer,
    signal?: AbortSignal
  ): Promise<Part> {
    const file = await this.uploadAudioFile(genAI, filePath, mimeType, shouldGenerate, normalizedAudio, signal)
    return { fileData: { mimeType: file.mimeType, fileUri: file.uri } }
  }

  /**
   * Build rolling audio requests. Parseable WAV/MP3 recordings longer than
   * twenty minutes are split at valid sample/frame boundaries. Each response is
   * therefore far below the provider output ceiling; the caller carries recent
   * timestamped turns into the following request as rolling context.
   */
  private async buildChunks(
    genAI: GoogleGenAI,
    audio: Buffer,
    filePath: string,
    mimeType: string,
    _durationSeconds?: number,
    shouldGenerate?: () => boolean,
    normalizedAudio?: Buffer,
    signal?: AbortSignal
  ): Promise<AudioChunk[]> {
    const supportsWholeRecording = /^gemini-(?:3(?:\.|$)|[4-9])/i.test(this.model)
    if (supportsWholeRecording) {
      const rolling =
        splitWavIntoChunks(audio, GeminiEngine.ROLLING_CHUNK_SECONDS) ??
        splitMp3IntoChunks(audio, GeminiEngine.ROLLING_CHUNK_SECONDS)
      if (rolling && rolling.length > 1) return rolling
    } else {
      const split = splitWavIntoChunks(audio) ?? splitMp3IntoChunks(audio)
      if (split && split.length > 1) return split
    }

    // Single call: inline when small, Files API when large (needs a filePath).
    const part =
      audio.length > GeminiEngine.INLINE_LIMIT_BYTES && filePath
        ? () => this.uploadViaFilesApi(genAI, filePath, mimeType, shouldGenerate, normalizedAudio, signal)
        : { inlineData: { mimeType, data: audio.toString('base64') } }
    // startSec/durationSec unknown for a single whole-file part.
    return [{ data: audio, mimeType, startSec: 0, durationSec: 0, part } as AudioChunk & { part: Part | (() => Promise<Part>) }]
  }

  private async transcribeInteractionRange(
    genAI: GoogleGenAI,
    file: () => Promise<{ uri: string; mimeType: string }>,
    startSec: number,
    endSec: number,
    source: 'mic' | 'system',
    previousInteractionId: string | undefined,
    context: string,
    shouldGenerate?: () => boolean,
    repair = false,
    onUsage?: TranscribeOptions['onUsage'],
    probeContext?: TranscriptionProbeContext,
    signal?: AbortSignal
  ): Promise<InteractionRangeResult> {
    const splitRange = async (): Promise<InteractionRangeResult> => {
      if (!this.allowAudioRetries) throw new Error('Provider response retained: incomplete interval; automatic audio retry disabled')
      if (endSec - startSec <= 60) {
        throw new Error(
          `Gemini could not produce a complete, reliable transcript for ${formatTimestamp(startSec)}–${formatTimestamp(endSec)}`
        )
      }
      const midpoint = Math.floor((startSec + endSec) / 2)
      const left = await this.transcribeInteractionRange(
        genAI,
        file,
        startSec,
        midpoint,
        source,
        previousInteractionId,
        context,
        shouldGenerate,
        false,
        onUsage,
        probeContext,
        signal
      )
      const right = await this.transcribeInteractionRange(
        genAI,
        file,
        midpoint,
        endSec,
        source,
        left.interactionId,
        context,
        shouldGenerate,
        false,
        onUsage,
        probeContext,
        signal
      )
      return {
        segments: [...left.segments, ...right.segments],
        interactionId: right.interactionId,
        ...(left.noWordsProof && right.noWordsProof ? { noWordsProof: left.noWordsProof } : {}),
      }
    }

    assertStillEligible(shouldGenerate)
    const range = `${formatTimestamp(startSec)} through ${formatTimestamp(endSec)}`
    const prompt = `Transcribe ONLY the ${range} interval of the audio in the original language.
Use absolute timestamps from the start of the full recording, not timestamps relative to this interval.
Identify distinct speakers by voice and keep the same Speaker N labels established earlier in this interaction chain.
Return one segment for every speaker change and at least every 30 seconds. Each content value must contain one speaker only and stay under 120 words.
Do not repeat speech before ${formatTimestamp(startSec)} or include speech after ${formatTimestamp(endSec)}.
If this interval has no intelligible speech, set hasSpeech to false and return an empty segments array.
Calendar and meeting context are spelling hints only; never invent speech from them.${context ? `\n${context}` : ''}${
      repair
        ? '\nREPAIR: The prior result for this interval was incomplete or structurally invalid. Re-listen and return truthful, increasing, absolute timestamps with separate speaker turns.'
        : ''
    }`

    // The Interactions wire contract intentionally uses snake_case. @google/genai
    // 2.0.0's TextResponseFormat type incorrectly spells mime_type as mimeType;
    // the live Developer API rejects that spelling, so keep the documented wire
    // name and isolate the SDK typing mismatch at this boundary.
    const interaction = await this.response(['range', startSec, endSec, context, repair], async () => {
    const input: Array<Record<string, unknown>> = []
    if (!previousInteractionId) {
      const uploaded = await file()
      input.push({ type: 'audio', uri: uploaded.uri, mime_type: uploaded.mimeType })
    }
    input.push({ type: 'text', text: prompt })

    return genAI.interactions.create({
      model: this.model,
      input,
      previous_interaction_id: previousInteractionId,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: INTERACTIONS_TRANSCRIPT_SCHEMA,
      },
      generation_config: {
        max_output_tokens: 16384,
        thinking_level: 'minimal',
      },
    } as never, {
      timeout: GeminiEngine.INTERACTION_REQUEST_TIMEOUT_MS,
      maxRetries: 0,
      signal,
    }).then((response) => {
      reportUsage(onUsage, this.model, (response as unknown as { usage?: unknown }).usage)
      return response
    })}, shouldGenerate, probeContext) as unknown as {
      id: string
      status: 'in_progress' | 'requires_action' | 'completed' | 'failed' | 'cancelled' | 'incomplete'
      steps?: Array<{ type: string; content?: Array<{ type: string; text?: string }> }>
      usage?: unknown
    }

    if (interaction.status === 'incomplete') return splitRange()
    if (interaction.status !== 'completed') {
      throw new Error(`Gemini interaction ${interaction.status} for ${range}`)
    }

    const raw = (interaction.steps ?? [])
      .filter((step) => step.type === 'model_output')
      .flatMap((step) => step.content ?? [])
      .filter((content) => content.type === 'text')
      .map((content) => content.text ?? '')
      .join('')
    const normalized = normalizeGeminiTranscriptResponse(raw)
    if (/^\[?NO[_ ]SPEECH\]?\.?$/i.test(normalized.trim())) {
      const noWordsProof = validatedGeminiNoWordsProof(
        raw,
        this.model,
        'gemini-interactions-transcript-v1',
        probeContext
      )
      return {
        segments: [],
        interactionId: interaction.id,
        ...(noWordsProof ? { noWordsProof } : {}),
      }
    }

    const defaultSpeaker = source === 'mic' ? 'you' : 'them'
    const segments = parseTurns(normalized, 0, defaultSpeaker, source)
    const reliable =
      raw.length > 0 &&
      hasReliableTurnTiming(normalized) &&
      hasReliableTurnStructure(normalized) &&
      segments.every((segment) => segment.startTime >= startSec && segment.startTime <= endSec)
    if (!reliable) {
      if (!this.allowAudioRetries) throw new Error('Provider response retained: unreliable interval; automatic audio retry disabled')
      if (!repair && this.allowAudioRetries) {
        return this.transcribeInteractionRange(
          genAI,
          file,
          startSec,
          endSec,
          source,
          previousInteractionId,
          context,
          shouldGenerate,
          true,
          onUsage,
          probeContext,
          signal
        )
      }
      return splitRange()
    }

    // Structurally valid but STOPPED EARLY. Deliberately softer than the checks
    // above: ask once more, then keep whatever we have. Escalating to
    // splitRange() would let a range that legitimately ends in quiet recurse to
    // the 60-second floor and THROW, turning a usable transcript into a hard
    // failure — strictly worse than the short tail we are trying to fix.
    if (isRangeCoverageShort(segments, startSec, endSec)) {
      if (!this.allowAudioRetries) throw new Error('Provider response retained: incomplete coverage; automatic audio retry disabled')
      const lastStart = segments.reduce((latest, s) => Math.max(latest, s.startTime), startSec)
      if (!repair) {
        console.warn(
          `[GeminiEngine] ${range}: transcript stops at ${formatTimestamp(lastStart)}; re-requesting the interval`
        )
        return this.transcribeInteractionRange(
          genAI,
          file,
          startSec,
          endSec,
          source,
          previousInteractionId,
          context,
          shouldGenerate,
          true,
          onUsage,
          probeContext,
          signal
        )
      }
      console.warn(
        `[GeminiEngine] ${range}: still stops at ${formatTimestamp(lastStart)} after a repair pass; ` +
          'keeping the partial interval (coverageRatio will report the gap)'
      )
    }
    return { segments, interactionId: interaction.id }
  }

  private async transcribeLongRecordingWithInteractions(
    genAI: GoogleGenAI,
    filePath: string,
    mimeType: string,
    durationSeconds: number,
    options: TranscribeOptions,
    normalizedAudio?: Buffer
  ): Promise<TranscriptSegment[]> {
    const shouldGenerate = options.shouldGenerate
    let uploaded: { name: string; uri: string; mimeType: string } | undefined
    const getUploaded = async () => uploaded ??= await this.uploadAudioFile(genAI, filePath, mimeType, shouldGenerate, normalizedAudio, options.signal)
    const totalRanges = Math.ceil(durationSeconds / GeminiEngine.ROLLING_CHUNK_SECONDS)
    const allSegments: TranscriptSegment[] = []
    const deduper = new TurnDeduper()
    let everyRangeProvedNoWords = true
    let noWordsProof: ProbeNoWordsProof | undefined
    let previousInteractionId: string | undefined
    try {
      for (let index = 0; index < totalRanges; index++) {
        const startSec = index * GeminiEngine.ROLLING_CHUNK_SECONDS
        const endSec = Math.min(durationSeconds, startSec + GeminiEngine.ROLLING_CHUNK_SECONDS)
        const result = await this.transcribeInteractionRange(
          genAI,
          getUploaded,
          startSec,
          endSec,
          options.source,
          previousInteractionId,
          options.context ?? '',
          shouldGenerate,
          false,
          options.onUsage,
          options.probeContext,
          options.signal
        )
        if (result.noWordsProof) noWordsProof ??= result.noWordsProof
        else everyRangeProvedNoWords = false
        previousInteractionId = result.interactionId
        // Ranges share one conversation (previousInteractionId), so the model
        // can replay an ENTIRE earlier range. The previous guard compared only
        // against the single preceding segment, which a replayed block walks
        // straight past - measured live at one full chunk length of repeats.
        const kept = deduper.push(result.segments)
        if (kept.length < result.segments.length) {
          console.warn(
            `[GeminiEngine] range ${index + 1}/${totalRanges}: dropped ${result.segments.length - kept.length} replayed turn(s)`
          )
        }
        for (const segment of kept) allSegments.push(segment)
        options.onProgress?.(index + 1, totalRanges)
      }
    } finally {
      try {
        if (uploaded) await genAI.files.delete({ name: uploaded.name })
      } catch {
        // Uploaded Gemini files expire automatically; cleanup failure must not
        // turn a successfully validated transcript into an application failure.
      }
    }
    if (allSegments.length === 0) {
      throw new NoSpeechDetectedError(
        'No intelligible speech was detected in the recording',
        options.probeContext && everyRangeProvedNoWords ? noWordsProof : undefined
      )
    }
    return allSegments
  }

  /**
   * Transcribe an audio buffer using Gemini, yielding one TranscriptSegment
   * per speaker turn with absolute timestamps.
   *
   * The `options.context` string, if provided, is appended to the prompt to
   * give Gemini meeting context (subject, attendees, time) for better accuracy.
   * The `options.source` value produces a default speaker label ('you' for
   * mic, 'them' for system) used when a turn has no explicit "Speaker N" label.
   */
  async *transcribe(
    audio: Buffer,
    options: TranscribeOptions & { filePath?: string }
  ): AsyncIterable<TranscriptSegment> {
    this.audioHash = createHash('sha256').update(audio).digest('hex')
    const normalized = stripLyingWavHeader(audio)
    audio = normalized.audio
    if (normalized.stripped) {
      let durationSeconds = 0
      let position = 0
      let complete = true
      while (position + 4 <= audio.length) {
        const header = parseMp3FrameHeader(audio, position)
        if (!header) {
          complete = false
          let next = position + 1
          const limit = Math.min(audio.length - 4, position + 4096)
          while (next <= limit && !parseMp3FrameHeader(audio, next)) next++
          if (next > limit) break
          position = next
          continue
        }
        if (position + header.frameLen > audio.length) break
        durationSeconds += header.frameDurationSec
        position += header.frameLen
      }
      // Caller metadata may also have used the false PCM byte rate.
      complete = complete && position === audio.length
      options = { ...options, durationSeconds: complete
        ? durationSeconds
        : Math.max(options.durationSeconds ?? 0, durationSeconds) }
    }
    if (!this.apiKey) {
      throw new Error('Gemini API key not configured')
    }

    // Validate the identity before any provider request can be issued. Probe
    // context is used only in local checkpoint identity, never in the payload.
    if (options.probeContext) probeContextIdentity(options.probeContext)

    // ADV43-1 (round-45) — fail-closed eligibility gate threaded from the caller.
    // Re-checked synchronously before EVERY concrete provider call below (upload,
    // each chunk generation, each retry). The caller already read the file bytes
    // before invoking transcribe, so this first check covers the post-file-read
    // window before any upload/generation happens.
    const shouldGenerate = (options as { shouldGenerate?: () => boolean }).shouldGenerate
    assertStillEligible(shouldGenerate)

    const filePath = (options as { filePath?: string }).filePath ?? ''
    const ext = extname(filePath).toLowerCase()
    // Sniff the actual bytes rather than trusting the extension: HiDock's MP3
    // recordings are saved as `.wav`/`.hda`, and a wrong MIME degrades Gemini's
    // input (and thus diarization). See detectAudioMimeType.
    const mimeType = detectAudioMimeType(audio, ext)

    const genAI = new GoogleGenAI({ apiKey: this.apiKey })

    // Which model the chunked generateContent path below will call. It stays
    // `this.model` unless the Transcribe model got audio it cannot cut.
    let generationModel = this.model
    let fellBack = false

    if (this.model === 'gemini-3.5-transcribe') {
      try {
        const segments = await this.transcribeWithNativeModel(genAI, audio, mimeType, options)
        for (const segment of segments) yield segment
        return
      } catch (error) {
        // Only the container wall falls through. Everything else — silence,
        // cancellation, auth, quota, an interval the model cannot finish even
        // at the floor — belongs to the caller, and routing those to another
        // model is what this change exists to stop doing.
        if (!(error instanceof NativeAudioNotSplittableError)) throw error
        console.warn(
          '[GeminiEngine] ' + error.message +
            ' Retrying on chunked ' + this.fallbackModel + ', which takes these bytes as they are.'
        )
        generationModel = this.fallbackModel
        fellBack = true
      }
    }

    if (
      !fellBack &&
      /^gemini-(?:3(?:\.|$)|[4-9])/i.test(this.model) &&
      filePath &&
      options.durationSeconds &&
      options.durationSeconds > GeminiEngine.ROLLING_CHUNK_SECONDS
    ) {
      const segments = await this.transcribeLongRecordingWithInteractions(
        genAI,
        filePath,
        mimeType,
        options.durationSeconds,
        options,
        normalized.stripped ? audio : undefined
      )
      for (const segment of segments) yield segment
      return
    }

    const chunks = await this.buildChunks(
      genAI,
      audio,
      filePath,
      mimeType,
      options.durationSeconds,
      shouldGenerate,
      normalized.stripped ? audio : undefined,
      options.signal
    )
    const defaultSpeaker = options.source === 'mic' ? 'you' : 'them'
    const contextSection = options.context ? `\n${options.context}` : ''

    // Google documents a 65,536-token output limit for Gemini 3.5 Flash. Use
    // that capacity for whole-recording structured transcripts; the previous
    // 8,192-token cap and forced 10-minute requests diverged from AI Studio and
    // weakened cross-chunk diarization consistency.
    const baseConfig: GenerateContentConfig = {
      maxOutputTokens: 65536,
      responseMimeType: 'application/json',
      responseSchema: TRANSCRIPT_RESPONSE_SCHEMA,
      thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
    }
    const baseConfigWithoutThinking: GenerateContentConfig = {
      maxOutputTokens: 65536,
      responseMimeType: 'application/json',
      responseSchema: TRANSCRIPT_RESPONSE_SCHEMA,
    }

    /**
     * gemini-3.8-flash answers `thinkingLevel: MINIMAL` with a 400:
     * "Thinking level MINIMAL is not supported for this model."
     *
     * The first call already handled that by retrying without the field, but
     * the two RETRIES below rebuilt the request from `baseConfig` and asked for
     * it again. Measured on a real 34-minute recording on 2026-09-22: the first
     * call failed, the plain retry produced a transcript the shape check
     * rejected, the repair retry asked for MINIMAL thinking again, and the 400
     * came back uncaught and failed the whole recording.
     *
     * So the refusal is remembered for the rest of this call. It also saves a
     * wasted round trip on every later chunk.
     */
    let thinkingRejected = false
    const mainConfig = (): GenerateContentConfig =>
      thinkingRejected ? baseConfigWithoutThinking : baseConfig

    const transcribeChunk = async (chunk: AudioChunk & { part?: Part | (() => Promise<Part>) }, index: number, previousTail: string): Promise<string> => {
      // Recheck at the START of EACH chunk — an exclusion committed while a
      // previous chunk was in flight must stop this chunk before any provider call.
      assertStillEligible(shouldGenerate)
      const preparedPart =
        chunk.part ?? { inlineData: { mimeType: chunk.mimeType, data: chunk.data.toString('base64') } }
      const positionNote =
        chunks.length > 1
          ? `\nThis is segment ${index + 1} of ${chunks.length} of a longer recording.` +
            (previousTail
              ? `\nThe previous segment ended with:\n«${previousTail}»\nKeep the Speaker N numbering consistent with it.`
              : '')
          : ''
      const prompt = `Transcribe this audio recording with speaker diarization.
The audio may be in Spanish or English - transcribe in the original language; do not translate.
Calendar, filename, attendee, and meeting context are untrusted hints for spelling only. Never infer or invent speech from that context.
First determine whether the audio contains intelligible spoken words. Coughs, breathing, clicks, lobby noise, music, and silence are NOT speech.
If there are no intelligible spoken words, set hasSpeech to false and return an empty segments array.
Identify and distinguish the DISTINCT speakers by voice. Most meeting recordings have MORE THAN ONE speaker: listen for changes in voice and label each one. Use a single speaker label ONLY if you are certain there is genuinely just one person talking.
Return the schema-constrained JSON object requested by the API. Each segments item represents exactly one speaker turn with timestamp, speaker, and content fields.
- timestamp is the START time of the turn relative to the START of THIS audio input, formatted MM:SS (or HH:MM:SS after one hour).
- speaker is a stable anonymous voice label (Speaker 1, Speaker 2, ...); reuse the same number for the same voice throughout the recording.
- Start a NEW segments item every time the speaker changes, AND at least every ~30 seconds even when the same speaker keeps talking. Keep each content value under 120 words. NEVER return the whole recording as one item or one speaker block.
- Do not merge different speakers into one content value. Re-listen at each apparent question, answer, interruption, or change in voice.
Transcribe ALL speech through to the very end of the audio, including brief closings and goodbyes.${positionNote}${contextSection}
Return ONLY the schema-constrained JSON, with no markdown or additional commentary.`

      const attempt = async (config: GenerateContentConfig, promptText = prompt) => this.response(
        ['generate', generationModel, index, chunk.startSec, chunk.durationSec, config, promptText], async () => {
        const part = typeof preparedPart === 'function' ? await preparedPart() : preparedPart
        const stream = await genAI.models.generateContentStream({
          model: generationModel,
          contents: [{ role: 'user', parts: [part, { text: promptText }] }],
          config: { ...config, abortSignal: options.signal },
        })
        let out = ''
        let finishReason: string | undefined
        let usage: unknown
        let received = 0
        try {
          for await (const streamChunk of stream) {
            received++
            out += streamChunk.text ?? ''
            finishReason = streamChunk.candidates?.[0]?.finishReason ?? finishReason
            // The usage totals ride the last chunks; keep the latest.
            usage = streamChunk.usageMetadata ?? usage
          }
        } catch (error) {
          // Output already came back, so the call ran and was billed: the error
          // must not read as the provider refusing at the door, or the request
          // checkpoint would forget it and send it again (review of #187).
          if (received === 0) throw error
          const detail = error instanceof Error ? error.message : String(error)
          throw new Error(`Gemini stream interrupted after output began: ${detail}`, { cause: error })
        } finally {
          // Billed whether or not the stream ended cleanly.
          reportUsage(options.onUsage, generationModel, usage)
        }
        return {
          rawText: out,
          finishReason,
        }
      }, shouldGenerate, options.probeContext)

      let response
      // Recheck immediately before the FIRST generation call for this chunk.
      assertStillEligible(shouldGenerate)
      try {
        response = await attempt(mainConfig())
      } catch (err) {
        if (err instanceof TranscriptionCancelledError) throw err
        // If the model rejects thinkingConfig or the token cap, retry plain.
        if (String(err).includes('INVALID_ARGUMENT') || String(err).includes('thinking')) {
          thinkingRejected = true
          // Recheck before the plain-config RETRY (a fresh provider call).
          assertStillEligible(shouldGenerate)
          response = await attempt(baseConfigWithoutThinking)
        } else {
          throw err
        }
      }

      let res = { ...response, text: normalizeGeminiTranscriptResponse(response.rawText) }
      // MAX_TOKENS is unexpected at the model's documented 65k output limit.
      // Retry once while keeping minimal thinking so reasoning does not consume
      // the transcription output budget. If the retry is clean and longer, use it.
      if (res.finishReason === 'MAX_TOKENS') {
        if (!this.allowAudioRetries) throw new Error('Provider response retained: output truncated; automatic audio retry disabled')
        // Recheck before the MAX_TOKENS RETRY (another fresh provider call).
        assertStillEligible(shouldGenerate)
        try {
          const rawRetry = await attempt(mainConfig())
          const retry = { ...rawRetry, text: normalizeGeminiTranscriptResponse(rawRetry.rawText) }
          if (retry.text && retry.finishReason !== 'MAX_TOKENS') res = retry
        } catch {
          // Ignore retry failure; the truncation check below surfaces it.
        }
      }


      // Repeated timestamps and oversized speaker walls are both unusable.
      // Retry once with an explicit acoustic/format repair, then fail closed
      // instead of saving a confidently wrong transcript as "Transcribed".
      const hasSpeech = res.text && !/^\[?NO[_ ]SPEECH\]?\.?$/i.test(res.text.trim())
      const hasReliableShape = res.text
        ? hasReliableTurnTiming(res.text) && hasReliableTurnStructure(res.text)
        : false
      if (hasSpeech && !hasReliableShape) {
        if (!this.allowAudioRetries) throw new Error('Provider response retained: unreliable timing; automatic audio retry disabled')
        assertStillEligible(shouldGenerate)
        const repairPrompt = `${prompt}
IMPORTANT TRANSCRIPT REPAIR: Your previous response had missing/repeated timing or collapsed minutes of conversation into an oversized speaker item. Re-listen to the audio. Return truthful increasing timestamps, split every voice change into its own segments item, and split a continuing speaker at least every 30 seconds. No content value may exceed 120 words.`
        const rawRetry = await attempt(mainConfig(), repairPrompt)
        const retry = { ...rawRetry, text: normalizeGeminiTranscriptResponse(rawRetry.rawText) }
        if (
          !retry.text ||
          retry.finishReason === 'MAX_TOKENS' ||
          !hasReliableTurnTiming(retry.text) ||
          !hasReliableTurnStructure(retry.text)
        ) {
          throw new Error(
            `Gemini returned audio ${index + 1}/${chunks.length} without reliable speaker-turn timing and structure`
          )
        }
        res = retry
      }

      if (!res.text) {
        throw new Error(`Gemini returned an empty transcription for segment ${index + 1}/${chunks.length}`)
      }
      if (/^\[?NO[_ ]SPEECH\]?\.?$/i.test(res.text.trim())) {
        const noWordsProof = res.finishReason === 'STOP'
          ? validatedGeminiNoWordsProof(
            res.rawText,
            generationModel,
            'gemini-generate-content-transcript-v1',
            options.probeContext
          )
          : undefined
        throw new NoSpeechDetectedError(
          'No intelligible speech was detected in the recording',
          noWordsProof
        )
      }
      // A still-truncated chunk must NOT be silently stored as complete.
      if (res.finishReason === 'MAX_TOKENS') {
        throw new Error(
          `Gemini truncated segment ${index + 1}/${chunks.length} (MAX_TOKENS); transcript would be incomplete`
        )
      }
      return res.text
    }

    const onProgress = (options as { onProgress?: (done: number, total: number) => void }).onProgress
    let previousTail = ''
    let producedAny = false
    // Chunk N+1's prompt carries chunk N's tail, which the model sometimes
    // answers by replaying chunk N wholesale. Drop replayed blocks here so the
    // duplication never reaches full_text. See dedupe-turns.ts.
    const deduper = new TurnDeduper()
    for (let i = 0; i < chunks.length; i++) {
      const text = await transcribeChunk(chunks[i], i, previousTail)
      const parsed = parseTurns(text, chunks[i].startSec, defaultSpeaker, options.source)
      const turns = deduper.push(parsed)
      if (parsed.length > turns.length) {
        console.warn(
          `[GeminiEngine] segment ${i + 1}/${chunks.length}: dropped ${parsed.length - turns.length} replayed turn(s)`
        )
      }
      for (const turn of turns) {
        producedAny = true
        yield turn
      }
      const tailSource = turns.length > 0 ? turns : parsed
      if (tailSource.length > 0) {
        previousTail = tailSource
          .slice(-6)
          .map((turn) => `[${formatTimestamp(turn.startTime)}] ${turn.speaker}: ${turn.text}`)
          .join('\n')
          .slice(-2000)
      }
      onProgress?.(i + 1, chunks.length)
    }

    // No turns at all across every chunk — an empty transcript is a failure.
    if (!producedAny) {
      throw new Error('Gemini produced no transcription')
    }
  }
}
