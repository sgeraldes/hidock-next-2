import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useConfigStore } from '@/store/domain/useConfigStore'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  GENERATION_PROCESSING_TASKS, GENERATION_PROFILES, GENERATION_TASKS, sameGenerationBinding,
  type GenerationProfile, type GenerationProfilesState, type GenerationTask,
} from '@/shared/generation-profiles'

const tasks = Object.keys(GENERATION_TASKS) as GenerationTask[]
const profiles = Object.keys(GENERATION_PROFILES) as GenerationProfile[]

const benchmarkByProfile = {
  speed: {
    version: 'f0341d188c5a9b7b1189705216afc071a94646c7:UD-IQ2_XS:llama-b4db4ebf8',
    description: 'Fast generation · 125 tokens/s · 139 ms to first text · 12,276 MiB additional VRAM',
    generation: 'Code generation · 12/30 problems solved · 33/81 public examples passed',
    prediction: '25/30 Python execution predictions',
    tools: '23/24 correct simulated calls · 10/16 correct abstentions',
  },
  precision: {
    version: '765cb7ae2727d12af19b7b1ab97ff3bab1cf8e64:INT4-Q4_K:llama-b4db4ebf8',
    description: 'Higher code accuracy in the paired test · 47 tokens/s · 98 ms to first text · 14,882 MiB additional VRAM',
    generation: 'Code generation · 19/30 problems solved · 53/81 public examples passed',
    prediction: '30/30 Python execution predictions',
    tools: '22/24 correct simulated calls · 10/16 correct abstentions',
  },
} as const

export function GenerationProfilesSettings({ task, onProfilesChange }: {
  task?: GenerationTask
  onProfilesChange?: (state: GenerationProfilesState | undefined) => void
} = {}) {
  const [state, setState] = useState<GenerationProfilesState>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const requestInFlight = useRef(false)
  const preferencesKey = useConfigStore(store => JSON.stringify(task
    ? store.config?.processingTasks?.[GENERATION_PROCESSING_TASKS[task]] : store.config?.processingTasks))

  const refresh = useCallback(async () => {
    if (requestInFlight.current) return
    requestInFlight.current = true
    setMessage('')
    setBusy(true)
    try {
      setState(await window.electronAPI.modelHost.generationProfiles())
    } catch {
      setState(undefined)
      setMessage('Could not load generation profiles. Check the paired computer and refresh.')
    } finally {
      requestInFlight.current = false
      setBusy(false)
    }
  }, [])

  const hostAddress = useConfigStore(store => store.config?.transcription.modelHostUrl)
  const pairing = useConfigStore(store => store.config?.transcription.modelHostToken)
  useEffect(() => { void refresh() }, [refresh, preferencesKey, hostAddress, pairing])
  useEffect(() => { onProfilesChange?.(busy ? undefined : state) }, [onProfilesChange, state, busy])

  async function change(task: GenerationTask, value: string) {
    const binding = value === '' ? null : state?.available[value as GenerationProfile]
    if (requestInFlight.current || binding === undefined) return
    requestInFlight.current = true
    setMessage('')
    setBusy(true)
    try {
      await window.electronAPI.modelHost.setGenerationProfile({ task, binding })
      const current = useConfigStore.getState().config
      if (current) {
        const selections = { ...current.generationProfiles }
        if (binding) selections[task] = binding
        else delete selections[task]
        useConfigStore.getState().setConfig({ ...current, generationProfiles: selections })
      }
      setState(current => {
        if (!current) return current
        const selections = { ...current.selections }
        if (binding) selections[task] = binding
        else delete selections[task]
        return { ...current, selections }
      })
      if (!binding) {
        const refreshed = await window.electronAPI.modelHost.generationProfiles().catch(() => undefined)
        if (refreshed) setState(previous => previous && { ...previous, available: refreshed.available,
          offers: refreshed.offers, preferred: refreshed.preferred, blocked: refreshed.blocked })
      }
      setMessage('Saved.')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not save the generation profile.')
    } finally {
      requestInFlight.current = false
      setBusy(false)
    }
  }

  async function test(task: GenerationTask) {
    if (requestInFlight.current) return
    requestInFlight.current = true
    setBusy(true)
    setMessage('Testing with a short sample prompt…')
    try {
      const result = await window.electronAPI.modelHost.testGeneration(task)
      setMessage(`Verified ${result.model} · ${(result.durationMs / 1000).toFixed(1)} s`)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Check the paired computer and refresh models.')
    } finally {
      requestInFlight.current = false
      setBusy(false)
    }
  }

  const profileName = (profile: GenerationProfile) => task
    ? profile === 'speed' ? 'Qwen4' : 'Muse Glimmer'
    : GENERATION_PROFILES[profile]
  const fields = (
    <>
        {state && (task ? [task] : tasks).map(task => {
          const selected = state.selections[task]
          const preferred = state.preferred?.[task]
          const blocked = state.blocked?.[task]
          const stale = selected && !sameGenerationBinding(selected, state.available[selected.profile])
          const binding = stale ? undefined : selected ?? preferred?.binding
          const benchmark = binding && benchmarkByProfile[binding.profile]
          const measured = benchmark && binding?.modelVersion === benchmark.version ? benchmark : undefined
          return (
            <div key={task} className="space-y-1">
              <label className="block text-sm font-medium" htmlFor={`generation-profile-${task}`}>{GENERATION_TASKS[task]}</label>
              <select id={`generation-profile-${task}`} value={stale ? 'stale' : selected?.profile ?? ''}
                className="h-9 w-full max-w-sm rounded-md border border-input bg-background px-3 text-sm"
                disabled={busy} onChange={event => void change(task, event.target.value)}>
                <option value="">{preferred ? 'Use verified preference' : 'Use current routing'}</option>
                {stale && <option value="stale" disabled>{profileName(selected.profile)} · saved model unavailable</option>}
                {profiles.map(profile => (
                  <option key={profile} value={profile} disabled={!state.available[profile]}>
                    {profileName(profile)}{state.available[profile] ? '' : ' · unavailable'}
                  </option>
                ))}
              </select>
              {blocked && <p className="text-xs text-muted-foreground">{blocked}</p>}
              {!selected && preferred && <p className="text-xs text-muted-foreground">
                {preferred.binding ? 'Automatic choice · ' + profileName(preferred.binding.profile)
                  : 'Waiting for a compatible verified model on the paired computer.'}
              </p>}
              {measured && <div className="space-y-1 text-xs text-muted-foreground">
                <p>GAMESTATION · RTX 4090 · measured on this model version</p>
                <p>{measured.description}</p>
                <p>{measured.generation}</p>
                <p>{measured.prediction}</p>
                <p>{measured.tools}</p>
              </div>}
              {!blocked && ((selected && !stale) || (!selected && preferred?.binding)) && <div>
                <Button type="button" variant="outline" disabled={busy} onClick={() => void test(task)}>
                  {selected ? 'Test selected model' : 'Test preferred model'}
                </Button>
              </div>}
            </div>
          )
        })}
        <Button type="button" variant="outline" disabled={busy} onClick={() => void refresh()}>Refresh models</Button>
        {message && <p role="status" className="break-words text-sm">{message}</p>}
    </>
  )

  if (task) return <div className="space-y-2">{fields}</div>
  return (
    <Card>
      <CardHeader>
        <CardTitle>Text generation</CardTitle>
        <CardDescription>A pinned model takes priority. Otherwise Next follows the configured task route and any authorized remote preference.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">{fields}</CardContent>
    </Card>
  )
}
