
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { SAVED_SECRET } from '@/shared/secret-fields'
import { Settings } from '../Settings'

const mockLoadConfig = vi.fn()
const mockUpdateConfig = vi.fn()
const mockSyncCalendar = vi.fn()

// Mock the stores
vi.mock('@/store/useAppStore', () => ({
  useAppStore: vi.fn((selector) => {
    const state = {
      syncCalendar: mockSyncCalendar,
      calendarSyncing: false
    }
    if (typeof selector === 'function') return selector(state)
    return state
  }),
  useCalendarSyncing: vi.fn(() => false),
  // F15: the "Sync Now" control gates on the user's own request, not on any
  // sync — a startup mount sync must not disable it.
  useCalendarManualSyncing: vi.fn(() => false)
}))

vi.mock('@/store/domain/useConfigStore', () => ({
  useConfigStore: vi.fn((selector?: any) => {
    const state = {
      config: {
        calendar: {
          icsUrl: 'https://example.com/cal.ics',
          syncEnabled: true,
          syncIntervalMinutes: 15,
          lastSyncAt: '2026-03-01T10:00:00Z'
        },
        transcription: { geminiApiKey: SAVED_SECRET, geminiModel: 'gemini-3-pro-preview' },
        chat: { provider: 'gemini' as const },
        embeddings: { ollamaBaseUrl: 'http://localhost:11434' }
      },
      loadConfig: mockLoadConfig,
      updateConfig: mockUpdateConfig,
      configLoading: false
    }
    if (typeof selector === 'function') return selector(state)
    return state
  })
}))

// Mock HealthCheck component
vi.mock('@/components/HealthCheck', () => ({
  HealthCheck: () => <div data-testid="health-check">Health Check</div>
}))

// Mock Electron API
global.window.electronAPI = {
  config: {
    get: vi.fn().mockResolvedValue({
      success: true,
      data: {
        calendar: { icsUrl: '', syncEnabled: true, syncIntervalMinutes: 15 },
        transcription: { geminiApiKey: '', geminiModel: 'gemini-3-pro-preview' },
        chat: { provider: 'gemini' },
        embeddings: { ollamaBaseUrl: 'http://localhost:11434' }
      }
    }),
    updateSection: vi.fn().mockResolvedValue({ success: true }),
    listGeminiModels: vi.fn().mockResolvedValue({ success: true, data: { ok: false, models: [] } }),
    checkSpeakerModelAccess: vi.fn().mockResolvedValue({
      success: true,
      data: {
        status: 'token-missing',
        model: 'pyannote/speaker-diarization-community-1',
        fallbackModel: 'pyannote/speaker-diarization-3.1',
        message: 'Add and save a Hugging Face token.'
      }
    }),
    openSpeakerModelAccess: vi.fn().mockResolvedValue({ success: true, data: { opened: true } })
  },
  storage: {
    getInfo: vi.fn().mockResolvedValue({
      success: true,
      data: {
        dataPath: '/data',
        recordingsPath: '/recordings',
        transcriptsPath: '/transcripts',
        cachePath: '/cache',
        databasePath: '/db',
        totalSizeBytes: 1024000,
        recordingsCount: 5
      }
    }),
    openFolder: vi.fn()
  },
  recordings: {
    getRoutingPolicy: vi.fn().mockResolvedValue({ success: true, data: { rules: [] } })
  },
  identity: {
    getQuestionCounts: vi.fn().mockResolvedValue({
      success: true,
      data: {
        rows: [
          { kind: 'shared-first-names', pending: 4, automatic: 9, owner: 1 },
          { kind: 'duplicate-people', pending: 3, automatic: 2, owner: 0 },
          { kind: 'speakers', pending: 0, automatic: 5, owner: 7 },
          { kind: 'voice-conflicts', pending: 1, automatic: 0, owner: 0 }
        ]
      }
    })
  }
} as any

beforeEach(() => {
  vi.clearAllMocks()
})


/** Transcription is a list of panes (Pipeline, Gemini, Local ASR, Live); open one. */
function openTranscriptionPane(name: RegExp) {
  const list = screen.getByRole('listbox', { name: 'Transcription' })
  fireEvent.click(within(list).getByRole('option', { name }))
}

describe('Settings Page', () => {
  it('saves stored channel mode independently without altering automatic device settings', async () => {
    render(<Settings />)
    openTranscriptionPane(/^Pipeline/)
    const selector = screen.getByLabelText('Stored audio channels')
    expect(selector).toHaveValue('preserve')
    fireEvent.change(selector, { target: { value: 'mixed' } })
    await waitFor(() => expect(mockUpdateConfig).toHaveBeenCalledWith('transcription', { recordedAudioChannelMode: 'mixed' }))
    expect(mockUpdateConfig).toHaveBeenCalledTimes(1)
    expect(screen.getByText(/a microphone source never identifies a person automatically/)).toBeInTheDocument()
  })
  it('should render settings sections', async () => {
    render(<Settings />)

    // Card titles; "Calendar" and "Transcription" are also feature switch names.
    for (const title of ['Calendar', 'Transcription', 'Chat / RAG', 'Storage']) {
      expect(screen.getByRole('heading', { name: title })).toBeInTheDocument()
    }
  })

  it('should render calendar settings form', async () => {
    render(<Settings />)

    // The ICS link is a source, so it lives in Connectors (loaded after mount).
    expect(await screen.findByLabelText('ICS Calendar URL')).toBeInTheDocument()
    expect(screen.getByLabelText('Enable auto-sync')).toBeInTheDocument()
    expect(screen.getByLabelText('Sync interval in minutes')).toBeInTheDocument()
  })

  it('disconnects the calendar feed by clearing its link', async () => {
    render(<Settings />)
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))
    await waitFor(() => expect(mockUpdateConfig).toHaveBeenCalledWith('calendar', { icsUrl: '' }))
  })

  it('should render transcription settings form', async () => {
    render(<Settings />)

    openTranscriptionPane(/^Gemini/)
    expect(screen.getByLabelText('Gemini API Key')).toBeInTheDocument()
    expect(screen.getByLabelText('Transcription Model')).toBeInTheDocument()
    expect(screen.getByLabelText('Hugging Face token for speaker identification')).toBeInTheDocument()
    expect(screen.getByText('Speaker identification model')).toBeInTheDocument()
  })

  it('opens and rechecks Community-1 access from the transcription settings', async () => {
    render(<Settings />)

    fireEvent.click(screen.getByRole('button', { name: 'Review model access' }))
    expect(window.electronAPI.config.openSpeakerModelAccess).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(window.electronAPI.config.checkSpeakerModelAccess).toHaveBeenCalledWith('')
  })

  it('should render chat provider toggle buttons', async () => {
    render(<Settings />)

    expect(screen.getByLabelText('Use Gemini chat provider')).toBeInTheDocument()
    expect(screen.getByLabelText('Use Ollama local chat provider')).toBeInTheDocument()
  })

  it('should render save buttons for each section', async () => {
    render(<Settings />)

    const saveButtons = screen.getAllByLabelText(/Save.*settings/)
    expect(saveButtons.length).toBe(3) // Calendar, Transcription, Chat
  })

  it('should render storage section', async () => {
    render(<Settings />)

    expect(screen.getByText('Storage')).toBeInTheDocument()
    expect(screen.getByText('Local data storage information')).toBeInTheDocument()
  })

  it('should render health check component', async () => {
    render(<Settings />)

    expect(screen.getByTestId('health-check')).toBeInTheDocument()
  })

  // C-006: API key visibility toggle
  it('should toggle API key visibility', async () => {
    render(<Settings />)
    openTranscriptionPane(/^Gemini/)

    const apiKeyInput = screen.getByLabelText('Gemini API Key') as HTMLInputElement

    // Default: password type
    expect(apiKeyInput.type).toBe('password')

    // Click show API key button
    const toggleButton = screen.getByLabelText('Show API key')
    fireEvent.click(toggleButton)

    // Should now be visible
    expect(apiKeyInput.type).toBe('text')

    // Click hide API key button
    const hideButton = screen.getByLabelText('Hide API key')
    fireEvent.click(hideButton)

    // Should be hidden again
    expect(apiKeyInput.type).toBe('password')
  })

  // C-006: Sync interval clamping - HTML attributes enforce valid range
  it('should render sync interval input with min/max attributes', async () => {
    render(<Settings />)

    const intervalInput = screen.getByLabelText('Sync interval in minutes') as HTMLInputElement

    // Should initialize with the config value
    expect(intervalInput.value).toBe('15')

    // Verify the input has proper min/max attributes for HTML validation
    expect(intervalInput.min).toBe('5')
    expect(intervalInput.max).toBe('120')

    // Verify input type is number
    expect(intervalInput.type).toBe('number')
  })

  // C-006: Checkbox has no redundant onKeyDown (verified by inspection; test native behavior)
  it('should render sync checkbox with onChange handler', async () => {
    render(<Settings />)

    const checkbox = screen.getByLabelText('Enable auto-sync') as HTMLInputElement

    // Default from mock config
    expect(checkbox.checked).toBe(true)

    // The checkbox should be a controlled component with only onChange,
    // not a redundant onKeyDown handler
    expect(checkbox).toBeInTheDocument()
    expect(checkbox.type).toBe('checkbox')
  })

  // C-006: Last sync time display
  it('should display last sync time when available', async () => {
    render(<Settings />)

    // The mock config has lastSyncAt set to '2026-03-01T10:00:00Z'
    expect(await screen.findByText(/Last synced:/)).toBeInTheDocument()
  })

  // Chat Placement control — persists to useUIStore and is honored on load.
  it('should render the Assistant chat-placement control', async () => {
    render(<Settings />)

    expect(screen.getByRole('group', { name: /Chat placement/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Floating' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Embedded' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: /Chat position/i })).toBeInTheDocument()
  })

  it('should persist chat placement + position to the UI store', async () => {
    const { useUIStore } = await import('@/store/ui/useUIStore')
    useUIStore.getState().setChatPlacement('floating')
    useUIStore.getState().setChatPosition('right')

    render(<Settings />)

    fireEvent.click(screen.getByRole('button', { name: 'Embedded' }))
    expect(useUIStore.getState().chatPlacement).toBe('embedded')

    fireEvent.click(screen.getByRole('button', { name: 'Left' }))
    expect(useUIStore.getState().chatPosition).toBe('left')

    // The pressed state reflects the selection (honored on subsequent render).
    expect(screen.getByRole('button', { name: 'Embedded' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Left' })).toHaveAttribute('aria-pressed', 'true')
  })

  // S-1 (Phase-1 integration review) — the valueClassificationEnabled
  // kill-switch gates only the live path; the Settings-triggered backfill
  // ignores it by design, so the card shows a one-line hint when it's off.
  it('shows a kill-switch hint on the value-classification card when valueClassificationEnabled is false', async () => {
    const { useConfigStore } = await import('@/store/domain/useConfigStore')
    const mockedUseConfigStore = vi.mocked(useConfigStore)
    // Settings re-renders (e.g. once loadStorageInfo's promise resolves), so
    // useConfigStore is called more than once during this test — a persistent
    // mockImplementation (not ...Once) is needed for every render to see the
    // override; restored in `finally` so it never leaks into later tests.
    const originalImpl = mockedUseConfigStore.getMockImplementation()
    mockedUseConfigStore.mockImplementation((selector?: any) => {
      const state = {
        config: {
          calendar: {
            icsUrl: 'https://example.com/cal.ics',
            syncEnabled: true,
            syncIntervalMinutes: 15,
            lastSyncAt: '2026-03-01T10:00:00Z'
          },
          transcription: {
            geminiApiKey: SAVED_SECRET,
            geminiModel: 'gemini-3-pro-preview',
            valueClassificationEnabled: false
          },
          chat: { provider: 'gemini' as const },
          embeddings: { ollamaBaseUrl: 'http://localhost:11434' }
        },
        loadConfig: mockLoadConfig,
        updateConfig: mockUpdateConfig,
        configLoading: false
      }
      if (typeof selector === 'function') return selector(state)
      return state
    })

    try {
      render(<Settings />)
      expect(screen.getByText(/Automatic rating of newly transcribed recordings is turned off/)).toBeInTheDocument()
    } finally {
      if (originalImpl) mockedUseConfigStore.mockImplementation(originalImpl)
    }
  })

  it('shows page placeholders, not a sentence, while the config loads', async () => {
    const { useConfigStore } = await import('@/store/domain/useConfigStore')
    const mockedUseConfigStore = vi.mocked(useConfigStore)
    const originalImpl = mockedUseConfigStore.getMockImplementation()
    mockedUseConfigStore.mockImplementation((selector?: any) => {
      const state = { config: null, loadConfig: mockLoadConfig, updateConfig: mockUpdateConfig, configLoading: true }
      if (typeof selector === 'function') return selector(state)
      return state
    })
    try {
      render(<Settings />)
      const working = screen.getByRole('status', { name: 'Loading settings' })
      expect(working).toHaveAttribute('title', 'Loading settings')
      expect(screen.queryByText(/Loading settings/)).not.toBeInTheDocument()
    } finally {
      if (originalImpl) mockedUseConfigStore.mockImplementation(originalImpl)
    }
  })

  it('shows storage placeholders while the storage info loads, never the old sentence', async () => {
    let resolveInfo: (v: unknown) => void = () => {}
    vi.mocked(window.electronAPI.storage.getInfo).mockImplementationOnce(
      () => new Promise((resolve) => { resolveInfo = resolve })
    )
    render(<Settings />)
    expect(await screen.findByRole('status', { name: 'Loading storage info' })).toBeInTheDocument()
    expect(screen.queryByText(/Loading storage info/)).not.toBeInTheDocument()
    resolveInfo({ success: true, data: { dataPath: '/data', recordingsPath: '/r', transcriptsPath: '/t', cachePath: '/c', databasePath: '/db', totalSizeBytes: 1, recordingsCount: 0 } })
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading storage info' })).not.toBeInTheDocument())
  })

  it('draws the model list helper as a shimmering value while the models load', async () => {
    vi.mocked(window.electronAPI.config.listGeminiModels).mockImplementationOnce(() => new Promise(() => {}))
    render(<Settings />)
    openTranscriptionPane(/^Gemini/)
    expect(screen.getByRole('status', { name: 'Loading available models' })).toBeInTheDocument()
    expect(screen.queryByText(/Loading available models/)).not.toBeInTheDocument()
  })

  it('shows a spinner pill with the words in its name while the speaker model access is checked', async () => {
    const { useConfigStore } = await import('@/store/domain/useConfigStore')
    const mockedUseConfigStore = vi.mocked(useConfigStore)
    const originalImpl = mockedUseConfigStore.getMockImplementation()
    mockedUseConfigStore.mockImplementation((selector?: any) => {
      const state = {
        config: {
          calendar: { icsUrl: '', syncEnabled: false, syncIntervalMinutes: 15, lastSyncAt: null },
          transcription: { geminiApiKey: '', geminiModel: 'gemini-3-pro-preview', localAsrHfToken: 'hf_saved' }, // pragma: allowlist secret
          chat: { provider: 'gemini' as const },
          embeddings: { ollamaBaseUrl: 'http://localhost:11434' }
        },
        loadConfig: mockLoadConfig,
        updateConfig: mockUpdateConfig,
        configLoading: false
      }
      if (typeof selector === 'function') return selector(state)
      return state
    })
    vi.mocked(window.electronAPI.config.checkSpeakerModelAccess).mockImplementationOnce(() => new Promise(() => {}))
    try {
      render(<Settings />)
      openTranscriptionPane(/^Gemini/)
      const pill = await screen.findByRole('status', { name: 'Checking access' })
      expect(pill).toHaveAttribute('title', 'Checking access')
      expect(pill).toHaveAttribute('aria-busy', 'true')
      expect(screen.queryByText(/Checking access/)).not.toBeInTheDocument()
    } finally {
      if (originalImpl) mockedUseConfigStore.mockImplementation(originalImpl)
    }
  })

  it('hides the kill-switch hint when valueClassificationEnabled is not explicitly false', async () => {
    render(<Settings />)
    expect(screen.queryByText(/Automatic rating of newly transcribed recordings is turned off/)).not.toBeInTheDocument()
  })

  it('removes a saved Jev key from the same field', async () => {
    const { useConfigStore } = await import('@/store/domain/useConfigStore')
    const mockedUseConfigStore = vi.mocked(useConfigStore)
    const originalImpl = mockedUseConfigStore.getMockImplementation()
    mockedUseConfigStore.mockImplementation((selector?: any) => {
      const state = {
        config: {
          calendar: { icsUrl: '', syncEnabled: false, syncIntervalMinutes: 15, lastSyncAt: null },
          transcription: { geminiApiKey: '', geminiModel: 'gemini-3-pro-preview', jevApiKey: 'saved' }, // pragma: allowlist secret
          chat: { provider: 'gemini' as const },
          embeddings: { ollamaBaseUrl: 'http://localhost:11434' }
        },
        loadConfig: mockLoadConfig,
        updateConfig: mockUpdateConfig,
        configLoading: false
      }
      if (typeof selector === 'function') return selector(state)
      return state
    })
    mockUpdateConfig.mockResolvedValue(undefined)

    try {
      render(<Settings />)
      // The saved key is never shown; the field offers to replace it.
      const input = screen.getByLabelText('Jev API key (TypeSafe AI)') as HTMLInputElement
      expect(input.value).toBe('')
      expect(screen.getByText(/Jev rates recordings/)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Remove key' }))
      await waitFor(() => expect(mockUpdateConfig).toHaveBeenCalledWith('transcription', { jevApiKey: '' }))
    } finally {
      if (originalImpl) mockedUseConfigStore.mockImplementation(originalImpl)
    }
  })

  it('saves a pasted Jev key through updateConfig and never shows it back', async () => {
    mockUpdateConfig.mockResolvedValue(undefined)
    render(<Settings />)

    const input = screen.getByLabelText('Jev API key (TypeSafe AI)') as HTMLInputElement
    expect(input.type).toBe('password')
    fireEvent.change(input, { target: { value: '  ts-test-key  ' } }) // pragma: allowlist secret
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }))

    await waitFor(() => expect(mockUpdateConfig).toHaveBeenCalledWith('transcription', { jevApiKey: 'ts-test-key' })) // pragma: allowlist secret
    // The draft clears after saving; the saved key lives only in config.
    await waitFor(() => expect(input.value).toBe(''))
  })

  it('shows one section at a time when navigating through Processing to Transcription', async () => {
    const onSectionChange = vi.fn()
    const { rerender } = render(<Settings section="calendar" onSectionChange={onSectionChange} />)
    expect(screen.getByRole('heading', { level: 2, name: 'Calendar' })).toBeInTheDocument()
    const nav = within(screen.getByRole('navigation', { name: 'Settings sections' }))
    // Only the Calendar page: its own controls, not other pages' (the ICS link
    // is in Connectors now).
    expect(screen.getByLabelText('Sync interval in minutes')).toBeInTheDocument()
    expect(screen.queryByLabelText(/ICS/i)).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Provider in use')).not.toBeInTheDocument()

    const processing = nav.getByRole('button', { name: 'Processing' })
    expect(processing).not.toHaveAttribute('aria-current')
    expect(nav.queryByRole('button', { name: 'Transcription' })).not.toBeInTheDocument()
    fireEvent.click(processing)
    expect(onSectionChange).toHaveBeenLastCalledWith('processing')

    rerender(<Settings section="processing" onSectionChange={onSectionChange} />)
    expect(processing).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('button', { name: 'Tasks' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('heading', { level: 2, name: 'Processing' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Live audio' }))
    expect(screen.getByLabelText('Live microphone channel')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Computers' }))
    expect(screen.queryByLabelText('Sync interval in minutes')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Rules' }))
    expect(onSectionChange).toHaveBeenLastCalledWith('transcription')

    rerender(<Settings section="transcription" onSectionChange={onSectionChange} />)
    expect(screen.getByRole('button', { name: 'Rules' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('heading', { level: 2, name: 'Processing' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { level: 2, name: 'Computers' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Sync interval in minutes')).not.toBeInTheDocument()
    expect(await screen.findByText('Published policy loaded.')).toBeInTheDocument()
  })

  it('searches the menu and opens the first match on Enter', () => {
    const onSectionChange = vi.fn()
    render(<Settings section="overview" onSectionChange={onSectionChange} />)
    const search = screen.getByRole('searchbox', { name: 'Search settings' })
    fireEvent.change(search, { target: { value: 'hugging' } })
    const nav = screen.getByRole('navigation', { name: 'Settings sections' })
    expect(within(nav).getAllByRole('button').map((b) => b.textContent)).toEqual(['Speakers & voices'])
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onSectionChange).toHaveBeenCalledWith('speakers')
  })

  it('opens the page behind an overview tile', () => {
    const onSectionChange = vi.fn()
    render(<Settings section="overview" onSectionChange={onSectionChange} />)
    fireEvent.click(within(screen.getByTestId('settings-overview')).getByText('Decisions (Jev)'))
    expect(onSectionChange).toHaveBeenCalledWith('decisions')
  })

  it('picks the default service in Pipeline and keeps every service configurable in its own pane', () => {
    render(<Settings />)
    const provider = screen.getByLabelText('Default service') as HTMLSelectElement
    expect(provider.tagName).toBe('SELECT')
    expect(Array.from(provider.options).map((o) => o.value)).toEqual(['gemini', 'muse-voice', 'mai-transcribe-2', 'remote-worker', 'local-asr', 'vibevoice'])
    expect(screen.getByLabelText('Skip clips shorter than')).toBeInTheDocument()
    expect(screen.getByLabelText('Transcribe new recordings automatically')).toBeInTheDocument()

    fireEvent.change(provider, { target: { value: 'local-asr' } })
    // Every service keeps its settings, whichever is the default.
    openTranscriptionPane(/^Gemini/)
    expect(screen.getByLabelText('Gemini API Key')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /^Gemini/ })).not.toHaveTextContent('In use')
    openTranscriptionPane(/^Local ASR/)
    expect(screen.getByLabelText('ASR MCP project path')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /Local ASR and VibeVoice/ })).toHaveTextContent('In use')
  })

  it('shows the speaker identification model in Speakers and voices, not under the provider', () => {
    render(<Settings />)
    const speakers = screen.getByTestId('speakers-and-voices')
    expect(speakers).toContainElement(screen.getByRole('heading', { name: 'Speaker identification model' }))
  })

  it('shows the identity question counts in Speakers and voices', async () => {
    render(<Settings />)
    const speakers = screen.getByTestId('speakers-and-voices')
    const table = await within(speakers).findByRole('table', { name: 'Identity questions' })
    expect(within(table).getByRole('rowheader', { name: 'Voice conflicts' })).toBeInTheDocument()
  })

  it('saves a changed Hugging Face token on its own, without the Transcription Save button', async () => {
    mockUpdateConfig.mockResolvedValue(undefined)
    render(<Settings />)

    const save = screen.getByTestId('save-speaker-token')
    expect(save).toBeDisabled() // nothing changed yet
    fireEvent.change(screen.getByLabelText('Hugging Face token for speaker identification'), {
      target: { value: ' hf_newtoken ' } // pragma: allowlist secret
    })
    expect(save).toHaveTextContent('Save token')
    fireEvent.click(save)

    await waitFor(() =>
      expect(mockUpdateConfig).toHaveBeenCalledWith('transcription', { localAsrHfToken: 'hf_newtoken' }) // pragma: allowlist secret
    )
  })

  /**
   * F15 / re-review #3: the startup mount sync parks on the boot gate for the
   * whole startup window. Gating this control on "any sync in flight" disabled
   * it during exactly the period the bounded manual path exists to serve.
   */
  describe('Sync Now availability during a startup sync', () => {
    it('stays enabled while only a background/mount sync is in flight', async () => {
      const { useCalendarSyncing, useCalendarManualSyncing } = await import('@/store/useAppStore')
      vi.mocked(useCalendarSyncing).mockReturnValue(true) // something IS syncing
      vi.mocked(useCalendarManualSyncing).mockReturnValue(false) // but not the user's

      render(<Settings />)

      const button = await screen.findByRole('button', { name: 'Sync calendar now' })
      expect(button).not.toBeDisabled()

      // And clicking it reaches the manual path.
      fireEvent.click(button)
      expect(mockSyncCalendar).toHaveBeenCalledWith('manual')
    })

    it('is disabled while the user’s own request is outstanding', async () => {
      const { useCalendarManualSyncing } = await import('@/store/useAppStore')
      vi.mocked(useCalendarManualSyncing).mockReturnValue(true)

      render(<Settings />)

      expect(await screen.findByRole('button', { name: 'Sync calendar now' })).toBeDisabled()
    })
  })
})
