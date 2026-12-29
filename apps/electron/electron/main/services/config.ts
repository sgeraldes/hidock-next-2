import { isRetiredTranscriptionProvider, type RetiredAsrNotice, type TranscriptionProvider } from '../../../src/shared/transcription-providers'
import { REMOTE_ASR_MODELS } from '../../../src/shared/asr-models'
import { app, safeStorage } from 'electron'
import { isDeviceValidationLaunch } from '../recovery-mode'
import { join } from 'path'
import { homedir } from 'os'
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  openSync,
  fsyncSync,
  closeSync,
} from 'fs'
import type { BrainId, BrainTask } from './brains/types'
import { getBrainCredentialStore } from './brains/brain-credential-store'
import type { FeaturesConfig } from '../../../src/shared/feature-registry'
import { DEFAULT_FEATURES_CONFIG } from '../../../src/shared/feature-registry'
import { emptyPipelineConfig, type PipelineConfig } from '../../../src/shared/pipeline-config'
import { DEFAULT_VOICE_BACKFILL, type VoiceBackfillConfig } from '../../../src/shared/voice-backfill-schedule'
import type { SummaryRetrySettings } from '../../../src/shared/summary-retry'
import { applyRagSettings } from './rag-settings'
import { applyQualityRules } from './quality-rules'
import { DEFAULT_QUALITY_RULES, type QualityConfig } from './quality-rules'
import { applyCalendarWindow } from './calendar-window'
import { CURRENT_GEMINI_CHAT_MODEL, CURRENT_GEMINI_TRANSCRIPTION_MODEL } from './gemini-model-ids'

/** Best-effort fsync of a path (file or directory). Silently skips where the FS
 *  or platform doesn't support it (e.g. directory fsync on Windows) — durability
 *  is a hardening, never a correctness dependency. Mirrors BrainCredentialStore. */
function fsyncPath(path: string, mode: string): void {
  try {
    const fd = openSync(path, mode)
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
    /* fsync unsupported / unavailable — ignore */
  }
}

/**
 * Atomically write config.json: write a UNIQUELY-named sibling temp file, fsync
 * it, then rename it over the target (and fsync the directory where supported).
 * An interrupted/partial write lands in the temp file and can NEVER corrupt the
 * real config.json (rename is atomic on the same filesystem). Mirrors
 * BrainCredentialStore.persist() so both files use the same durability contract.
 * THROWS on failure (temp cleaned up) so the caller can compensate.
 */
function writeConfigAtomically(path: string, contents: string): void {
  const dir = join(path, '..')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const unique = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`
  const tmp = `${path}.${unique}.tmp`
  try {
    writeFileSync(tmp, contents)
    fsyncPath(tmp, 'r+') // durably flush the temp bytes before the rename commits
    renameSync(tmp, path)
    fsyncPath(dir, 'r') // durably flush the rename (best-effort; no-op on Windows)
  } catch (err) {
    // Clean up our unique temp so a failed write doesn't leak scratch files.
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      /* ignore cleanup failure */
    }
    throw err
  }
}

// CS-007: Encrypt sensitive config values at rest using Electron safeStorage.
// Two of them now: the calendar's ICS URL and the model host's pairing token.
// The token lets whoever holds it send audio to that host and read the result
// back, so it is a credential and it does not sit in a plaintext file next to
// the settings.
//
// When the operating system offers no encryption at all, the value is written
// as is: losing a pairing or a key there is worse, and safeStorage decides. When
// encryption is available but fails, the save fails instead of quietly writing
// plain text (review 28-sep-2026).
function encryptSensitive(value: string): string {
  if (!value) return value
  if (!safeStorage.isEncryptionAvailable()) {
    console.warn('[Config] This system offers no encryption; a secret is stored as plain text in config.json.')
    return value
  }
  try {
    return '__enc__' + safeStorage.encryptString(value).toString('base64')
  } catch (err) {
    throw new Error(
      `The key or token could not be encrypted, so it was not saved: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    )
  }
}

/**
 * Ciphertext that could not be decrypted at load, by field. The field loads as
 * "not set" and its original ciphertext is written back unchanged on save, so a
 * damaged keychain never turns into a re-encrypted ciphertext used as the
 * credential. A new value typed by the person replaces it.
 */
const undecryptedSecrets = new Map<string, string>()

function decryptSensitive(value: string, field: string): string {
  undecryptedSecrets.delete(field)
  if (!value.startsWith('__enc__')) return value
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(Buffer.from(value.slice(7), 'base64'))
    }
  } catch (err) {
    console.error(`[Config] Could not decrypt ${field}; it reads as not set until replaced:`, err)
  }
  undecryptedSecrets.set(field, value)
  return ''
}

/** What goes to disk for a secret field: the encrypted value, or the kept ciphertext. */
function secretForDisk<T extends string | undefined>(value: T, field: string): T | string {
  if (value) return encryptSensitive(value)
  return undecryptedSecrets.get(field) ?? value
}

export interface AppConfig {
  version: string
  storage: {
    dataPath: string
    recordingsPath?: string
    transcriptsPath?: string
    /** Images and imported files (Privacy & capture, Storage). Empty: <dataPath>/artifacts. */
    capturesPath?: string
    /**
     * Optional limits in GB per location (Settings > Storage); absent = no
     * limit. Over the recordings limit, auto-download pauses.
     */
    limitsGB?: Partial<Record<'recordings' | 'transcripts' | 'captures' | 'data', number | null>>
  }
  calendar: {
    icsUrl: string
    syncEnabled: boolean
    syncIntervalMinutes: number
    /** Days every calendar source reads back and ahead (calendar-window.ts). */
    windowPastDays?: number
    windowFutureDays?: number
    lastSyncAt: string | null
  }
  transcription: {
    provider: TranscriptionProvider
    retiredAsrNotice?: RetiredAsrNotice | null
    museVoiceApiKey?: string
    maiTranscribeApiKey?: string
    maiTranscribeEndpoint?: string
    transcriptionExecution?: 'local' | 'remote' | 'auto'
    remoteAsrModel?: string
    /**
     * Engines to try in order when a transcription fails (16-oct-2026):
     * 'gemini' or 'remote:<model>' on the Model Host.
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
    summaryRetry?: Partial<SummaryRetrySettings>
    geminiApiKey: string
    geminiModel: string
    localAsrHfToken: string
    localAsrDiarize: boolean
    // Persistent acoustic speaker linking. This is not authentication and does
    // not require a dedicated enrollment recording: validated diarized speech
    // builds an anonymous voice memory opportunistically across recordings.
    speakerLinkingEnabled: boolean
    speakerLinkingPythonPath: string
    speakerLinkingWorkerPath: string
    speakerLinkingMatchThreshold: number
    speakerLinkingMatchMargin: number
    speakerLinkingMinSpeechSeconds: number
    speakerLinkingTimeoutSeconds: number
    /**
     * Share of the machine's logical CPUs the diarization worker may use, 1-100.
     *
     * pyannote picks its thread count from the CPU count, so on a 24-thread box
     * one recording saturates half the machine and the desktop crawls. This is
     * the knob that keeps the machine usable while a backlog drains. It only
     * matters on CPU: with a working CUDA GPU the worker barely uses the CPU at
     * all, and this cap costs nothing.
     */
    speakerLinkingCpuPercent?: number
    maxConcurrentRecordings?: 1 | 2
    localComputePriority?: 'low' | 'below-normal' | 'normal'
    localModelIdleSeconds?: number
    localComputeAccelerator?: 'auto' | 'cpu'
    /** Preserve stored stereo source tracks. Mixed is an explicit legacy/user-selected downmix. */
    recordedAudioChannelMode?: 'preserve' | 'mixed'
    resourcePolicyVersion?: number
    pauseLocalOnBattery?: boolean
    pauseLocalWhenBusy?: boolean
    /**
     * Address of the HiDock Model Host, the machine that has the GPU.
     *
     * Empty means there is none and nothing changes: diarization runs here, on
     * the CPU, exactly as it does today. A host that is off, paused or busy
     * also changes nothing, because every one of those sends the recording back
     * to the local worker.
     */
    liveTranscriptionProvider?: 'gemini-live' | 'remote-nemotron'
    liveTranscriptionLanguage?: 'en' | 'es'
    modelHostUrl?: string
    remoteDiarizationModel?: string
    modelHostCertificatePem?: string
    /** Explicit opt-in only: a remote failure may start bounded local inference. */
    modelHostLocalFallback?: boolean
    /** Token this machine got when it paired with that host. */
    modelHostToken?: string
    /**
     * When the gamestation steps aside: whenever it is used, only for games, or never.
     * The only setting for the host; HiDock sends it, the host's tray icon applies it.
     */
    modelHostStepAside?: 'any-use' | 'games' | 'never'
    // Jev (TypeSafe AI) key. When set, Jev classifies recording value instead
    // of the LLM. Encrypted at rest like modelHostToken.
    jevApiKey?: string
    /**
     * Which engine does voice recognition (see speaker-engines.ts). 'auto' keeps
     * the behaviour from before 24-sep-2026: the Model Host when paired, else here.
     */
    speakerEngine?: 'auto' | 'pyannote-local' | 'onnx-local' | 'signatures-from-turns' | 'model-host' | 'pyannoteai' | 'off'
    /**
     * Voice evidence for recordings transcribed before voices were measured (voice-backfill.ts).
     * 'night' runs only between windowStart and windowEnd (local "HH:MM", may cross midnight),
     * 'background' whenever nothing heavier runs, 'off' never. Where it runs is speakerEngine.
     */
    voiceBackfill?: VoiceBackfillConfig
    /** GPU fingerprint when the owner last confirmed the Speaker setup; a change reopens it. */
    speakerSetupFingerprint?: string
    /** When the owner last confirmed the Speaker setup (ISO). */
    speakerSetupAt?: string
    /** GPU fingerprint the owner answered "Decide later" on; the dialog stays closed on it. */
    speakerSetupDismissedFingerprint?: string
    /** Observed acceleration at confirmation/dismissal; absent on legacy profiles. */
    speakerSetupAccelerator?: 'cuda' | 'cpu'
    speakerSetupDismissedAccelerator?: 'cuda' | 'cpu'
    /**
     * Whether the onnx-local engine may use DirectML on this GPU. Set by a probe
     * of single-chunk calls (each must finish under 50 ms after warm-up) or by a
     * DirectML failure; recorded per GPU fingerprint. Absent = not proven yet,
     * which means the CPU.
     */
    onnxDmlProbe?: { fingerprint: string; ok: boolean; maxMs: number | null; at: string; reason?: string }
    /**
     * Which realtime channel carries the microphone, for live speaker labels.
     * This one is the user's pin from Settings and it always wins. Absent or
     * null = measure it (see MicChannelIdentifier); 0 or 1 pins it.
     */
    liveMicChannel?: 0 | 1 | null
    /**
     * The channel the app measured in an earlier session, used as a warm start
     * so a new session does not spend its first ten seconds unattributed. Kept
     * apart from `liveMicChannel` so that writing it cannot silently turn the
     * user's "Measure automatically" into a pin they can no longer undo.
     */
    liveMicChannelMeasured?: 0 | 1 | null
    /** Save the realtime stream as a Library recording (Settings > Recording). Absent = on. */
    liveSaveRecording?: boolean
    autoTranscribe: boolean
    language: string
    // F16/spec-001 kill-switch: gates the content-based VALUE classification
    // that rides the post-transcription analysis call (item-9 prompt append +
    // the applyCaptureValueClassification write/emit). Default true. When
    // false, the analysis prompt is byte-identical to pre-F16 behavior and no
    // value write/emit occurs — existing captures can still be classified
    // later via the standalone backfill (separate complete() call, no
    // summary-call blast radius). See phase-1-architecture-review.md A1.
    valueClassificationEnabled: boolean
    /** Clips shorter than this many seconds are not transcribed (Settings > Transcription > Pipeline). */
    minRecordingSeconds?: number
    // Codex adversarial review (AR-2a): a downgrade (low->low-value,
    // none->garbage) only persists when the model's own confidence meets this
    // floor; below it, applyCaptureValueClassification writes nothing at all
    // (defense-in-depth against a low-confidence/injected misclassification).
    // high/normal are never gated by this (they never downgrade regardless).
    valueClassificationMinConfidence: number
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
  integrations: {
    // Default working directory for the "Open in Claude Code" handoff when the
    // source meeting has no project folder. Remembered after the user picks one.
    handoffDirectory: string
  }
  // Pluggable AI "brains" (H10). Add-on toggles + per-task routing. Secrets live
  // in BrainCredentialStore (<userData>/brains.json), NOT here. Defaults preserve
  // the legacy Gemini-first / Ollama-fallback behaviour until the user opts in.
  brains: {
    enabled: Record<BrainId, boolean>
    defaultBrain: BrainId
    taskRouting: Partial<Record<BrainTask, BrainId>>
    /** The OpenAI-compatible server (LM Studio, llama.cpp, vLLM). The optional key is in the credential store. */
    modelHostEmbedding?: { spaceId: string }
    modelHostGeneration?: { modelVersion: string }
    openaiCompatible?: { baseUrl: string; model: string; embeddingModel: string }
  }
  // Modular features (Track I). `preset` selects a named feature-set; `flags` are
  // sparse per-feature overrides. Default preset `full` = ZERO behavior change for
  // existing installs. The effective per-feature state is computed by the pure
  // resolveFeatureState() in src/shared/feature-registry.ts.
  features: FeaturesConfig
  /**
   * The owner's pipeline choices: which harness, model and effort run each text step (design section 8).
   * Empty means every step is Automatic: the router follows Settings > AI providers, as before. Holds no
   * secret; keys stay in the credential store. Save it with replaceConfigSection, not updateConfig: the
   * deep merge of updateConfig can never remove a profile.
   */
  pipeline: PipelineConfig
  /**
   * Captures (Settings > Privacy & capture). describeImages: send each pasted,
   * imported or connector image to the vision model for a description and tags
   * (on by default, owner 28-sep-2026; it was always on with no switch).
   */
  /** Who the owner is among the contacts (Settings > Speakers & voices, "This is you"). */
  identity?: {
    ownerContactId?: string
  }
  capture?: {
    describeImages?: boolean
    /** Capture screenshots copied to the clipboard (Privacy & capture). No default, as for ui.chatPlacement. */
    autoClipboard?: boolean
  }
  /**
   * Decisions (Jev): one switch for Jev and one per job it does. Each job
   * runs only with a key, the Jev switch on and its own switch on. All on by
   * default, which is how Jev behaved before the switches existed.
   */
  decisions: {
    jevEnabled: boolean
    /** Value and evaluation: stars, kind, work or personal, transcript trust. */
    jevValue: boolean
    /** Which calendar meeting a recording is, from what was said. */
    jevMeetingMatch: boolean
    /** Jev names anonymous speakers from the roster (#27). Absent = on. */
    jevSpeakerNames?: boolean
  }
  /** Settings > Quality checks: thresholds that were constants (quality-rules.ts reads and clamps them). */
  quality: QualityConfig
  ui: {
    /**
     * Title the library shows for a source with no calendar event.
     * `suggested` (default) prefers the AI title; `filename` restores the old
     * behaviour. A title the user typed wins under either one.
     */
    /** No longer read (25-sep-2026): the Library never titles a source by its file name. */
    unassignedTitleSource?: 'suggested' | 'filename'
    theme: 'light' | 'dark' | 'system'
    startOfWeek: number
    calendarView: 'day' | 'workweek' | 'week' | 'month'
    hideEmptyMeetings: boolean
    showListView: boolean
    officeHoursStart?: number
    officeHoursEnd?: number
    workDays?: number[]
    /** Player & notifications (Settings). Defaults are the numbers the app used before. */
    skipSeconds?: number
    playbackSpeeds?: number[]
    defaultPlaybackSpeed?: number
    toastSeconds?: number
    /** Dates, times and numbers (Settings > Display); 'system' follows Windows. */
    locale?: string
    /**
     * Where the assistant sits (Settings > Assistant). No default on purpose:
     * absent means never saved here, so the renderer copies its older
     * localStorage choice in (ui-config-sync.ts).
     */
    chatPlacement?: 'floating' | 'embedded'
    chatPosition?: 'left' | 'right'
  }
}

const DEFAULT_CONFIG: AppConfig = {
  version: '1.0.0',
  storage: {
    // os.homedir() is Electron's 'home' path, and needs no Electron at load time, so a
    // module that imports config can be loaded in a test without mocking Electron (ADV55-1).
    dataPath: join(homedir(), 'HiDock'),
  },
  calendar: {
    icsUrl: '',
    syncEnabled: true,
    syncIntervalMinutes: 15,
    lastSyncAt: null,
    windowPastDays: 60,
    windowFutureDays: 120
  },
  transcription: {
    provider: 'gemini',
    geminiApiKey: '',
    geminiModel: CURRENT_GEMINI_TRANSCRIPTION_MODEL,
    localAsrHfToken: process.env.HF_TOKEN || '',
    localAsrDiarize: true,
    speakerLinkingEnabled: true,
    speakerLinkingPythonPath: process.env.SPEAKER_LINKING_PYTHON || (process.platform === 'win32' ? 'py' : 'python3'),
    speakerLinkingWorkerPath: process.env.SPEAKER_LINKING_WORKER || '',
    // Superseded by the pin to the voice library's model (speaker-linking.ts
    // pinnedVoiceModel); kept for configs that still carry it.
    // Conservative defaults: a match must be both strong and clearly better
    // than the runner-up. Uncertain voices remain anonymous.
    speakerLinkingMatchThreshold: 0.72,
    speakerLinkingMatchMargin: 0.08,
    speakerLinkingMinSpeechSeconds: 4,
    speakerLinkingTimeoutSeconds: 600,
    // 50% reserves half the logical processors for foreground work. Raise it when
    // nobody is using the machine; lower it if the desktop still stutters.
    speakerLinkingCpuPercent: 50,
    resourcePolicyVersion: 1,
    localComputePriority: 'below-normal',
    localComputeAccelerator: 'auto',
    recordedAudioChannelMode: 'preserve',
    maxConcurrentRecordings: 1,
    pauseLocalOnBattery: true,
    pauseLocalWhenBusy: true,
    liveTranscriptionProvider: 'gemini-live',
    liveTranscriptionLanguage: 'es',
    modelHostUrl: '',
    remoteDiarizationModel: 'pyannote/speaker-diarization-3.1',
    modelHostToken: '',
    modelHostStepAside: 'games',
    jevApiKey: '',
    speakerEngine: 'auto',
    voiceBackfill: { ...DEFAULT_VOICE_BACKFILL },
    speakerSetupFingerprint: '',
    speakerSetupAt: '',
    speakerSetupDismissedFingerprint: '',
    autoTranscribe: true,
    language: 'es',
    valueClassificationEnabled: true,
    valueClassificationMinConfidence: 0.6
  },
  embeddings: {
    provider: 'ollama',
    localCpuPercent: 50,
    ollamaBaseUrl: 'http://localhost:11434',
    ollamaModel: 'nomic-embed-text',
    chunkSize: 500,
    chunkOverlap: 50
  },
  chat: {
    provider: 'gemini',
    geminiModel: CURRENT_GEMINI_CHAT_MODEL,
    ollamaModel: 'llama3.2',
    recordQueries: true,
    keepQueryText: true,
    maxContextChunks: 10
  },
  device: {
    autoConnect: true,
    autoDownload: true
  },
  integrations: {
    handoffDirectory: ''
  },
  brains: {
    // Only the two current providers are on by default → nothing changes until
    // the user enables Claude Code / Codex / Gemini CLI / Kiro CLI (later phases).
    enabled: {
      'gemini-api': true,
      ollama: true,
      'local-onnx-embed': false,
      'model-host-embed': false,
      'model-host-generate': false,
      'claude-code': false,
      codex: false,
      'gemini-cli': false,
      kiro: false,
      'openai-compatible': false
    },
    defaultBrain: 'gemini-api',
    taskRouting: {},
    openaiCompatible: { baseUrl: 'http://localhost:1234/v1', model: '', embeddingModel: '' },
  },
  // Default preset `full` → every feature enabled → identical behavior to before
  // modular features existed. New installs may later be asked during onboarding.
  features: { ...DEFAULT_FEATURES_CONFIG },
  pipeline: emptyPipelineConfig(),
  capture: { describeImages: true },
  decisions: {
    jevEnabled: true,
    jevValue: true,
    jevMeetingMatch: true,
    jevSpeakerNames: true
  },
  quality: { ...DEFAULT_QUALITY_RULES },
  ui: {
    theme: 'system',
    startOfWeek: 1, // Monday
    calendarView: 'week',
    hideEmptyMeetings: true,
    showListView: false,
    skipSeconds: 10,
    playbackSpeeds: [0.5, 1, 1.5, 2],
    defaultPlaybackSpeed: 1,
    toastSeconds: 5,
    officeHoursStart: 9,
    officeHoursEnd: 18,
    workDays: [1, 2, 3, 4, 5]
  }
}

let config: AppConfig = { ...DEFAULT_CONFIG }

export function getConfigPath(): string {
  return join(app.getPath('userData'), 'config.json')
}

export function getDataPath(): string {
  return config.storage.dataPath
}

// Gemini models that are retired / unavailable for generateContent. Persisted
// configs holding these are upgraded to the current default on load.
export const RETIRED_GEMINI_MODELS = new Set([
  'gemini-pro',
  'gemini-1.5-flash',
  'gemini-1.5-pro',
  'gemini-2.0-flash',
  'gemini-2.5-flash',
  'gemini-3-pro-preview',
  // Superseded by 3.8 Flash (2026-09-22, Sebastián: "ya se puede usar 3.8 en
  // lugar de 3.5 para flash, mejores resultados"). Same price class, better
  // results on the analysis prompts this app sends. A saved config still naming
  // one of these migrates on load rather than sitting on an older model.
  'gemini-3-flash-preview',
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.7-flash',
])
export { CURRENT_GEMINI_TRANSCRIPTION_MODEL, CURRENT_GEMINI_CHAT_MODEL }
/** Backward-compatible alias used by general Gemini analysis code. */
export const CURRENT_GEMINI_MODEL = CURRENT_GEMINI_CHAT_MODEL

const LEGACY_GEMINI_TRANSCRIPTION_MODELS = new Set([
  ...RETIRED_GEMINI_MODELS,
  'gemini-3.8-flash',
  'gemini-flash-latest',
  'gemini-flash-lite-latest',
  'gemini-3.1-flash-lite',
  'gemini-pro-latest',
])

/** Replace saved plugin providers and remove local chain slots. Preserve unrelated settings and secrets. */
function migrateRetiredAsr(cfg: AppConfig): boolean {
  const transcription = cfg.transcription
  const legacy = transcription as unknown as Record<string, unknown>
  const provider = isRetiredTranscriptionProvider(legacy.provider) ? legacy.provider : undefined
  const priorChain = Array.isArray(transcription.engineChain) ? transcription.engineChain : []
  const retiredEntries = new Set(['local:CohereLabs/cohere-transcribe-03-2026', 'local:microsoft/VibeVoice-ASR'])
  const chain = priorChain.filter(entry => typeof entry !== 'string' || !retiredEntries.has(entry.trim()))
  const vulkanSettings = legacy.localAsrVulkan as { executable?: unknown; modelPath?: unknown; model?: unknown } | undefined
  const retainedVulkan = provider === 'local-asr' && typeof vulkanSettings?.executable === 'string' &&
    vulkanSettings.executable.trim() && typeof vulkanSettings.modelPath === 'string' && vulkanSettings.modelPath.trim()
    ? {
        model: vulkanSettings.model === 'nvidia/parakeet-tdt-0.6b-v3' ? vulkanSettings.model : 'openai/whisper-large-v3',
        previousExecution: transcription.transcriptionExecution
      } : undefined
  const removedLocalFallbacks = priorChain.length - chain.length
  let changed = false
  let pausedAutomatic = false

  if (provider) {
    const usedRemote = transcription.transcriptionExecution === 'remote' || transcription.transcriptionExecution === 'auto'
    // A profile that used only this computer must choose when it starts sending
    // recordings to another machine. The migrated provider is ready to configure.
    pausedAutomatic = Boolean((retainedVulkan || !usedRemote) && transcription.autoTranscribe)
    if (pausedAutomatic) transcription.autoTranscribe = false
    const priorModel = provider === 'local-asr'
      ? 'CohereLabs/cohere-transcribe-03-2026'
      : typeof legacy.vibevoiceModelId === 'string' && legacy.vibevoiceModelId.trim()
        ? legacy.vibevoiceModelId
        : 'microsoft/VibeVoice-ASR'
    if (!retainedVulkan && usedRemote && (REMOTE_ASR_MODELS as readonly string[]).includes(priorModel)) {
      transcription.remoteAsrModel = priorModel
    }
    transcription.provider = 'remote-worker'
    transcription.transcriptionExecution = 'remote'
    transcription.modelHostLocalFallback = false
    changed = true
  }
  if (removedLocalFallbacks) {
    transcription.engineChain = chain.length ? chain : ['configured']
    changed = true
  }
  if (provider || removedLocalFallbacks) {
    transcription.retiredAsrNotice = { provider, removedLocalFallbacks, pausedAutomatic, ...(retainedVulkan ? { vulkan: retainedVulkan } : {}) }
    console.warn('[Config] Retired ASR settings migrated. Review Settings > Transcription.')
  }
  for (const key of ['localAsrPath', 'localAsrVocabularyFile', 'localAsrNumBeams',
    'vibevoiceModelId', 'vibevoiceDevice', 'vibevoiceAttn']) {
    if (Object.hasOwn(legacy, key)) {
      delete legacy[key]
      changed = true
    }
  }
  return changed
}

/** Upgrade any retired geminiModel values in-place. Returns true if changed. */
function migrateRetiredGeminiModels(cfg: AppConfig): boolean {
  let changed = false
  if (cfg.transcription?.geminiModel && LEGACY_GEMINI_TRANSCRIPTION_MODELS.has(cfg.transcription.geminiModel)) {
    cfg.transcription.geminiModel = CURRENT_GEMINI_TRANSCRIPTION_MODEL
    changed = true
  }
  if (cfg.chat?.geminiModel && RETIRED_GEMINI_MODELS.has(cfg.chat.geminiModel)) {
    cfg.chat.geminiModel = CURRENT_GEMINI_CHAT_MODEL
    changed = true
  }
  return changed
}

/**
 * One-time: re-enable auto-transcription. Long-recording transcription was
 * broken (truncation/hangs) and users turned the toggle off; now that the
 * pipeline works, restore it once. The marker keeps the user's choice
 * authoritative afterwards — turning it off again sticks.
 */
function migrateAutoTranscribeRestore(cfg: AppConfig): boolean {
  const marker = (cfg as unknown as Record<string, unknown>)['autoTranscribeRestored2026_07']
  if (marker) return false
  ;(cfg as unknown as Record<string, unknown>)['autoTranscribeRestored2026_07'] = true
  if (cfg.transcription.autoTranscribe !== true) {
    cfg.transcription.autoTranscribe = true
  }
  return true
}

/**
 * Reconcile the encrypted BrainCredentialStore's `gemini-api/apiKey` with the
 * desired plaintext value, writing ONLY when the store's current readable value
 * differs from the target. This is the self-healing core of the two-write sync:
 *
 *  - Idempotent: when the store already matches, it is a no-op (no needless write).
 *  - Self-healing: a previous save whose store write FAILED left the store still
 *    mismatched, so the next call re-attempts automatically.
 *  - Observable: a failed persist is logged loudly (never silently swallowed) and
 *    reported to the caller via the boolean return.
 *
 * `rawKey` is the plaintext geminiApiKey; empty/whitespace means "no key" →
 * delete the stored secret. Never throws.
 *
 * Returns true when the store already matched or was successfully updated; false
 * when a needed write could not be persisted (state left reconcilable).
 */
export function syncGeminiKeyToCredentialStore(rawKey: string): boolean {
  const desired = rawKey.trim() ? rawKey.trim() : null // null => delete
  try {
    const store = getBrainCredentialStore()
    // getSecret returns null when absent OR unreadable (keychain locked). In both
    // cases a non-null desired value differs → we (re)write it; a null desired
    // with an already-absent secret matches → no-op.
    // Clearing always deletes: getSecret() also returns null for a stored key it
    // cannot read, and skipping the delete then left that old key in place.
    if (desired === null) {
      const ok = store.setSecret('gemini-api', 'apiKey', null)
      if (!ok) console.error('[Config] Could not delete the Gemini key from the credential store.')
      return ok
    }
    const current = store.getSecret('gemini-api', 'apiKey')
    const currentNorm = current && current.length ? current : null
    if (currentNorm === desired) return true // already in sync
    const ok = store.setSecret('gemini-api', 'apiKey', desired)
    if (!ok) {
      console.error(
        '[Config] Gemini key sync to credential store FAILED to persist; ' +
          'state left reconcilable (next save/boot will retry, plaintext fallback still works).'
      )
    }
    return ok
  } catch (e) {
    console.error('[Config] Failed to sync Gemini key to credential store:', e)
    return false
  }
}

/**
 * Boot-time (H10): reconcile the encrypted BrainCredentialStore with the legacy
 * plaintext `transcription.geminiApiKey`. Originally a one-time copy that ran
 * only when the store was empty; now it RECONCILES a mismatch too, so a store
 * that fell behind config.json (e.g. an earlier rotation whose store write
 * failed) is repaired on the next boot rather than silently serving the stale
 * stored key (resolveGeminiApiKey prefers the store). Plaintext is authoritative
 * here — the same "compare store vs plaintext" logic as the per-save sync.
 *
 * The plaintext value is deliberately LEFT in place for one release
 * (belt-and-suspenders; GeminiApiBrain reads the store first, the plaintext key
 * as fallback). Never throws; returns true only if `cfg` itself changed (to
 * trigger a re-save).
 */
export function migrateGeminiKeyToCredentialStore(cfg: AppConfig): boolean {
  const key = cfg.transcription.geminiApiKey?.trim()
  if (!key) return false
  try {
    const store = getBrainCredentialStore()
    // Reconcile: (re)write when the store doesn't already hold this exact key —
    // covers empty, unreadable (null), and stale/different values. Idempotent
    // when it already matches.
    const current = store.getSecret('gemini-api', 'apiKey')
    if (current !== key) {
      store.setSecret('gemini-api', 'apiKey', key)
    }
    let changed = false
    if (cfg.brains && cfg.brains.enabled['gemini-api'] !== true) {
      cfg.brains.enabled['gemini-api'] = true
      changed = true
    }
    return changed
  } catch (e) {
    console.warn('[Config] Gemini key → credential store migration skipped:', e)
    return false
  }
}

/**
 * Load config.json into memory.
 *
 * `persist: false` is for a second process reading the same profile while the
 * app may be running — the headless brain. It loads and merges, and never
 * writes: the migrations below rewrite config.json and move the Gemini key into
 * the credential store, and two processes doing that at once would clobber each
 * other. The brain needs the storage paths, not the model settings.
 */
export async function initializeConfig(options: { persist?: boolean } = {}): Promise<void> {
  const persist = options.persist !== false
  const configPath = getConfigPath()

  try {
    if (existsSync(configPath)) {
      const fileContent = readFileSync(configPath, 'utf-8')
      const savedConfig = JSON.parse(fileContent)
      // CS-007: Decrypt sensitive fields before loading into memory
      if (savedConfig.calendar?.icsUrl) {
        savedConfig.calendar.icsUrl = decryptSensitive(savedConfig.calendar.icsUrl, 'calendar.icsUrl')
      }
      for (const key of ['jevApiKey', 'geminiApiKey', 'localAsrHfToken', 'modelHostToken', 'museVoiceApiKey', 'maiTranscribeApiKey'] as const) {
        const value = savedConfig.transcription?.[key]
        if (typeof value === 'string' && value) {
          savedConfig.transcription[key] = decryptSensitive(value, `transcription.${key}`)
        }
      }
      // Merge with defaults to handle new fields
      config = deepMerge(DEFAULT_CONFIG, savedConfig)
      applyRagSettings(config)
      applyQualityRules(config)
      applyCalendarWindow(config)
      if (!persist) {
        migrateRetiredAsr(config)
        return
      }
      // Auto-upgrade retired Gemini model names in persisted configs so old
      // saved values (e.g. gemini-2.0-flash, now 404) don't break transcription
      // and GraphRAG extraction. Persist if anything changed.
      const resourcePolicyChanged = savedConfig.transcription?.resourcePolicyVersion !== 1
      if (resourcePolicyChanged) {
        Object.assign(config.transcription, {
          resourcePolicyVersion: 1, speakerLinkingCpuPercent: 50,
          localComputePriority: 'below-normal', localComputeAccelerator: 'auto',
          maxConcurrentRecordings: 1, pauseLocalOnBattery: true, pauseLocalWhenBusy: true
        })
      }
      const modelsChanged = migrateRetiredGeminiModels(config)
      const autoTransChanged = migrateAutoTranscribeRestore(config)
      const keyMigrated = migrateGeminiKeyToCredentialStore(config)
      const retiredAsrChanged = migrateRetiredAsr(config)
      if (resourcePolicyChanged || modelsChanged || autoTransChanged || keyMigrated || retiredAsrChanged) {
        await saveConfig(config)
      }
    } else {
      if (!persist) {
        config = { ...DEFAULT_CONFIG }
        return
      }
      // Create config file with defaults
      await saveConfig(DEFAULT_CONFIG)
    }
  } catch (error) {
    console.error('Error loading config:', error)
    config = { ...DEFAULT_CONFIG }
  }
}

export function getConfig(): AppConfig {
  if (isDeviceValidationLaunch()) {
    // Ephemeral containment for both renderer and backend observers. Never mutate
    // the saved object or persist an automatic-work preference during validation.
    return { ...config, device: { ...config.device, autoConnect: false, autoDownload: false } }
  }
  return { ...config }
}

/** The shipped defaults, for Settings' "Default:" and Reset (a copy; never the live config). */
export function getDefaultConfig(): AppConfig {
  return structuredClone(DEFAULT_CONFIG)
}

export async function saveConfig(newConfig: Partial<AppConfig>): Promise<void> {
  // Snapshot the PRIOR in-memory config and the PRIOR plaintext key BEFORE merging
  // so we can (a) roll back a failed store write on a key change (HIGH-4) and
  // (b) compensate a store write that succeeded but whose config.json write then
  // failed (HIGH — the store-then-config split-brain, other direction).
  const prevConfig = config
  const prevGeminiKey = config.transcription?.geminiApiKey ?? ''

  // Capture the credential store's PRIOR gemini key so that, if the config.json
  // write fails AFTER the store write already committed a key change, we can
  // restore the store to exactly what it held before this save.
  let priorStoreValue: string | null
  try {
    priorStoreValue = getBrainCredentialStore().getSecret('gemini-api', 'apiKey')
  } catch {
    priorStoreValue = null
  }

  config = deepMerge(config, newConfig)
  migrateRetiredAsr(config)
  applyRagSettings(config)
  applyQualityRules(config)
  applyCalendarWindow(config)

  const desiredGeminiKey = config.transcription?.geminiApiKey ?? ''
  const geminiKeyChanged = prevGeminiKey.trim() !== desiredGeminiKey.trim()

  // H10 FIX: keep the encrypted credential store in sync with the plaintext
  // `transcription.geminiApiKey`. resolveGeminiApiKey() prefers the store, so
  // without this a rotated/cleared key in Settings (which only touches the
  // plaintext field) would silently keep using the stale stored key.
  //
  // This is reconcile-based, NOT diff-gated: we compare the store's CURRENT
  // value against the desired one on EVERY save and write only on a real
  // mismatch. That makes it idempotent AND self-healing — a reconcile whose
  // store write fails for a NON-key-change save re-attempts on the next save
  // (defence in depth), while boot migration repairs a store that fell behind.
  //
  // HIGH-4: if the store write fails for THIS save's key CHANGE, the change must
  // NOT be reported as a success while the stale key stays active
  // (resolveGeminiApiKey prefers the store). We roll the geminiApiKey field back
  // to its previous value — in memory AND in what we write to config.json — so
  // plaintext and store stay CONSISTENT (config is never ahead of the store),
  // and we surface the failure to the caller (throw) so the UI can react. The
  // rollback is scoped to geminiApiKey; unrelated fields in this save still
  // persist, and unrelated saves are never blocked by a background reconcile.
  //
  // Done BEFORE writing config.json so a store-write failure never leaves
  // config.json ahead of brains.json.
  const syncOk = syncGeminiKeyToCredentialStore(desiredGeminiKey)
  let keyChangeFailed = false
  if (!syncOk && geminiKeyChanged) {
    config.transcription.geminiApiKey = prevGeminiKey
    keyChangeFailed = true
  }

  const configPath = getConfigPath()

  // CS-007: Encrypt sensitive fields before writing to disk
  const toWrite = {
    ...config,
    calendar: {
      ...config.calendar,
      icsUrl: secretForDisk(config.calendar.icsUrl, 'calendar.icsUrl')
    },
    transcription: {
      ...config.transcription,
      modelHostToken: secretForDisk(config.transcription.modelHostToken, 'transcription.modelHostToken'),
      museVoiceApiKey: secretForDisk(config.transcription.museVoiceApiKey, 'transcription.museVoiceApiKey'),
      maiTranscribeApiKey: secretForDisk(config.transcription.maiTranscribeApiKey, 'transcription.maiTranscribeApiKey'),
      jevApiKey: secretForDisk(config.transcription.jevApiKey, 'transcription.jevApiKey'),
      // Plain text until 28-sep-2026 (settings inventory); a plain value on disk
      // is read as-is and written back encrypted on the next save.
      geminiApiKey: secretForDisk(config.transcription.geminiApiKey, 'transcription.geminiApiKey'),
      localAsrHfToken: secretForDisk(config.transcription.localAsrHfToken, 'transcription.localAsrHfToken')
    }
  }

  // HIGH (store-then-config split-brain, the OTHER direction): the store write
  // above has ALREADY committed the desired key. If we now fail to write
  // config.json (disk full / permissions / AV), the store would hold the NEW key
  // while config.json — and a restart's boot reconciliation — flip back to the OLD
  // plaintext. Because resolveGeminiApiKey() prefers the store, a *failed* save
  // would have silently changed the active credential. So we write config.json
  // ATOMICALLY (temp + rename, mirroring the credential store's own pattern) and,
  // on failure AFTER a successful store key change, COMPENSATE by restoring the
  // prior store value AND the prior in-memory config, then rethrow — so disk,
  // memory, and the effective key all stay on the PREVIOUS value. If compensation
  // itself fails we log loudly and explicitly (split-brain, naming both files);
  // never silently.
  try {
    writeConfigAtomically(configPath, JSON.stringify(toWrite, null, 2))
  } catch (writeErr) {
    // Only the store direction can split-brain here: config.json still holds the
    // OLD key (its write failed), so we must undo a store write that changed the
    // key. A reconcile with no key change (config.json unchanged either way) is
    // already consistent — leave the (healed) store alone.
    if (syncOk && geminiKeyChanged) {
      const restored = syncGeminiKeyToCredentialStore(priorStoreValue ?? '')
      if (!restored) {
        console.error(
          '[Config] SPLIT-BRAIN: writing config.json FAILED after the Gemini API key was ' +
            'changed in the credential store (brains.json), and restoring the previous stored ' +
            'key ALSO failed. brains.json now holds the NEW key while config.json holds the OLD ' +
            'key; resolveGeminiApiKey() will use the new (unsaved) key until the next successful ' +
            'save or boot reconciliation repairs it. Manual reconciliation of brains.json vs ' +
            'config.json may be required.',
          writeErr
        )
      }
    }
    // Restore the prior in-memory config so memory matches what is (still) on disk.
    config = prevConfig
    throw writeErr
  }

  if (keyChangeFailed) {
    throw new Error(
      'Failed to persist the Gemini API key to the secure credential store; the key change was ' +
        'rolled back (previous key still in effect). Other settings were saved.'
    )
  }
}

export async function updateConfig<K extends keyof AppConfig>(
  section: K,
  values: Partial<AppConfig[K]>
): Promise<void> {
  // An explicit '' is Remove: forget a kept ciphertext too, or it would be
  // written back (a secret that failed to decrypt, Settings > Secrets).
  for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
    if (value === '') undecryptedSecrets.delete(`${String(section)}.${key}`)
  }
  const updatedSection = { ...(config[section] as any), ...values }
  await saveConfig({ [section]: updatedSection } as Partial<AppConfig>)
}

/**
 * Replace a whole section. updateConfig merges deeply, so it can add a key and never remove one; a
 * section that holds entries the owner can delete (the pipeline profiles) is saved with this instead.
 */
export async function replaceConfigSection<K extends keyof AppConfig>(section: K, value: AppConfig[K]): Promise<void> {
  const previous = config
  config = { ...config, [section]: undefined }
  try {
    await saveConfig({ [section]: value } as Partial<AppConfig>)
  } catch (error) {
    // saveConfig puts back the config it was given, which is the one with the section cleared.
    if (config[section] === undefined) config = previous
    throw error
  }
}

// Deep merge utility
function deepMerge<T extends object>(target: T, source: Partial<T>): T {
  const result = { ...target }

  for (const key in source) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      const sourceValue = source[key]
      const targetValue = result[key]

      if (
        sourceValue !== null &&
        typeof sourceValue === 'object' &&
        !Array.isArray(sourceValue) &&
        targetValue !== null &&
        typeof targetValue === 'object' &&
        !Array.isArray(targetValue)
      ) {
        result[key] = deepMerge(targetValue, sourceValue as Partial<typeof targetValue>)
      } else if (sourceValue !== undefined) {
        result[key] = sourceValue as T[Extract<keyof T, string>]
      }
    }
  }

  return result
}
