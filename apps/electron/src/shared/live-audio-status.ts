import type { DeviceAudioSessionState } from './device-audio'

export type LiveAudioPhase = 'connecting' | 'reconnecting' | 'listening' | 'finalizing' | 'finished' | 'interrupted'
export type TrackActivity = 'active' | 'quiet' | 'muted'
export type LiveAudioTrackId = 'channel-0' | 'channel-1'
export type LiveAudioGapReason = 'startup-backlog' | 'unconfirmed-transport' | 'unfinished-result'
export type LiveTrackTiming = 'native-word-timestamps' | 'audio-coverage'

export interface LiveAudioMonitor {
  captureId: string
  epoch: number
  phase: LiveAudioPhase
  recovery?: 'file' | 'flag'
  receivedThrough: number
  observedFrom: number | null
  tracks: Array<{
    id: LiveAudioTrackId
    changes: Array<{ atSample: number; activity: TrackActivity }>
    speech?: { atSample: number; active: boolean } | null
    unfinalizedActivityEpochs?: number
    lastFinal?: { firstSample: number; endSample: number; timing: LiveTrackTiming }
  }>
  gaps: Array<{ firstSample: number; endSample: number; reason: LiveAudioGapReason; trackIds?: LiveAudioTrackId[] }>
}

export interface LiveAudioStatus {
  session: DeviceAudioSessionState
  lastCaptureId: string | null
  captureFrames: number
  recordingSaved?: boolean
  monitor: LiveAudioMonitor | null
}
