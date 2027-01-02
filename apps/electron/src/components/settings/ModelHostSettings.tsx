import { useEffect, useState } from 'react'
import { Server } from 'lucide-react'
import { REMOTE_ASR_MODELS, REMOTE_ASR_LABELS } from '@/shared/asr-models'
import type { ModelHostBackend, ModelHostControl, ModelHostHealthReport, ModelHostSettingsPatch,
  ModelHostStepAside, ModelHostTemporaryAudio } from '@/shared/model-host-status'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { toast } from '@/components/ui/toaster'
import { useConfigStore } from '@/store/domain/useConfigStore'

const STEP_ASIDE_CHOICES: Array<{ value: ModelHostStepAside; label: string }> = [
  { value: 'any-use', label: 'Step aside whenever it is used' },
  { value: 'games', label: 'Step aside only for games' },
  { value: 'never', label: 'Never step aside' }
]

const STATE_LABELS = { ready: 'Service ready', paused: 'Paused', busy: 'Busy', stopped: 'Stopped' }
const BACKENDS = { automatic: 'Automatic', cuda: 'NVIDIA CUDA', cpu: 'CPU', vulkan: 'Vulkan' }
const WORKER_BUDGETS = [10, 25, 50, 75, 100]
const ENGINE_STAGES: Record<string, string> = { vad: 'Voice detection', transcription: 'File transcription',
  'live-transcription': 'Live transcription', alignment: 'Alignment', diarization: 'Speaker diarization',
  generation: 'Generation', embedding: 'Semantic embeddings' }
const STREAMING_MODEL = 'nvidia/nemotron-3.5-asr-streaming-0.6b'
const SELECT_CLASS = 'rounded-md border border-input bg-background px-3 py-2 text-sm'

type Preparation = { kind: 'engine'; model: (typeof REMOTE_ASR_MODELS)[number] }
  | { kind: 'semantic' | 'realtime' | 'generation' }

function hostName(address: string): string {
  try {
    return new URL(/^https?:\/\//i.test(address) ? address : 'https://' + address).hostname
  } catch {
    return 'Processing computer'
  }
}

function realtimeReadiness(health: ModelHostHealthReport) {
  return { mono: health.realtimeAsrModels?.includes(STREAMING_MODEL) === true,
    stereo: health.realtimeAsrStereoModels?.includes(STREAMING_MODEL) === true }
}

function realtimePreparationMessage(health: ModelHostHealthReport): string {
  const { mono, stereo } = realtimeReadiness(health)
  if (mono && stereo) return 'The host verified mono and stereo realtime transcription.'
  if (mono) return 'Mono realtime is ready. Stereo is unconfirmed. Review prepare-realtime.log on the host.'
  if (stereo) return 'Stereo realtime is ready. Mono is unconfirmed. Review prepare-realtime.log on the host.'
  return 'Realtime readiness is unconfirmed. Review prepare-realtime.log on the host.'
}

function readyFor(health: ModelHostHealthReport, preparation: Preparation): boolean {
  switch (preparation.kind) {
    case 'engine': return health.asrModels?.includes(preparation.model) === true
    case 'semantic': return health.semanticEmbedding?.ready === true
    case 'realtime': {
      const { mono, stereo } = realtimeReadiness(health)
      return mono && stereo
    }
    case 'generation': return health.generationUsesConfiguredProfiles
      ? health.generationProfiles?.speed?.ready === true && health.generationProfiles.precision?.ready === true
      : health.textGeneration?.ready === true
  }
}

export function ModelHostSettings(): React.ReactElement {
  const { config, updateConfig, loadConfig } = useConfigStore()
  const savedUrl = config?.transcription?.modelHostUrl?.trim() ?? ''
  const paired = Boolean(savedUrl && config?.transcription?.modelHostToken)
  const [address, setAddress] = useState('')
  const [dialog, setDialog] = useState<'pair' | 'models' | null>(null)
  const [code, setCode] = useState('')
  const [report, setReport] = useState<{ address: string; health: ModelHostHealthReport | null }>()
  const [checkedAddress, setCheckedAddress] = useState('')
  const [pairingWarning, setPairingWarning] = useState('')
  const [pairingStatus, setPairingStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [preparation, setPreparation] = useState<Preparation | null>(null)
  const [message, setMessage] = useState('')
  const [asrModel, setAsrModel] = useState<(typeof REMOTE_ASR_MODELS)[number]>('CohereLabs/cohere-transcribe-03-2026')
  const [verifiedModel, setVerifiedModel] = useState<typeof asrModel | null>(null)
  const stepAside = config?.transcription?.modelHostStepAside ?? 'games'
  const health = report?.address === savedUrl ? report.health : null
  const hostSettings = health?.hostSettings
  const engines = health ? [...new Set([
    ...(health.asrModels ?? []),
    ...(health.diarizationModels ?? []),
    ...(health.realtimeAsrModels ?? []),
    ...(health.realtimeAsrStereoModels ?? []),
    ...(health.alignmentModels ?? []),
    ...(health.semanticEmbedding?.ready ? [health.semanticEmbedding.model || 'Semantic search'] : []),
    ...(health.textGeneration?.ready ? [health.textGeneration.model || 'Text generation'] : [])
  ])] : []
  const visibleAddress = address.trim()

  useEffect(() => {
    if (!savedUrl) return
    let cancelled = false
    void window.electronAPI.modelHost.status().then(result => {
      if (!cancelled && result.success && result.status.address === savedUrl) {
        setReport(current => current?.address === savedUrl ? current : { address: savedUrl, health: result.status.health })
      }
    }).catch(() => {
      if (!cancelled) setReport(current => current?.address === savedUrl ? current : { address: savedUrl, health: null })
    })
    return () => { cancelled = true }
  }, [savedUrl])

  useEffect(() => {
    if (!preparation || !savedUrl) return
    let cancelled = false
    let attempts = 0
    let observedOffline = false
    const maxAttempts = preparation.kind === 'realtime' || preparation.kind === 'generation' ? 45 : 6
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      if (!preparation) return
      const result = await window.electronAPI.modelHost.check({ url: savedUrl }).catch(() => null)
      if (cancelled) return
      const next = result?.success ? result.health ?? null : null
      setReport({ address: savedUrl, health: next })
      if (!next) observedOffline = true
      const realtimeReconnected = next && observedOffline && preparation.kind === 'realtime' &&
        (next.state === 'ready' || next.state === 'busy')
      if (next && (readyFor(next, preparation) || realtimeReconnected)) {
        setMessage(preparation.kind === 'realtime' ? realtimePreparationMessage(next)
          : 'Host reconnected and the selected capability is ready.')
        setPreparation(null)
        return
      }
      if (++attempts < maxAttempts) timer = setTimeout(poll, 10000)
      else setMessage(next && preparation.kind === 'realtime' ? realtimePreparationMessage(next)
        : 'Readiness is still unconfirmed. Check the connection after the host reconnects.')
    }
    timer = setTimeout(poll, 10000)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [preparation, savedUrl])

  async function check(model?: typeof asrModel) {
    setBusy(true)
    setVerifiedModel(null)
    try {
      const result = await window.electronAPI.modelHost.check({ url: savedUrl })
      const next = result.success ? result.health ?? null : null
      setReport({ address: savedUrl, health: next })
      if (!next) {
        setMessage(result.error || 'Host unavailable. Check the connection after it reconnects.')
      } else if (preparation) {
        const ready = readyFor(next, preparation)
        setMessage(preparation.kind === 'realtime' ? realtimePreparationMessage(next)
          : ready ? (preparation.kind === 'engine'
          ? 'Host reconnected and this engine is ready.'
          : 'Host reconnected and this role is ready. Select the role explicitly to use it.')
          : 'The host answered. Readiness is still unconfirmed. Review the preparation log on the host.')
        if (ready || (next.state === 'ready' && !['validating', 'repairing'].includes(next.setup?.status ?? ''))) {
          setPreparation(null)
        }
      } else if (model) {
        setVerifiedModel(model)
        setMessage(next.asrModels?.includes(model)
          ? 'The host reports this engine is ready.'
          : 'The host answered. You can request preparation for this engine.')
      } else {
        setMessage('Connection checked.')
      }
    } catch {
      setReport({ address: savedUrl, health: null })
      setMessage('Could not check the connection.')
    } finally {
      setBusy(false)
    }
  }

  async function prepare(request: Preparation) {
    setBusy(true)
    setVerifiedModel(null)
    setMessage('Requesting preparation…')
    try {
      const result = request.kind === 'engine'
        ? await window.electronAPI.modelHost.prepareAsr({ model: request.model })
        : await window.electronAPI.modelHost.prepareRole({ role: request.kind })
      if (result.success) {
        setPreparation(request)
        setReport(undefined)
        setMessage(request.kind === 'engine'
          ? 'Preparation started on the host. It will reconnect after the model test.'
          : 'Preparation accepted. Check the connection after the host restarts to confirm readiness.')
      } else {
        setMessage(result.error || 'Preparation could not start.')
      }
    } catch {
      setMessage('Check the host before retrying. The preparation request may already be running.')
    } finally {
      setBusy(false)
    }
  }

  async function previewPairing() {
    setDialog('pair')
    setCode('')
    await checkPairingAddress()
  }

  async function checkPairingAddress() {
    setBusy(true)
    setCheckedAddress('')
    setPairingStatus('Checking the host…')
    try {
      const result = await window.electronAPI.modelHost.check({ url: visibleAddress })
      if (result.success && result.health) {
        setCheckedAddress(visibleAddress)
        setPairingStatus('Host answered.')
      } else {
        setPairingStatus(result.error || 'Could not check this address.')
      }
    } catch {
      setPairingStatus('Could not check this address.')
    } finally {
      setBusy(false)
    }
  }

  async function saveCertificate(file: File | undefined) {
    if (!file) return
    setBusy(true)
    setCheckedAddress('')
    try {
      if (file.size > 32768) throw new Error('Certificate exceeds 32 KB.')
      const pem = await file.text()
      if (!pem.includes('-----BEGIN CERTIFICATE-----') || pem.includes('PRIVATE KEY')) {
        throw new Error('Choose the public host-certificate.pem file.')
      }
      await updateConfig('transcription', { modelHostCertificatePem: pem })
      setPairingStatus('Host certificate saved. Check the address again before pairing.')
    } catch (error) {
      setPairingStatus(String(error))
    } finally {
      setBusy(false)
    }
  }

  async function pair() {
    setBusy(true)
    try {
      const result = await window.electronAPI.modelHost.pair({ url: visibleAddress, code })
      if (!result.success) {
        setPairingStatus(result.error || 'Could not pair this host.')
        return
      }
      setPairingWarning(result.warning || '')
      setReport(undefined)
      setDialog(null)
      setAddress('')
      setCode('')
      await refreshConfig('Paired')
      if (!result.warning) toast.success('Paired', 'Connection saved. Check capability readiness before use.')
    } catch {
      setPairingStatus('Could not confirm pairing. Check the saved connection before retrying.')
    } finally {
      setBusy(false)
    }
  }

  async function refreshConfig(action: string) {
    try {
      await loadConfig({ background: true })
    } catch {
      toast.error(action + ', but settings could not refresh', 'Reload settings to see the saved connection.')
    }
  }

  async function changeStepAside(value: ModelHostStepAside) {
    setBusy(true)
    try {
      const result = await window.electronAPI.modelHost.setStepAside({ value })
      if (!result.success) {
        toast.error('Could not save availability policy', result.error)
        return
      }
      await refreshConfig('Policy saved')
      setMessage(result.sent
        ? 'Availability policy confirmed by the host.'
        : 'Policy saved locally. Check the connection to apply it when the host is available.')
    } catch {
      toast.error('Could not save availability policy')
    } finally {
      setBusy(false)
    }
  }

  async function manage(request: ModelHostSettingsPatch | { action: ModelHostControl }) {
    setBusy(true)
    try {
      const result = await window.electronAPI.modelHost.manage(request)
      if (!result.success || !result.report) {
        setMessage(result.error || 'Could not apply host controls.')
        return
      }
      const response = result.report
      setReport(current => current?.address === savedUrl && current.health
        ? { address: savedUrl, health: { ...current.health, state: response.state, hostSettings: response.settings } }
        : current)
      setMessage('action' in request
        ? response.settings.admissionPaused ? 'New work is paused. Active work can finish.'
          : response.state === 'ready' || response.state === 'busy' ? 'Host admission resumed.'
            : 'Admission is enabled. Start the service from the host tray.'
        : 'Host resource settings applied.')
    } catch {
      setMessage('Could not confirm the change. Check the connection before trying again.')
    } finally {
      setBusy(false)
    }
  }

  async function grantHfAccess() {
    setBusy(true)
    try {
      const result = await window.electronAPI.modelHost.grantHfAccess()
      if (!result.success) {
        setMessage(result.error || 'Could not grant provider access.')
        return
      }
      const status = await window.electronAPI.modelHost.check({ url: savedUrl }).catch(() => null)
      if (status?.success && status.health) setReport({ address: savedUrl, health: status.health })
      setMessage('Hugging Face access granted. Check engine readiness after host validation.')
    } catch {
      setMessage('Could not confirm access. Check the connection before trying again.')
    } finally {
      setBusy(false)
    }
  }

  async function hostAction(action: 'testStereo' | 'diagnostics' | 'repair' | 'update' | 'forget') {
    setBusy(true)
    try {
      if (action === 'forget') {
        const result = await window.electronAPI.modelHost.forget()
        if (!result.success) {
          toast.error('Could not forget host')
          return
        }
        setReport(undefined)
        setPreparation(null)
        setVerifiedModel(null)
        setPairingWarning('')
        setMessage('')
        await refreshConfig('Host disconnected')
        if (result.revoked === false) {
          setMessage('Disconnected here. The host could not confirm access removal. Check pairing on that computer.')
        } else toast.success('Host disconnected')
        return
      }
      const result = await window.electronAPI.modelHost[action]()
      if ((action === 'repair' || action === 'update') && result.success) {
        setReport(undefined)
        setVerifiedModel(null)
      }
      setMessage(result.success
        ? action === 'update' ? 'Installer sent. Check the connection and version after the service restarts.'
        : action === 'testStereo' ? 'Stereo file test passed. Both tones and their one-second overlap were preserved.' +
          ('detector' in result ? ` ${result.detector} processed both tracks.` : '')
        : (action === 'diagnostics'
          ? 'Diagnostics retrieved. Open the host tray to inspect the logs.'
          : 'Repair accepted. Check the connection after the host reconnects.')
        : result.error || 'The host could not complete the request.')
    } catch {
      setMessage('Could not confirm the request. Check the saved connection before retrying.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-4">
      {savedUrl && (
        <Card>
          <CardHeader className="gap-2 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 space-y-2">
              <CardTitle className="flex items-center gap-2">
                <Server aria-hidden="true" className="h-4 w-4 shrink-0" />
                <span className="break-all">{hostName(savedUrl)}</span>
              </CardTitle>
              <CardDescription className="break-all">{savedUrl} · {paired ? 'Paired' : 'Awaiting pairing'}</CardDescription>
            </div>
            <span className="text-sm text-muted-foreground" role="status">
              {health ? STATE_LABELS[health.state] || health.state
                : preparation ? 'Waiting for the host after preparation'
                : report?.address === savedUrl ? 'Host did not answer' : 'Connection unverified'}
            </span>
          </CardHeader>
          <CardContent className="divide-y divide-border">
            <div className="flex flex-wrap items-center justify-between gap-3 border-t py-4">
              <div className="space-y-1">
                <h4 className="text-sm font-medium">Execution backend</h4>
                <CardDescription>
                  {health?.gpu?.name || (hostSettings ? 'CPU processing' :
                    health?.acceleration && BACKENDS[health.acceleration] || 'Backend unconfirmed')}
                  {health?.version && <> · Service {health.version}</>}
                </CardDescription>
                {hostSettings && (
                  <select id="model-host-backend" aria-label="Execution backend" className={SELECT_CLASS}
                    value={hostSettings.backend} disabled={busy || !!preparation || health?.state === 'busy'}
                    onChange={event => void manage({ backend: event.target.value as ModelHostBackend })}>
                    {(Object.keys(BACKENDS) as ModelHostBackend[]).map(value =>
                      <option key={value} value={value} disabled={!hostSettings.supportedBackends.includes(value)}>
                        {BACKENDS[value]}{hostSettings.supportedBackends.includes(value) ? '' : ' · No validated engine'}
                      </option>)}
                  </select>
                )}
                {!hostSettings && health && paired && (
                  <CardDescription>Update the host service to manage its backend and resources.</CardDescription>
                )}
                {health?.reason && <CardDescription>{health.reason}</CardDescription>}
                {health?.setup?.reason && health.setup.reason !== health.reason && (
                  <CardDescription>{health.setup.reason}</CardDescription>
                )}
              </div>
              <Button variant="outline" disabled={busy} onClick={() => void check()}>Check connection</Button>
            </div>
            <div className="flex flex-wrap items-start justify-between gap-3 py-4">
              <div className="min-w-0 flex-1 space-y-1">
                <h4 className="text-sm font-medium">Engine readiness</h4>
                {hostSettings?.engines.length ? (
                  <details className="text-sm">
                    <summary className="cursor-pointer py-1 text-primary">
                      {hostSettings.engines.filter(engine => engine.permitted).length} of {hostSettings.engines.length}
                      {' '}engine configurations allowed · Details
                    </summary>
                  <ul className="mt-2 space-y-2 break-words text-sm">
                    {hostSettings.engines.map((engine, index) => (
                      <li key={`${engine.stage}:${engine.model}:${engine.revision}:${index}`}>
                        <span className="font-medium">
                          {REMOTE_ASR_LABELS[engine.model as keyof typeof REMOTE_ASR_LABELS] ?? engine.model}
                        </span>
                        <p className="text-muted-foreground">
                          {ENGINE_STAGES[engine.stage] ?? engine.stage} · {BACKENDS[engine.backend] || engine.backend}
                          {engine.limits?.maxChannels && <>
                            {engine.limits.maxChannels === 1 ? ' · Mono' : ` · Up to ${engine.limits.maxChannels} channels`}
                          </>}
                          {' · '}{engine.permitted ? 'Available under this policy' : 'Excluded by backend policy'}
                        </p>
                        {(engine.revision || engine.testedAt) && (
                          <p className="text-muted-foreground">
                            {[engine.revision, engine.testedAt].filter(Boolean).join(' · ')}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                  </details>
                ) : (
                  <CardDescription className="break-words">
                    {engines.length ? engines.map(model => REMOTE_ASR_LABELS[model as keyof typeof REMOTE_ASR_LABELS] ?? model).join(' · ')
                      : health ? 'The host reports no validated engines.' : 'Check the connection to confirm its engines.'}
                  </CardDescription>
                )}
              </div>
              {paired && <Button variant="outline" onClick={() => {
                setDialog('models')
                if (hostSettings) {
                  void window.electronAPI.modelHost.manage().then(result => {
                    const next = result.report?.settings
                    if (!next?.modelStorage) return
                    setReport(current => current?.address === savedUrl && current.health?.hostSettings
                      ? { address: savedUrl, health: { ...current.health, hostSettings: { ...current.health.hostSettings,
                        modelStorage: next.modelStorage } } } : current)
                  }).catch(() => { /* Existing health describes the last known model location. */ })
                }
              }}>Manage models</Button>}
            </div>
            <div className="flex flex-wrap items-start justify-between gap-3 pt-4">
              <div className="min-w-0 flex-1 space-y-1">
                <h4 className="text-sm font-medium">Provider access</h4>
                <CardDescription>
                  {health?.providerAccess?.huggingFace ? 'Hugging Face access is configured on this host.'
                    : 'Hugging Face access can be granted separately for gated model setup.'}
                </CardDescription>
              </div>
              {paired && <Button variant="outline" disabled={busy || !health || health.providerAccess?.huggingFace}
                onClick={() => void grantHfAccess()}>Send Hugging Face token</Button>}
            </div>
          </CardContent>
        </Card>
      )}

      {pairingWarning && (
        <div role="alert" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
          <strong>Paired, with a setup problem</strong>
          <p>{pairingWarning}</p>
        </div>
      )}

      <Card>
        <CardHeader>
          <CardTitle>{paired ? 'Connect another computer' : 'Connect a computer'}</CardTitle>
          <CardDescription>
            {paired ? 'Next supports one paired computer. Disconnect this host to connect another.'
              : 'Run the Next Model Host installer on the remote computer. Enter the address from its tray icon to preview pairing.'}
          </CardDescription>
        </CardHeader>
        {!paired && (
          <CardContent>
            <form className="space-y-2" onSubmit={event => {
              event.preventDefault()
              if (visibleAddress && !busy) void previewPairing()
            }}>
              <label htmlFor="model-host-url" className="text-sm font-medium">Host address</label>
              <div className="flex flex-col items-stretch gap-3 sm:flex-row">
                <Input id="model-host-url" value={address} placeholder="https://computer.example:8766"
                  disabled={busy} onChange={event => setAddress(event.target.value)} />
                <Button type="submit" disabled={busy || !visibleAddress}>Preview pairing</Button>
              </div>
            </form>
          </CardContent>
        )}
      </Card>

      {paired && (
        <Card>
          <CardHeader>
            <CardTitle>Host configuration · {hostName(savedUrl)}</CardTitle>
          </CardHeader>
          <CardContent>
            <details className="space-y-4" open>
              <summary className="cursor-pointer text-sm font-medium text-primary">Advanced settings</summary>
              <div className="grid gap-4 md:grid-cols-2">
                {hostSettings?.temporaryAudio && (
                  <div className="space-y-2">
                    <label htmlFor="host-temporary-audio" className="block text-sm font-medium">Temporary audio</label>
                    <select id="host-temporary-audio" className={SELECT_CLASS} value={hostSettings.temporaryAudio}
                      disabled={busy || !!preparation || health?.state === 'busy'}
                      onChange={event => void manage({ temporaryAudio: event.target.value as ModelHostTemporaryAudio })}>
                      <option value="erase">Erase after processing</option>
                      <option value="recover-interrupted">Keep briefly if interrupted</option>
                    </select>
                    <CardDescription>
                      Eligible uploads have a 15-minute recovery window. The host erases expired input when running.
                    </CardDescription>
                  </div>
                )}
                {hostSettings?.minCudaFreeMiB !== undefined && health?.gpu?.vramMiB && health.gpu.vramMiB > 0 && (
                  <div className="space-y-2">
                    <label htmlFor="host-cuda-free-memory" className="block text-sm font-medium">Minimum free CUDA memory</label>
                    <select id="host-cuda-free-memory" className={SELECT_CLASS} value={hostSettings.minCudaFreeMiB}
                      disabled={busy || !!preparation || health.state === 'busy'}
                      onChange={event => void manage({ minCudaFreeMiB: Number(event.target.value) })}>
                      <option value={0}>Automatic</option>
                      {[...new Set([2048, 4096, 8192, hostSettings.minCudaFreeMiB])]
                        .filter(value => value > 0 && (value <= (health.gpu?.vramMiB ?? 0) || value === hostSettings.minCudaFreeMiB))
                        .sort((a, b) => a - b).map(value => <option key={value} value={value}>{value / 1024} GiB</option>)}
                    </select>
                    <CardDescription>CUDA work waits for this much free memory before starting.</CardDescription>
                  </div>
                )}
                {hostSettings && (
                  <div className="space-y-2">
                    <label htmlFor="host-cpu-budget" className="block text-sm font-medium">Worker CPU thread budget</label>
                    <select id="host-cpu-budget" className={SELECT_CLASS} value={hostSettings.cpuPercent}
                      disabled={busy || !!preparation || health?.state === 'busy'}
                      onChange={event => void manage({ cpuPercent: Number(event.target.value) })}>
                      {[...new Set([...WORKER_BUDGETS, hostSettings.cpuPercent])].sort((a, b) => a - b).map(percent =>
                        <option key={percent} value={percent}>{percent}%</option>)}
                    </select>
                    <CardDescription>
                      {hostSettings.workerThreads} worker threads · {hostSettings.parallelJobs} simultaneous job
                    </CardDescription>
                  </div>
                )}
                <div className="space-y-2">
                  <label htmlFor="model-host-step-aside" className="block text-sm font-medium">
                    When this computer is in use
                  </label>
                  <select id="model-host-step-aside" className={SELECT_CLASS} value={stepAside} disabled={busy}
                    onChange={event => void changeStepAside(event.target.value as ModelHostStepAside)}>
                    {STEP_ASIDE_CHOICES.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
                  </select>
                </div>
                <div className="space-y-2">
                  <h4 className="text-sm font-medium">Service maintenance</h4>
                  <div className="flex flex-wrap gap-2">
                    {hostSettings && <Button variant="outline" disabled={busy || !!preparation}
                      onClick={() => void manage({ action: hostSettings.admissionPaused ? 'resume-admission' : 'pause-admission' })}>
                      {hostSettings.admissionPaused ? 'Resume admission' : 'Pause admission'}
                    </Button>}
                    <Button variant="outline" disabled={busy || !!preparation} onClick={() => void hostAction('testStereo')}>
                      Test stereo with synthetic tones
                    </Button>
                    <Button variant="outline" disabled={busy} onClick={() => void hostAction('diagnostics')}>
                      Check diagnostics
                    </Button>
                    <Button variant="outline" disabled={busy || !!preparation} onClick={() => void hostAction('repair')}>
                      Repair
                    </Button>
                    <Button variant="outline" disabled={busy || !!preparation || health?.state === 'busy'}
                      onClick={() => void hostAction('update')}>
                      Update service…
                    </Button>
                  </div>
                  <CardDescription>Pausing admission lets jobs already running finish. The host tray controls the service.</CardDescription>
                </div>
              </div>
              <div className="border-t pt-4">
                <Button variant="outline" disabled={busy} onClick={() => void hostAction('forget')}>
                  Disconnect this host
                </Button>
              </div>
            </details>
          </CardContent>
        </Card>
      )}

      {message && !dialog && <p role="status" className="text-sm text-muted-foreground">{message}</p>}

      <Dialog open={dialog === 'pair'} onOpenChange={open => { if (!open) setDialog(null) }}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogTitle>Pair a computer</DialogTitle>
          <DialogDescription className="break-all">{visibleAddress}</DialogDescription>
          <p role="status" className="text-sm text-muted-foreground">{pairingStatus}</p>
          <div className="space-y-2">
            <label htmlFor="model-host-certificate" className="text-sm font-medium">Host certificate</label>
            <Input id="model-host-certificate" type="file" accept=".pem,.cer" disabled={busy}
              onChange={event => void saveCertificate(event.target.files?.[0])} />
            <CardDescription>
              If the service uses a private certificate, get its public host-certificate.pem directly from the host.
            </CardDescription>
            {config?.transcription?.modelHostCertificatePem && (
              <Button variant="outline" disabled={busy} onClick={async () => {
                setBusy(true)
                setCheckedAddress('')
                try {
                  await updateConfig('transcription', { modelHostCertificatePem: '' })
                  setPairingStatus('Certificate trust removed. Check the address again.')
                } catch {
                  setPairingStatus('Could not remove the saved certificate.')
                } finally {
                  setBusy(false)
                }
              }}>Remove certificate trust</Button>
            )}
            <Button variant="outline" disabled={busy} onClick={() => void checkPairingAddress()}>Check address</Button>
          </div>
          <div className="space-y-2 border-t pt-4">
            <label htmlFor="model-host-code" className="text-sm font-medium">Pairing code</label>
            <Input id="model-host-code" value={code} inputMode="numeric" disabled={busy}
              onChange={event => setCode(event.target.value.replace(/\D/g, '').slice(0, 12))} />
            <CardDescription>
              Use the code shown in the host tray, or leave it empty during the host’s automatic pairing window.
              Provider access is configured separately after pairing.
            </CardDescription>
          </div>
          <Button disabled={busy || paired || checkedAddress !== visibleAddress || (code.length > 0 && code.length < 4)}
            onClick={() => void pair()}>Pair</Button>
        </DialogContent>
      </Dialog>

      <Dialog open={dialog === 'models'} onOpenChange={open => { if (!open) setDialog(null) }}>
        <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
          <DialogTitle>Manage models</DialogTitle>
          <DialogDescription>Prepare engines on {hostName(savedUrl)} and check their readiness.</DialogDescription>
          {hostSettings?.modelStorage && (
            <div className="space-y-1 rounded-md border p-3">
              <h4 className="text-sm font-medium">Model storage on {hostName(savedUrl)}</h4>
              <CardDescription className="break-all">{hostSettings.modelStorage.path}</CardDescription>
              <CardDescription>{hostSettings.modelStorage.freeBytes === null
                ? 'Free space is unavailable.'
                : `${(hostSettings.modelStorage.freeBytes / 1024 ** 3).toFixed(1)} GiB free`}</CardDescription>
            </div>
          )}
          {health?.modelManagement && !Object.values(health.modelManagement).some(Boolean) && (
            <CardDescription>The service can run prepared models. To install or verify models from Next, start the tray app on {hostName(savedUrl)}.</CardDescription>
          )}
          <div className="space-y-2">
            <label htmlFor="host-asr-engine" className="text-sm font-medium">Prepare transcription on this host</label>
            <div className="flex flex-wrap gap-2">
              <select id="host-asr-engine" className={SELECT_CLASS} value={asrModel} disabled={busy || !!preparation}
                onChange={event => { setAsrModel(event.target.value as typeof asrModel); setVerifiedModel(null) }}>
                {REMOTE_ASR_MODELS.map(model => <option key={model} value={model}>{REMOTE_ASR_LABELS[model]}</option>)}
              </select>
              <Button variant="outline" disabled={busy || !!preparation} onClick={() => void check(asrModel)}>
                Check selected model
              </Button>
              <Button variant="outline" disabled={busy || !!preparation || verifiedModel !== asrModel || health?.modelManagement?.asr === false}
                onClick={() => void prepare({ kind: 'engine', model: asrModel })}>Prepare engine</Button>
            </div>
            <CardDescription>Preparation can download model files and requires an idle host.</CardDescription>
          </div>
          <div className="space-y-2 border-t pt-4">
            <h4 className="text-sm font-medium">Prepare additional host roles</h4>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" disabled={busy || !!preparation || health?.modelManagement?.semantic === false}
                onClick={() => void prepare({ kind: 'semantic' })}>Prepare semantic search</Button>
              <Button variant="outline" disabled={busy || !!preparation || health?.modelManagement?.realtime === false}
                onClick={() => void prepare({ kind: 'realtime' })}>Prepare realtime transcription</Button>
              <Button variant="outline" disabled={busy || !!preparation || health?.modelManagement?.generation === false}
                onClick={() => void prepare({ kind: 'generation' })}>Prepare text generation</Button>
            </div>
            <CardDescription>
              Semantic search requires the imported ONNX assets in the host’s models/nemotron-3-embed-1b folder.
              Realtime preparation checks mono first, then tests both stereo tracks in two concurrent CUDA contexts.
              Text generation rechecks configured Speed and Precision models in place. Without a profiles folder,
              the host prepares the default model (about 5.7 GB to download).
            </CardDescription>
            {health && <div aria-label="Realtime transcription readiness" className="flex flex-wrap gap-x-4 text-sm">
              <span>Mono realtime · {realtimeReadiness(health).mono ? 'Ready' : 'Unconfirmed'}</span>
              <span>Stereo realtime · {realtimeReadiness(health).stereo ? 'Ready' : 'Unconfirmed'}</span>
            </div>}
          </div>
          <div className="space-y-2 border-t pt-4">
            <Button variant="outline" disabled={busy} onClick={() => void check()}>Check connection</Button>
            {message && <p role="status" className="text-sm text-muted-foreground">{message}</p>}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
