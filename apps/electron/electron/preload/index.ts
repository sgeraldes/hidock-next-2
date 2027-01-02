import type { TimingAssessment, TimingReviewAction, TimingSegment } from '../../src/shared/transcript-timing'
import type { RemoteAsrModel } from '../../src/shared/asr-models'
import type { RetranscribeResult } from '../../src/shared/retranscribe'
import type { RecordingRoutingCheck, RoutingDecision, RoutingPolicy, RoutingRetryReceipt, RoutingRule,
  RoutingSample } from '../../src/shared/transcription-routing'
import type { RendererDeletionFeature } from '../../src/shared/deletion-origin'
import type { RecordingAudioMetadata } from '../../src/shared/audio-header-metadata'
import type { DeviceAudioStartOptions, DeviceAudioDiagnosticsState, DeviceAudioTrackExport, DeviceRecordingCapabilities } from '../../src/shared/device-audio'
import type { DeviceRecordingMarkersAPI } from '../../src/shared/device-recording-markers'
import type { DeviceScratchAppend, DeviceScratchUploadDescriptor, DeviceScratchUploadResult, DeviceScratchWriteAssurance } from '../../src/shared/device-scratch-upload'
import type { DeviceRecordingRestoreAppend, DeviceRecordingRestoreAssurance, DeviceRecordingRestoreResult } from '../../src/shared/device-recording-restore'
import type { DeviceNativeRecordingStatus, NativeRecordingRequest, NativeRecordingDispatch } from '../../src/shared/device-native-recording'
import type { CustomRecordingProfile, CustomRecordingProfileResponse, CustomRecordingFormat, CustomRecordingFormatResponse, CustomMarkerRules, CustomMarkerRulesResponse } from '@hidock/jensen-protocol'
import type { FirmwareUpdatePreflight } from '@hidock/jensen-protocol'
import type { ReferenceLabelSet, ReferenceLabelItem, LabelItemArgs, SaveLabelArgs } from '../../src/shared/decision-labels'
import type { TranscriptVerdicts } from '../../src/shared/transcript-verdicts'
import type { EngineAvailability, TranscriptionAttemptView } from '../../src/shared/transcription-engines'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type {
  ConnectorSummary,
  ConnectorStatus,
  ExternalPerson,
  IngestionOutcome,
  SourceContainer,
} from '@hidock/connectors'
import type { DecisionConfig, ModelOption, PipelineSettingsState, SaveStepArgs, SaveStepResult } from '../../src/shared/pipeline-config'
/**
 * AI Brains renderer-facing types (H10). Mirror of the main-process contract in
 * `electron/main/services/brains/types.ts` + `ipc/brains-handlers.ts`, declared
 * inline here because the web/renderer tsconfig program only lists
 * `electron/preload/*` + `electron/main/types/*` — importing from
 * `main/services/brains` would either fall outside that file list or drag the
 * handler's Node-only transitive imports (fs/os) into the renderer build.
 * The handler's `BrainListItem` is kept structurally identical.
 */
export type BrainId =
  | 'gemini-api'
  | 'ollama'
  | 'model-host-embed'
  | 'model-host-generate'
  | 'local-onnx-embed'
  | 'claude-code'
  | 'codex'
  | 'gemini-cli'
  | 'kiro'
  | 'openai-compatible'
export type BrainCapability = 'generate' | 'chat' | 'analyzeAudio' | 'embed' | 'agentic'
export type BrainTask = 'transcribeAnalyze' | 'chat' | 'outputs' | 'handover' | 'embed' | 'suggestions' | 'summary' | 'graphExtract'
export interface BrainAuthStatus {
  configured: boolean
  method: 'api-key' | 'cli-login' | 'oauth' | 'none'
  detail?: string
}
export interface BrainListItem {
  id: BrainId
  label: string
  capabilities: BrainCapability[]
  enabled: boolean
  isDefault: boolean
  auth: BrainAuthStatus
  /** Resting after out-of-credit or out-of-quota until this time; absent when available. */
  unavailable?: { until: string; reason: string }
}

/**
 * Handover bundle types (H9). Mirror of the main-process contract in
 * `electron/main/services/handover-service.ts` + `ipc/handover-handlers.ts`,
 * declared inline for the same reason as the brains types above (the renderer
 * tsconfig program cannot import from `main/services`).
 */
export interface HandoverManifest {
  slug: string
  title: string
  generatedAt: string
  brain: { id: string; label: string } | null
  source: {
    actionableId: string | null
    knowledgeCaptureId: string | null
    meetingId: string | null
    recordingIds: string[]
  }
  files: string[]
}
export interface HandoverCreateBundleResult {
  created: boolean
  needsFolder?: boolean
  /** Opaque main-process registry id — the ONLY token runAgent accepts. */
  bundleId?: string
  bundleDir?: string
  handoverPath?: string
  targetDir?: string
  manifest?: HandoverManifest
}
export interface HandoverRunAgentResult {
  ok: boolean
  brainId: string | null
  brainLabel: string | null
  finalResponse: string | null
  runLogPath: string
  error?: string
}

/**
 * B-SET-004 / QAM-002: QA logging check via localStorage bridge.
 * Preload scripts run in context isolation, so they cannot access Zustand stores directly.
 * Instead, read from the persisted localStorage key that the UI store writes to.
 * Defined early so callIPC can use it for QA-MONITOR gating.
 */
let _qaLogsCache = false
let _qaLogsCacheTime = 0
const QA_CACHE_TTL = 5000

function isQaLogsEnabled(): boolean {
  const now = Date.now()
  if (now - _qaLogsCacheTime < QA_CACHE_TTL) return _qaLogsCache
  try {
    const stored = localStorage.getItem('hidock-ui-store')
    if (stored) {
      const { state } = JSON.parse(stored)
      _qaLogsCache = state?.qaLogsEnabled ?? false
    } else {
      _qaLogsCache = false
    }
  } catch {
    _qaLogsCache = false
  }
  _qaLogsCacheTime = now
  return _qaLogsCache
}

// --- IPC Logging Wrapper ---
const callIPC = async (channel: string, ...args: any[]) => {
  const isPolling = ['recordings:getTranscriptionStatus', 'db:get-recordings', 'knowledge:getAll', 'knowledge:getAllOwner'].includes(channel);

  try {
    const start = performance.now();
    const result = await ipcRenderer.invoke(channel, ...args);
    const duration = (performance.now() - start).toFixed(1);

    if (!isPolling && isQaLogsEnabled()) {
        console.log(`[QA-MONITOR][IPC] ${channel} (${duration}ms)`);
    }
    return result;
  } catch (error) {
    if (!isPolling && isQaLogsEnabled()) {
        console.error('[QA-MONITOR][IPC-ERR]', channel, error);
    }
    throw error;
  }
}

// Import types from api.ts for proper typing
import type {
  Result,
  RAGChatRequest,
  RAGChatResponse,
  RAGStatus,
  GetContactsRequest,
  GetContactsResponse,
  CreateContactRequest,
  UpdateContactRequest,
  GetProjectsRequest,
  GetProjectsResponse,
  CreateProjectRequest,
  UpdateProjectRequest,
  TagMeetingRequest,
  OutputTemplate,
  GenerateOutputRequest,
  GenerateOutputResponse,
  ArtifactsAPI
} from '../main/types/api'
import type { Contact, ContactWithMeetings, Project, ProjectWithMeetings } from '../main/types/database'
import type { MigrationAPI } from './migration-types'
import type {
  KnowledgeCapture,
  Actionable,
  Conversation,
  Message,
  Person
} from '../../src/types/knowledge'
import type { PipelineState } from '../main/types/device-pipeline'
import type { Note, NoteRelatedItem, NoteMeetingSuggestion } from '../../src/types/notes'
import type { PasteLibraryAPI } from '../../src/shared/paste-to-library'
import type { SpeakerEngineId, SpeakerSetup } from '../../src/types/speakers'
import type { VoiceBackfillMeasure, VoiceBackfillStatus } from '../../src/shared/voice-backfill-schedule'
import type {
  ModelHostControl,
  ModelHostControlReport,
  ModelHostSettingsPatch,
  ModelHostDiagnostics,
  ModelHostHealthReport,
  ModelHostSetupReport,
  ModelHostStatus,
  ModelHostStepAside,
} from '../../src/shared/model-host-status'
import type {
  DecisionView,
  QuestionCounts,
  VoiceConflictChoice,
  VoiceConflictView
} from '../../src/shared/identity-review'
import type { AudioCheckResult } from '../../src/types/audio'

/** A Context Graph node with its degree + click-through ids (mirrors the service DTO). */
interface ContextGraphNode {
  id: string
  type: string
  label: string
  degree: number
  contactId?: string
  meetingId?: string
  projectId?: string
}

/** A Context Graph payload: nodes + edges (+ the focused center, if any). */
interface ContextGraphData {
  center: string | null
  nodes: ContextGraphNode[]
  edges: Array<{ id: string; source: string; target: string; type: string; weight: number }>
}

/** A lens node: a graph node annotated with its stratum band + effective date. */
interface ContextLensNode extends ContextGraphNode {
  stratum: 'strategic' | 'operational' | 'people' | 'evidence'
  dateMs: number | null
}

/** Per-stratum totals-in-scope vs. shown after the lens node budget. */
interface ContextLensStratumCount {
  stratum: 'strategic' | 'operational' | 'people' | 'evidence'
  total: number
  shown: number
}

/** A stratified, time-aware lens payload. */
interface ContextLensData {
  center: string | null
  nodes: ContextLensNode[]
  edges: Array<{ id: string; source: string; target: string; type: string; weight: number }>
  referenceMs: number | null
  strata: ContextLensStratumCount[]
}

/** A one-line entity descriptor (lens center / provenance node). */
interface LensCenter {
  id: string
  type: string
  label: string
  contactId?: string
  meetingId?: string
  projectId?: string
}

type ProvenanceEntityDTO = LensCenter & { dateMs: number | null }

/** The evidence path + narrative behind a decision / risk / action. */
interface ProvenanceDTO {
  node: ProvenanceEntityDTO | null
  meetings: ProvenanceEntityDTO[]
  people: ProvenanceEntityDTO[]
  projects: ProvenanceEntityDTO[]
  actions: ProvenanceEntityDTO[]
  pathIds: string[]
  narrative: string
  dateMs: number | null
}

/** Rich detail for the node inspector — identity, contact facts, graph stats. */
interface NodeDetailDTO {
  node: LensCenter | null
  linked: boolean
  contactId: string | null
  pronouns: string | null
  role: string | null
  company: string | null
  email: string | null
  meetingCount: number
  firstSeenMs: number | null
  lastSeenMs: number | null
  peopleCount: number
  projectCount: number
  degree: number
  aliases: string[]
  narrative: string
}

/** Blast-radius preview for a two-node merge. */
interface MergePreviewDTO {
  a: { id: string; label: string; type: string; edges: number } | null
  b: { id: string; label: string; type: string; edges: number } | null
  shared: number
  resulting: number
  contactMerge: boolean
  contactImpact?: { keeper: number; loser: number }
  /** ADV32-2 (round-34) — the preview was refused (node/contact not visible). */
  blocked?: boolean
}

/** Project issue / risk / note (v29). */
interface ProjectNote {
  id: string
  project_id: string
  kind: 'issue' | 'risk' | 'note'
  content: string
  status: 'open' | 'resolved'
  created_at: string
  resolved_at: string | null
}

/** Actionable linked to a project (v29). */
interface ProjectActionable {
  id: string
  type: string
  title: string
  description: string | null
  sourceKnowledgeId: string
  status: string
  confidence: number | null
  createdAt: string
}

/** A keeper link that appeared after a merge — surfaced by unmerge for manual review (v30). */
interface OrphanLink {
  table: 'meeting_contacts' | 'transcript_speakers' | 'meeting_projects' | 'knowledge_projects'
  key: string
  label: string
  date: string | null
}

/** Result of an unmerge: restore counts + links the user must reassign by hand (v30). */
interface UnmergeResult {
  loserId: string
  loserName: string
  restored: {
    meetingLinks: number
    speakerLinks: number
    knowledgeLinks: number
    aliases: number
    fieldsRestored: number
    skipped: number
  }
  orphanedSinceMerge: OrphanLink[]
}

/** One merge-journal entry surfaced in an entity's "Merge history" (v30). */
interface MergeJournalEntry {
  id: string
  kind: 'contact' | 'project'
  keeperId: string
  loserId: string
  loserName: string
  createdAt: string
  undoneAt: string | null
  linkCount: number
}

/** Snapshot of the main-process transcription queue processor (dock reflects this). */
export interface TranscriptionQueueState {
  pauseReason?: 'no_gemini_key' | 'no_engine_available' | null
  /** For no_engine_available: each engine and why it cannot run. */
  pauseDetail?: string | null
  paused: boolean
  isProcessing: boolean
  processingId: string | null
  pendingCount: number
  processingCount: number
}

// Type definitions for the API
/** Result of a clipboard screenshot capture (mirrors main/services/clipboard-capture.ts). */
export interface ClipboardCaptureResult {
  ok: boolean
  reason?: 'no-image' | 'duplicate' | 'error'
  captureId?: string
  artifactId?: string
  title?: string
  sourceType?: 'image'
  deduped?: boolean
  error?: string
}

/** Truncated-download recovery counts (see electron/main/services/truncated-recovery.ts). */
export interface TruncatedRecoveryCounts {
  /** Recordings whose transcript runs past the end of their local file. */
  truncated: number
  /** The device holds a strictly larger copy. */
  recoverable: number
  /** The device holds a copy of the same size or smaller. */
  deviceNotLarger: number
  /** Not in the device's last file listing: the audio is gone. */
  notOnDevice: number
  /** Held back because the device is, or may be, still writing it. */
  heldBack: number
  /** False when no device listing has ever been stored. */
  deviceListKnown?: boolean
}

export interface SemanticIndexStatus {
  hostReady: boolean | null
  state: 'idle' | 'running' | 'pausing' | 'paused' | 'cancelling' | 'cancelled' | 'completed' | 'failed' | 'interrupted'
  runId?: string
  provider?: string
  spaceId?: string
  hostUrl?: string
  completedRecordings: number
  indexedChunks: number
  batches: number
  maxRecordings: number
  maxBatches: number
  error?: string
  activePartitionRows: number
  otherPartitionRows: number
}

/** Lines saved by the timing review, checked again. */
export interface TimingReviewSaved {
  fullText: string
  segments: TimingSegment[]
  wordCount: number
  integrity?: { status: 'ok' | 'suspect' | 'broken'; json: string }
}

export interface ElectronAPI {
  semanticIndex: {
    status: () => Promise<SemanticIndexStatus>
    start: (request: { maxRecordings: number; maxBatches: number }) => Promise<SemanticIndexStatus>
    pause: (request: { runId: string }) => Promise<SemanticIndexStatus>
    resume: (request: { runId: string }) => Promise<SemanticIndexStatus>
    cancel: (request: { runId: string }) => Promise<SemanticIndexStatus>
  }
  traces: { stats: () => Promise<Result<{ consumers: { chat: number; explore: number; brain: number }; dropped_events: number; write_errors: number; file_bytes: number; pending_erase: boolean }>> }

  /**
   * Features that are off for this whole run (disabled when the app started).
   * Their channels reject until the next launch, so the renderer does not call
   * them. Known from the first render: main passes it when it creates the window.
   */
  bootDisabledFeatures: string[]
  // App
  app: {
    restart: () => Promise<void>
    info: () => Promise<{
      version: string
      name: string
      isPackaged: boolean
      platform: string
    }>
    /**
     * Push the QA Logs toggle to the main process. Main has no localStorage and
     * no store access, so main-process QA logs (e.g. BootScheduler task timings)
     * depend on this push. Call on mount and on every toggle.
     */
    setQaLogsEnabled: (enabled: boolean) => Promise<{ success: boolean }>
  }

  // Config
  config: {
    get: () => Promise<any>
    set: (config: any) => Promise<any>
    updateSection: (section: string, values: any) => Promise<any>
    getValue: (key: string) => Promise<any>
    /** The shipped defaults (secrets redacted), for "Default:" and Reset. */
    getDefaults: () => Promise<Result<Record<string, Record<string, unknown>>>>
    listGeminiModels: () => Promise<any>
    checkSpeakerModelAccess: (token?: string) => Promise<any>
    openSpeakerModelAccess: () => Promise<any>
  }

  // Database - Meetings
  meetings: {
    getAll: (startDate?: string, endDate?: string) => Promise<any[]>
    getById: (id: string) => Promise<any>
    getByIds: (ids: string[]) => Promise<Record<string, any>>
    getDetails: (id: string) => Promise<any>
    update: (request: { id: string; subject?: string; start_time?: string; end_time?: string; location?: string | null; description?: string | null; organizer_name?: string | null; organizer_email?: string | null }) => Promise<Result<any>>
    addAttendee: (request: { meetingId: string; name?: string; email?: string }) => Promise<Result<Contact>>
    removeAttendee: (request: { meetingId: string; contactId: string }) => Promise<Result<void>>
  }

  // Contacts
  contacts: {
    getAll: (request?: GetContactsRequest) => Promise<Result<GetContactsResponse>>
    getById: (id: string) => Promise<Result<ContactWithMeetings>>
    create: (request: CreateContactRequest) => Promise<Result<Person>>
    update: (request: UpdateContactRequest) => Promise<Result<Contact>>
    delete: (id: string) => Promise<Result<void>>
    merge: (request: { keeperId: string; loserId: string }) => Promise<Result<Person>>
    unmerge: (journalId: string) => Promise<Result<UnmergeResult>>
    /** Atomic group Undo: unwinds all journals newest-first in ONE transaction — any rejection rolls back the whole group. */
    unmergeGroup: (journalIds: string[]) => Promise<Result<UnmergeResult[]>>
    /** GATED (assistant/hover/Today): excluded-recording-derived attendees suppressed. */
    getForMeeting: (meetingId: string) => Promise<Result<Contact[]>>
    /** OWNER-MANAGEMENT (existence-scoped): all participants of the owner's own meeting. */
    getForMeetingOwner: (meetingId: string) => Promise<Result<Contact[]>>
  }

  // Projects
  projects: {
    getAll: (request?: GetProjectsRequest & { status?: string }) => Promise<Result<GetProjectsResponse>>
    getById: (id: string) => Promise<Result<ProjectWithMeetings>>
    create: (request: CreateProjectRequest) => Promise<Result<Project>>
    update: (request: UpdateProjectRequest) => Promise<Result<Project>>
    delete: (id: string) => Promise<Result<void>>
    /** Dismiss an auto-discovered project: durable tombstone + delete (v41). */
    dismissDiscovered: (id: string) => Promise<Result<void>>
    tagMeeting: (request: TagMeetingRequest) => Promise<Result<void>>
    untagMeeting: (request: TagMeetingRequest) => Promise<Result<void>>
    getForMeeting: (meetingId: string) => Promise<Result<Project[]>>
    merge: (request: { keeperId: string; loserId: string }) => Promise<Result<Project>>
    unmerge: (journalId: string) => Promise<Result<UnmergeResult>>
    getForKnowledge: (knowledgeCaptureId: string) => Promise<Result<Project[]>>
    getNotes: (request: { projectId: string; kind?: 'issue' | 'risk' | 'note' }) => Promise<Result<ProjectNote[]>>
    addNote: (request: { projectId: string; kind: 'issue' | 'risk' | 'note'; content: string }) => Promise<Result<ProjectNote>>
    updateNote: (request: { id: string; content?: string; status?: 'open' | 'resolved' }) => Promise<Result<ProjectNote>>
    deleteNote: (request: { id: string }) => Promise<Result<void>>
    getActionables: (projectId: string) => Promise<Result<ProjectActionable[]>>
    openFolder: (projectId: string) => Promise<Result<void>>
  }

  // Database - Recordings
  pcRecorder: {
    start: () => Promise<string>
    append: (id: string, index: number, data: Uint8Array) => Promise<void>
    finish: (id: string) => Promise<{ success: boolean; error?: string }>
    resumeUnload: () => Promise<void>
    onStopRequested: (callback: () => void) => () => void
  }
  recordings: {
    getRoutingPolicy: () => Promise<Result<RoutingPolicy>>
    saveRoutingPolicy: (rules: RoutingRule[]) => Promise<Result<RoutingPolicy>>
    simulateRouting: (request: { rules: RoutingRule[]; sample: RoutingSample }) => Promise<Result<RoutingDecision>>
    checkRecordingRouting: (recordingId: string) => Promise<Result<RecordingRoutingCheck>>
    retryRecordingWithRouting: (request: { recordingId: string; requestId: string }) => Promise<Result<RoutingRetryReceipt>>
    getAll: () => Promise<any[]>
    // Soft-deleted (tombstoned) recordings feeding the Trash UI (spec-005/F17
    // T5). Renderer casts the rows to its DatabaseRecording shape (same as
    // getAll — the main-process Recording type isn't importable here).
    getTrash: () => Promise<any[]>
    getById: (id: string) => Promise<any>
    getForMeeting: (meetingId: string) => Promise<any[]>
    updateStatus: (id: string, status: string) => Promise<any>
    updateRecordingStatus: (id: string, status: string) => Promise<{ success: boolean; data?: any; error?: string }>
    updateTranscriptionStatus: (id: string, status: string) => Promise<{ success: boolean; data?: any; error?: string }>
    updateDuration: (id: string, durationSeconds: number) => Promise<{ success: boolean; error?: string }>
    backfillDurations: () => Promise<{
      success: boolean
      scanned?: number
      updated?: number
      /** Rows whose length was read from the audio file itself. */
      measured?: number
      /** Rows whose transcript runs past the end of the file on disk. */
      truncated?: number
      /** Automatic ratings reopened because the corrected length invalidated them. */
      rerateable?: number
      markedLowValue?: number
      markedByDuration?: number
      /** Transcripts checked for timing and text that cannot fit the audio. */
      integrityChecked?: number
      validityChecked?: number
      error?: string
    }>
    linkToMeeting: (recordingId: string, meetingId: string, confidence: number, method: string) => Promise<any>
    // Privacy source-deletion (v38)
    markPersonal: (id: string, personal: boolean) => Promise<{ success: boolean; personal?: boolean; error?: string }>
    deletionImpact: (id: string) => Promise<{
      success: boolean
      data?: {
        recordingId: string
        filename: string
        transcripts: number
        actionItems: number
        embeddings: number
        captures: number
        artifacts: number
        meetingLinks: number
        hasAudioFile: boolean
        // spec-006/F17 T6 D5/F-INFO-6
        onDevice: boolean
        deviceFilename: string | null
        // spec-006/F17 T6 D5/AR3-8 — number = point-in-time estimate; null =
        // the graph dry-run explicitly failed (UNKNOWN, never omitted).
        graphEstimate: number | null
      }
      error?: string
    }>
    // spec-006/F17 T6 AR3-3(c): the 3rd argument is the explicit
    // skipGraphCleanup escape hatch — omit it (2-arg call) for the normal
    // path; only pass it after an honest graphUnavailable failure and an
    // explicit second user action.
    queueDeviceDelete: (args: { deviceFilename: string; journalId: string }) => Promise<{ success: boolean; deletedNow?: boolean; queued?: boolean; error?: string }>
    // requestedBy (v74): the feature that asked, recorded with the deletion.
    deleteCascade: (id: string, hard: boolean, opts: { requestedBy: RendererDeletionFeature; skipGraphCleanup?: boolean }) => Promise<{
      success: boolean
      mode?: 'soft' | 'hard'
      removed?: {
        transcripts: number
        embeddings: number
        captures: number
        actionItems: number
        artifacts: number
        speakerBindings: number
        candidates: number
        meetingLinksRemoved: number
        // spec-006/F17 T6 D1/D5 — actual (not estimated) graph cleanup counts.
        markersRemoved: number
        edgesRemoved: number
        edgeSourceRowsRemoved: number
        meetingNodesRemoved: number
        orphanNodesRemoved: number
      }
      filesRemoved?: { audio: boolean; wikiPages: number; artifactBlobs: number }
      // spec-006/F17 T6 AR3-2 — post-commit file-cleanup partial-result contract.
      allFilesRemoved?: boolean
      pendingFileKinds?: string[]
      // ADV49-1 (round 51) — the failed file-cleanup targets could not be durably
      // journaled, so they will NOT be auto-retried; the toast reports an honest
      // unrecoverable failure instead of promising a retry.
      cleanupUnrecoverable?: boolean
      // spec-006/F17 T6 AR3-3(c)
      graphCleanupSkipped?: boolean
      journalId?: string
      error?: string
      // spec-006/F17 T6 AR3-1/AR3-3 — set when the failure specifically means
      // "the graph cleanup seam is unavailable"; the caller offers the
      // skipGraphCleanup escape hatch only then, never automatically.
      graphUnavailable?: boolean
    }>
    restore: (id: string) => Promise<{ success: boolean }>
    // spec-006/F17 T6 AR3-6(b) — immediate single-recording device reconciliation.
    // CX-T6-1 (fix round): deviceFilename is the fallback reconciliation key
    // for the offline device cache when the id no longer resolves — i.e. the
    // permanent flow, where the hard cascade already deleted the row before
    // the device delete confirmed.
    markNotOnDevice: (id: string, deviceFilename?: string) => Promise<{ success: boolean; error?: string }>
    // spec-006/F17 T6 AR3-2 — bounded, non-fatal pending-file-cleanup retry sweep.
    retryPendingCleanups: () => Promise<{
      success: boolean
      attempted?: number
      cleared?: number
      // OP-LOW-2 (fix round): journal ids the sweep fully cleared, so callers
      // can distinguish "swept clean" from "not swept at all".
      clearedJournalIds?: string[]
      stillPending?: Record<string, string[]>
      error?: string
    }>
    // F16/spec-003: manual per-row value-rating override (validated, capture-scoped).
    setValueRating: (
      id: string,
      rating: 'valuable' | 'archived' | 'low-value' | 'garbage' | 'unrated'
    ) => Promise<{ success: boolean; rating?: string; error?: string }>
    // Recording-Meeting linking dialog methods
    getCandidates: (recordingId: string) => Promise<{ success: boolean; data: any[]; error?: string }>
    getMeetingsNearDate: (date: string) => Promise<{ success: boolean; data: any[]; error?: string }>
    selectMeeting: (recordingId: string, meetingId: string | null) => Promise<{ success: boolean; error?: string }>
    // Live-recording pre-assignment (attribution set IN ADVANCE, keyed by device filename)
    preassign: (filename: string, meetingId: string | null) => Promise<{ success: boolean; error?: string }>
    getPreassignment: (filename: string) => Promise<{ success: boolean; data: { filename: string; meeting_id: string | null; created_at?: string } | null; error?: string }>
    clearPreassignment: (filename: string) => Promise<{ success: boolean; error?: string }>
    // External file import
    addExternal: () => Promise<{ success: boolean; recording?: any; error?: string }>
    addExternalByPath: (filePath: string) => Promise<{ success: boolean; recording?: any; error?: string }>
    // Non-destructive session splitting. The source is moved to Trash only after
    // both lossless child files and both child rows have been created.
    detectSplitPoints: (recordingId: string) => Promise<{
      success: boolean
      suggestions?: Array<{
        timeSec: number
        confidence: number
        reason: 'silence' | 'transcript-gap' | 'silence-and-transcript-gap'
        silenceStartSec?: number
        silenceEndSec?: number
        gapSeconds: number
      }>
      error?: string
    }>
    split: (recordingId: string, splitTimeSec: number) => Promise<{
      success: boolean
      result?: {
        originalRecordingId: string
        children: Array<{
          id: string
          filename: string
          filePath: string
          durationSeconds: number
          dateRecorded: string
        }>
      }
      error?: string
    }>
    // Transcription
    transcribe: (recordingId: string) => Promise<void>
    addToQueue: (recordingId: string, priority?: boolean) => Promise<string | false | { success: false; error: string }>
    reprocessWith: (recordingId: string, provider: 'gemini' | 'local-asr' | 'vibevoice' | 'muse-voice' | 'mai-transcribe-2') => Promise<{ success: boolean; queueItemId?: string; error?: string }>
    reDiarize: (recordingId: string) => Promise<{ success: boolean; queueItemId?: string; cleared?: { clearedLabelBindings: number; clearedMentions: number; clearedMarkers: number }; error?: string }>
    repairContradictedLinks: (dryRun?: boolean) => Promise<{ success: boolean; cleared?: Array<{ recordingId: string; filename: string; meetingId: string; correlationMethod: string | null; correlationConfidence: number | null }>; error?: string }>
    // Meeting-timeline data (v39): windowed sentiment + action/decision markers.
    getTimelineAnalysis: (recordingId: string) => Promise<{
      sentimentSegments: Array<{ startSec: number; endSec: number; score: number }>
      eventMarkers: Array<{ id: string; kind: 'action' | 'decision' | 'note'; atSec: number; label: string; refId: string }>
      /** Persisted per-component completion, reconciled to the current transcript content. */
      analysisStatus?: { sentimentAnalyzed: boolean; markersAnalyzed: boolean }
    }>
    analyzeTimeline: (recordingId: string) => Promise<{
      sentimentSegments: Array<{ startSec: number; endSec: number; score: number }>
      eventMarkers: Array<{ id: string; kind: 'action' | 'decision' | 'note'; atSec: number; label: string; refId: string }>
      /** Persisted per-component completion, reconciled to the current transcript content. */
      analysisStatus?: { sentimentAnalyzed: boolean; markersAnalyzed: boolean }
      /** Present when part of the analysis failed — structured kind for retry policy. */
      analysisError?: {
        kind: 'auth' | 'quota' | 'rate-limit' | 'network' | 'invalid-input' | 'unknown'
        retryAfterMs?: number
        message?: string
      }
    }>
    processQueue: () => Promise<boolean>
    getTranscriptionStatus: () => Promise<{ isProcessing: boolean; pendingCount: number; processingCount: number }>
    getTranscriptionQueue: (actionableOnly?: boolean) => Promise<any[]>
    resumeTranscription: (recordingId: string) => Promise<{ success: boolean; error?: string }>
    restartLocalStage: (recordingId: string) => Promise<{ success: boolean; error?: string }>
    cancelTranscription: (recordingId: string) => Promise<{ success: boolean }>
    cancelAllTranscriptions: () => Promise<{ success: boolean; count: number }>
    updateQueueItem: (id: string, status: string, errorMessage?: string) => Promise<boolean>
    // Queue-level control (main-process queue processor). Pause stops dequeuing
    // new items (an in-flight item finishes); reorder applies a prioritize (up) /
    // deprioritize (down) intent. All return the fresh queue state.
    pauseTranscriptionQueue: () => Promise<TranscriptionQueueState>
    resumeTranscriptionQueue: () => Promise<TranscriptionQueueState>
    reorderTranscription: (recordingId: string, direction: 'up' | 'down') => Promise<TranscriptionQueueState>
    getTranscriptionQueueState: () => Promise<TranscriptionQueueState>
    /** The engine chain from Settings and whether each engine could run now. */
    getTranscriptionEngineAvailability: () => Promise<EngineAvailability[]>
    /** Every engine attempt of one recording, oldest first. */
    getTranscriptionAttempts: (recordingId: string) => Promise<TranscriptionAttemptView[]>
    listInterruptedRemoteJobs: () => Promise<Result<import('../../src/shared/remote-recovery').InterruptedRemoteJob[]>>
    recoverInterruptedRemoteJob: (input: { recordingId: string; jobId: string; expectedRevision: number }) =>
      Promise<Result<import('../../src/shared/remote-recovery').RemoteRecoveryReceipt>>
    recoverCompletedRemoteJob: (input: { recordingId: string; jobId: string; expectedRevision: number }) =>
      Promise<Result<import('../../src/shared/remote-recovery').CompletedRemoteRecoveryReceipt>>
    /** Import a receipt for one authenticated, already-completed remote ASR job. This call never creates a job. */
    importCompletedRemoteJobReceipt: (receipt: {
      localRecordingId: string
      expectedRemoteRecordingId: string
      base: string
      jobId: string
      idempotencyKey: string
      sourceAudioHash: string
      sourceTrackId: string
      sourceChannelIndex: 1
      transformVersion: 'channel-pcm16-16k-v1'
    } | { kind: 'original-stereo-v1'; localRecordingId: string; expectedRemoteRecordingId: string; base: string;
      jobId: string; sourceAudioHash: string; sourceBytes: number; model: string; language: string
    }) => Promise<{ success: boolean; recordingId?: string; hostJobId?: string; audioHash?: string; bytes?: number; error?: string }>
  }

  // Database - Transcripts
  transcripts: {
    /** Owner timeline evidence, including held transcripts. Anonymous voices only. */
    getDiarizedSegments: (request: { recordingId: string }) => Promise<Result<Array<{
      recording_id: string; run_id: string; segment_index: number; start: number; end: number; voice_label: string
    }>>>
    getByRecordingId: (recordingId: string) => Promise<any>
    getByRecordingIds: (recordingIds: string[]) => Promise<Record<string, any>>
    /**
     * ADV13 owner-management accessor — returns the transcript for an EXISTING
     * recording even when it is soft-deleted / personal / value-excluded (owner
     * viewing their OWN content), null for a hard-purged / nonexistent id. Use
     * ONLY in owner-management UI (Library, SourceReader detail); assistant /
     * discovery surfaces must use the gated getByRecordingId(s).
     */
    getByRecordingIdOwner: (recordingId: string) => Promise<any>
    getByRecordingIdsOwner: (recordingIds: string[]) => Promise<Record<string, any>>
    getVerdicts: (request: { recordingIds: string[] }) => Promise<Record<string, TranscriptVerdicts>>
    /** Manual path to green: accept a flagged transcript as it is, or undo that. */
    setIntegrityAccepted: (request: { recordingId: string; accepted: boolean }) => Promise<Result<{ accepted: boolean }>>
    /** Automatic path to green: queue new transcriptions; each is checked when stored. */
    retranscribeMany: (request: { recordingIds: string[] }) => Promise<Result<RetranscribeResult>>
    search: (query: string) => Promise<any[]>
    getRecurringTopics: () => Promise<Array<{ topic: string; recordingCount: number }>>
    assignSpeaker: (request: { recordingId: string; speakerLabel: string; contactId?: string; newName?: string }) => Promise<Result<Contact>>
    getSpeakerMap: (request: { recordingId: string }) => Promise<Result<Array<{ speaker_label: string; contact_id: string; name: string }>>>
    unassignSpeaker: (request: { recordingId: string; speakerLabel: string }) => Promise<Result<void>>
    getTiming: (request: { recordingId: string }) => Promise<Result<TimingAssessment>>
    reviewTiming: (request: {
      recordingId: string; fingerprint: string; action: TimingReviewAction
      findingId?: string; indices?: number[]; range?: { from: number; to: number }; runId?: string
      /** fix_times: send this stretch of audio to the model host's Parakeet first. */
      useHost?: boolean
    }) => Promise<Result<TimingReviewSaved>>
    /** Sends only that section's audio to the transcription provider; the reader asks first. */
    retranscribeSection: (request: { recordingId: string; fingerprint: string; findingId: string }) => Promise<Result<TimingReviewSaved>>
    updateContent: (request: {
      recordingId: string
      expectedFullText: string
      expectedSegments?: unknown[] | null
      segments: Array<{ speaker?: string; start: number; end?: number; text: string }>
    }) => Promise<Result<{
      fullText: string
      segments: Array<{ speaker?: string; start: number; end?: number; text: string }>
      wordCount: number
      indexedChunks: number
      ragStatus: 'indexed' | 'pending'
      ragError?: string
      integrity?: { status: 'ok' | 'suspect' | 'broken'; json: string }
    }>>
    reindex: (request: { recordingId: string }) => Promise<Result<{ indexedChunks: number }>>
    updateExtractedItem: (request: { recordingId: string; kind: 'action' | 'decision'; index: number; content: string }) => Promise<Result<{ kind: 'action' | 'decision'; index: number; content: string }>>
    /** Write the missing summary, title and meeting choice now (the owner's button). */
    retrySummary: (request: { recordingId: string }) => Promise<Result<{ written: boolean }>>
    getProcessingRuns: (request: { recordingId: string }) => Promise<Result<Array<{
      id: string
      recording_id: string
      transcript_id: string | null
      stage: 'metadata' | 'schedule-match' | 'vad' | 'diarization' | 'transcription' | 'summary' | 'title' | 'meeting-resolution' | 'speaker-identity' | 'voice-id' | 'persistence' | 'actionable-detection' | 'timeline-analysis' | 'org-reconciliation' | 'graph-sync' | 'wiki-export' | 'rag-indexing'
      provider: string
      tool: string | null
      model: string | null
      version: string | null
      execution: 'local' | 'cloud' | 'provider-managed' | null
      status: 'pending' | 'running' | 'completed' | 'degraded' | 'failed' | 'cancelled'
      started_at: string
      completed_at: string | null
      duration_ms: number | null
      usage_json: string | null
      quality_status: string | null
      quality_json: string | null
      estimated_cost_amount: number | null
      estimated_cost_currency: string | null
      cost_method: string | null
    }>>>
  }

  // Old-transcript triage + text reformat (Library "Upgrade Transcripts")
  transcriptUpgrade: {
    scan: (req?: { threshold?: number }) => Promise<Result<any>>
    run: (req?: { threshold?: number }) => Promise<Result<any>>
    getStatus: (req?: { threshold?: number }) => Promise<Result<any>>
    getRecommended: () => Promise<Result<string[]>>
  }

  // Speaker self-identification (bind "Speaker N" to a self-stated name)
  selfId: {
    scan: () => Promise<Result<any>>
    runForRecording: (request: { recordingId: string; force?: boolean }) => Promise<Result<any>>
    inferSpeakers: (request: { recordingId: string }) => Promise<Result<{ proposed: number; bound: number; skipped: boolean }>>
    backfill: () => Promise<Result<any>>
    getStatus: () => Promise<Result<any>>
    getMergeSuspected: () => Promise<Result<Array<{ label: string; names: string[] }>>>
  }

  // Per-turn speaker overrides + speaker splits (v37): fix a single turn, or
  // fork a merged diarization label into an independently-assignable half.
  turnSpeakers: {
    getOverrides: (request: { recordingId: string }) => Promise<Result<Array<{ turn_index: number; contact_id: string; name: string }>>>
    setOverride: (request: { recordingId: string; turnIndex: number; contactId?: string; newName?: string }) => Promise<Result<Contact>>
    clearOverride: (request: { recordingId: string; turnIndex: number }) => Promise<Result<void>>
    getSplits: (request: { recordingId: string }) => Promise<Result<Array<{ base_label: string; from_turn_index: number; derived_label: string }>>>
    split: (request: { recordingId: string; baseLabel: string; fromTurnIndex: number }) => Promise<Result<{ derivedLabel: string }>>
    mergeSplit: (request: { recordingId: string; baseLabel: string; fromTurnIndex: number }) => Promise<Result<void>>
    assignFromHere: (request: { recordingId: string; baseLabel: string; fromTurnIndex: number; contactId?: string; newName?: string }) => Promise<Result<{ derivedLabel: string; contact: Contact }>>
    getMergeHints: (request: { recordingId: string }) => Promise<Result<Array<{ label: string; names: string[] }>>>
  }

  // Today briefing (single round-trip payload for the Today page)
  briefing: {
    get: () => Promise<{ success: boolean; data?: any; error?: string }>
  }

  // Today's git commits (CODE moments for the Today agenda) — read-only.
  commits: {
    today: (repoPaths?: string[]) => Promise<{
      success: boolean
      commits: Array<{
        repo: string
        repoPath: string
        branch: string
        hash: string
        shortHash: string
        subject: string
        authoredAt: string
      }>
      error?: string
    }>
  }

  // Database - Queue
  queue: {
    getItems: (status?: string) => Promise<any[]>
  }

  /**
   * Hand-written notes. Create, edit and search need nothing but this machine;
   * analyze/related/meetingSuggestions return an error result when there is no
   * AI provider, and the editor carries on without them.
   */
  notes: {
    create: (request?: { content?: string; live?: boolean }) => Promise<{ success: boolean; note?: Note; error?: string }>
    list: (request?: { limit?: number; offset?: number; search?: string }) => Promise<{ success: boolean; notes?: Note[]; error?: string }>
    get: (request: { id: string }) => Promise<{ success: boolean; note?: Note; error?: string }>
    update: (request: {
      id: string
      content?: string
      title?: string | null
      category?: string | null
      tags?: string[]
      meetingId?: string | null
      recordingId?: string | null
      linkSource?: 'live' | 'user' | 'suggested' | null
    }) => Promise<{ success: boolean; note?: Note; error?: string }>
    delete: (request: { id: string; onlyIfEmpty?: boolean }) => Promise<{ success: boolean }>
    analyze: (request: { id: string; force?: boolean }) => Promise<{ success: boolean; note?: Note; error?: string }>
    related: (request: { id: string }) => Promise<{ success: boolean; items?: NoteRelatedItem[]; error?: string }>
    meetingSuggestions: (request: { id: string }) => Promise<{ success: boolean; suggestions?: NoteMeetingSuggestion[]; error?: string }>
  }

  /**
   * The HiDock Model Host: the machine with the GPU, lending its diarization
   * worker over the LAN. Only Settings talks to it; the decision to use it or
   * to diarize here is made in the main process.
   */
  modelHost: {
    manage: (request?: ModelHostSettingsPatch | { action: ModelHostControl }) =>
      Promise<{ success: boolean; error?: string; report?: ModelHostControlReport }>
    grantHfAccess: () => Promise<{ success: boolean; error?: string; setup?: ModelHostSetupReport }>
    generationProfiles: () => Promise<import('../../src/shared/generation-profiles').GenerationProfilesState>
    setGenerationProfile: (request: { task: import('../../src/shared/generation-profiles').GenerationTask;
      binding: import('../../src/shared/generation-profiles').GenerationBinding | null }) => Promise<{ success: boolean }>
    prepareRole: (request: { role: 'semantic' | 'realtime' | 'generation' }) => Promise<{ success: boolean; error?: string }>
    prepareAsr: (request: { model: RemoteAsrModel }) => Promise<{ success: boolean; error?: string }>
    testAudio: (draft?: { provider: string }) => Promise<{ success: boolean; error?: string; route?: { provider: string; model: string; execution: string; host?: string; lastValidatedDevice?: string } }>
    telemetry: () => Promise<import('../../src/shared/pipeline-telemetry').PipelineTelemetry>
    /** Ask an address now. GPU and acceleration are absent until this machine is paired. */
    check: (request: { url: string }) => Promise<{
      success: boolean
      error?: string
      health?: ModelHostHealthReport
    }>
    /** The saved host's state, for the status line in Settings (describeModelHost words it). */
    status: () => Promise<{ success: boolean; status: ModelHostStatus }>
    /** An empty code pairs while the host's automatic pairing is open. */
    pair: (request: { url: string; code: string }) => Promise<{
      success: boolean
      error?: string
      setup?: ModelHostSetupReport
      /** Paired, but the host did not get the token or the step-aside choice. */
      warning?: string
    }>
    /** The host's logs and whether torch sees CUDA, over the paired connection. */
    testGeneration: (task: import('../../src/shared/generation-profiles').GenerationTask) =>
      Promise<{ model: string; durationMs: number }>
    testStereo: () => Promise<{ success: boolean; error?: string }>
    diagnostics: () => Promise<{ success: boolean; error?: string; diagnostics?: ModelHostDiagnostics }>
    /** Reinstall the CUDA build of torch on the host; it tests the model again after. */
    repair: () => Promise<{ success: boolean; error?: string; setup?: ModelHostSetupReport }>
    /** Send the host a Model Host installer; it installs it by itself. */
    update: () => Promise<{ success: boolean; error?: string }>
    /**
     * Clef or Clef-Flash on the host, with Jev's /v1/systemone body and answer. 503 with
     * `decide` while the model downloads to the host.
     */
    decide: (request: {
      model: 'clef' | 'clef-flash'
      state: string | Record<string, unknown> | unknown[]
      questions: Record<string, { type: 'noul' | 'choice' | 'score'; instructions?: unknown; criteria?: unknown }>
    }) => Promise<{
      success: boolean
      response?: { model: string; answers: Record<string, unknown>; usage: { input_tokens: number; output_tokens: number } }
      error?: string
      status?: number
      decide?: Record<string, unknown>
    }>
    /** The one setting for the gamestation; sent to the host when it answers. */
    setStepAside: (request: { value: ModelHostStepAside }) => Promise<{ success: boolean; sent?: boolean; error?: string }>
    forget: () => Promise<{ success: boolean; revoked?: boolean }>
  }

  /** Voice recognition engine per hardware: detect, recommend, save the choice. */
  speakers: {
    getSetup: (request?: { refresh?: boolean }) => Promise<Result<SpeakerSetup>>
    applySetup: (request: { engine: SpeakerEngineId; fingerprint: string; confirmOff?: boolean }) => Promise<Result<SpeakerSetup>>
    /** "Decide later": keep the setup closed on this hardware. */
    dismissSetup: () => Promise<Result<null>>
  }

  /** Voice evidence for older recordings (Settings > Speakers & voices). Progress arrives as voice-backfill:progress. */
  voiceBackfill: {
    getStatus: () => Promise<Result<VoiceBackfillStatus>>
    /** Runs the next recording now, whatever the window says, and times it. */
    measureOne: () => Promise<Result<VoiceBackfillMeasure>>
  }

  // Knowledge Captures
  knowledge: {
    getAll: (options?: { limit?: number; offset?: number; status?: string }) => Promise<KnowledgeCapture[]>
    // ROUND-15 RESIDUAL — owner-management accessor (existence-scoped). ONLY the
    // owner Library (useUnifiedRecordings) may call this; assistant/discovery
    // surfaces use the gated getAll.
    getAllOwner: (options?: { limit?: number; offset?: number; status?: string }) => Promise<KnowledgeCapture[]>
    getById: (id: string) => Promise<KnowledgeCapture | null>
    getByIds: (ids: string[]) => Promise<KnowledgeCapture[]> // B-CHAT-004
    update: (id: string, updates: Partial<KnowledgeCapture>) => Promise<{ success: boolean; error?: string }>
    setProjects: (request: { knowledgeCaptureId: string; projectIds: string[] }) => Promise<Result<void>>
  }

  // Action items (first-class action_items table)
  actionItems: {
    setAssignee: (request: { actionItemId: string; contactId: string | null }) => Promise<Result<any>>
    getForRecording: (recordingId: string) => Promise<Result<{ actionItems: any[]; decisions: any[] }>>
    update: (request: {
      actionItemId: string
      content?: string
      status?: 'pending' | 'in_progress' | 'completed' | 'cancelled'
      dueDate?: string | null
      priority?: 'low' | 'medium' | 'high' | 'urgent'
    }) => Promise<Result<any>>
  }

  // Decisions (first-class decisions table)
  decisions: {
    update: (request: { decisionId: string; content?: string; context?: string | null }) => Promise<Result<any>>
  }

  // Actionables
  actionables: {
    getAll: (options?: { status?: string }) => Promise<Actionable[]>
    getByMeeting: (meetingId: string) => Promise<Actionable[]>
    updateStatus: (id: string, status: string) => Promise<{ success: boolean; error?: string }>
    generateOutput: (actionableId: string) => Promise<{ success: boolean; error?: string; data?: any }>
  }

  // Assistant
  assistant: {
    getConversations: () => Promise<Conversation[]>
    createConversation: (title?: string) => Promise<Conversation>
    deleteConversation: (id: string) => Promise<{ success: boolean; error?: string }>
    getMessages: (conversationId: string) => Promise<Message[]>
    addMessage: (conversationId: string, role: 'user' | 'assistant', content: string, sources?: string, generationId?: string) => Promise<Message>
    /** ADV20-1 (round-21) — persist a main-owned non-RAG notice by fixed code (no free text). */
    addNotice: (conversationId: string, code: string) => Promise<Message>
    updateConversationTitle: (conversationId: string, title: string) => Promise<{ success: boolean; error?: string }>
    addContext: (conversationId: string, knowledgeCaptureId: string) => Promise<{ success: boolean; error?: string }>
    /** REPLACE the conversation's pins with this single capture ("Ask about this source" flow). */
    setContext: (conversationId: string, knowledgeCaptureId: string) => Promise<{ success: boolean; error?: string }>
    removeContext: (conversationId: string, knowledgeCaptureId: string) => Promise<{ success: boolean; error?: string }>
    getContext: (conversationId: string) => Promise<string[]>
  }

  // Chat
  chat: {
    getHistory: (limit?: number) => Promise<any[]>
    /**
     * ADV22-2 (round-23) — USER-ONLY. Assistant messages are created exclusively via
     * the main-owned assistant.addMessage(generationId) path (main owns the content).
     * This legacy write door accepts ONLY role='user'.
     */
    addMessage: (role: 'user', content: string, sources?: string) => Promise<any>
    clearHistory: () => Promise<boolean>
  }

  // Calendar
  calendar: {
    /**
     * `trigger` tells main whether a human asked for this. 'manual' gets a short
     * bounded wait and may come back `queued: true` during startup; 'mount' (the
     * default) is an app-initiated startup sync and waits for the boot tasks.
     */
    sync: (trigger?: 'manual' | 'mount') => Promise<any>
    clearAndSync: () => Promise<any>
    getLastSync: () => Promise<string | null>
    setUrl: (url: string) => Promise<any>
    toggleAutoSync: (enabled: boolean) => Promise<any>
    setInterval: (minutes: number) => Promise<any>
    getSettings: () => Promise<any>
  }

  // Storage
  storage: {
    getInfo: () => Promise<any>
    getUsage?: () => Promise<{ success: boolean; data?: import('../../src/types').StorageLocationUsage[]; error?: string }>
    recordingsOverLimit?: () => Promise<{ success: boolean; data?: boolean; error?: string }>
    planMove?: (folder: 'recordings' | 'transcripts' | 'captures' | 'data', to: string) => Promise<{ success: boolean; data?: import('../../src/types').StorageMovePlan; error?: string }>
    moveFolder?: (folder: 'recordings' | 'transcripts' | 'captures', to: string, expected: { files: number; bytes: number }) => Promise<{ success: boolean; data?: { copiedFiles: number; copiedBytes: number; cancelled: boolean }; error?: string }>
    switchFolder?: (folder: 'recordings' | 'transcripts' | 'captures', to: string) => Promise<{ success: boolean; error?: string }>
    cancelMove?: () => Promise<{ success: boolean; data?: boolean }>
    onMoveProgress?: (cb: (p: { folder: string; copiedFiles: number; totalFiles: number; copiedBytes: number; totalBytes: number }) => void) => () => void
    openFolder: (folder: 'recordings' | 'transcripts' | 'captures' | 'data') => Promise<boolean>
    selectFolder?: (currentPath?: string) => Promise<{ success: boolean; data?: string | null; error?: string }>
    openFile: (filePath: string) => Promise<{ success: boolean; error?: string }>
    revealInFolder: (filePath: string) => Promise<{ success: boolean; error?: string }>
    readRecording: (filePath: string) => Promise<{ success: boolean; data?: string; error?: string }>
    getAudioMetadata: (recordingId: string) => Promise<{ success: boolean; data?: RecordingAudioMetadata; error?: string }>
    deleteRecording: (filePath: string) => Promise<boolean>
    saveRecording: (filename: string, data: number[], recordingDateIso?: string) => Promise<string>
  }

  // Waveform peak cache (disk-backed) — compute peaks once, load instantly thereafter
  waveform: {
    getCache: (recordingId: string, fileSize?: number, requestId?: string) => Promise<{
      version: number
      recordingId: string
      peaks: number[]
      channels?: number[][]
      sampleCount: number
      duration: number
      fileSize: number
      sourceFingerprint?: string
      createdAt: string
      /** Drawn from the loudness envelope; the player replaces it with the decoded one. */
      coarse?: boolean
    } | null>
    setCache: (recordingId: string, peaks: number[], duration?: number, fileSize?: number, channels?: number[][]) => Promise<boolean>
    cancelGeneration: (requestId: string) => Promise<boolean>
    clearCache: (recordingId: string) => Promise<boolean>
  }

  // Synced files - tracking which device files have been downloaded
  syncedFiles: {
    isFileSynced: (originalFilename: string) => Promise<boolean>
    getSyncedFile: (originalFilename: string) => Promise<{
      id: string
      original_filename: string
      local_filename: string
      file_path: string
      file_size?: number
      synced_at: string
    } | undefined>
    getAll: () => Promise<Array<{
      id: string
      original_filename: string
      local_filename: string
      file_path: string
      file_size?: number
      synced_at: string
    }>>
    add: (originalFilename: string, localFilename: string, filePath: string, fileSize?: number) => Promise<string>
    remove: (originalFilename: string) => Promise<boolean>
    getFilenames: () => Promise<string[]>
  }

  // Outputs - document generation
  outputs: {
    getTemplates: () => Promise<Result<OutputTemplate[]>>
    generate: (request: GenerateOutputRequest) => Promise<Result<GenerateOutputResponse>>
    getByActionableId: (actionableId: string) => Promise<Result<GenerateOutputResponse | null>>
    copyToClipboard: (content: string) => Promise<Result<void>>
    saveToFile: (content: string, suggestedName?: string) => Promise<Result<string>>
    openInFolder: (filePath: string) => Promise<Result<void>>
    launchClaudeCode: (args: {
      filePath?: string
      content?: string
      templateId?: string
      actionableId?: string
      cwd?: string
    }) => Promise<Result<{ launched: boolean; needsFolder?: boolean; cwd?: string }>>
  }

  // RAG Chatbot (extended with Result pattern)
  rag: {
    status: () => Promise<Result<RAGStatus>>
    chat: (request: RAGChatRequest) => Promise<Result<RAGChatResponse>>
    /**
     * ADV22-1 (round-23) — CONTENT-FREE. Returns ONLY the generationId + a non-content
     * error string; NEVER the answer text or source excerpts. Obtain the displayable
     * answer solely via assistant.addMessage(generationId).
     */
    chatLegacy: (sessionId: string, message: string, meetingFilter?: string) => Promise<{
      /** ADV19-4 — pass back to assistant.addMessage to release the sanitized answer. */
      generationId?: string
      /** Non-content status/error message for a failed generation. */
      error?: string
    }>
    summarizeMeeting: (meetingId: string) => Promise<Result<string>>
    findActionItems: (meetingId?: string) => Promise<Result<string>>
    cancel: (sessionId: string) => Promise<Result<boolean>> // B-CHAT-005
    removeLastMessages: (sessionId: string, count: number) => Promise<Result<number>>
    clearSession: (sessionId: string) => Promise<Result<void>>
    stats: () => Promise<{
      documentCount: number
      meetingCount: number
      sessionCount: number
    }>
    search: (query: string, limit?: number) => Promise<Array<{
      content: string
      meetingId?: string
      subject?: string
      score: number
    }>>
    /**
     * One page of indexed chunks. Paged on purpose: the whole index is 237k+
     * chunks with their text, which is neither renderable nor cheap to
     * serialize. `total` is the eligible chunk count; `offset`/`limit` are the
     * ones actually served after main clamps them (limit caps at 500).
     */
    getChunks: (offset?: number, limit?: number) => Promise<{
      total: number
      offset: number
      limit: number
      /** Corpus revision; a change between pages means the index moved. */
      revision: number
      chunks: Array<{
        id: string
        content: string
        meetingId?: string
        recordingId?: string
        chunkIndex: number
        subject?: string
        timestamp?: string
        embeddingDimensions: number
      }>
    }>
    globalSearch: (query: string, limit?: number) => Promise<Result<{
      knowledge: any[]
      people: any[]
      projects: any[]
    }>>
  }

  // Download Service - Centralized background download manager
  downloadService: {
    getState: () => Promise<{
      queue: Array<{
        id: string
        filename: string
        fileSize: number
        progress: number
        // 'cancelling' is a transient state emitted while an in-flight USB transfer is
        // being aborted; it settles to 'cancelled'. See DownloadService (Phase-1 cancel).
        status: 'pending' | 'downloading' | 'cancelling' | 'completed' | 'failed' | 'cancelled'
        error?: string
        cancelReason?: 'user' | 'interrupted'
        /** Reloaded at boot: written by an earlier app session. */
        fromPreviousSession?: boolean
      }>
      session: {
        id: string
        totalFiles: number
        completedFiles: number
        failedFiles: number
        status: 'active' | 'completed' | 'cancelled' | 'failed'
      } | null
      isProcessing: boolean
      isPaused: boolean
    }>
    isFileSynced: (filename: string) => Promise<{ synced: boolean; reason: string }>
    getFilesToSync: (files: Array<{ filename: string; size: number; duration: number; dateCreated: Date }>) => Promise<Array<{ filename: string; size: number; duration: number; dateCreated: Date; skipReason?: string }>>
    getPurgedFilenames: () => Promise<string[]>
    /** Counts for recordings whose local file is shorter than their transcript. */
    truncatedRecoveryPlan: () => Promise<TruncatedRecoveryCounts>
    /** Queue a complete copy of every truncated recording the device still holds larger. */
    recoverTruncated: () => Promise<TruncatedRecoveryCounts & {
      queued: string[]
      skipped: Array<{ filename: string; skip: 'already-synced' | 'already-queued' | 'user-cancelled'; reason: string }>
    }>
    queueDownloads: (files: Array<{ filename: string; size: number; dateCreated?: string }>) => Promise<{
      queued: string[]
      skipped: Array<{
        filename: string
        skip: 'already-synced' | 'already-queued' | 'user-cancelled'
        reason: string
      }>
    }>
    startSession: (files: Array<{ filename: string; size: number; dateCreated?: string }>) => Promise<{
      id: string
      totalFiles: number
      completedFiles: number
      failedFiles: number
      status: 'active' | 'completed' | 'cancelled' | 'failed'
    }>
    processDownload: (filename: string, data: number[] | Uint8Array) => Promise<{ success: boolean; filePath?: string; error?: string }>
    updateProgress: (filename: string, bytesReceived: number) => Promise<void>
    /** False when the item was already settled (cancelled, or a stall the reconnect retries). */
    markFailed: (filename: string, error: string) => Promise<boolean>
    clearCompleted: () => Promise<void>
    dismiss: (filename: string) => Promise<boolean>
    cancel: (filename: string) => Promise<{ success: boolean; error?: string }>
    cancelAll: () => Promise<void>
    /** Pause starting new downloads (the in-flight one finishes); resume restarts the drain. */
    pause: () => Promise<void>
    resume: () => Promise<void>
    retryFailed: (deviceConnected?: boolean, interruptedOnly?: boolean) => Promise<{ count: number; error?: string }>
    getStats: () => Promise<{ totalSynced: number; pendingInQueue: number; failedInQueue: number }>
    checkStalled: () => Promise<number>
    cancelActive: (reason?: string) => Promise<number>
    notifyCompletion: (stats: { completed: number; failed: number; aborted: boolean }) => Promise<unknown>
    onStateUpdate: (callback: (state: any) => void) => () => void
  }

  // Device Cache - Caches device file listings for offline access
  deviceCache: {
    getAll: () => Promise<any[]>
    saveAll: (files: any[]) => Promise<void>
    clear: () => Promise<void>
  }

  // Quality Assessment API
  quality: {
    get: (recordingId: string) => Promise<any>
    repairContext: (recordingId: string) => Promise<any>
    confirmParticipation: (recordingId: string, count: number) => Promise<any>
    repairAdvice: (recordingId: string, requestId: string) => Promise<any>
    repairSample: (recordingId: string, sampleId: string, fingerprint: string) => Promise<any>
    confirmRepairSample: (recordingId: string, sampleId: string, fingerprint: string, role: 'owner' | 'other' | 'overlap' | 'unsure') => Promise<any>
    set: (recordingId: string, quality: 'high' | 'medium' | 'low', reason?: string, assessedBy?: string) => Promise<any>
    autoAssess: (recordingId: string) => Promise<any>
    getByQuality: (quality: 'high' | 'medium' | 'low') => Promise<any>
    batchAutoAssess: (recordingIds: string[]) => Promise<any>
    assessUnassessed: () => Promise<any>
  }

  // Storage Policy API
  storagePolicy: {
    getByTier: (tier: 'hot' | 'warm' | 'cold' | 'archive') => Promise<any>
    getCleanupSuggestions: (minAgeOverride?: Partial<Record<'hot' | 'warm' | 'cold' | 'archive', number>>) => Promise<any>
    getCleanupSuggestionsForTier: (tier: 'hot' | 'warm' | 'cold' | 'archive', minAgeDays?: number) => Promise<any>
    executeCleanup: (recordingIds: string[], archive?: boolean) => Promise<any>
    getStats: () => Promise<any>
    initializeUntiered: () => Promise<any>
    assignTier: (recordingId: string, quality: 'high' | 'medium' | 'low') => Promise<any>
  }

  // Audio checks: silent / noise only / too short, and where the sound is.
  audio: {
    checkRecording: (recordingId: string) => Promise<Result<AudioCheckResult>>
    getCheck: (recordingId: string) => Promise<Result<AudioCheckResult | null>>
    /** Starts the pass over the library; the result arrives as the audio:profiles-updated event. */
    checkLibrary: () => Promise<Result<{ started: boolean }>>
  }

  // Library maintenance: the Settings maintenance card.
  maintenance: {
    recheckWarnings: () => Promise<Result<{ changed: number; evaluated: number }>>
    relinkMeetings: () => Promise<
      Result<{
        unlinkedBefore: number
        unlinkedAfter: number
        linked: number
        meetingsSynced: number
        historyFrom: string | null
        accounts: number
        errors: string[]
      }>
    >
    redrawWaveforms: () => Promise<Result<{ total: number; drawn: number; keptExact: number; noEnvelope: number }>>
    /** Rescan with Jev, every recording: marks the stored evaluations outdated before the value backfill runs. */
    markEvaluationsOutdated: () => Promise<Result<{ marked: number }>>
    /** Ask Jev which meeting each recording is and link the clear answers (dryRun: only list them). */
    matchMeetings: (options?: { dryRun?: boolean }) => Promise<
      Result<{
        checked: number
        asked: number
        reused: number
        linked: number
        relinked: number
        noMatch: number
        skipped: number
        failed: number
        stoppedOnAuth: boolean
      }>
    >
  }

  // Data Integrity Service - Health checks and repairs
  integrity: {
    runScan: () => Promise<{
      scanStarted: string
      scanCompleted: string
      totalIssues: number
      issuesByType: Record<string, number>
      issuesBySeverity: Record<string, number>
      issues: Array<{
        id: string
        type: string
        severity: 'low' | 'medium' | 'high'
        description: string
        filePath?: string
        filename?: string
        recordingId?: string
        suggestedAction: string
        autoRepairable: boolean
        details?: Record<string, unknown>
      }>
      autoRepairableCount: number
    }>
    getReport: () => Promise<any>
    repairIssue: (issueId: string) => Promise<{
      issueId: string
      success: boolean
      action: string
      error?: string
    }>
    repairAll: () => Promise<Array<{
      issueId: string
      success: boolean
      action: string
      error?: string
    }>>
    runStartupChecks: () => Promise<{ issuesFound: number; issuesFixed: number }>
    cleanupWronglyNamed: () => Promise<{
      deletedFiles: string[]
      keptFiles: string[]
      clearedDbRecords: number
    }>
    purgeMissingFiles: () => Promise<{
      totalRecords: number
      deleted: number
      kept: number
      deletedFiles: string[]
    }>
    onProgress: (callback: (progress: { message: string; progress: number }) => void) => () => void
  }

  // Artifacts - entity-type foundation (C0): import files as captures
  artifacts: ArtifactsAPI
  pasteLibrary: PasteLibraryAPI

  // Clipboard screenshot capture — paste-to-add + optional auto-watch
  clipboardCapture: {
    captureImage: () => Promise<ClipboardCaptureResult>
    setAutoWatch: (enabled: boolean) => Promise<{ active: boolean }>
    isWatchActive: () => Promise<{ active: boolean }>
    /** Resolve a pasted/dropped File to its absolute path (Electron 39 webUtils). */
    getPathForFile: (file: File) => string
  }

  // Connectors (Layer 2) — Settings → Connectors UI bridge
  connectors: {
    list: () => Promise<ConnectorSummary[]>
    get: (id: string) => Promise<ConnectorSummary>
    configure: (id: string, values: Record<string, string | number | boolean>) => Promise<ConnectorSummary>
    connect: (id: string, authMode?: 'auth-code' | 'device-code') => Promise<ConnectorSummary>
    disconnect: (id: string) => Promise<ConnectorSummary>
    // Multi-instance: add / remove / rename accounts of a connector type.
    addInstance: (type: string, label?: string) => Promise<ConnectorSummary>
    removeInstance: (id: string) => Promise<ConnectorSummary[]>
    setInstanceLabel: (id: string, label: string) => Promise<ConnectorSummary>
    listContainers: (id: string) => Promise<SourceContainer[]>
    setSourceEnabled: (id: string, containerId: string, enabled: boolean) => Promise<ConnectorSummary>
    sync: (id: string, containerId?: string) => Promise<IngestionOutcome>
    searchPeople: (query: string) => Promise<ExternalPerson[]>
    onStatusChanged: (callback: (payload: { id: string; status: ConnectorStatus }) => void) => () => void
  }

  // AI Brains (H10) — pluggable AI provider settings surface. Reads the brain
  // registry (labels, capabilities, live auth status) and persists user choices
  // into config.brains + the encrypted per-brain credential store.
  brains: {
    list: () => Promise<BrainListItem[]>
    setEnabled: (args: { id: BrainId; enabled: boolean }) => Promise<{ success: boolean }>
    setDefault: (args: { id: BrainId }) => Promise<{ success: boolean }>
    setTaskRouting: (args: { task: BrainTask; id: BrainId | null }) => Promise<{ success: boolean }>
    getRouting: () => Promise<Partial<Record<BrainTask, BrainId>>>
    setCredential: (args: { id: BrainId; field: string; value: string | null }) => Promise<{ success: boolean }>
    // The local OpenAI-compatible server: address, models, and whether a key is stored (never the key).
    getOpenAiCompatible: () => Promise<{ baseUrl: string; model: string; embeddingModel: string; hasKey: boolean }>
    setOpenAiCompatible: (args: { baseUrl: string; model: string; embeddingModel: string }) => Promise<{ success: boolean; error?: string }>
  }

  // Pipeline (phase 3a) — the owner's choice of harness, model and effort for each text step.
  pipeline: {
    getLabelSet: () => Promise<ReferenceLabelSet>
    getLabelItem: (args: LabelItemArgs) => Promise<ReferenceLabelItem | null>
    saveLabel: (args: SaveLabelArgs) => Promise<void>
    clearLabel: (args: LabelItemArgs) => Promise<void>
    getState: () => Promise<PipelineSettingsState>
    saveStep: (args: SaveStepArgs) => Promise<SaveStepResult>
    saveDecisions: (args: DecisionConfig) => Promise<SaveStepResult>
    listModels: (args: { harness: string }) => Promise<ModelOption[]>
  }

  // Handover (H9) — write a handover BUNDLE into a target repo and optionally run
  // it in-app through an agentic brain (Claude Code / Codex / Gemini CLI).
  handover: {
    createBundle: (args: {
      content: string
      actionableId?: string
      knowledgeCaptureId?: string
      meetingId?: string
      recordingId?: string
      targetDir?: string
      brain?: { id: string; label: string } | null
    }) => Promise<Result<HandoverCreateBundleResult>>
    runAgent: (args: {
      /** Opaque id from createBundle — paths are never passed back for execution. */
      bundleId: string
      brainId?: string
    }) => Promise<Result<HandoverRunAgentResult>>
  }

  // Value-classification backfill (F16/spec-003) — resumable, user-triggered
  // ONLY from the Settings card; never auto-started (see value-backfill.ts).
  valueBackfill: {
    start: (order?: 'newest' | 'oldest') => Promise<{ success: boolean; started?: boolean; reason?: string; error?: string }>
    cancel: () => Promise<{ success: boolean; cancelled?: boolean; error?: string }>
    getStatus: () => Promise<{
      success: boolean
      data?: { running: boolean; total: number; done: number; marked: number; failed: number; remaining: number }
      error?: string
    }>
    onProgress: (
      callback: (progress: { processed: number; total: number; marked: number; failed: number }) => void
    ) => () => void
    onComplete: (
      callback: (result: {
        processed: number
        total: number
        marked: number
        failed: number
        cancelled: boolean
        /** 'auth': the classifier rejected the key; the run stopped at the first item. */
        stopped?: 'auth'
      }) => void
    ) => () => void
  }

  // Migration - Database schema migration to V11 (Knowledge Captures)
  migration: MigrationAPI


  // Jensen Device API — IPC bridge to main-process JensenDevice singleton
  jensen: {
    // Core
    connect: () => Promise<boolean>
    tryConnect: () => Promise<boolean>
    disconnect: () => Promise<void>
    reset: () => Promise<boolean>
    isConnected: () => Promise<boolean>
    getModel: () => Promise<string | null>
    isP1Device: () => Promise<boolean>
    // Device info & settings
    getDeviceInfo: () => Promise<any>
    getTime: () => Promise<{ time: string } | null>
    getCardInfo: () => Promise<any>
    getFileCount: () => Promise<{ count: number } | null>
    getSettings: () => Promise<any>
    setTime: () => Promise<any>
    setAutoRecord: (enabled: boolean) => Promise<any>
    // File operations
    listFiles: () => Promise<any[] | null>
    listFilesDetailed: () => Promise<import('@hidock/jensen-protocol').FileListingResult>
    listFilesPage: (firstIndex: number, count: number) => Promise<import('@hidock/jensen-protocol').FileListingPageResult>
    readFilePrefix: (filename: string, count: number) => Promise<Uint8Array>
    readFileRange: (filename: string, offset: number, count: number) => Promise<Uint8Array>
    startFileSystem: () => Promise<import('../../src/shared/device-file-system').DeviceFileSystemStatus>
    mountDeviceDrive: () => Promise<{ mounted: boolean; drive: string | null; readOnly: true; windowsFileLimitBytes: number | null }>
    unmountDeviceDrive: () => Promise<{ mounted: boolean; drive: string | null; readOnly: true; windowsFileLimitBytes: number | null }>
    getDeviceDriveStatus: () => Promise<{ mounted: boolean; drive: string | null; readOnly: true; windowsFileLimitBytes: number | null }>
    stopFileSystem: () => Promise<import('../../src/shared/device-file-system').DeviceFileSystemStatus>
    getFileSystemStatus: () => Promise<import('../../src/shared/device-file-system').DeviceFileSystemStatus>
    getFileSystemDiagnostics: () => Promise<Array<{ method: string; pathKind: 'root' | 'capability' | 'other'; status: number }>>
    getRecordingBackupPreflight: () => Promise<import('../../src/shared/device-recording-backup-preflight').DeviceRecordingBackupPreflightSummary>
    getProtocolDiagnostics: () => Promise<import('@hidock/jensen-protocol').ProtocolDiagnostics>
    getValidationMemory: () => Promise<{ main: { rss: number; heapTotal: number; heapUsed: number; external: number; arrayBuffers?: number }; processes: Array<{ pid: number; type: string; workingSetKB: number; privateKB: number }> } | null>
    getNativeMicPcmVadObservation: () => Promise<import('@hidock/jensen-protocol').NativeMicPcmVadObservation | null>
    getFirmwareConsoleStatus: (request: import('@hidock/jensen-protocol').FirmwareConsoleRequest) => Promise<import('@hidock/jensen-protocol').FirmwareConsoleStatus | null>
    beginOwnedScratchUpload: (descriptor: DeviceScratchUploadDescriptor, assurance: DeviceScratchWriteAssurance) => Promise<DeviceScratchUploadResult>
    appendOwnedScratchUpload: (id: string, request: DeviceScratchAppend, assurance: DeviceScratchWriteAssurance) => Promise<DeviceScratchUploadResult>
    commitOwnedScratchUpload: (id: string, assurance: DeviceScratchWriteAssurance) => Promise<DeviceScratchUploadResult>
    abortOwnedScratchUpload: (id: string, assurance: DeviceScratchWriteAssurance) => Promise<DeviceScratchUploadResult>
    getOwnedScratchUploadStatus: (id: string) => Promise<DeviceScratchUploadResult>
    beginOwnedRecordingRestore: (recordingId: string, assurance: DeviceRecordingRestoreAssurance) => Promise<DeviceRecordingRestoreResult>
    appendOwnedRecordingRestore: (id: string, request: DeviceRecordingRestoreAppend, assurance: DeviceRecordingRestoreAssurance) => Promise<DeviceRecordingRestoreResult>
    verifyOwnedRecordingRestoreStep: (id: string, assurance: DeviceRecordingRestoreAssurance) => Promise<DeviceRecordingRestoreResult>
    recoverOwnedRecordingRestoreStep: (id: string, assurance: DeviceRecordingRestoreAssurance) => Promise<DeviceRecordingRestoreResult>
    abortOwnedRecordingRestore: (id: string, assurance: DeviceRecordingRestoreAssurance) => Promise<DeviceRecordingRestoreResult>
    getOwnedRecordingRestoreStatus: (id: string) => Promise<DeviceRecordingRestoreResult>
    verifyOwnedRecordingRestoreReadback: (id: string) => Promise<DeviceRecordingRestoreResult>
    downloadResumableToLibrary: (filename: string, fileSize: number) => Promise<{ success: boolean; filePath?: string; error?: string }>
    downloadFile: (filename: string, fileSize: number) => Promise<boolean | null>
    downloadToLibrary: (filename: string, fileSize: number) => Promise<{ success: boolean; filePath?: string; error?: string }>
    cancelDownload: () => Promise<void>
    deleteFile: (filename: string) => Promise<any>
    formatCard: () => Promise<any>
    // Realtime
    getRealtimeSettings: () => Promise<any>
    startRealtime: (options?: DeviceAudioStartOptions) => Promise<any>
    getAudioDiagnostics: () => Promise<DeviceAudioDiagnosticsState>
    getLiveAudioStatus: () => Promise<import('../../src/shared/live-audio-status').LiveAudioStatus>
    onAudioDiagnostics: (callback: (state: DeviceAudioDiagnosticsState) => void) => () => void
    getRecordingCapabilities: () => Promise<DeviceRecordingCapabilities>
    getFirmwareUpdatePreflight: () => Promise<Omit<FirmwareUpdatePreflight, 'serialNumber'> | null>
    prepareFirmwareInstall: (target?: 'hardened' | 'stock-forward') => Promise<unknown>
    getFirmwareInstallAttempts: () => Promise<unknown>
    executeFirmwareInstall: (id: string, sha256: string) => Promise<unknown>
    observeFirmwareInstall: (id: string) => Promise<unknown>
    getNativeRecordingStatus: () => Promise<DeviceNativeRecordingStatus>
    startNativeVerificationRecording: (request: NativeRecordingRequest) => Promise<NativeRecordingDispatch>
    protectNativeVerificationRecording: (expectedRecording: string) => Promise<{ manualOnly: true }>
    addNativeMarker: (request: NativeRecordingRequest) => Promise<NativeRecordingDispatch>
    toggleNativeRecording: (request: NativeRecordingRequest) => Promise<NativeRecordingDispatch>
    getRecordingProfile: () => Promise<{ status: 'unsupported'; reason: string }>
    getCustomRecordingProfile: () => Promise<CustomRecordingProfileResponse | null>
    getCustomRecordingFormat: () => Promise<CustomRecordingFormatResponse | null>
    setCustomRecordingFormat: (format: CustomRecordingFormat) => Promise<{ result: 'success' | 'failed'; persistence: 'unverified' } | null>
    getCustomMarkerRules: () => Promise<CustomMarkerRulesResponse | null>
    setCustomMarkerRules: (rules: CustomMarkerRules) => Promise<{ result: 'success' | 'failed'; persistence: 'unverified' } | null>
    setCustomRecordingProfile: (profile: CustomRecordingProfile) => Promise<{ result: 'success' | 'failed'; persistence: 'unverified' } | null>
    setRecordingProfile: (profileId: string) => Promise<{ status: 'unsupported'; reason: string }>
    pauseRealtime: () => Promise<any>
    stopRealtime: () => Promise<any>
    getRealtimeData: (offset: number) => Promise<any>
    /** Two independent mono PCM16LE lanes (neutral ids) from each accepted CMD34 packet, owning renderer only. */
    onRealtimeChannels: (callback: (data: import('@hidock/jensen-protocol').RealtimeChannelsTap & { sessionId: string | null; receivedAtMs: number }) => void) => () => void
    /** The realtime stream was saved as a recording, or saving it failed. */
    onRealtimeRecording: (callback: (data: { status: 'saved'; filename: string; seconds: number } | { status: 'error'; message: string; filename?: string }) => void) => () => void
    onLiveTranscriptionStatus: (callback: (data: { status: string; channel?: 0 | 1 }) => void) => () => void
    onLiveTranscriptionInterim: (
      callback: (data: { text: string; speaker: 'you' | 'them' | 'speaker-1' | 'speaker-2' | 'speaker'; channel?: 0 | 1 | null }) => void
    ) => () => void
    onLiveTranscriptionFinal: (
      callback: (data: { text: string; speaker: 'you' | 'them' | 'speaker-1' | 'speaker-2' | 'speaker'; channel?: 0 | 1 | null }) => void
    ) => () => void
    onLiveTranscriptionError: (callback: (data: { error: string; channel?: 0 | 1 }) => void) => () => void
    /**
     * Fires once per session when the microphone channel is measured.
     * `micChannel` is null when the two channels were too close to separate.
     */
    onLiveTranscriptionChannels: (
      callback: (data: { micChannel: 0 | 1 | null; left: number; right: number }) => void
    ) => () => void
    // Battery & Bluetooth
    getBatteryStatus: () => Promise<any>
    startBluetoothScan: (duration?: number) => Promise<any>
    stopBluetoothScan: () => Promise<any>
    getBluetoothStatus: () => Promise<any>
    // Push event subscriptions
    getState: () => Promise<{ connected: boolean; model: string | null; serialNumber: string | null; versionCode: string | null; versionNumber: number | null; recording: string | null; listBusy?: boolean }>
    onStateChanged: (callback: (state: { connected: boolean; model: string | null; serialNumber: string | null; versionCode: string | null; versionNumber: number | null }) => void) => () => void
    onConnect: (callback: () => void) => () => void
    onDisconnect: (callback: () => void) => () => void
    onRecoveryExhausted: (callback: () => void) => () => void
    onDownloadProgress: (callback: (data: { filename: string; bytesReceived: number; totalBytes: number }) => void) => () => void
    onDownloadChunk: (callback: (data: { filename: string; data: Uint8Array }) => void) => () => void
    onScanProgress: (callback: (data: { current: number; total: number }) => void) => () => void
    onRecordingChanged: (callback: (data: { recording: string | null }) => void) => () => void
  }

  // Device Pipeline API (Slice 4) — INERT main→renderer state projection.
  deviceRecordingMarkers: DeviceRecordingMarkersAPI
  deviceAudio: { exportTracks: (recordingId: string) => Promise<DeviceAudioTrackExport> }

  // Device Pipeline API (Slice 4) — INERT main→renderer state projection.
  // Built + unit-tested but NOT consumed by any page yet; cutover is a later slice.
  devicePipeline: {
    getState: () => Promise<PipelineState>
    getFiles: () => Promise<any[]>
    connect: () => Promise<boolean>
    disconnect: () => Promise<void>
    sync: () => Promise<void>
    cancel: () => Promise<void>
    deleteFile: (filename: string) => Promise<{ result: string } | null>
    format: () => Promise<{ result: string } | null>
    onState: (callback: (state: PipelineState) => void) => () => void
    onFiles: (callback: (files: any[]) => void) => () => void
  }

  // Knowledge Graph API
  graph: {
    stats: () => Promise<{ success: boolean; data?: { nodes: number; edges: number; nodesByType: Record<string, number> }; error?: string }>
    ingestAll: () => Promise<{ success: boolean; data?: { ingested: number; skipped: number; errors: Array<{ transcriptId: string; error: string }> }; error?: string }>
    ingestRecording: (recordingId: string) => Promise<
      | { success: true; data: { ingested: number; skipped: number; missing: number } }
      | { success: false; error: string }
    >
    ingestFolder: (folderPath: string) => Promise<{ success: boolean; data?: { ingested: number; skipped: number; errors: Array<{ transcriptId: string; error: string }> }; error?: string }>
    topAttendees: (name: string) => Promise<{ success: boolean; data?: Array<{ person: string; personId: string; meetings: number }>; error?: string }>
    topSkill: (skill: string) => Promise<{ success: boolean; data?: Array<{ person: string; personId: string; weight: number }>; error?: string }>
    personProfile: (name: string) => Promise<{ success: boolean; data?: { personId: string; personLabel: string; meetings: any[]; skills: any[]; actionItems: any[] } | undefined; error?: string }>
    meetingGraph: (meetingId: string) => Promise<{ success: boolean; data?: { meeting: any; nodes: any[]; edges: any[] }; error?: string }>
    // listNodes REMOVED (ADV33-1, round 35) — dead IPC that returned raw GraphNodes leaking suppressed contactId.
    // resolvePerson REMOVED (ADV34-2, round 36) — dead IPC that returned a raw unfiltered Contact leaking excluded-recording-backed identity.
  }

  // Context Graph — interactive visualization + neighborhood retrieval
  contextGraph: {
    getGraph: (limit?: number) => Promise<{ success: boolean; data?: ContextGraphData; error?: string }>
    getNeighborhood: (
      entityId: string,
      hops?: number
    ) => Promise<{ success: boolean; data?: ContextGraphData; error?: string }>
    search: (query: string) => Promise<{ success: boolean; data?: ContextGraphNode[]; error?: string }>
    rekey: () => Promise<{
      success: boolean
      data?: { rekeyed: number; merged: number; skipped: number }
      error?: string
    }>
    prune: () => Promise<{
      success: boolean
      data?: { removedNodes: number; removedEdges: number }
      error?: string
    }>
    getLens: (
      centerId: string | null,
      hops?: number,
      windowDays?: number | null,
      cap?: number
    ) => Promise<{ success: boolean; data?: ContextLensData; error?: string }>
    defaultCenter: (
      ownerContactId?: string | null
    ) => Promise<{ success: boolean; data?: LensCenter | null; error?: string }>
    provenance: (
      entityId: string
    ) => Promise<{ success: boolean; data?: ProvenanceDTO; error?: string }>
    nodeDetail: (
      entityId: string
    ) => Promise<{ success: boolean; data?: NodeDetailDTO; error?: string }>
    rename: (
      entityId: string,
      newLabel: string
    ) => Promise<{
      success: boolean
      data?: { outcome: 'noop' | 'renamed' | 'merged'; scope: 'contact' | 'graph'; nodeId: string | null }
      error?: string
    }>
    convertToContact: (
      entityId: string,
      opts?: { role?: string | null; company?: string | null; email?: string | null }
    ) => Promise<{
      success: boolean
      data?: { contactId: string; outcome: 'linked' | 'merged'; nodeId: string; reusedExisting?: boolean }
      error?: string
    }>
    linkContact: (
      entityId: string,
      contactId: string
    ) => Promise<{
      success: boolean
      data?: { contactId: string; outcome: 'linked' | 'merged'; nodeId: string; reusedExisting?: boolean }
      error?: string
    }>
    setPronouns: (
      entityId: string,
      pronouns: string
    ) => Promise<{ success: boolean; data?: boolean; error?: string }>
    mergePreview: (
      keeperId: string,
      loserId: string
    ) => Promise<{ success: boolean; data?: MergePreviewDTO; error?: string }>
    mergeNodes: (
      keeperId: string,
      loserId: string
    ) => Promise<{
      success: boolean
      data?: { keeperId: string; movedEdges: number; path: 'contact' | 'graph' }
      error?: string
    }>
    deleteNode: (
      entityId: string
    ) => Promise<{ success: boolean; data?: { removed: boolean; removedEdges: number }; error?: string }>
  }

  // Identity suggestions (Round 4a) — the resolver's 0.5–0.8 review queue
  identity: {
    getSuggestions: (
      status?: 'pending' | 'accepted' | 'rejected'
    ) => Promise<{ success: boolean; data?: any[]; error?: string }>
    acceptSuggestion: (
      id: string
    ) => Promise<{
      success: boolean
      data?: { id: string; status: string; mergeJournalId?: string | null; supersededCount?: number }
      error?: string
    }>
    rejectSuggestion: (id: string) => Promise<{ success: boolean; data?: any; error?: string }>
    supersedeOrphaned: (
      kind?: 'person' | 'project'
    ) => Promise<{ success: boolean; data?: { superseded: number }; error?: string }>
    discoverContacts: () => Promise<{
      success: boolean
      data?: { candidatePairs: number; suggestionsCreated: number; autoMergeable: number }
      error?: string
    }>
    discoverProjects: () => Promise<{
      success: boolean
      data?: { candidatePairs: number; suggestionsCreated: number; autoMergeable: number }
      error?: string
    }>
    getMergeJournal: (
      request: { kind: 'contact' | 'project'; keeperId: string }
    ) => Promise<Result<MergeJournalEntry[]>>
    getMergeImpact: (
      request: { kind: 'contact' | 'project'; keeperId: string; loserId: string }
    ) => Promise<Result<{ keeper: number; loser: number }>>
    getMentionSnippets: (
      name: string,
      limit?: number
    ) => Promise<{
      success: boolean
      data?: {
        snippets: Array<{ recordingId: string; title: string; date: string | null; snippet: string }>
        recordingIds: string[]
      }
      error?: string
    }>
    getPersonContext: (
      idOrName: string
    ) => Promise<{
      success: boolean
      data?: { people: string[]; topics: string[] }
      error?: string
    }>
    getAliases: (
      contactId: string
    ) => Promise<{
      success: boolean
      data?: Array<{
        alias: string
        source: 'merge' | 'speaker_assign' | 'manual' | 'inferred' | 'rejected' | null
        confidence: number | null
        created_at: string
      }>
      error?: string
    }>
    getAmbiguousBuckets: () => Promise<{
      success: boolean
      data?: Array<{
        contactId: string
        name: string
        candidates: Array<{ id: string; name: string }>
        recordingCount: number
        resolvedCount: number
        pendingCount: number
      }>
      error?: string
    }>
    getBucketResolution: (
      contactId: string
    ) => Promise<{
      success: boolean
      data?: {
        contactId: string
        name: string
        candidates: Array<{ id: string; name: string }>
        recordings: Array<{
          recordingId: string
          title: string
          date: string | null
          meetingId: string | null
          meetingLinked: boolean
          meetingHasCalendarAttendees: boolean
          bestGuessId: string | null
          bestGuessName: string | null
          method: 'voice-presence' | 'attendee-email' | 'speaker-map' | 'attendee-context' | 'owner-presence' | 'unclear'
          signal: string
          resolvedContactId: string | null
          resolvedMethod: string | null
          resolved: boolean
        }>
      } | null
      error?: string
    }>
    resolveMention: (request: {
      recordingId: string
      sourceName: string
      contactId: string | null
      method?: string
    }) => Promise<{ success: boolean; data?: { ok: true }; error?: string }>
    autoSplitBuckets: () => Promise<{
      success: boolean
      data?: { buckets: number; resolved: number }
      error?: string
    }>
    // People shows what is left and how the app decided (spec 2026-10-03, Phase 4)
    listDecisions: (request?: { limit?: number; includeUndone?: boolean }) => Promise<Result<DecisionView[]>>
    undoDecision: (id: string) => Promise<Result<{ restored: boolean }>>
    listVoiceConflicts: () => Promise<Result<VoiceConflictView[]>>
    resolveVoiceConflict: (
      id: string,
      choice: VoiceConflictChoice
    ) => Promise<Result<{ status: 'accepted' | 'rejected' }>>
    getQuestionCounts: () => Promise<Result<QuestionCounts>>
  }

  // Domain Events - Event-driven architecture
  onDomainEvent: (callback: (event: any) => void) => () => void

  // Recording Watcher Events
  onRecordingAdded: (callback: (data: { recording: any; count?: number }) => void) => () => void

  // Clipboard auto-watch push — emitted when a background clipboard image is auto-added
  onClipboardCaptured: (callback: (result: ClipboardCaptureResult) => void) => () => void

  // Transcription Events
  onTranscriptionQueued: (callback: (data: { queueItemId: string; recordingId: string; filename?: string }) => void) => () => void
  onTranscriptionStarted: (callback: (data: { queueItemId?: string; recordingId: string }) => void) => () => void
  onTranscriptionProgress: (callback: (data: { queueItemId: string; progress: number; stage: string }) => void) => () => void
  onTranscriptionTextAvailable: (callback: (data: { recordingId: string }) => void) => () => void
  onTranscriptionCompleted: (callback: (data: { queueItemId?: string; recordingId: string }) => void) => () => void
  onTranscriptionFailed: (callback: (data: { queueItemId?: string; recordingId: string; error: string }) => void) => () => void
  onTranscriptionCancelled: (callback: (data: { recordingId: string; reason?: string }) => void) => () => void
  onTranscriptionAllCancelled: (callback: (data: { count: number }) => void) => () => void
  onTranscriptionQueueState: (callback: (state: TranscriptionQueueState) => void) => () => void

  // Activity Log bridge — main process services (transcription, calendar, download) emit entries here
  onActivityLogEntry: (callback: (entry: { type: string; message: string; details?: string; timestamp: string }) => void) => () => void
}

// Expose the API to the renderer process
const BOOT_DISABLED_ARG = '--hidock-boot-disabled-features='

const electronAPI: ElectronAPI = {
  semanticIndex: {
    status: () => callIPC('semantic-index:status'),
    start: (request) => callIPC('semantic-index:start', request),
    pause: (request) => callIPC('semantic-index:pause', request),
    resume: (request) => callIPC('semantic-index:resume', request),
    cancel: (request) => callIPC('semantic-index:cancel', request),
  },
  pcRecorder: {
    resumeUnload: () => callIPC('pc-recorder:resume-unload'),
    start: () => callIPC('pc-recorder:start'),
    append: (id, index, data) => callIPC('pc-recorder:append', id, index, data),
    finish: (id) => callIPC('pc-recorder:finish', id),
    onStopRequested: (callback) => {
      const listener = () => callback()
      ipcRenderer.on('pc-recorder:request-stop', listener)
      return () => ipcRenderer.removeListener('pc-recorder:request-stop', listener)
    }
  },
  bootDisabledFeatures: (
    process.argv.find((arg) => arg.startsWith(BOOT_DISABLED_ARG))?.slice(BOOT_DISABLED_ARG.length) ?? ''
  )
    .split(',')
    .filter(Boolean),

  app: {
    restart: () => callIPC('app:restart'),
    info: () => callIPC('app:info'),
    setQaLogsEnabled: (enabled) => callIPC('qa:set-logs-enabled', enabled)
  },

  traces: { stats: () => callIPC('traces:stats') },
  config: {
    get: () => callIPC('config:get'),
    set: (config) => callIPC('config:set', config),
    updateSection: (section, values) => callIPC('config:update-section', section, values),
    getValue: (key) => callIPC('config:get-value', key),
    getDefaults: () => callIPC('config:get-defaults'),
    listGeminiModels: () => callIPC('config:listGeminiModels'),
    checkSpeakerModelAccess: (token) => callIPC('config:checkSpeakerModelAccess', token),
    openSpeakerModelAccess: () => callIPC('config:openSpeakerModelAccess')
  },

  meetings: {
    getAll: (startDate, endDate) => callIPC('db:get-meetings', startDate, endDate),
    getById: (id) => callIPC('db:get-meeting', id),
    getByIds: (ids) => callIPC('db:get-meetings-by-ids', ids),
    getDetails: (id) => callIPC('db:get-meeting-details', id),
    update: (request) => callIPC('meetings:update', request),
    addAttendee: (request) => callIPC('meetings:addAttendee', request),
    removeAttendee: (request) => callIPC('meetings:removeAttendee', request)
  },

  contacts: {
    getAll: (request) => callIPC('contacts:getAll', request),
    getById: (id) => callIPC('contacts:getById', id),
    create: (request) => callIPC('contacts:create', request),
    update: (request) => callIPC('contacts:update', request),
    delete: (id) => callIPC('contacts:delete', id),
    merge: (request) => callIPC('contacts:merge', request),
    unmerge: (journalId) => callIPC('contacts:unmerge', journalId),
    unmergeGroup: (journalIds) => callIPC('contacts:unmergeGroup', journalIds),
    getForMeeting: (meetingId) => callIPC('contacts:getForMeeting', meetingId),
    getForMeetingOwner: (meetingId) => callIPC('contacts:getForMeetingOwner', meetingId)
  },

  projects: {
    getAll: (request) => callIPC('projects:getAll', request),
    getById: (id) => callIPC('projects:getById', id),
    create: (request) => callIPC('projects:create', request),
    update: (request) => callIPC('projects:update', request),
    delete: (id) => callIPC('projects:delete', id),
    dismissDiscovered: (id) => callIPC('projects:dismissDiscovered', id),
    tagMeeting: (request) => callIPC('projects:tagMeeting', request),
    untagMeeting: (request) => callIPC('projects:untagMeeting', request),
    getForMeeting: (meetingId) => callIPC('projects:getForMeeting', meetingId),
    merge: (request) => callIPC('projects:merge', request),
    unmerge: (journalId) => callIPC('projects:unmerge', journalId),
    getForKnowledge: (knowledgeCaptureId) => callIPC('projects:getForKnowledge', knowledgeCaptureId),
    getNotes: (request) => callIPC('projects:getNotes', request),
    addNote: (request) => callIPC('projects:addNote', request),
    updateNote: (request) => callIPC('projects:updateNote', request),
    deleteNote: (request) => callIPC('projects:deleteNote', request),
    getActionables: (projectId) => callIPC('projects:getActionables', projectId),
    openFolder: (projectId) => callIPC('projects:openFolder', projectId)
  },

  recordings: {
    getRoutingPolicy: () => callIPC('recordings:getRoutingPolicy'),
    saveRoutingPolicy: (rules) => callIPC('recordings:saveRoutingPolicy', rules),
    simulateRouting: (request) => callIPC('recordings:simulateRouting', request),
    checkRecordingRouting: (recordingId) => callIPC('recordings:checkRecordingRouting', recordingId),
    retryRecordingWithRouting: (request) => callIPC('recordings:retryRecordingWithRouting', request),
    getAll: () => callIPC('db:get-recordings'),
    getTrash: () => callIPC('recordings:getTrash'),
    getById: (id) => callIPC('db:get-recording', id),
    getForMeeting: (meetingId) => callIPC('db:get-recordings-for-meeting', meetingId),
    updateStatus: (id, status) => callIPC('db:update-recording-status', id, status),
    updateRecordingStatus: (id, status) => callIPC('recordings:updateStatus', id, status),
    updateTranscriptionStatus: (id, status) => callIPC('recordings:updateTranscriptionStatus', id, status),
    updateDuration: (id, durationSeconds) => callIPC('recordings:updateDuration', id, durationSeconds),
    backfillDurations: () => callIPC('recordings:backfillDurations'),
    linkToMeeting: (recordingId, meetingId, confidence, method) =>
      callIPC('db:link-recording-to-meeting', recordingId, meetingId, confidence, method),
    markPersonal: (id, personal) => callIPC('recordings:markPersonal', id, personal),
    deletionImpact: (id) => callIPC('recordings:deletionImpact', id),
    deleteCascade: (id, hard, opts) => callIPC('recordings:deleteCascade', id, hard, opts),
    queueDeviceDelete: (args) => callIPC('recordings:queueDeviceDelete', args),
    restore: (id) => callIPC('recordings:restore', id),
    markNotOnDevice: (id, deviceFilename) => callIPC('recordings:markNotOnDevice', id, deviceFilename),
    retryPendingCleanups: () => callIPC('recordings:retryPendingCleanups'),
    setValueRating: (id, rating) => callIPC('recordings:setValueRating', id, rating),
    // Recording-Meeting linking dialog methods
    getCandidates: (recordingId) => callIPC('recordings:getCandidates', recordingId),
    getMeetingsNearDate: (date) => callIPC('recordings:getMeetingsNearDate', date),
    selectMeeting: (recordingId, meetingId) => callIPC('recordings:selectMeeting', recordingId, meetingId),
    // Live-recording pre-assignment
    preassign: (filename: string, meetingId: string | null) => callIPC('recordings:preassign', filename, meetingId),
    getPreassignment: (filename: string) => callIPC('recordings:getPreassignment', filename),
    clearPreassignment: (filename: string) => callIPC('recordings:clearPreassignment', filename),
    // External file import
    addExternal: () => callIPC('recordings:addExternal'),
    addExternalByPath: (filePath: string) => callIPC('recordings:addExternalByPath', filePath),
    detectSplitPoints: (recordingId: string) => callIPC('recordings:detectSplitPoints', recordingId),
    split: (recordingId: string, splitTimeSec: number) => callIPC('recordings:split', recordingId, splitTimeSec),
    // Transcription
    transcribe: (recordingId) => callIPC('recordings:transcribe', recordingId),
    addToQueue: (recordingId, priority) => callIPC('recordings:addToQueue', recordingId, priority),
    reprocessWith: (recordingId, provider) => callIPC('recordings:reprocessWith', { recordingId, provider }),
    reDiarize: (recordingId) => callIPC('recordings:reDiarize', recordingId),
    repairContradictedLinks: (dryRun) => callIPC('recordings:repairContradictedLinks', dryRun),
    getTimelineAnalysis: (recordingId) => callIPC('recordings:getTimelineAnalysis', recordingId),
    analyzeTimeline: (recordingId) => callIPC('recordings:analyzeTimeline', recordingId),
    processQueue: () => callIPC('recordings:processQueue'),
    getTranscriptionStatus: () => callIPC('recordings:getTranscriptionStatus'),
    getTranscriptionQueue: (actionableOnly?: boolean) => callIPC('transcription:getQueue', actionableOnly),
    resumeTranscription: (recordingId: string) => callIPC('transcription:retry', recordingId),
    restartLocalStage: (recordingId: string) => callIPC('transcription:restartLocalStage', recordingId),
    cancelTranscription: (recordingId: string) => callIPC('transcription:cancel', recordingId),
    cancelAllTranscriptions: () => callIPC('transcription:cancelAll'),
    updateQueueItem: (id: string, status: string, errorMessage?: string) => callIPC('transcription:updateQueueItem', id, status, errorMessage),
    pauseTranscriptionQueue: () => callIPC('transcription:pause'),
    resumeTranscriptionQueue: () => callIPC('transcription:resume'),
    reorderTranscription: (recordingId: string, direction: 'up' | 'down') => callIPC('transcription:reorder', { recordingId, direction }),
    getTranscriptionQueueState: () => callIPC('transcription:queueState'),
    getTranscriptionEngineAvailability: () => callIPC('transcription:engineAvailability'),
    getTranscriptionAttempts: (recordingId: string) => callIPC('transcription:attempts', recordingId),
    listInterruptedRemoteJobs: () => callIPC('transcription:interrupted-remote'),
    recoverInterruptedRemoteJob: input => callIPC('transcription:recover-remote', input),
    recoverCompletedRemoteJob: input => callIPC('transcription:recover-completed-remote', input),
    importCompletedRemoteJobReceipt: (receipt) => callIPC('transcription:importCompletedRemoteJobReceipt', receipt),
  },

  transcripts: {
    getDiarizedSegments: (request) => callIPC('transcripts:getDiarizedSegments', request),
    getByRecordingId: (recordingId) => callIPC('db:get-transcript', recordingId),
    getByRecordingIds: (recordingIds) => callIPC('db:get-transcripts-by-recording-ids', recordingIds),
    getByRecordingIdOwner: (recordingId) => callIPC('db:get-transcript-owner', recordingId),
    getByRecordingIdsOwner: (recordingIds) => callIPC('db:get-transcripts-by-recording-ids-owner', recordingIds),
    getVerdicts: (request) => callIPC('transcripts:getVerdicts', request),
    setIntegrityAccepted: (request) => callIPC('transcripts:setIntegrityAccepted', request),
    retranscribeMany: (request) => callIPC('transcripts:retranscribeMany', request),
    search: (query) => callIPC('db:search-transcripts', query),
    getRecurringTopics: () => callIPC('db:get-recurring-topics'),
    assignSpeaker: (request) => callIPC('transcripts:assignSpeaker', request),
    getSpeakerMap: (request) => callIPC('transcripts:getSpeakerMap', request),
    unassignSpeaker: (request) => callIPC('transcripts:unassignSpeaker', request),
    getTiming: (request) => callIPC('transcripts:getTiming', request),
    reviewTiming: (request) => callIPC('transcripts:reviewTiming', request),
    retranscribeSection: (request) => callIPC('transcripts:retranscribeSection', request),
    updateContent: (request) => callIPC('transcripts:updateContent', request),
    reindex: (request) => callIPC('transcripts:reindex', request),
    updateExtractedItem: (request) => callIPC('transcripts:updateExtractedItem', request),
    getProcessingRuns: (request) => callIPC('transcripts:getProcessingRuns', request),
    retrySummary: (request) => callIPC('transcripts:retrySummary', request)
  },

  transcriptUpgrade: {
    scan: (req) => callIPC('transcript-upgrade:scan', req),
    run: (req) => callIPC('transcript-upgrade:run', req),
    getStatus: (req) => callIPC('transcript-upgrade:getStatus', req),
    getRecommended: () => callIPC('transcript-upgrade:getRecommended')
  },

  selfId: {
    scan: () => callIPC('self-id:scan'),
    runForRecording: (request) => callIPC('self-id:runForRecording', request),
    inferSpeakers: (request) => callIPC('self-id:inferSpeakers', request),
    backfill: () => callIPC('self-id:backfill'),
    getStatus: () => callIPC('self-id:getStatus'),
    getMergeSuspected: () => callIPC('self-id:getMergeSuspected')
  },

  turnSpeakers: {
    getOverrides: (request) => callIPC('turn-speakers:getOverrides', request),
    setOverride: (request) => callIPC('turn-speakers:setOverride', request),
    clearOverride: (request) => callIPC('turn-speakers:clearOverride', request),
    getSplits: (request) => callIPC('turn-speakers:getSplits', request),
    split: (request) => callIPC('turn-speakers:split', request),
    mergeSplit: (request) => callIPC('turn-speakers:mergeSplit', request),
    assignFromHere: (request) => callIPC('turn-speakers:assignFromHere', request),
    getMergeHints: (request) => callIPC('turn-speakers:getMergeHints', request)
  },

  briefing: {
    get: () => callIPC('briefing:get')
  },

  commits: {
    today: (repoPaths?: string[]) => callIPC('commits:today', repoPaths)
  },

  queue: {
    getItems: (status) => callIPC('db:get-queue', status)
  },

  notes: {
    create: (request) => callIPC('notes:create', request ?? {}),
    list: (request) => callIPC('notes:list', request ?? {}),
    get: (request) => callIPC('notes:get', request),
    update: (request) => callIPC('notes:update', request),
    delete: (request) => callIPC('notes:delete', request),
    analyze: (request) => callIPC('notes:analyze', request),
    related: (request) => callIPC('notes:related', request),
    meetingSuggestions: (request) => callIPC('notes:meetingSuggestions', request)
  },

  modelHost: {
    manage: (request) => callIPC('model-host:manage', request),
    grantHfAccess: () => callIPC('model-host:grant-hf-access'),
    generationProfiles: () => callIPC('model-host:generation-profiles'),
    setGenerationProfile: (request) => callIPC('model-host:set-generation-profile', request),
    prepareRole: (request) => callIPC('model-host:prepare-role', request),
    prepareAsr: (request) => callIPC('model-host:prepare-asr', request),
    testAudio: (draft) => ipcRenderer.invoke('model-host:test-audio', draft),
    telemetry: () => callIPC('model-host:telemetry'),
    check: (request) => callIPC('model-host:check', request),
    status: () => callIPC('model-host:status'),
    pair: (request) => callIPC('model-host:pair', request),
    setStepAside: (request) => callIPC('model-host:set-step-aside', request),
    testGeneration: task => callIPC('model-host:test-generation', task),
    testStereo: () => callIPC('model-host:test-stereo'),
    diagnostics: () => callIPC('model-host:diagnostics'),
    repair: () => callIPC('model-host:repair'),
    update: () => callIPC('model-host:update'),
    decide: (request) => callIPC('model-host:decide', request),
    forget: () => callIPC('model-host:forget')
  },

  speakers: {
    getSetup: (request) => callIPC('speakers:getSetup', request),
    applySetup: (request) => callIPC('speakers:applySetup', request),
    dismissSetup: () => callIPC('speakers:dismissSetup')
  },

  voiceBackfill: {
    getStatus: () => callIPC('voice-backfill:getStatus'),
    measureOne: () => callIPC('voice-backfill:measureOne')
  },

  knowledge: {
    getAll: (options) => callIPC('knowledge:getAll', options),
    getAllOwner: (options) => callIPC('knowledge:getAllOwner', options),
    getById: (id) => callIPC('knowledge:getById', id),
    getByIds: (ids) => callIPC('knowledge:getByIds', ids), // B-CHAT-004
    update: (id, updates) => callIPC('knowledge:update', id, updates),
    setProjects: (request) => callIPC('knowledge:setProjects', request)
  },

  actionItems: {
    setAssignee: (request) => callIPC('actionItems:setAssignee', request),
    getForRecording: (recordingId) => callIPC('actionItems:getForRecording', recordingId),
    update: (request) => callIPC('actionItems:update', request)
  },

  decisions: {
    update: (request) => callIPC('decisions:update', request)
  },

  actionables: {
    getAll: (options) => callIPC('actionables:getAll', options),
    getByMeeting: (meetingId) => callIPC('actionables:getByMeeting', meetingId),
    updateStatus: (id, status) => callIPC('actionables:updateStatus', id, status),
    generateOutput: (actionableId) => callIPC('actionables:generateOutput', actionableId)
  },

  assistant: {
    getConversations: () => callIPC('assistant:getConversations'),
    createConversation: (title) => callIPC('assistant:createConversation', title),
    deleteConversation: (id) => callIPC('assistant:deleteConversation', id),
    getMessages: (conversationId) => callIPC('assistant:getMessages', conversationId),
    addMessage: (conversationId, role, content, sources, generationId) => callIPC('assistant:addMessage', conversationId, role, content, sources, generationId),
    addNotice: (conversationId, code) => callIPC('assistant:addNotice', conversationId, code),
    updateConversationTitle: (conversationId, title) => callIPC('assistant:updateConversationTitle', conversationId, title),
    addContext: (conversationId, knowledgeCaptureId) => callIPC('assistant:addContext', conversationId, knowledgeCaptureId),
    setContext: (conversationId, knowledgeCaptureId) => callIPC('assistant:setContext', conversationId, knowledgeCaptureId),
    removeContext: (conversationId, knowledgeCaptureId) => callIPC('assistant:removeContext', conversationId, knowledgeCaptureId),
    getContext: (conversationId) => callIPC('assistant:getContext', conversationId)
  },

  chat: {
    getHistory: (limit) => callIPC('db:get-chat-history', limit),
    addMessage: (role, content, sources) => callIPC('db:add-chat-message', role, content, sources),
    clearHistory: () => callIPC('db:clear-chat-history')
  },

  calendar: {
    sync: (trigger) => callIPC('calendar:sync', trigger ?? 'mount'),
    clearAndSync: () => callIPC('calendar:clear-and-sync'),
    getLastSync: () => callIPC('calendar:get-last-sync'),
    setUrl: (url) => callIPC('calendar:set-url', url),
    toggleAutoSync: (enabled) => callIPC('calendar:toggle-auto-sync', enabled),
    setInterval: (minutes) => callIPC('calendar:set-interval', minutes),
    getSettings: () => callIPC('calendar:get-settings')
  },

  storage: {
    getInfo: () => callIPC('storage:get-info'),
    getUsage: () => callIPC('storage:get-usage'),
    recordingsOverLimit: () => callIPC('storage:recordings-over-limit'),
    planMove: (folder, to) => callIPC('storage:plan-move', folder, to),
    moveFolder: (folder, to, expected) => callIPC('storage:move-folder', folder, to, expected),
    switchFolder: (folder, to) => callIPC('storage:switch-folder', folder, to),
    cancelMove: () => callIPC('storage:cancel-move'),
    onMoveProgress: (cb) => {
      const listener = (_: unknown, p: Parameters<typeof cb>[0]) => cb(p)
      ipcRenderer.on('storage:move-progress', listener)
      return () => ipcRenderer.removeListener('storage:move-progress', listener)
    },
    openFolder: (folder) => callIPC('storage:open-folder', folder),
    selectFolder: (currentPath) => callIPC('storage:select-folder', currentPath),
    openFile: (filePath) => callIPC('storage:open-file', filePath),
    revealInFolder: (filePath) => callIPC('storage:reveal-in-folder', filePath),
    readRecording: (filePath) => callIPC('storage:read-recording', filePath),
    getAudioMetadata: (recordingId) => callIPC('storage:recording-audio-metadata', recordingId),
    deleteRecording: (filePath) => callIPC('storage:delete-recording', filePath),
    saveRecording: (filename, data, recordingDateIso) => callIPC('storage:save-recording', filename, data, recordingDateIso)
  },

  waveform: {
    getCache: (recordingId, fileSize, requestId) => callIPC('waveform:getCache', recordingId, fileSize, requestId),
    cancelGeneration: (requestId) => callIPC('waveform:cancelGeneration', requestId),
    setCache: (recordingId, peaks, duration, fileSize, channels) =>
      callIPC('waveform:setCache', recordingId, peaks, duration, fileSize, channels),
    clearCache: (recordingId) => callIPC('waveform:clearCache', recordingId)
  },

  syncedFiles: {
    isFileSynced: (originalFilename) => callIPC('db:is-file-synced', originalFilename),
    getSyncedFile: (originalFilename) => callIPC('db:get-synced-file', originalFilename),
    getAll: () => callIPC('db:get-all-synced-files'),
    add: (originalFilename, localFilename, filePath, fileSize) =>
      callIPC('db:add-synced-file', originalFilename, localFilename, filePath, fileSize),
    remove: (originalFilename) => callIPC('db:remove-synced-file', originalFilename),
    getFilenames: () => callIPC('db:get-synced-filenames')
  },

  deviceCache: {
    getAll: () => callIPC('deviceCache:getAll'),
    saveAll: (files) => callIPC('deviceCache:saveAll', files),
    clear: () => callIPC('deviceCache:clear')
  },

  pasteLibrary: {
    paste: (snapshot) => callIPC('library:paste', snapshot),
    pickFiles: () => callIPC('library:pickFiles'),
    newNote: () => callIPC('library:newNote')
  },
  artifacts: {
    listTypes: () => callIPC('artifacts:listTypes'),
    import: (filePaths) => callIPC('artifacts:import', filePaths),
    pickAndImport: () => callIPC('artifacts:pickAndImport'),
    getForCapture: (knowledgeCaptureId) => callIPC('artifacts:getForCapture', knowledgeCaptureId),
    getContent: (id) => callIPC('artifacts:getContent', { id }),
    openInFolder: (id) => callIPC('artifacts:openInFolder', id)
  },

  clipboardCapture: {
    captureImage: () => callIPC('clipboard:captureImage'),
    setAutoWatch: (enabled: boolean) => callIPC('clipboard:setAutoWatch', enabled),
    isWatchActive: () => callIPC('clipboard:isWatchActive'),
    /**
     * Resolve a renderer File (from a paste/drop) to its absolute on-disk path
     * (Electron 39: File.path is gone — webUtils is the only bridge). Returns
     * '' for non-file-backed items (e.g. a screenshot bitmap, which the main
     * process reads from the clipboard directly instead).
     */
    getPathForFile: (file: File): string => webUtils.getPathForFile(file)
  },

  connectors: {
    list: () => callIPC('connectors:list'),
    get: (id) => callIPC('connectors:get', id),
    configure: (id, values) => callIPC('connectors:configure', id, values),
    connect: (id, authMode) => callIPC('connectors:connect', id, authMode),
    disconnect: (id) => callIPC('connectors:disconnect', id),
    addInstance: (type, label) => callIPC('connectors:addInstance', type, label),
    removeInstance: (id) => callIPC('connectors:removeInstance', id),
    setInstanceLabel: (id, label) => callIPC('connectors:setInstanceLabel', id, label),
    listContainers: (id) => callIPC('connectors:listContainers', id),
    setSourceEnabled: (id, containerId, enabled) => callIPC('connectors:setSourceEnabled', id, containerId, enabled),
    sync: (id, containerId) => callIPC('connectors:sync', id, containerId),
    searchPeople: (query) => callIPC('connectors:searchPeople', query),
    onStatusChanged: (callback) => {
      const handler = (_e: unknown, payload: { id: string; status: ConnectorStatus }) => callback(payload)
      ipcRenderer.on('connectors:status-changed', handler)
      return () => ipcRenderer.removeListener('connectors:status-changed', handler)
    }
  },

  brains: {
    list: () => callIPC('brains:list'),
    setEnabled: (args) => callIPC('brains:setEnabled', args),
    setDefault: (args) => callIPC('brains:setDefault', args),
    setTaskRouting: (args) => callIPC('brains:setTaskRouting', args),
    getRouting: () => callIPC('brains:getRouting'),
    setCredential: (args) => callIPC('brains:setCredential', args),
    getOpenAiCompatible: () => callIPC('brains:getOpenAiCompatible'),
    setOpenAiCompatible: (args) => callIPC('brains:setOpenAiCompatible', args)
  },

  pipeline: {
    getLabelSet: () => callIPC('pipeline:getLabelSet'),
    getLabelItem: (args) => callIPC('pipeline:getLabelItem', args),
    saveLabel: (args) => callIPC('pipeline:saveLabel', args),
    clearLabel: (args) => callIPC('pipeline:clearLabel', args),
    getState: () => callIPC('pipeline:getState'),
    saveStep: (args) => callIPC('pipeline:saveStep', args),
    saveDecisions: (args) => callIPC('pipeline:saveDecisions', args),
    listModels: (args) => callIPC('pipeline:listModels', args)
  },

  handover: {
    createBundle: (args) => callIPC('handover:createBundle', args),
    runAgent: (args) => callIPC('handover:runAgent', args)
  },

  valueBackfill: {
    start: (order) => callIPC('value:startBackfill', order ? { order } : undefined),
    cancel: () => callIPC('value:cancelBackfill'),
    getStatus: () => callIPC('value:getBackfillStatus'),
    onProgress: (callback) => {
      const handler = (_event: any, progress: any) => callback(progress)
      ipcRenderer.on('value:backfill-progress', handler)
      return () => {
        ipcRenderer.removeListener('value:backfill-progress', handler)
      }
    },
    onComplete: (callback) => {
      const handler = (_event: any, result: any) => callback(result)
      ipcRenderer.on('value:backfill-complete', handler)
      return () => {
        ipcRenderer.removeListener('value:backfill-complete', handler)
      }
    }
  },

  migration: {
    previewCleanup: () => callIPC('migration:previewCleanup'),
    runCleanup: () => callIPC('migration:runCleanup'),
    runV11: () => callIPC('migration:runV11'),
    rollbackV11: () => callIPC('migration:rollbackV11'),
    getStatus: () => callIPC('migration:getStatus'),
    previewMisbundledRecordings: () => callIPC('repair:previewMisbundled'),
    applyMisbundledRecordings: () => callIPC('repair:applyMisbundled'),
    onProgress: (callback) => {
      const handler = (_event: any, progress: any) => callback(progress)
      ipcRenderer.on('migration:progress', handler)
      return () => {
        ipcRenderer.removeListener('migration:progress', handler)
      }
    }
  },

  outputs: {
    getTemplates: () => callIPC('outputs:getTemplates'),
    generate: (request) => callIPC('outputs:generate', request),
    getByActionableId: (actionableId) => callIPC('outputs:getByActionableId', actionableId),
    copyToClipboard: (content) => callIPC('outputs:copyToClipboard', content),
    saveToFile: (content, suggestedName) => callIPC('outputs:saveToFile', content, suggestedName),
    openInFolder: (filePath) => callIPC('outputs:openInFolder', filePath),
    launchClaudeCode: (args) => callIPC('outputs:launchClaudeCode', args)
  },

  rag: {
    status: () => callIPC('rag:status'),
    chat: (request) => callIPC('rag:chat', request),
    chatLegacy: (sessionId, message, meetingFilter) =>
      callIPC('rag:chat-legacy', { sessionId, message, meetingFilter }),
    summarizeMeeting: (meetingId) => callIPC('rag:summarize-meeting', meetingId),
    findActionItems: (meetingId) => callIPC('rag:find-action-items', meetingId),
    cancel: (sessionId) => callIPC('rag:cancel', sessionId), // B-CHAT-005
    removeLastMessages: (sessionId, count) => callIPC('rag:removeLastMessages', sessionId, count),
    clearSession: (sessionId) => callIPC('rag:clear-session', sessionId),
    stats: () => callIPC('rag:stats'),
    search: (query, limit) => callIPC('rag:search', { query, limit }),
    getChunks: (offset, limit) => callIPC('rag:get-chunks', { offset, limit }),
    globalSearch: (query, limit) => callIPC('rag:globalSearch', { query, limit })
  },

  downloadService: {
    getState: () => callIPC('download-service:get-state'),
    isFileSynced: (filename) => callIPC('download-service:is-file-synced', filename),
    getFilesToSync: (files) => callIPC('download-service:get-files-to-sync', files),
    getPurgedFilenames: () => callIPC('download-service:get-purged-filenames'),
    truncatedRecoveryPlan: () => callIPC('download-service:truncated-recovery-plan'),
    recoverTruncated: () => callIPC('download-service:recover-truncated'),
    queueDownloads: (files) => callIPC('download-service:queue-downloads', files),
    startSession: (files) => callIPC('download-service:start-session', files),
    processDownload: (filename, data) => callIPC('download-service:process-download', filename, data),
    updateProgress: (filename, bytesReceived) => callIPC('download-service:update-progress', filename, bytesReceived),
    markFailed: (filename, error) => callIPC('download-service:mark-failed', filename, error),
    clearCompleted: () => callIPC('download-service:clear-completed'),
    dismiss: (filename) => callIPC('download-service:dismiss', filename),
    cancel: (filename) => callIPC('download-service:cancel', filename),
    cancelAll: () => callIPC('download-service:cancel-all'),
    pause: () => callIPC('download-service:pause'),
    resume: () => callIPC('download-service:resume'),
    retryFailed: (deviceConnected?: boolean, interruptedOnly?: boolean) => callIPC('download-service:retry-failed', deviceConnected, interruptedOnly),
    getStats: () => callIPC('download-service:get-stats'),
    checkStalled: () => callIPC('download-service:check-stalled'),
    cancelActive: (reason?: string) => callIPC('download-service:cancel-active', reason),
    notifyCompletion: (stats: { completed: number; failed: number; aborted: boolean }) =>
      callIPC('download-service:notify-completion', stats),
    onStateUpdate: (callback) => {
      const handler = (_event: any, state: any) => callback(state)
      ipcRenderer.on('download-service:state-update', handler)
      // Return unsubscribe function
      return () => {
        ipcRenderer.removeListener('download-service:state-update', handler)
      }
    }
  },

  // Quality Assessment API
  quality: {
    get: (recordingId: string) => callIPC('quality:get', recordingId),
    repairContext: (recordingId: string) => callIPC('quality:repair-context', recordingId),
    confirmParticipation: (recordingId: string, count: number) => callIPC('quality:confirm-participation', recordingId, count),
    repairAdvice: (recordingId: string, requestId: string) => callIPC('quality:repair-advice', recordingId, requestId),
    repairSample: (recordingId: string, sampleId: string, fingerprint: string) => callIPC('quality:repair-sample', recordingId, sampleId, fingerprint),
    confirmRepairSample: (recordingId: string, sampleId: string, fingerprint: string, role: 'owner' | 'other' | 'overlap' | 'unsure') =>
      callIPC('quality:confirm-sample', recordingId, sampleId, fingerprint, role),
    set: (recordingId: string, quality: 'high' | 'medium' | 'low', reason?: string, assessedBy?: string) =>
      callIPC('quality:set', recordingId, quality, reason, assessedBy),
    autoAssess: (recordingId: string) => callIPC('quality:auto-assess', recordingId),
    getByQuality: (quality: 'high' | 'medium' | 'low') => callIPC('quality:get-by-quality', quality),
    batchAutoAssess: (recordingIds: string[]) => callIPC('quality:batch-auto-assess', recordingIds),
    assessUnassessed: () => callIPC('quality:assess-unassessed')
  },

  // Storage Policy API
  storagePolicy: {
    getByTier: (tier: 'hot' | 'warm' | 'cold' | 'archive') => callIPC('storage:get-by-tier', tier),
    getCleanupSuggestions: (minAgeOverride?: Partial<Record<'hot' | 'warm' | 'cold' | 'archive', number>>) =>
      callIPC('storage:get-cleanup-suggestions', minAgeOverride),
    getCleanupSuggestionsForTier: (tier: 'hot' | 'warm' | 'cold' | 'archive', minAgeDays?: number) =>
      callIPC('storage:get-cleanup-suggestions-for-tier', tier, minAgeDays),
    executeCleanup: (recordingIds: string[], archive?: boolean) =>
      callIPC('storage:execute-cleanup', recordingIds, archive),
    getStats: () => callIPC('storage:get-stats'),
    initializeUntiered: () => callIPC('storage:initialize-untiered'),
    assignTier: (recordingId: string, quality: 'high' | 'medium' | 'low') =>
      callIPC('storage:assign-tier', recordingId, quality)
  },

  audio: {
    checkRecording: (recordingId) => callIPC('audio:checkRecording', recordingId),
    getCheck: (recordingId) => callIPC('audio:getCheck', recordingId),
    checkLibrary: () => callIPC('audio:checkLibrary')
  },

  maintenance: {
    recheckWarnings: () => callIPC('maintenance:recheckWarnings'),
    relinkMeetings: () => callIPC('maintenance:relinkMeetings'),
    redrawWaveforms: () => callIPC('maintenance:redrawWaveforms'),
    markEvaluationsOutdated: () => callIPC('maintenance:markEvaluationsOutdated'),
    matchMeetings: (options) => callIPC('maintenance:matchMeetings', options)
  },

  // Data Integrity Service API
  integrity: {
    runScan: () => callIPC('integrity:run-scan'),
    getReport: () => callIPC('integrity:get-report'),
    repairIssue: (issueId: string) => callIPC('integrity:repair-issue', issueId),
    repairAll: () => callIPC('integrity:repair-all'),
    runStartupChecks: () => callIPC('integrity:run-startup-checks'),
    cleanupWronglyNamed: () => callIPC('integrity:cleanup-wrongly-named'),
    purgeMissingFiles: () => callIPC('integrity:purge-missing-files'),
    onProgress: (callback: (progress: { message: string; progress: number }) => void) => {
      const handler = (_event: any, progress: { message: string; progress: number }) => callback(progress)
      ipcRenderer.on('integrity:progress', handler)
      return () => {
        ipcRenderer.removeListener('integrity:progress', handler)
      }
    }
  },

  // Jensen Device API — IPC bridge to main-process JensenDevice singleton
  jensen: {
    // Core
    connect: () => callIPC('jensen:connect'),
    tryConnect: () => callIPC('jensen:tryConnect'),
    disconnect: () => callIPC('jensen:disconnect'),
    reset: () => callIPC('jensen:reset'),
    isConnected: () => callIPC('jensen:isConnected'),
    getModel: () => callIPC('jensen:getModel'),
    isP1Device: () => callIPC('jensen:isP1Device'),
    // Device info & settings
    getDeviceInfo: () => callIPC('jensen:getDeviceInfo'),
    getTime: () => callIPC('jensen:getTime'),
    getCardInfo: () => callIPC('jensen:getCardInfo'),
    getFileCount: () => callIPC('jensen:getFileCount'),
    getSettings: () => callIPC('jensen:getSettings'),
    setTime: () => callIPC('jensen:setTime'),
    setAutoRecord: (enabled: boolean) => callIPC('jensen:setAutoRecord', { enabled }),
    // File operations
    listFiles: () => callIPC('jensen:listFiles'),
    listFilesDetailed: () => callIPC('jensen:listFilesDetailed'),
    listFilesPage: (firstIndex, count) => callIPC('jensen:listFilesPage', firstIndex, count),
    readFilePrefix: (filename, count) => callIPC('jensen:readFilePrefix', filename, count),
    readFileRange: (filename, offset, count) => callIPC('jensen:readFileRange', { filename, offset, count }),
    startFileSystem: () => callIPC('jensen:startFileSystem'),
    mountDeviceDrive: () => callIPC('jensen:mountDeviceDrive'),
    unmountDeviceDrive: () => callIPC('jensen:unmountDeviceDrive'),
    getDeviceDriveStatus: () => callIPC('jensen:getDeviceDriveStatus'),
    stopFileSystem: () => callIPC('jensen:stopFileSystem'),
    getFileSystemStatus: () => callIPC('jensen:getFileSystemStatus'),
    getFileSystemDiagnostics: () => callIPC('jensen:getFileSystemDiagnostics'),
    getRecordingBackupPreflight: () => callIPC('jensen:getRecordingBackupPreflight'),
    getProtocolDiagnostics: () => callIPC('jensen:getProtocolDiagnostics'),
    getValidationMemory: () => callIPC('jensen:getValidationMemory'),
    getNativeMicPcmVadObservation: () => callIPC('jensen:getNativeMicPcmVadObservation'),
    getFirmwareConsoleStatus: request => callIPC('jensen:getFirmwareConsoleStatus', request),
    beginOwnedScratchUpload: (descriptor, assurance) => callIPC('jensen:beginOwnedScratchUpload', descriptor, assurance),
    appendOwnedScratchUpload: (id, request, assurance) => callIPC('jensen:appendOwnedScratchUpload', id, request, assurance),
    commitOwnedScratchUpload: (id, assurance) => callIPC('jensen:commitOwnedScratchUpload', id, assurance),
    abortOwnedScratchUpload: (id, assurance) => callIPC('jensen:abortOwnedScratchUpload', id, assurance),
    getOwnedScratchUploadStatus: id => callIPC('jensen:getOwnedScratchUploadStatus', id),
    beginOwnedRecordingRestore: (recordingId, assurance) => callIPC('jensen:beginOwnedRecordingRestore', recordingId, assurance),
    appendOwnedRecordingRestore: (id, request, assurance) => callIPC('jensen:appendOwnedRecordingRestore', id, request, assurance),
    verifyOwnedRecordingRestoreStep: (id, assurance) => callIPC('jensen:verifyOwnedRecordingRestoreStep', id, assurance),
    recoverOwnedRecordingRestoreStep: (id, assurance) => callIPC('jensen:recoverOwnedRecordingRestoreStep', id, assurance),
    abortOwnedRecordingRestore: (id, assurance) => callIPC('jensen:abortOwnedRecordingRestore', id, assurance),
    getOwnedRecordingRestoreStatus: id => callIPC('jensen:getOwnedRecordingRestoreStatus', id),
    verifyOwnedRecordingRestoreReadback: id => callIPC('jensen:verifyOwnedRecordingRestoreReadback', id),
    downloadResumableToLibrary: (filename, fileSize) => callIPC('jensen:downloadResumableToLibrary', { filename, fileSize }),
    downloadFile: (filename: string, fileSize: number) => callIPC('jensen:downloadFile', { filename, fileSize }),
    downloadToLibrary: (filename: string, fileSize: number) => callIPC('jensen:downloadToLibrary', { filename, fileSize }),
    cancelDownload: () => callIPC('jensen:cancelDownload'),
    deleteFile: (filename: string) => callIPC('jensen:deleteFile', { filename }),
    formatCard: () => callIPC('jensen:formatCard'),
    // Realtime
    getRealtimeSettings: () => callIPC('jensen:getRealtimeSettings'),
    startRealtime: (options) => callIPC('jensen:startRealtime', options),
    getAudioDiagnostics: () => callIPC('jensen:getAudioDiagnostics'),
    getLiveAudioStatus: () => callIPC('jensen:getLiveAudioStatus'),
    onAudioDiagnostics: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, data: DeviceAudioDiagnosticsState) => callback(data)
      ipcRenderer.on('jensen:audio-diagnostics', listener)
      return () => ipcRenderer.removeListener('jensen:audio-diagnostics', listener)
    },
    getRecordingCapabilities: () => callIPC('jensen:getRecordingCapabilities'),
    getFirmwareUpdatePreflight: () => callIPC('jensen:getFirmwareUpdatePreflight'),
    prepareFirmwareInstall: target => callIPC('jensen:prepareFirmwareInstall', target),
    getFirmwareInstallAttempts: () => callIPC('jensen:getFirmwareInstallAttempts'),
    executeFirmwareInstall: (id, sha256) => callIPC('jensen:executeFirmwareInstall', id, sha256),
    observeFirmwareInstall: id => callIPC('jensen:observeFirmwareInstall', id),
    getNativeRecordingStatus: () => callIPC('jensen:getNativeRecordingStatus'),
    startNativeVerificationRecording: (request) => callIPC('jensen:startNativeVerificationRecording', request),
    protectNativeVerificationRecording: (expectedRecording) => callIPC('jensen:protectNativeVerificationRecording', expectedRecording),
    addNativeMarker: (request) => callIPC('jensen:addNativeMarker', request),
    toggleNativeRecording: (request) => callIPC('jensen:toggleNativeRecording', request),
    getRecordingProfile: () => callIPC('jensen:getRecordingProfile'),
    getCustomRecordingProfile: () => callIPC('jensen:getCustomRecordingProfile'),
    getCustomRecordingFormat: () => callIPC('jensen:getCustomRecordingFormat'),
    setCustomRecordingFormat: format => callIPC('jensen:setCustomRecordingFormat', format),
    getCustomMarkerRules: () => callIPC('jensen:getCustomMarkerRules'),
    setCustomMarkerRules: rules => callIPC('jensen:setCustomMarkerRules', rules),
    setCustomRecordingProfile: profile => callIPC('jensen:setCustomRecordingProfile', profile),
    setRecordingProfile: (profileId) => callIPC('jensen:setRecordingProfile', profileId),
    pauseRealtime: () => callIPC('jensen:pauseRealtime'),
    stopRealtime: () => callIPC('jensen:stopRealtime'),
    getRealtimeData: (offset: number) => callIPC('jensen:getRealtimeData', { offset }),
    onRealtimeChannels: (callback: (data: import('@hidock/jensen-protocol').RealtimeChannelsTap & { sessionId: string | null; receivedAtMs: number }) => void) => {
      const handler = (_event: any, data: import('@hidock/jensen-protocol').RealtimeChannelsTap & { sessionId: string | null; receivedAtMs: number }) => callback(data)
      ipcRenderer.on('jensen:realtime-channels', handler)
      return () => ipcRenderer.removeListener('jensen:realtime-channels', handler)
    },
    onRealtimeRecording: (callback: (data: { status: 'saved'; filename: string; seconds: number } | { status: 'error'; message: string; filename?: string }) => void) => {
      const handler = (_event: any, data: { status: 'saved'; filename: string; seconds: number } | { status: 'error'; message: string; filename?: string }) => callback(data)
      ipcRenderer.on('jensen:realtime-recording', handler)
      return () => ipcRenderer.removeListener('jensen:realtime-recording', handler)
    },
    onLiveTranscriptionStatus: (callback: (data: { status: string; channel?: 0 | 1 }) => void) => {
      const handler = (_event: any, data: { status: string; channel?: 0 | 1 }) => callback(data)
      ipcRenderer.on('transcription-live:status', handler)
      return () => ipcRenderer.removeListener('transcription-live:status', handler)
    },
    onLiveTranscriptionInterim: (
      callback: (data: { text: string; speaker: 'you' | 'them' | 'speaker-1' | 'speaker-2' | 'speaker'; channel?: 0 | 1 | null }) => void
    ) => {
      const handler = (_event: any, data: { text: string; speaker: 'you' | 'them' | 'speaker-1' | 'speaker-2' | 'speaker'; channel?: 0 | 1 | null }) =>
        callback(data)
      ipcRenderer.on('transcription-live:interim', handler)
      return () => ipcRenderer.removeListener('transcription-live:interim', handler)
    },
    onLiveTranscriptionFinal: (
      callback: (data: { text: string; speaker: 'you' | 'them' | 'speaker-1' | 'speaker-2' | 'speaker'; channel?: 0 | 1 | null }) => void
    ) => {
      const handler = (_event: any, data: { text: string; speaker: 'you' | 'them' | 'speaker-1' | 'speaker-2' | 'speaker'; channel?: 0 | 1 | null }) =>
        callback(data)
      ipcRenderer.on('transcription-live:final', handler)
      return () => ipcRenderer.removeListener('transcription-live:final', handler)
    },
    onLiveTranscriptionError: (callback: (data: { error: string; channel?: 0 | 1 }) => void) => {
      const handler = (_event: any, data: { error: string; channel?: 0 | 1 }) => callback(data)
      ipcRenderer.on('transcription-live:error', handler)
      return () => ipcRenderer.removeListener('transcription-live:error', handler)
    },
    onLiveTranscriptionChannels: (
      callback: (data: { micChannel: 0 | 1 | null; left: number; right: number }) => void
    ) => {
      const handler = (_event: any, data: { micChannel: 0 | 1 | null; left: number; right: number }) =>
        callback(data)
      ipcRenderer.on('transcription-live:channels', handler)
      return () => ipcRenderer.removeListener('transcription-live:channels', handler)
    },
    // Battery & Bluetooth
    getBatteryStatus: () => callIPC('jensen:getBatteryStatus'),
    startBluetoothScan: (duration?: number) => callIPC('jensen:startBluetoothScan', { duration }),
    stopBluetoothScan: () => callIPC('jensen:stopBluetoothScan'),
    getBluetoothStatus: () => callIPC('jensen:getBluetoothStatus'),
    getState: () => callIPC('jensen:getState'),
    // Push event subscriptions
    onStateChanged: (callback: (state: { connected: boolean; model: string | null; serialNumber: string | null; versionCode: string | null; versionNumber: number | null }) => void) => {
      const handler = (_event: any, state: any) => callback(state)
      ipcRenderer.on('jensen:state-changed', handler)
      return () => ipcRenderer.removeListener('jensen:state-changed', handler)
    },
    onConnect: (callback: () => void) => {
      const handler = () => callback()
      ipcRenderer.on('jensen:connect-event', handler)
      return () => ipcRenderer.removeListener('jensen:connect-event', handler)
    },
    onDisconnect: (callback: () => void) => {
      const handler = () => callback()
      ipcRenderer.on('jensen:disconnect-event', handler)
      return () => ipcRenderer.removeListener('jensen:disconnect-event', handler)
    },
    // Quarantine recovery exhausted — the device stays disconnected until the user
    // reconnects manually (or replugs). Terminal "recovery required" signal.
    onRecoveryExhausted: (callback: () => void) => {
      const handler = () => callback()
      ipcRenderer.on('jensen:recovery-exhausted', handler)
      return () => ipcRenderer.removeListener('jensen:recovery-exhausted', handler)
    },
    onDownloadProgress: (callback: (data: { filename: string; bytesReceived: number; totalBytes: number }) => void) => {
      const handler = (_event: any, data: any) => callback(data)
      ipcRenderer.on('jensen:download-progress', handler)
      return () => ipcRenderer.removeListener('jensen:download-progress', handler)
    },
    onDownloadChunk: (callback: (data: { filename: string; data: Uint8Array }) => void) => {
      const handler = (_event: any, data: any) => callback(data)
      ipcRenderer.on('jensen:download-chunk', handler)
      return () => ipcRenderer.removeListener('jensen:download-chunk', handler)
    },
    onScanProgress: (callback: (data: { current: number; total: number }) => void) => {
      const handler = (_event: any, data: any) => callback(data)
      ipcRenderer.on('jensen:scan-progress', handler)
      return () => ipcRenderer.removeListener('jensen:scan-progress', handler)
    },
    // Live-recording signal: `recording` is the in-progress capture's filename, or
    // null when the device goes idle / disconnects. Pushed by the main-process poll.
    onRecordingChanged: (callback: (data: { recording: string | null }) => void) => {
      const handler = (_event: any, data: any) => callback(data)
      ipcRenderer.on('jensen:recording-changed', handler)
      return () => ipcRenderer.removeListener('jensen:recording-changed', handler)
    },
  },

  // Device Pipeline API (Slice 4) — INERT main→renderer state projection.
  deviceRecordingMarkers: {
    list: (subject) => callIPC('device-markers:list', subject),
    importNative: (subject) => callIPC('device-markers:import-native', subject),
    getSettings: (subject) => callIPC('device-markers:get-settings', subject),
    setAutomation: (subject, enabled) => callIPC('device-markers:set-automation', subject, enabled),
    add: (request) => callIPC('device-markers:add', request),
  },
  deviceAudio: { exportTracks: (recordingId) => callIPC('device-audio:export-tracks', recordingId) },
  devicePipeline: {
    getState: () => callIPC('device-pipeline:get-state'),
    getFiles: () => callIPC('device-pipeline:get-files'),
    connect: () => callIPC('device-pipeline:connect'),
    disconnect: () => callIPC('device-pipeline:disconnect'),
    sync: () => callIPC('device-pipeline:sync'),
    cancel: () => callIPC('device-pipeline:cancel'),
    deleteFile: (filename: string) => callIPC('device-pipeline:delete-file', { filename }),
    format: () => callIPC('device-pipeline:format'),
    onState: (callback: (state: any) => void) => {
      const handler = (_event: any, state: any) => callback(state)
      ipcRenderer.on('device-pipeline:state', handler)
      return () => ipcRenderer.removeListener('device-pipeline:state', handler)
    },
    onFiles: (callback: (files: any[]) => void) => {
      const handler = (_event: any, files: any[]) => callback(files)
      ipcRenderer.on('device-pipeline:files', handler)
      return () => ipcRenderer.removeListener('device-pipeline:files', handler)
    }
  },

  graph: {
    stats: () => callIPC('graph:stats'),
    ingestAll: () => callIPC('graph:ingestAll'),
    ingestRecording: (recordingId: string) => callIPC('graph:ingestRecording', recordingId),
    ingestFolder: (folderPath: string) => callIPC('graph:ingestFolder', folderPath),
    topAttendees: (name: string) => callIPC('graph:topAttendees', name),
    topSkill: (skill: string) => callIPC('graph:topSkill', skill),
    personProfile: (name: string) => callIPC('graph:personProfile', name),
    meetingGraph: (meetingId: string) => callIPC('graph:meetingGraph', meetingId),
    // listNodes REMOVED (ADV33-1, round 35) — dead IPC that leaked suppressed contactId.
    // resolvePerson REMOVED (ADV34-2, round 36) — dead IPC that leaked a raw unfiltered Contact.
  },

  // Context Graph — interactive visualization + neighborhood retrieval
  contextGraph: {
    getGraph: (limit?: number) => callIPC('contextGraph:getGraph', limit),
    getNeighborhood: (entityId: string, hops?: number) =>
      callIPC('contextGraph:getNeighborhood', entityId, hops),
    search: (query: string) => callIPC('contextGraph:search', query),
    rekey: () => callIPC('contextGraph:rekey'),
    prune: () => callIPC('contextGraph:prune'),
    getLens: (centerId: string | null, hops?: number, windowDays?: number | null, cap?: number) =>
      callIPC('contextGraph:getLens', centerId, hops, windowDays, cap),
    defaultCenter: (ownerContactId?: string | null) =>
      callIPC('contextGraph:defaultCenter', ownerContactId),
    provenance: (entityId: string) => callIPC('contextGraph:provenance', entityId),
    nodeDetail: (entityId: string) => callIPC('contextGraph:nodeDetail', entityId),
    rename: (entityId: string, newLabel: string) => callIPC('contextGraph:rename', entityId, newLabel),
    convertToContact: (
      entityId: string,
      opts?: { role?: string | null; company?: string | null; email?: string | null }
    ) => callIPC('contextGraph:convertToContact', entityId, opts),
    linkContact: (entityId: string, contactId: string) =>
      callIPC('contextGraph:linkContact', entityId, contactId),
    setPronouns: (entityId: string, pronouns: string) =>
      callIPC('contextGraph:setPronouns', entityId, pronouns),
    mergePreview: (keeperId: string, loserId: string) =>
      callIPC('contextGraph:mergePreview', keeperId, loserId),
    mergeNodes: (keeperId: string, loserId: string) =>
      callIPC('contextGraph:mergeNodes', keeperId, loserId),
    deleteNode: (entityId: string) => callIPC('contextGraph:deleteNode', entityId),
  },

  // Identity suggestions (Round 4a)
  identity: {
    getSuggestions: (status?: 'pending' | 'accepted' | 'rejected') => callIPC('identity:getSuggestions', status),
    acceptSuggestion: (id: string) => callIPC('identity:acceptSuggestion', id),
    rejectSuggestion: (id: string) => callIPC('identity:rejectSuggestion', id),
    supersedeOrphaned: (kind?: 'person' | 'project') => callIPC('identity:supersedeOrphaned', kind),
    discoverContacts: () => callIPC('identity:discoverContacts'),
    discoverProjects: () => callIPC('identity:discoverProjects'),
    getMergeJournal: (request) => callIPC('identity:getMergeJournal', request),
    getMergeImpact: (request) => callIPC('identity:getMergeImpact', request),
    getMentionSnippets: (name: string, limit?: number) =>
      callIPC('identity:getMentionSnippets', { name, limit }),
    getPersonContext: (idOrName: string) => callIPC('identity:getPersonContext', idOrName),
    getAliases: (contactId: string) => callIPC('identity:getAliases', contactId),
    getAmbiguousBuckets: () => callIPC('identity:getAmbiguousBuckets'),
    getBucketResolution: (contactId: string) => callIPC('identity:getBucketResolution', contactId),
    resolveMention: (request: { recordingId: string; sourceName: string; contactId: string | null; method?: string }) =>
      callIPC('identity:resolveMention', request),
    autoSplitBuckets: () => callIPC('identity:autoSplitBuckets'),
    listDecisions: (request) => callIPC('identity:listDecisions', request),
    undoDecision: (id) => callIPC('identity:undoDecision', id),
    listVoiceConflicts: () => callIPC('identity:listVoiceConflicts'),
    resolveVoiceConflict: (id, choice) => callIPC('identity:resolveVoiceConflict', id, choice),
    getQuestionCounts: () => callIPC('identity:getQuestionCounts')
  },

  // Domain Event Listener
  onDomainEvent: (callback: (event: any) => void) => {
    const handler = (_event: any, domainEvent: any) => callback(domainEvent)
    ipcRenderer.on('domain-event', handler)
    return () => {
      ipcRenderer.removeListener('domain-event', handler)
    }
  },

  // Recording Watcher Event Listener
  onRecordingAdded: (callback: (data: { recording: any; count?: number }) => void) => {
    const handler = (_event: any, data: { recording: any; count?: number }) => callback(data)
    ipcRenderer.on('recording:new', handler)
    return () => {
      ipcRenderer.removeListener('recording:new', handler)
    }
  },

  // Clipboard auto-watch push listener
  onClipboardCaptured: (callback: (result: ClipboardCaptureResult) => void) => {
    const handler = (_event: any, result: ClipboardCaptureResult) => callback(result)
    ipcRenderer.on('clipboard:captured', handler)
    return () => {
      ipcRenderer.removeListener('clipboard:captured', handler)
    }
  },

  // Transcription Event Listeners
  onTranscriptionQueued: (callback: (data: { queueItemId: string; recordingId: string; filename?: string }) => void) => {
    const handler = (_event: any, data: { queueItemId: string; recordingId: string; filename?: string }) => callback(data)
    ipcRenderer.on('transcription:queued', handler)
    return () => {
      ipcRenderer.removeListener('transcription:queued', handler)
    }
  },

  onTranscriptionStarted: (callback: (data: { queueItemId?: string; recordingId: string }) => void) => {
    const handler = (_event: any, data: { queueItemId?: string; recordingId: string }) => callback(data)
    ipcRenderer.on('transcription:started', handler)
    return () => {
      ipcRenderer.removeListener('transcription:started', handler)
    }
  },

  onTranscriptionProgress: (callback: (data: { queueItemId: string; progress: number; stage: string }) => void) => {
    const handler = (_event: any, data: { queueItemId: string; progress: number; stage: string }) => callback(data)
    ipcRenderer.on('transcription:progress', handler)
    return () => {
      ipcRenderer.removeListener('transcription:progress', handler)
    }
  },

  onTranscriptionTextAvailable: (callback: (data: { recordingId: string }) => void) => {
    const handler = (_event: unknown, data: { recordingId: string }) => callback(data)
    ipcRenderer.on('transcription:textAvailable', handler)
    return () => ipcRenderer.removeListener('transcription:textAvailable', handler)
  },
  onTranscriptionCompleted: (callback: (data: { queueItemId?: string; recordingId: string }) => void) => {
    const handler = (_event: any, data: { queueItemId?: string; recordingId: string }) => callback(data)
    ipcRenderer.on('transcription:completed', handler)
    return () => {
      ipcRenderer.removeListener('transcription:completed', handler)
    }
  },

  onTranscriptionFailed: (callback: (data: { queueItemId?: string; recordingId: string; error: string }) => void) => {
    const handler = (_event: any, data: { queueItemId?: string; recordingId: string; error: string }) => callback(data)
    ipcRenderer.on('transcription:failed', handler)
    return () => {
      ipcRenderer.removeListener('transcription:failed', handler)
    }
  },

  onTranscriptionCancelled: (callback: (data: { recordingId: string; reason?: string }) => void) => {
    const handler = (_event: any, data: { recordingId: string }) => callback(data)
    ipcRenderer.on('transcription:cancelled', handler)
    return () => {
      ipcRenderer.removeListener('transcription:cancelled', handler)
    }
  },

  onTranscriptionAllCancelled: (callback: (data: { count: number }) => void) => {
    const handler = (_event: any, data: { count: number }) => callback(data)
    ipcRenderer.on('transcription:all-cancelled', handler)
    return () => {
      ipcRenderer.removeListener('transcription:all-cancelled', handler)
    }
  },

  onTranscriptionQueueState: (callback: (state: TranscriptionQueueState) => void) => {
    const handler = (_event: any, state: TranscriptionQueueState) => callback(state)
    ipcRenderer.on('transcription:queueState', handler)
    return () => {
      ipcRenderer.removeListener('transcription:queueState', handler)
    }
  },

  onActivityLogEntry: (callback) => {
    const handler = (_event: any, entry: { type: string; message: string; details?: string; timestamp: string }) =>
      callback(entry)
    ipcRenderer.on('activity-log:entry', handler)
    return () => {
      ipcRenderer.removeListener('activity-log:entry', handler)
    }
  }
}

contextBridge.exposeInMainWorld('electronAPI', electronAPI)

// Type augmentation for the window object
declare global {
  interface Window {
    electronAPI: ElectronAPI
  }
}
