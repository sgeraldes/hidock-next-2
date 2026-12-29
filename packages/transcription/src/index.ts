// Engine interface
export type {
  TranscriptSegment,
  TranscribeOptions,
  TranscriptionEngine,
  TranscriptionTraceEvent,
  TranscriptionTracePhase,
  TranscriptionUsageEvent,
} from './engines/engine-interface.js'
export { NoSpeechDetectedError, TranscriptionCancelledError } from './engines/engine-interface.js'

// Engines
export { Chirp3Engine } from './engines/chirp3-engine.js'
export type { Chirp3Options } from './engines/chirp3-engine.js'
export { GeminiEngine, stripLyingWavHeader, splitWavIntoChunks, splitMp3IntoChunks, parseTurns } from './engines/gemini-engine.js'
export { TurnDeduper, dedupeTurns, normalizeTurnText } from './engines/dedupe-turns.js'
export { isRangeCoverageShort } from './engines/gemini-engine.js'
export type { GeminiEngineOptions, AudioChunk } from './engines/gemini-engine.js'

// Pipeline
export { TranscriptionPipeline } from './pipeline.js'
export type { PipelineOptions, PipelineEvents } from './pipeline.js'

// Diarizer
export { Diarizer } from './diarizer.js'

// Vocabulary corrector
export { VocabularyCorrector, escapeRegex } from './vocabulary.js'
