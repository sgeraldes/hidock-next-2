import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Activity, AudioLines, ChevronDown, Clock, ListChecks, Network, Radio, Search, Server, Text, Users } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { GenerationProfilesSettings } from '@/components/settings/GenerationProfilesSettings'
import { sameGenerationBinding, type GenerationProfilesState, type GenerationTask } from '@/shared/generation-profiles'
import { processingTaskFields, readProcessingTaskSettings, type ProcessingTaskId } from '@/shared/processing-task-settings'
import { useConfigStore } from '@/store/domain/useConfigStore'

const tasks = {
  fileTranscription: { title: 'File transcription', icon: AudioLines },
  voiceDetection: { title: 'Voice detection', icon: Activity },
  speakerDiarization: { title: 'Speaker diarization', icon: Users },
  summary: { title: 'Summaries', icon: Text },
  actions: { title: 'Actions and decisions', icon: ListChecks },
  graph: { title: 'Knowledge graph', icon: Network },
  timeline: { title: 'Timeline', icon: Clock },
  search: { title: 'Search and index', icon: Search },
  liveAudio: { title: 'Live transcription', icon: Radio },
} as const

const generationTasks: Partial<Record<ProcessingTaskId, GenerationTask>> = {
  summary: 'summary',
  actions: 'actionable',
  graph: 'graphExtract',
  timeline: 'timeline',
}

type LinkedSection = 'transcription' | 'quality' | 'speakers' | 'pipeline' | 'ai-providers'
const relatedSettings: Partial<Record<ProcessingTaskId, { section: LinkedSection; label: string }>> = {
  fileTranscription: { section: 'transcription', label: 'Edit routing rules' },
  voiceDetection: { section: 'quality', label: 'Audio quality settings' },
  search: { section: 'ai-providers', label: 'Embedding provider and index maintenance' },
  speakerDiarization: { section: 'speakers', label: 'Speaker settings' },
}

const groups: readonly { title: string; tasks: readonly ProcessingTaskId[] }[] = [
  { title: 'Audio', tasks: ['fileTranscription', 'voiceDetection', 'speakerDiarization'] },
  { title: 'Analysis', tasks: ['summary', 'actions', 'graph', 'timeline'] },
  { title: 'Retrieval', tasks: ['search'] },
]

type FieldSupport = Record<string, true | readonly (string | number)[]>

const runtimeFields: Partial<Record<ProcessingTaskId, FieldSupport>> = {
  voiceDetection: { uncertainAudio: ['keep'], deviceMetadata: ['ignore'], execution: true, whenBusy: true, speechPolicy: true, paddingMs: true, silenceMs: true, minSpeechMs: true },
  fileTranscription: { execution: true, whenBusy: true, language: true, retries: true, channelPolicy: ['preserve'],
    segmentation: true, lowConfidence: true },
  speakerDiarization: { speakerHandling: true, voiceMatching: ['anonymous'], execution: ['remote'], whenBusy: true, matchThreshold: ['conservative', 'balanced'] },
  summary: { modelSelection: ['automatic', 'off'], preference: true, execution: ['remote'], output: true, language: true, context: ['transcript', 'meeting'], citations: true },
  actions: { modelSelection: ['automatic', 'off'], preference: true, execution: ['remote'], extract: true, owner: true, minConfidence: true, evidence: true, dueDates: true },
  graph: { modelSelection: ['automatic', 'off'], preference: true, execution: ['remote'], entities: ['people-projects', 'all'], relationships: ['explicit'], evidence: ['quotes'] },
  timeline: { modelSelection: ['automatic', 'off'], preference: true, execution: ['remote'], refresh: true, granularity: [5, 15], labels: ['topics', 'topics-decisions'], minSegmentSeconds: true },
  search: { execution: true, retrieval: true, results: true, reranking: true, refresh: true },
  liveAudio: { execution: ['remote'], whenBusy: true, streamingEngine: true, partialText: true, preRollMs: true,
    reconnectBufferMs: true, latency: true, recovery: true },
}

const primaryFields: Partial<Record<ProcessingTaskId, readonly string[]>> = {
  fileTranscription: ['ranking'],
  voiceDetection: ['detector', 'speechPolicy'],
  speakerDiarization: ['speakerHandling', 'overlap'],
  summary: ['modelSelection', 'preference'],
  actions: ['modelSelection', 'preference'],
  graph: ['modelSelection', 'preference'],
  timeline: ['modelSelection', 'preference'],
  search: ['retrieval'],
  liveAudio: ['streamingEngine'],
}

function GenerationTaskFields({ task, generation }: { task: ProcessingTaskId; generation: GenerationTask }) {
  const [profiles, setProfiles] = useState<GenerationProfilesState>()
  return <>
    <GenerationProfilesSettings task={generation} onProfilesChange={setProfiles} />
    <TaskFields task={task} profiles={profiles} />
  </>
}

function TaskFields({ task, profiles }: { task: ProcessingTaskId; profiles?: GenerationProfilesState }) {
  const config = useConfigStore(state => state.config)
  const settings = config?.processingTasks
  const generation = generationTasks[task]
  const pinnedGeneration = generation ? config?.generationProfiles?.[generation] : undefined
  const currentGeneration = pinnedGeneration ?? (generation ? profiles?.preferred?.[generation]?.binding : undefined)
  const profileOffer = currentGeneration && profiles?.offers?.[currentGeneration.profile]
  const verifiedOffer = sameGenerationBinding(currentGeneration, profileOffer) ? profileOffer : undefined
  const maxOutputTokens = verifiedOffer ? Math.min(2048, verifiedOffer.maxOutputTokens) : undefined
  const update = useConfigStore(state => state.updateConfig)
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const [message, setMessage] = useState('')
  const [hasSilero, setHasSilero] = useState(false)
  useEffect(() => {
    if (task !== 'voiceDetection') return
    let current = true
    setHasSilero(false)
    void window.electronAPI?.modelHost?.status?.().then(result => {
      if (current && result.success) setHasSilero(result.status.health?.hostSettings?.engines.some(
        offer => offer.permitted && offer.stage === 'vad' && offer.model === 'silero-6.2-stereo'
      ) ?? false)
    }).catch(() => { /* No remote offer. Keep a saved detector removable. */ })
    return () => { current = false }
  }, [task, config?.transcription.modelHostUrl])
  const values: Record<string, string | number | null> = readProcessingTaskSettings(settings, task)
  const [searchRoute, setSearchRoute] = useState('')
  useEffect(() => {
    if (task !== 'search') return
    let current = true
    setSearchRoute('')
    if (values.retrieval === 'keyword') return
    void window.electronAPI?.rag?.status?.().then(result => {
      if (!current) return
      const status = result.success ? result.data : null
      const provider = status?.embedProviderLabel
      setSearchRoute(provider
        ? `Selected provider: ${provider}. ${status.embedDocumentCount} searchable documents.`
        : 'No active embedding provider.')
    }).catch(() => { if (current) setSearchRoute('Could not check the embedding provider.') })
    return () => { current = false }
  }, [task, values.execution, values.retrieval, config?.transcription.modelHostUrl])
  const fields: Record<string, { label: string; options: readonly (readonly [string | number, string])[] }> =
    processingTaskFields[task]

  async function save(key: string, value: string | number | null) {
    if (saving.current) return
    saving.current = true
    setBusy(true)
    setMessage('')
    try {
      const clearDetector = task === 'voiceDetection' && key === 'execution' && value !== 'remote'
      await update('processingTasks', { [task]: { [key]: value, ...(clearDetector && { detector: null }),
        ...((clearDetector || (key === 'detector' && !value)) && { sensitivity: null }) } })
      setMessage(value === null ? 'Inherited setting saved.' : 'Saved for the next run.')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not save this setting.')
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  const primary = primaryFields[task] ?? []
  function renderFields(isPrimary: boolean) {
    return <div className={isPrimary
      ? 'grid grid-cols-[repeat(auto-fit,minmax(min(260px,100%),1fr))] gap-3'
      : 'grid grid-cols-[repeat(auto-fit,minmax(min(180px,100%),1fr))] gap-3'}>
        {isPrimary && task === 'fileTranscription' && <FileEngineControl />}
        {Object.entries(fields).filter(([key]) => primary.includes(key) === isPrimary).map(([key, field]) => {
          const pyannoteSpeakerCount = task === 'speakerDiarization' && key === 'expectedSpeakers' &&
            config?.transcription.speakerEngine === 'pyannote-local' && config.transcription.speakerLinkingEnabled === true
          const file = config?.transcription
          const fileSupport = task === 'fileTranscription' && (
            key === 'ranking' ? (file?.modelHostUrl ? ['balanced', 'latency'] : undefined)
              : key === 'wordTimestamps' ? (file?.modelHostUrl ? ['optional', 'required'] : ['optional'])
              : key === 'vocabulary' ? ['none', ...(file?.provider === 'gemini' ? ['meeting-project'] : []),
                ...(file?.localAsrVocabularyFile ? ['dictionary'] : [])] : undefined)
          const support = fileSupport || (key === 'minTotalSpeech'
            ? values.detector === 'silero' && values.execution === 'remote' && hasSilero &&
              values.speechPolicy !== 'protect-quiet' && values.speechPolicy !== 'keep-all' &&
              values.uncertainAudio !== 'keep' ? true : undefined
            : key === 'sensitivity' && values.detector === 'silero' && hasSilero ? true
            : task === 'voiceDetection' && key === 'detector' && hasSilero && values.execution === 'remote'
            ? ['silero'] : pyannoteSpeakerCount ? true
              : generation && key === 'outputTokens' ? maxOutputTokens === undefined ? undefined
                : field.options.map(([value]) => value).filter(value => typeof value === 'number' && value <= maxOutputTokens)
              : generation && key === 'contextTokens' ? verifiedOffer ? field.options.map(([value]) => value).filter(value => value === verifiedOffer.maxContextTokens) : undefined
              : generation && key === 'whenBusy' ? true
              : generation && key === 'variation' ? (verifiedOffer ? true : undefined)
              : runtimeFields[task]?.[key])
          const generationNote = !generation ? undefined
            : key === 'whenBusy' ? 'Wait checks availability for up to two minutes before sending. Stop task sends nothing while busy.'
            : key === 'reasoning' ? 'The paired generation API has no reasoning-level control.'
            : key === 'execution' ? 'This task supports a paired host override. Local-only generation is unavailable here.'
            : key === 'modelSelection' ? 'Generation rules are unavailable. A pinned model takes priority over automatic selection.'
            : key === 'contextTokens' && verifiedOffer ? 'This runtime has a fixed ' + verifiedOffer.maxContextTokens.toLocaleString('en-US') + '-token context, including output.'
            : key === 'outputTokens' && maxOutputTokens !== undefined ? 'The paired runtime allows up to ' + maxOutputTokens.toLocaleString('en-US') + ' output tokens.'
            : ['contextTokens', 'outputTokens', 'variation'].includes(key) && !verifiedOffer
              ? 'Choose a compatible, verified model on the paired computer to use this setting.'
              : undefined
          const usable = (value: string | number) => support === true || support?.includes(value) === true
          const currentValue = values[key]
          return (
            <label key={key} className="block min-w-0 space-y-1 text-sm">
              <span>{field.label}</span>
              <select aria-label={field.label} className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                value={String(currentValue ?? '')} disabled={busy || ((!support || (generation && Array.isArray(support) && support.length === 0)) && currentValue == null)}
                onChange={event => {
                  const option = field.options.find(([value]) => String(value) === event.target.value)
                  if (!option || usable(option[0])) void save(key, option?.[0] ?? null)
                }}>
                <option value="">Inherit current setting</option>
                {field.options.map(([value, label]) => <option key={value} value={value} disabled={!usable(value)}>
                  {label}{usable(value) ? '' : ' · unavailable'}
                </option>)}
              </select>
              {key === 'minTotalSpeech' && <span className="block text-xs text-muted-foreground">
                Skip automatic transcription only if Silero and signal activity both fall below this total.
                Manual transcription stays available.
              </span>}
              {key === 'deviceMetadata' && <span className="block text-xs text-muted-foreground">
                Only aggregate activity is available. It cannot identify speech on either track.
              </span>}
              {key === 'uncertainAudio' && <span className="block text-xs text-muted-foreground">
                Keep audio sends the entire file to ASR, including quiet passages.
              </span>}
              {task === 'search' && key === 'execution' && (
                <span className="block text-xs text-muted-foreground">
                  <strong className="block text-foreground" aria-live="polite">
                    {values.retrieval === 'keyword' ? 'Keyword searches skip embeddings.' : searchRoute}
                  </strong>
                  Remote uses the paired embedding model. Local uses Nemotron ONNX.
                  Search requires a compatible index for the chosen model.
                </span>
              )}
              {task === 'fileTranscription' && key === 'ranking' && (
                <span className="block text-xs text-muted-foreground">
                  Applies to automatic selection on the paired host. Latency uses comparable completed runs.
                  Accuracy and price measurements are unavailable.
                </span>
              )}
              {task === 'fileTranscription' && key === 'wordTimestamps' && (
                <span className="block text-xs text-muted-foreground">
                  Required uses native word times from qualified Cohere Transcribe 2 or Nemotron 3.5 engines.
                </span>
              )}
              {task === 'fileTranscription' && key === 'vocabulary' && (
                <span className="block text-xs text-muted-foreground">
                  Gemini uses meeting context. Local MCP ASR uses the dictionary configured in its service settings.
                </span>
              )}
              {task === 'fileTranscription' && key === 'lowConfidence' && (
                <span className="block text-xs text-muted-foreground">
                  Review flags transcript validity and audio alignment findings in Activity.
                </span>
              )}
              {task === 'speakerDiarization' && key === 'whenBusy' && (
                <span className="block text-xs text-muted-foreground">Waiting applies to paired hosts with durable jobs.</span>
              )}
              {task === 'liveAudio' && key === 'whenBusy' && (
                <span className="block text-xs text-muted-foreground">
                  Wait checks the paired host during the reconnect window (default 10 s). Only pre-roll is held at startup.
                  Stop task leaves the recording running.
                </span>
              )}
              {task === 'liveAudio' && (key === 'partialText' || key === 'preRollMs') && (
                <span className="block text-xs text-muted-foreground">Applies to paired Nemotron streams.</span>
              )}
              {task === 'fileTranscription' && key === 'execution' &&
                <span className="block text-xs text-muted-foreground">Default for files without a matching rule or explicit engine.</span>}
              {generation && key === 'preference' && <span className="block text-xs text-muted-foreground">
                {pinnedGeneration ? 'Pinned model takes priority.' : 'Used when this task runs remotely.'}
              </span>}
              {generationNote && <span className="block text-xs text-muted-foreground">{generationNote}</span>}
              {!support && !generationNote && <span className="block text-xs text-muted-foreground">
                {task === 'speakerDiarization' && key === 'expectedSpeakers' ? 'Requires the local pyannote engine'
                    : key === 'sensitivity' ? 'Choose Silero ONNX to set the speech threshold'
                    : key === 'detector' ? (hasSilero ? 'Choose remote execution for Silero ONNX'
                      : 'Prepare Silero on the paired computer') : 'Unavailable in this installation'}
              </span>}
            </label>
          )
        })}
      </div>
  }

  return <div className="space-y-4">
    {primary.length > 0 && renderFields(true)}
    <details open>
      <summary className="mb-3 cursor-pointer text-sm font-medium">Advanced settings</summary>
      {renderFields(false)}
    </details>
    {message && <p role="status" className="mt-2 text-sm">{message}</p>}
  </div>
}

function TaskRow({ task, expanded, toggle, children, detail, policy }: {
  task: ProcessingTaskId
  expanded?: boolean
  toggle: () => void
  children?: ReactNode
  detail: string
  policy: string
}) {
  const { title, icon: Icon } = tasks[task]
  return (
    <div className="border-t border-border">
      <button type="button" aria-expanded={children ? !!expanded : undefined} onClick={toggle}
        className="flex w-full items-center gap-3 py-3 text-left hover:text-primary">
        <Icon className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <span className="min-w-0 flex-1 break-words"><strong>{title}</strong>
          <span className="block text-sm text-muted-foreground">{detail}</span>
        </span>
        <span className="ml-auto hidden shrink-0 text-sm text-primary sm:inline">{policy}</span>
        <ChevronDown aria-hidden="true" className={expanded ? 'h-4 w-4 shrink-0' : 'h-4 w-4 shrink-0 -rotate-90'} />
      </button>
      {expanded && <div className="space-y-4 rounded-md bg-muted/40 p-3 sm:p-4">{children}</div>}
    </div>
  )
}

function FileEngineControl() {
  const config = useConfigStore(state => state.config?.transcription)
  const save = useConfigStore(state => state.updateConfig)
  const [models, setModels] = useState<string[]>([])
  const [message, setMessage] = useState('')
  const [saving, setSaving] = useState(false)
  const destination = useConfigStore(state =>
    readProcessingTaskSettings(state.config?.processingTasks, 'fileTranscription').execution) ?? config?.processingDestination
  const remoteSelected = destination === 'remote' || destination === 'prefer-remote' ||
    (!destination && config?.provider === 'remote-worker')
  useEffect(() => {
    if (!remoteSelected) return
    let current = true
    void window.electronAPI.modelHost?.status?.().then(result => {
      if (current && result.success) setModels(result.status.health?.asrModels ?? [])
    }).catch(() => { /* The saved engine remains visible while the host is offline. */ })
    return () => { current = false }
  }, [config?.modelHostUrl, remoteSelected])
  const selected = config?.remoteAsrModel ?? ''
  return <div className="space-y-1">
    <label className="block max-w-lg space-y-1 text-sm">
      <span>Transcription engine</span>
      <select className="block h-9 w-full rounded-md border border-input bg-background px-2"
        value={remoteSelected ? selected : ''} disabled={saving || !remoteSelected || !models.length}
        onChange={async event => {
          const model = event.target.value
          if (model && !models.includes(model)) return
          setSaving(true)
          setMessage('')
          try { await save('transcription', { remoteAsrModel: model }) }
          catch (cause) { setMessage(cause instanceof Error ? cause.message : 'Could not save the engine.') }
          finally { setSaving(false) }
        }}>
        <option value="">Follow rules and use the host default</option>
        {remoteSelected && selected && !models.includes(selected) && <option value={selected} disabled>{selected} · unavailable</option>}
        {models.map(model => <option key={model} value={model}>{model}</option>)}
      </select>
    </label>
    {message && <p role="alert" className="text-sm text-destructive">{message}</p>}
  </div>
}

function DefaultDestinationCard({ simulate }: { simulate?: () => void }) {
  const config = useConfigStore(state => state.config)
  const updateConfig = useConfigStore(state => state.updateConfig)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const destination = config?.transcription.processingDestination
  let host: string | undefined
  try {
    if (config?.transcription.modelHostUrl) host = new URL(config.transcription.modelHostUrl).hostname
  } catch { /* Invalid saved URLs remain editable in Computers. */ }

  async function change(value: string) {
    if (value !== '' && value !== 'prefer-remote' && value !== 'remote' && value !== 'local') return
    setSaving(true)
    setError('')
    try {
      await updateConfig('transcription', { processingDestination: value || null })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save the destination.')
    } finally {
      setSaving(false)
    }
  }

  return <Card>
    <CardContent className="flex flex-wrap items-center justify-between gap-4 p-4">
      <div>
        <p className="flex items-center gap-2 font-semibold"><Server className="h-4 w-4 text-primary" aria-hidden="true" />
          {destination === 'local' ? 'This computer' : host || (destination ? 'No paired computer' : 'Processing destination')}
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          Task settings take priority. Rules respect local-only and remote-only destinations.
        </p>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <label className="block space-y-1 text-sm">
          <span>Default destination</span>
          <select className="block h-9 rounded-md border border-input bg-background px-2"
            value={destination ?? ''} disabled={saving || !config} onChange={event => void change(event.target.value)}>
            <option value="">Current routing</option>
            <option value="prefer-remote">Prefer remote</option>
            <option value="remote">Remote only</option>
            <option value="local">This computer only</option>
          </select>
        </label>
        {simulate && <Button type="button" variant="outline" onClick={simulate}>Simulate a rule</Button>}
      </div>
      {error && <p role="alert" className="w-full text-sm text-destructive">{error}</p>}
    </CardContent>
  </Card>
}

export function ProcessingTaskControls({ openLive, navigate, liveName, simulate }: {
  simulate?: () => void
  openLive: () => void
  navigate?: (section: LinkedSection) => void
  liveName: string
}) {
  const [expanded, setExpanded] = useState<ProcessingTaskId>()
  const config = useConfigStore(state => state.config)
  const file = config?.transcription
  const fileEngine = file?.processingDestination === 'local' ? 'This computer'
    : file?.processingDestination || file?.transcriptionExecution === 'remote' ? file?.remoteAsrModel || 'Paired host default'
      : file?.provider
  const selection = config?.processingTasks
  const details: Record<ProcessingTaskId, string> = {
    fileTranscription: fileEngine ?? 'Current routing',
    voiceDetection: 'Speech boundaries and device metadata',
    speakerDiarization: 'Speaker separation and voice matching',
    summary: 'Recording summaries',
    actions: 'Action items and decisions',
    graph: 'Entities and relationships',
    timeline: 'Sentiment windows and event markers',
    search: 'Search results and the active embedding index',
    liveAudio: liveName,
  }

  function taskDetail(task: ProcessingTaskId) {
    const selectionValues: Record<string, string | number | null> = readProcessingTaskSettings(selection, task)
    if (selectionValues.modelSelection === 'off') return 'Off'
    const generation = generationTasks[task]
    const pinned = generation ? config?.generationProfiles?.[generation] : undefined
    const description = pinned ? (pinned.profile === 'speed' ? 'Qwen4 · Pinned' : 'Muse Glimmer · Pinned') : details[task]
    const count = Object.values(selectionValues).filter(value => value !== null).length
    return count ? `${description} · ${count} saved ${count === 1 ? 'setting' : 'settings'}` : description
  }

  function taskPolicy(task: ProcessingTaskId): string {
    const settings: Record<string, string | number | null> = readProcessingTaskSettings(selection, task)
    if (settings.modelSelection === 'off') return 'Skipped'
    if (settings.execution === 'remote') return 'Remote only'
    if (settings.execution === 'local') return 'This computer only'
    if (task === 'fileTranscription') return 'Follow rules'
    if (task === 'voiceDetection') return 'Per track'
    if (task === 'speakerDiarization') return 'Current engine'
    if (task === 'search') return 'Active index'
    const generation = generationTasks[task]
    return generation && config?.generationProfiles?.[generation] ? 'Pinned' : 'Current routing'
  }

  return (
    <>
      <DefaultDestinationCard simulate={simulate} />
      {groups.map(group => <Card key={group.title}>
        <CardHeader><CardTitle>{group.title}</CardTitle></CardHeader>
        <CardContent>
          {group.tasks.map(task => {
            const related = relatedSettings[task]
            const generation = generationTasks[task]
            return (
              <TaskRow key={task} task={task} detail={taskDetail(task)} policy={taskPolicy(task)} expanded={expanded === task}
                toggle={() => setExpanded(open => open === task ? undefined : task)}>

                {related && navigate && <Button variant="outline" onClick={() => navigate(related.section)}>{related.label}</Button>}
                {generation ? <GenerationTaskFields task={task} generation={generation} /> : <TaskFields task={task} />}
              </TaskRow>
            )
          })}
          {group.title === 'Audio' && <TaskRow task="liveAudio" detail={liveName} policy="Live audio" toggle={openLive} />}
        </CardContent>
      </Card>)}
      {navigate && <Button variant="outline" onClick={() => navigate('pipeline')}>Pipeline settings</Button>}
    </>
  )
}

export function LiveAudioTaskControls() {
  return <TaskFields task="liveAudio" />
}
