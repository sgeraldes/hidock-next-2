/**
 * SourceReader Component
 *
 * The Library's center detail panel for a selected recording. ONE scrolling
 * column, whose sections stick to the top as you scroll past them.
 *
 *  Head (scrolls away):
 *    - Title (inline-editable) + transcription status
 *    - A curated meta strip (date · duration · location)
 *    - Primary CTAs (Play/Download, Transcribe/Re-transcribe ▾, Ask, overflow)
 *
 *  Sections, in column order — player, metadata, moments, summary, transcript:
 *    - Each can be expanded, minimized, docked, hidden, or maximized, and that
 *      choice persists in `readerSectionModes`.
 *    - Each header strip pins to the top while its section is on screen,
 *      stacking under the strips above it within a budget.
 *    - The player has no labeled strip. Its section controls sit next to its
 *      1x speed selector; minimized or docked, the player itself is a one-line
 *      bar that pins in the strip's place. Expanded, it does not pin.
 *    - Participants (who actually spoke) chips — derived from the SAME resolved
 *      speaker map the transcript uses, so a renamed speaker updates here too
 *
 * Until 2026-09-22 this was two resizable panes ("context area" / "reading
 * area") with a handle between them, and scrolling was forbidden from touching
 * the layout. Both are gone. PINNING IS PRESENTATION: scrolling never writes
 * `readerSectionModes`. See useStickySectionPins and
 * docs/superpowers/specs/2026-09-22-reader-sticky-sections-design.md.
 */

import { isPcRecordingFilename } from '@/shared/pc-recording'
import { useState, useEffect, useCallback, useMemo, useRef, useLayoutEffect, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { useReaderFind, ReaderFindBar, FindText, type ReaderFindSession } from './ReaderFind'
import { fromStoredSegments, parseTranscriptSegments } from '../utils/transcriptSegments'
import type { FindDocument } from '../utils/transcriptFind'
import { TranscriptViewer, type StoredSegment, type TranscriptContentUpdate } from './TranscriptViewer'
import { TranscriptIntegrityPanel } from './TranscriptIntegrityPanel'
import { TranscriptTimingReview, useTranscriptTimingReview } from './TranscriptTimingReview'
import { useTranscriptSegmentNavigation, readerTimingIssueLines, type ReaderTimingIssue } from '../utils/transcriptSegmentNavigation'
import { TranscriptionStatusBadge } from './TranscriptionStatusBadge'
import { RecordingRecovery, RecoveryStatus } from './RecordingRecovery'
import { StatusIcon } from './StatusIcon'
import { WaveformPlayer, type TimelineEvent, type TimelineEventDetail, type TimelineEventPatch, type SentimentScorePoint, type WaveformPlayerMode } from './WaveformPlayer'
import { SpeakerAssignPopover, type AssignScope } from './SpeakerAssignPopover'
import { useReaderPeople, type ParticipantChip } from '../hooks/useReaderPeople'
import { useRecordingAudioMetadata } from '../hooks/useRecordingAudioMetadata'
import { deriveSpeakerRanges, type DerivedSpeakerRange } from '@/features/library/utils/speakerRanges'
import { getDisplayTitle } from '@/features/library/utils/getDisplayTitle'
import { isTranscriptTrusted, trustedSummary, untrustedSummaryNote, integrityIssues } from '@/features/library/utils/transcriptIntegrity'
import { getSourceType } from '@/features/library/utils/sourceType'
import { ArtifactReader } from './ArtifactReader'
import { RecordingSplitEditor } from './RecordingSplitEditor'
import { DeviceRecordingMarkers, DeviceRecordingTrackExport } from '@/components/DeviceRecordingMarkers'
import { HiddenReaderSections, ReaderSectionActions } from './ReaderSectionControls'
import { ReaderSection } from './ReaderSection'
import { SpeakerLaneTimeline } from './SpeakerLaneTimeline'
import { TimelineEventList, timelineEventText } from './TimelineEventList'
import { useStickySectionPins } from '../hooks/useStickySectionPins'
import { useUIStore } from '@/store/useUIStore'
import { useLibraryStore, type ReaderSectionId, type ReaderSectionMode, type ReaderSectionModes } from '@/store/useLibraryStore'
import { UnifiedRecording, hasLocalPath, isDeviceOnly, isRecordingBacked } from '@/types/unified-recording'
import type { DownloadStatus } from '@/store/useAppStore'
import { Transcript, Meeting, MeetingAttendee, parseJsonArray } from '@/types'
import { Calendar, CloudDownload, Download, Trash2, Wand2, RefreshCw, Clock, Play, Pause, SkipBack, SkipForward, ChevronRight, Pencil, Check, Edit2, Link, X, ExternalLink, FolderOpen, MoreHorizontal, Folder, Plus, EyeOff, Eye, Sparkles, ChevronDown, Cloud, Cpu, Users, Mail, UserCog, Scissors } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { BusyIcon, Working, WorkingBar } from '@/components/ui/working'
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover'
import { HoverCard, HoverCardTrigger, HoverCardContent } from '@/components/ui/hover-card'
import { PersonHoverCard } from '@/components/entity/EntityHoverCards'

/** Minimal project shape the assignment picker needs (id + name). */
type PickerProject = { id: string; name: string }
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import {
  Select, SelectTrigger, SelectValue, SelectContent, SelectItem
} from '@/components/ui/select'
import { toast } from '@/components/ui/toaster'
import { RecordingLinkDialog } from '@/components/RecordingLinkDialog'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import {
  LABEL_DELETE_FROM_DEVICE,
  LABEL_MOVE_TO_TRASH,
  LABEL_DELETE_PERMANENTLY,
  SCOPE_DEVICE_DELETE,
  SCOPE_DEVICE_DELETE_SYNCED,
  SCOPE_DEVICE_NOT_CONNECTED,
  SCOPE_TRASH,
  SCOPE_PERMANENT,
  ariaLabelWithScope
} from '@/features/library/utils/deletionCopy'
import { formatDateTime, formatDuration, formatBytes, cn } from '@/lib/utils'
import { formatSmartDate, formatRelativeDate } from '@/lib/smartDate'
import { useTranscriptionStore } from '@/store/features/useTranscriptionStore'
import { useAudioControls } from '@/components/OperationController'
import { usePlayerPreferences, speedLabel } from '@/lib/player-preferences'
import { formatTimestamp } from '@/utils/audioUtils'
import { GenerateSummaryPanel } from './GenerateSummaryPanel'

/**
 * The reader's sections, in the order they appear in the single scrolling
 * column, which is also the order their strips stack in when they pin.
 */
const READER_SECTION_LABELS: Record<ReaderSectionId, string> = {
  player: 'Player',
  metadata: 'Metadata',
  moments: 'Actions & decisions',
  summary: 'Summary',
  transcript: 'Full transcript'
}

/** Reader width (px) below which the docked bar drops to the bare scrubber. */
const NARROW_WIDTH_BREAKPOINT = 420

const CATEGORY_OPTIONS = [
  { value: 'meeting', label: 'Meeting' },
  { value: 'interview', label: 'Interview' },
  { value: '1:1', label: '1:1' },
  { value: 'brainstorm', label: 'Brainstorm' },
  { value: 'note', label: 'Note' },
  { value: 'other', label: 'Other' },
] as const

/**
 * Shape returned by the sibling "timeline-data" agent's IPC. Typed here (and the
 * call is made via an optional cast) so this file type-checks and degrades
 * gracefully BEFORE that IPC lands — colored bars + seek still work without it.
 *   window.electronAPI.recordings.getTimelineAnalysis(recordingId) → this
 *   window.electronAPI.recordings.analyzeTimeline(recordingId)     → backfill
 */
interface TimelineAnalysisResult {
  sentimentSegments?: Array<{ startSec: number; endSec: number; score: number }>
  eventMarkers?: Array<{ id: string; kind: 'action' | 'decision'; atSec: number; label: string; refId?: string }>
  /**
   * PERSISTED per-component completion flags, already reconciled by the
   * service against the transcript's current content hash. `true` means that
   * component's analysis completed for THIS content — even when its result is
   * honestly empty — so it must not be re-billed on remount/restart.
   */
  analysisStatus?: { sentimentAnalyzed?: boolean; markersAnalyzed?: boolean }
  /** Structured failure info from the service (analyzeTimeline results only). */
  analysisError?: { kind?: unknown; retryAfterMs?: number; message?: string }
}

interface TimelineData {
  events: TimelineEvent[]
  sentiment: SentimentScorePoint[]
}

interface ReaderProcessingRun {
  id: string
  stage: 'metadata' | 'schedule-match' | 'vad' | 'diarization' | 'transcription' | 'summary' | 'title' | 'meeting-resolution' | 'speaker-identity' | 'voice-id' | 'persistence' | 'actionable-detection' | 'timeline-analysis' | 'org-reconciliation' | 'graph-sync' | 'wiki-export' | 'rag-indexing'
  provider: string
  tool: string | null
  model: string | null
  version: string | null
  execution: 'local' | 'cloud' | 'provider-managed' | null
  status: 'pending' | 'running' | 'completed' | 'degraded' | 'failed' | 'cancelled'
  started_at?: string
  completed_at?: string | null
  duration_ms?: number | null
  usage_json?: string | null
  quality_status: string | null
  quality_json: string | null
  estimated_cost_amount: number | null
  estimated_cost_currency: string | null
  cost_method: string | null
  error_message?: string | null
}

interface ReaderMeetingCandidate {
  meetingId: string
  subject: string
  confidenceScore: number
  matchReason: string | null
  isAiSelected: boolean
  isUserConfirmed: boolean
  /** Jev's probability that this is the meeting, from what was said; null when Jev was not asked. */
  contentProbability?: number | null
}

/** The percentage a candidate chip shows: Jev's, from what was said, when there is one; else the time score. */
function candidatePercent(candidate: ReaderMeetingCandidate): number {
  const p = typeof candidate.contentProbability === 'number' ? candidate.contentProbability : candidate.confidenceScore
  return Math.round(p * 100)
}

/** Map the IPC result into the WaveformPlayer's props (1-based marker numbers). */
function mapTimelineAnalysis(res: TimelineAnalysisResult): TimelineData {
  const events = (res.eventMarkers ?? [])
    .slice()
    .sort((a, b) => a.atSec - b.atSec)
    .map((m, i) => ({
      id: m.id,
      timeSec: m.atSec,
      index: i + 1,
      label: m.label,
      kind: m.kind,
      refId: m.refId
    }))
  const sentiment = (res.sentimentSegments ?? []).map((s) => ({
    startSec: s.startSec,
    endSec: s.endSec,
    score: s.score
  }))
  return { events, sentiment }
}

/**
 * Cheap deterministic content hash (djb2-xor) for the timeline backfill's
 * revision key. Content-derived on purpose: the persisted transcript id is
 * STABLE (`trans_<recordingId>` via INSERT OR REPLACE) and created_at has only
 * second precision, so neither reliably changes across a retranscription — the
 * timeline-relevant CONTENT does.
 */
function contentHash(s: string | null | undefined): string {
  if (!s) return '0'
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

/**
 * Structured failure kind, produced by the MAIN-PROCESS timeline-analysis
 * service (classifyAnalysisError) where the raw provider error is available.
 * The renderer NEVER pattern-matches message text — localized or wrapped
 * messages carry the same structured kind.
 */
type AnalysisErrorKind = 'auth' | 'quota' | 'rate-limit' | 'network' | 'invalid-input' | 'unknown'

const ANALYSIS_ERROR_KINDS: ReadonlySet<string> = new Set([
  'auth', 'quota', 'rate-limit', 'network', 'invalid-input', 'unknown'
])

/** Coerce an over-the-wire kind to a known value ('unknown' when absent/novel). */
function normalizeErrorKind(kind: unknown): AnalysisErrorKind {
  return typeof kind === 'string' && ANALYSIS_ERROR_KINDS.has(kind) ? (kind as AnalysisErrorKind) : 'unknown'
}

/** A recorded backfill failure for one transcript revision. */
interface AnalysisFailure {
  kind: AnalysisErrorKind
  at: number
  /** Auto-attempts made so far for this revision (bounds 'unknown'). */
  attempts: number
  retryAfterMs?: number
}

/** Backfill guard entry: succeeded (possibly empty) vs failed-with-policy. */
type BackfillState = 'done' | AnalysisFailure

/** Kinds that never auto-retry — re-attempting just re-bills the same rejection. */
const PERMANENT_ERROR_KINDS: ReadonlySet<AnalysisErrorKind> = new Set(['auth', 'quota', 'invalid-input'])

/** 'unknown' failures get this many auto-attempts, then require manual Retry. */
const UNKNOWN_MAX_AUTO_ATTEMPTS = 2

/**
 * Mirror of the service's RETRY_AFTER_MAX_MS (timeline-analysis.ts — the
 * renderer cannot import main-process modules). The service clamps parsed
 * retry-after hints to this cap; the renderer defensively re-clamps and treats
 * any hint AT the cap as needs-attention (manual Retry) rather than promising
 * an auto-retry that far out.
 */
const RETRY_AFTER_MAX_MS = 15 * 60 * 1000

/**
 * The retry policy per failure, evaluated on each reader (re)open. Deliberately
 * TIMER-FREE — nothing is scheduled; time alone never triggers a retry, only
 * reopening the recording does (the transient pill copy says exactly that):
 *  - auth / quota / invalid-input → permanent: manual Retry only.
 *  - network                      → transient: auto-retry on next reopen.
 *  - rate-limit                   → transient: auto-retry on next reopen, but
 *                                   honoring a provider retry-after hint when
 *                                   one was supplied (checked at reopen time).
 *                                   A hint at/over RETRY_AFTER_MAX_MS behaves
 *                                   as permanent-until-Retry.
 *  - unknown                      → conservative: bounded auto-attempts
 *                                   (UNKNOWN_MAX_AUTO_ATTEMPTS), then manual.
 */
function analysisFailurePolicy(f: AnalysisFailure): { canAutoRetry: boolean; display: 'permanent' | 'transient' } {
  if (PERMANENT_ERROR_KINDS.has(f.kind)) return { canAutoRetry: false, display: 'permanent' }
  if (f.kind === 'rate-limit') {
    if (f.retryAfterMs !== undefined && f.retryAfterMs >= RETRY_AFTER_MAX_MS) {
      return { canAutoRetry: false, display: 'permanent' }
    }
    const ready = !f.retryAfterMs || Date.now() - f.at >= f.retryAfterMs
    return { canAutoRetry: ready, display: 'transient' }
  }
  if (f.kind === 'network') return { canAutoRetry: true, display: 'transient' }
  // 'unknown' — conservative bounded auto-retries, then treated as needs-attention.
  return f.attempts >= UNKNOWN_MAX_AUTO_ATTEMPTS
    ? { canAutoRetry: false, display: 'permanent' }
    : { canAutoRetry: true, display: 'transient' }
}

interface SourceReaderProps {
  /** A new Operations navigation request focuses this source's processing/transcript. */
  processingFocus?: number
  recording: UnifiedRecording | null
  transcript?: Transcript
  meeting?: Meeting
  isPlaying?: boolean
  currentTimeMs?: number
  onPlay?: () => void
  onStop?: () => void
  onSeek?: (startMs: number, endMs?: number) => void
  onFindSeek?: (startMs: number) => void
  findSession?: React.MutableRefObject<ReaderFindSession>
  // Action button callbacks
  onDownload?: () => void
  onTranscribe?: () => void
  onReprocessVibeVoice?: () => void
  onDelete?: () => void
  onDeletePermanent?: () => void
  /** Synced ("both") rows only (spec-005/F17 §D3) — erases the device copy via the
   *  existing renderer device path, keeps the local copy. */
  onDeleteFromDevice?: () => void
  onMarkPersonal?: () => void
  // State for button enabling/disabling
  deviceConnected?: boolean
  isDownloading?: boolean
  downloadProgress?: number
  downloadStatus?: DownloadStatus
  isDeleting?: boolean
  // Navigation
  onNavigateToMeeting?: (meetingId: string) => void
  // Metadata editing callback
  onMetadataEdited?: () => void
  // Select the first child after a successful recording split.
  onSplitCompleted?: (firstChildId: string) => void
  // Opens the source-scoped AI assistant drawer/overlay for this recording.
  onAskAboutSource?: () => void
  // The owner accepted or un-accepted a flagged transcript; reload its verdict.
  onIntegrityChanged?: () => void
  /** Close the reader and unselect the recording (the X next to the title). */
  onClose?: () => void
}

export function SourceReader({
  processingFocus,
  recording,
  transcript,
  meeting,
  isPlaying = false,
  currentTimeMs = 0,
  onPlay,
  onStop,
  onSeek,
  onFindSeek,
  findSession,
  onDownload,
  onTranscribe,
  // onReprocessVibeVoice is intentionally not consumed: the raw "VibeVoice"
  // button was replaced by the "Transcribe ▾" method picker below. The prop
  // remains in the interface so existing callers (Library) still type-check.
  onDelete,
  onDeletePermanent,
  onDeleteFromDevice,
  onMarkPersonal,
  deviceConnected = false,
  isDownloading = false,
  downloadProgress,
  downloadStatus,
  isDeleting = false,
  onNavigateToMeeting,
  onMetadataEdited,
  onSplitCompleted,
  onAskAboutSource,
  onIntegrityChanged,
  onClose
}: SourceReaderProps) {

  // Title editing state
  const [isEditingTitle, setIsEditingTitle] = useState(false)
  const [editedTitle, setEditedTitle] = useState('')
  const [isSavingTitle, setIsSavingTitle] = useState(false)
  const [metadataOpen, setMetadataOpen] = useState(false)
  // The marker and export controls only mount once the user opens Tools.
  const [toolsOpen, setToolsOpen] = useState(false)
  // Which value sections have scrolled above the top edge and so dock under the player.
  const [dockedSections, setDockedSections] = useState({ speakers: false, moments: false, summary: false })
  // The action or decision under the pointer or focus, shared by its row, chip and timeline line.
  const [highlightedEventId, setHighlightedEventId] = useState<string | null>(null)
  // Independent display switches for the expanded player; both default on.
  const [dockOpen, setDockOpen] = useState({ speakers: false, actions: false })
  const [showWaveform, setShowWaveform] = useState(true)
  const [showSentiment, setShowSentiment] = useState(true)

  // Default the metadata panel open for a device-only source, and re-decide ONLY
  // when a different source is selected. Expressed as React's documented
  // "adjust state when a prop changes" pattern rather than an effect: keying an
  // effect on `recording?.id` while reading `recording` trips
  // react-hooks/exhaustive-deps, and satisfying that rule by adding `recording`
  // would re-run on every mutation of the row (a status tick, a download
  // finishing) and clobber the panel the user just opened or closed. This runs
  // during render, so it also drops the extra commit the effect cost.
  const [metadataSourceId, setMetadataSourceId] = useState<string | undefined>(recording?.id)
  if (recording?.id !== metadataSourceId) {
    setMetadataSourceId(recording?.id)
    setMetadataOpen(recording ? isDeviceOnly(recording) || recording.transcriptionStatus === 'no_speech' : false)
  }

  // Split mode keeps a cut point independent from the playback head. Waveform
  // clicks and transcript timestamps both update this same value.
  const [splitMode, setSplitMode] = useState(false)
  const [splitPointSec, setSplitPointSec] = useState(0)
  const splitPlayerModeBeforeRef = useRef<ReaderSectionMode | null>(null)

  // Category saving state
  const [isSavingCategory, setIsSavingCategory] = useState(false)

  // Meeting link dialog state
  const [linkDialogOpen, setLinkDialogOpen] = useState(false)
  const [showUnlinkConfirmation, setShowUnlinkConfirmation] = useState(false)

  // LAYER ONE: what the user chose, and the only layer that persists. Scrolling
  // never writes here. The second layer (which sections are stuck to the top
  // right now) is derived below and lives only as long as this component does.
  const persistedSectionModes = useLibraryStore((s) => s.readerSectionModes)
  const setReaderSectionMode = useLibraryStore((s) => s.setReaderSectionMode)
  useEffect(() => {
    if (!processingFocus) return
    useLibraryStore.getState().restoreReaderSection()
    setReaderSectionMode('transcript', 'expanded')
    const timer = setTimeout(() => {
      // The reader root is the find bar's root ([data-reader-find]); only one reader is mounted.
      const root = document.querySelector('[data-reader-find]')
      const target = root?.querySelector('[data-testid="reader-section-transcript"]') ?? root?.querySelector('[data-processing-status]')
      target?.scrollIntoView?.({ block: 'start' })
    }, 0)
    return () => clearTimeout(timer)
  }, [processingFocus, recording?.id, transcript, setReaderSectionMode])
  // A store rehydrated by an older build, or a test that calls setState with a
  // partial map, can be missing a section. `migrate` covers the first case; this
  // covers the second, and costs nothing.
  const readerSectionModes = useMemo<ReaderSectionModes>(
    () => ({
      player: persistedSectionModes?.player ?? 'expanded',
      metadata: persistedSectionModes?.metadata ?? 'expanded',
      moments: persistedSectionModes?.moments ?? 'expanded',
      summary: persistedSectionModes?.summary ?? 'expanded',
      transcript: persistedSectionModes?.transcript ?? 'expanded'
    }),
    [persistedSectionModes]
  )
  const maximizedSection = useLibraryStore((s) => s.readerMaximizedSection)
  const maximizeReaderSection = useLibraryStore((s) => s.maximizeReaderSection)
  const restoreMaximizedSection = useLibraryStore((s) => s.restoreReaderSection)

  useEffect(() => {
    setSplitMode(false)
    setSplitPointSec(0)
    return () => {
      if (splitPlayerModeBeforeRef.current !== null) {
        setReaderSectionMode('player', splitPlayerModeBeforeRef.current)
        splitPlayerModeBeforeRef.current = null
      }
    }
  }, [recording?.id, setReaderSectionMode])

  // Rich timeline analysis (event markers + sentiment) for full mode, fetched
  // from the sibling IPC when a recording opens. Null until (and if) it resolves.
  const [timeline, setTimeline] = useState<TimelineData | null>(null)
  // True while a one-time analyzeTimeline() backfill is computing sentiment +
  // markers for an already-transcribed recording (drives the subtle "Analyzing
  // timeline…" indicator). Preload does not expose the incremental
  // recordings:timelineProgress event, so the in-flight backfill promise is the
  // signal we have — shown until it resolves.
  const [analyzingTimeline, setAnalyzingTimeline] = useState(false)

  // B1 cross-highlight: clicking a numbered timeline marker (or its event-list
  // row) asks the transcript to scroll to + pulse the matching turn. The nonce
  // re-fires the pulse when the same marker is clicked twice. Reset per recording.
  const [transcriptHighlight, setTranscriptHighlight] = useState<{ atMs: number; nonce: number } | null>(null)
  // "Go to the next line with this problem", from the integrity panel's labels.
  // Kept outside the component: a reader layout change can remount it.
  const segmentJump = useTranscriptSegmentNavigation(s => s.request)
  const issueJump = segmentJump?.recordingId === recording?.id ? segmentJump : null
  const highlightNonceRef = useRef(0)

  // B3 backfill guard, keyed by CONTENT-derived transcript revision (see
  // transcriptRevisionKey below). 'done' = analysis succeeded (even if empty) —
  // never auto-repeated for that revision. A failure records the structured
  // {kind, at, attempts, retryAfterMs}; analysisFailurePolicy decides on each
  // REOPEN whether to auto-retry (timer-free by design). A ref (not module
  // state) so it scopes to the mounted reader session.
  const backfillStateRef = useRef<Map<string, BackfillState>>(new Map())
  // Surfaces the failed state + which pill to show ('permanent' needs the
  // user's attention; 'transient' will auto-retry on the next reopen).
  const [timelineAnalysisFailure, setTimelineAnalysisFailure] = useState<'permanent' | 'transient' | null>(null)
  // Bumped by the explicit Retry — re-runs the analysis effect for the same key.
  const [analysisRetryNonce, setAnalysisRetryNonce] = useState(0)

  // Transcription warning state. `pendingTranscribe` holds the exact action to
  // run once the user confirms past the "may overwrite your edits" dialog — this
  // lets the same warning guard both the primary Transcribe and the explicit
  // per-method (Gemini / Local) choices.
  const [metadataEdited, setMetadataEdited] = useState(false)
  const [showTranscribeWarning, setShowTranscribeWarning] = useState(false)
  const [pendingTranscribe, setPendingTranscribe] = useState<(() => void) | null>(null)

  // Re-diarize progress (mirrors re-transcribe: a transient "running" flag while
  // the new pass is queued/running).
  const [reDiarizing, setReDiarizing] = useState(false)

  // Sidebar transcription dock mirror — kept in sync when we queue via the
  // explicit-method picker (same as useOperations does for the default path).
  const addToQueue = useTranscriptionStore((s) => s.addToQueue)
  // Percentage of this recording's running transcription; null until the first progress event.
  const transcriptionProgress = useTranscriptionStore((s) => {
    if (!recording) return null
    for (const item of s.queue.values()) {
      if (item.recordingId === recording.id && item.status === 'processing') return item.progress
    }
    return null
  })

  // Live duration: imported/watched files have no stored duration until the
  // waveform decode backfills it; show the freshly-decoded value meanwhile.
  const activePlayback = useUIStore(s => s.isPlaying && s.currentlyPlayingId === recording?.id)
  const waveformChannels = useUIStore(s => s.waveformLoadedForId === recording?.id ? s.playbackWaveformChannels : null)
  const [recoveryOpen, setRecoveryOpen] = useState(false)
  const queueFailure = useTranscriptionStore(s => Array.from(s.queue.values()).find(item => item.recordingId === recording?.id && item.status === 'failed')?.error)
  const livePlaybackDuration = useUIStore((s) => s.waveformDuration || (Number.isFinite(s.playbackDuration) ? s.playbackDuration : 0))
  const waveformLoadedForId = useUIStore((s) => s.waveformLoadedForId)
  const hasWaveformPeaks = useUIStore((s) => s.waveformLoadedForId === recording?.id && !!s.playbackWaveformData)

  // H6: When a transcribed recording is opened via the sidebar Library nav, the
  // parent may not have enriched the `transcript` prop yet — which left the reader
  // showing "Transcript not available" and a colorless waveform. Fetch the
  // transcript directly as a fallback so the transcript + per-speaker colors render
  // on first paint, regardless of how the recording was selected.
  const [fallbackTranscript, setFallbackTranscript] = useState<Transcript | undefined>(undefined)
  /** Recording whose transcript the fallback fetch is reading; the reader shows a placeholder meanwhile. */
  const [transcriptFetchingFor, setTranscriptFetchingFor] = useState<string | null>(null)
  // A manual correction must render immediately even when the Library parent is
  // still refreshing its transcript map. It stays scoped to this recording and
  // is cleared when another source is selected.
  const [editedTranscript, setEditedTranscript] = useState<Transcript | undefined>(undefined)
  const effectiveTranscript = editedTranscript ?? transcript ?? fallbackTranscript
  const [processingRuns, setProcessingRuns] = useState<ReaderProcessingRun[]>([])
  const [storedMeetingCandidates, setMeetingCandidates] = useState<ReaderMeetingCandidate[]>([])
  const recordingId = recording?.id
  const recordingSourceType = recording ? getSourceType(recording) : null
  const localPath = recording && recordingSourceType === 'audio' && hasLocalPath(recording) ? recording.localPath : undefined
  const audioMetadata = useRecordingAudioMetadata(
    recordingId && localPath ? recordingId : null,
    localPath ? JSON.stringify([localPath, recording?.size, recording?.duration, recording?.transcriptionStatus]) : null
  )

  // Reset all state when recording changes
  useEffect(() => {
    setIsEditingTitle(false)
    setEditedTitle('')
    setLinkDialogOpen(false)
    setShowUnlinkConfirmation(false)
    setMetadataEdited(false)
    setShowTranscribeWarning(false)
    setPendingTranscribe(null)
    setReDiarizing(false)
    setFallbackTranscript(undefined)
    setEditedTranscript(undefined)
    setProcessingRuns([])
    setMeetingCandidates([])
    setTranscriptHighlight(null)
    setToolsOpen(false)
    setHighlightedEventId(null)
  }, [recording?.id])

  // A completed re-transcription replaces the transcript row and therefore its
  // creation revision. Drop the local manual-edit mirror at that boundary so it
  // can never mask the newly generated transcript. Ordinary Library refreshes
  // keep the same revision and preserve the correction without a flicker.
  useEffect(() => {
    setEditedTranscript(undefined)
  }, [recording?.id, transcript?.created_at])

  const handleTranscriptUpdated = useCallback((update: TranscriptContentUpdate) => {
    setEditedTranscript((current) => {
      const base = current ?? transcript ?? fallbackTranscript
      if (!base) return current
      return {
        ...base,
        full_text: update.fullText,
        speakers: JSON.stringify(update.segments),
        word_count: update.wordCount,
        ...(update.integrity ? { integrity_status: update.integrity.status, integrity_json: update.integrity.json } : {})
      }
    })
    // The saved lines were checked again in the main process; reload the
    // transcript the warning reads, so it shows the new result.
    if (update.integrity) onIntegrityChanged?.()
    // A re-transcription would replace the user's correction, so reuse the
    // existing overwrite warning that already protects user-edited metadata.
    setMetadataEdited(true)
    onMetadataEdited?.()
  }, [fallbackTranscript, onIntegrityChanged, onMetadataEdited, transcript])

  // H6: Fetch the transcript directly when the parent didn't supply one but the
  // recording is transcribed (e.g. selection arrived via the sidebar Library nav
  // before enrichment landed). No-op when a transcript prop is already present.
  useEffect(() => {
    if (transcript) return
    if (!recording || !hasLocalPath(recording)) return
    if (recording.transcriptionStatus !== 'complete') return
    let cancelled = false
    const id = recording.id
    setTranscriptFetchingFor(id)
    ;(async () => {
      try {
        // ADV13: owner-management detail viewer — use the owner accessor so the
        // owner can still read their OWN trashed/personal/value-excluded transcript.
        const fetched = await window.electronAPI?.transcripts?.getByRecordingIdOwner(id)
        if (!cancelled && fetched) setFallbackTranscript(fetched as Transcript)
      } catch (err) {
        console.error('[SourceReader] Transcript fallback fetch failed:', err)
      } finally {
        if (!cancelled) setTranscriptFetchingFor((current) => (current === id ? null : current))
      }
    })()
    return () => {
      cancelled = true
      setTranscriptFetchingFor((current) => (current === id ? null : current))
    }
  }, [recording, transcript])

  useEffect(() => {
    if (!recordingId) return
    let cancelled = false
    ;(async () => {
      try {
        const result = await window.electronAPI?.transcripts?.getProcessingRuns?.({ recordingId })
        if (!cancelled) setProcessingRuns(result?.success ? result.data as ReaderProcessingRun[] : [])
      } catch {
        if (!cancelled) setProcessingRuns([])
      }
    })()
    return () => { cancelled = true }
    // transcriptionStatus: a run that ends no_speech writes no transcript, so
    // the status flip is the only signal that a new `vad` run exists to read.
  }, [recordingId, effectiveTranscript?.id, recording?.transcriptionStatus])

  const canSuggestMeetings = !!effectiveTranscript?.full_text?.trim() && isTranscriptTrusted(effectiveTranscript)
  const meetingCandidates = canSuggestMeetings ? storedMeetingCandidates : []
  useEffect(() => {
    setMeetingCandidates([])
    if (!recordingId || !canSuggestMeetings) return
    let cancelled = false
    ;(async () => {
      try {
        const result = await window.electronAPI?.recordings?.getCandidates?.(recordingId)
        if (!cancelled) setMeetingCandidates(result?.success ? (result.data as ReaderMeetingCandidate[]) : [])
      } catch {
        if (!cancelled) setMeetingCandidates([])
      }
    })()
    return () => { cancelled = true }
  }, [recordingId, meeting?.id, canSuggestMeetings, effectiveTranscript?.id, effectiveTranscript?.full_text])

  // Preload the waveform as soon as a playable recording is opened, so the
  // reader shows the visualization immediately instead of "Press Play to load
  // the waveform". The same decode backfills+persists the real duration, which
  // is why an imported file's header stops reading "Unknown". No-op when the
  // waveform for this recording is already loaded or currently loading, and a
  // safe no-op in tests where window.__audioControls is undefined.
  useEffect(() => {
    if (!recordingId || !localPath) return
    const { waveformLoadedForId: loadedId, waveformLoadingId } = useUIStore.getState()
    if (loadedId === recordingId || waveformLoadingId === recordingId) return
    window.__audioControls?.loadWaveformOnly(recordingId, localPath)
  }, [recordingId, localPath])

  // Parse the stored speaker/timestamp segments (Gemini or local ASR write
  // `speakers` as a JSON array of {speaker, start, end, text}). When present,
  // the viewer renders structured turns instead of re-parsing the plain text.
  // MUST stay above the early return: it (and the people hook below) guard on
  // props, so they run unconditionally and keep hook order stable whether or not
  // a recording is selected — otherwise selecting one adds a hook and React
  // throws "Rendered more hooks than during the previous render."
  const transcriptSegments = useMemo<StoredSegment[] | undefined>(() => {
    if (!effectiveTranscript?.speakers) return undefined
    try {
      const parsed = JSON.parse(effectiveTranscript.speakers)
      return Array.isArray(parsed) && parsed.length > 0 ? (parsed as StoredSegment[]) : undefined
    } catch {
      return undefined
    }
  }, [effectiveTranscript?.speakers])

  const timingReview = useTranscriptTimingReview(recording?.id, effectiveTranscript?.speakers)
  const setTimingSelection = timingReview.setSelected
  useEffect(() => {
    if (issueJump?.index !== undefined) setTimingSelection(issueJump.index)
  }, [issueJump?.nonce, issueJump?.index, setTimingSelection])
  const pastAudioEnd = integrityIssues(effectiveTranscript).some(issue => issue.code === 'past_audio_end')
  const timingIssueLines = useMemo(() => transcriptSegments
    ? readerTimingIssueLines(transcriptSegments.map(s => ({ start: typeof s.start === 'number' ? s.start : null, end: s.end ?? null, text: s.text, speaker: s.speaker, timingHidden: s.timingHidden })), pastAudioEnd)
    : [], [transcriptSegments, pastAudioEnd])
  const hasTimingFlags = timingIssueLines.some(codes => codes.length > 0)
  const pastAudioEndIndex = timingIssueLines.findIndex(codes => codes.includes('past_audio_end'))
  const jumpToTimingLine = (request: { index?: number; code?: ReaderTimingIssue }) => {
    let index = request.index
    const code = request.code
    if (code && code !== 'past_audio_end' && !transcriptSegments) {
      // No stored lines: the viewer finds the problem in the parsed text by its code.
      useTranscriptSegmentNavigation.getState().jump({ code, recordingId: recording?.id ?? '' })
      setReaderSectionMode('transcript', 'expanded')
      restoreMaximizedSection()
      return
    }
    if (code) {
      const matching = timingIssueLines.flatMap((codes, i) => codes.includes(code) ? [i] : [])
      index = matching.find(i => i > (timingReview.selected ?? -1)) ?? matching[0]
    }
    if (index === undefined) return
    timingReview.setSelected(index)
    useTranscriptSegmentNavigation.getState().jump({ index, recordingId: recording?.id ?? '' })
    setReaderSectionMode('transcript', 'expanded')
    restoreMaximizedSection()
  }

  const mentionedPeople = useMemo<Array<{ name: string; role?: string }>>(() => {
    if (!effectiveTranscript?.mentioned_people) return []
    try {
      const parsed = JSON.parse(effectiveTranscript.mentioned_people)
      return Array.isArray(parsed)
        ? parsed.filter((person): person is { name: string; role?: string } =>
            !!person && typeof person.name === 'string' && person.name.trim().length > 0)
        : []
    } catch {
      return []
    }
  }, [effectiveTranscript?.mentioned_people])

  // People (Participants + Invited), derived from the resolved speaker map so a
  // renamed speaker updates here immediately. Called unconditionally (no
  // useNavigate inside) to keep hook order stable across the null→selected
  // transition; the actual chip UIs (which DO navigate) mount conditionally.
  const people = useReaderPeople({
    meetingId: meeting?.id,
    attendees: meeting?.attendees,
    recordingId,
    segments: transcriptSegments,
  })

  // Timeline duration for the meeting timeline (stored duration, else the live
  // decoded value once the waveform loads). Kept as a hook (above the early
  // return) so the speaker-range memo below has a stable duration input.
  const timelineDurationSec = useMemo(() => {
    if (recording?.duration && recording.duration > 0) return recording.duration
    if (waveformLoadedForId === recording?.id && livePlaybackDuration > 0) return livePlaybackDuration
    return 0
  }, [recording?.duration, recording?.id, waveformLoadedForId, livePlaybackDuration])

  // Per-speaker colored bars + legend, derived CLIENT-SIDE from the transcript.
  // Each turn is resolved PER-TURN through `people.resolveRangeKey`, which
  // replays the same split/override/label-binding logic the Participants list
  // uses — so a split base label paints different colors on each side of the
  // boundary (matching its distinct chips), and a speaker who is ALSO a linked
  // meeting contact keys to that contact's `mc:` chip: chip swatch and bars
  // always share one color.
  const speakerTimeline = useMemo(
    () => deriveSpeakerRanges(transcriptSegments, timelineDurationSec, people.resolveRangeKey),
    [transcriptSegments, timelineDurationSec, people.resolveRangeKey]
  )

  // The recording's action items (parsed once) — the single home for these is the
  // timeline event-list below, NOT the transcript body (H3 de-duplication).
  // txEdits overlays user edits of transcript-derived items (persisted via
  // transcripts:updateExtractedItem) so every surface shows the corrected text.
  const [txEdits, setTxEdits] = useState<Record<string, string>>({})
  useEffect(() => { setTxEdits({}) }, [recordingId])
  // Actions and key points made from an untrusted transcript are not shown,
  // like its summary (kiro review of #136).
  const transcriptTrusted = isTranscriptTrusted(effectiveTranscript)
  const actionItems = useMemo(
    () => (transcriptTrusted ? parseJsonArray<string>(effectiveTranscript?.action_items) : [])
      .map((s) => s.trim())
      .filter(Boolean)
      .map((text, i) => txEdits[`txa_${i}`] ?? text),
    [effectiveTranscript?.action_items, txEdits, transcriptTrusted]
  )
  // Transcript-JSON key points (decision markers' fallback full text).
  const keyPoints = useMemo(
    () => (transcriptTrusted ? parseJsonArray<string>(effectiveTranscript?.key_points) : [])
      .map((s) => s.trim())
      .filter(Boolean)
      .map((text, i) => txEdits[`txk_${i}`] ?? text),
    [effectiveTranscript?.key_points, txEdits, transcriptTrusted]
  )

  // First-class action_items / decisions rows for the event list's detail surface
  // (full text + assignee/due/status/priority + editability). Fetched with the
  // timeline; joined by marker refId. Transcript-JSON items (refId `txa_`/`txk_`)
  // get editable details sourced from those transcript arrays.
  /** Highlighted timeline event, shared by the graph's markers and the list. */
  const [activeEventId, setActiveEventId] = useState<string | null>(null)
  const [eventRowDetails, setEventRowDetails] = useState<Record<string, TimelineEventDetail>>({})
  useEffect(() => {
    let cancelled = false
    setEventRowDetails({})
    if (!recordingId) return
    const api = window.electronAPI?.actionItems as unknown as {
      getForRecording?: (id: string) => Promise<{
        success: boolean
        data?: {
          actionItems?: Array<{ id: string; content: string; assignee: string | null; due_date: string | null; priority: string; status: string }>
          decisions?: Array<{ id: string; content: string; context: string | null }>
        }
      }>
    } | undefined
    if (typeof api?.getForRecording !== 'function') return
    ;(async () => {
      try {
        const res = await api.getForRecording!(recordingId)
        if (cancelled || !res?.success || !res.data) return
        const map: Record<string, TimelineEventDetail> = {}
        for (const a of res.data.actionItems ?? []) {
          map[a.id] = {
            kind: 'action',
            fullText: a.content,
            editable: true,
            assignee: a.assignee,
            dueDate: a.due_date,
            priority: a.priority,
            status: a.status
          }
        }
        for (const d of res.data.decisions ?? []) {
          map[d.id] = { kind: 'decision', fullText: d.content, editable: true, context: d.context }
        }
        setEventRowDetails(map)
      } catch { /* non-fatal: labels still render */ }
    })()
    return () => { cancelled = true }
  }, [recordingId, effectiveTranscript?.action_items, effectiveTranscript?.key_points])

  // The details map the event list consumes: first-class rows plus entries for
  // transcript-JSON markers (full text from the transcript arrays — editable too,
  // persisted through transcripts:updateExtractedItem).
  const eventDetails = useMemo<Record<string, TimelineEventDetail>>(() => {
    const map: Record<string, TimelineEventDetail> = { ...eventRowDetails }
    actionItems.forEach((text, i) => {
      map[`txa_${i}`] ??= { kind: 'action', fullText: text, editable: true }
      map[`ai-${i}`] ??= { kind: 'action', fullText: text, editable: true }
    })
    keyPoints.forEach((text, i) => {
      map[`txk_${i}`] ??= { kind: 'decision', fullText: text, editable: true }
    })
    return map
  }, [eventRowDetails, actionItems, keyPoints])

  // Persist an event edit (content and/or status) through the first-class tables
  // (or the transcript's extracted arrays for transcript-derived items), then
  // reflect the result locally.
  const handleEventUpdate = useCallback(
    async (event: TimelineEvent, patch: TimelineEventPatch): Promise<boolean> => {
      const refId = event.refId
      if (!refId || !event.kind || event.kind === 'note') return false
      try {
        // Transcript-derived items: refId `txa_<i>` (action_items) / `txk_<i>`
        // (key_points) — index-addressed edit of the transcript's JSON arrays.
        const txMatch = /^tx([ak])_(\d+)$/.exec(refId)
        if (txMatch) {
          if (patch.content === undefined || !recordingId) return false
          const kind = txMatch[1] === 'a' ? 'action' : 'decision'
          const index = parseInt(txMatch[2], 10)
          const res = await window.electronAPI.transcripts.updateExtractedItem({
            recordingId,
            kind,
            index,
            content: patch.content
          })
          if (!res?.success) {
            toast.error('Failed to update')
            return false
          }
          setTxEdits((prev) => ({ ...prev, [refId]: patch.content! }))
          toast.success(kind === 'action' ? 'Action item updated' : 'Decision updated')
          return true
        }

        if (event.kind === 'action') {
          const res = await window.electronAPI.actionItems.update({
            actionItemId: refId,
            ...(patch.content !== undefined ? { content: patch.content } : {}),
            ...(patch.status !== undefined ? { status: patch.status } : {})
          })
          if (!res?.success || !res.data) {
            toast.error('Failed to update action item')
            return false
          }
          const row = res.data as { content: string; status: string }
          setEventRowDetails((prev) =>
            prev[refId] ? { ...prev, [refId]: { ...prev[refId], fullText: row.content, status: row.status } } : prev
          )
          toast.success('Action item updated')
          return true
        }
        const res = await window.electronAPI.decisions.update({
          decisionId: refId,
          ...(patch.content !== undefined ? { content: patch.content } : {})
        })
        if (!res?.success || !res.data) {
          toast.error('Failed to update decision')
          return false
        }
        const row = res.data as { content: string }
        setEventRowDetails((prev) =>
          prev[refId] ? { ...prev, [refId]: { ...prev[refId], fullText: row.content } } : prev
        )
        toast.success('Decision updated')
        return true
      } catch (err) {
        console.error('Failed to update event:', err)
        toast.error('Failed to update')
        return false
      }
    },
    [recordingId]
  )

  // H3: Timeline events for the full-mode event-list. Prefer the sibling agent's
  // analysis markers; when those are absent, synthesize numbered markers from the
  // action items so the event-list is ALWAYS the reliable single home for them
  // (and they can be removed from the transcript body without being lost).
  const timelineEvents = useMemo<TimelineEvent[]>(() => {
    if (timeline?.events && timeline.events.length > 0) return timeline.events
    if (actionItems.length === 0 || timelineDurationSec <= 0) return []
    const decisionHint = /\b(decide|decision|approv|agree|ship|conclu|sign off)\b/i
    return actionItems.map((label, i) => {
      const frac = actionItems.length === 1 ? 0.5 : 0.05 + (0.9 * i) / (actionItems.length - 1)
      return {
        id: `ai-${i}`,
        refId: `txa_${i}`,
        timeSec: Math.min(timelineDurationSec, Math.max(0, frac * timelineDurationSec)),
        index: i + 1,
        label,
        kind: decisionHint.test(label) ? 'decision' : 'action'
      } as TimelineEvent
    })
  }, [timeline?.events, actionItems, timelineDurationSec])

  // The transcript REVISION this reader is looking at, derived from the
  // timeline-relevant CONTENT: speakers (sentiment windows), action_items +
  // key_points (event markers) and the full text. NOT from id/created_at — the
  // persisted id is stable (`trans_<recordingId>`, INSERT OR REPLACE) and
  // created_at has second precision, so two retranscriptions could share both
  // while their content (and therefore the correct analysis) differs. A
  // retranscription changes the content → new key → the backfill guard below is
  // invalidated and the analysis re-runs.
  const transcriptRevisionKey = useMemo(() => {
    const t = effectiveTranscript
    return [
      recordingId ?? '',
      t?.full_text?.length ?? 0,
      contentHash(t?.full_text),
      contentHash(t?.speakers),
      contentHash(t?.action_items),
      contentHash(t?.key_points)
    ].join(':')
  }, [recordingId, effectiveTranscript])

  // Fetch the sibling agent's timeline analysis when a recording opens (and again
  // when its transcript revision changes — e.g. a retranscription completed).
  // Empty or absent → attempt a one-time backfill via analyzeTimeline, then
  // re-read. All optional-cast so this file type-checks and no-ops before that
  // IPC lands.
  useEffect(() => {
    let cancelled = false
    setTimeline(null)
    setAnalyzingTimeline(false)
    setTimelineAnalysisFailure(null)
    if (!recordingId) return
    const api = window.electronAPI?.recordings as unknown as {
      getTimelineAnalysis?: (id: string) => Promise<TimelineAnalysisResult>
      analyzeTimeline?: (id: string) => Promise<TimelineAnalysisResult>
    } | undefined
    if (typeof api?.getTimelineAnalysis !== 'function') return
    ;(async () => {
      try {
        let res = await api.getTimelineAnalysis!(recordingId)
        // PER-COMPONENT eligibility (not aggregate emptiness): a partially
        // persisted analysis — markers landed but the Gemini sentiment pass
        // failed, or vice versa — must still enter the backfill/retry branch,
        // otherwise a markers-yes/sentiment-no recording would NEVER retry and
        // would lose its failure/Retry affordance on remount (the recorded
        // analysisError is not persisted).
        //
        // A component counts as missing only when it is empty AND not marked
        // completed by the PERSISTED analysisStatus (which the service
        // reconciles against the transcript's current content hash). This is
        // what makes success-empty survive a full unmount/remount/restart with
        // ZERO re-billed analyzeTimeline calls, while a retranscription
        // (content change) reads back not-completed and re-analyzes. Older
        // mains without analysisStatus behave as before (session guard only).
        const missingComponent = (r?: TimelineAnalysisResult) =>
          !r ||
          ((r.sentimentSegments?.length ?? 0) === 0 && r.analysisStatus?.sentimentAnalyzed !== true) ||
          ((r.eventMarkers?.length ?? 0) === 0 && r.analysisStatus?.markersAnalyzed !== true)
        // Already-transcribed recordings return empty until analyzeTimeline runs
        // once. Backfill it (best-effort) and show the "Analyzing timeline…" hint
        // meanwhile; per-speaker colors + playhead already render without this.
        // Guarded PER TRANSCRIPT REVISION (content-derived key): success — even
        // an honestly-empty result — is never auto-repeated; failures follow
        // analysisFailurePolicy, keyed on the STRUCTURED errorKind the service
        // classified (never message text). Timer-free: retries fire on REOPEN.
        // A retranscription changes the key and always gets a fresh attempt.
        if (missingComponent(res) && typeof api.analyzeTimeline === 'function') {
          const prior = backfillStateRef.current.get(transcriptRevisionKey)
          const priorFailure = prior !== undefined && prior !== 'done' ? prior : null
          const canAttempt =
            prior === undefined || (priorFailure !== null && analysisFailurePolicy(priorFailure).canAutoRetry)
          if (canAttempt) {
            const attempts = (priorFailure?.attempts ?? 0) + 1
            // Provisional 'done' — replaced with the failure record on error.
            backfillStateRef.current.set(transcriptRevisionKey, 'done')
            if (!cancelled) setAnalyzingTimeline(true)
            try {
              // The IPC always resolves; a failed run carries a structured
              // analysisError. A transport-level rejection (no structure at
              // all) is conservatively 'unknown'.
              let analysisError: TimelineAnalysisResult['analysisError'] | null = null
              try {
                const out = await api.analyzeTimeline(recordingId)
                analysisError = out?.analysisError ?? null
              } catch {
                analysisError = { kind: 'unknown' }
              }
              if (analysisError) {
                // Trust only a validated, CLAMPED retry-after (the service
                // already clamps; re-clamp defensively for older mains).
                const rawRetryAfter = analysisError.retryAfterMs
                const retryAfterMs =
                  typeof rawRetryAfter === 'number' && Number.isFinite(rawRetryAfter) && rawRetryAfter > 0
                    ? Math.min(rawRetryAfter, RETRY_AFTER_MAX_MS)
                    : undefined
                const failure: AnalysisFailure = {
                  kind: normalizeErrorKind(analysisError.kind),
                  at: Date.now(),
                  attempts,
                  retryAfterMs
                }
                backfillStateRef.current.set(transcriptRevisionKey, failure)
                if (!cancelled) setTimelineAnalysisFailure(analysisFailurePolicy(failure).display)
              }
              // Re-read regardless: markers may have landed even when the
              // sentiment pass failed — show what exists.
              res = await api.getTimelineAnalysis!(recordingId)
            }
            finally { if (!cancelled) setAnalyzingTimeline(false) }
          } else if (priorFailure) {
            // Still under the failure policy — surface the right pill so the
            // explicit Retry stays reachable.
            if (!cancelled) setTimelineAnalysisFailure(analysisFailurePolicy(priorFailure).display)
          }
        }
        if (!cancelled && res) setTimeline(mapTimelineAnalysis(res))
      } catch { /* non-fatal: colors + seek still work without it */ }
      finally { if (!cancelled) setAnalyzingTimeline(false) }
    })()
    return () => { cancelled = true }
  }, [recordingId, transcriptRevisionKey, analysisRetryNonce])

  // B1: a timeline marker (or a row in Actions & decisions) was activated — ask
  // the transcript to scroll to + pulse the turn at this marker's time. A bumped
  // nonce re-fires the pulse for a repeat click on the same marker.
  //
  // The highlighted id lives HERE now. The event list left the player on
  // 2026-09-22 to become its own section, so the graph's markers and the list
  // are siblings; the only place that can keep them agreeing is their parent.
  const handleTimelineEventClick = useCallback((event: TimelineEvent) => {
    setActiveEventId(event.id)
    highlightNonceRef.current += 1
    setTranscriptHighlight({ atMs: Math.round(event.timeSec * 1000), nonce: highlightNonceRef.current })
  }, [])

  // Explicit user retry for a failed timeline analysis: clears the failure
  // record for THIS revision (the only escape for a permanent failure) and
  // re-runs the analysis effect.
  const retryTimelineAnalysis = useCallback(() => {
    backfillStateRef.current.delete(transcriptRevisionKey)
    setAnalysisRetryNonce((n) => n + 1)
  }, [transcriptRevisionKey])

  const handleSaveTitle = useCallback(async () => {
    if (!recording?.knowledgeCaptureId) return
    const trimmed = editedTitle.trim()
    if (!trimmed) {
      setEditedTitle(recording.userTitle || '')
      toast.error('Title cannot be empty')
      return
    }
    if (trimmed === (recording.userTitle || '')) {
      setIsEditingTitle(false)
      return
    }
    setIsSavingTitle(true)
    try {
      const result = await window.electronAPI.knowledge.update(
        recording.knowledgeCaptureId,
        { userTitle: trimmed || null }
      )
      if (result.success) {
        setIsEditingTitle(false)
        setMetadataEdited(true)
        toast.success(trimmed ? 'Content title updated' : 'Content title cleared')
        onMetadataEdited?.()
      } else {
        toast.error('Failed to save title')
      }
    } catch (err) {
      console.error('Failed to save title:', err)
      toast.error('Failed to save title')
    } finally {
      setIsSavingTitle(false)
    }
  }, [editedTitle, recording, onMetadataEdited])

  const handleCancelTitle = useCallback(() => {
    setIsEditingTitle(false)
    setEditedTitle('')
  }, [])

  const handleCategoryChange = useCallback(async (newCategory: string) => {
    if (!recording?.knowledgeCaptureId) return
    if (newCategory === recording.category) return
    setIsSavingCategory(true)
    try {
      const result = await window.electronAPI.knowledge.update(
        recording.knowledgeCaptureId,
        { category: newCategory }
      )
      if (result.success) {
        setMetadataEdited(true)
        toast.success('Category updated')
        onMetadataEdited?.()
      } else {
        toast.error('Failed to save category')
      }
    } catch (err) {
      console.error('Failed to save category:', err)
      toast.error('Failed to save category')
    } finally {
      setIsSavingCategory(false)
    }
  }, [recording, onMetadataEdited])

  const handleRemoveMeetingLink = useCallback(async () => {
    if (!recording) return
    try {
      const result = await window.electronAPI.recordings.selectMeeting(recording.id, null)
      // The handler reports failure in-band ({ success: false }) — without
      // checking it the refresh ran anyway and the unlink looked like a no-op
      // (2026-07-24: "clicking the little x does nothing").
      if (result && result.success === false) {
        toast.error('Failed to remove meeting link', result.error ?? undefined)
        return
      }
      setMetadataEdited(true)
      onMetadataEdited?.()
    } catch (err) {
      console.error('Failed to remove meeting link:', err)
      toast.error('Failed to remove meeting link')
    }
  }, [recording, onMetadataEdited])

  // Run a transcription action, but first warn if the user edited metadata the
  // AI pass could overwrite. The chosen action is stashed and executed on
  // confirm (see the ConfirmDialog below), so the same guard covers both the
  // primary Transcribe and the explicit Gemini/Local method choices.
  const requestTranscribe = useCallback((action: () => void) => {
    if (metadataEdited) {
      setPendingTranscribe(() => action)
      setShowTranscribeWarning(true)
    } else {
      action()
    }
  }, [metadataEdited])

  // Queue a transcription with an explicit method — "Gemini" (cloud) or "Local"
  // (on-device) — reusing the existing recordings:reprocessWith IPC. This does
  // NOT touch the transcription service; it mirrors useOperations' toast + the
  // sidebar dock-queue update so the run is observable there too.
  const transcribeWith = useCallback(async (provider: 'gemini' | 'local-asr', label: string) => {
    if (!recording || !hasLocalPath(recording)) return
    try {
      const res = await window.electronAPI.recordings.reprocessWith(recording.id, provider)
      if (!res?.success) {
        toast.error('Failed to transcribe', res?.error || `Could not start ${label} transcription`)
        return
      }
      if (res.queueItemId) addToQueue(res.queueItemId, recording.id, recording.filename)
      toast.success(`Transcribing with ${label}`, getDisplayTitle(recording).primaryText)
    } catch (err) {
      toast.error('Failed to transcribe', err instanceof Error ? err.message : undefined)
    }
  }, [recording, addToQueue])

  // Re-run speaker diarization for this recording via a dedicated IPC (added by a
  // sibling change). Degrades gracefully when the IPC isn't present at runtime.
  const reDiarize = useCallback(async () => {
    if (!recording || !hasLocalPath(recording)) return
    const api = window.electronAPI?.recordings as
      | { reDiarize?: (id: string) => Promise<{ success: boolean; queueItemId?: string; error?: string }> }
      | undefined
    if (typeof api?.reDiarize !== 'function') {
      toast.error('Re-diarize unavailable', 'This build does not support re-diarizing yet.')
      return
    }
    setReDiarizing(true)
    try {
      const res = await api.reDiarize(recording.id)
      if (!res?.success) {
        toast.error('Failed to re-diarize', res?.error || 'Could not start re-diarization')
        setReDiarizing(false)
        return
      }
      if (res.queueItemId) addToQueue(res.queueItemId, recording.id, recording.filename)
      toast.success('Re-diarizing speakers', getDisplayTitle(recording).primaryText)
    } catch (err) {
      toast.error('Failed to re-diarize', err instanceof Error ? err.message : undefined)
      setReDiarizing(false)
    }
  }, [recording, addToQueue])

  // Memoized dialog prop: a fresh object per render would re-fire the dialog's
  // load effect on every background poll (the ~3s list→Loading→list flicker,
  // 2026-07-23). MUST stay above the early return below (hooks order).
  const linkDialogRecording = useMemo(() => recording ? {
    id: recording.id,
    filename: recording.filename,
    date_recorded: recording.dateRecorded instanceof Date
      ? recording.dateRecorded.toISOString()
      : String(recording.dateRecorded),
    duration_seconds: recording.duration ?? null
  } : null, [recording])

  // LAYER TWO. Sections in document order with the hidden ones removed, so a
  // hidden section takes no slot in the pinned stack and the next one inherits
  // its place. Computed here, with the other hooks, because useStickySectionPins
  // is one and this component returns early when there is no recording.
  //
  // The player is a fixed one-row dock outside the scroller now, and Actions and
  // Summary dock in their own stack, so only the two sections that still use a
  // sticky strip take a slot. They are listed in document order.
  const hasMoments = timelineEvents.length > 0
  const hasSummaryText = !!effectiveTranscript?.summary?.trim()
  // The transcript strip exists only for an audio source with a real transcript;
  // reserving a slot for a strip that is not rendered would pin Metadata one step low.
  const hasTranscriptStrip =
    !!recording && !isDeviceOnly(recording) && recordingSourceType === 'audio' &&
    recording.transcriptionStatus !== 'no_speech' && !!effectiveTranscript
  const pinOrder = useMemo(
    () => (['transcript', 'metadata'] as ReaderSectionId[]).filter(
      (section) =>
        readerSectionModes[section] !== 'hidden' &&
        (!maximizedSection || maximizedSection === section) &&
        (section !== 'transcript' || hasTranscriptStrip)
    ),
    [readerSectionModes, maximizedSection, hasTranscriptStrip]
  )
  const pins = useStickySectionPins(pinOrder)

  const scrollNodeRef = useRef<HTMLDivElement | null>(null)
  const pinsScrollRef = pins.scrollRef
  const setScrollNode = useCallback((node: HTMLDivElement | null) => {
    scrollNodeRef.current = node
    pinsScrollRef(node)
  }, [pinsScrollRef])

  // A section docks once its top edge is above the scroller's top edge. Compared
  // by rectangles, so it does not depend on offsetParent chains.
  const updateDockedSections = useCallback(() => {
    const scroller = scrollNodeRef.current
    if (!scroller) return
    const top = scroller.getBoundingClientRect().top
    const passed = (selector: string) => {
      const el = scroller.querySelector<HTMLElement>(selector)
      return !!el && el.getBoundingClientRect().top - top < -1
    }
    const next = {
      speakers: passed('[data-reader-anchor="speakers"]'),
      moments: passed('[data-testid="reader-sentinel-moments"]'),
      summary: passed('[data-testid="reader-sentinel-summary"]')
    }
    setDockedSections((prev) =>
      prev.speakers === next.speakers && prev.moments === next.moments && prev.summary === next.summary ? prev : next
    )
  }, [])
  useEffect(() => {
    updateDockedSections()
  }, [updateDockedSections, speakerTimeline.ranges.length, hasMoments, hasSummaryText, maximizedSection, recordingId])

  const handleReaderSeek = useCallback((startMs: number, endMs?: number) => {
    if (splitMode) setSplitPointSec(startMs / 1000)
    onSeek?.(startMs, endMs)
  }, [onSeek, splitMode])

  // Activating from the LIST also has to seek, which the player used to do for
  // it from the inside.
  const handleTimelineEventActivate = useCallback((event: TimelineEvent) => {
    handleReaderSeek(Math.round(event.timeSec * 1000))
    handleTimelineEventClick(event)
  }, [handleReaderSeek, handleTimelineEventClick])

  const closeSplitMode = useCallback(() => {
    setSplitMode(false)
    if (splitPlayerModeBeforeRef.current !== null) {
      setReaderSectionMode('player', splitPlayerModeBeforeRef.current)
      splitPlayerModeBeforeRef.current = null
    }
  }, [setReaderSectionMode])

  const toggleSplitMode = useCallback(() => {
    if (splitMode) {
      closeSplitMode()
      return
    }
    window.__audioControls?.pause()
    const livePoint = currentTimeMs / 1000
    const initial = livePoint > 1 && livePoint < timelineDurationSec - 1 ? livePoint : timelineDurationSec / 2
    setSplitPointSec(initial)
    splitPlayerModeBeforeRef.current = readerSectionModes.player
    setReaderSectionMode('player', 'expanded')
    setSplitMode(true)
  }, [closeSplitMode, currentTimeMs, readerSectionModes.player, setReaderSectionMode, splitMode, timelineDurationSec])

  const toggleMaximizedSection = useCallback((section: ReaderSectionId) => {
    if (maximizedSection === section) {
      restoreMaximizedSection()
      return
    }
    maximizeReaderSection(section)
  }, [maximizeReaderSection, maximizedSection, restoreMaximizedSection])

  const changeSectionMode = useCallback((section: ReaderSectionId, mode: ReaderSectionMode) => {
    if (section === 'player' && splitMode && mode !== 'expanded') closeSplitMode()
    setReaderSectionMode(section, mode)
  }, [closeSplitMode, setReaderSectionMode, splitMode])

  const resolveFindSpeaker = people.resolveRangeKey
  // The transcript viewer publishes its documents with speaker names resolved
  // (assignments, splits). They are kept with the source they came from: an
  // effect that cleared them on a source change ran after the child's publish
  // (child effects run first) and threw the fresh documents away.
  const findSourceFullText = effectiveTranscript?.full_text
  const findSourceSpeakers = effectiveTranscript?.speakers
  const [publishedFind, setPublishedFind] = useState<{ recordingId?: string; fullText?: string | null; speakers?: unknown; documents: FindDocument[] } | null>(null)
  const publishFindDocuments = useCallback((documents: FindDocument[]) => {
    setPublishedFind({ recordingId, fullText: findSourceFullText, speakers: findSourceSpeakers, documents })
  }, [recordingId, findSourceFullText, findSourceSpeakers])
  const resolvedFindDocuments = publishedFind && publishedFind.recordingId === recordingId && publishedFind.fullText === findSourceFullText && publishedFind.speakers === findSourceSpeakers
    ? publishedFind.documents
    : null
  // A builder, called only while the find bar is open.
  const buildFindDocuments = useCallback((): FindDocument[] => {
    const parsed = transcriptSegments?.length ? null : parseTranscriptSegments(effectiveTranscript?.full_text ?? '')
    const segments = parsed ? parsed.segments : fromStoredSegments(transcriptSegments ?? [])
    // A transcript without timestamps parses every turn at 0: no time to show or seek.
    const timed = parsed ? parsed.hasTimestamps : segments.some(segment => segment.startMs > 0)
    const summary = trustedSummary(effectiveTranscript, recording?.audioCategory)
    return [
      ...(summary ? [{ key: 'summary', section: 'summary' as const, text: summary }] : []),
      // Same order as the Actions & decisions list. Events spread over the
      // duration as a fallback have estimated positions: no time to show or seek.
      ...[...timelineEvents].sort((x, y) => x.timeSec - y.timeSec || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)).flatMap(event => {
        const detail = eventDetails[event.refId ?? event.id]
        const timeMs = (timeline?.events?.length ?? 0) > 0 ? Math.round(event.timeSec * 1000) : undefined
        return [
          { key: `event:${event.id}`, section: 'moments' as const, text: timelineEventText(event, detail), timeMs },
          ...(['context', 'assignee', 'dueDate', 'status'] as const).flatMap(field => detail?.[field] ? [{ key: `event:${event.id}:${field}`, section: 'moments' as const, text: field === 'status' ? detail[field]!.replace('_', ' ') : detail[field]!, timeMs }] : [])
        ]
      }),
      // A hidden line shows no text, so find skips it; keys keep the turn index.
      ...(resolvedFindDocuments ?? segments.flatMap((segment, i) => segment.timingHidden ? [] : [
        ...(segment.speaker ? [{ key: `speaker:${i}`, section: 'transcript' as const, text: resolveFindSpeaker(segment.speaker, i)?.name ?? segment.speaker, timeMs: timed ? segment.startMs : undefined }] : []),
        { key: `turn:${i}`, section: 'transcript' as const, text: segment.text, timeMs: timed ? segment.startMs : undefined }
      ]))
    ]
  }, [effectiveTranscript, recording?.audioCategory, transcriptSegments, timelineEvents, timeline?.events, eventDetails, resolvedFindDocuments, resolveFindSpeaker])
  // With the split editor open, a find seek also moves the split point, as any
  // other reader seek does through handleReaderSeek.
  const findSeek = useCallback((startMs: number) => {
    if (!onFindSeek) return handleReaderSeek(startMs)
    if (splitMode) setSplitPointSec(startMs / 1000)
    onFindSeek(startMs)
  }, [onFindSeek, handleReaderSeek, splitMode])
  const find = useReaderFind({ sourceId: recordingId, documents: buildFindDocuments, onSeek: findSeek, session: findSession,
    onReveal: match => {
      if (maximizedSection && maximizedSection !== match.section) restoreMaximizedSection()
      if (readerSectionModes[match.section] !== 'expanded') setReaderSectionMode(match.section, 'expanded')
    }
  })

  if (!recording) {
    return (
      <div className="flex items-center justify-center h-full text-muted-foreground">
        <div className="text-center space-y-2">
          <p className="text-lg font-medium">No source selected</p>
          <p className="text-sm">Select a source from the list to view its details</p>
        </div>
      </div>
    )
  }

  const sourceType = recordingSourceType ?? 'unknown'
  const isAudioSource = sourceType === 'audio'
  const canPlay = isAudioSource && hasLocalPath(recording)

  // Same title resolver the list row uses, so clicking a row and the detail
  // header always agree (no raw filename leaking through here).
  const { primaryText: displayTitle } = getDisplayTitle(recording, meeting, effectiveTranscript)
  const tooShortSkip = findTooShortSkip(processingRuns)
  const audioSkip = findAudioSkip(processingRuns)
  const displayedProcessingRuns: ReaderProcessingRun[] = processingRuns.length > 0
    ? processingRuns
    : effectiveTranscript?.transcription_provider
      ? [{
          id: `legacy-transcription-${effectiveTranscript.id}`,
          stage: 'transcription',
          provider: effectiveTranscript.transcription_provider,
          tool: effectiveTranscript.transcription_provider,
          model: effectiveTranscript.transcription_model,
          version: null,
          execution: effectiveTranscript.transcription_provider === 'gemini' ? 'cloud' : null,
          status: 'completed',
          quality_status: effectiveTranscript.diarization_quality_status ?? null,
          quality_json: effectiveTranscript.diarization_quality ?? null,
          estimated_cost_amount: null,
          estimated_cost_currency: null,
          cost_method: null
        }]
      : []
  const candidateMeetingLabel = meetingCandidates.length === 1
    ? `${meetingCandidates[0].subject} (candidate)`
    : meetingCandidates.length > 1
      ? `${meetingCandidates[0].subject} + ${meetingCandidates.length - 1} candidate${meetingCandidates.length > 2 ? 's' : ''}`
      : 'Not assigned'

  // Prefer the stored duration; fall back to the live decoded value for the
  // recording whose waveform is currently loaded (computed as a hook above).
  const durationSeconds = audioMetadata?.durationMs.known ? audioMetadata.durationMs.value / 1000 : timelineDurationSec

  const showPlayerDetail = durationSeconds > 0 || hasWaveformPeaks
  const hasSentimentData = (timeline?.sentiment?.length ?? 0) > 0
  const summaryShown = trustedSummary(effectiveTranscript, recording.audioCategory)
  // An untrusted transcript says why it has no summary even when none was
  // written; a gap-only or doubtful one keeps its summary under a caveat.
  const summaryNote = !summaryShown && (effectiveTranscript?.summary?.trim() || (effectiveTranscript && !isTranscriptTrusted(effectiveTranscript)))
    ? untrustedSummaryNote(effectiveTranscript)
    : null
  const summaryCaveat = summaryShown && !effectiveTranscript?.integrity_accepted_at &&
    (effectiveTranscript?.validity_status === 'doubtful' || effectiveTranscript?.validity_status === 'incomplete')
    ? untrustedSummaryNote(effectiveTranscript)
    : null
  const summaryText = summaryShown ?? summaryNote
  // A trusted transcript that never got its summary: offer to write it now.
  // A transcript that is invalid or too sparse for its speech is never
  // summarized; gap-only and doubtful ones are (isTranscriptTrusted).
  const summaryMissing = hasTranscriptStrip && !!effectiveTranscript?.full_text?.trim() &&
    (!effectiveTranscript.summary?.trim() || effectiveTranscript.summary === 'Analysis failed' || !effectiveTranscript.title_suggestion) &&
    isTranscriptTrusted(effectiveTranscript)
  // One canonical order for the rows, chips and timeline lines: time, then id.
  // Display numbers are assigned HERE, once, after the canonical order, and every
  // surface (list, chips, lines, waveform markers) reuses them. ids and refIds are untouched.
  const orderedEvents: TimelineEvent[] = [...timelineEvents]
    .sort((x, y) => x.timeSec - y.timeSec || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
    .map((m, i) => ({ ...m, index: i + 1 }))
  // Only recorded markers from the timeline analysis are measured. When none
  // exist, timelineEvents falls back to action items spread evenly over the
  // duration; those positions are estimates and must never read as timestamps.
  const eventsAreMeasured = (timeline?.events?.length ?? 0) > 0
  const estimatedEventIds = eventsAreMeasured ? undefined : new Set(orderedEvents.map((m) => m.id))
  const eventText = (m: TimelineEvent) => eventDetails[m.refId ?? m.id]?.fullText ?? m.label ?? ''
  const laneEvents = eventsAreMeasured
    ? orderedEvents.map((m, i) => ({
        id: m.id, number: m.index ?? i + 1, timeSec: m.timeSec, kind: m.kind ?? ('note' as const), label: eventText(m)
      }))
    : []
  const toolsAvailable = !!recordingId && isAudioSource && hasLocalPath(recording) && isRecordingBacked(recording) &&
    (!!window.electronAPI?.deviceRecordingMarkers ||
      (!!localPath && /\.wav$/i.test(localPath) && !!window.electronAPI?.deviceAudio))

  const audioFormat = audioMetadata?.container.known
    ? audioMetadata.container.value === 'riff-wave'
      ? audioMetadata.codec.known
        ? audioMetadata.codec.value === 'mp3' ? 'WAV container · MP3 audio' : 'WAV · PCM16'
        : 'WAV · codec unavailable'
      : 'MP3'
    : 'Unavailable'
  const measuredChannels = audioMetadata?.channelCount.known ? audioMetadata.channelCount.value : waveformChannels?.length
  const audioChannels = measuredChannels === 2
    ? 'Stereo (2)'
    : measuredChannels === 1
      ? 'Mono (1)'
      : 'Unavailable'
  const sampleRateLabel = audioMetadata?.sampleRateHz.known ? `${audioMetadata.sampleRateHz.value / 1000} kHz` : 'Unavailable'
  const measuredBitrate = audioMetadata?.averageBitrateBps.known ? audioMetadata.averageBitrateBps
    : audioMetadata?.nominalBitrateBps.known ? audioMetadata.nominalBitrateBps : null
  const bitrateLabel = measuredBitrate?.known ? `${measuredBitrate.value / 1000} kbps` : 'Unavailable'
  const bitrateTitle = audioMetadata?.codec.known && audioMetadata.codec.value === 'mp3' &&
    !audioMetadata.averageBitrateBps.known ? 'Bitrate (first frame)' : 'Bitrate'

  // Transcription is "busy" while queued or running — the primary Transcribe
  // control and its ▾ trigger are disabled in that window.
  const isTranscribeBusy =
    recording.transcriptionStatus === 'pending' || recording.transcriptionStatus === 'processing'

  const isTranscribed = recording.transcriptionStatus === 'complete'

  // The transcription method menu offered by the ▾ trigger. Shared by both the
  // "Transcribe ▾" (fresh) and "Re-transcribe ▾" (already-done) forms. The
  // Re-diarize item only makes sense once a transcript with speakers exists.
  const transcribeMenuItems = (
    <>
      <DropdownMenuItem onClick={() => requestTranscribe(() => transcribeWith('gemini', 'Gemini'))}>
        <Cloud className="h-4 w-4" aria-hidden="true" />
        Gemini (cloud)
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => requestTranscribe(() => transcribeWith('local-asr', 'Local'))}>
        <Cpu className="h-4 w-4" aria-hidden="true" />
        Local (on-device)
      </DropdownMenuItem>
      {isTranscribed && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onClick={reDiarize}
            disabled={reDiarizing}
            aria-busy={reDiarizing || undefined}
            title={reDiarizing ? 'Re-diarizing' : undefined}
          >
            {reDiarizing ? <BusyIcon /> : <UserCog className="h-4 w-4" aria-hidden="true" />}
            Re-diarize this recording
          </DropdownMenuItem>
        </>
      )}
    </>
  )

  const sectionIsVisible = (section: ReaderSectionId) =>
    readerSectionModes[section] !== 'hidden' && (!maximizedSection || maximizedSection === section)
  const showLowerWorkspace = !maximizedSection || maximizedSection === 'summary' || maximizedSection === 'transcript'
  // The reading area pads itself only when it is NOT showing sections; a
  // ReaderSection brings its own horizontal padding. Same conditions, in the
  // same order, as the ternary that picks what the reading area renders.
  const readingAreaHasSections =
    !isDeviceOnly(recording) && isAudioSource &&
    recording.transcriptionStatus !== 'no_speech' && !!effectiveTranscript
  const isSectionPinned = (section: ReaderSectionId) =>
    readerSectionModes[section] === 'docked' || pins.isPinned(section)

  const hiddenReaderSections = (Object.entries(readerSectionModes) as Array<[ReaderSectionId, ReaderSectionMode]>)
    .filter(([, mode]) => mode === 'hidden')
    .map(([id]) => ({
      id,
      label: READER_SECTION_LABELS[id]
    }))

  return (
    <div data-reader-find ref={find.rootRef} className="@container flex flex-col h-full overflow-hidden">
      <ReaderFindBar find={find} />
      <HiddenReaderSections
        hidden={hiddenReaderSections}
        onRestore={(section) => changeSectionMode(section, 'expanded')}
      />
      {/* ===================================================================
          ONE SCROLLING COLUMN.

          This used to be two resizable panes with a handle between them: a
          "context area" (title, meta, CTAs, player, metadata) and a "reading
          area" (summary, transcript), each with its own scrollbar and a 64/36
          default split. Reading a transcript meant dragging the handle or
          maximizing, and the player kept two thirds of the reader whether or not
          anyone was looking at it.

          Now every section lives in one column. Each section's header strip
          sticks to the top while that section is on screen, stacking under the
          strips above it, so scrolling down leaves a compact strip behind and the
          body reads uninterrupted.

          Pinning is PRESENTATION. It never writes readerSectionModes — that map
          is what the user chose. See useStickySectionPins.
          =================================================================== */}
      {/* Authoritative source identity: official meeting subject once linked,
          otherwise the immutable filename. Content title is edited below. It
          sits above the scrolling body so the close button stays in reach
          while reading a long transcript (owner, 28-sep-2026). */}
      {!maximizedSection && (
        <div className="shrink-0 bg-background" data-testid="reader-header">
        <div className="flex items-start gap-2 px-4 pb-1 pt-4">
          <div className="min-w-0 flex-1">
            <h2 className="text-lg font-semibold line-clamp-2 leading-tight" title={displayTitle}>
              {displayTitle}
            </h2>
            {recording.parentVideoCaptureId && <VideoBackLink captureId={recording.parentVideoCaptureId} />}
          </div>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="-mr-1 -mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              aria-label="Close"
              title="Close (Esc)"
              data-testid="reader-close"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
        {/* Curated meta strip: date · duration · location · status */}
        <div data-processing-status className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 pb-2 pt-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <Calendar className="h-3.5 w-3.5" aria-hidden="true" />
            {formatSmartDate(recording.dateRecorded, { fallback: 'Unknown' })}
            {(() => {
              const rel = formatRelativeDate(recording.dateRecorded)
              return rel ? <span className="text-muted-foreground/70">· {rel}</span> : null
            })()}
          </span>
          {isAudioSource && (
            <>
              <span aria-hidden="true" className="text-muted-foreground/40">•</span>
              <span title={durationSeconds > 0 ? undefined : 'Duration unavailable'}>{formatAudioDuration(durationSeconds)}</span>
              {waveformChannels?.length === 2 && <span>{isPcRecordingFilename((localPath ?? '').split(/[\\/]/).pop() ?? '') ? 'Stereo · Mic left · System right' : 'Stereo · Channel 0 left · Channel 1 right'}</span>}
            </>
          )}
          <span aria-hidden="true" className="text-muted-foreground/40">•</span>
          <span className="inline-flex items-center gap-1">
            <StatusIcon recording={recording} />
          </span>
          {isAudioSource ? (
            recording.transcriptionStatus === 'error' ? null : <TranscriptionStatusBadge status={recording.transcriptionStatus} />
          ) : (
            <span className="rounded-full bg-muted px-2 py-0.5 font-medium capitalize text-foreground">{sourceType}</span>
          )}
        </div>
        </div>
      )}
        {isAudioSource && recording.transcriptionStatus === 'error' && (!maximizedSection || maximizedSection === 'player') && <>
          <RecoveryStatus recordingId={recording.id} refreshKey={queueFailure} onOpen={() => setRecoveryOpen(true)} />
        </>}
        {isAudioSource && recoveryOpen && <RecordingRecovery key={recording.id} recordingId={recording.id} rawError={recording.transcriptionError || queueFailure || processingRuns.find(run => run.status === 'failed')?.error_message || undefined} open={recoveryOpen} onOpenChange={setRecoveryOpen} />}
      {(!maximizedSection || maximizedSection === 'player') && (
        <div className="shrink-0 border-y bg-background" data-testid="reader-dock">
        {/* Primary CTAs */}
        <div className="flex flex-nowrap items-center gap-2 overflow-x-auto px-4 py-2 [&>*]:shrink-0" data-testid="reader-dock-controls">
          {/* Primary action: Play/Stop for local files, Download for device-only */}
          {canPlay ? (
            !sectionIsVisible('player') ? null : <DockPlayerControls
              recordingId={recording.id}
              filePath={localPath}
              durationSec={durationSeconds}
              detailOpen={readerSectionModes.player === 'expanded'}
              onToggleDetail={() => changeSectionMode('player', readerSectionModes.player === 'expanded' ? 'compact' : 'expanded')}
              onPlay={onPlay}
              onStop={onStop}
            />
          ) : isDeviceOnly(recording) && onDownload ? (
            <Button
              size="sm"
              onClick={onDownload}
              disabled={!deviceConnected || isDownloading}
              className="gap-2"
              aria-busy={isDownloading || undefined}
              aria-label={isDownloading
                ? (downloadProgress ?? 0) > 0 ? `Downloading, ${downloadProgress}%` : 'Starting the download'
                : undefined}
              title={!deviceConnected
                ? 'Device not connected'
                : isDownloading
                  ? (downloadProgress ?? 0) > 0 ? `Downloading, ${downloadProgress}%` : 'Starting the download'
                  : 'Download recording from device'}
            >
              {/* Spinner and the number only; the words go to the tooltip (owner, 2-oct-2026). */}
              {isDownloading ? (
                <>
                  <BusyIcon />
                  {(downloadProgress ?? 0) > 0 && <span className="tabular-nums">{downloadProgress}%</span>}
                </>
              ) : (
                <>
                  <Download className="h-4 w-4" />
                  {downloadStatus === 'pending' ? 'Start download' : 'Download'}
                </>
              )}
            </Button>
          ) : null}

          {/* Transcription split button (Transcribe / Re-transcribe ▾). */}
          {isAudioSource && hasLocalPath(recording) && onTranscribe && (
            isTranscribed ? (
              <div className="inline-flex items-center">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => requestTranscribe(() => onTranscribe?.())}
                  disabled={isTranscribeBusy}
                  className="gap-2 rounded-r-none border-r-0"
                  title="Re-transcribe with the configured default method"
                >
                  <Wand2 className="h-4 w-4" />
                  Re-transcribe
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={isTranscribeBusy}
                      className="rounded-l-none px-2"
                      aria-label="Choose re-transcription method"
                      title="Choose re-transcription or re-diarization method"
                    >
                      <ChevronDown className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="w-56">{transcribeMenuItems}</DropdownMenuContent>
                </DropdownMenu>
              </div>
            ) : (
              <div className="inline-flex items-center">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => recording.transcriptionStatus === 'error' ? setRecoveryOpen(true) : requestTranscribe(() => onTranscribe?.())}
                  disabled={isTranscribeBusy}
                  className="gap-2 rounded-r-none border-r-0"
                  aria-busy={recording.transcriptionStatus === 'processing' || undefined}
                  title={
                    recording.transcriptionStatus === 'pending' ? 'Transcription queued' :
                    recording.transcriptionStatus === 'processing' ? 'Transcription in progress' :
                    'Start AI transcription (configured default method)'
                  }
                >
                  {recording.transcriptionStatus === 'processing' ? (
                    <BusyIcon />
                  ) : recording.transcriptionStatus === 'pending' ? (
                    <Clock className="h-4 w-4 motion-safe:animate-pulse" aria-hidden="true" />
                  ) : (
                    <Wand2 className="h-4 w-4" />
                  )}
                  {recording.transcriptionStatus === 'error' ? 'Retry' : 'Transcribe'}
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={isTranscribeBusy || recording.transcriptionStatus === 'error'}
                      className="rounded-l-none px-2"
                      aria-label="Choose transcription method"
                      title="Choose transcription method"
                    >
                      <ChevronDown className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="w-56">{transcribeMenuItems}</DropdownMenuContent>
                </DropdownMenu>
              </div>
            )
          )}

          {/* Source-scoped assistant */}
          {onAskAboutSource && (
            <Button
              variant="outline"
              size="sm"
              onClick={onAskAboutSource}
              className="gap-2"
              title="Ask the AI assistant about this source"
            >
              <Sparkles className="h-4 w-4" />
              Ask about this source
            </Button>
          )}

          {canPlay && durationSeconds > 2 && (
            <Button
              variant={splitMode ? 'secondary' : 'outline'}
              size="sm"
              onClick={toggleSplitMode}
              className="gap-2"
              aria-pressed={splitMode}
              title={splitMode ? 'Close the split editor' : 'Split this recording into two sessions'}
            >
              <Scissors className="h-4 w-4" />
              {splitMode ? 'Splitting' : 'Split'}
            </Button>
          )}

          {/* Overflow: file operations + destructive delete (behind a separator) */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" aria-label="More actions" title="More actions">
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-52">
              {hasLocalPath(recording) && (
                <>
                  <DropdownMenuItem onClick={() => window.electronAPI?.storage.openFile(recording.localPath)}>
                    <ExternalLink className="h-4 w-4" aria-hidden="true" />
                    Open in default app
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => window.electronAPI?.storage.revealInFolder(recording.localPath)}>
                    <FolderOpen className="h-4 w-4" aria-hidden="true" />
                    Reveal in folder
                  </DropdownMenuItem>
                </>
              )}
              {!meeting && !isDeviceOnly(recording) && (
                <DropdownMenuItem onClick={() => setLinkDialogOpen(true)}>
                  <Link className="h-4 w-4" aria-hidden="true" />
                  Link meeting
                </DropdownMenuItem>
              )}
              {onMarkPersonal && !isDeviceOnly(recording) && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={onMarkPersonal}>
                    {recording.personal
                      ? <><Eye className="h-4 w-4" aria-hidden="true" />Unmark personal</>
                      : <><EyeOff className="h-4 w-4" aria-hidden="true" />Mark personal (ignore)</>}
                  </DropdownMenuItem>
                </>
              )}
              {/* spec-005/F17 T5 §D2/§D3/AR3-4 — mirrors SourceRow's delete block.
                  AR3-4 (binding): capture-only synthetic rows (no source recording)
                  render NONE of these — gated on isRecordingBacked. */}
              {isRecordingBacked(recording) && onDelete && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={onDelete}
                    disabled={(isDeviceOnly(recording) && !deviceConnected) || isDeleting}
                    className="items-start gap-2 text-destructive focus:text-destructive"
                    aria-label={ariaLabelWithScope(
                      isDeviceOnly(recording) ? LABEL_DELETE_FROM_DEVICE : LABEL_MOVE_TO_TRASH,
                      isDeviceOnly(recording)
                        ? (deviceConnected ? SCOPE_DEVICE_DELETE : SCOPE_DEVICE_NOT_CONNECTED)
                        : SCOPE_TRASH
                    )}
                  >
                    {isDeleting ? (
                      <RefreshCw className="h-4 w-4 mt-0.5 shrink-0 animate-spin" aria-hidden="true" />
                    ) : (
                      <Trash2 className="h-4 w-4 mt-0.5 shrink-0" aria-hidden="true" />
                    )}
                    <span className="flex flex-col">
                      <span>{isDeviceOnly(recording) ? LABEL_DELETE_FROM_DEVICE : LABEL_MOVE_TO_TRASH}</span>
                      <span className="text-xs text-muted-foreground">
                        {isDeviceOnly(recording)
                          ? (deviceConnected ? SCOPE_DEVICE_DELETE : SCOPE_DEVICE_NOT_CONNECTED)
                          : SCOPE_TRASH}
                      </span>
                    </span>
                  </DropdownMenuItem>
                  {onDeleteFromDevice && recording.location === 'both' && (
                    <DropdownMenuItem
                      onClick={onDeleteFromDevice}
                      disabled={!deviceConnected || isDeleting}
                      className="items-start gap-2 text-destructive focus:text-destructive"
                      aria-label={ariaLabelWithScope(LABEL_DELETE_FROM_DEVICE, deviceConnected ? SCOPE_DEVICE_DELETE_SYNCED : SCOPE_DEVICE_NOT_CONNECTED)}
                    >
                      <Trash2 className="h-4 w-4 mt-0.5 shrink-0" aria-hidden="true" />
                      <span className="flex flex-col">
                        <span>{LABEL_DELETE_FROM_DEVICE}</span>
                        <span className="text-xs text-muted-foreground">
                          {deviceConnected ? SCOPE_DEVICE_DELETE_SYNCED : SCOPE_DEVICE_NOT_CONNECTED}
                        </span>
                      </span>
                    </DropdownMenuItem>
                  )}
                  {onDeletePermanent && !isDeviceOnly(recording) && (
                    <DropdownMenuItem
                      onClick={onDeletePermanent}
                      disabled={isDeleting}
                      className="items-start gap-2 text-destructive focus:text-destructive"
                      aria-label={ariaLabelWithScope(LABEL_DELETE_PERMANENTLY, SCOPE_PERMANENT)}
                    >
                      <Trash2 className="h-4 w-4 mt-0.5 shrink-0" aria-hidden="true" />
                      <span className="flex flex-col">
                        <span>{LABEL_DELETE_PERMANENTLY}</span>
                        <span className="text-xs text-muted-foreground">{SCOPE_PERMANENT}</span>
                      </span>
                    </DropdownMenuItem>
                  )}
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          {canPlay && sectionIsVisible('player') && (
            <div className="ml-auto">
              <ReaderSectionActions
                section="player"
                label="Player"
                mode={readerSectionModes.player}
                onModeChange={(mode) => changeSectionMode('player', mode)}
                onMaximize={() => toggleMaximizedSection('player')}
                maximized={maximizedSection === 'player'}
                pinned={isSectionPinned('player')}
                testId="reader-player-controls"
              />
            </div>
          )}
        </div>
        </div>
      )}
      {!maximizedSection && isAudioSource && (dockedSections.speakers || dockedSections.moments || dockedSections.summary) && (
        <div
          className="max-h-[32%] shrink-0 overflow-auto border-b bg-background"
          data-testid="reader-dock-stack"
        >
          {dockedSections.speakers && speakerTimeline.legend.length > 0 && (
            <div className="border-t px-4 py-1 first:border-t-0" data-testid="dock-speakers">
              <button
                type="button"
                className="inline-flex items-center gap-1 text-xs font-semibold text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary/50"
                aria-expanded={dockOpen.speakers}
                onClick={() => setDockOpen((prev) => ({ ...prev, speakers: !prev.speakers }))}
              >
                <ChevronRight className={cn('h-3 w-3 transition-transform', dockOpen.speakers && 'rotate-90')} aria-hidden="true" />
                {`Speakers · ${speakerTimeline.legend.length}`}
              </button>
              {dockOpen.speakers && (
                <SpeakerLaneTimeline
                  className="pb-1 pt-1"
                  ranges={speakerTimeline.ranges}
                  legend={speakerTimeline.legend}
                  durationSec={durationSeconds}
                  activeTimeSec={activePlayback ? currentTimeMs / 1000 : undefined}
                  onSeek={handleReaderSeek}
                  events={laneEvents}
                  highlightedEventId={highlightedEventId}
                  onEventHover={setHighlightedEventId}
                  onEventActivate={(id) => {
                    const m = orderedEvents.find((e) => e.id === id)
                    if (m) handleTimelineEventActivate(m)
                  }}
                />
              )}
            </div>
          )}
          {dockedSections.moments && orderedEvents.length > 0 && (
            <div className="border-t px-4 py-1" data-testid="dock-actions">
              <div className="flex items-center gap-1.5">
                <span className="shrink-0 text-xs font-semibold text-foreground">Actions</span>
                <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto" data-testid="dock-action-chips">
                  {orderedEvents.map((m, i) => (
                    <button
                      key={m.id}
                      type="button"
                      data-event-id={m.id}
                      onClick={() => handleTimelineEventActivate(m)}
                      onPointerEnter={() => setHighlightedEventId(m.id)}
                      onPointerLeave={() => setHighlightedEventId(null)}
                      onFocus={() => setHighlightedEventId(m.id)}
                      onBlur={() => setHighlightedEventId(null)}
                      aria-label={`${m.kind === 'decision' ? 'Decision' : 'Action'} ${m.index ?? i + 1}, ${chipWords(eventText(m))}`}
                      title={eventText(m)}
                      className={cn(
                        'shrink-0 whitespace-nowrap rounded border px-1.5 py-0.5 text-[11px] leading-tight text-foreground hover:bg-muted focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary/50',
                        highlightedEventId === m.id && 'bg-muted ring-1 ring-primary/40'
                      )}
                    >
                      {chipWords(eventText(m)) || `${m.kind ?? 'item'} ${m.index ?? i + 1}`}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="shrink-0 rounded border px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary/50"
                  aria-expanded={dockOpen.actions}
                  aria-controls="dock-action-detail"
                  onClick={() => setDockOpen((prev) => ({ ...prev, actions: !prev.actions }))}
                >
                  {dockOpen.actions ? 'Hide details' : 'Details'}
                </button>
              </div>
              {dockOpen.actions && (
                <div id="dock-action-detail" className="pb-1 pt-1" data-testid="dock-action-detail">
                  <TimelineEventList
                    events={orderedEvents}
                    eventDetails={eventDetails}
                    onEventUpdate={handleEventUpdate}
                    activeEventId={activeEventId}
                    onActivate={handleTimelineEventActivate}
                    highlightedEventId={highlightedEventId}
                    onHighlightEvent={setHighlightedEventId}
                    estimatedIds={estimatedEventIds}
                    recordingId={recording.id}
                  />
                </div>
              )}
            </div>
          )}
          {dockedSections.summary && summaryText && (
            <div className="border-t px-4 py-1" data-testid="dock-summary">
              <p className="mb-0.5 text-xs font-semibold text-foreground">Summary</p>
              {summaryCaveat && <p className="mb-0.5 text-xs text-muted-foreground" data-testid="dock-summary-caveat">{summaryCaveat}</p>}
              <p className="w-full whitespace-pre-wrap pb-1 text-xs leading-snug text-foreground" data-testid="dock-summary-text">{summaryShown ? <FindText find={find} documentKey="summary" text={summaryShown} marksCurrent={false} /> : summaryText}</p>
            </div>
          )}
        </div>
      )}
      {effectiveTranscript && recording && (hasTimingFlags || timingReview.assessment?.reviewed) && (
        // The warning sits above the reading area, so it is seen before the
        // text it is about, with a way to every flagged line (owner, 5-oct-2026).
        <div className="max-h-[35vh] shrink-0 overflow-y-auto px-4 pt-2" data-testid="reader-timing-warning">
          {hasTimingFlags && (
            <TranscriptIntegrityPanel
              recordingId={recording.id}
              transcript={effectiveTranscript}
              durationSeconds={recording.duration}
              onRetranscribe={onTranscribe}
              onChanged={onIntegrityChanged}
              onJump={(code) => jumpToTimingLine({ code })}
            />
          )}
          <TranscriptTimingReview recordingId={recording.id} segments={transcriptSegments} pastAudioEnd={pastAudioEnd}
            review={timingReview} onJump={(index) => jumpToTimingLine({ index })} onUpdated={handleTranscriptUpdated} />
        </div>
      )}
      <div
        ref={setScrollNode}
        onScroll={updateDockedSections}
        className="relative min-h-0 flex-1 overflow-y-auto bg-background pb-6"
        data-testid="reader-scroll-body"
      >

        {canPlay && sectionIsVisible('player') && showPlayerDetail && (readerSectionModes.player === 'expanded' || maximizedSection === 'player') && (
          <ReaderSection
            section="player"
            label="Player"
            mode="expanded"
            onModeChange={(mode) => changeSectionMode('player', mode)}
            onMaximize={() => toggleMaximizedSection('player')}
            maximized={maximizedSection === 'player'}
            pinned={isSectionPinned('player')}
            stickyTop={pins.stickyTop('player')}
            sentinelRef={pins.sentinelRef('player')}
            headerless
          >
            <div id="reader-player-detail" data-testid="reader-player-detail">
            <div className="mb-1 flex items-center justify-end gap-1.5 text-[11px]">
              <button
                type="button"
                aria-pressed={showWaveform}
                onClick={() => setShowWaveform((v) => !v)}
                className="rounded border px-1.5 py-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary/50"
              >
                {showWaveform ? 'Hide waveform' : 'Show waveform'}
              </button>
              {hasSentimentData && (
                <button
                  type="button"
                  aria-pressed={showSentiment}
                  onClick={() => setShowSentiment((v) => !v)}
                  className="rounded border px-1.5 py-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary/50"
                >
                  {showSentiment ? 'Hide sentiment' : 'Show sentiment'}
                </button>
              )}
            </div>
            <ReaderPlayer
              recordingId={recording.id}
              filePath={localPath}
              durationSec={durationSeconds}
              speakerRanges={speakerTimeline.ranges}
              events={eventsAreMeasured ? orderedEvents : undefined}
              sentiment={timeline?.sentiment}
              analyzing={analyzingTimeline}
              analysisFailure={timelineAnalysisFailure}
              onRetryAnalysis={retryTimelineAnalysis}
              presentation="expanded"
              onSeek={(sec) => handleReaderSeek(Math.round(sec * 1000))}
              onEventClick={handleTimelineEventClick}
              activeEventId={activeEventId}
              splitPointSec={splitMode ? splitPointSec : undefined}
              showWaveform={showWaveform}
              showSentiment={showSentiment && hasSentimentData}
            />
          </div>
          </ReaderSection>
        )}
        {canPlay && splitMode && localPath && (
          <div className="px-4 pb-3">
            <RecordingSplitEditor
              recordingId={recording.id}
              filePath={localPath}
              durationSec={durationSeconds}
              pointSec={splitPointSec}
              isPlaying={isPlaying}
              onPointChange={(timeSec) => {
                setSplitPointSec(timeSec)
                onSeek?.(Math.round(timeSec * 1000))
              }}
              onCancel={closeSplitMode}
              onSplitCompleted={(firstChildId) => {
                closeSplitMode()
                if (onSplitCompleted) onSplitCompleted(firstChildId)
                else onMetadataEdited?.()
              }}
            />
          </div>
        )}

        {!maximizedSection && isAudioSource && speakerTimeline.legend.length > 0 && (
          <div className="px-4 pb-3 pt-1" data-reader-anchor="speakers" data-testid="reader-speakers-section">
            <SpeakerLaneTimeline
              ranges={speakerTimeline.ranges}
              legend={speakerTimeline.legend}
              durationSec={durationSeconds}
              activeTimeSec={activePlayback ? currentTimeMs / 1000 : undefined}
              onSeek={handleReaderSeek}
              events={laneEvents}
              highlightedEventId={highlightedEventId}
              onEventHover={setHighlightedEventId}
              onEventActivate={(id) => {
                const m = orderedEvents.find((e) => e.id === id)
                if (m) handleTimelineEventActivate(m)
              }}
            />
          </div>
        )}

        {/* Actions and decisions, promoted out of the player's graph into a
            section of their own, so they survive any player mode. */}
        {isAudioSource && sectionIsVisible('moments') && hasMoments && (
          <ReaderSection
            section="moments"
            label="Actions & decisions"
            mode={readerSectionModes.moments}
            onModeChange={(mode) => changeSectionMode('moments', mode)}
            onMaximize={() => toggleMaximizedSection('moments')}
            maximized={maximizedSection === 'moments'}
            pinned={isSectionPinned('moments')}
            stickyTop={pins.stickyTop('moments')}
            sentinelRef={pins.sentinelRef('moments')}
          >
            <TimelineEventList
              find={find}
              events={orderedEvents}
              eventDetails={eventDetails}
              onEventUpdate={handleEventUpdate}
              activeEventId={activeEventId}
              onActivate={handleTimelineEventActivate}
              highlightedEventId={highlightedEventId}
              onHighlightEvent={setHighlightedEventId}
              estimatedIds={estimatedEventIds}
              recordingId={recording.id}
            />
          </ReaderSection>
        )}
        {showLowerWorkspace && (
        // Box-less while the reading area is showing sections: a sticky header
        // cannot escape an ancestor's box, so everything between a section and
        // reader-scroll-body has to generate none.
        //
        // No pb-6 in either branch any more. It moved to the scroller, where it
        // applies to both, and leaving a copy here charged the non-section
        // states 72px of bottom padding where they used to pay 48.
        <div className={cn(readingAreaHasSections && 'contents')}>
          {/* Transcript / Artifact Content. The section branch supplies its own
              horizontal padding (ReaderSection), so the reading area only pads
              itself when it is showing one of the non-section states. */}
          <div className={cn(readingAreaHasSections ? 'contents' : 'p-6')}>
            {isDeviceOnly(recording) ? (
              <div className="flex items-start gap-3 rounded-lg bg-muted/35 px-4 py-3">
                <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-orange-500/10 text-orange-600 dark:text-orange-300">
                  <CloudDownload className="h-4 w-4" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-medium text-foreground">Stored on HiDock</h3>
                  <p className="mt-0.5 text-sm leading-5 text-muted-foreground">
                    Download to play, transcribe, and ask about the audio.
                  </p>
                  {!deviceConnected && (
                    <p className="mt-1 text-xs font-medium text-orange-600 dark:text-orange-300">
                      Connect the HiDock to start.
                    </p>
                  )}
                </div>
              </div>
            ) : !isAudioSource ? (
              <ArtifactReader recording={recording} onAskAboutSource={onAskAboutSource} />
            ) : recording.transcriptionStatus === 'no_speech' ? (
              <div className="px-4 py-2" data-testid="reader-empty-reason">
                {tooShortSkip ? (
                  <>
                    <p className="text-sm font-medium text-foreground">Too short to transcribe</p>
                    <p className="mt-1 text-sm text-muted-foreground">
                      {tooShortSkip.seconds} {tooShortSkip.seconds === 1 ? 'second' : 'seconds'} of audio.
                      Recordings under {tooShortSkip.minimumSeconds} seconds are skipped.
                      To transcribe it anyway, choose Clear rating in its row menu, then pick a method from the arrow next to Transcribe.
                      {/* A skipped clip is rated garbage, and the main process keeps
                          garbage-rated audio away from every provider even on an
                          explicit re-run. Clearing the rating is a user rating,
                          which no automatic rater overwrites. */}
                    </p>
                  </>
                ) : audioSkip ? (
                  <>
                    <p className="text-sm font-medium text-foreground">{audioSkip.title}</p>
                    <p className="mt-1 text-sm text-muted-foreground">
                      {audioSkip.detail} Transcription, summary and the other AI steps were skipped.{' '}
                      {audioSkip.belowLimit ? 'Select a method next to Transcribe to process the original audio.'
                        : 'To transcribe it anyway, choose Clear rating in its row menu, then pick a method from the arrow next to Transcribe.'}
                    </p>
                  </>
                ) : (
                  <>
                    <p className="text-sm font-medium text-foreground">No intelligible speech detected</p>
                    <p className="mt-1 text-sm text-muted-foreground">
                      Automatic transcription, summary, participant inference, and meeting auto-linking were skipped.
                      Re-run transcription if you believe this recording contains spoken words.
                    </p>
                  </>
                )}
              </div>
            ) : effectiveTranscript ? (
              // Box-less for the same reason. The rhythm space-y-4 and pt-2
              // used to supply comes back as spacer siblings: a sibling is not
              // an ancestor, so it cannot trap a sticky header the way a
              // wrapper would. 8px before Summary, 16px before the transcript,
              // which is exactly what the two utilities added.
              <div className="contents">
                {sectionIsVisible('summary') && summaryText && (
                  <div aria-hidden="true" className="h-2" data-testid="reader-gap-summary" />
                )}
                {sectionIsVisible('summary') && summaryText && (
                  <ReaderSection
                    section="summary"
                    label="Summary"
                    mode={readerSectionModes.summary}
                    onModeChange={(mode) => changeSectionMode('summary', mode)}
                    onMaximize={() => toggleMaximizedSection('summary')}
                    maximized={maximizedSection === 'summary'}
                    pinned={isSectionPinned('summary')}
                    stickyTop={pins.stickyTop('summary')}
                    sentinelRef={pins.sentinelRef('summary')}
                  >
                    <div className="w-full text-sm leading-relaxed text-foreground" data-testid="reader-summary-text">
                      {summaryShown
                        ? <>
                            {summaryCaveat && <p className="mb-2 text-xs text-muted-foreground" data-testid="reader-summary-caveat">{summaryCaveat}</p>}
                            <p className="w-full whitespace-pre-wrap"><FindText find={find} documentKey="summary" text={summaryShown} /></p>
                          </>
                        : <p className="w-full text-muted-foreground">{summaryNote}</p>}
                    </div>
                  </ReaderSection>
                )}

                {summaryMissing && (
                  <div className="mt-2">
                    <GenerateSummaryPanel recordingId={recording.id} onWritten={() => {
                      onIntegrityChanged?.()
                      onMetadataEdited?.()
                    }} />
                  </div>
                )}

                {sectionIsVisible('transcript') && (
                  <div aria-hidden="true" className="h-4" data-testid="reader-gap-transcript" />
                )}
                {sectionIsVisible('transcript') && (
                  <ReaderSection
                    section="transcript"
                    label="Full transcript"
                    mode={readerSectionModes.transcript}
                    onModeChange={(mode) => changeSectionMode('transcript', mode)}
                    onMaximize={() => toggleMaximizedSection('transcript')}
                    maximized={maximizedSection === 'transcript'}
                    pinned={isSectionPinned('transcript')}
                    stickyTop={pins.stickyTop('transcript')}
                    sentinelRef={pins.sentinelRef('transcript')}
                  >
                        {transcript && !hasTimingFlags && (
                          <TranscriptIntegrityPanel
                            recordingId={recording.id}
                            transcript={effectiveTranscript}
                            durationSeconds={recording.duration}
                            onRetranscribe={onTranscribe}
                            onChanged={onIntegrityChanged}
                            onJump={(code) => jumpToTimingLine({ code })}
                          />
                        )}
                        <TranscriptViewer
                          find={find}
                          onFindDocuments={publishFindDocuments}
                          transcript={effectiveTranscript.full_text}
                          segments={transcriptSegments}
                          recordingId={recording.id}
                          currentTimeMs={currentTimeMs}
                          isPlaying={isPlaying}
                          highlightRequest={transcriptHighlight}
                          issueJump={issueJump}
                          timingFindings={timingReview.assessment?.findings}
                          pastAudioEndIndex={pastAudioEndIndex}
                          onSeek={handleReaderSeek}
                          showSummary={false}
                          showTranscriptHeader={false}
                          /* H3: action items live in ONE home — the Actions & decisions section. */
                          showActionItems={false}
                          actionItems={actionItems}
                          onTranscriptUpdated={handleTranscriptUpdated}
                        />
                  </ReaderSection>
                )}
              </div>
            ) : recording.transcriptionStatus === 'complete' && transcriptFetchingFor === recording.id ? (
              // Lines in the shape of a transcript hold the space while it is read
              // (owner, 2-oct-2026), instead of a message that says it is missing.
              <Working label="Loading transcript" shape="lines" rows={8} />
            ) : recording.transcriptionStatus === 'complete' ? (
              <div className="text-center text-muted-foreground py-8">
                <p>Transcript not available</p>
              </div>
            ) : recording.transcriptionStatus === 'pending' || recording.transcriptionStatus === 'processing' ? (
              // Looks like work, not a sentence (owner, 2-oct-2026): the transcript's
              // shape with a moving shimmer, a clock while it waits its turn, a
              // spinner and the percentage while it runs.
              recording.transcriptionStatus === 'processing' ? (
                <Working label="Transcribing" shape="lines" rows={8} progress={transcriptionProgress} />
              ) : (
                <Working label="Waiting to be transcribed" shape="lines" rows={8} waiting />
              )
            ) : (
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 py-3 text-sm text-muted-foreground">
                <p className="font-medium text-foreground">No transcript</p>
                {canPlay && (
                  <p>
                    Use Transcribe above to generate one.
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
        )}
        {!maximizedSection && toolsAvailable && (
          <details
            className="group mx-4 mt-4 border-t"
            data-testid="reader-tools"
            open={toolsOpen}
            onToggle={(event) => setToolsOpen(event.currentTarget.open)}
          >
            <summary className="flex cursor-pointer list-none items-center gap-1.5 py-2 text-xs font-medium text-muted-foreground hover:text-foreground">
              <ChevronRight className="h-3.5 w-3.5 transition-transform group-open:rotate-90" aria-hidden="true" />
              Tools
            </summary>
            {toolsOpen && (
              <div className="space-y-3 pb-3 pt-1" data-testid="reader-tools-body">
                {window.electronAPI?.deviceRecordingMarkers && (
                  <DeviceRecordingMarkers
                    key={`markers-${recording.id}`}
                    subject={{ kind: 'recording', id: recording.id }}
                    durationMs={durationSeconds > 0 ? Math.round(durationSeconds * 1000) : undefined}
                    atMs={Math.round(currentTimeMs)}
                    onSeek={handleReaderSeek}
                    nativeImportAvailable={!!localPath && /\.mp3$/i.test(localPath)}
                  />
                )}
                {localPath && /\.wav$/i.test(localPath) && window.electronAPI?.deviceAudio && (
                  <DeviceRecordingTrackExport key={`tracks-${recording.id}`} recordingId={recording.id} />
                )}
              </div>
            )}
          </details>
        )}

        <div className="h-3" aria-hidden="true" />
        {sectionIsVisible('metadata') && (
          <ReaderSection
            section="metadata"
            label="Metadata"
            mode={readerSectionModes.metadata}
            onModeChange={(mode) => changeSectionMode('metadata', mode)}
            onMaximize={() => toggleMaximizedSection('metadata')}
            maximized={maximizedSection === 'metadata'}
            pinned={isSectionPinned('metadata')}
            stickyTop={pins.stickyTop('metadata')}
            sentinelRef={pins.sentinelRef('metadata')}
          >
            {isAudioSource && (<>
            <dl className="grid grid-cols-2 gap-x-6 gap-y-2 pt-2 text-xs @md:grid-cols-3" data-testid="recording-audio-facts">
              <div className="min-w-0">
                <dt className="font-medium text-muted-foreground">Date</dt>
                <dd className="mt-0.5 text-foreground">{formatSmartDate(recording.dateRecorded, { fallback: 'Unavailable' })}</dd>
              </div>
              <div className="min-w-0">
                <dt className="font-medium text-muted-foreground">Duration</dt>
                <dd className="mt-0.5 text-foreground">{formatAudioDuration(durationSeconds)}</dd>
              </div>
              <div className="min-w-0">
                <dt className="font-medium text-muted-foreground">File size</dt>
                <dd className="mt-0.5 text-foreground">{formatBytesOrUnavailable(audioMetadata?.byteLength ?? recording.size)}</dd>
              </div>
              <div className="min-w-0">
                <dt className="font-medium text-muted-foreground">Format</dt>
                <dd className="mt-0.5 text-foreground">{audioFormat}</dd>
              </div>
              <div className="min-w-0">
                <dt className="font-medium text-muted-foreground">Channels</dt>
                <dd className="mt-0.5 text-foreground">{audioChannels}</dd>
              </div>
              <div className="min-w-0">
                <dt className="font-medium text-muted-foreground">Sample rate</dt>
                <dd className="mt-0.5 text-foreground">{sampleRateLabel}</dd>
              </div>
              <div className="min-w-0">
                <dt className="font-medium text-muted-foreground">{bitrateTitle}</dt>
                <dd className="mt-0.5 text-foreground">{bitrateLabel}</dd>
              </div>
              <div className="min-w-0">
                <dt className="font-medium text-muted-foreground">Bit depth</dt>
                <dd className="mt-0.5 text-foreground">{audioMetadata?.bitDepth.known ? `${audioMetadata.bitDepth.value} bit` : 'Unavailable'}</dd>
              </div>
              <div className="min-w-0">
                <dt className="font-medium text-muted-foreground">Meeting link</dt>
                <dd className="mt-0.5 truncate text-foreground" title={meeting?.subject}>{meeting ? meeting.subject : 'Not linked'}</dd>
              </div>
            </dl>
            </>)}

            {/* Independent identity fields: source filename, calendar subject, and
                AI title suggestion are never aliases for the editable content title. */}
            <dl className="grid grid-cols-1 gap-x-6 gap-y-2 pt-2 text-xs @md:grid-cols-2" data-testid="source-identity-fields">
              {/* The only place the file name shows: it finds the file on the device
                  and in the recordings folder; the list never shows it. */}
              <div className="min-w-0">
                <dt className="font-medium text-muted-foreground">Filename</dt>
                <dd className="mt-0.5 truncate font-mono text-foreground" title={recording.filename}>{recording.filename}</dd>
              </div>
              {isAudioSource && !meeting && !recording.meetingSubject && meetingCandidates.length > 0 && (
                <div className="min-w-0">
                  <dt className="font-medium text-muted-foreground">Possible meeting</dt>
                  <dd className="mt-0.5 truncate text-foreground" title={candidateMeetingLabel}>{candidateMeetingLabel}</dd>
                </div>
              )}
              <div className="min-w-0">
                <dt className="font-medium text-muted-foreground">Content title</dt>
                {isEditingTitle ? (
                  <dd className="mt-0.5 flex min-w-0 items-center gap-1">
                    <Input
                      value={editedTitle}
                      onChange={(e) => setEditedTitle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handleSaveTitle()
                        if (e.key === 'Escape') handleCancelTitle()
                      }}
                      className="h-6 min-w-0 px-1.5 py-0 text-xs"
                      autoFocus
                      disabled={isSavingTitle}
                      aria-label="Recording title — content title"
                    />
                    <Button variant="ghost" size="icon" className="h-6 w-6" onClick={handleSaveTitle} disabled={isSavingTitle} aria-label="Save title" title="Save (Enter)">
                      <Check className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" className="h-6 w-6" onClick={handleCancelTitle} disabled={isSavingTitle} aria-label="Cancel editing" title="Cancel (Escape)">
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </dd>
                ) : (
                  <dd className="group mt-0.5 flex min-w-0 items-center gap-1 text-foreground">
                    <span className="truncate" title={recording.userTitle || effectiveTranscript?.title_suggestion || undefined}>
                      {recording.userTitle || effectiveTranscript?.title_suggestion || 'Not generated'}
                    </span>
                    {recording.knowledgeCaptureId && (
                      <button
                        type="button"
                        onClick={() => {
                          setIsEditingTitle(true)
                          setEditedTitle(recording.userTitle || effectiveTranscript?.title_suggestion || '')
                        }}
                        className="shrink-0 rounded p-0.5 opacity-0 transition-opacity hover:bg-muted focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary/50 group-hover:opacity-100 group-focus-within:opacity-100"
                        aria-label="Edit title"
                        title="Edit content title"
                      >
                        <Pencil className="h-3.5 w-3.5 text-muted-foreground" />
                      </button>
                    )}
                  </dd>
                )}
              </div>
              {isAudioSource && (meeting?.organizer_name || meeting?.organizer_email) && (
                <div className="min-w-0">
                  <dt className="font-medium text-muted-foreground">Organizer</dt>
                  <dd className="mt-0.5 truncate text-foreground" title={meeting?.organizer_name || meeting?.organizer_email || undefined}>
                    {meeting?.organizer_name || meeting?.organizer_email}
                  </dd>
                </div>
              )}
            </dl>

            {isAudioSource && !meeting && !isDeviceOnly(recording) && (
              <button
                type="button"
                className="mt-2 flex max-w-full flex-wrap items-center gap-1.5 rounded-md border border-dashed px-2.5 py-1.5 text-left transition-colors hover:border-primary hover:bg-primary/5 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary/50"
                onClick={() => setLinkDialogOpen(true)}
                aria-label="Link this recording to a meeting"
              >
                <Link className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                <span className="text-[11px] font-semibold text-primary">Link meeting</span>
                {meetingCandidates.length > 0 && (
                  <span className="text-[11px] text-muted-foreground">
                    {meetingCandidates.length} possible {meetingCandidates.length === 1 ? 'match' : 'matches'}
                  </span>
                )}
                {meetingCandidates.slice(0, 4).map((candidate) => (
                  <span
                    key={candidate.meetingId}
                    className="rounded-full border border-dashed px-2 py-0.5 text-[11px] hover:border-primary"
                    title={candidate.matchReason || undefined}
                    data-testid="meeting-candidate-chip"
                  >
                    {candidate.subject} · {candidatePercent(candidate)}%
                  </span>
                ))}
              </button>
            )}

            {displayedProcessingRuns.length > 0 && <ProcessingRunChips runs={displayedProcessingRuns} />}
            {/* Linked Meeting — meeting context and its change/remove controls. */}
            {meeting && (
              <div className="px-4 pb-3" data-testid="linked-meeting-card">
                <div className="flex items-center gap-2 p-3 bg-muted/30 border rounded-lg">
                  <div
                    className="flex items-center gap-2 min-w-0 flex-1 cursor-pointer hover:opacity-80 transition-opacity"
                    onClick={() => onNavigateToMeeting?.(meeting.id)}
                  >
                    <Calendar className="h-4 w-4 text-primary shrink-0" />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium truncate">{meeting.subject}</p>
                      <p className="text-xs text-muted-foreground">{formatDateTime(meeting.start_time)}</p>
                    </div>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 shrink-0"
                    onClick={(e) => { e.stopPropagation(); setLinkDialogOpen(true) }}
                    title="Change linked meeting"
                  >
                    <Edit2 className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 shrink-0 text-muted-foreground hover:text-destructive"
                    onClick={(e) => { e.stopPropagation(); setShowUnlinkConfirmation(true) }}
                    title="Remove meeting link (meeting is not deleted)"
                    aria-label="Remove meeting link"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            )}

            {/* Participants (who actually spoke) — docked, actionable chips. */}
            {people.participants.length > 0 && (
              <div className="px-4 pb-3" data-testid="participants-section">
                <ParticipantsChips
                  participants={people.participants}
                  contacts={people.allContacts}
                  colorByKey={speakerTimeline.colorByKey}
                  onOpenPicker={people.ensureAllContacts}
                  onAssign={people.assignSpeaker}
                  onUnassign={people.unassignSpeaker}
                />
              </div>
            )}

            {meeting && (
              <div className="px-4 pb-3" data-testid="invited-section">
                <InvitedChips
                  invited={people.invited}
                  resolveAttendee={people.resolveAttendee}
                  spokeKey={people.attendeeSpoke}
                />
              </div>
            )}

            {mentionedPeople.length > 0 && (
              <div className="px-4 pb-3" data-testid="mentioned-people-section">
                <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  Mentioned ({mentionedPeople.length})
                  <span className="font-normal">· not attendance</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {mentionedPeople.map((person, index) => (
                    <span key={`${person.name}-${index}`} className="rounded-full border px-2 py-0.5 text-xs" title={person.role}>
                      {person.name}{person.role ? ` · ${person.role}` : ''}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {/* Secondary metadata stays available without consuming transcript space. */}
            <details
              className="group border-t"
              data-testid="reader-more-metadata"
              open={metadataOpen}
              onToggle={(event) => setMetadataOpen(event.currentTarget.open)}
            >
              <summary className="flex cursor-pointer list-none items-center gap-1.5 px-4 py-2 text-xs font-medium text-muted-foreground hover:text-foreground">
                <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180" />
                More metadata
              </summary>
              <div className="px-4 pb-3 space-y-3">
              <div className="grid grid-cols-2 @md:grid-cols-3 @xl:grid-cols-4 gap-x-4 gap-y-2 text-sm">
                <div>
                  <p className="text-xs font-medium text-muted-foreground mb-0.5">Size</p>
                  <p>{formatBytesOrUnavailable(recording.size)}</p>
                </div>
                {recording.quality && recording.quality !== 'unrated' && (
                  <div>
                    <p className="text-xs font-medium text-muted-foreground mb-0.5">Quality</p>
                    <p className="capitalize">{recording.quality.replace('-', ' ')}</p>
                  </div>
                )}
                {recording.knowledgeCaptureId ? (
                  <div>
                    <p className="text-xs font-medium text-muted-foreground mb-0.5">Category</p>
                    <Select
                      value={recording.category || ''}
                      onValueChange={handleCategoryChange}
                      disabled={isSavingCategory}
                    >
                      <SelectTrigger className="h-7 text-sm w-[140px]">
                        <SelectValue placeholder="Select category" />
                      </SelectTrigger>
                      <SelectContent>
                        {CATEGORY_OPTIONS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ) : recording.category ? (
                  <div>
                    <p className="text-xs font-medium text-muted-foreground mb-0.5">Category</p>
                    <p className="capitalize">{recording.category}</p>
                  </div>
                ) : null}
              </div>

              {recording.knowledgeCaptureId && (
                <div>
                  <p className="text-xs font-medium text-muted-foreground mb-1.5">Projects</p>
                  <ProjectAssignmentRow knowledgeCaptureId={recording.knowledgeCaptureId} />
                </div>
              )}
              </div>
            </details>
          </ReaderSection>
        )}
      </div>

      {/* Meeting link dialog */}
      <RecordingLinkDialog
        recording={linkDialogOpen ? linkDialogRecording : null}
        meeting={meeting}
        open={linkDialogOpen}
        onClose={() => setLinkDialogOpen(false)}
        onResolved={() => {
          // Note: RecordingLinkDialog calls both onResolved and onClose internally
          // Do NOT call setLinkDialogOpen(false) here to avoid double-close
          setMetadataEdited(true)
          onMetadataEdited?.()
        }}
      />

      <ConfirmDialog
        open={showUnlinkConfirmation}
        onOpenChange={setShowUnlinkConfirmation}
        title="Remove this meeting link?"
        description={`This recording will no longer be attached to “${meeting?.subject ?? 'this meeting'}”. The calendar meeting itself will not be deleted, and you can link the recording again later.`}
        actionLabel="Remove link"
        cancelLabel="Keep linked"
        variant="destructive"
        onConfirm={() => {
          setShowUnlinkConfirmation(false)
          void handleRemoveMeetingLink()
        }}
      />

      {/* Transcription overwrite warning */}
      <ConfirmDialog
        open={showTranscribeWarning}
        onOpenChange={(open) => {
          setShowTranscribeWarning(open)
          if (!open) setPendingTranscribe(null)
        }}
        title="Reprocess this recording?"
        description="Your content title and original filename are preserved. Reprocessing replaces AI-generated fields such as the transcript, summary, AI title, speaker turns, and meeting resolution."
        actionLabel="Continue"
        cancelLabel="Cancel"
        variant="default"
        onConfirm={() => {
          pendingTranscribe?.()
          setPendingTranscribe(null)
          setMetadataEdited(false)
          setShowTranscribeWarning(false)
        }}
      />
    </div>
  )
}

const VISIBLE_PROCESSING_STAGES = new Set<ReaderProcessingRun['stage']>([
  'transcription', 'diarization', 'summary', 'title', 'meeting-resolution', 'speaker-identity', 'voice-id',
  'persistence', 'actionable-detection', 'timeline-analysis', 'org-reconciliation', 'graph-sync',
  'wiki-export', 'rag-indexing'
])

/** The `vad` run's record of a clip skipped for length rather than silence.
 *  'recording_too_short' mirrors TOO_SHORT_REASON_CODE in the main process
 *  (services/transcription.ts). Null for silent audio, or when unrecorded. */
function findTooShortSkip(runs: ReaderProcessingRun[]): { seconds: number; minimumSeconds: number } | null {
  const vad = runs.find((processingRun) => processingRun.stage === 'vad')
  if (!vad?.quality_json) return null
  try {
    const quality = JSON.parse(vad.quality_json) as {
      reasonCodes?: unknown
      durationSeconds?: unknown
      minimumDurationSeconds?: unknown
    }
    if (!Array.isArray(quality.reasonCodes) || !quality.reasonCodes.includes('recording_too_short')) return null
    if (typeof quality.durationSeconds !== 'number' || typeof quality.minimumDurationSeconds !== 'number') return null
    // Whole seconds read naturally; a sub-second clip keeps one decimal so it
    // does not read as "0 seconds".
    const seconds = quality.durationSeconds < 1
      ? Math.round(quality.durationSeconds * 10) / 10
      : Math.round(quality.durationSeconds)
    return { seconds, minimumSeconds: quality.minimumDurationSeconds }
  } catch {
    return null
  }
}

/** "4 seconds", "13 minutes": a length the way a person says it. */
function spokenLength(seconds: number): string {
  if (seconds < 60) {
    const s = Math.round(seconds)
    return `${s} ${s === 1 ? 'second' : 'seconds'}`
  }
  const m = Math.round(seconds / 60)
  return `${m} ${m === 1 ? 'minute' : 'minutes'}`
}

/** The `vad` run's record of a recording the stored audio profile stopped
 *  because it is silent or holds only noise. 'audio_silent' and 'audio_noise'
 *  mirror AUDIO_SILENT_REASON_CODE and AUDIO_NOISE_REASON_CODE in the main
 *  process (services/transcription.ts). Null otherwise. */
function findAudioSkip(runs: ReaderProcessingRun[]): { title: string; detail: string; belowLimit?: boolean } | null {
  const vad = runs.find((processingRun) => processingRun.stage === 'vad')
  if (!vad?.quality_json) return null
  try {
    const quality = JSON.parse(vad.quality_json) as {
      reasonCodes?: unknown
      soundSeconds?: unknown
      durationSeconds?: unknown
      longestSoundSeconds?: unknown
      minimumSpeechSeconds?: unknown
      nonSilentSeconds?: unknown
    }
    if (!Array.isArray(quality.reasonCodes)) return null
    const duration = typeof quality.durationSeconds === 'number' ? quality.durationSeconds : null
    if (quality.reasonCodes.includes('below_speech_limit') && typeof quality.minimumSpeechSeconds === 'number' &&
      typeof quality.nonSilentSeconds === 'number') {
      return { title: 'Below the automatic speech minimum', belowLimit: true,
        detail: `${quality.nonSilentSeconds.toFixed(2)} seconds of speech detected. Minimum: ${quality.minimumSpeechSeconds} seconds.` }
    }
    if (quality.reasonCodes.includes('audio_silent')) {
      return { title: 'Silent audio', detail: duration !== null ? `No sound in ${spokenLength(duration)}.` : 'No sound at all.' }
    }
    if (!quality.reasonCodes.includes('audio_noise')) return null
    const sound = typeof quality.soundSeconds === 'number' ? quality.soundSeconds : null
    const longest = typeof quality.longestSoundSeconds === 'number' ? quality.longestSoundSeconds : null
    const parts: string[] = []
    if (sound !== null && duration !== null) parts.push(`${spokenLength(sound)} of sound in ${spokenLength(duration)}`)
    if (longest !== null) parts.push(`none of it longer than ${longest < 1 ? 'a second' : spokenLength(longest)}`)
    return {
      title: 'Only noise in the audio',
      detail: parts.length > 0 ? `${parts.join(', ')}.` : 'Short clicks and crackle, no stretch of speech.'
    }
  } catch {
    return null
  }
}

/** At most three words of an action or decision, for a compact chip. The full text stays in the row. */
function chipWords(text: string): string {
  const words = text.trim().split(/\s+/).filter(Boolean)
  return words.slice(0, 3).join(' ')
}

/** A measured length: an em dash when unknown, milliseconds under one second, never a made-up 0. */
function formatAudioDuration(seconds: number): string {
  if (!(Number.isFinite(seconds) && seconds > 0)) return '—'
  if (seconds < 0.001) return '<1 ms'
  if (seconds < 1) return `${Math.max(1, Math.round(seconds * 1000))} ms`
  return formatDuration(seconds)
}

function formatCompactAudioClock(seconds: number): string {
  if (seconds > 0 && seconds < 0.001) return '<1 ms'
  if (seconds > 0 && seconds < 1) {
    const milliseconds = Math.round(seconds * 1000)
    return milliseconds === 1000 ? '0:01' : `0:00.${String(milliseconds).padStart(3, '0')}`
  }
  return formatTimestamp(seconds)
}

function formatBytesOrUnavailable(size: number | null | undefined): string {
  return typeof size === 'number' && Number.isFinite(size) && size >= 0 ? formatBytes(size) : 'Unavailable'
}

function processingStageLabel(stage: ReaderProcessingRun['stage']): string {
  switch (stage) {
    case 'meeting-resolution': return 'Meeting match'
    case 'speaker-identity': return 'Speaker identity'
    case 'voice-id': return 'Voice ID'
    case 'actionable-detection': return 'Actionables'
    case 'timeline-analysis': return 'Timeline'
    case 'org-reconciliation': return 'Entity linking'
    case 'graph-sync': return 'Knowledge graph'
    case 'wiki-export': return 'Wiki export'
    case 'rag-indexing': return 'RAG indexing'
    default: return stage.charAt(0).toUpperCase() + stage.slice(1)
  }
}

function formatProcessingDuration(durationMs: number | null | undefined): string | null {
  if (durationMs == null || !Number.isFinite(durationMs) || durationMs < 0) return null
  if (durationMs < 1000) return `${Math.round(durationMs)} ms`
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(durationMs < 10_000 ? 1 : 0)} s`
  const minutes = Math.floor(durationMs / 60_000)
  const seconds = Math.round((durationMs % 60_000) / 1000)
  return `${minutes}m ${seconds}s`
}

function processingProviderLabel(run: ReaderProcessingRun): string {
  if (run.stage === 'diarization' && run.tool && run.tool !== run.provider) return run.tool
  if ((run.stage === 'speaker-identity' || run.stage === 'voice-id') && run.tool) return run.tool
  if (run.provider === 'local-asr') return 'Local ASR'
  if (run.provider === 'hidock-next') return 'HiDock Next'
  return run.provider.charAt(0).toUpperCase() + run.provider.slice(1)
}

interface ProviderTimelineEvent {
  phase?: string
  status?: string
  elapsedMs?: number
  chunkIndex?: number
  chunkCount?: number
  audioStartSec?: number
  audioEndSec?: number
  detail?: string
}

function formatAudioOffset(seconds: number): string {
  const wholeSeconds = Math.max(0, Math.round(seconds))
  const minutes = Math.floor(wholeSeconds / 60)
  const remainder = wholeSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`
}

function formatProviderTimeline(usageJson: string | null | undefined): string[] {
  if (!usageJson) return []
  try {
    const parsed = JSON.parse(usageJson) as { providerTimeline?: ProviderTimelineEvent[] }
    const events = parsed.providerTimeline
    if (!Array.isArray(events) || events.length === 0) return []
    return events
      .filter((event) => event.status !== 'started')
      .map((event) => {
        const chunk = event.chunkIndex && event.chunkCount
          ? `Chunk ${event.chunkIndex}/${event.chunkCount}`
          : 'Provider'
        const bounds = Number.isFinite(event.audioStartSec) && Number.isFinite(event.audioEndSec)
          ? ` (${formatAudioOffset(event.audioStartSec!)}-${formatAudioOffset(event.audioEndSec!)})`
          : ''
        const phase = (event.phase || 'request').replaceAll('-', ' ')
        const duration = formatProcessingDuration(event.elapsedMs)
        const status = event.status === 'failed' ? 'failed' : duration
        return `${chunk}${bounds} ${phase}: ${status || 'duration not reported'}${event.detail ? ` - ${event.detail}` : ''}`
      })
  } catch {
    return ['Provider request timeline: invalid persisted diagnostics']
  }
}

/** Compact, evidence-backed stage attribution. Every chip is backed by an
 * immutable processing_runs row; absent cost/version stays honestly unknown. */
function ProcessingRunChips({ runs }: { runs: ReaderProcessingRun[] }) {
  const visible = runs.filter((run) => VISIBLE_PROCESSING_STAGES.has(run.stage))
  if (visible.length === 0) return null
  return (
    <div className="flex flex-wrap items-center gap-1.5 px-4 pt-2" data-testid="processing-provenance">
      <span className="mr-0.5 text-[11px] font-medium text-muted-foreground">Processing timeline</span>
      {visible.map((run) => {
        const provider = processingProviderLabel(run)
        let executionLabel = run.execution || 'not reported'
        let remoteHost: string | null = null
        try {
          const quality = JSON.parse(run.quality_json || '{}')
          if (quality.executionLocation === 'remote') {
            remoteHost = typeof quality.host === 'string' ? quality.host : 'Remote host'
            executionLabel = `${remoteHost}${quality.device ? ` (${quality.device})` : ''}`
          } else if (run.stage === 'diarization' && !quality.executionLocation && run.provider !== 'gemini') {
            executionLabel = 'location not recorded'
          }
        } catch { /* historical malformed evidence is unknown */ }
        const duration = formatProcessingDuration(run.duration_ms)
        const providerTimeline = run.stage === 'transcription' ? formatProviderTimeline(run.usage_json) : []
        const blocked = run.quality_status === 'blocked'
        const statusSuffix = !blocked && (run.status === 'degraded' || run.status === 'failed')
          ? ` · ${run.status}`
          : ''
        const detail = [
          `${processingStageLabel(run.stage)}: ${blocked ? 'blocked' : provider}`,
          blocked ? `Attempted tool: ${provider}` : null,
          run.model ? `Model: ${run.model}` : 'Model: not reported',
          run.version ? `Version: ${run.version}` : 'Version: not reported',
          `Execution: ${executionLabel}`,
          run.quality_status ? `Quality: ${run.quality_status}` : null,
          duration ? `Duration: ${duration}` : 'Duration: not reported',
          run.started_at ? `Started: ${run.started_at}` : null,
          providerTimeline.length > 0 ? `Provider request timeline:\n${providerTimeline.join('\n')}` : null,
          run.estimated_cost_amount != null
            ? `Estimated cost: ${run.estimated_cost_currency || ''} ${run.estimated_cost_amount}`.trim()
            : 'Cost: not reported'
        ].filter(Boolean).join('\n')
        return (
          <span
            key={run.id}
            className={cn(
              'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px]',
              run.status === 'failed' && 'border-destructive/40 text-destructive',
              run.status === 'degraded' && 'border-amber-500/50 text-amber-600 dark:text-amber-400'
            )}
            title={detail}
            data-stage={run.stage}
            data-provider={run.provider}
          >
            {run.execution === 'local' && !remoteHost ? <Cpu className="h-3 w-3" /> : <Cloud className="h-3 w-3" />}
            {processingStageLabel(run.stage)} · {blocked ? 'blocked' : provider}{remoteHost ? ` · ${remoteHost}` : ''}{duration ? ` · ${duration}` : ''}{statusSuffix}
          </span>
        )
      })}
    </div>
  )
}


/**
 * DockPlayerControls: the compact player, ONE row: play, back, forward, time, speed.
 * Re-transcribe and Ask about this source follow it in the same row (rendered by the
 * reader). Clicking the time/detail chevron toggles the expanded detail. It uses the
 * same audio controls and playback state the full player uses; nothing is faked, and
 * an unknown duration reads as an em dash, never 0:00.
 */
function DockPlayerControls({
  recordingId,
  filePath,
  durationSec,
  detailOpen,
  onToggleDetail,
  onPlay,
  onStop
}: {
  recordingId: string
  filePath?: string
  durationSec: number
  detailOpen: boolean
  onToggleDetail: () => void
  onPlay?: () => void
  onStop?: () => void
}) {
  const audio = useAudioControls()
  const prefs = usePlayerPreferences()
  const isPlayingThis = useUIStore((st) => st.isPlaying && st.currentlyPlayingId === recordingId)
  const loadedThis = useUIStore((st) => st.currentlyPlayingId === recordingId)
  const currentTime = useUIStore((st) => st.playbackCurrentTime)
  const liveDuration = useUIStore((st) => (st.currentlyPlayingId === recordingId && Number.isFinite(st.playbackDuration) ? st.playbackDuration : 0))
  const [rate, setRate] = useState('1')
  const total = liveDuration > 0 ? liveDuration : durationSec
  const position = loadedThis ? currentTime : 0
  const timeLabel = total > 0 ? `${formatCompactAudioClock(position)} / ${formatCompactAudioClock(total)}` : '— / —'

  const togglePlay = () => {
    if (loadedThis) {
      if (isPlayingThis) {
        audio.pause()
        onStop?.()
      } else {
        // Loaded and paused (a find seek leaves it so): resume where it stands.
        // onPlay starts playback from the top, which reloaded the file at 0.
        audio.resume()
      }
    } else if (filePath) {
      void audio.play(recordingId, filePath)
      onPlay?.()
    }
  }

  return (
    <div className="flex shrink-0 items-center gap-1.5" data-testid="reader-dock-player">
      <Button
        size="icon"
        className="h-7 w-7 shrink-0"
        onClick={togglePlay}
        disabled={!filePath}
        aria-label={isPlayingThis ? 'Pause' : 'Play'}
        title={isPlayingThis ? 'Pause' : 'Play'}
      >
        {isPlayingThis ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
      </Button>
      <Button
        variant="outline"
        size="icon"
        className="h-7 w-7 shrink-0"
        onClick={() => audio.seek(Math.max(0, position - prefs.skipSeconds))}
        disabled={!loadedThis}
        aria-label="Skip back"
        title="Skip back"
      >
        <SkipBack className="h-3.5 w-3.5" />
      </Button>
      <Button
        variant="outline"
        size="icon"
        className="h-7 w-7 shrink-0"
        onClick={() => audio.seek(Math.min(total, position + prefs.skipSeconds))}
        disabled={!loadedThis || total <= 0}
        aria-label="Skip forward"
        title="Skip forward"
      >
        <SkipForward className="h-3.5 w-3.5" />
      </Button>
      <button
        type="button"
        onClick={onToggleDetail}
        aria-expanded={detailOpen}
        aria-controls="reader-player-detail"
        aria-label={detailOpen ? 'Hide player detail' : 'Show player detail'}
        className="inline-flex items-center gap-1 rounded px-1 text-xs tabular-nums text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary/50"
        data-testid="reader-dock-time"
      >
        <ChevronRight className={cn('h-3 w-3 transition-transform', detailOpen && 'rotate-90')} aria-hidden="true" />
        {timeLabel}
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            className="h-7 w-[58px] shrink-0 rounded-full px-2.5 text-xs"
            aria-label="Playback speed"
            title="Playback speed"
          >
            {speedLabel(parseFloat(rate))}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {prefs.playbackSpeeds.map((speed) => (
            <DropdownMenuItem
              key={speed}
              onClick={() => {
                setRate(String(speed))
                audio.setPlaybackRate(speed)
              }}
            >
              {speedLabel(speed)}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

/**
 * ReaderPlayer — the SINGLE waveform element for the reader.
 *
 * There is never a second copy. The explicit section mode selects a rich timeline
 * or a compact player; measured width reduces the compact player to a scrubber.
 *
 * The morph is animated (max-height + opacity), honoring prefers-reduced-motion
 * via Tailwind's `motion-safe:` variants (instant swap when reduced).
 */
interface ReaderPlayerProps {
  recordingId: string
  filePath?: string
  /** Real recording duration (seconds) — the rich-timeline time axis. */
  durationSec: number
  speakerRanges: DerivedSpeakerRange[]
  events?: TimelineEvent[]
  sentiment?: SentimentScorePoint[]
  analyzing: boolean
  /**
   * The timeline backfill failed. 'permanent' = needs the user's attention
   * (manual Retry only); 'transient' = will auto-retry when the recording is
   * next reopened (Retry now still offered).
   */
  analysisFailure?: 'permanent' | 'transient' | null
  /** Explicit user retry for a failed timeline analysis. */
  onRetryAnalysis?: () => void
  presentation: 'expanded' | 'compact'
  onSeek: (sec: number) => void
  /** User-selected cut position, rendered independently from the playhead. */
  splitPointSec?: number
  /** A numbered marker was activated (B1 cross-highlight). */
  onEventClick?: (event: TimelineEvent) => void
  /** Highlighted event id, owned by the reader and shared with the list. */
  activeEventId?: string | null
  /** Expanded display switches; both default on. */
  showWaveform?: boolean
  showSentiment?: boolean
  /**
   * The player section's own controls (layout and section mode). Rendered
   * immediately after the player's box, on the row that holds the 1x speed
   * selector, and outside that box, so the player needs no title strip.
   */
  controls?: ReactNode
}

function ReaderPlayer({
  recordingId,
  filePath,
  durationSec,
  speakerRanges,
  events,
  sentiment,
  analyzing,
  analysisFailure = null,
  onRetryAnalysis,
  presentation,
  onSeek,
  splitPointSec,
  onEventClick,
  activeEventId = null,
  showWaveform = true,
  showSentiment = true,
  controls,
}: ReaderPlayerProps) {
  const regionRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState<number | null>(null)
  const [maxHeight, setMaxHeight] = useState<number | undefined>(undefined)

  const big = presentation === 'expanded'
  const narrow = width != null && width < NARROW_WIDTH_BREAKPOINT
  const mode: WaveformPlayerMode = big ? 'full' : narrow ? 'scrubber' : 'pill'

  // Track the reader pane width to choose the docked bar vs. the bare scrubber.
  useLayoutEffect(() => {
    const el = regionRef.current
    if (!el) return
    const measure = () => setWidth(el.getBoundingClientRect().width)
    measure()
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure)
      ro.observe(el)
      return () => ro.disconnect()
    }
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])

  // Animate height between big and docked by measuring the live content height.
  // Only cap when we have a real measurement, so the player is never clipped to 0
  // (jsdom/SSR report scrollHeight 0 → leave it uncapped and fully visible).
  useLayoutEffect(() => {
    const el = innerRef.current
    if (!el) return
    const sync = () => {
      const h = el.scrollHeight
      if (h > 0) setMaxHeight(h)
    }
    sync()
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(sync)
      ro.observe(el)
      return () => ro.disconnect()
    }
    return
  }, [mode, big, narrow])

  return (
    <div
      ref={regionRef}
      // Compact, the player and its controls share one line, centred. Expanded,
      // the speed selector is on the transport row at the BOTTOM of the
      // timeline box, so the controls sit at the bottom too.
      className={cn('relative flex w-full min-w-0 gap-1', big ? 'items-end' : 'items-center')}
      data-testid="reader-player-region"
    >
      <div
        className="relative min-w-0 flex-1 overflow-hidden rounded-lg motion-safe:transition-[max-height] motion-safe:duration-300 motion-safe:ease-out"
        // Decoded stereo adds a lane asynchronously; never clip the expanded transport.
        style={{ maxHeight: big ? undefined : maxHeight }}
      >
        <div ref={innerRef} className="motion-safe:transition-opacity motion-safe:duration-200">
          <WaveformPlayer
            mode={mode}
            fluid
            recordingId={recordingId}
            filePath={filePath}
            durationSec={durationSec}
            speakerRanges={big ? speakerRanges : undefined}
            events={big ? events : undefined}
            sentiment={big ? sentiment : undefined}
            onSeek={onSeek}
            splitPointSec={splitPointSec}
            onEventClick={onEventClick}
            activeEventId={activeEventId}
            showWaveform={showWaveform}
            showSentiment={showSentiment}
            hideTransport={big}
          />
        </div>

        {/* Subtle backfill indicator — sentiment + markers are still computing.
            Colored bars + playhead already render; this just explains the wait. */}
        {big && analyzing && (
          <div className="pointer-events-none absolute inset-x-2 top-1 z-10" data-testid="timeline-analyzing">
            <WorkingBar label="Analyzing timeline" />
          </div>
        )}

        {/* Failed backfill — honest, DIFFERENTIATED state. Permanent failures
            (auth/quota/invalid-input, or exhausted unknowns) need the user;
            transient ones say exactly when they'll retry (on reopen — the
            policy is timer-free). The explicit Retry works in both cases. */}
        {big && !analyzing && analysisFailure && (
          <div
            className="absolute left-2 top-2 z-10 inline-flex items-center gap-1.5 rounded-full border bg-background/90 px-2 py-0.5 text-[11px] text-muted-foreground shadow-sm backdrop-blur-sm"
            data-testid="timeline-analysis-failed"
            data-failure={analysisFailure}
            role="status"
          >
            {analysisFailure === 'permanent'
              ? 'Timeline analysis needs attention'
              : 'Timeline analysis failed — will retry when you reopen'}
            <button
              type="button"
              onClick={onRetryAnalysis}
              className="rounded font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary/50"
              data-testid="timeline-analysis-retry"
            >
              {analysisFailure === 'permanent' ? 'Retry' : 'Retry now'}
            </button>
          </div>
        )}
      </div>

      {controls && (
        <div
          // Expanded, the timeline box ends with its 32px transport row, then
          // p-3 (12px) and a 1px border, so that row's centre is 29px above the
          // bottom. The 28px icon buttons need 15px under them to share it.
          className={cn('shrink-0', big && 'mb-[15px]')}
          data-testid="reader-player-controls-slot"
        >
          {controls}
        </div>
      )}
    </div>
  )
}

/**
 * Projects assignment for a captured recording. Shows chips of assigned projects
 * (projects.getForKnowledge) and a popover picker of all projects with checkboxes
 * (knowledge.setProjects persists the change). Own component so its hooks stay
 * isolated from SourceReader's conditional early return.
 */
function ProjectAssignmentRow({ knowledgeCaptureId }: { knowledgeCaptureId: string }) {
  const [assigned, setAssigned] = useState<PickerProject[]>([])
  const [allProjects, setAllProjects] = useState<PickerProject[]>([])
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)

  const loadAssigned = useCallback(async () => {
    try {
      const res = await window.electronAPI.projects.getForKnowledge(knowledgeCaptureId)
      setAssigned(res.success ? res.data : [])
    } catch (err) {
      console.error('Failed to load assigned projects:', err)
      setAssigned([])
    }
  }, [knowledgeCaptureId])

  useEffect(() => {
    loadAssigned()
  }, [loadAssigned])

  const loadAll = useCallback(async () => {
    try {
      const res = await window.electronAPI.projects.getAll({ status: 'all' })
      if (res.success) setAllProjects(res.data.projects)
    } catch (err) {
      console.error('Failed to load projects:', err)
    }
  }, [])

  // Memoized so it doesn't rebuild every render (which would churn the
  // toggleProject callback's deps).
  const assignedIds = useMemo(() => new Set(assigned.map((p) => p.id)), [assigned])

  const toggleProject = useCallback(async (projectId: string) => {
    const nextIds = new Set(assignedIds)
    if (nextIds.has(projectId)) nextIds.delete(projectId)
    else nextIds.add(projectId)
    setSaving(true)
    try {
      const res = await window.electronAPI.knowledge.setProjects({
        knowledgeCaptureId,
        projectIds: Array.from(nextIds)
      })
      if (res.success) {
        setAssigned(allProjects.filter((p) => nextIds.has(p.id)))
      } else {
        toast.error('Failed to update projects')
      }
    } catch (err) {
      console.error('Failed to set projects:', err)
      toast.error('Failed to update projects')
    } finally {
      setSaving(false)
    }
  }, [assignedIds, allProjects, knowledgeCaptureId])

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {assigned.map((p) => (
        <span
          key={p.id}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-primary/10 text-primary text-xs border border-primary/20"
        >
          <Folder className="h-3 w-3" />
          {p.name}
        </span>
      ))}
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next)
          if (next) loadAll()
        }}
      >
        <PopoverTrigger asChild>
          <Button variant="outline" size="sm" className="h-6 gap-1 text-xs" title="Assign to projects">
            <Plus className="h-3 w-3" />
            {assigned.length === 0 ? 'Assign project' : 'Edit'}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-64 p-2">
          <p className="text-xs font-semibold text-muted-foreground px-2 py-1">Assign to projects</p>
          <div className="max-h-64 overflow-auto">
            {allProjects.length === 0 ? (
              <p className="text-xs text-muted-foreground px-2 py-2">No projects yet.</p>
            ) : (
              allProjects.map((p) => (
                <button
                  key={p.id}
                  onClick={() => toggleProject(p.id)}
                  disabled={saving}
                  className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-left text-sm hover:bg-muted transition-colors disabled:opacity-50"
                >
                  <span className={cn(
                    "flex h-4 w-4 items-center justify-center rounded border shrink-0",
                    assignedIds.has(p.id) ? "bg-primary border-primary text-primary-foreground" : "border-muted-foreground/40"
                  )}>
                    {assignedIds.has(p.id) && <Check className="h-3 w-3" />}
                  </span>
                  <span className="truncate">{p.name}</span>
                </button>
              ))
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}

/**
 * Speaker chips — "who actually spoke" as actionable diarization chips.
 *
 * Each chip's affordance follows the recording's resolved speaker map:
 *  - Resolved to a contact  → the chip is the person's name, links to their page
 *    (/person/:id), and hovers into a PersonHoverCard.
 *  - Unresolved diarization label ("Speaker 3") → the chip opens the SAME
 *    SpeakerAssignPopover the transcript uses, so it can be named/reassigned in
 *    place. Because names come from the resolved map, a correction made here (or
 *    in the transcript) shows in both lists.
 *
 * Uses useNavigate, so it is only mounted when there are participants to show —
 * keeping the reader Router-independent for a bare recording.
 */
function ParticipantsChips({
  participants,
  contacts,
  colorByKey,
  onOpenPicker,
  onAssign,
  onUnassign,
}: {
  participants: ParticipantChip[]
  contacts: import('@/types/knowledge').Person[]
  /** speakerKey → color, so a chip shows the SAME swatch as its waveform bars. */
  colorByKey?: Map<string, string>
  onOpenPicker: () => void
  onAssign: (effectiveLabel: string, turnIndex: number, scope: AssignScope, payload: { contactId?: string; newName?: string }) => void
  onUnassign: (effectiveLabel: string, turnIndex: number) => void
}) {
  const navigate = useNavigate()
  return (
    <div>
      <p className="text-xs font-medium text-muted-foreground mb-1.5 flex items-center gap-1.5">
        <Users className="h-3.5 w-3.5" aria-hidden="true" />
        Speakers ({participants.length})
        <span className="font-normal text-muted-foreground/70">From transcripts</span>
      </p>
      <div className="flex flex-wrap gap-1.5">
        {participants.map((p) => {
          const turnHint = p.turnCount > 0 ? ` · ${p.turnCount} turn${p.turnCount === 1 ? '' : 's'}` : ''
          const swatch = colorByKey?.get(p.key)
          if (p.contactId) {
            // Resolved to a known person → link to their page, hover for details.
            return (
              <HoverCard key={p.key}>
                <HoverCardTrigger asChild>
                  <button
                    type="button"
                    onClick={() => navigate(`/person/${p.contactId}`)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-secondary text-secondary-foreground text-xs hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary/50"
                    title={`View ${p.name}${turnHint}`}
                  >
                    {swatch && <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: swatch }} aria-hidden="true" />}
                    {p.name}
                  </button>
                </HoverCardTrigger>
                <HoverCardContent align="start" className="w-64">
                  <PersonHoverCard id={p.contactId} name={p.name} />
                </HoverCardContent>
              </HoverCard>
            )
          }
          // Unresolved diarization label → assign/rename in place.
          return (
            <span
              key={p.key}
              className="inline-flex items-center gap-1 rounded-full bg-secondary/60 px-2 py-0.5 text-xs"
              title={`${p.name}${turnHint} — click to identify`}
            >
              {swatch && <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: swatch }} aria-hidden="true" />}
              <SpeakerAssignPopover
                label={p.effectiveLabel}
                turnIndex={p.firstTurnIndex}
                assignedContactId={undefined}
                assignedName={undefined}
                assignmentScope={undefined}
                contacts={contacts}
                onOpen={onOpenPicker}
                onAssign={(scope, payload) => onAssign(p.effectiveLabel, p.firstTurnIndex, scope, payload)}
                onUnassign={() => onUnassign(p.effectiveLabel, p.firstTurnIndex)}
                canSplitHere={false}
                hasSplitHere={false}
                onSplit={() => {}}
                onMergeSplit={() => {}}
                mergeSuspected={p.mergeSuspected}
              />
            </span>
          )
        })}
      </div>
    </div>
  )
}

/**
 * InvitedChips — the calendar-invited attendees (meeting.attendees). This is who
 * was INVITED, which is DIFFERENT from who spoke; the two lists are shown
 * separately. Attendees resolve to a contact where possible (deep-linkable), and
 * a "spoke" tag marks the invited people we can map to a transcript speaker.
 */
function InvitedChips({
  invited,
  resolveAttendee,
  spokeKey,
}: {
  invited: MeetingAttendee[]
  resolveAttendee: (a: MeetingAttendee) => import('@/types').Contact | undefined
  spokeKey: (a: MeetingAttendee, contactId?: string) => boolean
}) {
  const navigate = useNavigate()
  return (
    <div>
      <p className="text-xs font-medium text-muted-foreground mb-1.5 flex items-center gap-1.5">
        <Mail className="h-3.5 w-3.5" aria-hidden="true" />
        Invited ({invited.length})
        <span className="font-normal text-muted-foreground/70">From calendar</span>
      </p>
      {invited.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {invited.map((a, i) => {
            const contact = resolveAttendee(a)
            const label = a.name || a.email || 'Unknown'
            const spoke = spokeKey(a, contact?.id)
            const spokeTag = spoke ? (
              <span className="ml-1 rounded bg-primary/15 px-1 text-[10px] font-medium text-primary" title="Mapped to a transcript speaker">
                spoke
              </span>
            ) : null
            return contact ? (
              <button
                key={`inv-${i}`}
                type="button"
                onClick={() => navigate(`/person/${contact.id}`)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-secondary text-secondary-foreground text-xs hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary/50"
                title={`View ${label}`}
              >
                {label}
                {spokeTag}
              </button>
            ) : (
              <span
                key={`inv-${i}`}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-secondary text-secondary-foreground text-xs"
                title={label}
              >
                {label}
                {spokeTag}
              </span>
            )
          })}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground/70 italic">
          No invite list captured for this meeting.
        </p>
      )}
    </div>
  )
}

function VideoBackLink({ captureId }: { captureId: string }) {
  const navigate = useNavigate()
  return <Button variant="link" size="sm" className="px-0" onClick={() => navigate('/library', { state: { selectedId: captureId } })}>Back to video</Button>
}
