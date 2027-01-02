import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GENERATION_PROFILE_MODELS } from '@/shared/generation-profiles'
import type { AppConfig } from '@/types'
import { useConfigStore } from '@/store/domain/useConfigStore'
import { LiveAudioTaskControls, ProcessingTaskControls } from '../ProcessingTaskControls'

const initial = useConfigStore.getState()

afterEach(() => {
  cleanup()
  useConfigStore.setState(initial)
  vi.unstubAllGlobals()
})

describe('Processing task controls', () => {
  it('shows the inherited search provider and clears it on keyword-only retrieval', async () => {
    useConfigStore.setState({ config: { transcription: {} } as AppConfig })
    vi.stubGlobal('electronAPI', { modelHost: {}, rag: { status: async () => ({
      success: true, data: { embedProviderLabel: 'Remote fixture', embedDocumentCount: 7 },
    }) } })
    render(<ProcessingTaskControls openLive={() => undefined} liveName="Remote Nemotron" />)
    fireEvent.click(screen.getByRole('button', { name: /Search and index/ }))
    expect(await screen.findByText(/Remote fixture. 7 searchable documents/)).toBeVisible()
    act(() => useConfigStore.setState({ config: {
      ...useConfigStore.getState().config!, processingTasks: { search: { retrieval: 'keyword' } },
    } }))
    expect(screen.getByText('Keyword searches skip embeddings.')).toBeVisible()
    expect(screen.queryByText(/Remote fixture/)).toBeNull()
  })

  it('exposes compatible File controls without presenting unmeasured accuracy or price rankings', () => {
    useConfigStore.setState({ config: { transcription: {
      provider: 'gemini', modelHostUrl: 'https://paired.test', localAsrVocabularyFile: 'fixture-vocab.txt',
    } } as AppConfig })
    vi.stubGlobal('electronAPI', { modelHost: {} })
    render(<ProcessingTaskControls openLive={() => undefined} liveName="Remote Nemotron" />)
    fireEvent.click(screen.getByRole('button', { name: /File transcription/ }))
    expect(screen.getByRole('option', { name: 'Lowest latency' })).toBeEnabled()
    expect(screen.getByRole('option', { name: 'Best accuracy · unavailable' })).toBeDisabled()
    expect(screen.getByRole('option', { name: 'Lowest cost · unavailable' })).toBeDisabled()
    expect(screen.getByRole('option', { name: 'Required' })).toBeEnabled()
    expect(screen.getByRole('option', { name: 'Custom dictionary' })).toBeEnabled()
    expect(screen.getByRole('option', { name: 'Meeting and project' })).toBeEnabled()
    expect(screen.getByRole('option', { name: 'Flag for review' })).toBeEnabled()
  })

  it('keeps summary options editable with a verified pin and displays its actual limits', async () => {
    const binding = { profile: 'precision' as const, model: GENERATION_PROFILE_MODELS.precision, modelVersion: 'fixture' }
    const config = { transcription: {}, generationProfiles: { summary: binding } } as AppConfig
    useConfigStore.setState({ config })
    const updateSection = vi.fn().mockResolvedValue({
      success: true, data: { ...config, processingTasks: { summary: { language: 'es' } } },
    })
    vi.stubGlobal('electronAPI', {
      config: { updateSection },
      modelHost: { generationProfiles: vi.fn().mockResolvedValue({
        available: { precision: binding }, selections: { summary: binding },
        offers: { precision: { ...binding, maxContextTokens: 8192, maxOutputTokens: 1024 } },
      }) },
    })
    render(<ProcessingTaskControls openLive={() => undefined} liveName="Remote Nemotron" />)
    fireEvent.click(screen.getByRole('button', { name: /Summaries/ }))
    expect(await screen.findByText('This runtime has a fixed 8,192-token context, including output.')).toBeVisible()
    expect(screen.getByText('The paired runtime allows up to 1,024 output tokens.')).toBeVisible()
    for (const key of ['Output', 'Language', 'Context', 'Citations', 'Execution', 'Context limit', 'Output limit', 'Response variation']) {
      expect(screen.getByRole('combobox', { name: key })).toBeEnabled()
    }
    expect(screen.getByRole('option', { name: '8K' })).toBeEnabled()
    expect(screen.getByRole('option', { name: /16K/ })).toBeDisabled()
    expect(screen.getByRole('option', { name: '512 tokens' })).toBeEnabled()
    expect(screen.getByRole('option', { name: /2K tokens/ })).toBeDisabled()
    expect(screen.getByRole('combobox', { name: 'When busy' })).toBeEnabled()
    expect(screen.getByText(/Wait checks availability/i)).toBeVisible()

    await act(async () => {
      fireEvent.change(screen.getByRole('combobox', { name: 'Language' }), { target: { value: 'es' } })
    })
    expect(updateSection).toHaveBeenCalledWith('processingTasks', { summary: { language: 'es' } })
    expect(useConfigStore.getState().config?.generationProfiles?.summary).toEqual(binding)
  })

  it('opens the individual controls and retains unavailable choices visibly', () => {
    render(<ProcessingTaskControls openLive={() => undefined} liveName="Remote Nemotron" />)
    fireEvent.click(screen.getByRole('button', { name: /Voice detection/ }))
    expect(screen.getByLabelText('Detector')).toBeDisabled()
    expect(screen.getByLabelText('Execution')).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: /Search and index/ }))
    expect(screen.getByLabelText('Results')).toBeEnabled()
    expect(screen.queryByLabelText('Detector')).toBeNull()
  })

  it('offers remote-only diarization, busy behavior, and conservative matching', () => {
    render(<ProcessingTaskControls openLive={() => undefined} liveName="Remote Nemotron" />)
    fireEvent.click(screen.getByRole('button', { name: /Speaker diarization/ }))
    expect(within(screen.getByLabelText('Execution')).getByRole('option', { name: 'Remote only' })).toBeEnabled()
    expect(screen.getByLabelText('When busy')).toBeEnabled()
    expect(screen.getByRole('option', { name: 'Conservative' })).toBeEnabled()
  })

  it('saves the default destination and uses the existing simulation entry point', async () => {
    const config = { transcription: {} } as AppConfig
    useConfigStore.setState({ config })
    const savedConfig = { ...config, transcription: { ...config.transcription, processingDestination: 'remote' } }
    const updateSection = vi.fn().mockResolvedValue({ success: true, data: savedConfig })
    const simulate = vi.fn()
    vi.stubGlobal('electronAPI', { config: { updateSection } })
    render(<ProcessingTaskControls openLive={() => undefined} liveName="Remote Nemotron" simulate={simulate} />)
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Default destination'), { target: { value: 'remote' } })
    })
    expect(screen.getByLabelText('Default destination')).toHaveValue('remote')
    expect(updateSection).toHaveBeenCalledWith('transcription', { processingDestination: 'remote' })
    fireEvent.click(screen.getByRole('button', { name: 'Simulate a rule' }))
    expect(simulate).toHaveBeenCalledOnce()
  })

  it('saves a live option through the existing config IPC and rehydrates the returned value', async () => {
    const config = { transcription: {}, processingTasks: { liveAudio: { partialText: 'provisional' } } } as AppConfig
    useConfigStore.setState({ config })
    const updateSection = vi.fn().mockResolvedValue({
      success: true,
      data: { ...config, processingTasks: { liveAudio: { partialText: 'final' } } },
    })
    vi.stubGlobal('electronAPI', { config: { updateSection } })
    render(<LiveAudioTaskControls />)
    expect(screen.getByLabelText('Partial text')).toHaveValue('provisional')
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Partial text'), { target: { value: 'final' } })
    })
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Saved for the next run.'))
    expect(screen.getByLabelText('Partial text')).toHaveValue('final')
    expect(updateSection).toHaveBeenCalledWith('processingTasks', { liveAudio: { partialText: 'final' } })
  })
})
