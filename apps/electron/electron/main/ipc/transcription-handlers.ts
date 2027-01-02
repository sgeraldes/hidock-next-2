/**
 * Transcription queue-control IPC handlers.
 *
 * These expose the MAIN-PROCESS transcription queue processor to the renderer's
 * Operations dock:
 *
 *   - transcription:pause / transcription:resume  Queue-level pause. Pause stops
 *       DEQUEUING new items; an item already in flight finishes normally (a live
 *       model request cannot be aborted mid-call). Resume continues where it left.
 *   - transcription:reorder                       Apply a user prioritize (up) or
 *       deprioritize (down) intent. Main is the source of truth for the actual
 *       processing order (queuePriorityRank); it echoes queue state back so every
 *       renderer reflects the change.
 *   - transcription:queueState                    Pull the current queue snapshot
 *       (paused? which id is processing? pending/processing counts). Main also
 *       PUSHES this same shape on 'transcription:queueState' whenever it changes.
 *   - transcription:engineAvailability            The engine chain from Settings and
 *       whether each engine could run now (key present, host answering, runner found).
 *   - transcription:attempts                      Every engine attempt of one recording.
 *
 * (The pre-existing transcription:cancel / cancelAll / getQueue / updateQueueItem
 * channels live in recording-handlers.ts and are unchanged.)
 */

import { ipcMain } from 'electron'
import { z } from 'zod'
import {
  pauseQueue,
  resumeQueue,
  reorderQueueItem,
  getQueueState,
  restartLocalStage,
  getEngineChainAvailability,
  getTranscriptionAttempts,
  checkRecordingRouting,
  retryRecordingWithRouting,
  notifyRecoveredRemoteTranscript,
  type TranscriptionQueueState
} from '../services/transcription'
import { transcriptionAttemptReason, type EngineAvailability, type TranscriptionAttemptView } from '../../../src/shared/transcription-engines'
import { importCompletedRemoteJobReceipt, importCompletedOriginalStereoReceipt, listInterruptedRemoteJobs,
  requestInterruptedRemoteRecovery, findCompletedRemoteRecovery, requestCompletedRemoteRecovery,
  type CompletedRemoteJobReceipt } from '../services/remote-job-recovery'
import { STORED_AUDIO_TRANSFORM_VERSION } from '../services/stored-audio-channels'
import { getRoutingPolicy, previewRouting, saveRoutingPolicy } from '../services/transcription-routing-policy'
import { RoutingRulesSchema, RoutingSampleSchema } from '../../../src/shared/transcription-routing'
import { error as errorResult, success } from '../types/api'

const RoutingId = z.string().min(1).max(200)
const RemoteRecoveryRequest = z.object({ recordingId: RoutingId, jobId: z.string().uuid(),
  expectedRevision: z.number().int().positive().safe() }).strict()
const RoutingRetryRequest = z.object({ recordingId: RoutingId,
  requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/) }).strict()
const RoutingSimulationRequest = z.object({ rules: RoutingRulesSchema, sample: RoutingSampleSchema }).strict()

function routingRequest<T>(operation: () => T | Promise<T>) {
  return Promise.resolve().then(operation).then(success, error => errorResult('TRANSCRIPTION_ERROR',
    error instanceof z.ZodError ? 'The saved routing policy or request is invalid.' :
      error instanceof Error ? error.message : 'Unable to apply transcription routing.'))
}

const ReorderSchema = z.object({
  recordingId: z.string().min(1).max(200),
  direction: z.enum(['up', 'down'])
})

const CompletedRemoteJobReceiptSchema = z.object({
  localRecordingId: z.string().min(1).max(200),
  expectedRemoteRecordingId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  base: z.string().min(1).max(2048),
  jobId: z.string().uuid(),
  idempotencyKey: z.string().regex(/^[a-zA-Z0-9_-]{16,128}$/),
  sourceAudioHash: z.string().regex(/^[a-f0-9]{64}$/),
  sourceTrackId: z.string().regex(/^[a-f0-9]{64}$/),
  sourceChannelIndex: z.literal(1),
  transformVersion: z.literal(STORED_AUDIO_TRANSFORM_VERSION)
}).strict()
const OriginalStereoReceiptSchema = z.object({
  kind: z.literal('original-stereo-v1'), localRecordingId: z.string().min(1).max(128),
  expectedRemoteRecordingId: z.string().min(1).max(128), base: z.string().min(1).max(2048),
  jobId: z.string().uuid(), sourceAudioHash: z.string().regex(/^[a-f0-9]{64}$/),
  sourceBytes: z.number().int().positive().safe(), model: z.string().min(1).max(200),
  language: z.string().regex(/^(auto|[a-z]{2,3})$/)
}).strict()

export function registerTranscriptionHandlers(): void {
  ipcMain.handle('transcription:interrupted-remote', () => routingRequest(listInterruptedRemoteJobs))
  ipcMain.handle('transcription:recover-remote', (_, input: unknown) =>
    routingRequest(() => requestInterruptedRemoteRecovery(RemoteRecoveryRequest.parse(input))))
  ipcMain.handle('recordings:getRoutingPolicy', () => routingRequest(getRoutingPolicy))
  ipcMain.handle('recordings:saveRoutingPolicy', (_, input: unknown) => routingRequest(() => saveRoutingPolicy(input)))
  ipcMain.handle('recordings:simulateRouting', (_, input: unknown) => routingRequest(() => {
    const { rules, sample } = RoutingSimulationRequest.parse(input)
    return previewRouting(rules, sample)
  }))
  ipcMain.handle('recordings:checkRecordingRouting', (_, input: unknown) => routingRequest(async () => {
    const check = await checkRecordingRouting(RoutingId.parse(input))
    if (check.decision.action !== 'reconcile-remote') return check
    const completedRemote = await findCompletedRemoteRecovery(check.recordingId)
    return completedRemote ? { ...check, completedRemote } : check
  }))
  ipcMain.handle('transcription:recover-completed-remote', (_, input: unknown) => routingRequest(async () => {
    const result = await requestCompletedRemoteRecovery(RemoteRecoveryRequest.parse(input))
    if (!result.replayed) notifyRecoveredRemoteTranscript(result.recordingId)
    return result
  }))
  ipcMain.handle('recordings:retryRecordingWithRouting', (_, input: unknown) => routingRequest(() => {
    const { recordingId, requestId } = RoutingRetryRequest.parse(input)
    return retryRecordingWithRouting(recordingId, requestId)
  }))
  ipcMain.handle('transcription:importCompletedRemoteJobReceipt', async (_, request: unknown) => {
    const stereo = OriginalStereoReceiptSchema.safeParse(request)
    if (stereo.success) {
      try { return { success: true, ...await importCompletedOriginalStereoReceipt(stereo.data) } }
      catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) } }
    }
    const parsed = CompletedRemoteJobReceiptSchema.safeParse(request)
    if (!parsed.success) return { success: false, error: 'Invalid completed remote job receipt' }
    try {
      const imported = await importCompletedRemoteJobReceipt(parsed.data as CompletedRemoteJobReceipt)
      return { success: true, ...imported }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle('transcription:restartLocalStage', async (_, recordingId: unknown) => {
    try {
      const id = z.string().min(1).max(200).parse(recordingId)
      await restartLocalStage(id)
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle('transcription:pause', async (): Promise<TranscriptionQueueState> => {
    try {
      return pauseQueue()
    } catch (error) {
      console.error('transcription:pause error:', error)
      return getQueueState()
    }
  })

  ipcMain.handle('transcription:resume', async (): Promise<TranscriptionQueueState> => {
    try {
      return resumeQueue()
    } catch (error) {
      console.error('transcription:resume error:', error)
      return getQueueState()
    }
  })

  ipcMain.handle('transcription:reorder', async (_, request: unknown): Promise<TranscriptionQueueState> => {
    try {
      const parsed = ReorderSchema.safeParse(request)
      if (!parsed.success) {
        console.error('transcription:reorder validation error:', parsed.error.format())
        return getQueueState()
      }
      reorderQueueItem(parsed.data.recordingId, parsed.data.direction)
      return getQueueState()
    } catch (error) {
      console.error('transcription:reorder error:', error)
      return getQueueState()
    }
  })

  ipcMain.handle('transcription:queueState', async (): Promise<TranscriptionQueueState> => {
    try {
      return getQueueState()
    } catch (error) {
      console.error('transcription:queueState error:', error)
      return { paused: false, isProcessing: false, processingId: null, shortLaneId: null, pendingCount: 0, processingCount: 0 }
    }
  })

  ipcMain.handle('transcription:engineAvailability', async (): Promise<EngineAvailability[]> => {
    return getEngineChainAvailability()
  })

  ipcMain.handle('transcription:attempts', async (_, recordingId: unknown): Promise<TranscriptionAttemptView[]> => {
    const id = z.string().min(1).max(200).parse(recordingId)
    return getTranscriptionAttempts(id).map(({ queueItemId: _queueItemId, ...attempt }) => {
      const reason = attempt.outcome === 'succeeded' ? undefined : transcriptionAttemptReason(attempt.message ?? '')
      return reason ? { ...attempt, reason } : attempt
    })
  })
}
