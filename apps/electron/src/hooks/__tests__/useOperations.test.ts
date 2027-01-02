import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useOperations } from '../useOperations'
import { toast } from '@/components/ui/toaster'

// Mock toast
vi.mock('@/components/ui/toaster', () => ({
  toast: vi.fn()
}))

// Mock useDownloadOrchestrator
vi.mock('@/hooks/useDownloadOrchestrator', () => ({
  cancelDownloads: vi.fn(),
  cancelDownloadsComplete: vi.fn(),
  requestScopedDownloads: vi.fn(),
  markDownloadPriority: vi.fn(),
  releaseDownloadBookkeeping: vi.fn(),
  clearAllDownloadBookkeeping: vi.fn(),
  markDownloadCancelled: vi.fn(),
  clearDownloadCancelled: vi.fn(),
  drainDownloadQueue: vi.fn()
}))

// Mock transcription store
const mockAddToQueue = vi.fn()
const mockRemove = vi.fn()
const mockClear = vi.fn()
const mockMarkAllStopped = vi.fn()
vi.mock('@/store/features/useTranscriptionStore', () => ({
  useTranscriptionStore: vi.fn((selector) => {
    const state = {
      addToQueue: mockAddToQueue,
      remove: mockRemove,
      markAllStopped: mockMarkAllStopped, clear: mockClear,
      queue: new Map()
    }
    if (typeof selector === 'function') return selector(state)
    return state
  })
}))

// Need to also mock the static getState method
import { useTranscriptionStore } from '@/store/features/useTranscriptionStore'
;(useTranscriptionStore as any).getState = vi.fn(() => ({
  remove: mockRemove,
  markAllStopped: mockMarkAllStopped, clear: mockClear
}))

// Mock electronAPI
const mockUpdateStatus = vi.fn().mockResolvedValue(undefined)
const mockCancelTranscription = vi.fn().mockResolvedValue(undefined)
const mockCancelAllTranscriptions = vi.fn().mockResolvedValue({ count: 3 })
// D-022: queueDownloads reports { queued, skipped }; by default everything asked
// for is queued, so tests that care about refusals can override per case.
const mockQueueDownloads = vi
  .fn()
  .mockImplementation(async (files: Array<{ filename: string }>) => ({
    queued: files.map((f) => f.filename),
    skipped: []
  }))
const mockCancelAllDownloads = vi.fn().mockResolvedValue(undefined)
const mockCancelDownload = vi.fn().mockResolvedValue({ success: true })

const mockAddToQueueIPC = vi.fn().mockResolvedValue('queue-item-1')
const mockReprocessWith = vi.fn().mockResolvedValue({ success: true, queueItemId: 'queue-reprocess-1' })

global.window.electronAPI = {
  recordings: {
    updateStatus: mockUpdateStatus,
    addToQueue: mockAddToQueueIPC,
    reprocessWith: mockReprocessWith,
    cancelTranscription: mockCancelTranscription,
    cancelAllTranscriptions: mockCancelAllTranscriptions
  },
  downloadService: {
    queueDownloads: mockQueueDownloads,
    cancelAll: mockCancelAllDownloads,
    cancel: mockCancelDownload
  },
  config: {
    get: vi.fn().mockResolvedValue({
      success: true,
      data: {
        transcription: {
          provider: 'gemini',
          geminiApiKey: 'test-api-key', // pragma: allowlist secret
          geminiModel: 'gemini-3-pro-preview',
          localAsrHfToken: '',
          localAsrDiarize: true,
          autoTranscribe: true,
          language: 'es'
        }
      }
    }),
    getValue: vi.fn().mockResolvedValue({ success: true, data: 'test-api-key' })
  }
} as any

describe('useOperations', () => {
  it('reports a bulk admission rejection instead of promising processing will start', async () => {
    mockAddToQueueIPC.mockResolvedValueOnce({ success: false, error: 'Recording is personal' })
    const { result } = renderHook(() => useOperations())
    await act(async () => {
      expect(await result.current.queueBulkTranscriptions([{
        id: 'rejected-recording', filename: 'rejected.wav', location: 'local-only',
        localPath: 'F:\\Recordings\\rejected.wav', transcriptionStatus: 'none',
        syncStatus: 'synced', size: 1024, duration: 60, dateRecorded: new Date()
      }] as any)).toBe(0)
    })
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'No transcriptions queued', description: '1 could not be queued. Recording is personal', variant: 'error'
    }))
    expect(mockUpdateStatus).not.toHaveBeenCalled()
  })
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(window.electronAPI.config.get).mockResolvedValue({
      success: true,
      data: {
        transcription: {
          provider: 'gemini',
          geminiApiKey: 'test-api-key', // pragma: allowlist secret
          geminiModel: 'gemini-3-pro-preview',
          localAsrHfToken: '',
          localAsrDiarize: true,
          autoTranscribe: true,
          language: 'es'
        }
      }
    })
  })

  describe('queueTranscription', () => {
    it('returns false for device-only recordings without local path', async () => {
      const { result } = renderHook(() => useOperations())

      const deviceOnly = {
        id: 'rec-1',
        filename: 'REC0001.WAV',
        location: 'device-only' as const,
        deviceFilename: 'REC0001.WAV',
        syncStatus: 'not-synced' as const,
        transcriptionStatus: 'none' as const,
        size: 1024,
        duration: 60,
        dateRecorded: new Date()
      }

      let success: boolean | undefined
      await act(async () => {
        success = await result.current.queueTranscription(deviceOnly as any)
      })

      expect(success).toBe(false)
      expect(mockUpdateStatus).not.toHaveBeenCalled()
    })

    it('returns false for already processing recordings', async () => {
      const { result } = renderHook(() => useOperations())

      const processing = {
        id: 'rec-2',
        filename: 'test.wav',
        location: 'local-only' as const,
        localPath: '/path/test.wav',
        syncStatus: 'synced' as const,
        transcriptionStatus: 'processing' as const,
        size: 1024,
        duration: 60,
        dateRecorded: new Date()
      }

      let success: boolean | undefined
      await act(async () => {
        success = await result.current.queueTranscription(processing as any)
      })

      expect(success).toBe(false)
    })

    it('queues transcription for eligible local recording', async () => {
      const { result } = renderHook(() => useOperations())

      const eligible = {
        id: 'rec-3',
        filename: 'eligible.wav',
        location: 'local-only' as const,
        localPath: '/path/eligible.wav',
        syncStatus: 'synced' as const,
        transcriptionStatus: 'none' as const,
        size: 1024,
        duration: 60,
        dateRecorded: new Date()
      }

      let success: boolean | undefined
      await act(async () => {
        success = await result.current.queueTranscription(eligible as any)
      })

      expect(success).toBe(true)
      expect(mockUpdateStatus).toHaveBeenCalledWith('rec-3', 'pending')
      // Single explicit request is enqueued with priority=true (jumps the backlog).
      expect(mockAddToQueueIPC).toHaveBeenCalledWith('rec-3', true)
      expect(mockAddToQueue).toHaveBeenCalledWith('queue-item-1', 'rec-3', 'eligible.wav')
    })

    it('shows the eligibility refusal instead of treating an IPC error as a queue id', async () => {
      mockAddToQueueIPC.mockResolvedValueOnce({ success: false, error: 'Recording is personal' })
      const { result } = renderHook(() => useOperations())
      let success: boolean | undefined
      await act(async () => {
        success = await result.current.queueTranscription({
          id: 'personal', filename: 'personal.wav', location: 'local-only', localPath: '/path/personal.wav',
          syncStatus: 'synced', transcriptionStatus: 'none', size: 1024, duration: 60, dateRecorded: new Date()
        } as any)
      })
      const { toast } = await import('@/components/ui/toaster')
      expect(success).toBe(false)
      expect(mockAddToQueue).not.toHaveBeenCalled()
      expect(mockUpdateStatus).not.toHaveBeenCalled()
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ description: 'Recording is personal', variant: 'error' }))
    })

    it('preserves status when enqueue throws', async () => {
      mockAddToQueueIPC.mockRejectedValueOnce(new Error('Eligibility lookup failed'))
      const { result } = renderHook(() => useOperations())
      await act(async () => {
        expect(await result.current.queueTranscription({
          id: 'error', filename: 'error.wav', location: 'local-only', localPath: 'G:\\Recordings\\error.wav',
          transcriptionStatus: 'error', syncStatus: 'synced', size: 1024, duration: 60, dateRecorded: new Date()
        } as any)).toBe(false)
      })
      expect(mockUpdateStatus).not.toHaveBeenCalled()
    })

    it('writes pending only after enqueue succeeds', async () => {
      mockAddToQueueIPC.mockImplementationOnce(async () => {
        expect(mockUpdateStatus).not.toHaveBeenCalled()
        return 'accepted'
      })
      const { result } = renderHook(() => useOperations())
      await act(async () => {
        expect(await result.current.queueTranscription({
          id: 'accepted', filename: 'accepted.wav', location: 'local-only', localPath: 'G:\\Recordings\\accepted.wav',
          transcriptionStatus: 'error', syncStatus: 'synced', size: 1024, duration: 60, dateRecorded: new Date()
        } as any)).toBe(true)
      })
      expect(mockUpdateStatus).toHaveBeenCalledWith('accepted', 'pending')
    })

    it('preserves rejected bulk statuses and updates only accepted recordings', async () => {
      mockAddToQueueIPC.mockResolvedValueOnce({ success: false, error: 'Value excluded' })
        .mockRejectedValueOnce(new Error('Eligibility lookup failed'))
        .mockImplementationOnce(async () => {
          expect(mockUpdateStatus).not.toHaveBeenCalled()
          return 'bulk-accepted'
        })
      const { result } = renderHook(() => useOperations())
      await act(async () => {
        expect(await result.current.queueBulkTranscriptions(['error', 'no_speech', 'none'].map((status) => ({
          id: status, filename: `${status}.wav`, location: 'local-only', localPath: `G:\\Recordings\\${status}.wav`,
          transcriptionStatus: status, syncStatus: 'synced', size: 1024, duration: 60, dateRecorded: new Date()
        })) as any)).toBe(1)
      })
      expect(mockUpdateStatus.mock.calls).toEqual([['none', 'pending']])
      expect(mockAddToQueue.mock.calls).toEqual([['bulk-accepted', 'none', 'none.wav']])
    })

    it('routes the primary Re-transcribe action through an explicit provider reprocess', async () => {
      const { result } = renderHook(() => useOperations())
      const completed = {
        id: 'rec-complete',
        filename: 'completed.wav',
        location: 'local-only' as const,
        localPath: '/path/completed.wav',
        syncStatus: 'synced' as const,
        transcriptionStatus: 'complete' as const,
        size: 1024,
        duration: 60,
        dateRecorded: new Date()
      }

      let success: boolean | undefined
      await act(async () => {
        success = await result.current.queueTranscription(completed as any)
      })

      expect(success).toBe(true)
      expect(mockReprocessWith).toHaveBeenCalledWith('rec-complete', 'gemini')
      expect(mockAddToQueueIPC).not.toHaveBeenCalled()
      expect(mockAddToQueue).toHaveBeenCalledWith('queue-reprocess-1', 'rec-complete', 'completed.wav')
    })

    it.each(['gemini', 'remote-worker', 'muse-voice', 'mai-transcribe-2'] as const)(
      'preserves the configured %s provider for the primary re-transcribe action', async (provider) => {
        vi.mocked(window.electronAPI.config.get).mockResolvedValue({
          success: true,
          data: {
            transcription: {
              provider,
              transcriptionExecution: 'local',
              geminiApiKey: 'gemini-test-key', // pragma: allowlist secret
              localAsrHfToken: 'hf_test',
              localAsrDiarize: true,
              modelHostUrl: 'https://worker.example',
              modelHostToken: 'worker-test-token', // pragma: allowlist secret
              museVoiceApiKey: 'muse-test-key', // pragma: allowlist secret
              maiTranscribeApiKey: 'mai-test-key', // pragma: allowlist secret
              maiTranscribeEndpoint: 'https://mai.example/transcribe'
            }
          }
        } as any)
        const { result } = renderHook(() => useOperations())

        await act(async () => {
          expect(await result.current.queueTranscription({
            id: `rec-${provider}`, filename: `${provider}.wav`, location: 'local-only', localPath: '/path/audio.wav',
            syncStatus: 'synced', transcriptionStatus: 'complete', size: 1024, duration: 60, dateRecorded: new Date()
          } as any)).toBe(true)
        })

        expect(mockReprocessWith).toHaveBeenCalledWith(`rec-${provider}`, provider)
      }
    )

    it('routes Transcribe on a no-speech recording through an explicit provider reprocess', async () => {
      // A clip skipped as too short (or silent) ends no_speech. Clicking
      // Transcribe on it is the user overriding that verdict, so it must reach
      // the main process as an explicit reprocess, which bypasses the
      // too-short gate. A plain addToQueue would be skipped again.
      const { result } = renderHook(() => useOperations())
      const skipped = {
        id: 'rec-short',
        filename: 'short.wav',
        location: 'local-only' as const,
        localPath: '/path/short.wav',
        syncStatus: 'synced' as const,
        transcriptionStatus: 'no_speech' as const,
        size: 1024,
        duration: 6,
        dateRecorded: new Date()
      }

      let success: boolean | undefined
      await act(async () => {
        success = await result.current.queueTranscription(skipped as any)
      })

      expect(success).toBe(true)
      expect(mockReprocessWith).toHaveBeenCalledWith('rec-short', 'gemini')
      expect(mockAddToQueueIPC).not.toHaveBeenCalled()
    })

    it('preserves the configured remote provider when Transcribe overrides a no-speech verdict', async () => {
      vi.mocked(window.electronAPI.config.get).mockResolvedValue({
        success: true,
        data: { transcription: { provider: 'remote-worker', modelHostUrl: 'https://worker.example', modelHostToken: 'worker-test-token' } }
      } as any)
      const { result } = renderHook(() => useOperations())

      await act(async () => {
        expect(await result.current.queueTranscription({
          id: 'rec-no-speech-remote', filename: 'short.wav', location: 'local-only', localPath: '/path/audio.wav',
          syncStatus: 'synced', transcriptionStatus: 'no_speech', size: 1024, duration: 6, dateRecorded: new Date()
        } as any)).toBe(true)
      })

      expect(mockReprocessWith).toHaveBeenCalledWith('rec-no-speech-remote', 'remote-worker')
      expect(mockAddToQueueIPC).not.toHaveBeenCalled()
    })

    it('queues remote worker transcription without a Gemini API key', async () => {
      vi.mocked(window.electronAPI.config.get).mockResolvedValue({
        success: true,
        data: {
          transcription: {
            provider: 'remote-worker',
            modelHostUrl: 'https://worker.example',
            modelHostToken: 'worker-test-token',
            geminiApiKey: '',
            geminiModel: 'gemini-3-pro-preview',
            localAsrHfToken: 'hf_test',
            localAsrDiarize: true,
            autoTranscribe: true,
            language: 'es'
          }
        }
      })
      const { result } = renderHook(() => useOperations())

      const eligible = {
        id: 'rec-local',
        filename: 'local.wav',
        location: 'local-only' as const,
        localPath: '/path/local.wav',
        syncStatus: 'synced' as const,
        transcriptionStatus: 'none' as const,
        size: 1024,
        duration: 60,
        dateRecorded: new Date()
      }

      let success: boolean | undefined
      await act(async () => {
        success = await result.current.queueTranscription(eligible as any)
      })

      expect(success).toBe(true)
      expect(mockAddToQueueIPC).toHaveBeenCalledWith('rec-local', true)
    })
  })

  describe('queueDownload', () => {
    it('returns false for non-device-only recordings', async () => {
      const { result } = renderHook(() => useOperations())

      const localOnly = {
        id: 'rec-4',
        location: 'local-only' as const,
        localPath: '/path/test.wav',
        syncStatus: 'synced' as const,
        transcriptionStatus: 'none' as const,
        filename: 'test.wav',
        size: 1024,
        duration: 60,
        dateRecorded: new Date()
      }

      let success: boolean | undefined
      await act(async () => {
        success = await result.current.queueDownload(localOnly as any)
      })

      expect(success).toBe(false)
      expect(mockQueueDownloads).not.toHaveBeenCalled()
    })

    it('queues download for device-only recording', async () => {
      const { drainDownloadQueue } = await import('@/hooks/useDownloadOrchestrator')
      const { result } = renderHook(() => useOperations())

      const deviceOnly = {
        id: 'rec-5',
        filename: 'REC0005.WAV',
        location: 'device-only' as const,
        deviceFilename: 'REC0005.WAV',
        syncStatus: 'not-synced' as const,
        transcriptionStatus: 'none' as const,
        size: 2048,
        duration: 120,
        dateRecorded: new Date('2026-01-15')
      }

      let success: boolean | undefined
      await act(async () => {
        success = await result.current.queueDownload(deviceOnly as any)
      })

      expect(success).toBe(true)
      expect(mockQueueDownloads).toHaveBeenCalledWith([{
        filename: 'REC0005.WAV',
        size: 2048,
        dateCreated: expect.any(String)
      }])
      expect(drainDownloadQueue).toHaveBeenCalledOnce()
    })

    it('drains an already-queued file instead of releasing the work that still has to run', async () => {
      // 'already-queued' means the download EXISTS and is pending. Releasing the
      // scope here would leave it stranded forever with auto-download off.
      const { drainDownloadQueue, releaseDownloadBookkeeping } = await import('@/hooks/useDownloadOrchestrator')
      mockQueueDownloads.mockResolvedValueOnce({
        queued: [],
        skipped: [{ filename: 'REC0007.WAV', skip: 'already-queued', reason: 'Already in the download queue' }]
      })
      const { result } = renderHook(() => useOperations())

      const deviceOnly = {
        id: 'rec-7',
        filename: 'REC0007.WAV',
        deviceFilename: 'REC0007.WAV',
        location: 'device-only' as const,
        syncStatus: 'device-only' as const,
        transcriptionStatus: 'none' as const,
        size: 2048,
        duration: 60,
        dateRecorded: new Date()
      }

      let success: boolean | undefined
      await act(async () => {
        success = await result.current.queueDownload(deviceOnly as any)
      })

      expect(success).toBe(true)
      expect(drainDownloadQueue).toHaveBeenCalled()
      expect(releaseDownloadBookkeeping).not.toHaveBeenCalledWith('REC0007.WAV')
    })

    it('reports a refusal instead of claiming a download that will never happen', async () => {
      // D-022: the service used to answer with an empty list and the UI said
      // "Download queued" anyway, so a file it had silently refused looked
      // exactly like one on its way.
      const { toast } = await import('@/components/ui/toaster')
      mockQueueDownloads.mockResolvedValueOnce({
        queued: [],
        skipped: [{ filename: 'REC0006.WAV', skip: 'already-synced', reason: 'In synced_files table' }]
      })
      const { result } = renderHook(() => useOperations())

      const deviceOnly = {
        id: 'rec-6',
        filename: 'REC0006.WAV',
        deviceFilename: 'REC0006.WAV',
        location: 'device-only' as const,
        syncStatus: 'device-only' as const,
        transcriptionStatus: 'none' as const,
        size: 2048,
        duration: 60,
        dateRecorded: new Date()
      }

      let success: boolean | undefined
      await act(async () => {
        success = await result.current.queueDownload(deviceOnly as any)
      })

      expect(success).toBe(false)
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ description: 'In synced_files table' })
      )
    })
  })

  describe('cancelAllTranscriptions', () => {
    it('calls IPC and retains stopped outcomes', async () => {
      const { result } = renderHook(() => useOperations())

      await act(async () => {
        await result.current.cancelAllTranscriptions()
      })

      expect(mockCancelAllTranscriptions).toHaveBeenCalled()
      expect(mockMarkAllStopped).toHaveBeenCalled()
    })
  })

  describe('cancelAllDownloads', () => {
    it('awaits the main-process cancelAll and clears bookkeeping', async () => {
      const { clearAllDownloadBookkeeping } = await import('@/hooks/useDownloadOrchestrator')
      const { result } = renderHook(() => useOperations())

      await act(async () => {
        await result.current.cancelAllDownloads()
      })

      expect(mockCancelAllDownloads).toHaveBeenCalled()
      expect(clearAllDownloadBookkeeping).toHaveBeenCalled()
    })
  })

  describe('cancelDownload', () => {
    it('cancels a single download via IPC, marks it cancelled, and releases its bookkeeping', async () => {
      const { releaseDownloadBookkeeping, markDownloadCancelled, clearDownloadCancelled } =
        await import('@/hooks/useDownloadOrchestrator')
      const { result } = renderHook(() => useOperations())

      let ok: boolean | undefined
      await act(async () => {
        ok = await result.current.cancelDownload('REC0001.WAV')
      })

      expect(mockCancelDownload).toHaveBeenCalledWith('REC0001.WAV')
      // Finding 1: the renderer orchestrator is told BEFORE the IPC so the aborted
      // transfer resolves as a cancellation, not a failure.
      expect(markDownloadCancelled).toHaveBeenCalledWith('REC0001.WAV')
      expect(releaseDownloadBookkeeping).toHaveBeenCalledWith('REC0001.WAV')
      // A successful cancel keeps the marker (the orchestrator consumes it) — not cleared.
      expect(clearDownloadCancelled).not.toHaveBeenCalled()
      expect(ok).toBe(true)
    })

    it('returns false and clears the marker when the item is unknown/terminal', async () => {
      mockCancelDownload.mockResolvedValueOnce({ success: false, error: 'not found' })
      const { markDownloadCancelled, clearDownloadCancelled } =
        await import('@/hooks/useDownloadOrchestrator')
      const { result } = renderHook(() => useOperations())

      let ok: boolean | undefined
      await act(async () => {
        ok = await result.current.cancelDownload('missing.wav')
      })

      // Marker was optimistically set, then cleared because nothing was cancelled (so a
      // genuinely running transfer is never mislabeled as cancelled).
      expect(markDownloadCancelled).toHaveBeenCalledWith('missing.wav')
      expect(clearDownloadCancelled).toHaveBeenCalledWith('missing.wav')
      expect(ok).toBe(false)
    })
  })
})
