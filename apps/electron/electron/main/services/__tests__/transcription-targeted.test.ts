/**
 * Directed transcription: the brain API's POST /transcriptions admits named
 * recordings, and only those.
 *
 * 15-oct-2026: Rec08 and Rec09 of 13-oct sat downloaded with no queue row and
 * agents had no way to ask for them (the bridge's `raw` was removed on 22-sep).
 * The route is that way; these tests hold its admission rules.
 *
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { RoutingPolicy } from '../../../../src/shared/transcription-routing'

const runtime = vi.hoisted(() => ({ key: 'test-key', fallback: undefined as boolean | undefined,
  policy: undefined as RoutingPolicy | undefined }))
vi.mock('../config', () => ({
  getConfig: () => ({ features: undefined, transcription: { autoTranscribe: false, provider: 'gemini',
    engineFallbackEnabled: runtime.fallback, routingPolicy: runtime.policy, modelHostUrl: 'https://paired.invalid', modelHostToken: 'mock' } })
}))
vi.mock('@hidock/transcription', () => ({ GeminiEngine: class {}, TranscriptionCancelledError: class extends Error {} }))
vi.mock('@google/generative-ai', () => ({ GoogleGenerativeAI: class {} }))
vi.mock('../brains', () => ({ getBrainRegistry: vi.fn(), resolveGeminiApiKey: vi.fn(() => runtime.key) }))
vi.mock('../model-host-client', () => ({ checkModelHost: vi.fn(), checkModelHostDetailed: vi.fn(async () => ({ health: { state: 'paused' } })) }))
vi.mock('../stored-audio-channels', async (importOriginal) => ({ ...await importOriginal<typeof import('../stored-audio-channels')>(),
  inspectStoredAudio: async (path: string) => ({ channels: path === 'rec-b.wav' ? 2 : 1, durationSeconds: 600 }) }))
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }))
vi.mock('../vector-store', () => ({ getVectorStore: vi.fn() }))
vi.mock('../knowledge-graph-service', () => ({ removeRecordingFromGraph: vi.fn() }))
vi.mock('../timeline-analysis', () => ({ analyzeTimeline: vi.fn() }))
vi.mock('../org-reconciler', () => ({ applyTranscriptEntities: vi.fn() }))
vi.mock('../self-identification', () => ({ runSelfIdentificationForRecording: vi.fn() }))
vi.mock('../speaker-inference', () => ({ runSpeakerInference: vi.fn() }))
vi.mock('../embeddings', () => ({ getEmbeddingsService: vi.fn() }))
vi.mock('../knowledge-capture-backfill', () => ({
  ensureKnowledgeCaptureForRecording: vi.fn()
}))
vi.mock('../activity-log', () => ({ emitActivityLog: vi.fn() }))
vi.mock('../value-classification', () => ({
  applyCaptureValueClassification: vi.fn(),
  parseValueClassification: vi.fn(),
  classifyByDuration: vi.fn(),
  neutralizeDelimiters: vi.fn()
}))

const eligible = vi.hoisted(() => ({ ids: new Set<string>() }))
vi.mock('../recording-eligibility', () => ({
  isRecordingEligible: (id: string) => eligible.ids.has(id),
  isRecordingTranscribable: (id: string) => eligible.ids.has(id)
}))

const receipts = vi.hoisted(() => new Map<string, { fingerprint: string; jobs: unknown[] }>())
vi.mock('../targeted-request-store', () => ({
  admittedTargetedQueueIds: () => new Set(),
  requestFingerprint: (ids: string[], provider: string) => `${[...ids].sort().join(',')}|${provider}`,
  findTargetedReceipt: (requestId: string, fingerprint: string) => {
    const receipt = receipts.get(requestId)
    if (receipt && receipt.fingerprint !== fingerprint) throw new Error('requestId already used with different parameters')
    return receipt
  },
  saveTargetedReceipt: (requestId: string, receipt: { fingerprint: string; jobs: unknown[] }) => {
    receipts.set(requestId, JSON.parse(JSON.stringify(receipt)))
  }
}))

const dbSpies = vi.hoisted(() => {
  const names = [
    'addToQueue', 'getRecordingById', 'resolveRecordingId', 'updateRecordingTranscriptionStatus',
    'getOwnedPipelineRecordings', 'holdQueueItemForEngine',
    'updateRecordingStatus', 'insertTranscript', 'getQueueItems', 'updateQueueItem',
    'updateQueueProgress', 'getMeetingById', 'findCandidateMeetingsForRecording',
    'addRecordingMeetingCandidate', 'linkRecordingToMeeting', 'updateKnowledgeCaptureTitle',
    'removeFromQueueByRecordingId', 'cancelPendingTranscriptions', 'run', 'runInTransaction',
    'saveDatabase', 'queryOne', 'queryAll', 'acquireTranscriptionLock', 'releaseTranscriptionLock',
    'clearStaleTranscriptionLock', 'resetStuckTranscriptions', 'getActiveProcessingRunsForRecording',
    'enrichRecordingScheduleMetadata', 'createProcessingRun', 'completeProcessingRun', 'failProcessingRun'
  ]
  const spies: Record<string, ReturnType<typeof import('vitest').vi.fn>> = {}
  return { names, spies }
})
vi.mock('../database', () => {
  const mod: Record<string, unknown> = {}
  for (const name of dbSpies.names) mod[name] = dbSpies.spies[name] = vi.fn()
  return mod
})

const attempts = vi.hoisted(() => ({ byRecording: new Map<string, unknown[]>() }))
vi.mock('../transcription-attempts-store', () => ({
  recordTranscriptionAttempt: vi.fn(),
  getTranscriptionAttempts: (id: string) => attempts.byRecording.get(id) ?? [],
}))

import { checkRecordingRouting, processQueueManually, retryRecordingWithRouting,
  submitTargetedTranscriptions, targetedTranscriptionStatus } from '../transcription'

const db = dbSpies.spies

beforeEach(() => {
  for (const spy of Object.values(db)) spy.mockReset()
  receipts.clear()
  runtime.key = 'test-key'
  runtime.fallback = undefined
  runtime.policy = undefined
  eligible.ids = new Set(['rec-new', 'rec-done', 'rec-b'])
  db['getQueueItems'].mockReturnValue([])
  db['getRecordingById'].mockImplementation((id: string) =>
    ({ id, file_path: `${id}.wav`, transcription_status: id === 'rec-done' ? 'complete' : 'none' }))
  db['queryOne'].mockImplementation((sql: string, params: string[]) =>
    sql.includes('FROM transcripts') && params[0] === 'rec-done' ? { id: 'trans-rec-done' } : undefined)
  db['queryAll'].mockReturnValue([])
  db['acquireTranscriptionLock'].mockReturnValue(true)
  db['releaseTranscriptionLock'].mockReturnValue(true)
  db['runInTransaction'].mockImplementation((fn: () => unknown) => fn())
  db['addToQueue'].mockImplementation((id: string) => `q-${id}`)
  db['getOwnedPipelineRecordings'].mockReturnValue([])
})

/** The directed run starts asynchronously; let it reach its finally block. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('submitTargetedTranscriptions', () => {
  it('uses the configured engine chain when the caller omits a provider', async () => {
    const result = submitTargetedTranscriptions(['rec-new'], undefined, 'req-configured-chain')
    expect(result.jobs[0].status).toBe('pending')
    expect(db['addToQueue']).toHaveBeenCalledWith('rec-new', undefined)
    await settle()
  })

  it.each(['local-asr', 'remote-worker'])('queues a recording with %s and frees the lock after', async (provider) => {
    const result = submitTargetedTranscriptions(['rec-new'], provider, 'req-1')
    expect(result.jobs).toEqual([{ recordingId: 'rec-new', queueItemId: 'q-rec-new', status: 'pending' }])
    expect(db['addToQueue']).toHaveBeenCalledWith('rec-new', provider)
    await settle()
    expect(db['releaseTranscriptionLock']).toHaveBeenCalledWith(db['acquireTranscriptionLock'].mock.calls[0][0])
  })

  it('refuses the whole request when one id is ineligible, before admitting anything', () => {
    expect(() => submitTargetedTranscriptions(['rec-new', 'rec-personal'], undefined, 'req-2')).toThrow(/unavailable or ineligible/)
    expect(db['addToQueue']).not.toHaveBeenCalled()
    expect(db['acquireTranscriptionLock']).not.toHaveBeenCalled()
  })

  it('refuses a new directed remote upload while a previous upload is unconfirmed', () => {
    db['queryAll'].mockReturnValueOnce([{ request_key: 'previous', identity_json: '{"observedStatus":"running"}' }])
    expect(() => submitTargetedTranscriptions(['rec-new'], 'remote-worker', 'req-unconfirmed')).toThrow(/previous upload is unconfirmed/)
    expect(db['addToQueue']).not.toHaveBeenCalled()
    expect(db['acquireTranscriptionLock']).not.toHaveBeenCalled()
  })

  it('leaves a transcribed recording alone and takes no lock', () => {
    const result = submitTargetedTranscriptions(['rec-done'], undefined, 'req-3')
    expect(result.jobs).toEqual([{ recordingId: 'rec-done', status: 'already-transcribed' }])
    expect(db['addToQueue']).not.toHaveBeenCalled()
    expect(db['acquireTranscriptionLock']).not.toHaveBeenCalled()
  })

  it('admits a legacy complete recording when no nonblank transcript exists', async () => {
    db['queryOne'].mockImplementation((sql: string) =>
      sql.includes('FROM transcripts') && !sql.includes('trim(coalesce(full_text') ? { id: 'blank-transcript' } : undefined)
    const result = submitTargetedTranscriptions(['rec-done'], 'remote-worker', 'req-legacy-complete')
    expect(result.jobs).toEqual([{ recordingId: 'rec-done', queueItemId: 'q-rec-done', status: 'pending' }])
    await settle()
    expect(submitTargetedTranscriptions(['rec-done'], 'remote-worker', 'req-legacy-complete').replayed).toBe(true)
    expect(db['addToQueue']).toHaveBeenCalledTimes(1)
  })

  it('keeps a verified no-speech outcome terminal without saved text', () => {
    db['getRecordingById'].mockReturnValue({ id: 'rec-new', file_path: 'rec-new.wav', transcription_status: 'no_speech' })
    expect(submitTargetedTranscriptions(['rec-new'], 'remote-worker', 'req-no-speech').jobs)
      .toEqual([{ recordingId: 'rec-new', status: 'already-transcribed' }])
    expect(db['addToQueue']).not.toHaveBeenCalled()
  })

  it('reports a recording already in the queue instead of adding a second row', () => {
    db['getQueueItems'].mockReturnValue([{ id: 'q-old', recording_id: 'rec-new', status: 'pending', provider: null }])
    db['acquireTranscriptionLock'].mockReturnValue(false)
    expect(() => submitTargetedTranscriptions(['rec-new', 'rec-b'], undefined, 'req-4')).toThrow(/busy/)
    expect(db['addToQueue']).not.toHaveBeenCalled()
  })

  it('refuses an orphaned processing row instead of answering 202 for nothing', () => {
    db['getQueueItems'].mockReturnValue([{ id: 'q-old', recording_id: 'rec-new', status: 'processing', provider: null }])
    expect(() => submitTargetedTranscriptions(['rec-new'], undefined, 'req-8')).toThrow(/orphaned processing row/)
    expect(db['acquireTranscriptionLock']).not.toHaveBeenCalled()
  })

  it('refuses a recording queued with a different provider', () => {
    db['getQueueItems'].mockReturnValue([{ id: 'q-old', recording_id: 'rec-new', status: 'pending', provider: 'gemini' }])
    expect(() => submitTargetedTranscriptions(['rec-new'], 'local-asr', 'req-5')).toThrow(/different provider/)
  })

  it('answers a repeated request id from its receipt without queueing again', async () => {
    submitTargetedTranscriptions(['rec-new'], undefined, 'req-6')
    await settle()
    db['getQueueItems'].mockReturnValue([{ id: 'q-rec-new', recording_id: 'rec-new', status: 'failed', provider: null }])
    const again = submitTargetedTranscriptions(['rec-new'], undefined, 'req-6')
    expect(again.replayed).toBe(true)
    // The replay reports where the row is now, not the `pending` of the receipt.
    expect(again.jobs).toEqual([{ recordingId: 'rec-new', queueItemId: 'q-rec-new', status: 'failed' }])
    db['getQueueItems'].mockReturnValue([])
    expect(submitTargetedTranscriptions(['rec-new'], undefined, 'req-6').jobs[0].status).toBe('gone')
    expect(db['addToQueue']).toHaveBeenCalledTimes(1)
    expect(() => submitTargetedTranscriptions(['rec-b'], undefined, 'req-6')).toThrow(/different parameters/)
  })

  it('rejects an unknown provider and a malformed request id', () => {
    expect(() => submitTargetedTranscriptions(['rec-new'], 'whisper', 'req-7')).toThrow(/Unsupported/)
    expect(() => submitTargetedTranscriptions(['rec-new'], undefined, 'bad id!')).toThrow(/requestId/)
    expect(db['addToQueue']).not.toHaveBeenCalled()
  })
})

describe('targetedTranscriptionStatus', () => {
  it('answers only for eligible recordings, with their queue jobs and engine attempts', () => {
    const geminiQuota = { engine: 'configured:gemini', attempt: 1, outcome: 'failed', errorClass: 'quota', message: '429', startedAt: '2026-10-16T10:00:00.000Z', durationMs: 900, waitedSeconds: 0, queueItemId: 'q1' }
    attempts.byRecording.set('rec-new', [geminiQuota])
    db['getQueueItems'].mockReturnValue([
      { id: 'q1', recording_id: 'rec-new', status: 'failed', progress: 20, provider: null, error_message: 'Provider response retained' },
      { id: 'q2', recording_id: 'rec-personal', status: 'pending', progress: 0, provider: null, error_message: null }
    ])
    expect(targetedTranscriptionStatus(['rec-new', 'rec-personal'])).toEqual([
      {
        recordingId: 'rec-new',
        transcriptionStatus: 'none',
        jobs: [{ id: 'q1', status: 'failed', progress: 20, provider: null, error: 'Provider response retained' }],
        attempts: [geminiQuota]
      }
    ])
  })
})

describe('policy recovery admission', () => {
  it('admits only the chosen recording and replays the durable receipt', async () => {
    db['getQueueItems'].mockReturnValue([{ id: 'other', recording_id: 'rec-b', status: 'pending', provider: null }])
    const receipt = await retryRecordingWithRouting('rec-new', 'recovery-1')
    expect(receipt).toEqual({ recordingId: 'rec-new', queueItemId: 'q-rec-new', status: 'pending' })
    await settle()
    expect(db['addToQueue']).toHaveBeenCalledExactlyOnceWith('rec-new', undefined)
    expect(db['updateQueueItem']).not.toHaveBeenCalled()
    db['getQueueItems'].mockReturnValue([{ id: 'q-rec-new', recording_id: 'rec-new', status: 'failed', provider: null }])
    await expect(retryRecordingWithRouting('rec-new', 'recovery-1')).resolves.toMatchObject({ status: 'failed', replayed: true })
    expect(db['addToQueue']).toHaveBeenCalledTimes(1)
  })

  it('offers a routing retry for a complete label without saved text', async () => {
    db['queryOne'].mockReturnValue(undefined)
    await expect(checkRecordingRouting('rec-done')).resolves.toMatchObject({ canRetry: true })
  })

  it('retains an unconfirmed job even if its creation response never returned an id', async () => {
    db['queryAll'].mockReturnValue([{ request_key: 'existing', identity_json: JSON.stringify({
      key: 'request-intent', request: { stage: 'transcription' }
    }) }])
    await expect(checkRecordingRouting('rec-new')).resolves.toMatchObject({
      canRetry: false, decision: { action: 'reconcile-remote' }
    })
    await expect(retryRecordingWithRouting('rec-new', 'recovery-2')).rejects.toThrow('previous upload is unconfirmed')
    expect(db['addToQueue']).not.toHaveBeenCalled()
  })
})

it('holds an unmatched recording for the configured Gemini key without holding the other row behind it', async () => {
  runtime.key = ''
  runtime.fallback = false
  runtime.policy = { version: 1, rules: [{ id: 'stereo', name: 'Stereo', input: 'recorded', audio: 'stereo',
    language: 'any', minDurationSeconds: 0, model: 'CohereLabs/cohere-transcribe-2.0-nano', busy: 'wait',
    allowCloudFallback: false, preserveStereo: true }] }
  db['getQueueItems'].mockImplementation((status?: string) => status && status !== 'pending' ? [] : [
    { id: 'mono', recording_id: 'rec-new', status: 'pending', provider: null },
    { id: 'stereo', recording_id: 'rec-b', status: 'pending', provider: null }
  ])
  await processQueueManually()
  expect(db['holdQueueItemForEngine']).toHaveBeenCalledWith('mono', expect.stringContaining('needs a Gemini API key'))
  expect(db['holdQueueItemForEngine']).toHaveBeenCalledWith('stereo', expect.stringContaining('The paired computer is paused'))
  expect(db['updateQueueItem']).not.toHaveBeenCalledWith('mono', 'failed', expect.anything())
})

it('keeps an unmatched default out of the chain while a prior remote upload is unconfirmed', async () => {
  db['queryAll'].mockReturnValue([{ request_key: 'uncertain', identity_json: JSON.stringify({
    id: 'a1234567-1234-1234-1234-123456789012', key: 'prior', request: { stage: 'transcription' }
  }) }])
  db['getQueueItems'].mockImplementation((status?: string) => status && status !== 'pending' ? [] : [
    { id: 'default', recording_id: 'rec-new', status: 'pending', provider: null }
  ])
  await processQueueManually()
  expect(db['updateQueueItem']).toHaveBeenCalledWith('default', 'failed', expect.stringContaining('previous upload is unconfirmed'))
  expect(db['createProcessingRun']).not.toHaveBeenCalled()
})
