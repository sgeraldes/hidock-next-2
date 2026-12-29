export const TRANSCRIPTION_PROVIDER_IDS = ['gemini', 'remote-worker', 'muse-voice', 'mai-transcribe-2'] as const

export type TranscriptionProvider = typeof TRANSCRIPTION_PROVIDER_IDS[number]
export type RetiredTranscriptionProvider = 'local-asr' | 'vibevoice'

export function isTranscriptionProvider(value: unknown): value is TranscriptionProvider {
  return TRANSCRIPTION_PROVIDER_IDS.some(provider => provider === value)
}

export function isRetiredTranscriptionProvider(value: unknown): value is RetiredTranscriptionProvider {
  return value === 'local-asr' || value === 'vibevoice'
}
