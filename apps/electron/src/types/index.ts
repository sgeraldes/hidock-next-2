/**
 * Database types matching SQLite schema
 *
 * ## Null vs Undefined Convention
 *
 * This codebase follows a consistent pattern for nullable types:
 *
 * **Rule 1: Database Types - Use `field: T | null`**
 * - Fields from database tables use explicit `| null`
 * - SQLite returns `null` for missing column values
 * - Example: `location: string | null`
 *
 * **Rule 2: UI Component Props - Use `field?: T`**
 * - Optional component props use TypeScript optional syntax
 * - Never add `| null` to optional props
 * - Example: `onSubmit?: () => void`
 *
 * **Rule 3: Derived Types - Match the Source**
 * - If deriving from database, use `| null`
 * - If deriving from UI props, use `?:`
 *
 * This convention reduces ambiguity between "missing" (undefined) and
 * "explicitly empty" (null) values, improving type safety.
 */

// =============================================================================
// Re-export store types
// =============================================================================

export * from './stores'
export type { Actionable } from './knowledge'
import type { Actionable } from './knowledge'
export type { FeaturesConfig } from '@/shared/feature-registry'
import type { FeaturesConfig } from '@/shared/feature-registry'
import type { VoiceBackfillConfig } from '@/shared/voice-backfill-schedule'

// =============================================================================
// Existing Types
// =============================================================================

export interface Meeting {
  id: string
  subject: string
  start_time: string
  end_time: string
  location: string | null
  organizer_name: string | null
  organizer_email: string | null
  attendees: string | null // JSON string of attendee array
  description: string | null
  is_recurring: number
  recurrence_rule: string | null
  meeting_url: string | null
  created_at: string
  updated_at: string
  /** 1 for an all-day calendar-DATE event (v32); a WEAK recording-match signal. */
  is_all_day?: number
  /** Named calendar day (YYYY-MM-DD) for all-day events; timezone-independent (v32). */
  all_day_date?: string | null
}

export interface MeetingAttendee {
  name?: string
  email?: string
  status?: string
}

export interface Recording {
  id: string
  filename: string
  original_filename: string | null
  file_path: string
  file_size: number | null
  duration_seconds: number | null
  date_recorded: string
  meeting_id: string | null
  correlation_confidence: number | null
  correlation_method: string | null
  status: 'pending' | 'transcribing' | 'transcribed' | 'error'
  created_at: string
  // Migration fields (for Phase 0 -> Phase 1 migration)
  migration_status: 'pending' | 'migrated' | 'skipped' | 'error' | null
  migrated_to_capture_id: string | null
  migrated_at: string | null
}

export interface Transcript {
  id: string
  recording_id: string
  full_text: string
  language: string
  summary: string | null
  action_items: string | null // JSON string
  topics: string | null // JSON string
  key_points: string | null // JSON string
  sentiment: string | null
  speakers: string | null // JSON string
  word_count: number | null
  transcription_provider: string | null
  transcription_model: string | null
  title_suggestion: string | null
  question_suggestions: string | null // JSON string of suggested questions
  transcription_run_id?: string | null
  diarization_run_id?: string | null
  summary_run_id?: string | null
  title_run_id?: string | null
  meeting_resolution_run_id?: string | null
  diarization_quality_status?: 'high' | 'degraded' | 'failed' | 'unavailable' | null
  diarization_quality?: string | null
  mentioned_people?: string | null
  /** Transcript integrity (v58): see features/library/utils/transcriptIntegrity.ts. */
  integrity_status?: 'ok' | 'suspect' | 'broken' | null
  integrity_json?: string | null
  integrity_version?: number | null
  integrity_accepted_at?: string | null
  /** Transcript validity (v69): 'audio', 'invalid', 'incomplete', 'doubtful' or 'valid' (services/transcript-validity.ts). */
  validity_status?: 'audio' | 'invalid' | 'incomplete' | 'doubtful' | 'valid' | null
  validity_json?: string | null
  validity_version?: number | null
  created_at: string
}

export interface RecordingWithTranscript extends Recording {
  transcript?: Transcript

  // Present when fetched for a specific meeting (recordings:getForMeeting).
  // A capture spanning back-to-back meetings is split into "<base> - Part N",
  // and every overlapping part stays linked — the meeting really does span
  // them. These fields say WHICH part holds the conversation, and the results
  // are ordered by meetingCoverage descending so [0] is that part.
  /** Share of the MEETING window this recording covers (0..1). */
  meetingCoverage?: number
  /** Share of THIS recording that falls inside the meeting (0..1). */
  recordingCoverage?: number
  /** Seconds of overlap with the meeting window. */
  overlapSeconds?: number
  /** Part number when the filename is `<base> - Part N`, else null. */
  partNumber?: number | null
  /** Base name shared with sibling parts, else null. */
  partBaseName?: string | null
}

export interface MeetingDetails {
  meeting: Meeting
  recordings: RecordingWithTranscript[]
  actionables?: Actionable[]
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  sources: string | null // JSON string of source references
  created_at: string
}

export interface QueueItem {
  id: string
  recording_id: string
  status: 'pending' | 'processing' | 'completed' | 'failed'
  attempts: number
  error_message: string | null
  created_at: string
  started_at: string | null
  completed_at: string | null
}

export interface StorageLocationUsage {
  id: 'recordings' | 'transcripts' | 'captures' | 'data'
  path: string
  bytes: number
  files: number
  limitBytes: number | null
  overLimit: boolean
  disk: { totalBytes: number; freeBytes: number } | null
  error: string | null
}

export interface StorageMovePlan {
  folder: 'recordings' | 'transcripts' | 'captures' | 'data'
  from: string
  to: string
  files: number
  bytes: number
  targetFreeBytes: number | null
  targetHasFiles: boolean
  targetHasDatabase?: boolean
  canSwitchWithoutMoving: boolean
  blocker: string | null
}

export interface StorageInfo {
  dataPath: string
  recordingsPath: string
  transcriptsPath: string
  capturesPath: string
  cachePath: string
  databasePath: string
  totalSizeBytes: number
  recordingsCount: number
}

export interface CalendarSettings {
  icsUrl: string
  syncEnabled: boolean
  syncIntervalMinutes: number
  windowPastDays?: number
  windowFutureDays?: number
  lastSyncAt: string | null
}

// B-CAL-004: Error category for calendar sync failures
export type CalendarErrorCategory =
  | 'network'
  | 'parse'
  | 'database'
  | 'validation'
  | 'auth'
  | 'cancelled'
  | 'unknown'

export interface CalendarSyncResult {
  success: boolean
  meetingsCount: number
  error?: string
  errorCategory?: CalendarErrorCategory
  lastSync?: string
  /**
   * The sync did not run inline — startup work was still going, so main started
   * it in the background and calendar:synced will land when it completes. Only a
   * user-initiated ('manual') sync can come back this way.
   */
  queued?: boolean
}

export interface AppConfig {
  processingTasks?: import('../shared/processing-task-settings').ProcessingTaskSelections
  generationProfiles?: import('../shared/generation-profiles').GenerationTaskSelections
  version: string
  storage: {
    dataPath: string
    recordingsPath?: string
    transcriptsPath?: string
    capturesPath?: string
    /** Optional limits in GB per location; absent = no limit. */
    limitsGB?: Partial<Record<'recordings' | 'transcripts' | 'captures' | 'data', number | null>>
  }
  calendar: CalendarSettings
  /**
   * Captures (Settings > Privacy & capture). describeImages: send each pasted,
   * imported or connector image to the vision model for a description and tags
   * (on by default, owner 28-sep-2026; it was always on with no switch).
   */
  identity?: {
    ownerContactId?: string
  }
  capture?: {
    describeImages?: boolean
    autoClipboard?: boolean
  }
  transcription: {
    provider: 'gemini' | 'local-asr' | 'vibevoice' | 'remote-worker' | 'muse-voice' | 'mai-transcribe-2'
    museVoiceApiKey?: string
    maiTranscribeApiKey?: string
    maiTranscribeEndpoint?: string
    transcriptionExecution?: 'local' | 'remote' | 'auto'
    processingDestination?: 'prefer-remote' | 'remote' | 'local' | null
    recordedAudioChannelMode?: 'preserve' | 'mixed'
    remoteAsrModel?: string
    /**
     * Engines to try in order when a transcription fails (16-oct-2026):
     * 'gemini', 'remote:<model>' on the Model Host, 'local:<model>' on this computer.
     * Absent means the measured default (transcription-engine-chain.ts).
     */
    engineChain?: string[]
    /** Extra tries on the same engine per error class; absent classes use the defaults. */
    engineRetries?: Partial<Record<'transient' | 'quota' | 'incomplete' | 'unavailable' | 'credentials' | 'input' | 'unknown', number>>
    /** false: only the first engine runs. Absent means true. */
    engineFallbackEnabled?: boolean
    /** Gemini may re-send a shorter piece when an answer comes back incomplete. Absent means true. */
    splitIncompleteAudio?: boolean
    /** Automatic retry of summaries every provider failed on. Absent fields use src/shared/summary-retry.ts. */
    summaryRetry?: Partial<import('../shared/summary-retry').SummaryRetrySettings>
    geminiApiKey: string
    geminiModel: string
    localAsrPath: string
    localAsrHfToken: string
    localAsrVocabularyFile: string
    localAsrDiarize: boolean
    localAsrNumBeams: number
    speakerLinkingEnabled: boolean
    speakerLinkingPythonPath: string
    speakerLinkingWorkerPath: string
    speakerLinkingMatchThreshold: number
    speakerLinkingMatchMargin: number
    speakerLinkingMinSpeechSeconds: number
    speakerLinkingTimeoutSeconds: number
    /** Share of logical CPUs the diarization worker may use, 1-100. */
    speakerLinkingCpuPercent?: number
    maxConcurrentRecordings?: 1 | 2
    localComputePriority?: 'low' | 'below-normal' | 'normal'
    localModelIdleSeconds?: number
    localComputeAccelerator?: 'auto' | 'cpu'
    resourcePolicyVersion?: number
    pauseLocalOnBattery?: boolean
    pauseLocalWhenBusy?: boolean
    /** Address of the machine that runs the speaker models. Empty = this one. */
    modelHostUrl?: string
    remoteDiarizationModel?: string
    modelHostCertificatePem?: string
    modelHostLocalFallback?: boolean
    /** Token this computer got when it paired with that host. */
    modelHostToken?: string
    /** When the gamestation steps aside: any use, only games, or never. */
    modelHostStepAside?: 'any-use' | 'games' | 'never'
    /** Jev (TypeSafe AI) key; when set, Jev classifies recording value. */
    jevApiKey?: string
    speakerEngine?: 'auto' | 'pyannote-local' | 'onnx-local' | 'signatures-from-turns' | 'model-host' | 'pyannoteai' | 'off'
    /** When voice evidence is computed for older recordings (Settings > Speakers & voices). */
    voiceBackfill?: VoiceBackfillConfig
    speakerSetupFingerprint?: string
    speakerSetupAt?: string
    speakerSetupDismissedFingerprint?: string
    /** Realtime channel the user pinned; absent or null = measure it. */
    liveMicChannel?: 0 | 1 | null
    liveTranscriptionProvider?: 'gemini-live' | 'remote-nemotron' | 'local-nemotron'
    /** Realtime channel measured in an earlier session; a warm start only. */
    liveMicChannelMeasured?: 0 | 1 | null
    autoTranscribe: boolean
    language: string
    /** F16/spec-001 kill-switch (main-process config.ts) — mirrored here only
     *  so Settings can show a hint when the manual backfill runs while live
     *  classification is off; not itself a user-editable Settings field.
     *  Optional (unlike its form-bound siblings above) since it's read
     *  defensively (`=== false`) rather than round-tripped through a form. */
    valueClassificationEnabled?: boolean
    /** Clips shorter than this are not transcribed (Settings > Transcription > Pipeline). */
    minRecordingSeconds?: number
    /** Save the realtime stream as a Library recording. Absent = on. */
    liveSaveRecording?: boolean
  }
  embeddings: {
    provider: 'ollama'
    localCpuPercent?: number
    ollamaBaseUrl: string
    ollamaModel: string
    chunkSize: number
    chunkOverlap: number
  }
  chat: {
    provider: 'gemini' | 'ollama'
    geminiModel: string
    ollamaModel: string
    recordQueries?: boolean
    keepQueryText?: boolean
    maxContextChunks: number
  }
  device: {
    autoConnect: boolean
    autoDownload: boolean
  }
  // Modular features (Track I) — mirror of the main-process shape. `preset`
  // selects a named feature-set; `flags` are sparse per-feature overrides.
  features?: FeaturesConfig
  /** Decisions (Jev): one switch for Jev and one per job. Absent means all on. */
  decisions?: {
    jevEnabled: boolean
    jevValue: boolean
    jevMeetingMatch: boolean
    jevSpeakerNames?: boolean
  }
  /** Settings > Quality checks (mirror of the main-process shape; the main process clamps each value). */
  quality?: {
    quietSoundShare?: number
    quietMinDurationSeconds?: number
    meaningfulWords?: number
    maxWordsPerMinuteOfRecording?: number
    busySoundSeconds?: number
    minWordsPerMinuteOfSound?: number
    reasonProbability?: number
    lowValueMaxSeconds?: number
    maxRetries?: number
    retranscribeScore?: number
    meetingAutoLinkProbability?: number
    meetingAutoLinkMargin?: number
    liveSilenceRms?: number
    samplesPerDay?: number
  }
  ui: {
    /** Library title for sources with no calendar event. */
    /** No longer read (25-sep-2026): the Library never titles a source by its file name. */
    unassignedTitleSource?: 'suggested' | 'filename'
    theme: 'light' | 'dark' | 'system'
    startOfWeek: number
    calendarView: 'day' | 'workweek' | 'week' | 'month'
    hideEmptyMeetings: boolean
    showListView: boolean
    officeHoursStart: number
    officeHoursEnd: number
    workDays: number[]
    chatPlacement?: 'floating' | 'embedded'
    chatPosition?: 'left' | 'right'
    /** Player & notifications (Settings). Defaults are the numbers the app used before. */
    skipSeconds?: number
    playbackSpeeds?: number[]
    defaultPlaybackSpeed?: number
    toastSeconds?: number
    /** Dates, times and numbers (Settings > Display); 'system' follows Windows. */
    locale?: string
  }
}

// =============================================================================
// New Types (Phase 0 - Meeting Intelligence Platform)
// =============================================================================

/**
 * Contact extracted from meeting attendees
 */
export interface Contact {
  id: string
  name: string
  email: string | null
  notes: string | null
  first_seen_at: string
  last_seen_at: string
  meeting_count: number
  created_at: string
}

/**
 * Role a contact has in a meeting
 */
export type ContactRole = 'organizer' | 'attendee'

/**
 * Junction table: Meeting-Contact relationship
 */
export interface MeetingContact {
  meeting_id: string
  contact_id: string
  role: ContactRole
}

/**
 * User-created project for organizing meetings.
 *
 * Canonical type is defined in knowledge.ts with camelCase fields (createdAt, status).
 * The legacy DB-level type (with created_at snake_case) is no longer exported here.
 * All consumers should use the knowledge.ts Project type.
 */
import type { Project } from './knowledge'
export type { Project } from './knowledge'

/**
 * Junction table: Meeting-Project relationship
 */
export interface MeetingProject {
  meeting_id: string
  project_id: string
}

/**
 * Contact with associated meetings
 */
export interface ContactWithMeetings {
  contact: Contact
  meetings: Meeting[]
  totalMeetingTimeMinutes: number
}

/**
 * Project with associated meetings and extracted topics
 */
export interface ProjectWithMeetings {
  project: Project
  meetings: Meeting[]
  topics: string[] // Extracted from transcripts.topics JSON
}

/**
 * Meeting with contact and project associations
 */
export interface MeetingWithAssociations extends Meeting {
  contacts: Contact[]
  projects: Project[]
  recording?: RecordingWithTranscript
}

// =============================================================================
// Output Types
// =============================================================================

/**
 * Available output template identifiers
 */
export type OutputTemplateId = 'meeting_minutes' | 'interview_feedback' | 'project_status' | 'action_items' | 'claude_code_prompt'

/**
 * Output template definition
 */
export interface OutputTemplate {
  id: OutputTemplateId
  name: string
  description: string
}

// =============================================================================
// Recording-Meeting Linking Types
// =============================================================================

/**
 * Meeting candidate for recording linking dialog
 * Transformed from database snake_case to TypeScript camelCase
 */
export interface MeetingCandidate {
  id: string
  recordingId: string
  meetingId: string
  subject: string
  startTime: string
  endTime: string
  confidenceScore: number
  matchReason: string | null
  isAiSelected: boolean
  isUserConfirmed: boolean
  /** Jev's probability that this is the meeting, from what was said; null or absent when Jev was not asked. */
  contentProbability?: number | null
}

/**
 * Result type for IPC operations
 */
export interface RecordingLinkResult {
  success: boolean
  error?: string
}

// =============================================================================
// RAG Filter Types
// =============================================================================

/**
 * Discriminated union for RAG query filtering
 */
export type RAGFilter =
  | { type: 'none' }
  | { type: 'meeting'; meetingId: string }
  | { type: 'contact'; contactId: string }
  | { type: 'project'; projectId: string }
  | { type: 'dateRange'; startDate: string; endDate: string }

// =============================================================================
// Helper Functions
// =============================================================================

// Helper to parse attendees JSON
export function parseAttendees(attendeesJson?: string | null): MeetingAttendee[] {
  if (!attendeesJson) return []
  try {
    const parsed = JSON.parse(attendeesJson)

    // Validate that parsed result is an array
    if (!Array.isArray(parsed)) {
      console.warn('[parseAttendees] Parsed JSON is not an array, returning empty array', { parsed })
      return []
    }

    // Filter out invalid attendee objects
    return parsed.filter((item): item is MeetingAttendee => {
      if (!item || typeof item !== 'object') {
        console.warn('[parseAttendees] Skipping non-object attendee', { item })
        return false
      }
      return true
    })
  } catch (error) {
    console.warn('[parseAttendees] Failed to parse attendees JSON', { error })
    return []
  }
}

// Helper to parse JSON arrays
export function parseJsonArray<T>(json?: string | null): T[] {
  if (!json) return []
  try {
    const parsed = JSON.parse(json)

    // Validate that parsed result is an array
    if (!Array.isArray(parsed)) {
      console.warn('[parseJsonArray] Parsed JSON is not an array, returning empty array', { parsed })
      return []
    }

    return parsed
  } catch (error) {
    console.warn('[parseJsonArray] Failed to parse JSON', { error })
    return []
  }
}

// Helper to serialize array to JSON string
export function serializeJsonArray<T>(array: T[]): string {
  return JSON.stringify(array)
}
