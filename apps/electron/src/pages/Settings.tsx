import { LiveAudioStatusPanel } from '@/components/LiveAudioStatusPanel'
import { RetrievalTraceSettings } from '@/features/settings/RetrievalTraceSettings'
import { useEffect, useState, useCallback, useMemo, useRef, type KeyboardEvent } from 'react'
import {
  Save,
  FolderOpen,
  RefreshCw,
  AlertCircle,
  Eye,
  EyeOff,
  Sparkles,
  MessageSquare,
  PanelRight,
  PanelLeft,
  PanelRightOpen,
  CheckCircle2,
  ExternalLink,
  KeyRound,
  TriangleAlert,
  CalendarDays,
  Workflow,
  Cpu,
  Radio
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { BusyIcon, Working, WorkingValue } from '@/components/ui/working'
import { Input } from '@/components/ui/input'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { useAppStore, useCalendarSyncing, useCalendarManualSyncing } from '@/store/useAppStore'
import { useConfigStore } from '@/store/domain/useConfigStore'
import { useUIStore } from '@/store/ui/useUIStore'
import { formatBytes, cn } from '@/lib/utils'
import { isSavedSecret } from '@/shared/secret-fields'
import { normalizeWeekStart } from '@/lib/calendar-utils'
import { HealthCheck } from '@/components/HealthCheck'
import { ConnectorsSettings } from '@/components/settings/ConnectorsSettings'
import { AIBrainsSettings } from '@/components/settings/AIBrainsSettings'
import { FeaturesSettings } from '@/components/settings/FeaturesSettings'
import { RoutingRules } from '@/components/settings/RoutingRules'
import { PipelineMonitor } from '@/components/layout/PipelineMonitor'
import { ModelHostSettings } from '@/components/settings/ModelHostSettings'
import { LibraryMaintenanceCard } from '@/components/settings/LibraryMaintenanceCard'
import { SpeakerSetupPanel } from '@/components/settings/SpeakerSetupPanel'
import { useFeatureEnabled } from '@/store/useFeatureStore'
import { toast } from '@/components/ui/toaster'
import { LEGACY_GRAPH_DISCLOSURE } from '@/features/library/utils/deletionCopy'
import type { StorageInfo, AppConfig, StorageMovePlan } from '@/types'
import { SettingsNav } from '@/features/settings/SettingsNav'
import { OverviewSection } from '@/features/settings/OverviewSection'
import { AboutSection } from '@/features/settings/AboutSection'
import { ReleasesSection } from '@/features/settings/ReleasesSection'
import { DecisionsSection } from '@/features/settings/DecisionsSection'
import { PipelineSection } from '@/features/settings/PipelineSection'
import { LiveAudioTaskControls, ProcessingTaskControls } from '@/features/settings/ProcessingTaskControls'
import { liveDefaultProvider } from '@/shared/processing-task-settings'
import {
  DEFAULT_SETTINGS_SECTION,
  getSettingsSection,
  isSettingsSectionId,
  sectionFromLegacyHash,
  type SettingsSectionId
} from '@/features/settings/sections'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import { PlayerSection } from '@/features/settings/PlayerSection'
import { appLocale } from '@/lib/locale'
import { DisplaySection } from '@/features/settings/DisplaySection'
import { DeviceStorageCard, StorageUsageLine, useStorageUsage } from '@/features/settings/StorageUsage'
import { StorageMoveConfirm } from '@/features/settings/StorageMoveConfirm'
import { ServiceList } from '@/features/settings/ServiceList'
import { TranscriptionPipelineControls } from '@/features/settings/TranscriptionPipelineControls'
import { RecordingSection } from '@/features/settings/RecordingSection'
import { CalendarPreferences } from '@/features/settings/CalendarPreferences'
import { AudioExecutionSettings, DiarizationCpuShare, OllamaModelFields } from '@/features/settings/ModelFields'
import { RemoteDiarizationSettings } from '@/features/settings/RemoteDiarizationSettings'
import { CloudAsrSettings } from '@/features/settings/CloudAsrSettings'
import { EngineFallbackSettings } from '@/features/settings/EngineFallbackSettings'
import { SummaryRetrySettings } from '@/features/settings/SummaryRetrySettings'
import { VoiceBackfillPanel } from '@/features/settings/VoiceBackfillPanel'
import { IdentityQuestionCounts } from '@/features/settings/IdentityQuestionCounts'
import { AdvancedSettings } from '@/features/settings/AdvancedSettings'
import { SecretsSection } from '@/features/settings/SecretsSection'
import { ShortcutsSection } from '@/features/settings/ShortcutsSection'
import { LibrarySection } from '@/features/settings/LibrarySection'
import { QualitySettings } from '@/features/settings/QualitySettings'
import { OwnerContactPicker } from '@/features/settings/OwnerContactPicker'

// RAG configuration constants — MAX_CONTEXT_CHUNKS must match config.ts default (10)
const RAG_DEFAULTS = {
  MAX_CONTEXT_CHUNKS: 10,
  MIN_CONTEXT_CHUNKS: 1,
  MAX_CONTEXT_CHUNKS_LIMIT: 20
} as const

type StorageFolder = 'recordings' | 'transcripts' | 'captures' | 'data'
type TranscriptionPane = 'pipeline' | 'gemini' | 'local' | 'live' | 'cloud'


const STORAGE_LABELS: Record<StorageFolder, string> = {
  recordings: 'Recordings',
  transcripts: 'Transcripts',
  captures: 'Captures',
  data: 'Data'
}

type SpeakerModelAccess = {
  status: 'granted' | 'token-missing' | 'invalid-token' | 'terms-pending' | 'unavailable'
  model: string
  fallbackModel: string
  account?: string
  message: string
}

/** Transcription providers for the "Provider in use" list. */
const TRANSCRIPTION_PROVIDERS = [
  { value: 'gemini', label: 'Gemini (cloud)', detail: 'Google Gemini transcribes in the cloud with your API key.' },
  { value: 'muse-voice', label: 'Muse Voice Transcribe (cloud)', detail: 'Meta cloud transcription with turn timestamps and per-clip speakers. Requires a Meta API key.' },
  { value: 'mai-transcribe-2', label: 'MAI Transcribe 2 (cloud preview)', detail: 'Azure Speech transcription with word timestamps. Requires an Azure Speech endpoint and key.' },
  { value: 'remote-worker', label: 'Remote worker default', detail: 'Uses the tested ASR engine advertised by the paired worker.' },
  { value: 'local-asr', label: 'Local ASR', detail: 'Cohere ASR on this computer or the selected remote worker.' },
  {
    value: 'vibevoice',
    label: 'VibeVoice',
    detail:
      'microsoft/VibeVoice-ASR runs on this computer: transcription, speakers and timestamps in one pass, language detected. Needs the optional vibevoice install in the ASR MCP project.'
  }
] as const

type ProcessingTab = 'Tasks' | 'Computers' | 'Live audio' | 'Activity'

export function Settings({
  selectedTab,
  onTabChange,
  section,
  onSectionChange,
  onSimulateRule,
  focusSimulation
}: {
  /** The page to show. Without one the whole list renders with no menu (tests, old links). */
  selectedTab?: ProcessingTab
  onTabChange?: (tab: ProcessingTab) => void
  section?: SettingsSectionId
  onSectionChange?: (id: SettingsSectionId) => void
  onSimulateRule?: () => void
  focusSimulation?: boolean
} = {}) {
  const show = (id: SettingsSectionId) => !section || section === id
  // Voice recognition is part of transcription; with it off, its channels are closed.
  const transcriptionEnabled = useFeatureEnabled('transcription')
  // SM-09 fix: Use granular selectors
  const syncCalendar = useAppStore((s) => s.syncCalendar)
  const calendarSyncing = useCalendarSyncing()
  // Gate the control on the USER's own request, not on any sync: the startup
  // mount sync parks on the boot gate for the whole startup window, and gating
  // on it disabled this button during exactly the period the bounded manual
  // path exists to serve.
  const calendarManualSyncing = useCalendarManualSyncing()
  // QA Logs toggle — moved here from the sidebar footer (advanced/dev setting).
  const qaLogsEnabled = useUIStore((s) => s.qaLogsEnabled)
  const setQaLogsEnabled = useUIStore((s) => s.setQaLogsEnabled)
  // Clipboard auto-capture toggle — background poll that adds copied screenshots.
  const autoCaptureScreenshots = useUIStore((s) => s.autoCaptureScreenshots)
  const setAutoCaptureScreenshots = useUIStore((s) => s.setAutoCaptureScreenshots)
  // Chat Placement — Floating (bubble) vs Embedded (docked pane) + preferred edge.
  const chatPlacement = useUIStore((s) => s.chatPlacement)
  const setChatPlacement = useUIStore((s) => s.setChatPlacement)
  const chatPosition = useUIStore((s) => s.chatPosition)
  const setChatPosition = useUIStore((s) => s.setChatPosition)
  const { config, loadConfig, updateConfig, configLoading } = useConfigStore()
  const { usage: storageUsage, reload: reloadStorageUsage } = useStorageUsage()
  const [pendingMove, setPendingMove] = useState<StorageMovePlan | null>(null)
  const [localTab, setLocalTab] = useState<ProcessingTab>('Tasks')
  const processingTab = selectedTab ?? localTab
  const setProcessingTab = onTabChange ?? setLocalTab
  const processing = section === 'processing' || section === 'transcription'
  const currentTab = section === 'transcription' ? 'Rules' : section === 'processing' ? processingTab : null
  const liveProvider = liveDefaultProvider(config?.transcription ?? {}, config?.processingTasks)
  const liveLocalOnly = liveProvider === 'local-nemotron'
  const liveRemote = liveProvider === 'remote-nemotron'
  const liveName = liveLocalOnly ? 'Local stereo engine unavailable' : liveRemote ? 'Remote Nemotron' : 'Gemini Live'
  const [routingLevel, setRoutingLevel] = useState<'Essential' | 'Guided' | 'Advanced'>('Essential')
  const [transcriptionPane, setTranscriptionPane] = useState<TranscriptionPane>('pipeline')
  const [storageInfo, setStorageInfo] = useState<StorageInfo | null>(null)
  const [storageError, setStorageError] = useState<string | null>(null) // B-SET-002: Storage error state
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  // Local form state
  const [icsUrl, setIcsUrl] = useState('')
  const [syncEnabled, setSyncEnabled] = useState(true)
  const [syncInterval, setSyncInterval] = useState(15)
  const [transcriptionProvider, setTranscriptionProvider] = useState<AppConfig['transcription']['provider']>('gemini')
  const [geminiApiKey, setGeminiApiKey] = useState('')
  const [geminiModel, setGeminiModel] = useState('gemini-3.5-transcribe')
  const [localAsrPath, setLocalAsrPath] = useState('')
  const [localAsrHfToken, setLocalAsrHfToken] = useState('')
  const [localAsrVocabularyFile, setLocalAsrVocabularyFile] = useState('vocabulary.json')
  const [localAsrDiarize, setLocalAsrDiarize] = useState(true)
  const [localAsrNumBeams, setLocalAsrNumBeams] = useState(5)
  /** 'auto' | '0' | '1' — kept as a string because the Select is string-valued. */
  const [liveMicChannelSetting, setLiveMicChannelSetting] = useState('auto')
  const [chatProvider, setChatProvider] = useState<'gemini' | 'ollama'>('gemini')
  const [ollamaUrl, setOllamaUrl] = useState('')
  const [showApiKey, setShowApiKey] = useState(false)
  const [storageLoading, setStorageLoading] = useState(false)
  const [storagePaths, setStoragePaths] = useState<Record<StorageFolder, string>>({
    recordings: '',
    transcripts: '',
    captures: '',
    data: ''
  })
  const [savingStorageFolder, setSavingStorageFolder] = useState<StorageFolder | null>(null)
  // C-CHAT: RAG context window — default matches config.ts (10)
  const [ragContextSize, setRagContextSize] = useState<number>(RAG_DEFAULTS.MAX_CONTEXT_CHUNKS)
  const [showHfToken, setShowHfToken] = useState(false)

  // Transcription models are loaded LIVE from the Gemini API (config:listGeminiModels)
  // and filtered to the dedicated non-streaming transcription model. The
  // concrete fallback shows before the live list resolves or when offline.
  const [geminiModels, setGeminiModels] = useState<{ value: string; label: string }[]>([
    { value: 'gemini-3.5-transcribe', label: 'Gemini 3.5 Flash Transcribe' },
  ])
  const [modelsLive, setModelsLive] = useState(false)
  const [modelsLoading, setModelsLoading] = useState(false)
  const [speakerModelAccess, setSpeakerModelAccess] = useState<SpeakerModelAccess | null>(null)
  const [speakerModelAccessChecking, setSpeakerModelAccessChecking] = useState(false)
  const lastAutoCheckedTokenRef = useRef<string | null>(null)
  // The saved value each form field last showed. A later config change (any
  // section saving, a reload) refreshes a field only while it still shows that
  // value, so an edit not saved yet is never thrown away (28-sep-2026: a new
  // Hugging Face token, then the provider choice, were silently reset).
  const syncedFieldsRef = useRef<Record<string, unknown>>({})

  const loadGeminiModels = useCallback(async () => {
    setModelsLoading(true)
    try {
      const res = await window.electronAPI.config.listGeminiModels()
      const data = res?.success ? res.data : res // tolerate either envelope
      if (data?.models?.length) {
        setGeminiModels(data.models)
        setModelsLive(!!data.ok)
      }
    } catch {
      // keep the fallback list (e.g. IPC not yet available before a restart)
    } finally {
      setModelsLoading(false)
    }
  }, [])

  const checkSpeakerModelAccess = useCallback(async () => {
    const token = localAsrHfToken.trim()
    setSpeakerModelAccessChecking(true)
    try {
      const response = await window.electronAPI.config.checkSpeakerModelAccess(token)
      if (response?.success && response.data) {
        setSpeakerModelAccess(response.data as SpeakerModelAccess)
      } else {
        const message = response?.error?.message || 'The app could not check Community-1 access.'
        setSpeakerModelAccess({
          status: 'unavailable',
          model: 'pyannote/speaker-diarization-community-1',
          fallbackModel: 'pyannote/speaker-diarization-3.1',
          message
        })
      }
    } catch (error) {
      setSpeakerModelAccess({
        status: 'unavailable',
        model: 'pyannote/speaker-diarization-community-1',
        fallbackModel: 'pyannote/speaker-diarization-3.1',
        message: error instanceof Error
          ? error.message
          : 'Restart the app once to activate the Community-1 access check.'
      })
    } finally {
      setSpeakerModelAccessChecking(false)
    }
  }, [localAsrHfToken])

  const openSpeakerModelAccess = useCallback(async () => {
    try {
      const response = await window.electronAPI.config.openSpeakerModelAccess()
      if (!response?.success) {
        throw new Error(response?.error?.message || 'The access page could not be opened.')
      }
    } catch (error) {
      toast.error(
        'Could not open Hugging Face',
        error instanceof Error ? error.message : 'Open the Community-1 model page in your browser.'
      )
    }
  }, [])

  useEffect(() => {
    loadGeminiModels()
  }, [loadGeminiModels])

  // Always include the currently-saved model in the options so the <select> can
  // render it even if the live list filtered it out (e.g. a custom/older id).
  const geminiModelOptions = useMemo(() => {
    if (!geminiModel || geminiModels.some((m) => m.value === geminiModel)) return geminiModels
    return [{ value: geminiModel, label: `${geminiModel} (saved)` }, ...geminiModels]
  }, [geminiModels, geminiModel])

  // Validation function for config values
  const validateConfig = useCallback((updates: Partial<AppConfig>): string | null => {
    // Transcription settings validation
    if (updates.transcription) {
      if (
        (updates.transcription.provider === 'local-asr' || updates.transcription.provider === 'vibevoice') &&
        (config?.transcription.transcriptionExecution ?? 'local') === 'local' &&
        !updates.transcription.localAsrPath?.trim()
      ) {
        return 'ASR MCP path is required'
      }
      if (
        updates.transcription.provider === 'local-asr' &&
        (config?.transcription.transcriptionExecution ?? 'local') === 'local' &&
        updates.transcription.localAsrDiarize !== false &&
        !updates.transcription.localAsrHfToken?.trim()
      ) {
        return 'Hugging Face token is required for Local ASR speaker diarization'
      }
      if (
        updates.transcription.localAsrNumBeams !== undefined &&
        (updates.transcription.localAsrNumBeams < 1 || updates.transcription.localAsrNumBeams > 10)
      ) {
        return 'Local ASR beam search must be between 1 and 10'
      }
      if (updates.transcription.geminiApiKey !== undefined && !isSavedSecret(updates.transcription.geminiApiKey)) {
        const apiKey = updates.transcription.geminiApiKey.trim()
        if (apiKey && apiKey.length < 10) {
          return 'API key must be at least 10 characters'
        }
        if (apiKey && !apiKey.startsWith('AIza')) {
          return 'Gemini API keys should start with "AIza". Please verify your key.'
        }
      }
    }

    // Calendar settings validation
    if (updates.calendar) {
      if (updates.calendar.icsUrl !== undefined && !isSavedSecret(updates.calendar.icsUrl)) {
        const url = updates.calendar.icsUrl.trim()
        if (url && !url.startsWith('http')) {
          return 'Calendar URL must start with http:// or https://'
        }
      }
      if (updates.calendar.syncIntervalMinutes !== undefined) {
        const interval = updates.calendar.syncIntervalMinutes
        if (interval < 5 || interval > 120) {
          return 'Sync interval must be between 5 and 120 minutes'
        }
      }
    }

    // Embeddings settings validation
    if (updates.embeddings) {
      if (updates.embeddings.ollamaBaseUrl !== undefined) {
        const url = updates.embeddings.ollamaBaseUrl.trim()
        if (url && !url.startsWith('http')) {
          return 'Ollama URL must start with http:// or https://'
        }
      }
    }

    return null // Valid
  }, [config?.transcription.transcriptionExecution])

  // C-SET: Track form dirty state per section
  const isCalendarDirty = useMemo(() => {
    if (!config) return false
    return (
      icsUrl !== config.calendar.icsUrl ||
      syncEnabled !== config.calendar.syncEnabled ||
      syncInterval !== config.calendar.syncIntervalMinutes
    )
  }, [config, icsUrl, syncEnabled, syncInterval])

  const isTranscriptionDirty = useMemo(() => {
    if (!config) return false
    return (
      transcriptionProvider !== (config.transcription.provider || 'gemini') ||
      geminiApiKey !== config.transcription.geminiApiKey ||
      geminiModel !== (config.transcription.geminiModel || 'gemini-3.5-transcribe') ||
      localAsrPath !== (config.transcription.localAsrPath || '') ||
      localAsrHfToken !== (config.transcription.localAsrHfToken || '') ||
      localAsrVocabularyFile !== (config.transcription.localAsrVocabularyFile || 'vocabulary.json') ||
      localAsrDiarize !== (config.transcription.localAsrDiarize ?? true) ||
      localAsrNumBeams !== (config.transcription.localAsrNumBeams || 5)
    )
  }, [config, transcriptionProvider, geminiApiKey, geminiModel, localAsrPath, localAsrHfToken, localAsrVocabularyFile, localAsrDiarize, localAsrNumBeams])

  const isSpeakerTokenDirty = useMemo(
    () => !!config && localAsrHfToken !== (config.transcription.localAsrHfToken || ''),
    [config, localAsrHfToken]
  )

  const isChatDirty = useMemo(() => {
    if (!config) return false
    return (
      chatProvider !== config.chat.provider ||
      ollamaUrl !== config.embeddings.ollamaBaseUrl ||
      ragContextSize !== config.chat.maxContextChunks
    )
  }, [config, chatProvider, ollamaUrl, ragContextSize])

  // Stable loadConfig with useCallback for dependency array
  const loadConfigStable = useCallback(async () => {
    try {
      setLoadError(null)
      await loadConfig()
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to load settings'
      setLoadError(message)
      toast.error('Failed to Load Settings', message)
    }
  }, [loadConfig])

  useEffect(() => {
    loadConfigStable()
    loadStorageInfo()
  }, [loadConfigStable])

  useEffect(() => {
    if (!config) return
    const synced = syncedFieldsRef.current
    // Show the saved value unless the field holds an edit that is not saved yet.
    const sync = <T,>(key: string, saved: T, set: (update: (current: T) => T) => void) => {
      const first = !(key in synced)
      const previous = synced[key]
      set((current) => (first || Object.is(current, previous) ? saved : current))
      synced[key] = saved
    }
    sync('icsUrl', config.calendar.icsUrl, setIcsUrl)
    sync('syncEnabled', config.calendar.syncEnabled, setSyncEnabled)
    sync('syncInterval', config.calendar.syncIntervalMinutes, setSyncInterval)
    sync('transcriptionProvider', config.transcription.provider || 'gemini', setTranscriptionProvider)
    sync('geminiApiKey', config.transcription.geminiApiKey, setGeminiApiKey)
    sync('geminiModel', config.transcription.geminiModel || 'gemini-3.5-transcribe', setGeminiModel)
    sync('localAsrPath', config.transcription.localAsrPath || '', setLocalAsrPath)
    sync('localAsrHfToken', config.transcription.localAsrHfToken || '', setLocalAsrHfToken)
    sync('localAsrVocabularyFile', config.transcription.localAsrVocabularyFile || 'vocabulary.json', setLocalAsrVocabularyFile)
    sync('localAsrDiarize', config.transcription.localAsrDiarize ?? true, setLocalAsrDiarize)
    sync('localAsrNumBeams', config.transcription.localAsrNumBeams || 5, setLocalAsrNumBeams)
    // undefined means 'measure it'; 0 and 1 are explicit pins. Saves on change, so it always follows config.
    setLiveMicChannelSetting(
      config.transcription.liveMicChannel === 0 || config.transcription.liveMicChannel === 1
        ? String(config.transcription.liveMicChannel)
        : 'auto'
    )
    sync('chatProvider', config.chat.provider, setChatProvider)
    sync('ollamaUrl', config.embeddings.ollamaBaseUrl, setOllamaUrl)
    // C-CHAT: Load RAG context window size
    sync('ragContextSize', config.chat.maxContextChunks, setRagContextSize)
  }, [config])

  useEffect(() => {
    const token = config?.transcription.localAsrHfToken?.trim() || ''
    if (!token || localAsrHfToken.trim() !== token || lastAutoCheckedTokenRef.current === token) return
    lastAutoCheckedTokenRef.current = token
    void checkSpeakerModelAccess()
  }, [checkSpeakerModelAccess, config, localAsrHfToken])

  useEffect(() => {
    if (storageInfo) {
      setStoragePaths({
        recordings: config?.storage?.recordingsPath || storageInfo.recordingsPath || '',
        transcripts: config?.storage?.transcriptsPath || storageInfo.transcriptsPath || '',
        captures: config?.storage?.capturesPath || storageInfo.capturesPath || '',
        data: config?.storage?.dataPath || storageInfo.dataPath || ''
      })
    }
  }, [config?.storage?.dataPath, config?.storage?.recordingsPath, config?.storage?.transcriptsPath, config?.storage?.capturesPath, storageInfo])

  const loadStorageInfo = async () => {
    try {
      setStorageError(null) // B-SET-002: Clear previous error
      setStorageLoading(true)
      const result = await window.electronAPI.storage.getInfo()
      if (result.success && result.data) {
        setStorageInfo(result.data)
      } else {
        // B-SET-002: Surface storage errors to user
        const errorMsg = result.error || 'Failed to load storage info'
        setStorageError(typeof errorMsg === 'string' ? errorMsg : String(errorMsg))
        console.error('Failed to load storage info:', result.error)
      }
    } catch (error) {
      // B-SET-002: Surface storage errors to user
      const errorMsg = error instanceof Error ? error.message : 'Failed to load storage info'
      setStorageError(errorMsg)
      console.error('Failed to load storage info:', error)
    } finally {
      setStorageLoading(false)
    }
  }

  const handleSaveCalendar = async () => {
    if (saving) {
      toast.warning('Please wait', 'Previous save in progress')
      return
    }

    // Store previous values for rollback
    const previousIcsUrl = config?.calendar.icsUrl || ''
    const previousSyncEnabled = config?.calendar.syncEnabled ?? true
    const previousSyncInterval = config?.calendar.syncIntervalMinutes || 15

    const updates = {
      icsUrl,
      syncEnabled,
      syncIntervalMinutes: syncInterval
    }

    // Validate before save - validateConfig accepts any shape
    const validationError = validateConfig({ calendar: updates } as Partial<AppConfig>)
    if (validationError) {
      toast.error('Validation Error', validationError)
      return
    }

    setSaving(true)
    try {
      await updateConfig('calendar', updates)

      toast.success('Settings Saved', 'Calendar settings have been updated')
    } catch (error) {
      // Rollback on error
      setIcsUrl(previousIcsUrl)
      setSyncEnabled(previousSyncEnabled)
      setSyncInterval(previousSyncInterval)

      const message = error instanceof Error ? error.message : 'Failed to save calendar settings'
      toast.error('Save Failed', message)
      console.error('Failed to save calendar settings:', error)
    } finally {
      setSaving(false)
    }
  }

  // Forget the feed link. Meetings already brought in stay in the calendar;
  // nothing new arrives from the feed (28-sep-2026).
  const handleDisconnectCalendar = async () => {
    if (saving) return
    setSaving(true)
    try {
      await updateConfig('calendar', { icsUrl: '' })
      setIcsUrl('')
      toast.success('Calendar feed disconnected', 'Meetings already in the calendar stay.')
    } catch (error) {
      toast.error('Could not disconnect the feed', error instanceof Error ? error.message : undefined)
    } finally {
      setSaving(false)
    }
  }

  // The token saves on its own. It used to ride on the Transcription card's
  // Save button far below, and the green "Access valid" pill above it read like
  // a button, so a new token looked saved and was not (28-sep-2026).
  const handleSaveSpeakerToken = async () => {
    if (saving) return
    setSaving(true)
    try {
      await updateConfig('transcription', { localAsrHfToken: localAsrHfToken.trim() })
      toast.success('Token saved', 'Speaker identification uses the new Hugging Face token.')
    } catch (error) {
      toast.error('Save failed', error instanceof Error ? error.message : 'The token could not be saved.')
    } finally {
      setSaving(false)
    }
  }

  const handleSaveTranscription = async () => {
    if (saving) {
      toast.warning('Please wait', 'Previous save in progress')
      return
    }

    // Store previous values for rollback
    const previousApiKey = config?.transcription.geminiApiKey || ''
    const previousModel = config?.transcription.geminiModel || 'gemini-3.5-transcribe'
    const previousProvider = config?.transcription.provider || 'gemini'
    const previousLocalAsrPath = config?.transcription.localAsrPath || ''
    const previousLocalAsrHfToken = config?.transcription.localAsrHfToken || ''
    const previousLocalAsrVocabularyFile = config?.transcription.localAsrVocabularyFile || 'vocabulary.json'
    const previousLocalAsrDiarize = config?.transcription.localAsrDiarize ?? true
    const previousLocalAsrNumBeams = config?.transcription.localAsrNumBeams || 5

    const updates = {
      provider: transcriptionProvider,
      geminiApiKey,
      geminiModel,
      localAsrPath,
      localAsrHfToken,
      localAsrVocabularyFile,
      localAsrDiarize,
      localAsrNumBeams
    }

    // Validate before save
    const validationError = validateConfig({ transcription: updates } as Partial<AppConfig>)
    if (validationError) {
      toast.error('Validation Error', validationError)
      return
    }

    setSaving(true)
    try {
      if (transcriptionProvider === 'muse-voice' && !config?.transcription.museVoiceApiKey) throw new Error('Configure the Meta API key in Cloud ASR first')
      if (transcriptionProvider === 'mai-transcribe-2' && (!config?.transcription.maiTranscribeApiKey || !config?.transcription.maiTranscribeEndpoint)) throw new Error('Configure the Azure Speech key and endpoint in Cloud ASR first')
      if (transcriptionProvider === 'remote-worker' ||
          (['local-asr', 'vibevoice'].includes(transcriptionProvider) && ['remote', 'auto'].includes(config?.transcription.transcriptionExecution || ''))) {
        const checked = await window.electronAPI.modelHost.testAudio({ provider: transcriptionProvider })
        if (!checked.success) throw new Error(checked.error || 'The selected remote engine is not ready')
      }
      await updateConfig('transcription', updates)

      toast.success(
        'Settings Saved',
        transcriptionProvider === 'local-asr'
          ? 'Transcription provider set to Local ASR'
          : `Transcription provider set to ${transcriptionProvider === 'gemini' ? geminiModel : transcriptionProvider}`
      )
    } catch (error) {
      // Rollback on error
      setTranscriptionProvider(previousProvider)
      setGeminiApiKey(previousApiKey)
      setGeminiModel(previousModel)
      setLocalAsrPath(previousLocalAsrPath)
      setLocalAsrHfToken(previousLocalAsrHfToken)
      setLocalAsrVocabularyFile(previousLocalAsrVocabularyFile)
      setLocalAsrDiarize(previousLocalAsrDiarize)
      setLocalAsrNumBeams(previousLocalAsrNumBeams)

      const message = error instanceof Error ? error.message : 'Failed to save transcription settings'
      toast.error('Save Failed', message)
      console.error('Failed to save transcription settings:', error)
    } finally {
      setSaving(false)
    }
  }

  // F16/spec-003 Part I — Library value classification backfill card.
  // Uses the SAVED config (not the possibly-dirty form fields above) since
  // this reflects what the main process will actually see when the button
  // is clicked — mirrors getProviderConfigFromSettings()'s exact condition.
  const hasJevKey = !!config?.transcription.jevApiKey?.trim()
  const hasValueProvider = useMemo(
    () => hasJevKey || (config?.chat.provider === 'gemini' && !!config?.transcription.geminiApiKey),
    [config, hasJevKey]
  )
  // Jev (TypeSafe AI) key for the value classifier. A draft so typing never
  // saves half a key; Remove clears it (back to the AI provider).
  const [jevKeyDraft, setJevKeyDraft] = useState('')
  const [savingJevKey, setSavingJevKey] = useState(false)
  const handleSaveJevKey = useCallback(async () => {
    const next = jevKeyDraft.trim()
    setSavingJevKey(true)
    try {
      await updateConfig('transcription', { jevApiKey: next })
      setJevKeyDraft('')
      toast.success(next ? 'Jev key saved' : 'Jev key removed')
    } catch (error) {
      toast.error('Could not save the Jev key', String(error))
    } finally {
      setSavingJevKey(false)
    }
  }, [jevKeyDraft, updateConfig])
  const [valueBackfillRunning, setValueBackfillRunning] = useState(false)
  const [valueBackfillProgress, setValueBackfillProgress] = useState<{
    processed: number
    total: number
    marked: number
    failed: number
  } | null>(null)
  const [valueBackfillRemaining, setValueBackfillRemaining] = useState(0)

  useEffect(() => {
    let cancelledEffect = false
    window.electronAPI?.valueBackfill?.getStatus().then((res) => {
      if (cancelledEffect || !res?.success || !res.data) return
      setValueBackfillRunning(res.data.running)
      setValueBackfillRemaining(res.data.remaining)
    })

    const unsubProgress = window.electronAPI?.valueBackfill?.onProgress((progress) => {
      setValueBackfillRunning(true)
      setValueBackfillProgress(progress)
    })
    const unsubComplete = window.electronAPI?.valueBackfill?.onComplete((result) => {
      setValueBackfillRunning(false)
      setValueBackfillProgress(result)
      setValueBackfillRemaining(Math.max(0, result.total - result.processed))
      if (result.stopped === 'auth') {
        toast.error('Jev rejected the key', 'Nothing more was rated. Paste the key again in this card and scan.')
        return
      }
      toast.success(
        result.cancelled ? 'Classification cancelled' : 'Classification complete',
        `${result.processed} classified · ${result.marked} marked low-value` +
          (result.failed > 0 ? ` · ${result.failed} failed (retried on the next scan).` : '.')
      )
    })

    return () => {
      cancelledEffect = true
      unsubProgress?.()
      unsubComplete?.()
    }
  }, [])

  const handleStartValueBackfill = useCallback(async () => {
    setValueBackfillRunning(true)
    try {
      const res = await window.electronAPI.valueBackfill.start()
      if (!res?.success || !res.started) {
        setValueBackfillRunning(false)
        if (res?.reason === 'no-provider') {
          toast.error('No AI provider configured', 'Configure an AI provider above first.')
        } else if (res?.reason !== 'already-running') {
          toast.error('Could not start classification', res?.error || 'Unknown error')
        }
      }
    } catch (error) {
      setValueBackfillRunning(false)
      toast.error('Could not start classification', error instanceof Error ? error.message : 'Unknown error')
    }
  }, [])

  // Maintenance card: mark every evaluation outdated, then the usual scan evaluates them again.
  const handleRescanWithJev = useCallback(async () => {
    const res = await window.electronAPI.maintenance.markEvaluationsOutdated()
    if (!res?.success) throw new Error('Could not mark the evaluations outdated.')
    await handleStartValueBackfill()
  }, [handleStartValueBackfill])

  const handleCancelValueBackfill = useCallback(async () => {
    try {
      await window.electronAPI.valueBackfill.cancel()
    } catch (error) {
      console.error('Failed to cancel value backfill:', error)
    }
  }, [])

  const handleSaveChat = async () => {
    if (saving) {
      toast.warning('Please wait', 'Previous save in progress')
      return
    }

    // Store previous values for rollback
    const previousChatProvider = config?.chat.provider || 'gemini'
    const previousOllamaUrl = config?.embeddings.ollamaBaseUrl || ''
    const previousContextSize = config?.chat.maxContextChunks || RAG_DEFAULTS.MAX_CONTEXT_CHUNKS

    const chatUpdates = {
      provider: chatProvider,
      maxContextChunks: ragContextSize
    }

    const embeddingsUpdates = {
      ollamaBaseUrl: ollamaUrl
    }

    // Validate before save
    const validationError = validateConfig({
      chat: chatUpdates,
      embeddings: embeddingsUpdates
    } as Partial<AppConfig>)
    if (validationError) {
      toast.error('Validation Error', validationError)
      return
    }

    setSaving(true)
    try {
      // Save both sections atomically using Promise.all to prevent partial state
      await Promise.all([
        updateConfig('chat', chatUpdates),
        updateConfig('embeddings', embeddingsUpdates)
      ])

      toast.success('Settings Saved', `Chat provider set to ${chatProvider}`)
    } catch (error) {
      // Rollback on error - both sections revert
      setChatProvider(previousChatProvider)
      setOllamaUrl(previousOllamaUrl)
      setRagContextSize(previousContextSize)
      // Reload config from backend to ensure consistency after partial failure
      try { await loadConfig() } catch { /* best effort reload */ }

      const message = error instanceof Error ? error.message : 'Failed to save chat settings'
      toast.error('Save Failed', message)
      console.error('Failed to save chat settings:', error)
    } finally {
      setSaving(false)
    }
  }

  const handleStoragePathChange = (folder: StorageFolder, value: string) => {
    setStoragePaths((prev) => ({ ...prev, [folder]: value }))
  }

  const getCurrentStoragePath = (folder: StorageFolder): string => {
    if (folder === 'recordings') {
      return config?.storage?.recordingsPath || storageInfo?.recordingsPath || ''
    }
    if (folder === 'transcripts') {
      return config?.storage?.transcriptsPath || storageInfo?.transcriptsPath || ''
    }
    if (folder === 'captures') {
      return config?.storage?.capturesPath || storageInfo?.capturesPath || ''
    }
    return config?.storage?.dataPath || storageInfo?.dataPath || ''
  }

  const saveStoragePath = async (folder: StorageFolder, rawPath: string) => {
    if (!config) return

    const nextPath = rawPath.trim()
    if (!nextPath) {
      toast.error('Invalid Folder', 'Folder path cannot be empty')
      setStoragePaths((prev) => ({ ...prev, [folder]: getCurrentStoragePath(folder) }))
      return
    }

    if (nextPath === getCurrentStoragePath(folder)) return

    // A new folder is a decision, not a save: plan it and let the person
    // choose to move the files, switch without moving, or cancel.
    setSavingStorageFolder(folder)
    try {
      const planned = await window.electronAPI.storage.planMove?.(folder, nextPath)
      if (!planned?.success || !planned.data) throw new Error(planned?.error ?? 'Could not check the new folder')
      setPendingMove(planned.data)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to check the storage folder'
      toast.error(`Could not change the ${STORAGE_LABELS[folder].toLowerCase()} folder`, message)
      setStoragePaths((prev) => ({ ...prev, [folder]: getCurrentStoragePath(folder) }))
    } finally {
      setSavingStorageFolder(null)
    }
  }

  const finishStorageChange = async () => {
    setPendingMove(null)
    await loadConfig()
    await loadStorageInfo()
    reloadStorageUsage()
  }

  const cancelStorageChange = (folder: StorageFolder) => {
    setPendingMove(null)
    setStoragePaths((prev) => ({ ...prev, [folder]: getCurrentStoragePath(folder) }))
  }

  const handleSelectStorageFolder = async (folder: StorageFolder) => {
    if (!window.electronAPI.storage.selectFolder) {
      toast.error(
        'Restart Required',
        'The folder picker was added to the Electron preload API. Restart the app once to use Browse.'
      )
      return
    }

    try {
      const result = await window.electronAPI.storage.selectFolder(storagePaths[folder] || getCurrentStoragePath(folder))
      if (!result.success) {
        toast.error('Folder Selection Failed', result.error || 'Could not open folder picker')
        return
      }
      if (!result.data) return

      setStoragePaths((prev) => ({ ...prev, [folder]: result.data! }))
      await saveStoragePath(folder, result.data)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not open folder picker'
      toast.error('Folder Selection Failed', message)
    }
  }

  const handleStoragePathKeyDown = (_folder: StorageFolder, event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.currentTarget.blur()
    }
  }

  // Loading state: placeholders shaped like the page, no words on screen (owner, 2-oct-2026)
  if (configLoading) {
    return (
      <div className="h-full p-6">
        <Working label="Loading settings" shape="page" rows={6} />
      </div>
    )
  }

  // Error state with retry
  if (loadError) {
    return (
      <div className="flex flex-col items-center justify-center h-full p-6">
        <AlertCircle className="h-12 w-12 text-destructive mb-4" />
        <h2 className="text-xl font-semibold mb-2">Failed to Load Settings</h2>
        <p className="text-muted-foreground mb-4 text-center max-w-md">{loadError}</p>
        <Button onClick={loadConfigStable}>
          <RefreshCw className="h-4 w-4 mr-2" />
          Retry
        </Button>
      </div>
    )
  }

  const activeSection = section ? getSettingsSection(section) : null

  const liveChannelControl = (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
      <div className="min-w-0">
        <p className="text-sm font-medium">Live microphone channel</p>
        <p className="text-xs text-muted-foreground">
          Which of the device&apos;s two channels is your microphone, used to label live
          turns as you or them. Measured automatically; pin it if the labels come out
          swapped.
        </p>
      </div>
      <Select
        value={liveMicChannelSetting}
        disabled={saving}
        onValueChange={async (value) => {
          try {
            // `null`, not `undefined`: saveConfig deep-merges and
            // skips undefined, so "auto" used to leave the old pin
            // in place and this control could only ever pin, never
            // release. Clearing the measured value too is what makes
            // it measure again instead of reusing a bad reading.
            await updateConfig('transcription', {
              liveMicChannel: value === 'auto' ? null : (Number(value) as 0 | 1),
              ...(value === 'auto' ? { liveMicChannelMeasured: null } : {}),
            })
            setLiveMicChannelSetting(value)
            toast.success('Saved', 'Applies to the next live session.')
          } catch (error) {
            toast.error('Could not save', String(error))
          }
        }}
      >
        <SelectTrigger className="w-56" aria-label="Live microphone channel">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="auto">Measure automatically</SelectItem>
          <SelectItem value="0">Left channel</SelectItem>
          <SelectItem value="1">Right channel</SelectItem>
        </SelectContent>
      </Select>
    </div>

  )

  const pageBody = (
      <div className={cn('flex-1 overflow-auto p-6',
        (section === 'processing' || section === 'transcription') && 'mb-16')}>
        <div className={cn('mx-auto space-y-6', section === 'processing' || section === 'transcription'
          ? 'max-w-5xl' : activeSection ? 'max-w-3xl' : 'max-w-2xl')}>
          {activeSection && (
            <header className="space-y-1">
              {(section === 'processing' || section === 'transcription') && <p className="text-xs text-muted-foreground">Settings / Processing</p>}
              <h2 className="text-2xl font-semibold">{processing ? 'Processing' : activeSection.label}</h2>
              <p className="text-sm text-muted-foreground">{section === 'transcription' ? 'Decide which engine can run each job and what happens when the first route is unavailable.' : activeSection.description}</p>
            </header>
          )}

          {section === 'overview' && <OverviewSection storageInfo={storageInfo} onNavigate={(id) => onSectionChange?.(id)} />}
          {section === 'releases' && <ReleasesSection />}
          {section === 'decisions' && <DecisionsSection />}
          {section === 'pipeline' && <PipelineSection />}
          {section === 'player' && <PlayerSection />}
          {section === 'display' && <DisplaySection />}
          {section === 'recording' && <RecordingSection />}
          {section === 'about' && <AboutSection storageInfo={storageInfo} />}

          {show('features') && (
            <>
            {/* Modular features (Track I) — preset selector. The `features` anchor is
                the deep-link target of FeatureDisabledPage's "Enable in Settings". */}
            <div id="features">
              <FeaturesSettings onNavigate={(id) => onSectionChange?.(id)} />
            </div>
            </>
          )}

          {show('assistant') && (
            <>
            {/* Assistant — Chat Placement */}
            <Card>
              <CardHeader>
                <CardTitle>Assistant</CardTitle>
                <CardDescription>Choose how the AI assistant appears while you work</CardDescription>
              </CardHeader>
              <CardContent className="space-y-5">
                {/* Placement: Floating (bubble) vs Embedded (docked pane) */}
                <div className="space-y-2">
                  <span className="text-sm font-medium">Chat placement</span>
                  <div
                    role="group"
                    aria-label="Chat placement"
                    className="inline-flex rounded-lg border border-input bg-muted/40 p-0.5"
                  >
                    <button
                      type="button"
                      aria-pressed={chatPlacement === 'floating'}
                      onClick={() => setChatPlacement('floating')}
                      className={cn(
                        'flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
                        chatPlacement === 'floating'
                          ? 'bg-background font-medium text-foreground shadow-sm'
                          : 'text-muted-foreground hover:text-foreground'
                      )}
                    >
                      <MessageSquare className="h-4 w-4" aria-hidden="true" />
                      Floating
                    </button>
                    <button
                      type="button"
                      aria-pressed={chatPlacement === 'embedded'}
                      onClick={() => setChatPlacement('embedded')}
                      className={cn(
                        'flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
                        chatPlacement === 'embedded'
                          ? 'bg-background font-medium text-foreground shadow-sm'
                          : 'text-muted-foreground hover:text-foreground'
                      )}
                    >
                      <PanelRightOpen className="h-4 w-4" aria-hidden="true" />
                      Embedded
                    </button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {chatPlacement === 'floating'
                      ? 'A chat bubble floats over the app; click it to open the assistant. Pin it to embed it as a docked pane.'
                      : 'The assistant is docked as a pane in the Library, collapsible to a side rail. Unpin it to float.'}
                  </p>
                </div>

                {/* Position: Left / Right edge */}
                <div className="space-y-2">
                  <span className="text-sm font-medium">Position</span>
                  <div
                    role="group"
                    aria-label="Chat position"
                    className="inline-flex rounded-lg border border-input bg-muted/40 p-0.5"
                  >
                    <button
                      type="button"
                      aria-pressed={chatPosition === 'left'}
                      onClick={() => setChatPosition('left')}
                      className={cn(
                        'flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
                        chatPosition === 'left'
                          ? 'bg-background font-medium text-foreground shadow-sm'
                          : 'text-muted-foreground hover:text-foreground'
                      )}
                    >
                      <PanelLeft className="h-4 w-4" aria-hidden="true" />
                      Left
                    </button>
                    <button
                      type="button"
                      aria-pressed={chatPosition === 'right'}
                      onClick={() => setChatPosition('right')}
                      className={cn(
                        'flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
                        chatPosition === 'right'
                          ? 'bg-background font-medium text-foreground shadow-sm'
                          : 'text-muted-foreground hover:text-foreground'
                      )}
                    >
                      <PanelRight className="h-4 w-4" aria-hidden="true" />
                      Right
                    </button>
                  </div>
                  <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                    Sets the bubble corner and the docked pane&apos;s edge.
                  </p>
                </div>
              </CardContent>
            </Card>
            </>
          )}

          {show('calendar') && (
            <>
            {/* Calendar Settings */}
            <Card>
              <CardHeader>
                <CardTitle>Calendar</CardTitle>
                <CardDescription>
                  How the calendar looks and how often every calendar source syncs. The sources
                  themselves (Microsoft 365, a calendar feed) are in Connectors.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="flex items-center gap-4">
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      id="syncEnabled"
                      checked={syncEnabled}
                      onChange={(e) => setSyncEnabled(e.target.checked)}
                      disabled={saving}
                      aria-label="Enable auto-sync"
                      className="rounded"
                    />
                    <label htmlFor="syncEnabled" className="text-sm">
                      Auto-sync enabled
                    </label>
                  </div>

                  <div className="flex items-center gap-2">
                    <label htmlFor="syncInterval" className="text-sm">Every</label>
                    <Input
                      id="syncInterval"
                      type="number"
                      min={5}
                      max={120}
                      value={syncInterval}
                      onChange={(e) => {
                        const val = parseInt(e.target.value)
                        if (isNaN(val)) return
                        // Clamp to valid range
                        setSyncInterval(Math.min(120, Math.max(5, val)))
                      }}
                      onKeyDown={(e) => e.key === 'Enter' && handleSaveCalendar()}
                      disabled={saving}
                      aria-label="Sync interval in minutes"
                      className="w-20"
                    />
                    <span className="text-sm">minutes</span>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <label htmlFor="startOfWeek" className="text-sm">Week starts on</label>
                  <select
                    id="startOfWeek"
                    aria-label="Week starts on"
                    className="rounded-md border border-input bg-background px-2 py-1 text-sm"
                    value={normalizeWeekStart(config?.ui?.startOfWeek)}
                    onChange={(e) => {
                      void updateConfig('ui', { startOfWeek: Number(e.target.value) }).catch((err: unknown) =>
                        toast.error('Could not change the first day of the week', err instanceof Error ? err.message : undefined)
                      )
                    }}
                  >
                    <option value={1}>Monday</option>
                    <option value={0}>Sunday</option>
                    <option value={6}>Saturday</option>
                  </select>
                </div>

                <CalendarPreferences />

                <div className="flex items-center gap-2">
                  <Button
                    onClick={handleSaveCalendar}
                    disabled={saving || !isCalendarDirty}
                    aria-label="Save calendar settings"
                  >
                    <Save className="h-4 w-4 mr-2" aria-hidden="true" />
                    {isCalendarDirty ? 'Save' : 'Saved'}
                  </Button>
                </div>
              </CardContent>
            </Card>
            </>
          )}

          {show('connectors') && (
            <>
            {/* Connectors (Layer 2): external-system integrations */}
            <ConnectorsSettings
              extra={[
                {
                  item: {
                    id: 'ics-feed',
                    label: 'Calendar feed (ICS)',
                    status: config?.calendar.icsUrl ? 'Set up' : 'Not set up',
                    tone: config?.calendar.icsUrl ? 'ok' : 'off',
                    icon: CalendarDays
                  },
                  content: (
                    <div className="space-y-4" data-testid="ics-feed-connector">
                      <div>
                        <h3 className="text-lg font-semibold">Calendar feed (ICS)</h3>
                        <p className="mt-0.5 text-sm text-muted-foreground">
                          For a calendar that only publishes an ICS link (Google, iCloud, a published Outlook
                          calendar). With Microsoft 365 connected you do not need it for Outlook.
                        </p>
                      </div>
                      <div>
                        <label htmlFor="icsUrl" className="text-sm font-medium">ICS Calendar URL</label>
                        <Input
                          id="icsUrl"
                          type="url"
                          placeholder={isSavedSecret(icsUrl) ? 'Calendar link saved. Paste a new one to replace it' : 'https://outlook.office365.com/owa/calendar/.../calendar.ics'}
                          value={isSavedSecret(icsUrl) ? '' : icsUrl}
                          onChange={(e) => setIcsUrl(e.target.value)}
                          onKeyDown={(e) => e.key === 'Enter' && handleSaveCalendar()}
                          disabled={saving}
                          aria-label="ICS Calendar URL"
                          aria-describedby="icsUrl-description"
                          className="mt-1"
                        />
                        <p id="icsUrl-description" className="text-xs text-muted-foreground mt-1">
                          Publish your Outlook calendar and paste the ICS link here
                        </p>
                      </div>

                      <div className="flex items-center gap-2">
                        <Button
                          onClick={handleSaveCalendar}
                          disabled={saving || !isCalendarDirty}
                          aria-label="Save calendar settings"
                        >
                          <Save className="h-4 w-4 mr-2" aria-hidden="true" />
                          {isCalendarDirty ? 'Save' : 'Saved'}
                        </Button>
                        <Button
                          variant="outline"
                          onClick={() => syncCalendar('manual')}
                          disabled={calendarManualSyncing || saving}
                          aria-label="Sync calendar now"
                        >
                          <RefreshCw className={`h-4 w-4 mr-2 ${calendarSyncing ? 'animate-spin' : ''}`} aria-hidden="true" />
                          Sync Now
                        </Button>
                        {config?.calendar.icsUrl && (
                          <Button
                            variant="ghost"
                            onClick={handleDisconnectCalendar}
                            disabled={saving}
                            className="text-muted-foreground hover:text-red-600"
                          >
                            Disconnect
                          </Button>
                        )}
                        {config?.calendar.lastSyncAt && (
                          <span className="text-xs text-muted-foreground ml-2">
                            Last synced: {new Date(config.calendar.lastSyncAt).toLocaleString(appLocale())}
                          </span>
                        )}
                      </div>
                    </div>
                  )
                }
              ]}
            />
            </>
          )}

          {show('ai-providers') && (
            <>
            {/* AI Brains (H10): pick which AI provider powers analysis/chat/outputs */}
            <AIBrainsSettings />
            </>
          )}

          {processing && (
            <div className="flex flex-wrap gap-2 border-b border-border" aria-label="Processing settings">
              {(['Tasks', 'Computers', 'Rules', 'Live audio', 'Activity'] as const).map(tab => (
                <button key={tab} type="button" aria-pressed={currentTab === tab}
                  className={cn('px-3 py-2 text-sm', currentTab === tab
                    ? 'border-b-2 border-primary text-primary' : 'text-muted-foreground hover:text-foreground')}
                  onClick={() => {
                    if (tab === 'Rules') return onSectionChange?.('transcription')
                    setProcessingTab(tab)
                    if (!onTabChange && section !== 'processing') onSectionChange?.('processing')
                  }}>{tab}</button>
              ))}
            </div>
          )}
          {currentTab === 'Activity' && <>
            <PipelineMonitor inline />
            <Button variant="outline" onClick={() => useUIStore.getState().setActivityLogExpanded(true)}>Open activity log</Button>
          </>}
          {currentTab === 'Computers' && <ModelHostSettings />}
          {currentTab === 'Tasks' && <ProcessingTaskControls openLive={() => setProcessingTab('Live audio')}
            navigate={onSectionChange} liveName={liveName} simulate={onSimulateRule} />}
          {currentTab === 'Live audio' && <>
            <LiveAudioStatusPanel />
            <Card>
            <CardHeader><CardTitle>Streaming settings</CardTitle>
              <CardDescription>Configured provider · {liveName}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {liveLocalOnly && (
                <p className="text-sm text-amber-500">Live stereo requires a compatible engine. Capture continues for file processing.</p>
              )}
              {!liveLocalOnly && liveRemote && (
                <p className="text-sm text-muted-foreground">Paired Nemotron processes the two source tracks independently.</p>
              )}
              {liveChannelControl}
              <LiveAudioTaskControls />
            </CardContent>
            </Card>
          </>}
          {section === 'transcription' && <RoutingRules level={routingLevel} onLevelChange={setRoutingLevel} focusSimulation={focusSimulation} />}
          {show('transcription') && (!section || routingLevel === 'Advanced') && (
            <>
            {/* Transcription Settings */}
            <Card>
              <CardHeader>
                <CardTitle>Transcription</CardTitle>
                <CardDescription>What happens to each recording, and the services that transcribe it.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <ServiceList
                  label="Transcription"
                  selected={transcriptionPane}
                  onSelect={(id) => setTranscriptionPane(id as TranscriptionPane)}
                  items={[
                    { id: 'pipeline', label: 'Pipeline', status: config?.transcription.autoTranscribe === false ? 'Manual' : 'Automatic', tone: 'ok', icon: Workflow },
                    { id: 'gemini', label: 'Gemini', status: transcriptionProvider === 'gemini' ? 'Default' : isSavedSecret(geminiApiKey) || geminiApiKey ? 'Set up' : 'Not set up', tone: transcriptionProvider === 'gemini' ? 'ok' : 'off', icon: Sparkles },
                    { id: 'cloud', label: 'Cloud ASR', status: ['muse-voice', 'mai-transcribe-2'].includes(transcriptionProvider) ? 'Selected' : 'Optional', tone: 'off', icon: Sparkles },
                    { id: 'local', label: 'Local ASR & VibeVoice', status: transcriptionProvider === 'local-asr' || transcriptionProvider === 'vibevoice' ? 'Default' : localAsrPath ? 'Set up' : 'Not set up', tone: transcriptionProvider === 'local-asr' || transcriptionProvider === 'vibevoice' ? 'ok' : 'off', icon: Cpu },
                    { id: 'live', label: 'Live transcription', status: liveName, tone: 'off', icon: Radio }
                  ]}
                >
                <div className="space-y-4">
                {transcriptionPane === 'cloud' && <CloudAsrSettings />}
                {transcriptionPane === 'pipeline' && (
                <>
                <div>
                  <label htmlFor="transcriptionProvider" className="text-sm font-medium">Default service</label>
                  <select
                    id="transcriptionProvider"
                    value={transcriptionProvider}
                    onChange={(e) => setTranscriptionProvider(e.target.value as typeof transcriptionProvider)}
                    disabled={saving}
                    aria-describedby="transcriptionProvider-description"
                    className="mt-1 w-full max-w-sm rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus:outline-hidden focus:ring-2 focus:ring-ring focus:ring-offset-2"
                  >
                    {TRANSCRIPTION_PROVIDERS.map((provider) => (
                      <option key={provider.value} value={provider.value}>
                        {provider.label}
                      </option>
                    ))}
                  </select>
                  <p id="transcriptionProvider-description" className="mt-1 text-xs text-muted-foreground">
                    {TRANSCRIPTION_PROVIDERS.find((provider) => provider.value === transcriptionProvider)?.detail}
                    {' '}Each service keeps its own settings in its item on the left.
                  </p>
                </div>
                <TranscriptionPipelineControls />
                <EngineFallbackSettings />
                <SummaryRetrySettings />
                <div className="space-y-1">
                  <label htmlFor="recordedAudioChannelMode" className="text-sm font-medium">Stored audio channels</label>
                  <select id="recordedAudioChannelMode" value={config?.transcription.recordedAudioChannelMode ?? 'preserve'}
                    disabled={saving} aria-describedby="recordedAudioChannelMode-description"
                    className="w-full max-w-sm rounded-md border border-input bg-background px-3 py-2 text-sm"
                    onChange={async event => {
                      const recordedAudioChannelMode = event.target.value as 'preserve' | 'mixed'
                      setSaving(true)
                      try { await updateConfig('transcription', { recordedAudioChannelMode }) }
                      catch { toast.error('Could not save audio channel mode', 'The previous setting remains in effect.') }
                      finally { setSaving(false) }
                    }}>
                    <option value="preserve">Preserve separate channels</option>
                    <option value="mixed">Mix channels together</option>
                  </select>
                  <p id="recordedAudioChannelMode-description" className="text-xs text-muted-foreground">
                    For two-channel files, preserve transcribes each source separately. Channel 1 and Channel 2 remain
                    unknown sources unless their roles are recorded; a microphone source never identifies a person automatically.
                    Applies to future processing; original audio is preserved.
                  </p>
                </div>
                </>
                )}

                {transcriptionPane === 'gemini' && (
                <section aria-labelledby="gemini-settings-heading" className="space-y-4 rounded-xl border border-border p-4">
                  <h3 id="gemini-settings-heading" className="flex items-center gap-2 text-sm font-semibold">
                    Gemini
                    {transcriptionProvider === 'gemini' && (
                      <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[10px] font-medium text-primary">In use</span>
                    )}
                  </h3>
                    <div>
                      <label htmlFor="geminiApiKey" className="text-sm font-medium">Gemini API Key</label>
                      <div className="relative mt-1">
                        <Input
                          id="geminiApiKey"
                          type={showApiKey ? 'text' : 'password'}
                          placeholder={isSavedSecret(geminiApiKey) ? 'Key saved. Paste a new one to replace it' : 'Enter your Gemini API key'}
                          value={isSavedSecret(geminiApiKey) ? '' : geminiApiKey}
                          onChange={(e) => setGeminiApiKey(e.target.value)}
                          onKeyDown={(e) => e.key === 'Enter' && handleSaveTranscription()}
                          disabled={saving}
                          aria-label="Gemini API Key"
                          aria-describedby="geminiApiKey-description"
                          className="pr-10"
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="absolute right-1 top-1/2 -translate-y-1/2 h-7 w-7 p-0"
                          onClick={() => setShowApiKey(!showApiKey)}
                          aria-label={showApiKey ? 'Hide API key' : 'Show API key'}
                          tabIndex={-1}
                        >
                          {showApiKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                        </Button>
                      </div>
                      <p id="geminiApiKey-description" className="text-xs text-muted-foreground mt-1">
                        Get your API key from{' '}
                        <a
                          href="https://aistudio.google.com/app/apikey"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-primary hover:underline"
                        >
                          Google AI Studio
                        </a>
                      </p>
                    </div>

                    <div>
                      <label htmlFor="geminiModel" className="text-sm font-medium">Transcription Model</label>
                      <select
                        id="geminiModel"
                        value={geminiModel}
                        onChange={(e) => setGeminiModel(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && handleSaveTranscription()}
                        disabled={saving}
                        aria-label="Transcription Model"
                        aria-describedby="geminiModel-description"
                        className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus:outline-hidden focus:ring-2 focus:ring-ring focus:ring-offset-2"
                      >
                        {geminiModelOptions.map((model) => (
                          <option key={model.value} value={model.value}>
                            {model.label}
                          </option>
                        ))}
                      </select>
                      <p id="geminiModel-description" className="text-xs text-muted-foreground mt-1">
                        {modelsLoading
                          ? <WorkingValue label="Loading available models" className="w-48" />
                          : modelsLive
                            ? 'Live list from your Gemini API key (audio-capable models only).'
                            : 'Showing built-in defaults — add/verify your API key to load the live model list.'}
                      </p>
                    </div>
                </section>
                )}

                {transcriptionPane === 'local' && (
                <section aria-labelledby="local-asr-settings-heading" className="space-y-4 rounded-xl border border-border p-4">
                  <h3 id="local-asr-settings-heading" className="flex items-center gap-2 text-sm font-semibold">
                    Local ASR and VibeVoice
                    {(transcriptionProvider === 'local-asr' || transcriptionProvider === 'vibevoice') && (
                      <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[10px] font-medium text-primary">In use</span>
                    )}
                  </h3>
                    <div>
                      <label htmlFor="localAsrPath" className="text-sm font-medium">ASR MCP Path</label>
                      <div className="mt-1 flex gap-2">
                        <Input
                          id="localAsrPath"
                          value={localAsrPath}
                          onChange={(e) => setLocalAsrPath(e.target.value)}
                          onKeyDown={(e) => e.key === 'Enter' && handleSaveTranscription()}
                          disabled={saving}
                          placeholder="Choose the folder with mcp_runner.py"
                          aria-label="ASR MCP project path"
                          aria-describedby="localAsrPath-description"
                          className="font-mono text-xs"
                        />
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={saving}
                          onClick={async () => {
                            const picked = await window.electronAPI?.storage?.selectFolder?.(localAsrPath || undefined)
                            if (picked?.success && picked.data) setLocalAsrPath(picked.data)
                          }}
                        >
                          Browse
                        </Button>
                      </div>
                      <p id="localAsrPath-description" className="text-xs text-muted-foreground mt-1">
                        Folder containing mcp_runner.py from the ASR MCP project
                      </p>
                    </div>

                    <div>
                      <label htmlFor="localAsrVocabularyFile" className="text-sm font-medium">Vocabulary File</label>
                      <Input
                        id="localAsrVocabularyFile"
                        value={localAsrVocabularyFile}
                        onChange={(e) => setLocalAsrVocabularyFile(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && handleSaveTranscription()}
                        disabled={saving}
                        aria-label="Local ASR vocabulary file"
                        aria-describedby="localAsrVocabularyFile-description"
                        className="mt-1 font-mono text-xs"
                      />
                      <p id="localAsrVocabularyFile-description" className="text-xs text-muted-foreground mt-1">
                        Relative or absolute JSON correction file. Leave empty to disable corrections.
                      </p>
                    </div>

                    <div className="flex items-center gap-4">
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          id="localAsrDiarize"
                          checked={localAsrDiarize}
                          onChange={(e) => setLocalAsrDiarize(e.target.checked)}
                          disabled={saving}
                          aria-label="Enable speaker diarization"
                          className="rounded"
                        />
                        <label htmlFor="localAsrDiarize" className="text-sm">
                          Speaker diarization
                        </label>
                      </div>

                      <div className="flex items-center gap-2">
                        <label htmlFor="localAsrNumBeams" className="text-sm">Beams</label>
                        <Input
                          id="localAsrNumBeams"
                          type="number"
                          min={1}
                          max={10}
                          value={localAsrNumBeams}
                          onChange={(e) => {
                            const val = parseInt(e.target.value, 10)
                            if (!isNaN(val)) setLocalAsrNumBeams(Math.min(10, Math.max(1, val)))
                          }}
                          onKeyDown={(e) => e.key === 'Enter' && handleSaveTranscription()}
                          disabled={saving}
                          aria-label="Local ASR beam search width"
                          className="w-20"
                        />
                      </div>
                    </div>
                </section>
                )}

                {transcriptionPane === 'live' && liveChannelControl}

                {transcriptionPane !== 'live' && <><AudioExecutionSettings provider={transcriptionProvider} /><RemoteDiarizationSettings /><DiarizationCpuShare /></>}
                {transcriptionPane !== 'live' && (
                <Button
                  onClick={handleSaveTranscription}
                  disabled={saving || !isTranscriptionDirty}
                  aria-label="Save transcription settings"
                >
                  <Save className="h-4 w-4 mr-2" aria-hidden="true" />
                  {isTranscriptionDirty ? 'Save' : 'Saved'}
                </Button>
                )}
                </div>
                </ServiceList>
              </CardContent>
            </Card>
            </>
          )}

          {show('speakers') && (
            <>
            <OwnerContactPicker />
            {transcriptionEnabled && (
            <Card data-testid="speakers-and-voices">
              <CardHeader>
                <CardTitle>Speakers &amp; voices</CardTitle>
                <CardDescription>
                  How HiDock separates speakers and recognizes known voices on this computer.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <VoiceBackfillPanel />
                <IdentityQuestionCounts />
                <section
                  aria-labelledby="speaker-model-heading"
                  className="rounded-xl bg-muted/45 p-4 shadow-sm"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h3 id="speaker-model-heading" className="text-sm font-semibold">
                        Speaker identification model
                      </h3>
                      <p className="mt-1 max-w-prose text-xs text-muted-foreground">
                        Runs locally before transcription to keep the same voice linked across recordings. Community-1
                        requires a Hugging Face token whose account has accepted the model&apos;s contact-sharing conditions.
                      </p>
                    </div>
                    <div
                      role="status"
                      aria-live="polite"
                      aria-label={speakerModelAccessChecking ? 'Checking access' : undefined}
                      title={speakerModelAccessChecking ? 'Checking access' : undefined}
                      aria-busy={speakerModelAccessChecking || undefined}
                      className={cn(
                        'inline-flex max-w-full items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium',
                        speakerModelAccess?.status === 'granted'
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : speakerModelAccess?.status === 'invalid-token' || speakerModelAccess?.status === 'terms-pending'
                            ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                            : 'bg-background text-muted-foreground'
                      )}
                    >
                      {speakerModelAccessChecking ? (
                        <BusyIcon className="h-3.5 w-3.5 shrink-0" />
                      ) : speakerModelAccess?.status === 'granted' ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      ) : speakerModelAccess?.status === 'invalid-token' || speakerModelAccess?.status === 'terms-pending' ? (
                        <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      ) : (
                        <KeyRound className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      )}
                      {!speakerModelAccessChecking && (
                        <span className="truncate">
                          {speakerModelAccess?.status === 'granted'
                            ? isSpeakerTokenDirty ? 'Access valid · not saved yet' : 'Community-1 ready'
                            : speakerModelAccess?.status === 'terms-pending'
                              ? 'Acceptance required'
                              : speakerModelAccess?.status === 'invalid-token'
                                ? 'Token rejected'
                                : speakerModelAccess?.status === 'unavailable'
                                  ? 'Check unavailable'
                                  : localAsrHfToken.trim()
                                    ? 'Not checked'
                                    : 'Token required'}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="mt-4">
                    <label htmlFor="localAsrHfToken" className="text-sm font-medium">Hugging Face Token</label>
                    <div className="relative mt-1">
                      <Input
                        id="localAsrHfToken"
                        type={showHfToken ? 'text' : 'password'}
                        placeholder={isSavedSecret(localAsrHfToken) ? 'Token saved. Paste a new one to replace it' : 'hf_xxxxxxxxxxxxxxxxxxxx'}
                        value={isSavedSecret(localAsrHfToken) ? '' : localAsrHfToken}
                        onChange={(event) => {
                          setLocalAsrHfToken(event.target.value)
                          setSpeakerModelAccess(null)
                          lastAutoCheckedTokenRef.current = null
                        }}
                        onKeyDown={(event) => event.key === 'Enter' && isSpeakerTokenDirty && handleSaveSpeakerToken()}
                        disabled={saving}
                        aria-label="Hugging Face token for speaker identification"
                        aria-describedby="localAsrHfToken-description speaker-model-access-detail"
                        className="pr-10"
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="absolute right-1 top-1/2 h-7 w-7 -translate-y-1/2 p-0"
                        onClick={() => setShowHfToken(!showHfToken)}
                        aria-label={showHfToken ? 'Hide token' : 'Show token'}
                        tabIndex={-1}
                      >
                        {showHfToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </Button>
                    </div>
                    <p id="localAsrHfToken-description" className="mt-1 text-xs text-muted-foreground">
                      The token is checked only against fixed huggingface.co endpoints and is never shown in status text.
                    </p>
                  </div>

                  <p
                    id="speaker-model-access-detail"
                    className={cn(
                      'mt-3 text-xs',
                      speakerModelAccess?.status === 'invalid-token' || speakerModelAccess?.status === 'terms-pending'
                        ? 'text-amber-800 dark:text-amber-300'
                        : 'text-muted-foreground'
                    )}
                  >
                    {speakerModelAccess?.message ||
                      'Access has not been checked yet. Until Community-1 is available, the app records the actual fallback model in the Tools metadata.'}
                    {speakerModelAccess?.account ? ` Hugging Face account: ${speakerModelAccess.account}.` : ''}
                    {speakerModelAccess?.status === 'granted' && isSpeakerTokenDirty
                      ? ' Click Save token to make it the active token.'
                      : ''}
                  </p>

                  <div className="mt-4 flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      onClick={handleSaveSpeakerToken}
                      disabled={saving || !isSpeakerTokenDirty}
                      data-testid="save-speaker-token"
                    >
                      {isSpeakerTokenDirty ? 'Save token' : 'Token saved'}
                    </Button>
                    <Button type="button" variant="outline" size="sm" onClick={openSpeakerModelAccess}>
                      <ExternalLink className="mr-2 h-4 w-4" aria-hidden="true" />
                      Review model access
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={checkSpeakerModelAccess}
                      disabled={speakerModelAccessChecking}
                    >
                      <RefreshCw
                        className={cn('mr-2 h-4 w-4', speakerModelAccessChecking && 'animate-spin')}
                        aria-hidden="true"
                      />
                      Check again
                    </Button>
                  </div>
                </section>
                <div className="mt-6">
                  <SpeakerSetupPanel />
                </div>
              </CardContent>
            </Card>
            )}

            </>
          )}

          {show('decisions') && (
            <>
            {/* Library value classification (F16/spec-003) */}
            <Card>
              <CardHeader>
                <CardTitle>Find low-value recordings</CardTitle>
                <CardDescription>
                  The AI reads the transcript of each recording you haven&apos;t rated yet and judges whether the
                  conversation is actually useful — or noise, like personal chatter, a call where nobody showed up, or
                  background audio picked up by mistake. Recordings judged as noise get a Low-value or Garbage badge in
                  the Library, and from then on — going forward — they are left out of Assistant answers, the Context
                  Graph, and action-item extraction. Nothing is deleted, and ratings you set yourself are never changed —
                  you can re-rate any recording from its row menu. Uses Jev (TypeSafe AI) when its key is set below,
                  otherwise your configured AI provider (one request per recording); runs in the background, and you can
                  cancel and resume anytime.
                </CardDescription>
                {/* RE-3 — scope the promise honestly: the exclusion applies going
                    forward to content this version rates + attributes; it does not
                    retroactively pull already-woven graph facts from recordings an
                    earlier version analyzed. */}
                <p className="mt-1 px-6 text-xs text-muted-foreground">{LEGACY_GRAPH_DISCLOSURE}</p>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="space-y-1.5">
                  <label htmlFor="jev-api-key" className="text-sm font-medium">Jev API key (TypeSafe AI)</label>
                  <div className="flex items-center gap-2">
                    <Input
                      id="jev-api-key"
                      aria-describedby="jev-api-key-help"
                      type="password"
                      autoComplete="off"
                      value={jevKeyDraft}
                      onChange={(e) => setJevKeyDraft(e.target.value)}
                      placeholder={hasJevKey ? 'Key saved. Paste a new one to replace it' : 'Paste your key from typesafe.ai'}
                      className="max-w-sm"
                    />
                    <Button
                      variant="outline"
                      onClick={handleSaveJevKey}
                      disabled={savingJevKey || (!jevKeyDraft.trim() && !hasJevKey)}
                    >
                      {jevKeyDraft.trim() || !hasJevKey ? 'Save key' : 'Remove key'}
                    </Button>
                  </div>
                  <p id="jev-api-key-help" className="text-xs text-muted-foreground">
                    {hasJevKey
                      ? 'Jev rates recordings. It sends a transcript excerpt, the summary and the meeting subject to api.typesafe.ai. '
                      : 'Without a key, the AI provider above rates recordings. '}
                    The key is stored encrypted on this computer.
                  </p>
                </div>
                {!hasValueProvider && (
                  <p className="text-xs text-muted-foreground">Add a Jev key or configure an AI provider above to enable.</p>
                )}
                {config?.transcription.valueClassificationEnabled === false && (
                  <p className="text-xs text-muted-foreground">
                    Automatic rating of newly transcribed recordings is turned off in your config
                    (valueClassificationEnabled) — this manual scan still works.
                  </p>
                )}
                <div className="flex items-center gap-2">
                  <Button
                    onClick={handleStartValueBackfill}
                    disabled={!hasValueProvider || valueBackfillRunning}
                    aria-label="Scan library for low-value recordings"
                    aria-busy={valueBackfillRunning || undefined}
                    title={valueBackfillRunning ? 'Scanning' : undefined}
                  >
                    {valueBackfillRunning && <BusyIcon className="mr-2" />}
                    {valueBackfillRunning
                      ? 'Scan unrated recordings'
                      : valueBackfillRemaining > 0
                        ? `Resume scan (${valueBackfillRemaining} left)`
                        : 'Scan unrated recordings'}
                  </Button>
                  {valueBackfillRunning && (
                    <Button variant="outline" onClick={handleCancelValueBackfill} aria-label="Cancel scan">
                      Cancel
                    </Button>
                  )}
                </div>
                {(valueBackfillRunning || valueBackfillProgress) && (
                  <p className="text-xs text-muted-foreground" aria-live="polite">
                    {valueBackfillProgress
                      ? `Checked ${valueBackfillProgress.processed} of ${valueBackfillProgress.total} recordings · ${valueBackfillProgress.marked} marked low-value`
                      : <WorkingValue label="Starting the scan" className="w-40" />}
                  </p>
                )}
              </CardContent>
            </Card>
            </>
          )}

          {show('maintenance') && (
            <>
            <LibraryMaintenanceCard
              onRescanWithJev={handleRescanWithJev}
              rescanAvailable={hasJevKey}
              rescanRunning={valueBackfillRunning}
            />
            </>
          )}

          {show('assistant') && (
            <>
            {/* Chat Settings */}
            <Card>
              <CardHeader>
                <CardTitle>Chat / RAG</CardTitle>
                <CardDescription>Configure chat provider for querying meetings</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <RetrievalTraceSettings />
                <div>
                  <label id="chatProvider-label" className="text-sm font-medium">Chat Provider</label>
                  <div className="flex gap-2 mt-2" role="group" aria-labelledby="chatProvider-label">
                    <Button
                      variant={chatProvider === 'gemini' ? 'default' : 'outline'}
                      onClick={() => setChatProvider('gemini')}
                      onKeyDown={(e) => e.key === 'Enter' && setChatProvider('gemini')}
                      disabled={saving}
                      aria-label="Use Gemini chat provider"
                      aria-pressed={chatProvider === 'gemini'}
                    >
                      Gemini
                    </Button>
                    <Button
                      variant={chatProvider === 'ollama' ? 'default' : 'outline'}
                      onClick={() => setChatProvider('ollama')}
                      onKeyDown={(e) => e.key === 'Enter' && setChatProvider('ollama')}
                      disabled={saving}
                      aria-label="Use Ollama local chat provider"
                      aria-pressed={chatProvider === 'ollama'}
                    >
                      Ollama (Local)
                    </Button>
                  </div>
                </div>

                {chatProvider === 'ollama' && (
                  <div>
                    <label htmlFor="ollamaUrl" className="text-sm font-medium">Ollama URL</label>
                    <Input
                      id="ollamaUrl"
                      type="url"
                      placeholder="http://localhost:11434"
                      value={ollamaUrl}
                      onChange={(e) => setOllamaUrl(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && handleSaveChat()}
                      disabled={saving}
                      aria-label="Ollama base URL"
                      aria-describedby="ollamaUrl-description"
                      className="mt-1"
                    />
                    <p id="ollamaUrl-description" className="text-xs text-muted-foreground mt-1">
                      URL of your local Ollama server
                    </p>
                    <div className="mt-3">
                      <OllamaModelFields />
                    </div>
                  </div>
                )}

                {/* C-CHAT: RAG Context Window Size */}
                <div>
                  <label htmlFor="ragContextSize" className="text-sm font-medium">
                    RAG Context Window
                  </label>
                  <Input
                    id="ragContextSize"
                    type="number"
                    min={1}
                    max={20}
                    value={ragContextSize}
                    onChange={(e) => {
                      const val = parseInt(e.target.value, 10)
                      if (!isNaN(val)) {
                        setRagContextSize(Math.min(20, Math.max(1, val)))
                      }
                    }}
                    onKeyDown={(e) => e.key === 'Enter' && handleSaveChat()}
                    disabled={saving}
                    aria-label="RAG context window size"
                    aria-describedby="ragContextSize-description"
                    className="mt-1"
                  />
                  <p id="ragContextSize-description" className="text-xs text-muted-foreground mt-1">
                    Number of knowledge chunks to retrieve for context (1-20). Default: 10
                  </p>
                </div>

                <Button
                  onClick={handleSaveChat}
                  disabled={saving || !isChatDirty}
                  aria-label="Save chat settings"
                >
                  <Save className="h-4 w-4 mr-2" aria-hidden="true" />
                  {isChatDirty ? 'Save' : 'Saved'}
                </Button>
              </CardContent>
            </Card>
            </>
          )}

          {show('storage') && (
            <>
            {/* Storage */}
            <Card>
              <CardHeader>
                <CardTitle>Storage</CardTitle>
                <CardDescription>Local data storage information</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {/* Storage loading indicator */}
                {storageLoading && !storageInfo && (
                  <Working label="Loading storage info" shape="lines" rows={4} />
                )}
                {/* B-SET-002: Storage error with retry button */}
                {storageError && (
                  <div className="flex items-center gap-3 p-3 rounded-md bg-destructive/10 text-destructive border border-destructive/20">
                    <AlertCircle className="h-5 w-5 shrink-0" />
                    <div className="flex-1 text-sm">{storageError}</div>
                    <Button variant="outline" size="sm" onClick={loadStorageInfo}>
                      <RefreshCw className="h-3 w-3 mr-1" />
                      Retry
                    </Button>
                  </div>
                )}
                {storageInfo && (
                  <>
                    <div className="grid grid-cols-2 gap-4 text-sm">
                      <div>
                        <p className="text-muted-foreground">HiDock on this computer</p>
                        <p className="font-medium">
                          {formatBytes(
                            storageUsage ? storageUsage.reduce((sum, u) => sum + u.bytes, 0) : storageInfo.totalSizeBytes
                          )}
                        </p>
                      </div>
                      <div>
                        <p className="text-muted-foreground">Recordings</p>
                        <p className="font-medium">{storageInfo.recordingsCount.toLocaleString(appLocale())}</p>
                      </div>
                    </div>
                    <DeviceStorageCard />

                    <div className="space-y-3 text-sm">
                      {([
                        ['recordings', 'Recordings'],
                        ['transcripts', 'Transcripts'],
                        ['captures', 'Captures'],
                        ['data', 'Data']
                      ] as const).map(([folder, label]) => (
                        <div key={folder} className="flex items-center gap-2 p-2 bg-muted/50 rounded">
                          <div className="flex-1 min-w-0">
                            <label htmlFor={`${folder}Path`} className="text-muted-foreground text-xs">
                              {label}
                            </label>
                            <Input
                              id={`${folder}Path`}
                              value={storagePaths[folder]}
                              onChange={(e) => handleStoragePathChange(folder, e.target.value)}
                              onBlur={(e) => saveStoragePath(folder, e.target.value)}
                              onKeyDown={(e) => handleStoragePathKeyDown(folder, e)}
                              disabled={savingStorageFolder === folder}
                              className="mt-1 h-8 font-mono text-xs"
                              title={storagePaths[folder]}
                              aria-label={`${label} folder path`}
                            />
                            <StorageUsageLine
                              usage={storageUsage?.find((u) => u.id === folder)}
                              onLimitSaved={reloadStorageUsage}
                            />
                            {pendingMove?.folder === folder && (
                              <StorageMoveConfirm
                                plan={pendingMove}
                                onDone={() => void finishStorageChange()}
                                onCancel={() => cancelStorageChange(folder)}
                              />
                            )}
                          </div>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => handleSelectStorageFolder(folder)}
                            disabled={savingStorageFolder === folder}
                            aria-label={`Select ${label.toLowerCase()} folder`}
                          >
                            {savingStorageFolder === folder ? (
                              <RefreshCw className="h-4 w-4 animate-spin" />
                            ) : (
                              <FolderOpen className="h-4 w-4" />
                            )}
                          </Button>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </CardContent>
            </Card>
            </>
          )}

          {show('privacy') && (
            <>
            {/* Capture — turning ambient inputs (clipboard screenshots) into knowledge. */}
            <Card>
              <CardHeader>
                <CardTitle>Capture</CardTitle>
                <CardDescription>Bring screenshots into your knowledge library</CardDescription>
              </CardHeader>
              <CardContent>
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <label htmlFor="autoCaptureScreenshotsToggle" className="text-sm font-medium">
                      Auto-capture screenshots from clipboard
                    </label>
                    <p className="text-xs text-muted-foreground mt-1">
                      Watch the clipboard and automatically add copied screenshots as image
                      captures. You can always paste (<code>Ctrl/Cmd+V</code>) to add one manually,
                      even with this off.
                    </p>
                  </div>
                  <Switch
                    id="autoCaptureScreenshotsToggle"
                    checked={autoCaptureScreenshots}
                    onCheckedChange={setAutoCaptureScreenshots}
                    aria-label="Auto-capture screenshots from clipboard"
                  />
                </div>
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <label htmlFor="describeImagesToggle" className="text-sm font-medium">
                      Describe images with AI
                    </label>
                    <p className="text-xs text-muted-foreground mt-1">
                      Each pasted, imported or connector image is sent to Google Gemini with your key for a
                      description and tags, so you can search it by what it shows. Off: images are kept but
                      not described, and are found only by their name.
                    </p>
                  </div>
                  <Switch
                    id="describeImagesToggle"
                    checked={config?.capture?.describeImages !== false}
                    onCheckedChange={(on) => {
                      void updateConfig('capture', { describeImages: on }).catch((err: unknown) =>
                        toast.error('Could not change image descriptions', err instanceof Error ? err.message : undefined)
                      )
                    }}
                    aria-label="Describe images with AI"
                  />
                </div>
                {/* One key with Settings > Storage, where it is changed and moved (owner rule, 28-sep-2026). */}
                <div className="flex items-center justify-between gap-4" data-testid="captures-folder">
                  <div className="min-w-0">
                    <p className="text-sm font-medium">Where captures are kept</p>
                    <p className="mt-1 truncate font-mono text-xs" title={storageInfo?.capturesPath}>
                      {config?.storage?.capturesPath || storageInfo?.capturesPath || 'The artifacts folder inside the data folder'}
                    </p>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => onSectionChange?.('storage')}>
                    Change in Storage
                  </Button>
                </div>
              </CardContent>
            </Card>
            </>
          )}

          {show('secrets') && <SecretsSection onNavigate={(id) => onSectionChange?.(id)} />}

          {show('library') && <LibrarySection />}

          {show('shortcuts') && <ShortcutsSection />}

          {show('developer') && (
            <>
            {/* Developer / Advanced — QA logging lives here now (it used to sit in the
                always-visible sidebar footer, which the product owner flagged). */}
            <Card>
              <CardHeader>
                <CardTitle>Developer</CardTitle>
                <CardDescription>Advanced diagnostics and logging</CardDescription>
              </CardHeader>
              <CardContent>
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <label htmlFor="qaLogsToggle" className="text-sm font-medium">
                      QA Logs
                    </label>
                    <p className="text-xs text-muted-foreground mt-1">
                      Emit verbose <code>[QA-MONITOR]</code> diagnostics to the console. For
                      debugging only — leave off for normal use.
                    </p>
                  </div>
                  <Switch
                    id="qaLogsToggle"
                    checked={qaLogsEnabled}
                    onCheckedChange={setQaLogsEnabled}
                    aria-label="Enable QA diagnostic logs"
                  />
                </div>
              </CardContent>
            </Card>
            <AdvancedSettings />
            </>
          )}

          {show('maintenance') && (
            <>
            {/* Health Check & Advanced Operations */}
            <HealthCheck />
            </>
          )}

          {show('quality') && <QualitySettings />}
        </div>
      </div>
  )

  // Without a section (the whole page, as tests render it) there is no menu.
  if (!section) {
    return (
      <div className="flex flex-col h-full">
        <header className="border-b px-6 py-4">
          <h1 className="text-2xl font-bold">Settings</h1>
        </header>
        {pageBody}
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row">
      <SettingsNav active={section} onSelect={(id) => {
        if (!onTabChange && id === 'processing') setProcessingTab('Tasks')
        onSectionChange?.(id)
      }} />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{pageBody}</div>
    </div>
  )
}

/**
 * The /settings route: /settings/<section> opens one page with the menu. The old
 * single-page anchors (/settings#features) redirect to their section.
 */
function SettingsPage() {
  const { section } = useParams()
  const location = useLocation()
  const navigate = useNavigate()
  const legacy = sectionFromLegacyHash(location.hash)

  useEffect(() => {
    if (legacy) navigate(`/settings/${legacy}`, { replace: true })
  }, [legacy, navigate])

  const active = legacy ?? (isSettingsSectionId(section) ? section : DEFAULT_SETTINGS_SECTION)
  const tab = new URLSearchParams(location.search).get('tab')
  return <Settings section={active}
    selectedTab={tab === 'activity' ? 'Activity' : tab === 'computers' ? 'Computers' : tab === 'live' ? 'Live audio' : 'Tasks'}
    onTabChange={next => navigate('/settings/processing' + (next === 'Tasks' ? '' :
      next === 'Computers' ? '?tab=computers' : next === 'Activity' ? '?tab=activity' : '?tab=live'))}
    onSectionChange={(id) => navigate(`/settings/${id}`)}
    onSimulateRule={() => navigate('/settings/transcription?focus=simulation')}
    focusSimulation={new URLSearchParams(location.search).get('focus') === 'simulation'} />
}

export default SettingsPage
