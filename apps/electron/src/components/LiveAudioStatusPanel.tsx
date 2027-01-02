import { useEffect, useState } from 'react'
import { Activity, Radio, TriangleAlert } from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { useFeatureEnabled } from '@/store/useFeatureStore'
import type { LiveAudioMonitor, LiveAudioStatus, TrackActivity } from '@/shared/live-audio-status'

const HZ = 16000
const WINDOW = 30 * HZ
const activityLabels: Record<TrackActivity, string> = { active: 'RMS activity', quiet: 'Below RMS threshold', muted: 'Muted' }

function clock(sample: number, precise = false): string {
  const ms = Math.round(sample * 1000 / HZ)
  const seconds = Math.floor(ms / 1000)
  const label = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  return precise ? `${label}.${String(ms % 1000).padStart(3, '0')}` : label
}

function TrackView({ track, start, finish, monitor }: {
  track: LiveAudioMonitor['tracks'][number]; start: number; finish: number; monitor: LiveAudioMonitor
}) {
  const first = track.id === 'channel-0'
  const label = first ? 'Track 1 · Channel 0' : 'Track 2 · Channel 1'
  const color = first ? 'bg-sky-400' : 'bg-emerald-400'
  const state = track.changes.at(-1)?.activity
  const bar = (from: number, to: number) => ({
    left: `${100 * (Math.max(from, start) - start) / (finish - start)}%`,
    width: `${100 * (Math.min(to, finish) - Math.max(from, start)) / (finish - start)}%`,
  })
  return <div className="min-w-0 space-y-1">
    <div className="flex flex-wrap items-center justify-between gap-x-3 text-sm">
      <span className={first ? 'font-medium text-sky-600 dark:text-sky-400' : 'font-medium text-emerald-700 dark:text-emerald-400'}>
        {label}
      </span>
      <span className="text-xs text-muted-foreground">
        {state ? activityLabels[state] : 'No activity received'}
        {track.speech === null && ' · Silero unavailable'}
        {track.speech && state !== 'muted' && monitor.phase === 'listening' &&
          (track.speech.active ? ' · Silero detected speech' : ' · Silero detected no speech')}
      </span>
    </div>
    <div className="relative h-6 overflow-hidden rounded bg-muted/40" role="img"
      aria-label={`${label} activity · ${clock(start)} to ${clock(finish)}`}>
      <div className="absolute inset-x-0 top-1/2 border-t border-dashed border-muted-foreground/40" />
      {track.changes.map(({ atSample, activity }, index) => {
        const until = track.changes[index + 1]?.atSample ?? monitor.receivedThrough
        if (until <= start || atSample >= finish || until <= atSample || activity === 'quiet') return null
        return <div key={atSample} className={`absolute top-1 rounded-sm ${activity === 'muted' ? 'h-4 bg-muted-foreground/30' : `h-4 ${color}`}`}
          style={bar(atSample, until)} />
      })}
      {monitor.gaps.filter(gap => (!gap.trackIds || gap.trackIds.includes(track.id)) &&
        gap.endSample > start && gap.firstSample < finish).map((gap, index) =>
        <div key={index} className="absolute inset-y-0 border-x border-amber-600/70 bg-amber-400/25"
          style={bar(gap.firstSample, gap.endSample)} />)}
    </div>
    {!!track.unfinalizedActivityEpochs && <p className="flex items-center gap-1.5 text-xs font-medium text-amber-800 dark:text-amber-300">
      <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      {track.unfinalizedActivityEpochs === 1 ? 'Interval with RMS activity and no final text'
        : `${track.unfinalizedActivityEpochs} intervals with RMS activity and no final text`}
    </p>}
    {track.lastFinal && <p className="text-xs tabular-nums text-muted-foreground">
      {track.lastFinal.timing === 'native-word-timestamps' ? 'Last final · ' : 'Final audio coverage · '}
      {clock(track.lastFinal.firstSample, true)}–{clock(track.lastFinal.endSample, true)}
    </p>}
  </div>
}

export function LiveAudioStatusView({ value }: { value: LiveAudioStatus }) {
  const { session, monitor } = value
  const capturing = session.status === 'streaming'
  const interrupted = monitor?.phase === 'interrupted' || !!session.transcriptionError
  const hasGaps = !!monitor?.gaps.length
  const hasUnfinalizedActivity = monitor?.tracks.some(track => !!track.unfinalizedActivityEpochs) === true
  const recoveryAllowed = (interrupted || hasGaps || hasUnfinalizedActivity) && monitor?.recovery !== 'flag'
  const active = session.status !== 'idle'
  const currentEnd = Math.max(value.captureFrames, 1)
  const start = Math.max(0, currentEnd - WINDOW)
  const status = capturing ? 'Capturing' : session.status === 'paused' ? 'Paused'
    : session.status === 'stopping' ? 'Finishing capture'
    : active ? 'Preparing capture' : value.lastCaptureId ? 'Last capture' : 'Idle'
  return <Card>
    <CardHeader className="flex flex-row flex-wrap items-center gap-x-4 gap-y-1 space-y-0 pb-3">
      <CardTitle className="flex min-w-0 flex-1 items-center gap-2 text-base">
        <Radio className="h-4 w-4 shrink-0" aria-hidden="true" />
        {active || value.lastCaptureId ? `Live audio · ${clock(value.captureFrames)}` : 'Live audio'}
      </CardTitle>
      <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${capturing
        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-muted text-muted-foreground'}`}>{status}</span>
    </CardHeader>
    <CardContent className="space-y-3">
      {monitor ? <>
        {monitor.tracks.map(track => <TrackView key={track.id} track={track} start={start} finish={currentEnd} monitor={monitor} />)}
        <div className="flex justify-between text-xs tabular-nums text-muted-foreground">
          <span>{clock(start)}</span><span>{clock(value.captureFrames)}</span>
        </div>
        <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          <Activity className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Nemotron · Paired computer · Per-track RMS energy</span>
          <span className="sm:border-l sm:pl-2">{monitor.phase === 'connecting' ? 'Connecting'
            : monitor.phase === 'reconnecting' ? 'Reconnecting to the paired computer'
            : monitor.phase === 'listening' ? `Audio received through ${clock(monitor.receivedThrough, true)}`
            : monitor.phase === 'finalizing' ? 'Finishing both tracks'
            : monitor.phase === 'finished' ? 'Both tracks drained' : 'Live transcription interrupted'}</span>
        </p>
        {hasUnfinalizedActivity && <p className="text-xs text-muted-foreground">
          RMS measures signal energy. Speech in these intervals remains unverified.
        </p>}
      </> : <p className="text-sm text-muted-foreground">{active
        ? session.transcribe ? 'Waiting for stereo activity from the live provider.' : 'Live transcription is off for this capture.'
        : 'Start a device capture to see live track activity.'}</p>}
      {(interrupted || hasGaps) && <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
        <p className="flex items-center gap-2 font-medium">
          <TriangleAlert className="h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden="true" />
          {interrupted ? 'Live transcription interrupted' : 'Live transcription has gaps'}
        </p>
        <p className="mt-1 text-muted-foreground">{session.transcriptionError ||
          (capturing ? 'Audio capture continues.' : 'The live transcript covers only the audio received by the host.')}</p>
        {monitor?.gaps.map((gap, index) => <p key={index} className="mt-1 tabular-nums text-muted-foreground">
          {clock(gap.firstSample, true)}–{clock(gap.endSample, true)} · {gap.trackIds?.length === 1
            ? gap.trackIds[0] === 'channel-0' ? 'Track 1' : 'Track 2' : 'Both tracks'} · {gap.reason === 'startup-backlog'
            ? 'Connection startup exceeded the audio buffer' : gap.reason === 'unfinished-result'
              ? 'Final text not confirmed' : 'Delivery not confirmed'}
        </p>)}
      </div>}
      {recoveryAllowed && value.recordingSaved && <p className="text-sm text-muted-foreground">
        Open the saved recording in Library to transcribe the audio.
      </p>}
      {recoveryAllowed && !value.recordingSaved && active && session.saveRecording && !session.recordingError &&
        <p className="text-sm text-muted-foreground">
          Missing text can be recovered from the saved recording after the capture closes.
        </p>}
    </CardContent>
  </Card>
}

export function LiveAudioStatusPanel() {
  const deviceEnabled = useFeatureEnabled('device-sync')
  const [value, setValue] = useState<LiveAudioStatus | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  useEffect(() => {
    if (!deviceEnabled) return
    const api = window.electronAPI?.jensen
    if (!api?.getLiveAudioStatus) { setUnavailable(true); return }
    let live = true
    let pending = false
    const refresh = async () => {
      if (pending) return
      pending = true
      try {
        const next = await api.getLiveAudioStatus()
        if (live) { setValue(next); setUnavailable(false) }
      } catch {
        if (live) setUnavailable(true)
      } finally { pending = false }
    }
    void refresh()
    const timer = window.setInterval(() => { void refresh() }, 1000)
    return () => { live = false; window.clearInterval(timer) }
  }, [deviceEnabled])
  if (!deviceEnabled) return <p className="text-sm text-muted-foreground">Device capture is disabled. Streaming settings are still available.</p>
  if (unavailable) return <p className="text-sm text-muted-foreground">Live audio status is unavailable.</p>
  if (!value) return <p className="text-sm text-muted-foreground">Reading live audio status…</p>
  return <LiveAudioStatusView value={value} />
}
