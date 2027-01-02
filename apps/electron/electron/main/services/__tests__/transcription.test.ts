/**
 * Transcription Service Tests
 *
 * BUG-TX-001: recordings.status stays 'transcribing' forever after transcription failure
 *   OBSERVED: User sees "Transcription in progress..." badge on recordings that failed
 *   ROOT CAUSE: processQueue() catch block updates queue item to 'failed' but did NOT
 *   update recordings.status back from 'transcribing' to 'failed'
 *   FIX: Added updateRecordingStatus(recordingId, 'failed') in the catch block
 *
 * @vitest-environment node
 */

// This test runs in node environment, so we must define mocks BEFORE imports
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join as joinPath } from 'path'

// Track calls to updateRecordingStatus
const mockUpdateRecordingStatus = vi.fn()
const actionBrain = vi.hoisted(() => ({
  active: false, get: vi.fn(), chat: vi.fn(), generateCloud: vi.fn(), summary: vi.fn()
}))
vi.mock('../brains', async importOriginal => {
  const actual = await importOriginal<typeof import('../brains')>()
  return {
    ...actual,
    getBrainRegistry: () => actionBrain.active ? { get: actionBrain.get } : actual.getBrainRegistry(),
    getBrainRouter: () => actionBrain.active ? {
      chatUntil: actionBrain.summary,
      canServe: vi.fn(async () => false)
    } : actual.getBrainRouter()
  }
})
const mockUpdateQueueItem = vi.fn()
const mockHoldQueueItemForEngine = vi.fn()
const mockGetQueueItems = vi.fn()
const mockGetRecordingById = vi.fn()
const mockInsertTranscript = vi.fn()
const mockExecFile = vi.fn()
const mockAddToQueue = vi.fn()
// INC-2 — controllable so a test can make transcribeRecording bail 'cancelled'.
const mockIsRecordingProcessable = vi.fn((..._args: any[]) => true)
// ADV40-1 (round-42) — the UP-FRONT eligibility gate (before any provider call).
// Default true so the happy paths reach the provider as before; flipped false to
// prove the queue path never invokes the provider for an excluded recording.
const mockIsRecordingEligible = vi.fn((..._args: any[]) => true)
// INC3/INC4 (round-5) — controllable vector store + queue-progress spy.
const mockGetVectorStore = vi.fn((..._args: any[]) => null as any)
const mockUpdateQueueProgress = vi.fn()
// ADV42-1 (round-44) — stable spy for the Gemini analysis provider call so a
// test can assert analyzeTranscriptWithGemini's provider was NEVER reached when
// the recording became ineligible during audio transcription. Default rejects
// (analysis "fails") — the historical behaviour this suite relied on.
const mockGenerateContent = vi.fn(async (..._args: unknown[]) => {
  throw new Error('API rate limit exceeded')
})
const mockGeminiTranscribeCall = vi.fn()
const mockGeminiProbeResult = vi.fn()
const mockGeminiFullResult = vi.fn()
const mockInspectStoredAudio = vi.fn()
const mockPrepareStoredAudioChannels = vi.fn()
const mockCreateQuietAudioSamples = vi.fn()
const mockQuietProbeCheckpoints = new Map<string, unknown>()
// What the mocked Gemini engine yields: null keeps the historical rate-limit
// failure, an Error is thrown, an array is yielded as segments.
const mockGeminiResult = vi.fn((): any[] | Error | null => null)
const mockSmallerRetry = vi.fn()
const mockDiarizationQuality = vi.hoisted(() => ({ override: null as null | ((...args: any[]) => any) }))
vi.mock('../diarization-quality', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../diarization-quality')>()
  return { ...actual, parseAndAssessDiarization: (...args: any[]) =>
    mockDiarizationQuality.override ? mockDiarizationQuality.override(...args) : (actual.parseAndAssessDiarization as any)(...args) }
})
vi.mock('../transcription-completeness-retry', async (importOriginal) => ({
  ...await importOriginal<typeof import('../transcription-completeness-retry')>(),
  retryInSmallerChunks: (...args: any[]) => mockSmallerRetry(...args)
}))
const mockAnalyzeAudioPreflight = vi.fn(async (
  _filePath?: string,
  _durationSeconds?: number | null,
  _sourceChannel?: number
): Promise<any> => ({
  status: 'speech_present' as const,
  durationSeconds: 60,
  silenceSeconds: 5,
  nonSilentSeconds: 55,
  nonSilentRatio: 0.917,
  meanVolumeDb: -24,
  maxVolumeDb: -3,
  silenceThresholdDb: -45,
  minimumSilenceSeconds: 0.25,
  activityIntervals: [{ start: 0, end: 60, duration: 60 }],
  reasonCodes: []
}))
const mockRemoveRecordingFromGraph = vi.fn((_recordingId?: string) => ({
  ok: true,
  recordingId: 'test',
  dryRun: false
}))

// spawnStreaming uses `spawn`, not `execFile`. We create a helper that manufactures
// a fake ChildProcess whose stdout/stderr are minimal EventEmitters so spawnStreaming
// can wire up its data / close listeners correctly.
function makeFakeChildProcess(stdout: string, code: number = 0) {
  const listeners: Record<string, ((...args: any[]) => void)[]> = {}

  function on(event: string, cb: (...args: any[]) => void) {
    if (!listeners[event]) listeners[event] = []
    listeners[event].push(cb)
    return fakeChild
  }

  function emit(event: string, ...args: any[]) {
    (listeners[event] || []).forEach(fn => fn(...args))
  }

  const fakeStdout = {
    on(event: string, cb: (...args: any[]) => void) {
      if (event === 'data') {
        // defer so spawnStreaming can finish wiring listeners
        Promise.resolve().then(() => cb(Buffer.from(stdout)))
      }
      return fakeStdout
    }
  }

  const fakeStderr = {
    setEncoding(_enc: string) { return fakeStderr },
    on(_event: string, _cb: (...args: any[]) => void) { return fakeStderr }
  }

  const fakeChild = { stdout: fakeStdout, stderr: fakeStderr, on }

  // Emit close after data has been delivered
  Promise.resolve().then(() => Promise.resolve()).then(() => emit('close', code))

  return fakeChild
}

function makeQuietSampleFixture(channelCount: number, sourceSha256: string) {
  const channels = Array.from({ length: channelCount }, (_, channelIndex) => ({
    channelIndex,
    windows: [0, 1].map((windowIndex) => {
      const sampleStart = windowIndex * 240000
      const sampleEnd = sampleStart + 240000
      return {
        sourceSha256,
        channelIndex,
        sampleRate: 16000 as const,
        sampleStart,
        sampleEnd,
        windowStart: sampleStart / 16000,
        windowEnd: sampleEnd / 16000,
        rms: 0.01,
        sampleSha256: `${channelIndex}${windowIndex}`.padEnd(64, 'a').slice(0, 64),
        materialize: vi.fn(async () => ({
          clipPath: `fixture-probe-${channelIndex}-${windowIndex}.wav`,
          sampleStart,
          sampleEnd,
          sampleRate: 16000 as const,
          // The materialized SHA hashes the WAV container, not the PCM digest.
          sha256: 'f'.repeat(64)
        }))
      }
    })
  }))
  return { sourceSha256, channels, cleanup: vi.fn(async () => undefined) }
}

let mockConfig = {
  transcription: {
    provider: 'gemini',
    geminiApiKey: 'test-api-key',
    geminiModel: 'gemini-2.0-flash',
    language: 'es',
    autoTranscribe: false,
    localAsrPath: 'G:\\Code\\claude-plugins\\plugins\\mcp-asr',
    localAsrVocabularyFile: 'vocabulary.json',
    localAsrDiarize: true,
    localAsrNumBeams: 5
  }
}

// Mock database
const mockRecordTranscriptionAttempt = vi.hoisted(() => vi.fn())
vi.mock('../transcription-attempts-store', () => ({
  recordTranscriptionAttempt: mockRecordTranscriptionAttempt,
  getTranscriptionAttempts: vi.fn(() => []),
}))

vi.mock('../database', () => ({
  queryAll: vi.fn(() => []),
  saveDatabase: vi.fn(),
  getOwnedPipelineRecordings: vi.fn(() => []),
  getOwnedProcessingRuns: vi.fn(() => new Map()),
  addToQueue: (...args: any[]) => mockAddToQueue(...args),
  getRecordingById: (...args: any[]) => mockGetRecordingById(...args),
  runInTransaction: vi.fn((callback: () => unknown) => callback()),
  updateRecordingDuration: vi.fn(),
  updateRecordingStatus: (...args: any[]) => mockUpdateRecordingStatus(...args),
  updateRecordingTranscriptionStatus: (...args: any[]) => mockUpdateRecordingStatus(...args),
  retireGeneratedContentForNoSpeech: vi.fn(),
  insertTranscript: (...args: any[]) => mockInsertTranscript(...args),
  getQueueItems: (...args: any[]) => mockGetQueueItems(...args),
  updateQueueItem: (...args: any[]) => mockUpdateQueueItem(...args),
  holdQueueItemForEngine: (...args: any[]) => mockHoldQueueItemForEngine(...args),
  updateQueueProgress: (...args: any[]) => mockUpdateQueueProgress(...args),
  getMeetingById: vi.fn(),
  findCandidateMeetingsForRecording: vi.fn(() => []),
  addRecordingMeetingCandidate: vi.fn(),
  linkRecordingToMeeting: vi.fn(),
  updateKnowledgeCaptureTitle: vi.fn(),
  removeFromQueueByRecordingId: vi.fn(),
  cancelPendingTranscriptions: vi.fn(() => 0),
  acquireTranscriptionLock: vi.fn().mockReturnValue(true),
  releaseTranscriptionLock: vi.fn().mockReturnValue(true),
  clearStaleTranscriptionLock: vi.fn(), // Called on startTranscriptionProcessor()
  resetStuckTranscriptions: vi.fn().mockReturnValue({ recordingsReset: 0, queueItemsReset: 0 }), // Called on startTranscriptionProcessor()
  getActiveProcessingRunsForRecording: vi.fn(() => [
    { stage: 'metadata', status: 'completed' },
    { stage: 'schedule-match', status: 'completed' }
  ]),
  enrichRecordingScheduleMetadata: vi.fn(),
  createProcessingRun: vi.fn(({ stage }: { stage: string }) => ({ id: `run-${stage}` })),
  completeProcessingRun: vi.fn(),
  failProcessingRun: vi.fn(),
  run: vi.fn(),
  queryOne: vi.fn(),
  // F16/spec-002 (T2): the inline actionable-detection block gates on this.
  // Default false (not excluded) — this suite doesn't exercise the value
  // gate itself (covered by value-gates.test.ts); keeps the mock's surface in
  // sync with the real module so the new call site doesn't throw.
  isValueExcludedRecording: vi.fn(() => false),
  // RE-1 — the early eligibility gate (right after the analyze await, before
  // insertTranscript) calls this; default true so this suite's happy paths
  // persist as before. Real predicate covered by recording-deletion tests.
  isRecordingProcessable: (...args: any[]) => mockIsRecordingProcessable(...args),
  checkTranscriptIntegrity: (...args: any[]) => mockCheckTranscriptIntegrity(...args)
}))

vi.mock('../transcript-trust', () => ({
  syncTrustVerdicts: (...args: any[]) => mockSyncTrustVerdicts(...args),
  isTranscriptUntrusted: () => false
}))

vi.mock('../transcript-validity-store', () => ({
  previewTranscriptValidity: (...args: any[]) => mockPreviewValidity(...args)
}))

// ADV40-1 (round-42) — transcription.ts gates the provider through the shared
// recording-eligibility boundary. Default eligible; flipped in the ADV40-1 test.
vi.mock('../recording-eligibility', () => ({
  isRecordingEligible: (...args: any[]) => mockIsRecordingEligible(...args),
  isRecordingTranscribable: (id: string, options?: { ignoreValueExclusion?: boolean }) =>
    options?.ignoreValueExclusion ? mockIsRecordingProcessable(id) : mockIsRecordingEligible(id)
}))

// File inspection/state persistence are separate real-boundary suites. These
// legacy orchestration fixtures intentionally use nonexistent mono file paths.
vi.mock('../stored-audio-channels', () => ({
  inspectStoredAudio: (...args: unknown[]) => mockInspectStoredAudio(...args),
  prepareStoredAudioChannels: (...args: unknown[]) => mockPrepareStoredAudioChannels(...args)
}))
vi.mock('../recorded-audio-state', () => ({
  RecordedAudioState: class {
    saveLayout = vi.fn()
    getLayout = vi.fn(() => null)
    getMapping = vi.fn(() => null)
    saveTracks = vi.fn()
    getTracks = vi.fn(() => [])
  }
}))

vi.mock('../audio-preflight', () => ({
  analyzeAudioPreflight: (filePath: string, durationSeconds?: number | null, _shouldContinue?: unknown,
    options?: { sourceChannel?: number }) => mockAnalyzeAudioPreflight(filePath, durationSeconds, options?.sourceChannel)
}))

// The stored audio profile the gate reads before any provider call. Default
// null ("no profile"), which falls through to the ffmpeg preflight as before.
// The trust check run on a fresh transcript before the analysis call. Default
// ok, so the happy paths analyse as before.
const mockCheckTranscriptIntegrity = vi.fn((..._args: unknown[]): any => ({ status: 'ok', issues: [] }))
const mockSyncTrustVerdicts = vi.fn((..._args: unknown[]) => ({ cleared: 0, withdrawn: 0 }))
const mockPreviewValidity = vi.fn((..._args: unknown[]): { status: string; reasons: Array<{ code: string }> } | null => ({
  status: 'valid',
  reasons: []
}))
const mockAudioProfileForTranscription = vi.fn(async (..._args: unknown[]): Promise<any> => null)
vi.mock('../audio-profile-store', () => ({
  audioProfileForTranscription: (...args: unknown[]) => mockAudioProfileForTranscription(...args)
}))

vi.mock('../knowledge-graph-service', () => ({
  removeRecordingFromGraph: (...args: [string]) => mockRemoveRecordingFromGraph(...args)
}))

// Mock electron
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  ipcMain: { handle: vi.fn() }
}))

// Mock config. These tests follow one engine attempt; the engine chain (retries and
// fallbacks) has its own tests, so each config here runs a single attempt unless it says otherwise.
vi.mock('../config', () => ({
  getConfig: vi.fn(() => {
    const transcription = mockConfig.transcription as Record<string, unknown>
    if (!('engineFallbackEnabled' in transcription)) {
      Object.assign(transcription, { engineFallbackEnabled: false, engineRetries: { transient: 0, quota: 0, unknown: 0 } })
    }
    return mockConfig
  }),
  // transcribeWithGemini builds the engine with this as its fallback model.
  // Without it the Gemini path threw at construction, before the engine's
  // transcribe() ran, so no test here could observe the provider being reached.
  CURRENT_GEMINI_CHAT_MODEL: 'gemini-chat-test'
}))

// Mock google generative AI - make it fail
// Used by analyzeTranscriptWithGemini and detectActionables which still call the SDK directly.
vi.mock('@google/generative-ai', () => ({
  GoogleGenerativeAI: vi.fn(() => ({
    getGenerativeModel: vi.fn(() => ({
      generateContent: (...args: any[]) => mockGenerateContent(...args)
    }))
  }))
}))

// Use the real proof classifier and errors, with a deterministic Gemini engine
// and bounded audio sampler so orchestration tests never call a provider.
vi.mock('@hidock/transcription', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hidock/transcription')>()
  class ProbeInconclusiveError extends Error {
    readonly automaticRetryAllowed = false
  }
  class NoSpeechDetectedError extends Error {
    constructor(message = 'No intelligible speech was detected in the recording',
      readonly probeNoWordsProof?: any) {
      super(message)
      this.name = 'NoSpeechDetectedError'
    }
  }
  const probeContextIdentity = (context: any) => JSON.stringify(context)
  const createValidatedNoWordsProof = (context: any, schema: string) => ({
    kind: 'validated-provider-no-words',
    provider: String(context.provider).trim().toLowerCase(),
    model: context.model,
    schema,
    contextIdentity: probeContextIdentity(context)
  })
  const classifyProbeProviderResult = (input: readonly unknown[] | string, error: unknown, context: any) => {
    const proof = (error as any)?.probeNoWordsProof
    if (error && proof?.provider === context.provider.trim().toLowerCase() && proof.model === context.model &&
        proof.contextIdentity === probeContextIdentity(context) &&
        (input === '' || (Array.isArray(input) && input.length === 0))) return { kind: 'valid-no-words', proof }
    if (error) throw new ProbeInconclusiveError('Provider probe failed', { cause: error })
    if (typeof input === 'string' && /[\p{L}\p{N}]/u.test(input)) return { kind: 'words' }
    throw new ProbeInconclusiveError('Provider probe was empty or malformed')
  }
  const mockGeminiTranscribe = async function* (_audio: unknown, options?: any) {
    mockGeminiTranscribeCall(options?.shouldGenerate, options)
    if (options?.probeContext) {
      const response = await mockGeminiProbeResult(options)
      if (response instanceof Error) throw response
      if (response?.kind === 'valid-no-words') {
        throw new NoSpeechDetectedError('Fixture validated provider no-words response',
          createValidatedNoWordsProof(options.probeContext,
            response.schema ?? 'gemini-interactions-transcript-v1'))
      }
      if (response?.kind === 'words') {
        yield { speaker: 'Speaker 1', startTime: 0, endTime: 2, text: response.text ?? 'sample words' }
        return
      }
      if (response?.kind === 'empty') throw new NoSpeechDetectedError('Fixture generic empty response')
      throw new Error('Fixture provider timeout')
    }
    // Tests that script the yielded segments set mockGeminiResult; the rest use the full-source fixture.
    const result = mockGeminiResult()
    if (result instanceof Error) throw result
    if (result) {
      for (const segment of result) yield segment
      return
    }
    const response = await mockGeminiFullResult(options)
    if (response instanceof Error) throw response
    if (!response || typeof response.text !== 'string') throw new Error('Fixture full-source provider failure')
    yield { speaker: 'Speaker 1', startTime: 0, endTime: 10, text: response.text }
  }
  function GeminiEngine(_options: { apiKey: string; model?: string; language?: string }) {
    return {
      isAvailable: async () => true,
      isStreaming: false,
      isLocal: false,
      transcribe: mockGeminiTranscribe
    }
  }
  return { ...actual, GeminiEngine, ProbeInconclusiveError, NoSpeechDetectedError,
    classifyProbeProviderResult, createValidatedNoWordsProof, probeContextIdentity }
})

vi.mock('../quiet-audio-samples', () => ({
  createQuietAudioSamples: (...args: unknown[]) => mockCreateQuietAudioSamples(...args)
}))

// Mock fs - simple approach that works in jsdom environment
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    existsSync: vi.fn(() => true),
    readFile: vi.fn((_path: string, cb: (err: null, data: Buffer) => void) => {
      cb(null, Buffer.from('fake audio data'))
    })
  }
})

// Mock vector store
vi.mock('../vector-store', () => ({
  getVectorStore: (...args: any[]) => mockGetVectorStore(...args)
}))

// The indexing stage asks which embeddings provider is active, only to label the
// run. Unmocked, that is the real brain router probing Ollama and the Model Host
// over the network: on 26-nov the probe never returned, the vibevoice run never
// finished, its "processing" flag leaked into the next tests, and the no-key test
// saw a busy queue and failed. The vector store is mocked, so nothing here needs
// a real provider.
vi.mock('../embeddings', () => ({
  getEmbeddingsService: () => ({
    activeProviderId: async () => null,
    generateEmbeddings: async (texts: string[]) => texts.map(() => null)
  })
}))

vi.mock('child_process', () => ({
  execFile: (...args: any[]) => mockExecFile(...args),
  // spawnStreaming calls spawn() — delegate to mockExecFile so tests can intercept
  spawn: (...args: any[]) => mockExecFile(...args)
}))

describe('Transcription Service', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockInsertTranscript.mockReset()
    mockGeminiResult.mockReset().mockReturnValue(null)
    mockSmallerRetry.mockReset()
    mockDiarizationQuality.override = null
    // clearAllMocks keeps mockReturnValue impls, so re-assert the defaults so an
    // INC-2/INC3 test that flips them cannot leak into others.
    mockInsertTranscript.mockReset()
    mockGeminiTranscribeCall.mockReset()
    mockQuietProbeCheckpoints.clear()
    mockGeminiProbeResult.mockReset().mockResolvedValue({ kind: 'valid-no-words' })
    mockGeminiFullResult.mockReset().mockRejectedValue(new Error('API rate limit exceeded'))
    mockInspectStoredAudio.mockReset().mockResolvedValue({
      container: 'wav', codec: 'pcm_s16le', channels: 1, sampleRate: 16000,
      durationSeconds: 60, durationSource: 'decoded-frames', originalSha256: 'a'.repeat(64)
    })
    mockPrepareStoredAudioChannels.mockReset().mockRejectedValue(new Error('Unexpected channel preparation in mono fixture'))
    mockCreateQuietAudioSamples.mockReset().mockImplementation(async ({ layout }: any) =>
      makeQuietSampleFixture(layout.channels, layout.originalSha256))
    mockIsRecordingProcessable.mockReturnValue(true)
    mockIsRecordingEligible.mockReturnValue(true)
    mockGenerateContent.mockRejectedValue(new Error('API rate limit exceeded'))
    mockGetVectorStore.mockReturnValue(null as any)
    mockAddToQueue.mockReturnValue('queue-auto')
    mockAudioProfileForTranscription.mockResolvedValue(null)
    mockCheckTranscriptIntegrity.mockReturnValue({ status: 'ok', issues: [] })
    mockAnalyzeAudioPreflight.mockResolvedValue({
      status: 'speech_present',
      durationSeconds: 60,
      silenceSeconds: 5,
      nonSilentSeconds: 55,
      nonSilentRatio: 0.917,
      meanVolumeDb: -24,
      maxVolumeDb: -3,
      silenceThresholdDb: -45,
      minimumSilenceSeconds: 0.25,
      activityIntervals: [{ start: 0, end: 60, duration: 60 }],
      reasonCodes: []
    })
    mockConfig = {
      transcription: {
        provider: 'gemini',
        geminiApiKey: 'test-api-key',
        geminiModel: 'gemini-2.0-flash',
        language: 'es',
        autoTranscribe: false,
        localAsrPath: 'G:\\Code\\claude-plugins\\plugins\\mcp-asr',
        localAsrVocabularyFile: 'vocabulary.json',
        localAsrDiarize: true,
        localAsrNumBeams: 5
      }
    }
  })

  describe('BUG-TX-001: recordings.status stuck at transcribing after failure', () => {
    it('CHANGE-2026-08-14-001 — cough-only audio terminates before every provider and downstream stage', async () => {
      const queueItem = {
        id: 'queue-no-speech',
        recording_id: 'rec-no-speech',
        filename: '2026Aug14-170410-Rec73.wav',
        status: 'pending',
        attempts: 0
      }
      mockGetQueueItems.mockImplementation((status?: string) => status === 'pending' ? [queueItem] : [])
      mockGetRecordingById.mockReturnValue({
        id: 'rec-no-speech',
        filename: queueItem.filename,
        file_path: 'F:\\HiDock-Next-Audios\\2026Aug14-170410-Rec73.wav',
        duration_seconds: 174.8535,
        date_recorded: '2026-08-14T17:04:10.000Z',
        status: 'none'
      })
      mockAnalyzeAudioPreflight.mockResolvedValue({
        status: 'no_speech',
        durationSeconds: 174.854,
        silenceSeconds: 173.384,
        nonSilentSeconds: 1.47,
        nonSilentRatio: 0.008,
        meanVolumeDb: -44.6,
        maxVolumeDb: -5.7,
        silenceThresholdDb: -45,
        minimumSilenceSeconds: 0.25,
        activityIntervals: [{ start: 0.7, end: 1.5, duration: 0.8 }],
        reasonCodes: ['insufficient_sustained_audio_activity']
      })

      const database = await import('../database')
      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')
      startTranscriptionProcessor()
      try {
        await vi.waitFor(() => {
          expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-no-speech', 'completed')
        })
      } finally {
        stopTranscriptionProcessor()
      }

      expect(mockGeminiTranscribeCall).toHaveBeenCalledTimes(2)
      expect(mockGenerateContent).not.toHaveBeenCalled()
      expect(mockExecFile).not.toHaveBeenCalled()
      expect(mockInsertTranscript).not.toHaveBeenCalled()
      expect(mockUpdateRecordingStatus).toHaveBeenCalledWith('rec-no-speech', 'no_speech')
      expect(vi.mocked(database.retireGeneratedContentForNoSpeech)).toHaveBeenCalledWith('rec-no-speech')
      expect(mockRemoveRecordingFromGraph).toHaveBeenCalledWith('rec-no-speech')
      expect(vi.mocked(database.createProcessingRun)).toHaveBeenCalledTimes(2)
      expect(vi.mocked(database.createProcessingRun)).toHaveBeenCalledWith(
        expect.objectContaining({ stage: 'vad', tool: 'ffmpeg-silencedetect', execution: 'local' })
      )
    })

    it('allows explicit re-transcription to retire an existing AI-garbage transcript after local no-speech proof', async () => {
      const queueItem = {
        id: 'queue-correct-bad-ai',
        recording_id: 'rec-bad-ai',
        filename: '2026Aug14-170410-Rec73.wav',
        status: 'pending',
        attempts: 0,
        // The queue row carries the explicit owner request.
        provider: 'gemini', owner_requested: true
      }
      mockGetQueueItems.mockImplementation((status?: string) => status === 'pending' ? [queueItem] : [])
      mockGetRecordingById.mockReturnValue({
        id: 'rec-bad-ai',
        filename: queueItem.filename,
        file_path: 'F:\\HiDock-Next-Audios\\2026Aug14-170410-Rec73.wav',
        duration_seconds: 174.8535,
        date_recorded: '2026-08-14T17:04:10.000Z',
        status: 'complete'
      })
      // The previous AI transcript marked the capture garbage, so the normal
      // surfacing/automatic-processing boundary rejects it. It remains a live,
      // non-personal recording that the user may explicitly correct.
      mockIsRecordingEligible.mockReturnValue(false)
      mockIsRecordingProcessable.mockReturnValue(true)
      mockAnalyzeAudioPreflight.mockResolvedValue({
        status: 'no_speech',
        durationSeconds: 174.854,
        silenceSeconds: 172.428,
        nonSilentSeconds: 2.426,
        nonSilentRatio: 0.0139,
        meanVolumeDb: -44.6,
        maxVolumeDb: -5.7,
        silenceThresholdDb: -45,
        minimumSilenceSeconds: 0.25,
        activityIntervals: [{ start: 0.6, end: 1.7, duration: 1.1 }],
        reasonCodes: ['insufficient_sustained_audio_activity']
      })

      const database = await import('../database')
      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')
      startTranscriptionProcessor()
      try {
        await vi.waitFor(() => {
          expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-correct-bad-ai', 'completed')
        })
      } finally {
        stopTranscriptionProcessor()
      }

      expect(mockAnalyzeAudioPreflight).toHaveBeenCalled()
      expect(vi.mocked(database.retireGeneratedContentForNoSpeech)).toHaveBeenCalledWith('rec-bad-ai')
      expect(mockGeminiTranscribeCall).toHaveBeenCalledTimes(2)
      expect(mockGenerateContent).not.toHaveBeenCalled()
      expect(mockInsertTranscript).not.toHaveBeenCalled()
      expect(mockUpdateRecordingStatus).toHaveBeenCalledWith('rec-bad-ai', 'no_speech')
    })

    it('should update recordings.status to failed when transcription fails', { timeout: 20000 }, async () => {
      const mockQueueItem = {
        id: 'queue-1',
        recording_id: 'rec-123',
        filename: 'test.wav',
        status: 'pending',
        attempts: 0
      }
      mockGetQueueItems.mockReturnValue([mockQueueItem])
      mockGetRecordingById.mockReturnValue({
        id: 'rec-123',
        filename: 'test.wav',
        file_path: '/recordings/test.wav',
        status: 'complete'
      })

      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')

      startTranscriptionProcessor()
      try {
        // processQueue's failure path only reaches its catch block after a
        // first-time dynamic import (./activity-log) whose latency is unbounded
        // under full-suite CPU contention — a fixed sleep flakes here, so wait
        // on the observable catch-block effects instead.
        await vi.waitFor(() => {
          // The key assertion: when transcription fails, the recording status
          // must be updated to indicate failure so the UI stops showing "In Progress"
          // After the fix, we expect:
          // 1. updateRecordingTranscriptionStatus(rec-123, 'processing') - before attempt
          // 2. updateRecordingTranscriptionStatus(rec-123, 'error') - after failure
          // Even if the exact flow varies due to mocking, the FAILURE status call must exist
          const hasFailureCall = mockUpdateRecordingStatus.mock.calls.some(
            (call: any[]) => call[0] === 'rec-123' && call[1] === 'error'
          )

          // Also verify the queue item was marked as failed
          const hasQueueFailure = mockUpdateQueueItem.mock.calls.some(
            (call: any[]) => call[0] === 'queue-1' && call[1] === 'failed'
          )

          expect(hasQueueFailure).toBe(true)
          expect(hasFailureCall).toBe(true)
        }, { timeout: 15000, interval: 25 })
      } finally {
        stopTranscriptionProcessor()
      }
    })

    it('checks every fallback after rate limiting and holds the recording if none can take it', { timeout: 20000 }, async () => {
      Object.assign(mockConfig.transcription, { engineFallbackEnabled: true, engineRetries: { transient: 0, quota: 0, unknown: 0 },
        modelHostUrl: '', localAsrPath: '' })
      mockGetQueueItems.mockReturnValue([{ id: 'queue-2', recording_id: 'rec-123', filename: 'test.wav', status: 'pending', attempts: 0 }])
      mockGetRecordingById.mockReturnValue({ id: 'rec-123', filename: 'test.wav', file_path: '/recordings/test.wav', status: 'complete' })
      const { startTranscriptionProcessor, stopTranscriptionProcessor, resetEngineWait } = await import('../transcription')
      startTranscriptionProcessor()
      try {
        await vi.waitFor(() => {
          expect(mockHoldQueueItemForEngine).toHaveBeenCalledWith('queue-2', expect.stringContaining('Waiting for a transcription engine'))
        }, { timeout: 15000, interval: 25 })
        expect(mockRecordTranscriptionAttempt.mock.calls.map((call: any[]) => [call[0], call[1], call[2].engine, call[2].outcome])).toEqual([
          ['rec-123', 'queue-2', 'configured:gemini', 'failed'],
          ['rec-123', 'queue-2', 'remote:moondream/parakeet-ultra', 'skipped-unavailable'],
          ['rec-123', 'queue-2', 'remote:Qwen/Qwen3-ASR-1.7B', 'skipped-unavailable'],
          ['rec-123', 'queue-2', 'local:nvidia/parakeet-tdt-0.6b-v3', 'skipped-unavailable'],
          ['rec-123', 'queue-2', 'local:cpu', 'skipped-unavailable'],
        ])
        expect(mockRecordTranscriptionAttempt.mock.calls[1][2].message).toBe('No Model Host is paired')
      } finally {
        stopTranscriptionProcessor()
        resetEngineWait()
      }
    })

    it.each(['gemini', 'local-asr'])(
      'an unavailable configured %s engine does not bypass the fallback chain',
      { timeout: 20000 },
      async (provider) => {
        Object.assign(mockConfig.transcription, {
          provider,
          geminiApiKey: '',
          localAsrPath: '',
          transcriptionExecution: 'remote',
          engineFallbackEnabled: true,
          engineRetries: { transient: 0, quota: 0, unknown: 0 },
          modelHostUrl: '',
          modelHostToken: ''
        })
        const item = {
          id: `queue-unavailable-${provider}`, recording_id: 'rec-123',
          filename: 'test.wav', status: 'pending', attempts: 0
        }
        mockGetQueueItems.mockImplementation((status?: string) => status === 'pending' ? [item] : [])
        mockGetRecordingById.mockReturnValue({
          id: 'rec-123', filename: 'test.wav', file_path: '/recordings/test.wav', status: 'complete'
        })
        const { startTranscriptionProcessor, stopTranscriptionProcessor, resetEngineWait } = await import('../transcription')
        startTranscriptionProcessor()
        try {
          // Since 27-nov-2026 a recording no engine can take waits for one instead of failing.
          await vi.waitFor(() => {
            expect(mockHoldQueueItemForEngine.mock.calls.some((call) => call[0] === item.id)).toBe(true)
          }, { timeout: 15000, interval: 25 })
          expect(mockUpdateQueueItem.mock.calls.some((call) => call[0] === item.id && call[1] === 'failed')).toBe(false)
          // No provider is available in this isolated fixture. Every candidate
          // must still receive an availability decision recorded by the chain.
          expect(mockRecordTranscriptionAttempt.mock.calls.map((call) => call[2].engine)).toEqual([
            `configured:${provider}`, 'remote:moondream/parakeet-ultra', 'remote:Qwen/Qwen3-ASR-1.7B',
            'local:nvidia/parakeet-tdt-0.6b-v3', 'local:cpu'
          ])
          expect(mockRecordTranscriptionAttempt.mock.calls[1][2].message).toBe('No Model Host is paired')
          expect(mockGeminiTranscribeCall).not.toHaveBeenCalled()
          expect(mockExecFile).not.toHaveBeenCalled()
        } finally {
          stopTranscriptionProcessor()
          resetEngineWait()
        }
      }
    )

    it('waits instead of failing when no engine can take the recording, and does not call Gemini again with a refused key', { timeout: 20000 }, async () => {
      // 27-nov-2026: Gemini answered 402 (prepaid credits depleted) and no Model Host was usable.
      // Five recordings failed with automatic retry disabled; they should have waited.
      Object.assign(mockConfig.transcription, { engineFallbackEnabled: true, engineRetries: { transient: 0, quota: 0, unknown: 0 },
        modelHostUrl: '', localAsrPath: '' })
      mockGeminiResult.mockReturnValue(new Error('{"error":{"code":402,"message":"Your prepayment credits are depleted.","status":"RESOURCE_EXHAUSTED"}}'))
      const rows = [
        { id: 'queue-w1', recording_id: 'rec-123', filename: 'test.wav', status: 'pending', attempts: 0, retry_count: 0 },
        { id: 'queue-w2', recording_id: 'rec-456', filename: 'other.wav', status: 'pending', attempts: 0, retry_count: 0 },
      ]
      mockGetQueueItems.mockImplementation((status?: string) => (status === 'pending' ? rows.filter((r) => r.status === 'pending') : []))
      mockUpdateQueueItem.mockImplementation((id: string, status: string) => { const row = rows.find((r) => r.id === id); if (row) row.status = status })
      mockHoldQueueItemForEngine.mockImplementation((id: string) => { const row = rows.find((r) => r.id === id); if (row) row.status = 'pending' })
      mockGetRecordingById.mockImplementation((id: string) => ({ id, filename: `${id}.wav`, file_path: `/recordings/${id}.wav`, status: 'complete' }))
      const { processQueueManually, getQueueState, resetEngineWait } = await import('../transcription')
      try {
        await processQueueManually()
        expect(mockUpdateQueueItem.mock.calls.some((call: any[]) => call[1] === 'failed')).toBe(false)
        expect(mockHoldQueueItemForEngine).toHaveBeenCalledWith('queue-w1', expect.stringContaining('Waiting for a transcription engine'))
        expect(mockHoldQueueItemForEngine.mock.calls[0][1]).toContain('prepayment credits are depleted')
        // The second recording is not started: it would find the same engines missing.
        expect(mockUpdateQueueItem.mock.calls.some((call: any[]) => call[0] === 'queue-w2' && call[1] === 'processing')).toBe(false)
        expect(getQueueState()).toMatchObject({ pauseReason: 'no_engine_available' })
        expect(getQueueState().pauseDetail).toContain('configured:gemini')
        const geminiCalls = mockGeminiTranscribeCall.mock.calls.length
        // An explicit run looks at the engines again, but the refused key is skipped: no second Gemini call.
        await processQueueManually()
        expect(mockGeminiTranscribeCall.mock.calls.length).toBe(geminiCalls)
        expect(mockRecordTranscriptionAttempt.mock.calls.findLast(call => call[2].engine === 'configured:gemini')?.[2])
          .toMatchObject({ engine: 'configured:gemini', outcome: 'skipped-unavailable' })
        expect(mockUpdateQueueItem.mock.calls.some((call: any[]) => call[1] === 'failed')).toBe(false)
      } finally {
        mockGetQueueItems.mockReset()
        mockUpdateQueueItem.mockReset()
        mockGetRecordingById.mockReset()
        mockGetQueueItems.mockReturnValue([])
        // Leave no wait and no refused key behind for the next test.
        resetEngineWait()
      }
    })

    it('lets a row that named its engine fail as before, so it does not hold the queue (Kiro review)', { timeout: 20000 }, async () => {
      Object.assign(mockConfig.transcription, { engineFallbackEnabled: true, engineRetries: { transient: 0, quota: 0, unknown: 0 }, modelHostUrl: '' })
      const rows = [{ id: 'queue-r1', recording_id: 'rec-123', filename: 'test.wav', status: 'pending', attempts: 0, retry_count: 0, provider: 'remote-worker' }]
      mockGetQueueItems.mockImplementation((status?: string) => (status === 'pending' ? rows.filter((r) => r.status === 'pending') : []))
      mockUpdateQueueItem.mockImplementation((id: string, status: string) => { const row = rows.find((r) => r.id === id); if (row) row.status = status })
      mockGetRecordingById.mockImplementation((id: string) => ({ id, filename: `${id}.wav`, file_path: `/recordings/${id}.wav`, status: 'complete' }))
      const { processQueueManually, getQueueState, resetEngineWait } = await import('../transcription')
      try {
        await processQueueManually()
        expect(mockHoldQueueItemForEngine).not.toHaveBeenCalled()
        expect(mockUpdateQueueItem.mock.calls.some((call: any[]) => call[0] === 'queue-r1' && call[1] === 'failed')).toBe(true)
        expect(getQueueState().pauseReason).not.toBe('no_engine_available')
      } finally {
        mockGetQueueItems.mockReset().mockReturnValue([])
        mockUpdateQueueItem.mockReset()
        mockGetRecordingById.mockReset()
        resetEngineWait()
      }
    })

    it('puts a row that failed only for lack of an engine back to waiting, retries untouched', { timeout: 20000 }, async () => {
      const failed = { id: 'queue-old', recording_id: 'rec-123', filename: 'test.wav', status: 'failed', attempts: 1, retry_count: 0,
        completed_at: new Date(Date.now() - 3600_000).toISOString().replace('T', ' ').slice(0, 19), error_message: 'No transcription engine succeeded: configured:gemini #1 failed (credentials); ' +
          'remote:moondream/parakeet-ultra #1 failed (unavailable); remote:Qwen/Qwen3-ASR-1.7B #1 failed (unavailable). ' +
          'Last error: The worker has not advertised the selected ASR engine; automatic retry disabled' }
      mockGetQueueItems.mockImplementation((status?: string) => (status === 'failed' ? [failed] : []))
      const { processQueueManually } = await import('../transcription')
      try {
        await processQueueManually()
        expect(mockHoldQueueItemForEngine).toHaveBeenCalledWith('queue-old', 'Waiting for a transcription engine')
        expect(mockUpdateQueueItem.mock.calls.some((call: any[]) => call[0] === 'queue-old' && call[1] === 'pending')).toBe(false)
      } finally {
        mockGetQueueItems.mockReset().mockReturnValue([])
      }
    })

    it('a recording excluded between engine attempts ends cancelled, not failed', { timeout: 20000 }, async () => {
      // Gemini fails; while it does, the recording is marked personal. The chain
      // must stop before the next engine and report a cancellation (review of #182).
      Object.assign(mockConfig.transcription, { engineFallbackEnabled: true, engineRetries: { transient: 0, quota: 0, unknown: 0 }, modelHostUrl: '' })
      mockGeminiTranscribeCall.mockImplementation(() => { mockIsRecordingEligible.mockReturnValue(false) })
      mockGetQueueItems.mockReturnValue([{ id: 'queue-3', recording_id: 'rec-123', filename: 'test.wav', status: 'pending', attempts: 0 }])
      mockGetRecordingById.mockReturnValue({ id: 'rec-123', filename: 'test.wav', file_path: '/recordings/test.wav', status: 'complete' })
      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')
      startTranscriptionProcessor()
      try {
        await vi.waitFor(() => {
          expect(mockUpdateQueueItem.mock.calls.some((call: any[]) => call[0] === 'queue-3' && call[1] === 'cancelled')).toBe(true)
        }, { timeout: 15000, interval: 25 })
        expect(mockUpdateQueueItem.mock.calls.some((call: any[]) => call[0] === 'queue-3' && call[1] === 'failed')).toBe(false)
        expect(mockRecordTranscriptionAttempt.mock.calls.map((call: any[]) => [call[2].engine, call[2].outcome]))
          .toEqual([['configured:gemini', 'failed']])
      } finally {
        mockGeminiTranscribeCall.mockReset()
        stopTranscriptionProcessor()
      }
    })
  })

  // Recordings under DURATION_GARBAGE_MAX_SECONDS are rated garbage by the value
  // gate, so paying a transcriber for them first is waste. The length comes
  // from the file's own bytes (readAudioDuration), never from duration_seconds,
  // so these fixtures are real MPEG files on disk. The fs mock above spreads the
  // real module, so statSync/openSync read them for real.
  describe('short clips skip the transcriber', () => {
    let clipDir: string

    beforeAll(() => {
      clipDir = mkdtempSync(joinPath(tmpdir(), 'hidock-short-clip-'))
    })

    afterAll(() => {
      rmSync(clipDir, { recursive: true, force: true })
    })

    /** MPEG-2 Layer III, 64 kbps, 16 kHz: a 4-byte header every 288 bytes =
     *  8000 bytes per second, the device's own format. */
    function writeMpegClip(name: string, seconds: number): string {
      // Keep the mocked decoded length aligned with the long retry fixtures.
      if (seconds > 60) mockInspectStoredAudio.mockResolvedValue({
        channels: 1, durationSeconds: seconds, durationSource: 'decoded-frames', originalSha256: 'a'.repeat(64)
      })
      const frameBytes = 288
      const frames = Math.round((seconds * 8000) / frameBytes)
      const out = Buffer.alloc(frames * frameBytes)
      for (let i = 0; i < frames; i++) Buffer.from([0xff, 0xf3, 0x88, 0xc4]).copy(out, i * frameBytes)
      const path = joinPath(clipDir, name)
      writeFileSync(path, out)
      return path
    }

    function queueOne(recordingId: string, filePath: string, provider?: string, ownerRequested = false): void {
      const queueItem = {
        id: `queue-${recordingId}`,
        recording_id: recordingId,
        filename: `${recordingId}.wav`,
        status: 'pending',
        attempts: 0,
        owner_requested: ownerRequested || !!provider,
        ...(provider ? { provider } : {})
      }
      mockGetQueueItems.mockImplementation((status?: string) => status === 'pending' ? [queueItem] : [])
      mockGetRecordingById.mockReturnValue({
        id: recordingId,
        filename: queueItem.filename,
        file_path: filePath,
        // Deliberately wrong: a transcript-derived estimate must not decide.
        duration_seconds: 600,
        date_recorded: '2026-09-22T10:00:00.000Z',
        status: 'none'
      })
    }

    async function runQueueUntil(assertion: () => void): Promise<void> {
      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')
      startTranscriptionProcessor()
      try {
        await vi.waitFor(assertion, { timeout: 15000, interval: 25 })
      } finally {
        stopTranscriptionProcessor()
      }
    }

    it('ends a 5-second clip as no_speech with the too-short reason, without calling the transcriber', async () => {
      queueOne('rec-short', writeMpegClip('short.wav', 5))
      const database = await import('../database')

      await runQueueUntil(() => {
        expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-short', 'completed')
      })

      expect(mockAnalyzeAudioPreflight).not.toHaveBeenCalled()
      expect(mockGeminiTranscribeCall).not.toHaveBeenCalled()
      expect(mockGenerateContent).not.toHaveBeenCalled()
      expect(mockInsertTranscript).not.toHaveBeenCalled()
      expect(mockUpdateRecordingStatus).toHaveBeenCalledWith('rec-short', 'no_speech')
      expect(vi.mocked(database.retireGeneratedContentForNoSpeech)).toHaveBeenCalledWith('rec-short')
      expect(vi.mocked(database.createProcessingRun)).toHaveBeenCalledWith(
        expect.objectContaining({ recordingId: 'rec-short', stage: 'vad', tool: 'audio-duration', execution: 'local' })
      )
      const completion = vi.mocked(database.completeProcessingRun).mock.calls.find(([id]) => id === 'run-vad')
      expect(completion?.[1]).toMatchObject({
        qualityStatus: 'no_speech',
        quality: {
          status: 'no_speech',
          reasonCodes: ['recording_too_short'],
          // 139 whole frames = 40,032 bytes = 5.004 s.
          durationSeconds: expect.closeTo(5, 1),
          minimumDurationSeconds: 10
        }
      })
    })

    it('completes null recordings automatically before ASR and preserves historical content', async () => {
      queueOne('rec-clicks', writeMpegClip('clicks.wav', 600))
      const database = await import('../database')
      mockInspectStoredAudio.mockImplementationOnce(async (_path, options) => {
        options.checkNullAudio.report({ category: 'noise', duration: 600 })
        return { channels: 1, durationSeconds: 600, originalSha256: 'd'.repeat(64) }
      })
      await runQueueUntil(() => {
        expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-clicks', 'completed')
      })
      expect(mockUpdateRecordingStatus).toHaveBeenCalledWith('rec-clicks', 'no_speech')
      expect(mockAnalyzeAudioPreflight).not.toHaveBeenCalled()
      expect(mockCreateQuietAudioSamples).not.toHaveBeenCalled()
      expect(mockGeminiTranscribeCall).not.toHaveBeenCalled()
      expect(mockGenerateContent).not.toHaveBeenCalled()
      expect(mockInsertTranscript).not.toHaveBeenCalled()
      expect(database.retireGeneratedContentForNoSpeech).not.toHaveBeenCalled()
      expect(database.completeProcessingRun).toHaveBeenCalledWith('run-vad', expect.objectContaining({
        qualityStatus: 'no_speech', quality: expect.objectContaining({ reasonCodes: ['audio_noise'] })
      }))
    })

    it.each([
      { lane: 'automatic', category: 'silent', status: 'completed' },
      { lane: 'owner retry', category: 'silent', status: 'completed', ownerRequested: true },
      { lane: 'provider override', category: 'silent', status: 'completed', provider: 'gemini' },
      { lane: 'automatic', category: 'quiet-floor', status: 'failed' },
      { lane: 'owner retry', category: 'quiet-floor', status: 'failed', ownerRequested: true },
      { lane: 'provider override', category: 'quiet-floor', status: 'failed', provider: 'gemini' }
    ])('handles stereo $category before external ASR during $lane', async ({ category, status, ownerRequested, provider }) => {
      queueOne('rec-stereo-floor', writeMpegClip('stereo-floor.wav', 25), provider, ownerRequested)
      mockInspectStoredAudio.mockImplementationOnce(async (_path, options) => {
        options.checkNullAudio.report({ category, duration: 24.588 })
        return { container: 'mp3', channels: 2, durationSeconds: 24.59, originalSha256: 'd'.repeat(64) }
      })
      const database = await import('../database')

      await runQueueUntil(() => {
        if (status === 'completed') expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-stereo-floor', status)
        else expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-stereo-floor', status,
          expect.stringMatching(/quiet stationary audio floor.*automatic retry disabled/s))
      })

      const silent = category === 'silent'
      expect(mockUpdateRecordingStatus).toHaveBeenCalledWith('rec-stereo-floor', silent ? 'no_speech' : 'error')
      expect(mockAnalyzeAudioPreflight).not.toHaveBeenCalled()
      expect(mockCreateQuietAudioSamples).not.toHaveBeenCalled()
      expect(mockGeminiTranscribeCall).not.toHaveBeenCalled()
      expect(mockGenerateContent).not.toHaveBeenCalled()
      expect(mockInsertTranscript).not.toHaveBeenCalled()
      expect(database.retireGeneratedContentForNoSpeech).not.toHaveBeenCalled()
      expect(database.completeProcessingRun).toHaveBeenCalledWith('run-vad', expect.objectContaining({
        qualityStatus: silent ? 'no_speech' : 'inconclusive',
        quality: expect.objectContaining({ reasonCodes: [silent ? 'audio_silent' : 'audio_quiet_floor'] })
      }))
    })


    it.each(['empty', 'words'])('tries only local speech checks after an external hold, with local %s', async kind => {
      queueOne('rec-local-floor', writeMpegClip('local-floor.wav', 25))
      Object.assign(mockConfig.transcription, {
        recordedAudioChannelMode: 'mixed',
        engineFallbackEnabled: true,
        engineChain: ['configured', 'remote:moondream/parakeet-ultra', 'local:cpu'],
        modelHostUrl: 'https://unused.invalid',
        modelHostToken: 'unused-test-token'
      })
      mockInspectStoredAudio.mockImplementation(async (_path, options) => {
        options.checkNullAudio.report({ category: 'quiet-floor', duration: 24.588 })
        return { container: 'mp3', channels: 2, durationSeconds: 24.59, originalSha256: 'd'.repeat(64) }
      })
      mockAnalyzeAudioPreflight.mockResolvedValue({
        status: 'no_speech', durationSeconds: 24.59, silenceSeconds: 24.59, nonSilentSeconds: 0,
        nonSilentRatio: 0, meanVolumeDb: -67, maxVolumeDb: -50, silenceThresholdDb: -45,
        minimumSilenceSeconds: 0.25, activityIntervals: [], reasonCodes: ['audio_silent']
      })
      mockExecFile.mockImplementation(() => makeFakeChildProcess(JSON.stringify({
        text: kind === 'empty' ? '' : 'Palabras sin corroborar',
        segments: [],
        language: 'es'
      })))
      const fetch = vi.fn().mockRejectedValue(new Error('External request attempted for a quiet audio floor'))
      vi.stubGlobal('fetch', fetch)
      try {
        await runQueueUntil(() => {
          if (kind === 'empty') expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-local-floor', 'completed')
          else expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-local-floor', 'failed',
            expect.stringMatching(/local speech checks could not resolve.*automatic retry disabled/s))
        })
        expect(mockRecordTranscriptionAttempt.mock.calls.map(call => [call[2].engine, call[2].outcome])).toEqual([
          ['configured:gemini', 'failed'],
          ['remote:moondream/parakeet-ultra', 'skipped-unavailable'],
          ['local:cpu', kind === 'empty' ? 'succeeded' : 'failed'],
        ])
        expect(mockExecFile).toHaveBeenCalledTimes(kind === 'empty' ? 4 : 2)
        expect(fetch).not.toHaveBeenCalled()
        expect(mockGeminiTranscribeCall).not.toHaveBeenCalled()
        expect(mockInsertTranscript).not.toHaveBeenCalled()
      } finally {
        mockExecFile.mockReset()
        vi.unstubAllGlobals()
      }
    })

    it('sends a 30-second clip to the transcriber as before', async () => {
      queueOne('rec-long', writeMpegClip('long.wav', 30))

      await runQueueUntil(() => {
        expect(mockGeminiTranscribeCall).toHaveBeenCalled()
      })

      expect(mockAnalyzeAudioPreflight).toHaveBeenCalled()
      expect(mockUpdateRecordingStatus).not.toHaveBeenCalledWith('rec-long', 'no_speech')
    })

    it('sends a file it cannot measure to the transcriber instead of skipping it', async () => {
      const unreadable = joinPath(clipDir, 'unreadable.wav')
      writeFileSync(unreadable, Buffer.alloc(4000)) // zeros: no RIFF, no MPEG sync
      queueOne('rec-unmeasured', unreadable)

      await runQueueUntil(() => {
        expect(mockGeminiTranscribeCall).toHaveBeenCalled()
      })

      expect(mockAnalyzeAudioPreflight).toHaveBeenCalled()
      expect(mockUpdateRecordingStatus).not.toHaveBeenCalledWith('rec-unmeasured', 'no_speech')
    })

    it('transcribes a short clip when the user explicitly re-runs it', async () => {
      // A provider on the queue row is the explicit reprocess path
      // (recordings:reprocessWith).
      queueOne('rec-short-rerun', writeMpegClip('short-rerun.wav', 5), 'gemini')

      await runQueueUntil(() => {
        expect(mockGeminiTranscribeCall).toHaveBeenCalled()
      })

      expect(mockAnalyzeAudioPreflight).toHaveBeenCalled()
      expect(mockUpdateRecordingStatus).not.toHaveBeenCalledWith('rec-short-rerun', 'no_speech')
    })

    it('records both sparse Gemini attempts and retries only once before holding all derived work', async () => {
      queueOne('rec-retry', writeMpegClip('retry.wav', 1565), 'gemini')
      mockAnalyzeAudioPreflight.mockResolvedValue({ status: 'speech_present', durationSeconds: 1565,
        nonSilentSeconds: 598, nonSilentRatio: 0.38, activityIntervals: [{ start: 0, end: 1565 }] })
      const text = 'word '.repeat(17).trim()
      mockGeminiResult.mockReturnValue([{ speaker: 'A', text, startTime: 0.9, endTime: 1010.8 }])
      mockSmallerRetry.mockResolvedValue({ fullText: text, speakers: JSON.stringify([{ speaker: 'A', text, start: 0.9, end: 1010.8 }]) })
      await runQueueUntil(() => expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-retry', 'completed'))
      expect(mockSmallerRetry).toHaveBeenCalledOnce()
      expect(mockGenerateContent).not.toHaveBeenCalled()
      const db = await import('../database')
      expect(vi.mocked(db.createProcessingRun).mock.calls.filter(([r]) => r.stage === 'transcription')).toHaveLength(2)
      const runs = vi.mocked(db.completeProcessingRun).mock.calls.filter(([id]) => id === 'run-transcription')
      expect(runs).toHaveLength(2)
      expect(runs.every(([, r]) => r?.qualityStatus === 'incomplete')).toBe(true)
      expect((runs[0][1]?.outputRefs as any).fullText).toContain(text)
    })

    it('keeps an incomplete transcript whose timestamps fail grounding, and derives nothing from it', async () => {
      queueOne('rec-ungrounded', writeMpegClip('ungrounded.wav', 1565), 'gemini')
      mockAnalyzeAudioPreflight.mockResolvedValue({ status: 'speech_present', durationSeconds: 1565,
        nonSilentSeconds: 598, nonSilentRatio: 0.38, activityIntervals: [{ start: 0, end: 1565 }] })
      // Dense enough per line, sparse for the speech: incomplete without a density reason would
      // keep its summary, so this run proves grounding alone withholds it.
      const text = 'word '.repeat(400).trim()
      const turns = [{ speaker: 'A', text, start: 0, end: 120 }, { speaker: 'B', text: 'two words', start: 200, end: 500 }]
      mockGeminiResult.mockReturnValue(turns.map(t => ({ speaker: t.speaker, text: t.text, startTime: t.start, endTime: t.end })))
      mockSmallerRetry.mockResolvedValue({ fullText: turns.map(t => t.text).join(' '), speakers: JSON.stringify(turns) })
      mockDiarizationQuality.override = () => ({ status: 'failed', reasons: ['turns outside audio'] })
      await runQueueUntil(() => expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-ungrounded', 'completed'))
      expect(mockInsertTranscript).toHaveBeenCalled()
      const db = await import('../database')
      const summary = vi.mocked(db.completeProcessingRun).mock.calls.find(([id]) => id === 'run-summary')?.[1] as any
      expect(summary).toMatchObject({ status: 'cancelled' })
      expect(summary.outputRefs.findings).toContain('timestamps_failed_grounding')
    })

    it('does not resend audio in slices when splitIncompleteAudio is off', async () => {
      queueOne('rec-nosplit', writeMpegClip('nosplit.wav', 1565), 'gemini')
      mockAnalyzeAudioPreflight.mockResolvedValue({ status: 'speech_present', durationSeconds: 1565,
        nonSilentSeconds: 598, nonSilentRatio: 0.38, activityIntervals: [{ start: 0, end: 1565 }] })
      mockGeminiResult.mockReturnValue([{ speaker: 'A', text: 'word '.repeat(17).trim(), startTime: 0.9, endTime: 1010.8 }])
      ;(mockConfig.transcription as any).splitIncompleteAudio = false
      try {
        await runQueueUntil(() => expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-nosplit', 'completed'))
      } finally { delete (mockConfig.transcription as any).splitIncompleteAudio }
      expect(mockSmallerRetry).not.toHaveBeenCalled()
      expect(mockInsertTranscript).toHaveBeenCalled()
    })

    it('keeps the first attempt when every retry slice says no speech', async () => {
      queueOne('rec-emptyretry', writeMpegClip('emptyretry.wav', 1565), 'gemini')
      mockAnalyzeAudioPreflight.mockResolvedValue({ status: 'speech_present', durationSeconds: 1565,
        nonSilentSeconds: 598, nonSilentRatio: 0.38, activityIntervals: [{ start: 0, end: 1565 }] })
      const text = 'word '.repeat(17).trim()
      mockGeminiResult.mockReturnValue([{ speaker: 'A', text, startTime: 0.9, endTime: 1010.8 }])
      mockSmallerRetry.mockResolvedValue({ fullText: '', speakers: '[]' })
      await runQueueUntil(() => expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-emptyretry', 'completed'))
      expect(mockInsertTranscript.mock.calls[0][0].full_text).toContain('word')
      const db = await import('../database')
      expect(vi.mocked(db.failProcessingRun).mock.calls.some(([, message]) => String(message).includes('returned no text'))).toBe(true)
    })

    it('treats an empty Gemini response over sustained speech as incomplete and retries it once', async () => {
      mockAudioProfileForTranscription.mockResolvedValue({ category: 'speech' })
      queueOne('rec-empty', writeMpegClip('empty.wav', 600), 'gemini')
      mockAnalyzeAudioPreflight.mockResolvedValue({ status: 'speech_present', durationSeconds: 600,
        nonSilentSeconds: 598, nonSilentRatio: 0.99, activityIntervals: [{ start: 0, end: 600 }] })
      mockGeminiResult.mockReturnValue([])
      mockSmallerRetry.mockResolvedValue({ fullText: '', speakers: '[]' })
      await runQueueUntil(() => expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-empty', 'completed'))
      expect(mockSmallerRetry).toHaveBeenCalledOnce()
      expect(mockInsertTranscript).toHaveBeenCalled()
      expect(mockGenerateContent).not.toHaveBeenCalled()
      expect(mockUpdateRecordingStatus).not.toHaveBeenCalledWith('rec-empty', 'no_speech')
    })

    it('treats a provider no-speech answer over 121 seconds of energy as inconclusive, never no_speech', async () => {
      // Only the local duration, profile and VAD gates establish no_speech. With no
      // independent speech evidence the provider's empty answer is an engine failure.
      queueOne('rec-tone', writeMpegClip('tone.wav', 121), 'gemini')
      mockAnalyzeAudioPreflight.mockResolvedValue({ status: 'speech_present', durationSeconds: 121,
        nonSilentSeconds: 121, nonSilentRatio: 1, activityIntervals: [{ start: 0, end: 121 }] })
      mockGeminiResult.mockReturnValue([])
      await runQueueUntil(() => expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-tone', 'failed',
        expect.stringContaining('inconclusive without independent local silence evidence')))
      expect(mockSmallerRetry).not.toHaveBeenCalled()
      expect(mockInsertTranscript).not.toHaveBeenCalled()
      expect(mockUpdateRecordingStatus).not.toHaveBeenCalledWith('rec-tone', 'no_speech')
    })

    it('rebases retry provider context to speech at local seconds 60-300', async () => {
      queueOne('rec-slice', writeMpegClip('slice.wav', 600), 'gemini')
      mockAnalyzeAudioPreflight.mockResolvedValue({ status: 'speech_present', durationSeconds: 600,
        nonSilentSeconds: 240, nonSilentRatio: 0.4, activityIntervals: [{ start: 360, end: 600 }] })
      mockGeminiResult.mockReturnValue([{ text: 'hello', start: 0, end: 600, speaker: 'Speaker 1' }])
      mockSmallerRetry.mockImplementation(async (path, _duration, _wanted, transcribe) => transcribe(path, 300, 300))
      await runQueueUntil(() => expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-slice', 'completed'))
      const options = mockGeminiTranscribeCall.mock.calls[1][1]
      expect(options.durationSeconds).toBe(300)
      expect(options.context).toContain('Duration: 300 seconds')
      expect(options.context).toContain('Activity intervals: 60-300s')
      expect(options.context).not.toContain('360-600s')
    })

    it('sends a garbage-rated recording to the provider when the owner explicitly requests it', async () => {
      queueOne('rec-rated', writeMpegClip('rated.wav', 30), undefined, true)
      mockGetRecordingById.mockReturnValue({
        id: 'rec-rated',
        filename: 'rec-rated.wav',
        file_path: joinPath(clipDir, 'rated.wav'),
        duration_seconds: 5,
        date_recorded: '2026-09-22T10:00:00.000Z',
        status: 'no_speech',
        transcription_status: 'no_speech'
      })
      mockIsRecordingEligible.mockReturnValue(false) // rated garbage: value-excluded

      await runQueueUntil(() => {
        expect(mockGeminiTranscribeCall).toHaveBeenCalled()
      })

      expect(mockAnalyzeAudioPreflight).toHaveBeenCalled()
      expect(mockUpdateQueueItem).not.toHaveBeenCalledWith('queue-rec-rated', 'cancelled', 'Source no longer eligible')
      const providerGate = mockGeminiTranscribeCall.mock.calls[0][0] as () => boolean
      expect(providerGate()).toBe(true)
      mockIsRecordingProcessable.mockReturnValue(false)
      expect(providerGate()).toBe(false)
    })

    it('refuses a personal recording even with an owner override', async () => {
      queueOne('rec-personal', writeMpegClip('personal.wav', 30), undefined, true)
      mockGetRecordingById.mockReturnValue({ id: 'rec-personal', filename: 'personal.wav', file_path: joinPath(clipDir, 'personal.wav'), transcription_status: 'pending', status: 'pending' })
      mockIsRecordingProcessable.mockReturnValue(false)
      await runQueueUntil(() => {
        expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-personal', 'cancelled', 'Source no longer eligible')
      })
      expect(mockGeminiTranscribeCall).not.toHaveBeenCalled()
      expect(mockAnalyzeAudioPreflight).not.toHaveBeenCalled()
      expect(mockUpdateRecordingStatus).toHaveBeenCalledWith('rec-personal', 'none')
    })

    it('restores a prior transcript after an eligibility cancellation', async () => {
      queueOne('rec-restore', writeMpegClip('restore.wav', 30))
      mockGetRecordingById.mockReturnValue({ id: 'rec-restore', filename: 'restore.wav', file_path: joinPath(clipDir, 'restore.wav'), transcription_status: 'pending', status: 'pending' })
      const database = await import('../database')
      vi.mocked(database.queryOne).mockReturnValueOnce({ id: 'prior-transcript' })
      mockIsRecordingEligible.mockReturnValue(false)
      await runQueueUntil(() => {
        expect(mockUpdateRecordingStatus).toHaveBeenCalledWith('rec-restore', 'complete')
      })
      expect(mockGeminiTranscribeCall).not.toHaveBeenCalled()
    })

    it('preserves a terminal no-speech status when a later gate cancels work', async () => {
      queueOne('rec-terminal', writeMpegClip('terminal.wav', 30))
      mockGetRecordingById.mockReturnValue({ id: 'rec-terminal', filename: 'terminal.wav', file_path: joinPath(clipDir, 'terminal.wav'), transcription_status: 'no_speech', status: 'no_speech' })
      mockIsRecordingEligible.mockReturnValue(false)
      await runQueueUntil(() => {
        expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-terminal', 'cancelled', 'Source no longer eligible')
      })
      expect(mockUpdateRecordingStatus).not.toHaveBeenCalled()
    })

    it('never skips on a PCM measurement, which reads a lying container at a quarter of its length', async () => {
      // An honest 16-bit PCM WAV of 5 s measures as PCM. The skip decision only
      // trusts MPEG frames, so this goes to the transcriber rather than being
      // dropped on a measurement that could be wrong by a factor of four.
      const pcm = Buffer.alloc(44 + 160000)
      pcm.write('RIFF', 0, 'latin1')
      pcm.writeUInt32LE(36 + 160000, 4)
      pcm.write('WAVE', 8, 'latin1')
      pcm.write('fmt ', 12, 'latin1')
      pcm.writeUInt32LE(16, 16)
      pcm.writeUInt16LE(1, 20)
      pcm.writeUInt16LE(1, 22)
      pcm.writeUInt32LE(16000, 24)
      pcm.writeUInt32LE(32000, 28)
      pcm.writeUInt16LE(2, 32)
      pcm.writeUInt16LE(16, 34)
      pcm.write('data', 36, 'latin1')
      pcm.writeUInt32LE(160000, 40)
      const path = joinPath(clipDir, 'pcm-5s.wav')
      writeFileSync(path, pcm)
      queueOne('rec-pcm', path)

      await runQueueUntil(() => {
        expect(mockGeminiTranscribeCall).toHaveBeenCalled()
      })

      expect(mockUpdateRecordingStatus).not.toHaveBeenCalledWith('rec-pcm', 'no_speech')
    })
  })

  // Owner, 3-oct-2026: Rec02 of 21-apr (789 s of crackle, 3.74 s of sound, no
  // run over 0.61 s) carried a 2,554-word invented transcript and a summary.
  // The stored audio profile already said "noise". The ffmpeg preflight calls
  // anything with 3 s of activity speech, so the profile decides first.
  describe('noise and silence require two provider no-words proofs', () => {
    let gateDir: string

    beforeAll(() => {
      gateDir = mkdtempSync(joinPath(tmpdir(), 'hidock-audio-gate-'))
    })

    afterAll(() => {
      rmSync(gateDir, { recursive: true, force: true })
    })

    /** 60 s of the device's MPEG format, so the too-short gate lets it through. */
    function writeMinute(name: string): string {
      const frameBytes = 288
      const frames = Math.round((60 * 8000) / frameBytes)
      const out = Buffer.alloc(frames * frameBytes)
      for (let i = 0; i < frames; i++) Buffer.from([0xff, 0xf3, 0x88, 0xc4]).copy(out, i * frameBytes)
      const path = joinPath(gateDir, name)
      writeFileSync(path, out)
      return path
    }

    function profile(category: string, soundSeconds: number) {
      return {
        recording_id: 'x',
        version: 1,
        method: 'mp3-frame-gain',
        file_size: 1,
        file_mtime_ms: 1,
        duration_seconds: 789.48,
        sound_seconds: soundSeconds,
        sound_share: soundSeconds / 789.48,
        longest_sound_seconds: 0.61,
        median_level: -58.3,
        spike_count: 26,
        category,
        ranges_json: '[]',
        computed_at: '2026-09-25T23:29:04.713Z'
      }
    }

    function queueOne(recordingId: string, filePath: string, provider?: string): void {
      const queueItem = {
        id: `queue-${recordingId}`,
        recording_id: recordingId,
        filename: `${recordingId}.hda`,
        status: 'pending',
        attempts: 0,
        ...(provider ? { provider, owner_requested: true } : {})
      }
      mockGetQueueItems.mockImplementation((status?: string) => status === 'pending' ? [queueItem] : [])
      mockGetRecordingById.mockReturnValue({
        id: recordingId,
        filename: queueItem.filename,
        file_path: filePath,
        duration_seconds: 789,
        date_recorded: '2026-04-21T11:57:18.000Z',
        status: 'none'
      })
    }

    async function runQueueUntil(assertion: () => void): Promise<void> {
      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')
      startTranscriptionProcessor()
      try {
        await vi.waitFor(assertion, { timeout: 15000, interval: 25 })
      } finally {
        stopTranscriptionProcessor()
      }
    }

    function queueBatch(recordingId: string, filePath: string, count: number): void {
      const queueItems = Array.from({ length: count }, (_, index) => ({
        id: `queue-${recordingId}-${index}`,
        recording_id: recordingId,
        filename: `${recordingId}.hda`,
        status: 'pending',
        attempts: 0
      }))
      mockGetQueueItems.mockImplementation((status?: string) => status === 'pending'
        ? queueItems.filter(item => !mockUpdateQueueItem.mock.calls.some(call =>
          call[0] === item.id && ['failed', 'completed', 'cancelled'].includes(String(call[1]))))
        : [])
      mockGetRecordingById.mockReturnValue({
        id: recordingId, filename: `${recordingId}.hda`, file_path: filePath,
        duration_seconds: 60, date_recorded: '2026-10-29T11:00:00.000Z', status: 'none'
      })
    }

    async function runBatchUntilCompleted(recordingId: string, count: number): Promise<void> {
      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')
      startTranscriptionProcessor()
      try {
        await vi.waitFor(() => {
          for (let index = 0; index < count; index++) {
            expect(mockUpdateQueueItem).toHaveBeenCalledWith(`queue-${recordingId}-${index}`, 'completed')
          }
        }, { timeout: 15000, interval: 25 })
      } finally {
        stopTranscriptionProcessor()
      }
    }

    it('ends a noise-only recording as no_speech only after two validated no-words probes', async () => {
      queueOne('rec-noise', writeMinute('noise.hda'))
      mockAudioProfileForTranscription.mockResolvedValue(profile('noise', 3.74))
      mockAnalyzeAudioPreflight.mockResolvedValue({
        status: 'no_speech', durationSeconds: 1200, silenceSeconds: 1199, nonSilentSeconds: 1,
        nonSilentRatio: 1 / 1200, meanVolumeDb: -50, maxVolumeDb: -5, silenceThresholdDb: -45,
        minimumSilenceSeconds: 0.25, activityIntervals: [], reasonCodes: ['insufficient_sustained_audio_activity']
      })
      const database = await import('../database')

      await runQueueUntil(() => {
        expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-noise', 'completed')
      })

      expect(mockAnalyzeAudioPreflight).toHaveBeenCalled()
      expect(mockGeminiTranscribeCall).toHaveBeenCalledTimes(2)
      expect(mockGenerateContent).not.toHaveBeenCalled()
      expect(mockInsertTranscript).not.toHaveBeenCalled()
      expect(mockUpdateRecordingStatus).toHaveBeenCalledWith('rec-noise', 'no_speech')
      expect(vi.mocked(database.retireGeneratedContentForNoSpeech)).toHaveBeenCalledWith('rec-noise')
      expect(vi.mocked(database.createProcessingRun)).toHaveBeenCalledWith(
        expect.objectContaining({ recordingId: 'rec-noise', stage: 'vad', tool: 'ffmpeg-silencedetect', execution: 'local' })
      )
      const completion = vi.mocked(database.completeProcessingRun).mock.calls.find(([id]) => id === 'run-vad')
      expect(completion?.[1]).toMatchObject({
        qualityStatus: 'no_speech',
        quality: {
          quietAudioProof: {
            status: 'proven-no-speech',
            requiredValidNegativeWindowsPerExcludedChannel: 2,
            channels: [{ channelIndex: 0, outcome: 'proven-no-words', windowsChecked: 2 }]
          },
          profileSkipCandidate: { reasonCodes: ['audio_noise'], category: 'noise', soundSeconds: 3.74 }
        }
      })
    })

    it('ends a silent recording with the silent reason', async () => {
      queueOne('rec-silent', writeMinute('silent.hda'))
      mockAudioProfileForTranscription.mockResolvedValue(profile('silent', 0))
      mockAnalyzeAudioPreflight.mockResolvedValue({
        status: 'no_speech', durationSeconds: 60, silenceSeconds: 60, nonSilentSeconds: 0,
        nonSilentRatio: 0, meanVolumeDb: -90, maxVolumeDb: -90, silenceThresholdDb: -45,
        minimumSilenceSeconds: 0.25, activityIntervals: [], reasonCodes: ['audio_silent']
      })
      const database = await import('../database')

      await runQueueUntil(() => {
        expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-silent', 'completed')
      })

      expect(mockGeminiTranscribeCall).toHaveBeenCalledTimes(2)
      const completion = vi.mocked(database.completeProcessingRun).mock.calls.find(([id]) => id === 'run-vad')
      expect(completion?.[1]).toMatchObject({ quality: { quietAudioProof: { status: 'proven-no-speech' } } })
    })

    it('rescues mono full-source ASR after a positive sample and does not persist sample text', async () => {
      queueOne('rec-low-level-rescue', writeMinute('low-level-rescue.hda'))
      mockAudioProfileForTranscription.mockResolvedValue(profile('noise', 3.74))
      mockAnalyzeAudioPreflight.mockResolvedValue({
        status: 'no_speech', durationSeconds: 60, silenceSeconds: 60, nonSilentSeconds: 0,
        nonSilentRatio: 0, meanVolumeDb: -90, maxVolumeDb: -90, silenceThresholdDb: -45,
        minimumSilenceSeconds: 0.25, activityIntervals: [], reasonCodes: ['audio_silent']
      })
      mockGeminiProbeResult.mockResolvedValue({ kind: 'words', text: 'sample-only hallucinated phrase' })
      mockGeminiFullResult.mockResolvedValue({ text: 'full-source confirmed conversation' })
      const database = await import('../database')

      await runQueueUntil(() => {
        expect(mockInsertTranscript).toHaveBeenCalledWith(expect.objectContaining({ recording_id: 'rec-low-level-rescue' }))
      })

      const stored = mockInsertTranscript.mock.calls[0][0]
      expect(stored.full_text).toContain('full-source confirmed conversation')
      expect(stored.full_text).not.toContain('sample-only hallucinated phrase')
      expect(mockGeminiTranscribeCall).toHaveBeenCalledTimes(2)
      const [probeOptions, fullOptions] = mockGeminiTranscribeCall.mock.calls.map(call => call[1])
      expect(probeOptions.probeContext).toMatchObject({ channelIndex: 0, sourceSha256: 'a'.repeat(64) })
      expect(fullOptions.probeContext).toBeUndefined()
      expect(fullOptions.speechIntervals).toBeUndefined()
      expect(mockUpdateRecordingStatus).not.toHaveBeenCalledWith('rec-low-level-rescue', 'no_speech')
      const vad = vi.mocked(database.completeProcessingRun).mock.calls.find(([id]) => id === 'run-vad')?.[1]
      expect(vad).toMatchObject({
        qualityStatus: 'inconclusive',
        quality: { quietAudioProof: { status: 'candidate-words-unconfirmed', channels: [{ outcome: 'words' }] } }
      })
    })

    it('does not persist no_speech when the first bounded probe fails; it does not resend that probe', async () => {
      queueOne('rec-probe-error', writeMinute('probe-error.hda'))
      mockAnalyzeAudioPreflight.mockResolvedValue({
        status: 'no_speech', durationSeconds: 60, silenceSeconds: 60, nonSilentSeconds: 0,
        nonSilentRatio: 0, meanVolumeDb: -90, maxVolumeDb: -90, silenceThresholdDb: -45,
        minimumSilenceSeconds: 0.25, activityIntervals: [], reasonCodes: ['audio_silent']
      })
      mockGeminiProbeResult.mockRejectedValue(new Error('provider connection reset'))

      await runQueueUntil(() => {
        expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-probe-error', 'failed', expect.any(String))
      })

      expect(mockGeminiTranscribeCall).toHaveBeenCalledOnce()
      expect(mockGeminiFullResult).not.toHaveBeenCalled()
      expect(mockUpdateRecordingStatus).not.toHaveBeenCalledWith('rec-probe-error', 'no_speech')
      expect(mockUpdateRecordingStatus).toHaveBeenCalledWith('rec-probe-error', 'error')
      expect(mockQuietProbeCheckpoints.size).toBe(0)
      const failedQueue = mockUpdateQueueItem.mock.calls.find(call => call[0] === 'queue-rec-probe-error' && call[1] === 'failed')
      expect(failedQueue?.[2]).toContain('automatic retry disabled')
    })

    it('retains a quiet stereo channel when its probe has words, and sends its full channel to ASR without VAD intervals', async () => {
      const recordingId = 'rec-stereo-probe-words'
      queueOne(recordingId, writeMinute('stereo-probe-words.hda'))
      mockGetRecordingById.mockReturnValue({
        id: recordingId, filename: `${recordingId}.hda`, file_path: writeMinute('stereo-source.hda'),
        duration_seconds: 60, date_recorded: '2026-10-29T11:00:00.000Z', status: 'none'
      })
      const layout = {
        container: 'wav', codec: 'pcm_s16le', channels: 2, sampleRate: 16000,
        durationSeconds: 60, durationSource: 'decoded-frames', originalSha256: 'b'.repeat(64)
      }
      const tracks = [0, 1].map(channelIndex => ({
        id: `stereo-probe-track-${channelIndex}`, channelIndex, path: `fixture-stereo-track-${channelIndex}.wav`,
        sampleRate: 16000, frames: 960000, durationSeconds: 60, sourceRole: 'unknown', mappingEvidence: null,
        timelineOffsetSeconds: 0
      }))
      Object.assign(mockConfig.transcription, { recordedAudioChannelMode: 'separate' })
      mockInspectStoredAudio.mockResolvedValue(layout)
      mockPrepareStoredAudioChannels.mockResolvedValue({ layout, tracks, transformVersion: 'fixture-stereo-v1', cleanup: vi.fn() })
      mockAnalyzeAudioPreflight.mockImplementation(async (_path, _duration, sourceChannel) => sourceChannel === 1
        ? { status: 'no_speech', durationSeconds: 60, silenceSeconds: 59, nonSilentSeconds: 1, nonSilentRatio: 1 / 60,
            meanVolumeDb: -90, maxVolumeDb: -90, silenceThresholdDb: -45, minimumSilenceSeconds: 0.25,
            activityIntervals: [], reasonCodes: ['insufficient_sustained_audio_activity'] }
        : { status: 'speech_present', durationSeconds: 60, silenceSeconds: 5, nonSilentSeconds: 55, nonSilentRatio: 0.917,
            meanVolumeDb: -24, maxVolumeDb: -3, silenceThresholdDb: -45, minimumSilenceSeconds: 0.25,
            activityIntervals: [{ start: 0, end: 55, duration: 55 }], reasonCodes: [] })
      mockGeminiProbeResult.mockResolvedValue({ kind: 'words', text: 'sample-only quiet-channel phrase' })
      mockGeminiFullResult.mockImplementation(async (options: any) => ({
        text: String(options.filePath).includes('track-1') ? 'full quiet-channel words retained' : 'active-channel words retained'
      }))

      await runQueueUntil(() => {
        expect(mockInsertTranscript).toHaveBeenCalledWith(expect.objectContaining({
          recording_id: recordingId,
          full_text: expect.stringContaining('[Channel 2] full quiet-channel words retained')
        }))
      })

      const stored = mockInsertTranscript.mock.calls[0][0]
      expect(stored.full_text).toContain('[Channel 1] active-channel words retained')
      expect(stored.full_text).not.toContain('sample-only quiet-channel phrase')
      const callOptions = mockGeminiTranscribeCall.mock.calls.map(call => call[1])
      expect(callOptions.filter(options => options.probeContext)).toHaveLength(1)
      expect(callOptions.filter(options => !options.probeContext)).toHaveLength(2)
      expect(callOptions.find(options => options.filePath.includes('track-1'))?.speechIntervals).toBeUndefined()
      expect(mockUpdateRecordingStatus).not.toHaveBeenCalledWith(recordingId, 'no_speech')
    })

    it('replays only exact successful probe checkpoints and probes again after the source hash changes', async () => {
      const recordingId = 'rec-probe-checkpoint-identity'
      queueBatch(recordingId, writeMinute('probe-checkpoint-identity.hda'), 3)
      const hashes = ['c'.repeat(64), 'c'.repeat(64), 'd'.repeat(64)]
      mockInspectStoredAudio.mockImplementation(async () => ({
        container: 'wav', codec: 'pcm_s16le', channels: 1, sampleRate: 16000,
        durationSeconds: 60, durationSource: 'decoded-frames', originalSha256: hashes.shift()
      }))
      mockAnalyzeAudioPreflight.mockResolvedValue({
        status: 'no_speech', durationSeconds: 60, silenceSeconds: 60, nonSilentSeconds: 0,
        nonSilentRatio: 0, meanVolumeDb: -90, maxVolumeDb: -90, silenceThresholdDb: -45,
        minimumSilenceSeconds: 0.25, activityIntervals: [], reasonCodes: ['audio_silent']
      })

      await runBatchUntilCompleted(recordingId, 3)

      // The second job reuses the two successful exact-identity proofs. The
      // changed source hash gets a new pair of provider probes.
      expect(mockGeminiTranscribeCall).toHaveBeenCalledTimes(4)
      const contexts = mockGeminiTranscribeCall.mock.calls.map(call => call[1].probeContext)
      expect(contexts.map(context => context.sourceSha256)).toEqual(['c'.repeat(64), 'c'.repeat(64), 'd'.repeat(64), 'd'.repeat(64)])
    })

    it('cleans sampler-owned files if eligibility changes immediately after sampling returns', async () => {
      queueOne('rec-sample-cancel', writeMinute('sample-cancel.hda'))
      mockAnalyzeAudioPreflight.mockResolvedValue({
        status: 'no_speech', durationSeconds: 60, silenceSeconds: 60, nonSilentSeconds: 0,
        nonSilentRatio: 0, meanVolumeDb: -90, maxVolumeDb: -90, silenceThresholdDb: -45,
        minimumSilenceSeconds: 0.25, activityIntervals: [], reasonCodes: ['audio_silent']
      })
      let samples: ReturnType<typeof makeQuietSampleFixture> | undefined
      mockCreateQuietAudioSamples.mockImplementationOnce(async ({ layout }: any) => {
        samples = makeQuietSampleFixture(layout.channels, layout.originalSha256)
        mockIsRecordingEligible.mockReturnValue(false)
        return samples
      })

      await runQueueUntil(() => {
        expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-rec-sample-cancel', 'failed', expect.any(String))
      })

      expect(samples?.cleanup).toHaveBeenCalledOnce()
      expect(mockGeminiTranscribeCall).not.toHaveBeenCalled()
      expect(mockUpdateRecordingStatus).not.toHaveBeenCalledWith('rec-sample-cancel', 'no_speech')
    })

    it('sends a recording whose profile found speech on to the ffmpeg check and the transcriber', async () => {
      queueOne('rec-speech', writeMinute('speech.hda'))
      mockAudioProfileForTranscription.mockResolvedValue(profile('speech', 600))

      await runQueueUntil(() => {
        expect(mockGeminiTranscribeCall).toHaveBeenCalled()
      })

      expect(mockAnalyzeAudioPreflight).toHaveBeenCalled()
      expect(mockUpdateRecordingStatus).not.toHaveBeenCalledWith('rec-speech', 'no_speech')
    })

    it('falls back to the ffmpeg check when the profile cannot be read', async () => {
      queueOne('rec-unprofiled', writeMinute('unprofiled.hda'))
      mockAudioProfileForTranscription.mockRejectedValue(new Error('disk gone'))

      await runQueueUntil(() => {
        expect(mockGeminiTranscribeCall).toHaveBeenCalled()
      })

      expect(mockAnalyzeAudioPreflight).toHaveBeenCalled()
    })

    it('leaves an explicit re-run to the ffmpeg check, so the owner can transcribe it anyway', async () => {
      queueOne('rec-noise-rerun', writeMinute('noise-rerun.hda'), 'gemini')
      mockAudioProfileForTranscription.mockResolvedValue(profile('noise', 3.74))

      await runQueueUntil(() => {
        expect(mockGeminiTranscribeCall).toHaveBeenCalled()
      })

      expect(mockAudioProfileForTranscription).not.toHaveBeenCalled()
      expect(mockAnalyzeAudioPreflight).toHaveBeenCalled()
    })
  })

  describe('queueTranscriptionIfEnabled (single transcription funnel)', () => {
    it('queues the recording and returns true when autoTranscribe is enabled', async () => {
      mockConfig.transcription.autoTranscribe = true
      // processQueueManually() runs the queue; keep it a no-op by returning no pending items.
      mockGetQueueItems.mockReturnValue([])
      // A stale/foreign id that resolves to the canonical recording row. Set
      // here rather than inherited from whichever test ran before.
      mockGetRecordingById.mockReturnValue({
        id: 'rec-123',
        filename: 'test.wav',
        file_path: '/recordings/test.wav',
        status: 'complete'
      })

      const { queueTranscriptionIfEnabled } = await import('../transcription')

      const result = queueTranscriptionIfEnabled('rec-funnel')

      expect(result).toBe(true)
      expect(mockAddToQueue).toHaveBeenCalledTimes(1)
      // The prerequisite gate canonicalizes stale/foreign ids before enqueue.
      expect(mockAddToQueue).toHaveBeenCalledWith('rec-123')
    })

    it('does not queue and returns false when autoTranscribe is disabled', async () => {
      mockConfig.transcription.autoTranscribe = false

      const { queueTranscriptionIfEnabled } = await import('../transcription')

      const result = queueTranscriptionIfEnabled('rec-funnel')

      expect(result).toBe(false)
      expect(mockAddToQueue).not.toHaveBeenCalled()
    })
  })

  // Owner, 3-oct-2026: an invented transcript got a summary, actions and a
  // title before anything judged it. The trust check now runs first.
  describe('an untrusted transcript feeds nothing', () => {
    it('holds sparse speech before every derived stage and records failed quality', { timeout: 20000 }, async () => {
      queueLocal('rec-sparse')
      mockAnalyzeAudioPreflight.mockResolvedValueOnce({ status: 'speech_present', durationSeconds: 1565,
        nonSilentSeconds: 598, nonSilentRatio: 0.38, activityIntervals: [{ start: 0, end: 1565 }] })
      await runUntilStored()
      expect(mockGenerateContent).not.toHaveBeenCalled()
      const database = await import('../database')
      const results = vi.mocked(database.completeProcessingRun).mock.calls
      expect(results.find(([id]) => id === 'run-transcription')?.[1]).toMatchObject({ qualityStatus: 'incomplete' })
      for (const stage of ['summary', 'title', 'meeting-resolution']) {
        expect(results.find(([id]) => id === `run-${stage}`)?.[1]).toMatchObject({ status: 'cancelled' })
      }
      for (const stage of ['actionable-detection', 'timeline-analysis']) {
        expect((results.find(([id]) => id === `run-${stage}`)?.[1] as any)?.outputRefs?.skipped).toBe('transcript-untrusted')
      }
      expect(mockInsertTranscript.mock.calls[0][0].summary).toBeUndefined()
    })

    function queueLocal(recordingId: string): void {
      mockConfig = {
        transcription: {
          provider: 'local-asr',
          geminiApiKey: 'test-api-key',
          geminiModel: 'gemini-2.0-flash',
          language: 'es',
          autoTranscribe: false,
          localAsrPath: 'G:\\Code\\claude-plugins\\plugins\\mcp-asr',
          localAsrVocabularyFile: 'vocabulary.json',
          localAsrDiarize: true,
          localAsrNumBeams: 5
        }
      }
      mockGetQueueItems.mockImplementation((status?: string) =>
        status === 'pending'
          ? [{ id: `queue-${recordingId}`, recording_id: recordingId, filename: 'x.wav', status: 'pending', attempts: 0 }]
          : []
      )
      mockGetRecordingById.mockReturnValue({
        id: recordingId,
        filename: 'x.wav',
        file_path: 'G:\\Recordings\\x.wav',
        status: 'complete'
      })
      mockExecFile.mockImplementation(() =>
        makeFakeChildProcess(JSON.stringify({
          text: 'Speaker 1: Me engañó con mi mejor amiga.',
          language: 'es',
          duration_seconds: 12,
          processing_time_seconds: 1
        }))
      )
    }

    async function runUntilStored(): Promise<void> {
      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')
      startTranscriptionProcessor()
      try {
        await vi.waitFor(() => {
          expect(mockInsertTranscript).toHaveBeenCalled()
          expect(mockUpdateRecordingStatus).toHaveBeenCalledWith(expect.any(String), 'complete')
        }, { timeout: 15000, interval: 25 })
      } finally {
        stopTranscriptionProcessor()
      }
    }

    it('finishes a queued recording on CPU after Gemini is refused and the GPU engines are unavailable', { timeout: 20000 }, async () => {
      queueLocal('rec-preferred-fallback')
      Object.assign(mockConfig.transcription, {
        provider: 'gemini',
        engineFallbackEnabled: true,
        engineChain: ['configured', 'remote:moondream/parakeet-ultra', 'local:nvidia/parakeet-tdt-0.6b-v3', 'local:cpu'],
      })
      mockGeminiResult.mockReturnValue(new Error('402 prepayment credits are depleted'))
      const { resetEngineWait } = await import('../transcription')
      try {
        await runUntilStored()
        expect(mockRecordTranscriptionAttempt.mock.calls.map(call => [call[2].engine, call[2].outcome])).toEqual([
          ['configured:gemini', 'failed'],
          ['remote:moondream/parakeet-ultra', 'skipped-unavailable'],
          ['local:nvidia/parakeet-tdt-0.6b-v3', 'skipped-unavailable'],
          ['local:cpu', 'succeeded'],
        ])
        expect(mockExecFile).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
          env: expect.objectContaining({ ASR_DEVICE: 'cpu', HF_HUB_OFFLINE: '1' }),
        }))
      } finally { resetEngineWait() }
    })

    it.each([
      { name: 'managed summary inheritance', brain: 'model-host-generate', choose: 'summary',
        response: '{"actions":[{"type":"status_report","confidence":0.8,"suggestedTitle":"Estado del proyecto","reason":"Enviar el estado antes del viernes"}]}',
        expected: 1 },
      { name: 'decisions-only with high confidence and explicit owner and date', brain: 'ollama', choose: 'suggestions',
        settings: { extract: 'decisions', minConfidence: 'high', owner: 'explicit', dueDates: 'explicit' },
        response: JSON.stringify([
          { type: 'status_report', confidence: 1, suggestedTitle: 'Report', reason: 'Status' },
          { type: 'decision_log', confidence: 0.7, suggestedTitle: 'Uncertain', reason: 'Unconfirmed' },
          { type: 'decision_log', confidence: 0.9, suggestedTitle: 'Enviar estado', reason: 'Estado',
            owner: 'el equipo', ownerQuote: 'el equipo debe enviar el estado antes del viernes',
            dueDate: 'viernes', dueDateQuote: 'el equipo debe enviar el estado antes del viernes' },
        ]), expected: 1 },
      { name: 'managed default with valid empty object', brain: 'model-host-generate', choose: 'default',
        response: '{"actions":[]}', expected: 0 },
      { name: 'explicit local route with valid empty array', brain: 'ollama', choose: 'suggestions', response: '[]', expected: 0 },
      { name: 'explicit local route with malformed output', brain: 'ollama', choose: 'suggestions', response: '{"error":"unavailable"}' },
      { name: 'explicit local route with invalid item', brain: 'ollama', choose: 'suggestions', response: '[{"confidence":1}]' },
      { name: 'explicit local route with no response', brain: 'ollama', choose: 'suggestions', response: null },
      { name: 'disabled explicit local route', brain: 'ollama', choose: 'suggestions', response: null, enabled: false }
    ])('records local actionable result on $name without calling the cloud route',
      { timeout: 20000 }, async ({ brain, choose, response, expected, enabled = true, settings }) => {
      queueLocal('rec-action-local')
      Object.assign(mockConfig, { processingTasks: settings ? { actions: settings } : undefined })
      Object.assign(mockConfig, {
        chat: { geminiModel: 'gemini-2.0-flash', ollamaModel: 'local-action-fixture' },
        brains: { taskRouting: choose === 'default' ? {} : { [choose]: brain },
          ...(choose === 'default' ? { defaultBrain: brain } : {}),
          enabled: { [brain]: enabled }, modelHostGeneration: { modelVersion: 'validated-generation-version' } }
      })
      mockExecFile.mockImplementation(() => makeFakeChildProcess(JSON.stringify({
        text: 'Hoy revisamos cambios, el equipo debe enviar el estado antes del viernes. '.repeat(10),
        language: 'es',
        duration_seconds: 60
      })))
      actionBrain.active = true
      actionBrain.get.mockImplementation((id: string) => id === brain
        ? { chat: actionBrain.chat }
        : { generate: actionBrain.generateCloud })
      actionBrain.chat.mockResolvedValue(response)
      actionBrain.summary.mockResolvedValue(null)
      const database = await import('../database')

      try {
        await runUntilStored()
        expect(actionBrain.get).toHaveBeenCalledWith(brain)
        expect(actionBrain.get).not.toHaveBeenCalledWith('gemini-api')
        expect(actionBrain.generateCloud).not.toHaveBeenCalled()
        expect(actionBrain.chat).toHaveBeenCalledTimes(enabled ? 1 : 0)
        const inserts = vi.mocked(database.run).mock.calls.filter(([sql]) => sql.includes('INSERT OR IGNORE INTO actionables'))
        expect(inserts).toHaveLength(expected ?? 0)
        if (settings) expect(inserts[0][1]).toEqual(expect.arrayContaining([
          'decision_log', 'Enviar estado', expect.stringContaining('Owner for review: el equipo'),
          expect.stringContaining('Due date for review: viernes'),
        ]))

        expect(database.createProcessingRun).toHaveBeenCalledWith(expect.objectContaining({
          stage: 'actionable-detection', provider: brain,
          ...(brain === 'model-host-generate' ? { execution: 'provider-managed', version: 'validated-generation-version' }
            : { execution: 'local', model: 'local-action-fixture' })
        }))
        if (expected !== undefined) {
          expect(database.completeProcessingRun).toHaveBeenCalledWith('run-actionable-detection',
            expect.objectContaining({ outputRefs: { detected: expected, persisted: expected } }))
          expect(database.failProcessingRun).not.toHaveBeenCalledWith('run-actionable-detection',
            expect.anything(), expect.anything(), expect.anything())
        } else {
          expect(database.failProcessingRun).toHaveBeenCalledWith('run-actionable-detection',
            expect.stringMatching(/invalid JSON array|engine returned no response|engine is unavailable/), false, expect.anything())
          expect(database.completeProcessingRun).not.toHaveBeenCalledWith('run-actionable-detection', expect.anything())
        }
      } finally {
        actionBrain.active = false
        Object.assign(mockConfig, { processingTasks: undefined })
      }
    })

    it('attributes the summary and its derived stages to the managed host after local ASR', { timeout: 20000 }, async () => {
      queueLocal('rec-managed-summary')
      Object.assign(mockConfig, {
        brains: {
          taskRouting: { summary: 'model-host-generate' },
          enabled: { 'model-host-generate': true },
          modelHostGeneration: { modelVersion: 'managed-summary-fixture' }
        }
      })
      actionBrain.active = true
      actionBrain.get.mockReturnValue({ chat: actionBrain.chat })
      actionBrain.chat.mockResolvedValue('[]')
      const answer = JSON.stringify({ summary: 'Se discutió la reunión.', language: 'es' })
      actionBrain.summary.mockImplementation(async (_task, _messages, _opts, { accept }) =>
        accept(answer) ? { brainId: 'model-host-generate', answer } : null
      )
      const database = await import('../database')
      try {
        await runUntilStored()
        const provenance = { provider: 'model-host-generate', model: 'managed-summary-fixture', execution: 'provider-managed' }
        for (const stage of ['summary', 'title', 'meeting-resolution']) {
          expect(database.createProcessingRun).toHaveBeenCalledWith(expect.objectContaining({ stage, ...provenance }))
        }
        expect(database.completeProcessingRun).toHaveBeenCalledWith('run-summary', expect.objectContaining(provenance))
        expect(mockGenerateContent).not.toHaveBeenCalled()
      } finally {
        actionBrain.active = false
      }
    })

    it('stores a broken transcript without asking the model for a summary, and rates it from trust', { timeout: 20000 }, async () => {
      queueLocal('rec-untrusted')
      mockCheckTranscriptIntegrity.mockReturnValue({
        status: 'broken',
        issues: [{ code: 'text_over_noise', count: 1, detail: '' }]
      })

      await runUntilStored()

      expect(mockCheckTranscriptIntegrity.mock.calls[0][0]).toBe('rec-untrusted')
      // A Gemini key is set, so a trusted transcript would have gone to the
      // analysis model here (whose mock cannot even be constructed).
      expect(mockGenerateContent).not.toHaveBeenCalled()
      const stored = mockInsertTranscript.mock.calls[0][0]
      expect(stored.summary).toBeUndefined()
      expect(stored.action_items).toBeUndefined()
      expect(stored.title_suggestion).toBeUndefined()
      expect(mockSyncTrustVerdicts).toHaveBeenCalledWith('rec-untrusted')
      // Gated on the verdict itself: in this suite no capture is rated (the
      // sync is a spy and nothing is value-excluded), and still nothing runs.
      const database = await import('../database')
      const skippedBy = (runId: string) =>
        (vi.mocked(database.completeProcessingRun).mock.calls.find(([id]) => id === runId)?.[1] as any)?.outputRefs?.skipped
      expect(skippedBy('run-actionable-detection')).toBe('transcript-untrusted')
      expect(skippedBy('run-timeline-analysis')).toBe('transcript-untrusted')
      expect(vi.mocked(database.createProcessingRun)).not.toHaveBeenCalledWith(expect.objectContaining({ stage: 'graph-sync' }))
    })

    it('keeps a good transcript when the summary provider fails, and leaves the summary to be healed (27-oct-2026)', { timeout: 20000 }, async () => {
      // Rec16: Parakeet Ultra transcribed it, then the summary call got Google's
      // 503 "high demand" and the whole run ended failed with the new text stored.
      // A Gemini key is set, so the summary goes to the analysis model, whose
      // mock cannot be built in this suite: the summary call fails every time.
      queueLocal('rec-summary-down')

      await runUntilStored()

      const stored = mockInsertTranscript.mock.calls[0][0]
      expect(stored.full_text).toContain('Me engañó')
      expect(stored.summary).toBeUndefined()
      const database = await import('../database')
      expect(vi.mocked(database.failProcessingRun)).toHaveBeenCalledWith('run-summary', expect.any(String), false, expect.anything())
      expect(mockUpdateQueueItem.mock.calls.some((call: any[]) => call[1] === 'failed')).toBe(false)
    })

    it('leaves a transcript the check trusts to the content rating, and stores its validity', { timeout: 20000 }, async () => {
      queueLocal('rec-trusted')
      mockConfig.transcription.geminiApiKey = '' // local analysis, so the run completes in this suite

      await runUntilStored()

      expect(mockCheckTranscriptIntegrity).toHaveBeenCalled()
      expect(mockPreviewValidity.mock.calls[0][0]).toBe('rec-trusted')
      expect(mockSyncTrustVerdicts).toHaveBeenCalledWith('rec-trusted')
      const database = await import('../database')
      const skippedBy = (runId: string) =>
        (vi.mocked(database.completeProcessingRun).mock.calls.find(([id]) => id === runId)?.[1] as any)?.outputRefs?.skipped
      expect(skippedBy('run-actionable-detection')).not.toBe('transcript-untrusted')
    })

    // Only a density failure or an invalid verdict withholds derived work; a
    // transcript in doubt keeps its summary under a caveat (copy tests, Nov 2026).
    it('allows analysis of a doubtful transcript while retaining its verdict', { timeout: 20000 }, async () => {
      queueLocal('rec-doubtful')
      mockPreviewValidity.mockReturnValueOnce({ status: 'doubtful', reasons: [{ code: 'text_not_placeable_in_time' }] })
      await runUntilStored()
      const database = await import('../database')
      const refs = (runId: string) => (vi.mocked(database.completeProcessingRun).mock.calls.find(([id]) => id === runId)?.[1] as any)?.outputRefs
      // The summary was asked for (this suite's analysis provider then fails it).
      expect(refs('run-summary')?.skipped).not.toBe('transcript-untrusted')
      expect(vi.mocked(database.failProcessingRun)).toHaveBeenCalledWith('run-summary', expect.any(String), false, expect.anything())
      expect(refs('run-actionable-detection')?.skipped).not.toBe('transcript-untrusted')
    })
  })

  describe('local ASR provider', () => {
    it.each([
      { voiceEnabled: false, scenario: 'voice linking disabled' },
      { voiceEnabled: true, scenario: 'Windows Python launcher cannot find Python 3.11' }
    ])('completes local ASR without a Gemini API key with $scenario', { timeout: 20000 }, async ({ voiceEnabled }) => {
      const workerPath = joinPath(process.cwd(), 'resources', 'speaker-linking', 'worker.py')
      const launcherError = 'No suitable Python runtime found\r\n' +
        'Pass --list (-0) to see all detected environments on your machine\r\n' +
        'or set environment variable PYLAUNCHER_ALLOW_INSTALL to use winget\r\n' +
        'or open the Microsoft Store to the requested version.'
      const voiceConfig = {
        speakerLinkingEnabled: voiceEnabled,
        speakerLinkingPythonPath: 'py',
        speakerLinkingWorkerPath: workerPath,
        speakerLinkingMinSpeechSeconds: 4,
        speakerLinkingTimeoutSeconds: 600
      }
      mockConfig = {
        transcription: {
          ...voiceConfig,
          provider: 'local-asr',
          geminiApiKey: '',
          geminiModel: 'gemini-2.0-flash',
          language: 'es',
          autoTranscribe: false,
          localAsrPath: 'G:\\Code\\claude-plugins\\plugins\\mcp-asr',
          localAsrVocabularyFile: 'vocabulary.json',
          localAsrDiarize: true,
          localAsrNumBeams: 5
        }
      }
      mockGetQueueItems.mockImplementation((status?: string) => {
        if (status === 'pending') {
          return [{
            id: 'queue-local',
            recording_id: 'rec-local',
            filename: 'local.wav',
            status: 'pending',
            attempts: 0
          }]
        }
        return []
      })
      mockGetRecordingById.mockReturnValue({
        id: 'rec-local',
        filename: 'local.wav',
        file_path: 'G:\\Recordings\\local.wav',
        status: 'complete'
      })
      const { spawn } = await vi.importActual<typeof import('child_process')>('child_process')
      mockExecFile.mockImplementation((_command: string, args: string[]) => {
        if (args.includes(workerPath)) {
          return spawn(process.execPath, [
            '-e', 'process.stderr.write(process.argv[1]); process.exitCode = 103', launcherError
          ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        }
        return makeFakeChildProcess(JSON.stringify({
          text: 'Speaker 1: Hola equipo. Revisamos el plan.',
          language: 'es',
          duration_seconds: 12,
          processing_time_seconds: 1
        }))
      })

      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')

      startTranscriptionProcessor()
      try {
        // Bounded wait on the terminal effects — a fixed sleep flakes under
        // full-suite load (see the BUG-TX-001 test above for the mechanism).
        await vi.waitFor(() => {
          expect(mockExecFile).toHaveBeenCalled()
          expect(mockInsertTranscript).toHaveBeenCalledWith(expect.objectContaining({
            recording_id: 'rec-local',
            full_text: 'Speaker 1: Hola equipo. Revisamos el plan.',
            transcription_provider: 'local-asr',
            transcription_model: 'CohereLabs/cohere-transcribe-03-2026'
          }))
          expect(mockUpdateRecordingStatus).toHaveBeenCalledWith('rec-local', 'complete')
          expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-local', 'completed')
        }, { timeout: 15000, interval: 25 })
        if (voiceEnabled) {
          const database = await import('../database')
          expect(database.completeProcessingRun).toHaveBeenCalledWith('run-diarization', expect.objectContaining({
            status: 'degraded',
            qualityStatus: 'unavailable',
            quality: { reason: launcherError, fallback: 'provider-managed diarization' }
          }))
        }
      } finally {
        stopTranscriptionProcessor()
      }
    })

    it('INC-2 (round-3) — a recording ineligible mid-run is marked cancelled, NOT completed', async () => {
      mockConfig.transcription.provider = 'local-asr'
      mockConfig.transcription.geminiApiKey = ''
      // The recording is trashed/personal by the time the early gate is reached.
      mockIsRecordingProcessable.mockReturnValue(false)
      mockGetQueueItems.mockImplementation((status?: string) =>
        status === 'pending'
          ? [{ id: 'queue-cancel', recording_id: 'rec-cancel', filename: 'c.wav', status: 'pending', attempts: 0 }]
          : []
      )
      mockGetRecordingById.mockReturnValue({
        id: 'rec-cancel',
        filename: 'c.wav',
        file_path: 'G:\\Recordings\\c.wav',
        status: 'complete'
      })
      mockExecFile.mockImplementation(() =>
        makeFakeChildProcess(
          JSON.stringify({ text: 'Speaker 1: hola.', language: 'es', duration_seconds: 5, processing_time_seconds: 1 })
        )
      )

      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')
      startTranscriptionProcessor()
      try {
        await vi.waitFor(() => {
          expect(mockUpdateQueueItem).toHaveBeenCalledWith('queue-cancel', 'cancelled', 'Source no longer eligible')
        }, { timeout: 15000, interval: 25 })
      } finally {
        stopTranscriptionProcessor()
      }

      const queueCalls = mockUpdateQueueItem.mock.calls
      // The soft-delete's 'cancelled' tombstone is honored, never overwritten
      // with 'completed'.
      expect(queueCalls.some((c: any[]) => c[0] === 'queue-cancel' && c[1] === 'cancelled')).toBe(true)
      expect(queueCalls.some((c: any[]) => c[0] === 'queue-cancel' && c[1] === 'completed')).toBe(false)
      // Nothing was persisted (the early gate bailed before insertTranscript).
      expect(mockInsertTranscript).not.toHaveBeenCalled()
    })

    it('ADV40-1 (round-42) — the QUEUE path never invokes the provider for an ineligible recording', async () => {
      mockConfig.transcription.provider = 'local-asr'
      mockConfig.transcription.geminiApiKey = ''
      // Eligible for the post-analysis gate, but INELIGIBLE at the up-front
      // provider gate (soft-deleted/personal/value-excluded/hard-purged or a
      // fail-closed lookup) — so the provider must never be reached at all.
      mockIsRecordingProcessable.mockReturnValue(true)
      mockIsRecordingEligible.mockReturnValue(false)
      mockGetQueueItems.mockImplementation((status?: string) =>
        status === 'pending'
          ? [{ id: 'queue-adv40', recording_id: 'rec-adv40', filename: 'a.wav', status: 'pending', attempts: 0 }]
          : []
      )
      mockGetRecordingById.mockReturnValue({
        id: 'rec-adv40',
        filename: 'a.wav',
        file_path: 'G:\\Recordings\\a.wav',
        status: 'complete'
      })
      mockExecFile.mockImplementation(() =>
        makeFakeChildProcess(
          JSON.stringify({ text: 'Speaker 1: hola.', language: 'es', duration_seconds: 5, processing_time_seconds: 1 })
        )
      )

      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')
      startTranscriptionProcessor()
      await new Promise((resolve) => setTimeout(resolve, 500))
      stopTranscriptionProcessor()

      // The transcription provider (local-asr spawn → mockExecFile) was NEVER
      // invoked — no excluded audio left the app.
      expect(mockExecFile).not.toHaveBeenCalled()
      // Nothing persisted, the row never flipped to 'processing', queue cancelled.
      expect(mockInsertTranscript).not.toHaveBeenCalled()
      expect(mockUpdateRecordingStatus).not.toHaveBeenCalledWith('rec-adv40', 'processing')
      const queueCalls = mockUpdateQueueItem.mock.calls
      expect(queueCalls.some((c: any[]) => c[0] === 'queue-adv40' && c[1] === 'cancelled')).toBe(true)
      expect(queueCalls.some((c: any[]) => c[0] === 'queue-adv40' && c[1] === 'completed')).toBe(false)
    })

    it('ADV42-1 (round-44) — a recording excluded DURING audio transcription never reaches the analysis provider', async () => {
      // local-asr transcription itself runs (up-front gate passes), but the owner
      // trashes/marks-personal/value-excludes the recording WHILE it is in flight.
      // isRecordingEligible: TRUE at the up-front gate, FALSE at the 2nd-stage gate
      // (immediately before analyzeTranscriptWithGemini). The shared boundary
      // collapses every exclusion type into this one boolean, so a single flipped
      // value represents soft-delete / personal / value-exclude / hard-purge.
      mockConfig.transcription.provider = 'local-asr'
      mockConfig.transcription.geminiApiKey = 'test-api-key' // so analyze WOULD call the provider absent the gate
      mockIsRecordingProcessable.mockReturnValue(true)
      mockIsRecordingEligible.mockReturnValue(true)
      mockGetQueueItems.mockImplementation((status?: string) =>
        status === 'pending'
          ? [{ id: 'queue-adv42', recording_id: 'rec-adv42', filename: 'a.wav', status: 'pending', attempts: 0 }]
          : []
      )
      mockGetRecordingById.mockReturnValue({
        id: 'rec-adv42',
        filename: 'a.wav',
        file_path: 'G:\\Recordings\\a.wav',
        status: 'complete'
      })
      mockExecFile.mockImplementation(() => {
        mockIsRecordingEligible.mockReturnValue(false)
        return makeFakeChildProcess(
          JSON.stringify({ text: 'Speaker 1: hola.', language: 'es', duration_seconds: 5, processing_time_seconds: 1 })
        )
      })

      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')
      startTranscriptionProcessor()
      await new Promise((resolve) => setTimeout(resolve, 500))
      stopTranscriptionProcessor()

      // Audio transcription DID run (proves this is the 2nd-stage gate, not the up-front one)...
      expect(mockExecFile).toHaveBeenCalled()
      // ...but the Gemini analysis provider was NEVER invoked — no transcript sent for analysis.
      expect(mockGenerateContent).not.toHaveBeenCalled()
      // Nothing persisted; the queue is cancelled, never completed.
      expect(mockInsertTranscript).not.toHaveBeenCalled()
      const queueCalls = mockUpdateQueueItem.mock.calls
      expect(queueCalls.some((c: any[]) => c[0] === 'queue-adv42' && c[1] === 'cancelled')).toBe(true)
      expect(queueCalls.some((c: any[]) => c[0] === 'queue-adv42' && c[1] === 'completed')).toBe(false)
    })

    // The recording row as the database would hold it: status writes are read
    // back, and a transcripts row exists once one is saved (or was saved before).
    async function liveRecording(base: Record<string, unknown>, transcript: { saved: boolean }) {
      let status = (base.transcription_status ?? base.status ?? 'none') as string
      mockUpdateRecordingStatus.mockImplementation((id: string, next: string) => { if (id === base.id) status = next })
      mockGetRecordingById.mockImplementation(() => ({ ...base, transcription_status: status, status }))
      const database = await import('../database')
      vi.mocked(database.queryOne).mockImplementation(((sql: string) =>
        transcript.saved && sql.includes('FROM transcripts WHERE recording_id = ? LIMIT 1') ? { id: `trans_${base.id}` } : undefined) as never)
    }

    it('Stop while reading the audio profile preserves the previous complete status', async () => {
      mockConfig.transcription.provider = 'local-asr'
      await liveRecording({ id: 'stop-profile', filename: 'p.wav', file_path: 'G:\\Recordings\\p.wav', transcription_status: 'complete' }, { saved: true })
      mockGetQueueItems.mockImplementation((status?: string) => status === 'pending'
        ? [{ id: 'stop-profile-q', recording_id: 'stop-profile', filename: 'p.wav', status: 'pending', attempts: 0 }] : [])
      const mod = await import('../transcription')
      mockAudioProfileForTranscription.mockImplementationOnce(async () => {
        mod.cancelTranscription('stop-profile')
        return null
      })
      mod.startTranscriptionProcessor()
      await new Promise((resolve) => setTimeout(resolve, 500))
      mod.stopTranscriptionProcessor()
      expect(mockInsertTranscript).not.toHaveBeenCalled()
      expect(mockUpdateRecordingStatus).not.toHaveBeenCalledWith('stop-profile', 'none')
      expect(mockGetRecordingById('stop-profile').transcription_status).toBe('complete')
      expect(mockAnalyzeAudioPreflight).not.toHaveBeenCalled()
    })

    it('Stop during a corrective no-speech preflight never retires the previous transcript', async () => {
      mockConfig.transcription.provider = 'local-asr'
      mockConfig.transcription.geminiApiKey = ''
      await liveRecording({ id: 'stop-silence', filename: 's.wav', file_path: 'G:\\Recordings\\s.wav', transcription_status: 'complete' }, { saved: true })
      mockGetQueueItems.mockImplementation((status?: string) => status === 'pending'
        ? [{ id: 'stop-silence-q', recording_id: 'stop-silence', filename: 's.wav', status: 'pending', attempts: 0 }] : [])
      const mod = await import('../transcription')
      const { retireGeneratedContentForNoSpeech } = await import('../database')
      mockAnalyzeAudioPreflight.mockImplementationOnce(async () => {
        mod.cancelTranscription('stop-silence')
        return { status: 'no_speech', durationSeconds: 60, nonSilentSeconds: 0, nonSilentRatio: 0, activityIntervals: [] }
      })
      mod.startTranscriptionProcessor()
      await new Promise((resolve) => setTimeout(resolve, 500))
      mod.stopTranscriptionProcessor()
      expect(retireGeneratedContentForNoSpeech).not.toHaveBeenCalled()
      expect(mockInsertTranscript).not.toHaveBeenCalled()
      expect(mockUpdateRecordingStatus).toHaveBeenLastCalledWith('stop-silence', 'complete')
    })

    it('Stop before saving a corrective transcript preserves the previous result and complete status', async () => {
      mockConfig.transcription.provider = 'local-asr'
      mockConfig.transcription.geminiApiKey = ''
      await liveRecording({ id: 'corrective-rec', filename: 'c.wav', file_path: 'G:\\Recordings\\c.wav', transcription_status: 'complete' }, { saved: true })
      mockGetQueueItems.mockImplementation((status?: string) => status === 'pending'
        ? [{ id: 'corrective-q', recording_id: 'corrective-rec', filename: 'c.wav', status: 'pending', attempts: 0 }] : [])
      const mod = await import('../transcription')
      mockExecFile.mockImplementation(() => {
        mod.cancelTranscription('corrective-rec')
        return makeFakeChildProcess(JSON.stringify({ text: 'Replacement text', language: 'en', duration_seconds: 5, processing_time_seconds: 1 }))
      })
      mod.startTranscriptionProcessor()
      await new Promise((resolve) => setTimeout(resolve, 500))
      mod.stopTranscriptionProcessor()
      expect(mockInsertTranscript).not.toHaveBeenCalled()
      expect(mockUpdateRecordingStatus).toHaveBeenLastCalledWith('corrective-rec', 'complete')
      expect(mockUpdateQueueItem).toHaveBeenLastCalledWith('corrective-q', 'cancelled', 'Stopped by you')
    })

    it('keeps a saved transcript complete and reports the saved-result Stop cutoff', async () => {
      mockConfig.transcription.provider = 'local-asr'
      mockConfig.transcription.geminiApiKey = ''
      // Eligible at the early gate, then trashed once the transcript persists:
      // insertTranscript flips eligibility to false, so a LATER post-analysis
      // gate trips and transcribeRecording must report cancelled.
      mockIsRecordingProcessable.mockReturnValue(true)
      const lateTranscript = { saved: false }
      await liveRecording({ id: 'rec-late', filename: 'l.wav', file_path: 'G:\\Recordings\\l.wav', status: 'none' }, lateTranscript)
      const { cancelTranscription } = await import('../transcription')
      mockInsertTranscript.mockImplementation(() => { lateTranscript.saved = true; cancelTranscription('rec-late') })
      mockGetQueueItems.mockImplementation((status?: string) =>
        status === 'pending'
          ? [{ id: 'queue-late', recording_id: 'rec-late', filename: 'l.wav', status: 'pending', attempts: 0 }]
          : []
      )
      mockExecFile.mockImplementation(() =>
        makeFakeChildProcess(
          JSON.stringify({ text: 'Speaker 1: hola.', language: 'es', duration_seconds: 5, processing_time_seconds: 1 })
        )
      )

      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')
      startTranscriptionProcessor()
      await new Promise((resolve) => setTimeout(resolve, 500))
      stopTranscriptionProcessor()

      // The transcript DID persist (eligible at the early gate)…
      expect(mockInsertTranscript).toHaveBeenCalled()
      const queueCalls = mockUpdateQueueItem.mock.calls
      // …but a later gate tripped → cancelled, never completed.
      expect(queueCalls.some((c: any[]) => c[0] === 'queue-late' && c[1] === 'cancelled')).toBe(true)
      expect(mockUpdateQueueItem).toHaveBeenLastCalledWith('queue-late', 'cancelled', 'Stopped by you after the transcript was saved; summary/actions/search not updated')
      expect(mockUpdateRecordingStatus).toHaveBeenLastCalledWith('rec-late', 'complete')
    })

    it('a Stop that lands after the pipeline finished leaves the item completed', async () => {
      mockConfig.transcription.provider = 'local-asr'
      mockConfig.transcription.geminiApiKey = ''
      await liveRecording({ id: 'rec-done', filename: 'd.wav', file_path: 'G:\\Recordings\\d.wav', status: 'none' }, { saved: false })
      mockGetQueueItems.mockImplementation((status?: string) => status === 'pending'
        ? [{ id: 'queue-done', recording_id: 'rec-done', filename: 'd.wav', status: 'pending', attempts: 0 }] : [])
      mockExecFile.mockImplementation(() =>
        makeFakeChildProcess(JSON.stringify({ text: 'Speaker 1: hola.', language: 'es', duration_seconds: 5, processing_time_seconds: 1 })))
      const mod = await import('../transcription')
      // The owner presses Stop as the last progress event (100%) reaches the window.
      mod.setMainWindowForTranscription({ isDestroyed: () => false, webContents: { send: (channel: string, event: { stage?: string }) => {
        if (channel === 'transcription:progress' && event?.stage === 'complete') mod.cancelTranscription('rec-done')
      } } } as never)
      try {
        mod.startTranscriptionProcessor()
        await new Promise((resolve) => setTimeout(resolve, 500))
      } finally {
        mod.stopTranscriptionProcessor()
        mod.setMainWindowForTranscription({ isDestroyed: () => true } as never)
      }
      expect(mockInsertTranscript).toHaveBeenCalled()
      expect(mockUpdateQueueItem).toHaveBeenLastCalledWith('queue-done', 'completed')
    })

    it('projects the one-based engine trace through queue progress to rendered activity', async () => {
      mockConfig.transcription.provider = 'gemini'
      mockGetRecordingById.mockReturnValue({ id: 'trace-rec', filename: 'trace.wav', file_path: 'G:\\Recordings\\trace.wav', transcription_status: 'none' })
      mockGeminiTranscribeCall.mockImplementationOnce((_gate: unknown, options: any) => {
        options.onTrace({ phase: 'provider-transcription', status: 'started', chunkIndex: 1, chunkCount: 1 })
      })
      mockGetQueueItems.mockImplementation((status?: string) => status === 'pending'
        ? [{ id: 'trace-q', recording_id: 'trace-rec', filename: 'trace.wav', status: 'pending', attempts: 0 }] : [])
      const progress = vi.fn()
      const mod = await import('../transcription')
      mod.setMainWindowForTranscription({ isDestroyed: () => false, webContents: { send: progress } } as never)
      mod.startTranscriptionProcessor()
      await new Promise((resolve) => setTimeout(resolve, 500))
      mod.stopTranscriptionProcessor()
      mod.setMainWindowForTranscription({ isDestroyed: () => true } as never)
      const stage = progress.mock.calls.find(([channel, event]) => channel === 'transcription:progress' && event.stage?.startsWith('transcribing_part_'))?.[1].stage
      // Load the renderer at runtime across the node/web composite-project boundary.
      const activityModule = '../../../../src/components/layout/TranscriptionActivity'
      const { TranscriptionActivity } = await import(activityModule)
      const { renderToStaticMarkup } = await import('react-dom/server')
      const { createElement } = await import('react')
      const html = renderToStaticMarkup(createElement(TranscriptionActivity, { item: {
        id: 'trace-q', recordingId: 'trace-rec', filename: 'trace.wav', status: 'processing', stage,
        progress: 20, retryCount: 0, attempts: 1, priority: 0
      } }))
      expect(html).toContain('Transcribing part 1 of 1')
      expect(html).toContain('aria-valuenow="0"')
    })

    it('C (round-4) — a recording ineligible AFTER the transcript persists is still marked cancelled, not completed', async () => {
      mockConfig.transcription.provider = 'local-asr'
      mockConfig.transcription.geminiApiKey = ''
      // Eligible at the early gate, then trashed once the transcript persists:
      // insertTranscript flips eligibility to false, so a LATER post-analysis
      // gate trips and transcribeRecording must report cancelled.
      mockIsRecordingProcessable.mockReturnValue(true)
      mockInsertTranscript.mockImplementation(() => {
        mockIsRecordingProcessable.mockReturnValue(false)
      })
      mockGetQueueItems.mockImplementation((status?: string) =>
        status === 'pending'
          ? [{ id: 'queue-late', recording_id: 'rec-late', filename: 'l.wav', status: 'pending', attempts: 0 }]
          : []
      )
      mockGetRecordingById.mockReturnValue({
        id: 'rec-late',
        filename: 'l.wav',
        file_path: 'G:\\Recordings\\l.wav',
        status: 'complete'
      })
      mockExecFile.mockImplementation(() =>
        makeFakeChildProcess(
          JSON.stringify({ text: 'Speaker 1: hola.', language: 'es', duration_seconds: 5, processing_time_seconds: 1 })
        )
      )

      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')
      startTranscriptionProcessor()
      await new Promise((resolve) => setTimeout(resolve, 500))
      stopTranscriptionProcessor()

      // The transcript DID persist (eligible at the early gate)…
      expect(mockInsertTranscript).toHaveBeenCalled()
      const queueCalls = mockUpdateQueueItem.mock.calls
      // …but a later gate tripped → cancelled, never completed.
      expect(queueCalls.some((c: any[]) => c[0] === 'queue-late' && c[1] === 'cancelled')).toBe(true)
      expect(queueCalls.some((c: any[]) => c[0] === 'queue-late' && c[1] === 'completed')).toBe(false)
    })

    it('RE4-4 (round-4) — transcribeManually does NOT emit transcription:completed for cancelled work', async () => {
      mockConfig.transcription.provider = 'local-asr'
      mockConfig.transcription.geminiApiKey = ''
      mockIsRecordingProcessable.mockReturnValue(false) // trashed before the early gate
      mockGetRecordingById.mockReturnValue({
        id: 'rec-man',
        filename: 'm.wav',
        file_path: 'G:\\Recordings\\m.wav',
        status: 'complete'
      })
      mockExecFile.mockImplementation(() =>
        makeFakeChildProcess(
          JSON.stringify({ text: 'hola.', language: 'es', duration_seconds: 5, processing_time_seconds: 1 })
        )
      )
      const sent: string[] = []
      const mod = await import('../transcription')
      mod.setMainWindowForTranscription({
        isDestroyed: () => false,
        webContents: { send: (ch: string) => sent.push(ch) }
      } as never)
      try {
        await mod.transcribeManually('rec-man')
      } finally {
        // Reset so the fake window doesn't leak into later tests.
        mod.setMainWindowForTranscription({ isDestroyed: () => true } as never)
      }

      expect(sent).toContain('transcription:started')
      expect(sent).toContain('transcription:cancelled')
      expect(sent).not.toContain('transcription:completed')
      expect(mockInsertTranscript).not.toHaveBeenCalled()
    })

    it('INC3/INC4 (round-5) — deletion during the embedding await → cancelled, no false 100% progress', async () => {
      mockConfig.transcription.provider = 'local-asr'
      mockConfig.transcription.geminiApiKey = ''
      // Eligible through the whole pipeline (no gate trips → processabilitySkip-
      // Logged stays false). Then, as if the recording were deleted DURING
      // indexTranscript's embedding await, getVectorStore flips eligibility to
      // false — AFTER the vector block's own stillProcessable() pre-check. Only
      // the round-5 FINAL point-read catches this.
      mockIsRecordingProcessable.mockReturnValue(true)
      mockGetVectorStore.mockImplementation(() => {
        mockIsRecordingProcessable.mockReturnValue(false)
        return null as any
      })
      mockGetQueueItems.mockImplementation((status?: string) =>
        status === 'pending'
          ? [{ id: 'queue-emb', recording_id: 'rec-emb', filename: 'e.wav', status: 'pending', attempts: 0 }]
          : []
      )
      mockGetRecordingById.mockReturnValue({
        id: 'rec-emb',
        filename: 'e.wav',
        file_path: 'G:\\Recordings\\e.wav',
        status: 'complete'
      })
      mockExecFile.mockImplementation(() =>
        makeFakeChildProcess(
          JSON.stringify({ text: 'Speaker 1: hola.', language: 'es', duration_seconds: 5, processing_time_seconds: 1 })
        )
      )

      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')
      startTranscriptionProcessor()
      await new Promise((resolve) => setTimeout(resolve, 500))
      stopTranscriptionProcessor()

      // Transcript persisted (eligible until the embedding stage)…
      expect(mockInsertTranscript).toHaveBeenCalled()
      const queueCalls = mockUpdateQueueItem.mock.calls
      // INC3 — the final point-read caught the late deletion → cancelled tombstone kept.
      expect(queueCalls.some((c: any[]) => c[0] === 'queue-emb' && c[1] === 'cancelled')).toBe(true)
      expect(queueCalls.some((c: any[]) => c[0] === 'queue-emb' && c[1] === 'completed')).toBe(false)
      // INC4 — no brief false 100% progress for cancelled work.
      expect(mockUpdateQueueProgress.mock.calls.some((c: any[]) => c[0] === 'queue-emb' && c[1] === 100)).toBe(false)
    })
  })

  describe('empty ASR output is inconclusive, not acoustic silence', () => {
    const localAsrPath = 'G:\\Code\\claude-plugins\\plugins\\mcp-asr'

    function configureLocalQueue(recordingId: string): void {
      mockConfig = {
        transcription: {
          provider: 'local-asr',
          geminiApiKey: 'test-api-key',
          geminiModel: 'gemini-2.0-flash',
          language: 'es',
          autoTranscribe: false,
          localAsrPath,
          localAsrVocabularyFile: 'vocabulary.json',
          localAsrDiarize: true,
          localAsrNumBeams: 5
        }
      } as typeof mockConfig
      const queueItem = {
        id: `queue-${recordingId}`,
        recording_id: recordingId,
        filename: `${recordingId}.wav`,
        status: 'pending',
        attempts: 0
      }
      mockGetQueueItems.mockImplementation((status?: string) => {
        const terminal = mockUpdateQueueItem.mock.calls.some(call =>
          call[0] === queueItem.id && ['failed', 'completed', 'cancelled'].includes(String(call[1])))
        return status === 'pending' && !terminal ? [queueItem] : []
      })
      mockGetRecordingById.mockReturnValue({
        id: recordingId,
        filename: queueItem.filename,
        file_path: `G:\\Recordings\\${recordingId}.wav`,
        duration_seconds: 60,
        date_recorded: '2026-10-29T11:00:00.000Z',
        status: 'complete',
        transcription_status: 'pending'
      })
    }

    async function waitForQueueFailure(recordingId: string): Promise<void> {
      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')
      startTranscriptionProcessor()
      try {
        await vi.waitFor(() => {
          expect(mockUpdateQueueItem.mock.calls.some(call => call[0] === `queue-${recordingId}` && call[1] === 'failed')).toBe(true)
        }, { timeout: 15000, interval: 25 })
      } finally {
        stopTranscriptionProcessor()
      }
    }

    function expectInconclusiveFinalStatus(recordingId: string): void {
      // The queue-level orchestration must persist the terminal status as an
      // error; only the independent local audio gates may write no_speech.
      expect(mockUpdateRecordingStatus).toHaveBeenCalledWith(recordingId, 'error')
      expect(mockUpdateRecordingStatus).not.toHaveBeenCalledWith(recordingId, 'no_speech')
      expect(mockInsertTranscript).not.toHaveBeenCalled()
    }

    function audioReport(active: boolean): any {
      return {
        status: active ? 'speech_present' : 'no_speech',
        durationSeconds: 60,
        silenceSeconds: active ? 0 : 60,
        nonSilentSeconds: active ? 55 : 0,
        nonSilentRatio: active ? 0.917 : 0,
        meanVolumeDb: active ? -24 : -90,
        maxVolumeDb: active ? -3 : -90,
        silenceThresholdDb: -45,
        minimumSilenceSeconds: 0.25,
        activityIntervals: active ? [{ start: 0, end: 55, duration: 55 }] : [],
        reasonCodes: active ? [] : ['audio_silent']
      }
    }

    async function configureStereo(activeChannels: [boolean, boolean]): Promise<void> {
      Object.assign(mockConfig.transcription, { recordedAudioChannelMode: 'separate' })
      const layout = {
        container: 'wav', codec: 'pcm_s16le', channels: 2, sampleRate: 16000,
        durationSeconds: 60, durationSource: 'decoded-frames', originalSha256: 'b'.repeat(64)
      }
      const tracks = [0, 1].map(channelIndex => ({
        id: `stereo-track-${channelIndex}`,
        channelIndex,
        path: `G:\\Temp\\stereo-track-${channelIndex}.wav`,
        sampleRate: 16000,
        frames: 960000,
        durationSeconds: 60,
        sourceRole: 'unknown',
        mappingEvidence: null,
        timelineOffsetSeconds: 0
      }))
      mockInspectStoredAudio.mockResolvedValueOnce(layout as any)
      mockPrepareStoredAudioChannels.mockResolvedValueOnce({
        layout,
        tracks,
        transformVersion: 'test-stereo-v1',
        cleanup: vi.fn().mockResolvedValue(undefined)
      } as any)
      mockAnalyzeAudioPreflight.mockImplementation(async (_path, _duration, sourceChannel) =>
        audioReport(activeChannels[sourceChannel === 1 ? 1 : 0]))
    }

    it('treats a mono ASR-empty result as an engine failure and tries the configured fallback', { timeout: 20000 }, async () => {
      configureLocalQueue('rec-mono-empty')
      Object.assign(mockConfig.transcription, {
        engineFallbackEnabled: true,
        engineChain: ['configured', 'gemini'],
        engineRetries: { transient: 0, quota: 0, unknown: 0 }
      })
      mockExecFile.mockImplementation(() => makeFakeChildProcess(JSON.stringify({ text: '', language: 'es' })))

      await waitForQueueFailure('rec-mono-empty')

      expect(mockExecFile).toHaveBeenCalledOnce()
      expect(mockGeminiTranscribeCall).toHaveBeenCalledOnce()
      expectInconclusiveFinalStatus('rec-mono-empty')
      expect(mockUpdateQueueItem.mock.calls.some(call => call[0] === 'queue-rec-mono-empty' && call[1] === 'failed')).toBe(true)
    })

    it('does not downgrade a local provider failure to no_speech', { timeout: 20000 }, async () => {
      configureLocalQueue('rec-provider-failure')
      mockExecFile.mockImplementation(() => makeFakeChildProcess(JSON.stringify({ error: true, message: 'provider timeout' })))

      await waitForQueueFailure('rec-provider-failure')

      expectInconclusiveFinalStatus('rec-provider-failure')
      expect(mockUpdateQueueItem.mock.calls.some(call => call[0] === 'queue-rec-provider-failure' && call[1] === 'failed')).toBe(true)
    })

    it('leaves a one-active-channel empty ASR result in error when the other channel is independently silent', { timeout: 20000 }, async () => {
      configureLocalQueue('rec-stereo-empty')
      await configureStereo([true, false])
      mockExecFile.mockImplementation((_command: string, args: string[]) => {
        const path = String(args[3])
        return makeFakeChildProcess(JSON.stringify(path.includes('fixture-probe-')
          ? { text: '', segments: [], language: 'es' }
          : { text: '', language: 'es' }))
      })

      await waitForQueueFailure('rec-stereo-empty')

      expect(mockExecFile).toHaveBeenCalledTimes(3)
      expect(String(mockExecFile.mock.calls[0][1][3])).toContain('fixture-probe-1-0.wav')
      expect(String(mockExecFile.mock.calls[1][1][3])).toContain('fixture-probe-1-1.wav')
      expect(String(mockExecFile.mock.calls[2][1][3])).toContain('stereo-track-0.wav')
      expectInconclusiveFinalStatus('rec-stereo-empty')
    })

    it.each([false, true])('records actual timeline provenance and partial failure (failed=%s)', { timeout: 20000 }, async (failed) => {
      const id = `rec-timeline-provenance-${failed}`
      configureLocalQueue(id)
      mockExecFile.mockImplementation(() => makeFakeChildProcess(JSON.stringify({
        segments: [{ speaker: 'Speaker 1', start: 0, end: 10, text: 'Revisamos el plan de trabajo y confirmamos los siguientes pasos.' }],
        language: 'es'
      })))
      const timeline = await import('../timeline-analysis')
      const scorer = vi.spyOn(timeline, 'analyzeTimeline').mockResolvedValue({
        sentimentSegments: [], eventMarkers: [],
        ...(failed ? { analysisError: { kind: 'quota' as const, message: 'depleted credits' } } : {
          sentimentProvider: { provider: 'codex' as const, model: null, execution: 'cloud' as const }
        })
      })
      const database = await import('../database')
      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')
      startTranscriptionProcessor()
      try {
        await vi.waitFor(() => {
          expect(vi.mocked(database.completeProcessingRun)).toHaveBeenCalledWith('run-timeline-analysis',
            expect.objectContaining({ status: failed ? 'degraded' : 'completed' }))
        }, { timeout: 15000, interval: 25 })
      } finally {
        stopTranscriptionProcessor()
        scorer.mockRestore()
      }
      if (failed) {
        expect(vi.mocked(database.completeProcessingRun)).toHaveBeenCalledWith('run-timeline-analysis',
          expect.objectContaining({ qualityStatus: 'sentiment-unavailable', quality: { sentimentErrorKind: 'quota', markersAvailable: true } }))
      } else {
        expect(vi.mocked(database.run)).toHaveBeenCalledWith(
          'UPDATE processing_runs SET provider = ?, tool = ?, model = ?, execution = ? WHERE id = ?',
          ['codex', 'sentiment+local-markers', null, 'cloud', 'run-timeline-analysis'])
      }
    })

    it('persists text from the other source channel when one active channel returns empty ASR', { timeout: 20000 }, async () => {
      configureLocalQueue('rec-stereo-partial')
      await configureStereo([true, true])
      mockExecFile.mockImplementation((_command: string, args: string[]) => {
        const path = String(args[3])
        return makeFakeChildProcess(JSON.stringify(path.includes('stereo-track-0.wav')
          ? { text: '', language: 'es' }
          : {
              segments: [{ speaker: 'Speaker 1', start: 8, end: 13, text: 'La segunda fuente confirma la reunión.' }],
              language: 'es'
            }))
      })
      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')
      startTranscriptionProcessor()
      try {
        await vi.waitFor(() => {
          expect(mockInsertTranscript).toHaveBeenCalledWith(expect.objectContaining({
            recording_id: 'rec-stereo-partial',
            full_text: expect.stringContaining('[Channel 2] La segunda fuente confirma la reunión.')
          }))
          expect(mockUpdateRecordingStatus).toHaveBeenCalledWith('rec-stereo-partial', 'complete')
        }, { timeout: 15000, interval: 25 })
      } finally {
        stopTranscriptionProcessor()
      }

      expect(mockExecFile).toHaveBeenCalledTimes(2)
      expect(mockUpdateRecordingStatus).not.toHaveBeenCalledWith('rec-stereo-partial', 'no_speech')
    })
  })

  describe('vibevoice provider', () => {
    it('transcribes via the vibevoice backend and stores speaker-labelled segments', { timeout: 20000 }, async () => {
      mockConfig = {
        transcription: {
          provider: 'vibevoice',
          geminiApiKey: '',
          geminiModel: 'gemini-2.0-flash',
          language: 'auto',
          localAsrPath: 'G:\\Code\\claude-plugins\\plugins\\mcp-asr',
          localAsrVocabularyFile: 'vocabulary.json',
          localAsrDiarize: true,
          localAsrNumBeams: 5
        }
      } as typeof mockConfig
      mockGetQueueItems.mockImplementation((status?: string) => {
        if (status === 'pending') {
          return [{
            id: 'queue-vv',
            recording_id: 'rec-vv',
            filename: 'vv.wav',
            status: 'pending',
            attempts: 0
          }]
        }
        return []
      })
      mockGetRecordingById.mockReturnValue({
        id: 'rec-vv',
        filename: 'vv.wav',
        file_path: 'G:\\Recordings\\vv.wav',
        status: 'complete'
      })
      let capturedArgs: string[] = []
      mockExecFile.mockImplementation((_cmd: string, args: string[]) => {
        capturedArgs = args
        return makeFakeChildProcess(JSON.stringify({
          segments: [
            { speaker: 'Speaker 0', start: 0, end: 2.5, text: 'Hola equipo.' },
            { speaker: 'Speaker 1', start: 2.5, end: 5, text: 'Revisamos el plan.' }
          ],
          language: 'es',
          num_speakers: 2,
          duration_seconds: 5,
          processing_time_seconds: 2
        }))
      })

      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')

      startTranscriptionProcessor()
      try {
        // Bounded wait on the terminal effects — a fixed sleep flakes under
        // full-suite load (see the BUG-TX-001 test above for the mechanism).
        await vi.waitFor(() => {
          expect(mockExecFile).toHaveBeenCalled()
          expect(capturedArgs).toContain('--backend')
          expect(capturedArgs).toContain('vibevoice')
          expect(mockInsertTranscript).toHaveBeenCalledWith(expect.objectContaining({
            recording_id: 'rec-vv',
            full_text: 'Speaker 0: Hola equipo.\nSpeaker 1: Revisamos el plan.',
            transcription_provider: 'vibevoice',
            transcription_model: 'microsoft/VibeVoice-ASR'
          }))
          expect(mockUpdateRecordingStatus).toHaveBeenCalledWith('rec-vv', 'complete')
        }, { timeout: 15000, interval: 25 })
      } finally {
        stopTranscriptionProcessor()
      }
    })

    it('honours a per-queue-item provider override over the global default', { timeout: 20000 }, async () => {
      // Global default is local-asr, but the queue item requests vibevoice.
      mockConfig = {
        transcription: {
          provider: 'local-asr',
          geminiApiKey: '',
          geminiModel: 'gemini-2.0-flash',
          language: 'auto',
          localAsrPath: 'G:\\Code\\claude-plugins\\plugins\\mcp-asr',
          localAsrVocabularyFile: 'vocabulary.json',
          localAsrDiarize: true,
          localAsrNumBeams: 5
        }
      } as typeof mockConfig
      mockGetQueueItems.mockImplementation((status?: string) => {
        if (status === 'pending') {
          return [{
            id: 'queue-ovr',
            recording_id: 'rec-ovr',
            filename: 'ovr.wav',
            status: 'pending',
            attempts: 0,
            provider: 'vibevoice'
          }]
        }
        return []
      })
      mockGetRecordingById.mockReturnValue({
        id: 'rec-ovr',
        filename: 'ovr.wav',
        file_path: 'G:\\Recordings\\ovr.wav',
        status: 'complete'
      })
      let capturedArgs: string[] = []
      mockExecFile.mockImplementation((_cmd: string, args: string[]) => {
        capturedArgs = args
        return makeFakeChildProcess(JSON.stringify({
          segments: [{ speaker: 'Speaker 0', start: 0, end: 1, text: 'Bonjour' }],
          language: 'fr'
        }))
      })

      const { startTranscriptionProcessor, stopTranscriptionProcessor } = await import('../transcription')
      startTranscriptionProcessor()
      try {
        // Bounded wait on the terminal effects — a fixed sleep flakes under
        // full-suite load (see the BUG-TX-001 test above for the mechanism).
        await vi.waitFor(() => {
          expect(capturedArgs).toContain('--backend')
          expect(capturedArgs).toContain('vibevoice')
          expect(mockInsertTranscript).toHaveBeenCalledWith(expect.objectContaining({
            recording_id: 'rec-ovr',
            transcription_provider: 'vibevoice'
          }))
        }, { timeout: 15000, interval: 25 })
      } finally {
        stopTranscriptionProcessor()
      }
    })
  })
})

describe('extractAnalysisJson — Gemini JSON repair', () => {
  it('parses already-valid JSON unchanged (fast path)', async () => {
    const { extractAnalysisJson } = await import('../transcription')
    const valid = JSON.stringify({
      summary: 'El equipo revisó el presupuesto.',
      action_items: ['Enviar el informe'],
      topics: ['presupuesto'],
      language: 'es'
    })
    const parsed = extractAnalysisJson(valid)
    expect(parsed).not.toBeNull()
    expect(parsed?.summary).toBe('El equipo revisó el presupuesto.')
    expect(parsed?.action_items).toEqual(['Enviar el informe'])
  })

  it('repairs an unescaped inner double-quote inside a string value', async () => {
    const { extractAnalysisJson } = await import('../transcription')
    // Gemini json-mode emits Spanish text with raw inner quotes it fails to escape.
    // This is the exact SSTOP/valid-head payload seen in the live logs.
    const payload = `{
  "summary": "El cliente dijo "no" y el equipo siguió adelante con la propuesta",
  "action_items": ["Redactar el documento de diseño"],
  "topics": ["propuesta comercial"],
  "language": "es"
}`
    // Sanity: the raw payload must genuinely be invalid JSON (proves repair, not luck).
    expect(() => JSON.parse(payload)).toThrow()

    const parsed = extractAnalysisJson(payload)
    expect(parsed).not.toBeNull()
    expect(parsed?.summary).toBe('El cliente dijo "no" y el equipo siguió adelante con la propuesta')
    expect(parsed?.action_items).toEqual(['Redactar el documento de diseño'])
    expect(parsed?.language).toBe('es')
  })

  it('repairs multiple inner quotes across several string values', async () => {
    const { extractAnalysisJson } = await import('../transcription')
    const payload = `{
  "summary": "Se mencionó el proyecto "Fénix" varias veces",
  "action_items": ["Escribir la nota titulada "Resumen final""],
  "language": "es"
}`
    const parsed = extractAnalysisJson(payload)
    expect(parsed).not.toBeNull()
    expect(parsed?.summary).toBe('Se mencionó el proyecto "Fénix" varias veces')
    expect(parsed?.action_items).toEqual(['Escribir la nota titulada "Resumen final"'])
  })

  it('repairs raw control characters (newline/tab) inside a string value', async () => {
    const { extractAnalysisJson } = await import('../transcription')
    // Raw newline (0x0A) and tab (0x09) inside a string are illegal in JSON.
    const payload = '{\n  "summary": "Primera línea\nSegunda línea\tcon tab",\n  "language": "es"\n}'
    expect(() => JSON.parse(payload)).toThrow()

    const parsed = extractAnalysisJson(payload)
    expect(parsed).not.toBeNull()
    expect(parsed?.summary).toBe('Primera línea\nSegunda línea\tcon tab')
  })

  it('strips a trailing comma before a closing brace/bracket', async () => {
    const { extractAnalysisJson } = await import('../transcription')
    const payload = `{
  "summary": "Resumen breve",
  "topics": ["uno", "dos",],
  "language": "es",
}`
    expect(() => JSON.parse(payload)).toThrow()

    const parsed = extractAnalysisJson(payload)
    expect(parsed).not.toBeNull()
    expect(parsed?.topics).toEqual(['uno', 'dos'])
    expect(parsed?.summary).toBe('Resumen breve')
  })

  it('repairs an inner quote inside a ```json fenced block', async () => {
    const { extractAnalysisJson } = await import('../transcription')
    const payload = '```json\n{\n  "summary": "Dijo "hola" al entrar",\n  "language": "es"\n}\n```'
    const parsed = extractAnalysisJson(payload)
    expect(parsed).not.toBeNull()
    expect(parsed?.summary).toBe('Dijo "hola" al entrar')
  })

  it('returns null for genuinely unparseable input', async () => {
    const { extractAnalysisJson } = await import('../transcription')
    expect(extractAnalysisJson('this is not json at all, just prose')).toBeNull()
    expect(extractAnalysisJson('')).toBeNull()
    expect(extractAnalysisJson('{ "summary": ')).toBeNull()
  })

  // F16/spec-001: the value/value_reasons/value_confidence fields ride the
  // SAME analysis JSON payload — extractAnalysisJson needs no parser change
  // for them to flow through (TranscriptAnalysis just gained three optional
  // fields), but this proves it end-to-end rather than assuming it.
  it('passes value/value_reasons/value_confidence through unchanged when present', async () => {
    const { extractAnalysisJson } = await import('../transcription')
    const payload = JSON.stringify({
      summary: 'Charla informal en la cocina.',
      language: 'es',
      value: 'none',
      value_reasons: ['personal_family', 'background_ambient'],
      value_confidence: 0.87
    })
    const parsed = extractAnalysisJson(payload)
    expect(parsed).not.toBeNull()
    expect(parsed?.value).toBe('none')
    expect(parsed?.value_reasons).toEqual(['personal_family', 'background_ambient'])
    expect(parsed?.value_confidence).toBe(0.87)
  })

  it('leaves value fields absent (not defaulted) when the model omits them', async () => {
    const { extractAnalysisJson } = await import('../transcription')
    const payload = JSON.stringify({ summary: 'Reunion de trabajo.', language: 'es' })
    const parsed = extractAnalysisJson(payload)
    expect(parsed).not.toBeNull()
    expect(parsed?.value).toBeUndefined()
    expect(parsed?.value_reasons).toBeUndefined()
    expect(parsed?.value_confidence).toBeUndefined()
  })

  it('survives the same unescaped-inner-quote repair pass alongside value fields', async () => {
    const { extractAnalysisJson } = await import('../transcription')
    const payload = `{
  "summary": "El cliente dijo "no" y el equipo siguio adelante",
  "value": "low",
  "value_reasons": ["off_topic_chatter"],
  "value_confidence": 0.4
}`
    const parsed = extractAnalysisJson(payload)
    expect(parsed).not.toBeNull()
    expect(parsed?.value).toBe('low')
    expect(parsed?.value_reasons).toEqual(['off_topic_chatter'])
  })
})

describe('repairJsonString — bracket balancing (ISSUE-9)', () => {
  it('leaves already-balanced JSON structurally intact', async () => {
    const { repairJsonString } = await import('../transcription')
    const valid = '{"a":[1,2],"b":{"c":3},"d":["x","y"]}'
    expect(repairJsonString(valid)).toBe(valid)
    expect(JSON.parse(repairJsonString(valid))).toEqual(JSON.parse(valid))
  })

  it('appends a missing trailing ] to an unclosed array', async () => {
    const { repairJsonString } = await import('../transcription')
    // Object + its enclosing array both left unclosed (final `}]` dropped).
    const broken = '[{"type":"action_items","suggestedRecipients":["Fer","Gastón","Valentina"]'
    expect(() => JSON.parse(broken)).toThrow()
    const parsed = JSON.parse(repairJsonString(broken))
    expect(parsed).toEqual([
      { type: 'action_items', suggestedRecipients: ['Fer', 'Gastón', 'Valentina'] }
    ])
  })

  it('corrects a top-level array closed with } instead of ] (the live tail)', async () => {
    const { repairJsonString } = await import('../transcription')
    // Exact live shape: inner array closes fine, object closes fine, but the
    // top-level array is closed with `}` instead of `]`.
    const broken = '[{"type":"follow_up_work","suggestedRecipients":["Fer","Gastón","Valentina"]}}'
    expect(() => JSON.parse(broken)).toThrow()
    const parsed = JSON.parse(repairJsonString(broken))
    expect(parsed).toEqual([
      { type: 'follow_up_work', suggestedRecipients: ['Fer', 'Gastón', 'Valentina'] }
    ])
  })

  it('balances a mismatched closer in a nested structure', async () => {
    const { repairJsonString } = await import('../transcription')
    // Inner array closed with `}` (should be `]`); outer object then truncated.
    const broken = '{"summary":"ok","items":["uno","dos"}'
    expect(() => JSON.parse(broken)).toThrow()
    const parsed = JSON.parse(repairJsonString(broken))
    expect(parsed).toEqual({ summary: 'ok', items: ['uno', 'dos'] })
  })

  it('drops a dangling trailing comma before appending the missing closer', async () => {
    const { repairJsonString } = await import('../transcription')
    const broken = '{"topics":["uno","dos",'
    const parsed = JSON.parse(repairJsonString(broken))
    expect(parsed).toEqual({ topics: ['uno', 'dos'] })
  })

  it('flows through extractAnalysisJson for a mismatched inner array closer', async () => {
    const { extractAnalysisJson } = await import('../transcription')
    // Inner topics array closed with `}` instead of `]`; repair corrects it and
    // extractAnalysisJson recovers the object.
    const payload = '{"summary":"Resumen","topics":["a","b"}}'
    const parsed = extractAnalysisJson(payload)
    expect(parsed).not.toBeNull()
    expect(parsed?.summary).toBe('Resumen')
    expect(parsed?.topics).toEqual(['a', 'b'])
  })

  // Inverse of the missing-closer case: Gemini appends an EXTRA closer after
  // otherwise-valid JSON. Live error: "Unexpected non-whitespace character after
  // JSON at position 4485", tail `..."\n}\n}`.
  it('drops an extra trailing } after a complete object', async () => {
    const { repairJsonString } = await import('../transcription')
    const broken = '{"summary":"ok","topics":["a"]}\n}'
    expect(() => JSON.parse(broken)).toThrow()
    expect(JSON.parse(repairJsonString(broken))).toEqual({ summary: 'ok', topics: ['a'] })
  })

  it('drops an extra trailing ] after a complete array', async () => {
    const { repairJsonString } = await import('../transcription')
    const broken = '["a","b"]]'
    expect(() => JSON.parse(broken)).toThrow()
    expect(JSON.parse(repairJsonString(broken))).toEqual(['a', 'b'])
  })

  it('drops text-after-JSON garbage once the root value has closed', async () => {
    const { repairJsonString } = await import('../transcription')
    const broken = '{"summary":"done"} Nota: comentario extra del modelo.'
    expect(() => JSON.parse(broken)).toThrow()
    expect(JSON.parse(repairJsonString(broken))).toEqual({ summary: 'done' })
  })

  it('flows through extractAnalysisJson for an extra trailing brace (the live tail)', async () => {
    const { extractAnalysisJson } = await import('../transcription')
    const payload = '{"summary":"Resumen","language":"es"}\n}'
    const parsed = extractAnalysisJson(payload)
    expect(parsed).not.toBeNull()
    expect(parsed?.summary).toBe('Resumen')
    expect(parsed?.language).toBe('es')
  })
})

// Recency-first queue ordering (orderPendingForProcessing) is covered in the
// lightweight queue-ordering.test.ts — kept separate so those tests don't share
// this file's worker, which OOMs at collection under Node 26 / vitest 4.

// Pipeline fixtures do not contain audio bytes; durable replay is exercised against SQLite separately.
vi.mock('../stage-checkpoints', () => ({
  readStageCheckpoint: () => undefined,
  saveStageCheckpoint: () => {},
  audioFingerprint: async () => 'fixture-audio-hash',
  stageFingerprint: (...inputs: unknown[]) => JSON.stringify(inputs),
  checkpointStage: async (id: string, stage: string, hash: string, action: () => Promise<unknown>) => {
    if (stage !== 'quiet-audio-probe') return action()
    const key = `${id}:${stage}:${hash}`
    if (mockQuietProbeCheckpoints.has(key)) return mockQuietProbeCheckpoints.get(key)
    const result = await action()
    mockQuietProbeCheckpoints.set(key, result)
    return result
  }
}))

vi.mock('../provider-checkpoints', () => ({
  providerCheckpoints: () => ({ execute: async (_key: string, request: () => Promise<unknown>) => request() })
}))

it('does not pause an empty queue because Gemini has no key', async () => {
  mockConfig.transcription.provider = 'gemini'
  mockConfig.transcription.geminiApiKey = ''
  // Its own empty queue: run alone, it used to read whatever an earlier test left.
  mockGetQueueItems.mockReturnValue([])
  // A developer's brains.json cannot make the key look configured.
  vi.resetModules()
  vi.doMock('../brains/brain-credential-store', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../brains/brain-credential-store')>()),
    getBrainCredentialStore: () => ({ getSecret: () => null })
  }))
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const { processQueueManually, getQueueState } = await import('../transcription')
  await processQueueManually()
  await processQueueManually()
  expect(warn.mock.calls.filter(c => String(c[0]).includes('no Gemini key'))).toHaveLength(0)
  expect(error.mock.calls.filter(c => String(c[0]).includes('key not configured'))).toHaveLength(0)
  expect(getQueueState().pauseReason).toBeNull()
  expect(mockUpdateQueueItem.mock.calls.some((call: any[]) => call[1] === 'failed')).toBe(false)
  warn.mockRestore(); error.mockRestore()
  vi.doUnmock('../brains/brain-credential-store')
})
