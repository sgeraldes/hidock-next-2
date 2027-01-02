/**
 * IPC handlers for the transcription queue-control channels (pause/resume/
 * reorder/queueState). Verifies each channel is registered and delegates to the
 * main-process queue processor.
 *
 * @vitest-environment node
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ipcMain } from 'electron'
import { registerTranscriptionHandlers } from '../transcription-handlers'

vi.mock('../../services/config', () => ({ getConfig: () => ({ transcription: {} }) }))

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() }
}))

const mockPauseQueue = vi.fn()
const mockResumeQueue = vi.fn()
const mockReorderQueueItem = vi.fn()
const mockGetQueueState = vi.fn()
const mockRestartLocalStage = vi.fn()
const mockGetEngineChainAvailability = vi.fn()
const mockGetTranscriptionAttempts = vi.fn()
const mockRequestRemoteRecovery = vi.fn()
const mockRequestCompletedRecovery = vi.fn()
const mockNotifyRecovered = vi.fn()
vi.mock('../../services/remote-job-recovery', () => ({
  listInterruptedRemoteJobs: () => [],
  requestCompletedRemoteRecovery: (input: unknown) => mockRequestCompletedRecovery(input),
  requestInterruptedRemoteRecovery: (input: unknown) => mockRequestRemoteRecovery(input),
}))

vi.mock('../../services/transcription', () => ({
  notifyRecoveredRemoteTranscript: (recordingId: string) => mockNotifyRecovered(recordingId),
  pauseQueue: (...a: any[]) => mockPauseQueue(...a),
  resumeQueue: (...a: any[]) => mockResumeQueue(...a),
  reorderQueueItem: (...a: any[]) => mockReorderQueueItem(...a),
  getQueueState: (...a: any[]) => mockGetQueueState(...a),
  restartLocalStage: (...a: any[]) => mockRestartLocalStage(...a),
  getEngineChainAvailability: (...a: any[]) => mockGetEngineChainAvailability(...a),
  getTranscriptionAttempts: (...a: any[]) => mockGetTranscriptionAttempts(...a)
}))

const STATE = { paused: false, isProcessing: false, processingId: null, pendingCount: 0, processingCount: 0 }

describe('transcription-handlers', () => {
  let handlers: Record<string, (...args: any[]) => any> = {}

  beforeEach(() => {
    vi.clearAllMocks()
    handlers = {}
    vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: any) => {
      handlers[channel] = handler
      return undefined as any
    })
    mockPauseQueue.mockReturnValue({ ...STATE, paused: true })
    mockResumeQueue.mockReturnValue({ ...STATE, paused: false })
    mockGetQueueState.mockReturnValue({ ...STATE, pendingCount: 3 })
    registerTranscriptionHandlers()
  })

  it('registers queue-control and local-stage restart channels', () => {
    expect(Object.keys(handlers).sort()).toEqual([
      'recordings:checkRecordingRouting',
      'recordings:getRoutingPolicy',
      'recordings:retryRecordingWithRouting',
      'recordings:saveRoutingPolicy',
      'recordings:simulateRouting',
      'transcription:attempts',
      'transcription:engineAvailability',
      'transcription:importCompletedRemoteJobReceipt',
      'transcription:interrupted-remote',
      'transcription:pause',
      'transcription:queueState',
      'transcription:recover-completed-remote',
      'transcription:recover-remote',
      'transcription:reorder',
      'transcription:restartLocalStage',
      'transcription:resume'
    ])
  })

  it('accepts only an explicit recording, job UUID and positive observed revision for recovery', async () => {
    const input = { recordingId: 'rec', jobId: 'abeaab10-d552-419a-8ca2-e102306fb8ae', expectedRevision: 4 }
    mockRequestRemoteRecovery.mockReturnValue({ jobId: input.jobId, status: 'reconciling' })
    expect(await handlers['transcription:recover-remote'](null, { ...input, expectedRevision: -1 }))
      .toMatchObject({ success: false })
    expect(await handlers['transcription:recover-remote'](null, { ...input, hostUrl: 'https://example.test' }))
      .toMatchObject({ success: false })
    expect(mockRequestRemoteRecovery).not.toHaveBeenCalled()
    expect(await handlers['transcription:recover-remote'](null, input)).toMatchObject({ success: true })
    expect(mockRequestRemoteRecovery).toHaveBeenCalledExactlyOnceWith(input)
  })

  it('accepts only persisted identifiers for completed-result recovery and publishes the refresh', async () => {
    const input = { recordingId: 'rec', jobId: 'abeaab10-d552-419a-8ca2-e102306fb8ae', expectedRevision: 4 }
    const completed = { recordingId: input.recordingId, jobId: input.jobId, status: 'recovered' }
    mockRequestCompletedRecovery.mockResolvedValue(completed)
    expect(await handlers['transcription:recover-completed-remote'](null, { ...input, result: {} }))
      .toMatchObject({ success: false })
    expect(await handlers['transcription:recover-completed-remote'](null, input)).toMatchObject({ success: true })
    expect(mockRequestCompletedRecovery).toHaveBeenCalledExactlyOnceWith(input)
    expect(mockNotifyRecovered).toHaveBeenCalledExactlyOnceWith(input.recordingId)
  })

  it('runs a typed preview with draft conditions and rejects unexpected input', async () => {
    const sample = { input: 'recorded', audio: 'stereo', language: 'es', durationSeconds: 4020,
      host: 'ready', capabilityReady: true, cloud: 'billing' }
    const result = await handlers['recordings:simulateRouting'](null, { rules: [], sample })
    expect(result).toMatchObject({ success: true, data: { action: 'default' } })
    expect(await handlers['recordings:simulateRouting'](null, { rules: [], sample: { ...sample, host: 'invented' } }))
      .toMatchObject({ success: false })
    expect(await handlers['recordings:retryRecordingWithRouting'](null, { recordingId: 'rec-1', requestId: '!' }))
      .toMatchObject({ success: false })
  })

  it('distinguishes billing exhaustion, limits and unknown delivery in historical evidence', async () => {
    const row = { engine: 'gemini', attempt: 1, outcome: 'failed', startedAt: 't', durationMs: 1, waitedSeconds: 0 }
    mockGetTranscriptionAttempts.mockReturnValue([
      { ...row, message: 'HTTP 402' }, { ...row, message: 'HTTP 429' },
      { ...row, message: 'Audio receipt not confirmed' }, { ...row, message: 'Remote worker awaiting-upload; automatic retry disabled' },
      { ...row, message: 'Connection failed' }
    ])
    const attempts = await handlers['transcription:attempts'](null, 'rec-1')
    expect(attempts.map((attempt: { reason?: string }) => attempt.reason))
      .toEqual(['billing-depleted', 'rate-limited', 'upload-unconfirmed', 'upload-unconfirmed', undefined])
  })

  it('validates the local restart and reports a supervisor refusal', async () => {
    expect((await handlers['transcription:restartLocalStage'](null, '')).success).toBe(false)
    expect(mockRestartLocalStage).not.toHaveBeenCalled()
    mockRestartLocalStage.mockRejectedValueOnce(new Error('Previous worker has not exited'))
    expect(await handlers['transcription:restartLocalStage'](null, 'recording')).toEqual({
      success: false, error: 'Previous worker has not exited' })
  })

  it('transcription:pause delegates to pauseQueue and returns its state', async () => {
    const result = await handlers['transcription:pause'](null)
    expect(mockPauseQueue).toHaveBeenCalledTimes(1)
    expect(result.paused).toBe(true)
  })

  it('transcription:resume delegates to resumeQueue', async () => {
    const result = await handlers['transcription:resume'](null)
    expect(mockResumeQueue).toHaveBeenCalledTimes(1)
    expect(result.paused).toBe(false)
  })

  it('transcription:reorder validates input and forwards recordingId + direction', async () => {
    await handlers['transcription:reorder'](null, { recordingId: 'rec-1', direction: 'up' })
    expect(mockReorderQueueItem).toHaveBeenCalledWith('rec-1', 'up')
  })

  it('transcription:reorder ignores an invalid direction (no reorder call)', async () => {
    const result = await handlers['transcription:reorder'](null, { recordingId: 'rec-1', direction: 'sideways' })
    expect(mockReorderQueueItem).not.toHaveBeenCalled()
    // Falls back to the current queue state rather than throwing.
    expect(result.pendingCount).toBe(3)
  })

  it('transcription:queueState returns the current snapshot', async () => {
    const result = await handlers['transcription:queueState'](null)
    expect(mockGetQueueState).toHaveBeenCalled()
    expect(result.pendingCount).toBe(3)
  })

  it('answers the engine chain availability as main computes it', async () => {
    mockGetEngineChainAvailability.mockResolvedValue([{ entry: 'gemini', label: 'Gemini · cloud', unavailableReason: null }])
    expect(await handlers['transcription:engineAvailability'](null)).toEqual([{ entry: 'gemini', label: 'Gemini · cloud', unavailableReason: null }])
  })

  it('validates the recording id and keeps queue row ids out of the attempts answer', async () => {
    mockGetTranscriptionAttempts.mockReturnValue([{ queueItemId: 'q1', engine: 'gemini', attempt: 1, outcome: 'failed', startedAt: 't', durationMs: 1, waitedSeconds: 0 }])
    expect(await handlers['transcription:attempts'](null, 'rec-1')).toEqual([{ engine: 'gemini', attempt: 1, outcome: 'failed', startedAt: 't', durationMs: 1, waitedSeconds: 0 }])
    expect(mockGetTranscriptionAttempts).toHaveBeenCalledWith('rec-1')
    await expect(handlers['transcription:attempts'](null, '')).rejects.toThrow()
  })
})
