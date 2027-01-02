import { useState, useEffect, useCallback, useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import { createPortal } from 'react-dom'
import {
  X,
  Download,
  Sparkles,
  RefreshCw,
  AlertCircle,
  RotateCcw,
  Maximize2,
  ArrowUp,
  ArrowDown,
  Pause,
  Play,
  CornerUpRight,
  Copy,
  Check,
  ChevronDown,
  ChevronRight,
  Trash2,
  Clock
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { BusyIcon } from '@/components/ui/working'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { formatBytes } from '@/utils/formatters'
import {
  useAppStore,
  useDownloadQueue,
  useUnifiedRecordings
} from '@/store/useAppStore'
import type { DownloadQueueEntry } from '@/store/useAppStore'
import {
  useTranscriptionStore,
  useTranscriptionStats,
  type TranscriptionItem,
  type TranscriptionStatus
} from '@/store/features/useTranscriptionStore'
import {
  useUIStore,
  useOperationsOverlayOpen
} from '@/store/ui/useUIStore'
import { useOperations } from '@/hooks/useOperations'
import { useProcessingPause } from '@/hooks/useProcessingPause'
import {
  countActiveDownloads,
  mergeDownloadQueues,
  splitBySession,
  indexOperationRecordings,
  operationLabel
} from './operationHistory'
import { isRetryableDownloadItem } from '@/hooks/useDownloadOrchestrator'
import { toast } from '@/components/ui/toaster'
import { isFeatureOffThisRun } from '@/lib/bootFeatures'
import { appLocale } from '@/lib/locale'
import { TranscriptionActivity } from './TranscriptionActivity'

type MainDownloadQueueRow = Omit<DownloadQueueEntry, 'size'> & { fileSize: number }

interface OperationsPanelProps {
  sidebarOpen: boolean
}

/**
 * A running or waiting state drawn as an icon (and the percentage when known);
 * the words go to the tooltip and screen readers (owner, 2-oct-2026). The row
 * keeps the file name, so it still says WHICH file is in that state.
 */
/** Why the queue holds its recordings without the owner pausing it, in words. Null when it does not. */
function queuePauseLabel(reason: 'no_gemini_key' | 'no_engine_available' | null | undefined): string | null {
  if (reason === 'no_gemini_key') return 'Transcription paused: no Gemini key'
  if (reason === 'no_engine_available') return 'Transcription waiting for an engine'
  return null
}

function StateMark({ label, waiting, percent }: { label: string; waiting?: boolean; percent?: number }) {
  const name = percent !== undefined ? `${label}, ${percent}%` : label
  return (
    <span role="img" aria-label={name} title={name} className="inline-flex items-center gap-1 align-middle">
      {waiting ? (
        <Clock className="h-3 w-3 motion-safe:animate-pulse" aria-hidden="true" />
      ) : (
        <BusyIcon className="h-3 w-3" />
      )}
      {percent !== undefined && <span aria-hidden="true" className="tabular-nums">{percent}%</span>}
    </span>
  )
}

/** Status of a transcription queue item: an icon while queued or running, words once it ends. */
function transcriptionStatus(status: TranscriptionStatus): React.ReactNode {
  switch (status) {
    case 'pending':
      return <StateMark label="Queued" waiting />
    case 'processing':
      return <StateMark label="Transcribing" />
    case 'completed':
      return 'Done'
    case 'cancelled':
      return 'Stopped'
    default:
      return 'Failed'
  }
}

/** Display order: active first, then queued (by priority), then failed. */
function statusRank(s: TranscriptionStatus): number {
  return s === 'processing' ? 0 : s === 'pending' ? 1 : s === 'failed' ? 2 : 3
}

function compareTranscriptions(a: TranscriptionItem, b: TranscriptionItem): number {
  const r = statusRank(a.status) - statusRank(b.status)
  if (r !== 0) return r
  if (a.priority !== b.priority) return b.priority - a.priority
  // Newest recording first (filenames start with a date stamp, so reverse-sort).
  return b.filename.localeCompare(a.filename)
}

/** Strip the recording extension for a cleaner display name (keeps the date stamp). */
const OPERATION_TIME_FORMAT = new Intl.DateTimeFormat(appLocale(), {
  dateStyle: 'medium',
  timeStyle: 'medium'
})

function formatOperationTime(value?: Date): string | null {
  if (!value || Number.isNaN(value.getTime())) return null
  return OPERATION_TIME_FORMAT.format(value)
}

function attemptLabel(item: TranscriptionItem): string {
  const attempts = item.attempts || 0
  if (attempts === 0) return 'Not attempted yet'
  return `${attempts} attempt${attempts === 1 ? '' : 's'}`
}

/** Status of a download row: an icon (and the percentage) while it waits or runs, words once it ends. */
function downloadStatus(dl: DownloadQueueEntry): React.ReactNode {
  switch (dl.status) {
    case 'pending':
      return <StateMark label="Queued" waiting />
    case 'cancelling':
      return <StateMark label="Cancelling" />
    case 'cancelled':
      return 'Cancelled'
    case 'failed':
      return 'Failed'
    case 'completed':
      return 'Done'
    default:
      return dl.progress > 0
        ? <StateMark label="Downloading" percent={Math.round(dl.progress)} />
        : <StateMark label="Starting download" />
  }
}

/** A download the user can still cancel (queued or actively transferring). */
function isCancelableDownload(dl: DownloadQueueEntry): boolean {
  return dl.status === 'pending' || dl.status === 'downloading'
}

/** Active-first ordering: downloading, then cancelling, then queued, then cancelled. */
function downloadStatusRank(dl: DownloadQueueEntry): number {
  switch (dl.status) {
    case 'downloading':
      return 0
    case 'cancelling':
      return 1
    case 'pending':
      return 2
    default:
      return 3
  }
}

/** Resolve a net-new, human title for the source behind a transcription item. */
/**
 * The Operations surface does NOT live in the sidebar. The sidebar shows only a
 * single compact status badge — what's happening and the error count — that
 * opens the full queue in an overlay. Transcription providers do not expose a
 * trustworthy percentage, so this surface must not render the store estimate.
 * The whole list is in the overlay, never crammed into the nav column.
 */
export function OperationsPanel({ sidebarOpen }: OperationsPanelProps) {
  const navigate = useNavigate()
  const downloadQueue = useDownloadQueue()
  const transcriptionStats = useTranscriptionStats()
  const transcriptionQueue = useTranscriptionStore((s) => s.queue)
  const prioritize = useTranscriptionStore((s) => s.prioritize)
  const deprioritize = useTranscriptionStore((s) => s.deprioritize)
  const retryItem = useTranscriptionStore((s) => s.retry)
  const dismissItem = useTranscriptionStore((s) => s.dismiss)
  const dismissFailedItems = useTranscriptionStore((s) => s.dismissFailed)
  const dismissManyItems = useTranscriptionStore((s) => s.dismissMany)
  // One switch for downloads + transcriptions, shared with the Library header.
  const { paused: processingPaused, transcriptionPaused, toggle: toggleProcessing } = useProcessingPause()
  const pauseReason = useTranscriptionStore((s) => s.pauseReason)
  const pauseDetail = useTranscriptionStore((s) => s.pauseDetail)
  const pauseLabel = queuePauseLabel(pauseReason)
  const applyQueueState = useTranscriptionStore((s) => s.applyQueueState)
  const recordings = useUnifiedRecordings()
  const recordingIndex = useMemo(() => indexOperationRecordings(recordings), [recordings])
  const { cancelTranscription, cancelDownload, cancelAllDownloads, retryFailedDownloads } = useOperations()

  const overlayOpen = useOperationsOverlayOpen()
  const openOverlay = useUIStore((s) => s.openOperationsOverlay)
  const closeOverlay = useUIStore((s) => s.closeOperationsOverlay)

  // Active downloads live in the renderer Map. Terminal failures are deliberately
  // omitted there so unrelated Download buttons are not disabled; retain a second,
  // read-only projection from the durable main queue for Operations history.
  const [persistedDownloads, setPersistedDownloads] = useState<DownloadQueueEntry[]>([])
  const [downloadStateReady, setDownloadStateReady] = useState(false)

  useEffect(() => {
    if (!window.electronAPI?.downloadService || isFeatureOffThisRun('device-sync')) return
    let receivedStateUpdate = false
    const projectQueue = (items: MainDownloadQueueRow[]) => {
      setPersistedDownloads(items.map((item) => ({
        filename: item.filename,
        size: item.fileSize,
        progress: item.progress,
        status: item.status,
        error: item.error,
        cancelReason: item.cancelReason,
        fromPreviousSession: item.fromPreviousSession
      })))
      setDownloadStateReady(true)
    }
    const unsub = window.electronAPI.downloadService.onStateUpdate((state) => {
      receivedStateUpdate = true
      projectQueue(state.queue)
    })
    window.electronAPI.downloadService.getState().then((state) => {
      // Hydrate the download pause after a renderer reload (main keeps it in memory).
      useAppStore.getState().setDownloadsPaused(state?.isPaused === true)
      if (!receivedStateUpdate) projectQueue(state?.queue ?? [])
    }).catch(() => {})
    return unsub
  }, [])

  const downloads = useMemo(() => {
    return mergeDownloadQueues(downloadQueue.values(), persistedDownloads, downloadStateReady)
      .filter((item) => item.status !== 'completed')
      .sort((a, b) => downloadStatusRank(a) - downloadStatusRank(b))
  }, [downloadQueue, persistedDownloads, downloadStateReady])
  // Failures from an earlier app session go to one collapsed group, not the badge.
  const downloadHistory = useMemo(() => splitBySession(downloads), [downloads])

  // Mirror the main-process transcription queue state (paused? which id is live?).
  useEffect(() => {
    const api = window.electronAPI?.recordings
    if (!api) return
    api.getTranscriptionQueueState?.().then((state) => {
      if (state) applyQueueState(state)
    }).catch(() => {})
    const unsub = window.electronAPI.onTranscriptionQueueState?.((state) => applyQueueState(state))
    return unsub
  }, [applyQueueState])

  // "View source" always means the Library source reader. Linking a recording to
  // a meeting must not silently redirect this control to a different surface.
  // A normal push preserves the page the user came from in browser history.
  const goToSource = useCallback((item: TranscriptionItem) => {
    const rec = recordingIndex.byId.get(item.recordingId)
    if (!rec) {
      toast.warning('Source unavailable', 'This source is no longer in the Library.')
      return
    }
    navigate('/library', { state: { selectedId: rec.id, focusProcessing: true } })
    closeOverlay()
  }, [recordingIndex, navigate, closeOverlay])

  const goToDownloadSource = useCallback((filename: string) => {
    const rec = recordingIndex.byFilename.get(filename)
    if (!rec) {
      toast.warning('Source unavailable', 'This file is no longer available in the Library.')
      return
    }
    navigate('/library', { state: { selectedId: rec.id } })
    closeOverlay()
  }, [recordingIndex, navigate, closeOverlay])

  const clearFinishedDownloads = useCallback(async () => {
    await window.electronAPI.downloadService.clearCompleted()
    toast.success('Finished downloads cleared')
  }, [])

  const dismissDownload = useCallback(async (filename: string) => {
    return window.electronAPI.downloadService.dismiss(filename)
  }, [])

  // Same per-row dismiss the list offers, applied to the whole earlier group.
  const clearEarlierFailures = useCallback(async (transcriptionIds: string[], downloadFilenames: string[]) => {
    const results = await Promise.all(downloadFilenames.map((filename) => dismissDownload(filename)))
    const removed = (await dismissManyItems(transcriptionIds)) + results.filter(Boolean).length
    if (removed > 0) toast.success(`${removed} earlier failure${removed === 1 ? '' : 's'} cleared`)
  }, [dismissDownload, dismissManyItems])

  const currentDownloads = downloadHistory.current
  const activeDownloadCount = countActiveDownloads(currentDownloads)
  const failedDownloadCount = currentDownloads.filter((item) => isRetryableDownloadItem(item)).length
  const hasDownloads = activeDownloadCount > 0
  const hasFailedDownloads = failedDownloadCount > 0
  const hasTranscriptions =
    transcriptionStats.pending > 0 || transcriptionStats.processing > 0 || transcriptionStats.failed > 0 || Array.from(transcriptionQueue.values()).some((item) => item.status === 'cancelled')
  // Stay visible while paused, so Resume is always one click away.
  if (!hasDownloads && !hasFailedDownloads && !hasTranscriptions && downloadHistory.earlier.length === 0 && !processingPaused && !pauseReason) return null

  const activeTranscriptions = transcriptionStats.processing + transcriptionStats.pending
  const transcriptionWorkLabel = [
    transcriptionStats.processing > 0 ? `${transcriptionStats.processing} transcribing` : null,
    transcriptionStats.pending > 0 ? `${transcriptionStats.pending} queued` : null
  ].filter(Boolean).join(' · ')
  const transcriptionHistory = splitBySession(
    Array.from(transcriptionQueue.values())
      .filter((i) => i.status !== 'completed')
      .sort(compareTranscriptions)
  )
  const currentFailedTranscriptions = transcriptionHistory.current.filter((i) => i.status === 'failed').length
  const earlierFailureCount = transcriptionHistory.earlier.length + downloadHistory.earlier.length
  // Badges count this session's failures only; earlier ones never turn them red.
  const errorCount = currentFailedTranscriptions + failedDownloadCount

  const overlay = (
    <OperationsOverlay
      open={overlayOpen}
      onClose={closeOverlay}
      items={transcriptionHistory.current}
      downloads={currentDownloads}
      earlierItems={transcriptionHistory.earlier}
      earlierDownloads={downloadHistory.earlier}
      onClearEarlier={clearEarlierFailures}
      recordingIndex={recordingIndex}
      paused={processingPaused}
      transcriptionPaused={transcriptionPaused}
      onTogglePause={toggleProcessing}
      onGoTo={goToSource}
      onPrioritize={prioritize}
      onDeprioritize={deprioritize}
      onCancel={cancelTranscription}
      onRetry={retryItem}
      onDismiss={dismissItem}
      onDismissAllFailed={dismissFailedItems}
      onCancelDownload={cancelDownload}
      onCancelAllDownloads={cancelAllDownloads}
      onGoToDownload={goToDownloadSource}
      onClearFinishedDownloads={clearFinishedDownloads}
      onDismissDownload={dismissDownload}
      onRetryFailedDownloads={retryFailedDownloads}
    />
  )

  // Collapsed sidebar rail: tiny icon + count.
  if (!sidebarOpen) {
    return (
      <>
        <div className="border-t border-slate-700 px-2 py-2">
          <button
            type="button"
            onClick={openOverlay}
            aria-label={`Operations: ${pauseLabel ? `${pauseLabel}, ` : ''}${transcriptionWorkLabel || '0 transcribing'}${errorCount ? `, ${errorCount} error(s)` : ''}`}
            className="relative flex w-full flex-col items-center gap-1 rounded-md py-1 text-slate-300 hover:bg-slate-800"
          >
            {pauseLabel && (
              <span className="flex items-center text-amber-400" data-testid={pauseReason === 'no_gemini_key' ? 'operations-paused-no-key' : 'operations-waiting-engine'}
                title={pauseDetail ? `${pauseLabel}. ${pauseDetail}` : pauseLabel}>
                <Pause className="h-3 w-3" aria-hidden="true" />
              </span>
            )}
            {hasTranscriptions && (
              <span className="flex items-center gap-1 text-[10px] text-purple-400">
                <Sparkles className={cn('h-3 w-3', activeTranscriptions > 0 && 'animate-pulse')} />
                {activeTranscriptions}
              </span>
            )}
            {(hasDownloads || hasFailedDownloads) && (
              <span className="flex items-center gap-1 text-[10px]">
                <Download className={cn('h-3 w-3', hasDownloads ? 'text-emerald-400' : 'text-amber-400')} />
                {hasDownloads ? activeDownloadCount : failedDownloadCount}
              </span>
            )}
            {errorCount > 0 && (
              <span className="absolute right-1 top-0 rounded-full bg-red-500 px-1 text-[9px] font-semibold text-white">{errorCount}</span>
            )}
          </button>
        </div>
        {overlay}
      </>
    )
  }

  // Expanded sidebar: activity + honest indeterminate stage + error count.
  const primaryLabel =
    pauseLabel ? pauseLabel :
    activeTranscriptions > 0
      ? transcriptionWorkLabel
      : hasDownloads
        ? `${activeDownloadCount} downloading`
        : errorCount > 0
          ? `${errorCount} failed`
          : earlierFailureCount > 0
            ? `${earlierFailureCount} earlier failure${earlierFailureCount === 1 ? '' : 's'}`
            : 'Operations'

  return (
    <>
      <div className="border-t border-slate-700 px-2 py-2">
        <button
          type="button"
          onClick={openOverlay}
          aria-label="Open operations detail"
          className="w-full rounded-md px-2 py-1.5 text-left hover:bg-slate-800"
        >
          <div className="flex items-center gap-2 text-xs text-slate-300">
            <Sparkles className={cn('h-3.5 w-3.5 shrink-0', activeTranscriptions > 0 ? 'text-purple-400 animate-pulse' : 'text-slate-500')} />
            <span className="truncate">{primaryLabel}</span>
            {processingPaused && (
              <span className="rounded bg-amber-500/20 px-1 text-[9px] font-medium uppercase tracking-wide text-amber-300">Paused</span>
            )}
            <span className="ml-auto flex items-center gap-1.5">
              {errorCount > 0 && (
                <span className="rounded-full bg-red-500/20 px-1.5 text-[10px] font-semibold text-red-300">{errorCount}</span>
              )}
              <Maximize2 className="h-3 w-3 text-slate-500" />
            </span>
          </div>
          {activeTranscriptions > 0 && (
            <div className="mt-1.5 flex items-center gap-2">
              <div
                role="status"
                aria-label="Transcribing, progress unavailable"
                title="Transcribing, progress unavailable"
                className="h-1 flex-1 overflow-hidden rounded-full bg-slate-700"
              >
                <div className="h-full w-1/2 motion-safe:animate-pulse rounded-full bg-purple-500" />
              </div>
            </div>
          )}
        </button>
      </div>
      {overlay}
    </>
  )
}

// =============================================================================
// Operations overlay — the full detail surface (renderer-only, not an OS window)
// =============================================================================

interface OperationsOverlayProps {
  open: boolean
  onClose: () => void
  items: TranscriptionItem[]
  downloads: DownloadQueueEntry[]
  /** Failures from earlier app sessions, shown collapsed. */
  earlierItems: TranscriptionItem[]
  earlierDownloads: DownloadQueueEntry[]
  onClearEarlier: (transcriptionIds: string[], downloadFilenames: string[]) => Promise<void>
  recordingIndex: ReturnType<typeof indexOperationRecordings>
  /** Downloads or transcriptions paused (the combined switch). */
  paused: boolean
  /** Transcription queue alone, for the retry toast wording. */
  transcriptionPaused: boolean
  onTogglePause: () => void
  onGoTo: (item: TranscriptionItem) => void
  onPrioritize: (id: string) => void
  onDeprioritize: (id: string) => void
  onCancel: (recordingId: string) => void
  onRetry: (id: string) => Promise<boolean>
  onDismiss: (id: string) => Promise<boolean>
  onDismissAllFailed: () => Promise<number>
  onCancelDownload: (filename: string) => void
  onCancelAllDownloads: () => void
  onGoToDownload: (filename: string) => void
  onClearFinishedDownloads: () => Promise<void>
  onDismissDownload: (filename: string) => Promise<boolean>
  onRetryFailedDownloads: () => Promise<number>
}

function OperationsOverlay({
  open,
  onClose,
  items,
  downloads,
  earlierItems,
  earlierDownloads,
  onClearEarlier,
  recordingIndex,
  paused,
  transcriptionPaused,
  onTogglePause,
  onGoTo,
  onPrioritize,
  onDeprioritize,
  onCancel,
  onRetry,
  onDismiss,
  onDismissAllFailed,
  onCancelDownload,
  onCancelAllDownloads,
  onGoToDownload,
  onClearFinishedDownloads,
  onDismissDownload,
  onRetryFailedDownloads
}: OperationsOverlayProps) {
  const pauseReason = useTranscriptionStore((s) => s.pauseReason)
  const pauseDetail = useTranscriptionStore((s) => s.pauseDetail)
  const pauseLabel = queuePauseLabel(pauseReason)
  const [copiedErrorId, setCopiedErrorId] = useState<string | null>(null)
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set())
  const [earlierOpen, setEarlierOpen] = useState(false)
  const [clearingEarlier, setClearingEarlier] = useState(false)

  const withBusy = useCallback(async (id: string, action: () => Promise<boolean>, successMessage: string) => {
    setBusyIds((current) => new Set(current).add(id))
    try {
      const ok = await action()
      if (ok) toast.success(successMessage)
      else toast.error('Operation could not be updated')
    } finally {
      setBusyIds((current) => {
        const next = new Set(current)
        next.delete(id)
        return next
      })
    }
  }, [])

  const copyError = useCallback(async (item: TranscriptionItem) => {
    if (!item.error) return
    try {
      await navigator.clipboard.writeText(item.error)
      setCopiedErrorId(item.id)
      window.setTimeout(() => setCopiedErrorId((current) => current === item.id ? null : current), 1800)
    } catch {
      setCopiedErrorId(null)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (!e.defaultPrevented && e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  const totalCount = items.length + downloads.length
  const earlierCount = earlierItems.length + earlierDownloads.length
  const canCancelAllDownloads = downloads.some(isCancelableDownload)
  const failedTranscriptionCount = items.filter((item) => item.status === 'failed').length
  const terminalDownloadCount = downloads.filter((item) => ['failed', 'cancelled', 'completed'].includes(item.status)).length
  const retryableDownloadCount = downloads.filter((item) => {
    if (!isRetryableDownloadItem(item)) return false
    return recordingIndex.byFilename.has(item.filename)
  }).length

  return createPortal(
    <div className="titlebar-no-drag fixed inset-0 z-50 flex items-center justify-center p-6" role="dialog" aria-modal="true" aria-label="Operations detail">
      <button type="button" aria-label="Close" className="absolute inset-0 bg-black/50" onClick={onClose} />
      <div className="relative z-10 flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-slate-700 bg-slate-900 text-slate-100 shadow-2xl">
        {pauseLabel && (
          <div className="px-4 py-2 text-xs text-amber-300">
            <p>{pauseLabel}</p>
            {pauseReason === 'no_engine_available' && pauseDetail && <p className="mt-1 text-amber-200/80" data-testid="operations-engine-wait-detail">{pauseDetail}</p>}
          </div>
        )}
        <div className="flex items-center justify-between border-b border-slate-700 px-4 py-3">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-purple-400" />
            <h2 className="text-sm font-semibold">Operations</h2>
            <span className="rounded-full bg-slate-700 px-1.5 text-[10px] text-slate-300">{totalCount}</span>
            {paused && (
              <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-amber-300">Paused</span>
            )}
          </div>
          <div className="flex items-center gap-1">
            {retryableDownloadCount > 0 && (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 gap-1.5 px-2 text-xs text-slate-300 hover:text-slate-100"
                onClick={() => void onRetryFailedDownloads()}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Retry downloads
              </Button>
            )}
            {(failedTranscriptionCount > 0 || terminalDownloadCount > 0) && (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 gap-1.5 px-2 text-xs text-slate-300 hover:text-slate-100"
                onClick={() => {
                  void Promise.all([
                    failedTranscriptionCount > 0 ? onDismissAllFailed() : Promise.resolve(0),
                    terminalDownloadCount > 0 ? onClearFinishedDownloads() : Promise.resolve()
                  ]).then(([count]) => {
                    if (count > 0) toast.success(`${count} transcription failure${count === 1 ? '' : 's'} dismissed`)
                  })
                }}
                aria-label="Clear failed operations"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Clear failures
              </Button>
            )}
            {canCancelAllDownloads && (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 gap-1.5 px-2 text-xs text-red-400 hover:text-red-300"
                onClick={onCancelAllDownloads}
                aria-label="Cancel all downloads"
              >
                <X className="h-3.5 w-3.5" />
                Cancel all downloads
              </Button>
            )}
            {(paused ||
              items.some((i) => i.status === 'pending' || i.status === 'processing') ||
              downloads.some((d) => d.status === 'pending' || d.status === 'downloading')) && (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 gap-1.5 px-2 text-xs text-slate-300 hover:text-slate-100"
                onClick={onTogglePause}
                aria-label={paused ? 'Resume processing' : 'Pause processing'}
              >
                {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
                {paused ? 'Resume' : 'Pause'}
              </Button>
            )}
            <Button variant="ghost" size="icon" className="h-7 w-7 text-slate-400 hover:text-slate-100" onClick={onClose} aria-label="Close">
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          {totalCount === 0 && earlierCount === 0 ? (
            <p className="py-8 text-center text-sm text-slate-500">No active operations.</p>
          ) : (
            <div className="space-y-3">
              {downloads.length > 0 && (
                <section aria-label="Downloads">
                  <h3 className="mb-1 flex items-center gap-1.5 px-2 text-[11px] font-medium uppercase tracking-wide text-slate-500">
                    <Download className="h-3 w-3" />
                    Downloads
                    <span className="rounded-full bg-slate-700 px-1.5 text-[10px] text-slate-300">{downloads.length}</span>
                  </h3>
                  <ul className="space-y-1">
                    {downloads.map((dl) => {
                      const dlLabel = operationLabel(recordingIndex.byFilename.get(dl.filename))
                      return (
                      <li key={`dl-${dl.filename}`} className="flex items-center gap-3 rounded-md px-2 py-2 hover:bg-slate-800">
                        {dl.status === 'cancelling' ? (
                          <RefreshCw className="h-4 w-4 shrink-0 animate-spin text-amber-400" />
                        ) : dl.status === 'failed' ? (
                          <AlertCircle className="h-4 w-4 shrink-0 text-red-400" />
                        ) : (
                          <Download className={cn('h-4 w-4 shrink-0', dl.status === 'cancelled' ? 'text-slate-500' : 'text-emerald-400')} />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm text-slate-100">{dlLabel}</div>
                          <div className="truncate text-[11px] text-slate-500">
                            {downloadStatus(dl)}
                            {dl.size > 0 ? ` · ${formatBytes(dl.size)}` : ''}
                            {dl.error ? ` · ${dl.error}` : ''}
                          </div>
                        </div>
                        {(() => {
                          const sourceAvailable = recordingIndex.byFilename.has(dl.filename)
                          return (
                            <div className="flex shrink-0 items-center gap-1">
                              {sourceAvailable ? (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 gap-1.5 px-2 text-xs text-slate-300 hover:text-sky-300"
                                  onClick={() => onGoToDownload(dl.filename)}
                                >
                                  <CornerUpRight className="h-3.5 w-3.5" />
                                  View source
                                </Button>
                              ) : dl.status === 'failed' ? (
                                <span className="px-2 text-[11px] text-amber-300">Source unavailable</span>
                              ) : null}
                            </div>
                          )
                        })()}
                        {(dl.status === 'failed' || dl.status === 'cancelled') && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 gap-1.5 px-2 text-xs text-slate-300 hover:text-slate-100"
                            disabled={busyIds.has(`download:${dl.filename}`)}
                            onClick={() => void withBusy(
                              `download:${dl.filename}`,
                              () => onDismissDownload(dl.filename),
                              'Download failure dismissed'
                            )}
                            aria-label={`Dismiss download failure ${dlLabel}`}
                          >
                            <X className="h-3.5 w-3.5" />
                            Dismiss
                          </Button>
                        )}
                        {(isCancelableDownload(dl) || dl.status === 'cancelling') && (
                          <IconBtn
                            label={`Cancel download ${dlLabel}`}
                            danger
                            disabled={dl.status === 'cancelling'}
                            onClick={() => onCancelDownload(dl.filename)}
                          >
                            <X className="h-4 w-4" />
                          </IconBtn>
                        )}
                      </li>
                      )
                    })}
                  </ul>
                </section>
              )}

              {items.length > 0 && (
                <section aria-label="Transcriptions">
                  <h3 className="mb-1 flex items-center gap-1.5 px-2 text-[11px] font-medium uppercase tracking-wide text-slate-500">
                    <Sparkles className="h-3 w-3" />
                    Transcriptions
                    <span className="rounded-full bg-slate-700 px-1.5 text-[10px] text-slate-300">{items.length}</span>
                  </h3>
                  <ul className="space-y-1">
              {items.map((item) => {
                const rec = recordingIndex.byId.get(item.recordingId)
                const title = operationLabel(rec)
                const isPending = item.status === 'pending'
                const isFailed = item.status === 'failed'
                const startedAt = formatOperationTime(item.startedAt)
                const failedAt = formatOperationTime(item.completedAt)
                const queuedAt = formatOperationTime(item.createdAt)
                const isBusy = busyIds.has(item.id)
                return (
                  <li
                    key={item.id}
                    className={cn(
                      'rounded-md px-2 py-2 transition-colors hover:bg-slate-800',
                      isFailed && 'bg-red-950/20'
                    )}
                  >
                    <div className="flex items-center gap-3">
                      {item.status === 'processing' && <RefreshCw className="h-4 w-4 shrink-0 animate-spin text-purple-400" />}
                      {isPending && <div className="h-3 w-3 shrink-0 rounded-full bg-yellow-500/70" />}
                      {isFailed && <AlertCircle className="h-4 w-4 shrink-0 text-red-400" />}

                      <div className="min-w-0 flex-1 text-left">
                        <div className="truncate text-sm text-slate-100 hover:text-sky-300">{title}</div>
                        <div className="truncate text-[11px] tabular-nums text-slate-400">
                          {transcriptionStatus(item.status)} · {attemptLabel(item)}
                        </div>
                        <TranscriptionActivity item={item} onStop={onCancel} onRetry={item.status === 'cancelled' ? (id) => { void onRetry(id) } : undefined} onDismiss={(id) => { void onDismiss(id) }} />
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {rec && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 gap-1.5 px-2 text-xs text-slate-300 hover:text-sky-300"
                            onClick={() => onGoTo(item)}
                          >
                            <CornerUpRight className="h-3.5 w-3.5" />
                            View source
                          </Button>
                        )}
                        {isPending && (
                          <>
                            <IconBtn label="Prioritize" onClick={() => onPrioritize(item.id)}>
                              <ArrowUp className="h-4 w-4" />
                            </IconBtn>
                            <IconBtn label="Deprioritize" onClick={() => onDeprioritize(item.id)}>
                              <ArrowDown className="h-4 w-4" />
                            </IconBtn>
                          </>
                        )}
                        {isFailed ? (
                          <>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 gap-1.5 px-2 text-xs text-slate-200 hover:text-white"
                              disabled={isBusy}
                              aria-busy={isBusy || undefined}
                              title={isBusy ? 'Updating' : undefined}
                              onClick={() => void withBusy(
                                item.id,
                                () => onRetry(item.id),
                                transcriptionPaused ? 'Retry queued — transcription queue is paused' : 'Retry queued'
                              )}
                            >
                              {isBusy ? <BusyIcon className="h-3.5 w-3.5" /> : <RotateCcw className="h-3.5 w-3.5" />}
                              Retry
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 gap-1.5 px-2 text-xs text-slate-400 hover:text-red-300"
                              disabled={isBusy}
                              onClick={() => void withBusy(item.id, () => onDismiss(item.id), 'Failure dismissed')}
                            >
                              <X className="h-3.5 w-3.5" />
                              Dismiss
                            </Button>
                          </>
                        ) : isPending ? (
                          <IconBtn label="Remove from queue" danger onClick={() => onCancel(item.recordingId)}>
                            <X className="h-4 w-4" />
                          </IconBtn>
                        ) : null}
                      </div>
                    </div>

                    {isFailed && (
                      <details className="group mt-2 ms-7 rounded-md bg-slate-950/70">
                        <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md px-3 py-2 text-xs font-medium text-red-200 outline-hidden hover:bg-slate-800/80 focus-visible:ring-1 focus-visible:ring-red-400 [&::-webkit-details-marker]:hidden">
                          <ChevronDown className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-180" />
                          <span>Failure details</span>
                          {failedAt && <span className="ms-auto tabular-nums font-normal text-slate-400">Failed {failedAt}</span>}
                        </summary>
                        <div className="space-y-3 px-3 pb-3">
                          <dl className="grid grid-cols-1 gap-1 text-[11px] text-slate-400 sm:grid-cols-2">
                            <div><dt className="inline text-slate-500">Attempts: </dt><dd className="inline text-slate-200">{item.attempts}</dd></div>
                            <div><dt className="inline text-slate-500">Retries: </dt><dd className="inline text-slate-200">{item.retryCount}</dd></div>
                            <div><dt className="inline text-slate-500">First queued: </dt><dd className="inline tabular-nums text-slate-200">{queuedAt ?? 'Unknown'}</dd></div>
                            <div><dt className="inline text-slate-500">Last started: </dt><dd className="inline tabular-nums text-slate-200">{startedAt ?? 'Unknown'}</dd></div>
                          </dl>
                          {item.error && (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 gap-1.5 px-2 text-xs text-slate-300 hover:text-white"
                              onClick={() => void copyError(item)}
                              aria-label={`Copy error for ${title}`}
                            >
                              {copiedErrorId === item.id ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                              {copiedErrorId === item.id ? 'Copied' : 'Copy error'}
                            </Button>
                          )}
                        </div>
                      </details>
                    )}
                  </li>
                )
              })}
                  </ul>
                </section>
              )}

              {earlierCount > 0 && (
                <section aria-label="Earlier failures" className="border-t border-slate-800 pt-2">
                  <div className="flex items-center gap-2 px-2">
                    <button
                      type="button"
                      className="flex flex-1 items-center gap-1.5 text-left text-[11px] font-medium uppercase tracking-wide text-slate-500 hover:text-slate-300"
                      aria-expanded={earlierOpen}
                      onClick={() => setEarlierOpen((v) => !v)}
                    >
                      <ChevronRight className={cn('h-3 w-3 transition-transform', earlierOpen && 'rotate-90')} />
                      Earlier failures ({earlierCount})
                    </button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 gap-1.5 px-2 text-xs text-slate-300 hover:text-slate-100"
                      disabled={clearingEarlier}
                      aria-label="Clear earlier failures"
                      onClick={() => {
                        setClearingEarlier(true)
                        void onClearEarlier(
                          earlierItems.map((i) => i.id),
                          earlierDownloads.map((d) => d.filename)
                        ).finally(() => setClearingEarlier(false))
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      Clear
                    </Button>
                  </div>
                  {earlierOpen && (
                    <ul className="mt-1 space-y-1">
                      {earlierDownloads.map((dl) => (
                        <li key={`earlier-dl-${dl.filename}`} className="flex items-center gap-3 rounded-md px-2 py-1.5 text-slate-400">
                          <Download className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-sm">{operationLabel(recordingIndex.byFilename.get(dl.filename))}</div>
                            <div className="truncate text-[11px] text-slate-500">{downloadStatus(dl)}{dl.error ? ` · ${dl.error}` : ''}</div>
                          </div>
                        </li>
                      ))}
                      {earlierItems.map((item) => (
                        <li key={`earlier-${item.id}`} className="flex items-center gap-3 rounded-md px-2 py-1.5 text-slate-400">
                          <Sparkles className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-sm">{operationLabel(recordingIndex.byId.get(item.recordingId))}</div>
                            <div className="truncate text-[11px] text-slate-500">
                              {formatOperationTime(item.completedAt) ?? 'Failed'}{item.error ? ` · ${item.error}` : ''}
                            </div>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}

function IconBtn({
  label,
  onClick,
  danger,
  disabled,
  children
}: {
  label: string
  onClick: () => void
  danger?: boolean
  disabled?: boolean
  children: React.ReactNode
}) {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className={cn('h-6 w-6 text-slate-400', danger ? 'hover:text-red-400' : 'hover:text-slate-100')}
            onClick={onClick}
            disabled={disabled}
            aria-label={label}
          >
            {children}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}
