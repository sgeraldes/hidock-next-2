import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { ModelHostSettings } from '../ModelHostSettings'
import { useConfigStore } from '@/store/domain/useConfigStore'
import { toast } from '@/components/ui/toaster'

vi.mock('@/components/ui/toaster', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

const host = 'gamestation:8765'
const online = { version: '0.4.8', state: 'ready', capabilities: [] }
const pair = vi.fn()
const forget = vi.fn()
const setStepAside = vi.fn()
const status = vi.fn()
const prepareAsr = vi.fn()
const prepareRole = vi.fn()
const check = vi.fn()
const manage = vi.fn()
const grantHfAccess = vi.fn()

function mockConfig(address = '', paired = false, policy = 'games') {
  useConfigStore.setState({
    config: {
      transcription: {
        modelHostUrl: address,
        modelHostToken: paired ? 't' : '',
        modelHostStepAside: policy
      }
    } as never
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  pair.mockResolvedValue({ success: true, setup: { status: 'validating' } })
  forget.mockResolvedValue({ success: true })
  prepareRole.mockResolvedValue({ success: true })
  check.mockResolvedValue({ success: true, health: online })
  prepareAsr.mockResolvedValue({ success: true })
  setStepAside.mockResolvedValue({ success: true, sent: true })
  status.mockResolvedValue({ success: true, status: { address: host, health: online } })
  useConfigStore.setState({ loadConfig: vi.fn().mockResolvedValue(undefined) })
  mockConfig(host, true)
  ;(window as unknown as { electronAPI: unknown }).electronAPI = {
    modelHost: { pair, setStepAside, status, prepareAsr, prepareRole, check, forget, manage, grantHfAccess }
  }
})

function openModels() {
  fireEvent.click(screen.getByRole('button', { name: 'Manage models' }))
  return within(screen.getByRole('dialog', { name: 'Manage models' }))
}

async function previewPairing() {
  fireEvent.change(screen.getByLabelText('Host address'), { target: { value: host } })
  fireEvent.click(screen.getByRole('button', { name: 'Preview pairing' }))
  const dialog = within(screen.getByRole('dialog', { name: 'Pair a computer' }))
  await dialog.findByText('Host answered.')
  return dialog
}

describe('ModelHostSettings', () => {
  it('reports mono-only preparation separately and confirms stereo after the host advertises it', async () => {
    const realtimeModel = 'nvidia/nemotron-3.5-asr-streaming-0.6b'
    const mono = { ...online, realtimeAsrModels: [realtimeModel], realtimeAsrStereoModels: [] }
    status.mockResolvedValue({ success: true, status: { address: host, health: mono } })
    render(<ModelHostSettings />)
    const dialog = openModels()
    expect(await dialog.findByText('Mono realtime · Ready')).toBeVisible()
    expect(dialog.getByText('Stereo realtime · Unconfirmed')).toBeVisible()
    fireEvent.click(dialog.getByRole('button', { name: 'Prepare realtime transcription' }))
    await dialog.findByText(/Preparation accepted/)
    check.mockResolvedValueOnce({ success: true, health: mono })
    fireEvent.click(dialog.getByRole('button', { name: 'Check connection' }))
    expect(await dialog.findByText(/Stereo is unconfirmed. Review prepare-realtime.log/)).toBeVisible()
    fireEvent.click(dialog.getByRole('button', { name: 'Prepare realtime transcription' }))
    await dialog.findByText(/Preparation accepted/)
    check.mockResolvedValueOnce({ success: true, health: { ...mono, realtimeAsrStereoModels: [realtimeModel] } })
    fireEvent.click(dialog.getByRole('button', { name: 'Check connection' }))
    expect(await dialog.findByText('The host verified mono and stereo realtime transcription.')).toBeVisible()
    expect(dialog.getByText('Stereo realtime · Ready')).toBeVisible()
    expect(prepareRole).toHaveBeenCalledWith({ role: 'realtime' })
  })
  it('shows the host policy, applies real commands, and grants provider access separately', async () => {
    const hostSettings = { version: 1, backend: 'automatic', cpuPercent: 50, workerThreads: 8,
      parallelJobs: 1, supportedBackends: ['automatic', 'cpu'], admissionPaused: false, engines: [{
        stage: 'transcription', model: 'validated/engine', backend: 'cpu', revision: 'r1', testedAt: null,
        permitted: true,
      }] }
    const health = { ...online, hostSettings, providerAccess: { huggingFace: false } }
    status.mockResolvedValue({ success: true, status: { address: host, health } })
    manage.mockResolvedValueOnce({ success: true, report: { state: 'ready', settings: { ...hostSettings, backend: 'cpu' } } })
    manage.mockResolvedValueOnce({ success: true, report: { state: 'paused',
      settings: { ...hostSettings, backend: 'cpu', admissionPaused: true } } })
    grantHfAccess.mockResolvedValue({ success: true })
    check.mockResolvedValue({ success: true, health: { ...health, providerAccess: { huggingFace: true } } })
    render(<ModelHostSettings />)
    const backend = await screen.findByLabelText('Execution backend')
    expect(screen.getByRole('option', { name: /Vulkan/ })).toBeDisabled()
    expect(screen.getByText('validated/engine')).not.toBeVisible()
    screen.getByText(/engine configurations allowed/).click()
    expect(screen.getByText('validated/engine')).toBeVisible()
    expect(grantHfAccess).not.toHaveBeenCalled()
    fireEvent.change(backend, { target: { value: 'cpu' } })
    expect(await screen.findByText('Host resource settings applied.')).toBeVisible()
    expect(manage).toHaveBeenCalledWith({ backend: 'cpu' })
    fireEvent.click(screen.getByRole('button', { name: 'Pause admission' }))
    expect(await screen.findByRole('button', { name: 'Resume admission' })).toBeVisible()
    expect(manage).toHaveBeenCalledWith({ action: 'pause-admission' })
    fireEvent.click(screen.getByRole('button', { name: 'Send Hugging Face token' }))
    expect(await screen.findByText('Hugging Face access is configured on this host.')).toBeVisible()
    expect(grantHfAccess).toHaveBeenCalledOnce()
  })

  it('shows the saved host and reports backend and engines from its health response', async () => {
    status.mockResolvedValue({ success: true, status: {
      address: host,
      health: { ...online, acceleration: 'cpu', asrModels: ['engine/from-service'],
        semanticEmbedding: { ready: false, model: 'unverified-model' } }
    } })
    render(<ModelHostSettings />)
    expect(screen.getByRole('heading', { name: 'gamestation' })).toBeVisible()
    expect(screen.getByText('Backend unconfirmed')).toBeVisible()
    expect(await screen.findByText('CPU · Service 0.4.8')).toBeVisible()
    expect(screen.getByText('engine/from-service')).toBeVisible()
    expect(screen.queryByText('unverified-model')).toBeNull()
    expect(check).not.toHaveBeenCalled()
    check.mockResolvedValue({ success: false })
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }))
    expect(await screen.findByText('Host did not answer')).toBeVisible()
    expect(screen.queryByText('engine/from-service')).toBeNull()
  })

  it('does not report legacy or partial readiness as both configured profiles', async () => {
    render(<ModelHostSettings />)
    const dialog = openModels()
    fireEvent.click(dialog.getByRole('button', { name: 'Prepare text generation' }))
    await dialog.findByText(/Preparation accepted/)
    check.mockResolvedValue({ success: true, health: { ...online, textGeneration: { ready: true },
      generationUsesConfiguredProfiles: true, generationProfiles: { speed: { ready: true }, precision: { ready: false } } } })
    fireEvent.click(dialog.getByRole('button', { name: 'Check connection' }))
    await dialog.findByText(/Readiness is still unconfirmed/)
  })

  it('requires an explicit role click, discloses costs and waits for a readiness check', async () => {
    const savedConfig = JSON.stringify(useConfigStore.getState().config)
    render(<ModelHostSettings />)
    const dialog = openModels()
    expect(prepareRole).not.toHaveBeenCalled()
    expect(dialog.getByText(/models\/nemotron-3-embed-1b/)).toBeVisible()
    fireEvent.click(dialog.getByRole('button', { name: 'Prepare text generation' }))
    await dialog.findByText(/Preparation accepted/)
    expect(prepareRole).toHaveBeenCalledWith({ role: 'generation' })
    expect(dialog.getByRole('button', { name: 'Prepare semantic search' })).toBeDisabled()
    check.mockResolvedValue({ success: true, health: { ...online, textGeneration: { ready: true } } })
    fireEvent.click(dialog.getByRole('button', { name: 'Check connection' }))
    await dialog.findByText(/Host reconnected and this role is ready/)
    expect(dialog.getByRole('button', { name: 'Prepare semantic search' })).toBeEnabled()
    expect(JSON.stringify(useConfigStore.getState().config)).toBe(savedConfig)
  })

  it('shows missing semantic assets without claiming readiness', async () => {
    prepareRole.mockResolvedValue({ success: false, error: 'Imported semantic model folder missing' })
    render(<ModelHostSettings />)
    const dialog = openModels()
    fireEvent.click(dialog.getByRole('button', { name: 'Prepare semantic search' }))
    expect(await dialog.findByRole('status')).toHaveTextContent('Imported semantic model folder missing')
    expect(prepareRole).toHaveBeenCalledWith({ role: 'semantic' })
  })

  it('checks the selected engine before preparation and checks readiness on reconnect', async () => {
    render(<ModelHostSettings />)
    const dialog = openModels()
    fireEvent.change(dialog.getByLabelText('Prepare transcription on this host'),
      { target: { value: 'microsoft/VibeVoice-ASR' } })
    expect(dialog.getByRole('button', { name: 'Prepare engine' })).toBeDisabled()
    fireEvent.click(dialog.getByRole('button', { name: 'Check selected model' }))
    await dialog.findByText('The host answered. You can request preparation for this engine.')
    expect(check).toHaveBeenCalledWith({ url: host })
    fireEvent.click(dialog.getByRole('button', { name: 'Prepare engine' }))
    expect(await dialog.findByText(/Preparation started on the host/)).toHaveAttribute('role', 'status')
    expect(prepareAsr).toHaveBeenCalledWith({ model: 'microsoft/VibeVoice-ASR' })
    check.mockResolvedValue({ success: true, health: { ...online, asrModels: ['microsoft/VibeVoice-ASR'] } })
    fireEvent.click(dialog.getByRole('button', { name: 'Check connection' }))
    expect(await dialog.findByText('Host reconnected and this engine is ready.')).toBeVisible()
  })

  it('checks the draft address without pairing until explicitly requested', async () => {
    mockConfig()
    render(<ModelHostSettings />)
    const dialog = await previewPairing()
    expect(check).toHaveBeenCalledWith({ url: host })
    expect(pair).not.toHaveBeenCalled()
    fireEvent.click(dialog.getByRole('button', { name: 'Pair' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(pair).toHaveBeenCalledWith({ url: host, code: '' })
  })

  it('disables pairing if the draft address did not answer', async () => {
    mockConfig()
    check.mockResolvedValue({ success: false, error: 'No host answered at that address.' })
    render(<ModelHostSettings />)
    fireEvent.change(screen.getByLabelText('Host address'), { target: { value: host } })
    fireEvent.click(screen.getByRole('button', { name: 'Preview pairing' }))
    expect(await screen.findByText('No host answered at that address.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Pair' })).toBeDisabled()
  })

  it('surfaces the host provisioning warning after pairing succeeds', async () => {
    mockConfig()
    pair.mockResolvedValue({ success: true, warning: 'This computer has no Hugging Face token to give the host.' })
    render(<ModelHostSettings />)
    const dialog = await previewPairing()
    fireEvent.click(dialog.getByRole('button', { name: 'Pair' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/Hugging Face token/)
    expect(useConfigStore.getState().loadConfig).toHaveBeenCalledWith({ background: true })
  })

  it('saves the availability policy and reports a missing host acknowledgement', async () => {
    setStepAside.mockResolvedValue({ success: true, sent: false })
    vi.mocked(useConfigStore.getState().loadConfig).mockImplementationOnce(async () => mockConfig(host, true, 'any-use'))
    render(<ModelHostSettings />)
    const select = screen.getByLabelText('When this computer is in use') as HTMLSelectElement
    expect(select.value).toBe('games')
    expect(Array.from(select.options).map(option => option.value)).toEqual(['any-use', 'games', 'never'])
    fireEvent.change(select, { target: { value: 'any-use' } })
    expect(await screen.findByText(/Policy saved locally/)).toBeVisible()
    expect(setStepAside).toHaveBeenCalledWith({ value: 'any-use' })
    expect(select.value).toBe('any-use')
  })

  it('requires disconnecting the one saved host before another can be paired', async () => {
    vi.mocked(useConfigStore.getState().loadConfig).mockImplementationOnce(async () => mockConfig())
    render(<ModelHostSettings />)
    expect(screen.queryByLabelText('Host address')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect this host' }))
    expect(await screen.findByLabelText('Host address')).toBeVisible()
    expect(forget).toHaveBeenCalledOnce()
    expect(screen.queryByRole('heading', { name: 'gamestation' })).toBeNull()
  })
})
