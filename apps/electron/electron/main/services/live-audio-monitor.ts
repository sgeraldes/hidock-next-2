import type { LiveAudioGapReason, LiveAudioMonitor, LiveAudioPhase, LiveAudioTrackId, LiveTrackTiming } from '../../../src/shared/live-audio-status'

const WINDOW = 30 * 16000
const toSample = (value: unknown): number | null => {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,15})$/.test(value)) return null
  const numeric = Number(value)
  return Number.isSafeInteger(numeric) ? numeric : null
}

export class LiveAudioMonitorState {
  private value: LiveAudioMonitor | null = null
  private readonly tracksWithEnergy = new Set<LiveAudioTrackId>()
  private readonly tracksWithFinal = new Set<LiveAudioTrackId>()

  begin(captureId: string, epoch: number, recovery: 'file' | 'flag'): void {
    this.tracksWithEnergy.clear()
    this.tracksWithFinal.clear()
    if (this.value?.captureId === captureId) {
      for (const track of this.value.tracks) delete track.speech
      this.value.phase = 'connecting'
      this.value.epoch = epoch
      this.value.recovery = recovery
      return
    }
    this.value = { captureId, epoch, recovery, phase: 'connecting', observedFrom: null, receivedThrough: 0,
      tracks: [{ id: 'channel-0', changes: [] }, { id: 'channel-1', changes: [] }], gaps: [] }
  }

  phase(phase: LiveAudioPhase): void {
    if (!this.value) return
    if (phase === 'finished' && this.value.phase !== 'finished') {
      for (const track of this.value.tracks) {
        if (this.tracksWithEnergy.has(track.id) && !this.tracksWithFinal.has(track.id))
          track.unfinalizedActivityEpochs = (track.unfinalizedActivityEpochs ?? 0) + 1
      }
    }
    this.value.phase = phase
  }

  speechUnavailable(): void {
    for (const track of this.value?.tracks ?? []) track.speech = null
  }

  speech(id: unknown, sample: unknown, active: unknown, captured: bigint): void {
    const track = this.value?.tracks.find(candidate => candidate.id === id)
    const atSample = toSample(sample)
    if (!track || atSample === null || atSample >= captured || typeof active !== 'boolean' ||
        atSample <= (track.speech?.atSample ?? -1)) return
    track.speech = { atSample, active }
  }

  confirm(end: bigint): void {
    if (!this.value) return
    this.value.receivedThrough = Number(end)
    for (const track of this.value.tracks) {
      const baseline = track.changes.findLastIndex(change => change.atSample <= Number(end) - WINDOW)
      if (baseline > 0) track.changes.splice(0, baseline)
    }
  }

  activity(trackId: unknown, firstSample: unknown, state: unknown, captured: bigint): void {
    const track = this.value?.tracks.find(candidate => candidate.id === trackId)
    const first = toSample(firstSample)
    if (!track || first === null || first > captured || ![null, true, false].includes(state as boolean | null) ||
        first < (track.changes.at(-1)?.atSample ?? 0)) return
    if (state === true) this.tracksWithEnergy.add(track.id)
    if (this.value) this.value.observedFrom ??= first
    const activity = state === null ? 'muted' : state ? 'active' : 'quiet'
    track.changes.push({ atSample: first, activity })
    if (track.changes.length > 1501) track.changes.shift()
  }

  final(trackId: unknown, first: number, end: number, timing: unknown): void {
    const track = this.value?.tracks.find(candidate => candidate.id === trackId)
    if (!track) return
    this.tracksWithFinal.add(track.id)
    if (timing === 'native-word-timestamps' || timing === 'audio-coverage')
      track.lastFinal = { firstSample: first, endSample: end, timing: timing as LiveTrackTiming }
  }

  gap(first: bigint, end: bigint, reason: LiveAudioGapReason, trackIds: readonly LiveAudioTrackId[]): void {
    if (!this.value || end <= first) return
    const last = this.value.gaps.at(-1)
    if (last?.endSample === Number(first) && last.reason === reason &&
        last.trackIds?.length === trackIds.length && last.trackIds.every((track, index) => track === trackIds[index])) {
      last.endSample = Number(end)
      return
    }
    this.value.gaps.push({ firstSample: Number(first), endSample: Number(end), reason, trackIds: [...trackIds] })
    if (this.value.gaps.length > 12) this.value.gaps.shift()
  }

  snapshot(captureId: string | null): LiveAudioMonitor | null {
    if (!this.value || this.value.captureId !== captureId) return null
    return this.value
  }
}
