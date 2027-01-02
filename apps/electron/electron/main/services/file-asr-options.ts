import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileAsrLanguageError, REMOTE_ASR_MODELS } from '../../../src/shared/asr-models'

export function resolveLocalFileDictionary(input: {
  mode?: 'meeting-project' | 'dictionary' | 'none' | null
  directory: string
  configured?: string
  inherited?: string
}, exists = existsSync): string {
  if (input.mode === 'none' || input.mode === 'meeting-project') return ''
  const configured = input.configured || input.inherited || ''
  const path = isAbsolute(configured) ? configured : configured ? join(input.directory, configured) : ''
  if (input.mode === 'dictionary' && (!path || !exists(path))) {
    throw new Error('Choose a readable custom dictionary in the local ASR settings')
  }
  return path
}

const WORD_TIMING_MODELS = new Set([
  'CohereLabs/cohere-transcribe-2.0',
  'CohereLabs/cohere-transcribe-2.0-nano',
  'nvidia/nemotron-3.5-asr-streaming-0.6b',
])

export function offersNativeWordTimes(model?: string): boolean {
  return !!model && WORD_TIMING_MODELS.has(model)
}

export interface RemoteAsrMeasurement {
  model: string
  wallSeconds: number
  audioSeconds: number
}

export function rankAdvertisedFileAsr(input: {
  models: readonly string[]
  language?: string
  requireWordTimes?: boolean
  ranking?: 'balanced' | 'latency'
  measurements?: readonly RemoteAsrMeasurement[]
}): string[] {
  const compatible = input.models.filter(model => (REMOTE_ASR_MODELS as readonly string[]).includes(model) &&
    (!input.requireWordTimes || offersNativeWordTimes(model)) &&
    !fileAsrLanguageError(model, input.language))
  if (input.ranking !== 'latency' || compatible.length < 2) return compatible

  const medians = new Map<string, number>()
  for (const model of compatible) {
    const observed = (input.measurements ?? []).filter(row => row.model === model && row.wallSeconds > 0 &&
      Number.isFinite(row.wallSeconds) && row.audioSeconds > 0 && Number.isFinite(row.audioSeconds))
      .map(row => row.wallSeconds / row.audioSeconds).sort((a, b) => a - b)
    if (observed.length < 2) return compatible
    const middle = Math.floor(observed.length / 2)
    medians.set(model, observed.length % 2 ? observed[middle] : (observed[middle - 1] + observed[middle]) / 2)
  }
  return compatible.sort((a, b) => medians.get(a)! - medians.get(b)!)
}

function lexicalText(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, '')
}

export function verifyRequiredWordTimes(speakers: string | undefined): void {
  const fail = () => { throw new Error('The selected engine did not return valid native word timestamps for every transcript segment') }
  let segments: unknown
  try { segments = JSON.parse(speakers ?? '') } catch { fail() }
  if (!Array.isArray(segments) || !segments.some(row => typeof row?.text === 'string' && row.text.trim())) fail()
  for (const segment of segments as any[]) {
    if (!segment || typeof segment.text !== 'string') fail()
    if (!segment.text.trim()) continue
    if (segment.timestampSource !== 'model-word-timestamps' || !Array.isArray(segment.words) ||
        !segment.words.length || !Number.isFinite(segment.start) || !Number.isFinite(segment.end) ||
        segment.start < 0 || segment.end <= segment.start) fail()
    let previous = segment.start - 0.05
    for (const word of segment.words) {
      if (!word || typeof word.word !== 'string' || !word.word.trim() ||
          !Number.isFinite(word.start) || !Number.isFinite(word.end) ||
          word.start < previous || word.end <= word.start || word.end > segment.end + 0.05) fail()
      previous = word.start
    }
    if (lexicalText(segment.words.map((word: { word: string }) => word.word).join('')) !== lexicalText(segment.text)) fail()
  }
}

export function needsFileAsrReview(input: {
  completeness?: string; validity?: string; integrity?: string; timestampsFailed: boolean
}): boolean {
  return input.timestampsFailed || input.completeness === 'incomplete' ||
    ['doubtful', 'incomplete', 'invalid'].includes(input.validity ?? '') ||
    ['broken', 'warning', 'suspect'].includes(input.integrity ?? '')
}
