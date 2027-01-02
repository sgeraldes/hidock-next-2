import { useEffect, useId, useRef, useState } from 'react'
import { useConfigStore } from '@/store/domain/useConfigStore'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { REMOTE_ASR_LABELS } from '@/shared/asr-models'
import {
  LIVE_ROUTING_MODEL,
  ROUTING_MODELS,
  RoutingRuleSchema,
  RoutingSampleSchema,
  type RoutingDecision,
  type RoutingRule,
  type RoutingSample
} from '@/shared/transcription-routing'

type Level = 'Essential' | 'Guided' | 'Advanced'
type RuleEdit = { rule: RoutingRule; position: number; isNew: boolean }

const inputClass = 'w-full rounded-md border border-input bg-background px-3 py-2 text-sm'
const fieldClass = 'block min-w-0 space-y-1.5 text-sm'
const fieldGrid = 'grid gap-4 grid-cols-[repeat(auto-fit,minmax(min(190px,100%),1fr))]'
const maxRules = 20
const levels: Level[] = ['Essential', 'Guided', 'Advanced']
const inputLabels = { recorded: 'Recording', live: 'Live audio' }
const sampleAudioLabels = { mono: 'Mono', stereo: 'Stereo', unknown: 'Unknown' }
const ruleAudioLabels = { any: 'Any', mono: sampleAudioLabels.mono, stereo: sampleAudioLabels.stereo }
const sampleLanguageLabels = { es: 'Spanish', en: 'English', zh: 'Chinese', unknown: 'Unknown' }
const ruleLanguageLabels = { any: 'Any', ...sampleLanguageLabels }
const hostLabels = {
  ready: 'Available', busy: 'Busy', paused: 'Paused', timeout: 'Timed out', offline: 'Offline', 'trust-changed': 'Trust changed', unpaired: 'Unpaired'
}
const cloudLabels = { ready: 'Available', billing: 'Credit depleted', unavailable: 'Unavailable' }
const busyLabels = { wait: 'Wait', alternative: 'Use permitted cloud alternative', stop: 'Stop and review' }
const decisionLabels: Record<RoutingDecision['action'], string> = {
  default: 'Use configured default',
  remote: 'Run on the paired computer',
  cloud: 'Use permitted cloud alternative',
  wait: 'Wait for the paired computer',
  stop: 'Stop and review',
  'repair-trust': 'Repair trust',
  'capability-unavailable': 'Capability unavailable',
  'cloud-blocked': 'Cloud alternative blocked',
  'reconcile-remote': 'Confirm previous delivery'
}
const initialSample: RoutingSample = {
  input: 'recorded', audio: 'unknown', language: 'unknown', durationSeconds: null,
  host: 'offline', capabilityReady: false, cloud: 'unavailable'
}

function SelectField<Value extends string>({
  label, value, options, onChange, wide
}: {
  wide?: boolean
  label: string
  value: Value
  options: ReadonlyArray<readonly [Value, string]>
  onChange: (value: Value) => void
}): React.ReactElement {
  return <label className={wide ? `${fieldClass} col-span-full` : fieldClass}>
    <span>{label}</span>
    <select className={inputClass} value={value} onChange={event => onChange(event.target.value as Value)}>
      {options.map(([option, title]) => <option key={option} value={option}>{title}</option>)}
    </select>
  </label>
}

function labelOptions<Options extends Record<string, string>>(labels: Options): [keyof Options & string, string][] {
  return Object.entries(labels) as [keyof Options & string, string][]
}

export function RoutingRules({
  level, onLevelChange, focusSimulation = false
}: {
  focusSimulation?: boolean
  level: Level
  onLevelChange: (level: Level) => void
}): React.ReactElement {
  const editorTitleId = useId()
  const simulationHeading = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (focusSimulation) simulationHeading.current?.focus()
  }, [focusSimulation])
  const formName = useRef<HTMLInputElement>(null)
  const requestGeneration = useRef(0)
  const [available, setAvailable] = useState<string[]>([])
  useEffect(() => {
    let active = true
    void window.electronAPI.modelHost?.status?.().then(result => {
      if (active && result.success) setAvailable(result.status.health?.asrModels ?? [])
    }).catch(() => { /* Offline rules remain editable. Admission always rechecks capabilities. */ })
    return () => { active = false }
  }, [])
  const preferredRecording = ROUTING_MODELS.find(id => id !== LIVE_ROUTING_MODEL && available.includes(id))
    ?? 'CohereLabs/cohere-transcribe-2.0-nano'
  const [editing, setEditing] = useState<RuleEdit | null>(null)
  const [rules, setRules] = useState<RoutingRule[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [policyMessage, setPolicyMessage] = useState('Loading policy…')
  const [policyError, setPolicyError] = useState('')
  const [editError, setEditError] = useState('')
  const [dirty, setDirty] = useState(false)
  const [sample, setSample] = useState(initialSample)
  const pairedHost = useConfigStore(state => {
    const url = state.config?.transcription.modelHostUrl
    try { return url ? new URL(url).hostname : null } catch { return null }
  })
  const [decision, setDecision] = useState<RoutingDecision | null>(null)
  const destination = decision?.destination
  const destinationLabel = destination === 'local' ? 'This computer only' : destination === 'remote' ? 'Remote only'
    : destination === 'prefer-remote' ? 'Prefer remote' : 'Current routing'
  const [simulating, setSimulating] = useState(false)
  const [simulationError, setSimulationError] = useState('')

  useEffect(() => {
    if (!loading) return
    let active = true
    async function load() {
      try {
        const result = await window.electronAPI.recordings.getRoutingPolicy()
        if (!active) return
        if (result.success) {
          setRules(result.data.rules)
          setLoaded(true)
          setPolicyMessage('Published policy loaded.')
        } else {
          setLoadError(result.error.message)
        }
      } catch {
        if (active) setLoadError('Could not load the published policy.')
      } finally {
        if (active) setLoading(false)
      }
    }
    void load()
    return () => { active = false }
  }, [loading])

  const editingId = editing?.rule.id
  useEffect(() => {
    if (editingId) formName.current?.focus()
  }, [editingId])

  function invalidateSimulation() {
    requestGeneration.current += 1
    setDecision(null)
    setSimulationError('')
    setSimulating(false)
  }

  function startEdit(rule: RoutingRule, position: number, isNew = false) {
    invalidateSimulation()
    setEditError('')
    setEditing({ rule, position, isNew })
  }

  function addRule() {
    startEdit({
      id: crypto.randomUUID(), name: '', input: 'recorded', audio: 'any', language: 'any',
      minDurationSeconds: 0, model: preferredRecording, busy: 'wait',
      allowCloudFallback: false, preserveStereo: true
    }, rules.length, true)
  }

  function changeRule(patch: Partial<RoutingRule>) {
    setEditing(current => current && { ...current, rule: { ...current.rule, ...patch } })
    setEditError('')
  }

  function changeDraft(nextRules: RoutingRule[]) {
    setRules(nextRules)
    setEditing(null)
    setDirty(true)
    setPolicyMessage('')
    setPolicyError('')
    invalidateSimulation()
  }

  function saveDraftRule() {
    if (!editing) return
    const parsed = RoutingRuleSchema.safeParse(editing.rule)
    if (!parsed.success) {
      setEditError(parsed.error.issues[0].path[0] === 'name'
        ? 'Enter a rule name between 1 and 120 characters.'
        : 'Enter a whole number of seconds from 0 to 604800.')
      return
    }

    const nextRules = rules.filter(rule => rule.id !== editing.rule.id)
    nextRules.splice(editing.position, 0, parsed.data)
    changeDraft(nextRules)
  }

  async function publish() {
    if (rules.some(rule => (rule.input === 'live') !== (rule.model === LIVE_ROUTING_MODEL))) {
      setPolicyError('Select a compatible model for each input before publishing.')
      return
    }

    setSaving(true)
    setPolicyError('')
    try {
      const result = await window.electronAPI.recordings.saveRoutingPolicy(rules)
      if (result.success) {
        setRules(result.data.rules)
        setDirty(false)
        setPolicyMessage('Policy published.')
        invalidateSimulation()
      } else {
        setPolicyError(result.error.message)
      }
    } catch {
      setPolicyError('Could not publish policy.')
    } finally {
      setSaving(false)
    }
  }

  function changeSample(patch: Partial<RoutingSample>) {
    setSample(current => ({ ...current, ...patch }))
    invalidateSimulation()
  }

  async function simulate() {
    const request = ++requestGeneration.current
    setDecision(null)
    setSimulationError('')
    if (!RoutingSampleSchema.safeParse(sample).success) {
      setSimulationError('Enter a non-negative duration or leave it blank for an unknown duration.')
      return
    }

    setSimulating(true)
    try {
      const result = await window.electronAPI.recordings.simulateRouting({ rules, sample })
      if (request !== requestGeneration.current) return
      if (result.success) setDecision(result.data)
      else setSimulationError(result.error.message)
    } catch {
      if (request === requestGeneration.current) setSimulationError('Simulation failed.')
    } finally {
      if (request === requestGeneration.current) setSimulating(false)
    }
  }

  const rule = editing?.rule
  const recordedRule = rule?.input === 'recorded'
  const canAdd = !editing && loaded && !saving && rules.length < maxRules
  const lastPosition = editing?.isNew ? rules.length : rules.length - 1

  return <div className="space-y-4">
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1.5">
            <CardTitle>Routing rules</CardTitle>
            <CardDescription>Rules run in order. The first match determines the route.</CardDescription>
          </div>
          <Button variant="outline" onClick={addRule} disabled={!canAdd}>New rule</Button>
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Settings detail">
          {levels.map(value => <Button key={value} size="sm" variant={level === value ? 'default' : 'outline'}
            aria-pressed={level === value} onClick={() => onLevelChange(value)}>{value}</Button>)}
        </div>
      </CardHeader>
      <CardContent>
        {loadError && <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">{loadError}</p>
          <Button variant="outline" onClick={() => { setLoadError(''); setLoading(true) }}>Retry loading</Button>
        </div>}
        {loaded && <>
          <ol className="divide-y border-y">
            {rules.map((item, index) => <li key={item.id} className="flex items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <p className="break-words font-medium">
                  <span className="mr-2 text-muted-foreground">{index + 1}.</span>{item.name}
                </p>
                <p className="text-sm text-muted-foreground">
                  {inputLabels[item.input]} · {ruleAudioLabels[item.audio]} audio · {ruleLanguageLabels[item.language]}
                  {' · '}{REMOTE_ASR_LABELS[item.model]}
                </p>
              </div>
              <Button variant={editingId === item.id ? 'secondary' : 'outline'} size="sm"
                disabled={!!editing || saving} onClick={() => startEdit(item, index)}
                aria-label={editingId === item.id ? undefined : 'Edit ' + item.name}>
                {editingId === item.id ? 'Editing' : 'Edit'}
              </Button>
            </li>)}
            {rules.length === 0 && <li className="py-3 text-sm text-muted-foreground">No routing rules.</li>}
          </ol>
          <p className="py-3 text-sm text-muted-foreground">
            {rules.length === maxRules ? 'The policy has reached its 20-rule limit. ' : ''}
            Unmatched input uses its configured default.
          </p>
          {level === 'Guided' && <p className="mb-3 rounded-md bg-muted p-3 text-sm">
            Put specific rules above broader rules. Simulate a sample to check the order before publishing.
          </p>}
          <Button onClick={() => void publish()} disabled={!dirty || !!editing || saving}>
            {saving ? 'Publishing…' : 'Publish rules'}
          </Button>
        </>}
        {!loadError && <p role="status" className="mt-2 text-sm text-muted-foreground">
          {dirty ? 'Unpublished changes.' : policyMessage}
        </p>}
        {policyError && <p role="alert" className="mt-2 text-sm text-destructive">{policyError}</p>}
      </CardContent>
    </Card>

    {editing && rule && <Card aria-labelledby={editorTitleId}>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle id={editorTitleId}>{editing.isNew ? 'New rule' : 'Edit rule'}</CardTitle>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" disabled={editing.position === 0}
              onClick={() => setEditing({ ...editing, position: editing.position - 1 })}>Move up</Button>
            <Button variant="outline" size="sm" disabled={editing.position === lastPosition}
              onClick={() => setEditing({ ...editing, position: editing.position + 1 })}>Move down</Button>
          </div>
        </div>
        <CardDescription>
          Priority {editing.position + 1} of {lastPosition + 1} · Destination · {pairedHost || 'Pair a computer in Computers'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form className="space-y-4" aria-labelledby={editorTitleId}
          onSubmit={event => { event.preventDefault(); saveDraftRule() }}>
          <div className={fieldGrid}>
            <label className={fieldClass}>
              <span>Name</span>
              <input ref={formName} className={inputClass} value={rule.name} maxLength={120} required
                onChange={event => changeRule({ name: event.target.value })} />
            </label>
            <SelectField label="Input" value={rule.input} options={labelOptions(inputLabels)}
              onChange={input => changeRule({
                input,
                model: input === 'live' ? LIVE_ROUTING_MODEL : preferredRecording,
                ...(input === 'live' && {
                  allowCloudFallback: false, preserveStereo: true, minDurationSeconds: 0,
                  busy: rule.busy === 'alternative' ? 'wait' : rule.busy
                })
              })} />
            <SelectField label="Audio" value={rule.audio}
              options={labelOptions(ruleAudioLabels)}
              onChange={audio => changeRule({ audio })} />
            <SelectField label="Language" value={rule.language} options={labelOptions(ruleLanguageLabels)}
              onChange={language => changeRule({ language })} />
            {recordedRule && <label className={fieldClass}>
              <span>Minimum duration (seconds)</span>
              <input type="number" className={inputClass} min={0} max={604800} step={1}
                value={rule.minDurationSeconds}
                onChange={event => changeRule({ minDurationSeconds: Number(event.target.value) })} />
            </label>}
            <SelectField wide label="Engine" value={rule.model}
              options={ROUTING_MODELS.filter(model => recordedRule ? model !== LIVE_ROUTING_MODEL :
                model === LIVE_ROUTING_MODEL).map(model => [model, REMOTE_ASR_LABELS[model] +
                  (recordedRule && available.includes(model) ? ' · Validated' : '')])}
              onChange={model => changeRule({ model })} />
            <SelectField label="If the paired computer is busy" value={rule.busy}
              options={labelOptions(busyLabels).filter(([value]) =>
                value !== 'alternative' || recordedRule || rule.busy === 'alternative')}
              onChange={busy => changeRule({ busy })} />
            {recordedRule && <SelectField label="Cloud alternative"
              value={rule.allowCloudFallback ? 'on' : 'off'} options={[['off', 'Off'], ['on', 'Allowed']]}
              onChange={value => changeRule({ allowCloudFallback: value === 'on' })} />}
            {recordedRule && rule.allowCloudFallback && <label className={fieldClass + ' sm:col-span-2'}>
              <span>Cloud audio limit per recording (minutes)</span>
              <input type="number" className={inputClass} required min={1} max={10080} step={1}
                value={rule.cloudMinutesPerRecording ?? ''}
                onChange={event => changeRule({ cloudMinutesPerRecording: Number(event.target.value) || undefined })} />
              <span className="text-xs text-muted-foreground">
                Count both stereo tracks. One hour of stereo needs 120 minutes. This limits input per recording,
                not total spend. Missing duration or channel count blocks cloud use.
              </span>
            </label>}
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" disabled={!recordedRule} checked={!recordedRule || rule.preserveStereo}
              onChange={event => changeRule({ preserveStereo: event.target.checked })} />
            Preserve stereo
          </label>
          {!recordedRule && <p className="text-sm text-muted-foreground">
            Live Nemotron keeps both tracks separate. Choose a known language when starting the session.
            {rule.minDurationSeconds > 0 && <button type="button" className="underline"
              onClick={() => changeRule({ minDurationSeconds: 0 })}>Clear legacy duration to match at start</button>}
          </p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit">Save draft rule</Button>
            <Button type="button" variant="outline" onClick={() => setEditing(null)}>Discard</Button>
            {!editing.isNew && <Button type="button" variant="outline"
              onClick={() => changeDraft(rules.filter(item => item.id !== rule.id))}>Remove</Button>}
          </div>
          {editError && <p role="alert" className="text-sm text-destructive">{editError}</p>}
        </form>
      </CardContent>
    </Card>}

    <Card>
      <CardHeader>
        <div ref={simulationHeading} tabIndex={-1}><CardTitle>Simulation</CardTitle></div>
        <CardDescription>Test the draft policy with sample conditions. Simulation sends no audio.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <form className="space-y-4" onSubmit={event => { event.preventDefault(); void simulate() }}>
          <div className={fieldGrid}>
            <SelectField label="Sample input" value={sample.input} options={labelOptions(inputLabels)}
              onChange={input => changeSample({ input })} />
            <SelectField label="Sample audio" value={sample.audio}
              options={labelOptions(sampleAudioLabels)}
              onChange={audio => changeSample({ audio })} />
            <SelectField label="Sample language" value={sample.language}
              options={labelOptions(sampleLanguageLabels)}
              onChange={language => changeSample({ language })} />
            <label className={fieldClass}>
              <span>Duration (seconds)</span>
              <input className={inputClass} type="number" min={0} step="any" placeholder="Unknown"
                value={sample.durationSeconds ?? ''}
                onChange={event => changeSample({ durationSeconds: event.target.value === '' ?
                  null : event.target.valueAsNumber })} />
            </label>
            <SelectField label="Remote computer state" value={sample.host} options={labelOptions(hostLabels)}
              onChange={host => changeSample({ host })} />
            {sample.input === 'recorded' && <SelectField label="Sample cloud state" value={sample.cloud}
              options={labelOptions(cloudLabels)} onChange={cloud => changeSample({ cloud })} />}
            <label className="flex items-center gap-2 self-end py-2 text-sm">
              <input type="checkbox" checked={sample.capabilityReady}
                onChange={event => changeSample({ capabilityReady: event.target.checked })} />
              Model capability validated
            </label>
          </div>
          {editing && <p className="text-sm text-muted-foreground">Save or discard the rule edit before simulating.</p>}
          <Button type="submit" disabled={!loaded || !!editing || simulating || saving}>
            {simulating ? 'Running simulation…' : 'Run simulation'}
          </Button>
        </form>
        {simulationError && <p role="alert" className="text-sm text-destructive">{simulationError}</p>}
        {decision && <div role="status" className="space-y-1 rounded-md border-l-2 border-primary bg-muted p-3 text-sm">
          <p className="font-semibold">{decisionLabels[decision.action]}</p>
          <p>{decision.reason}</p>
          {decision.action === 'remote' && <p>Destination · {pairedHost || 'Simulated computer'}
            {decision.preserveStereo && ' · Separate tracks'}</p>}
          {decision.action === 'default' && sample.input === 'recorded' && <p>Default destination · {destinationLabel}</p>}
          {decision.ruleName && <p className="text-muted-foreground">
            {decision.ruleName}{decision.model && ' · ' + REMOTE_ASR_LABELS[decision.model]}
          </p>}
        </div>}
      </CardContent>
    </Card>
  </div>
}
