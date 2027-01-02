import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import { LiveAudioStatusPanel, LiveAudioStatusView } from '../LiveAudioStatusPanel'
import { useFeatureStore } from '@/store/useFeatureStore'
import type { LiveAudioStatus } from '@/shared/live-audio-status'

function snapshot(): LiveAudioStatus {
  return {
    session: { sessionId: 'capture', status: 'streaming', transcribe: true, saveRecording: true,
      transcriptionError: null, recordingError: null },
    lastCaptureId: 'capture', captureFrames: 800000,
    monitor: {
      captureId: 'capture', epoch: 1, phase: 'listening', receivedThrough: 792000, observedFrom: 0,
      tracks: [
        { id: 'channel-0', changes: [{ atSample: 650000, activity: 'active' }, { atSample: 766000, activity: 'muted' }],
          lastFinal: { firstSample: 640000, endSample: 720000, timing: 'native-word-timestamps' } },
        { id: 'channel-1', speech: { atSample: 646400, active: true }, changes: [{ atSample: 646400, activity: 'active' }],
          lastFinal: { firstSample: 646400, endSample: 737600, timing: 'audio-coverage' } },
      ],
      gaps: [{ firstSample: 320000, endSample: 352000, reason: 'startup-backlog' }]
    }
  }
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useFeatureStore.getState().setFromConfig(undefined) })

describe('live audio status from the main process', () => {
  it('renders separated activity, one shared clock, actual versus coverage timing and the missing interval', () => {
    render(<LiveAudioStatusView value={snapshot()} />)
    expect(screen.getByText('Capturing')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: /Track 1 · Channel 0 activity · 0:20 to 0:50/ })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: /Track 2 · Channel 1 activity · 0:20 to 0:50/ })).toBeInTheDocument()
    expect(screen.getByText('Muted')).toBeInTheDocument()
    expect(screen.getByText('RMS activity · Silero detected speech')).toBeInTheDocument()
    expect(screen.getByText('Last final · 0:40.000–0:45.000')).toBeInTheDocument()
    expect(screen.getByText('Final audio coverage · 0:40.400–0:46.100')).toBeInTheDocument()
    expect(screen.getByText('Audio received through 0:49.500')).toBeInTheDocument()
    expect(screen.getByText(/0:20.000–0:22.000 · Both tracks/)).toBeInTheDocument()
    expect(screen.getByText(/recovered from the saved recording/)).toBeInTheDocument()
  })

  it('keeps recording and live-service failures distinct and only offers a saved-file recovery path when it is available', () => {
    const value = snapshot()
    value.monitor!.phase = 'interrupted'
    value.monitor!.gaps = [{ firstSample: 792000, endSample: 800000, reason: 'unconfirmed-transport' }]
    value.session.saveRecording = false
    const { container } = render(<LiveAudioStatusView value={value} />)
    expect(screen.getByText('Capturing')).toBeInTheDocument()
    expect(screen.getByText('Audio capture continues.')).toBeInTheDocument()
    expect(screen.getByText(/Delivery not confirmed/)).toBeInTheDocument()
    expect(within(container).queryByText(/recovered from the saved recording/)).not.toBeInTheDocument()
  })

  it('identifies a track-specific unfinalized interval and honors gap-only recovery', () => {
    const value = snapshot()
    value.monitor!.phase = 'reconnecting'
    value.monitor!.recovery = 'flag'
    value.monitor!.gaps = [{ firstSample: 792000, endSample: 800000, reason: 'unfinished-result', trackIds: ['channel-1'] }]
    render(<LiveAudioStatusView value={value} />)
    expect(screen.getByText('Reconnecting to the paired computer')).toBeInTheDocument()
    expect(screen.getByText(/Track 2 · Final text not confirmed/)).toBeInTheDocument()
    expect(screen.queryByText(/recovered from the saved recording/)).not.toBeInTheDocument()
  })

  it('keeps transport successful while a drained track has RMS activity and no final, with recovery only for a verified saved file', () => {
    const value = snapshot()
    value.session = { ...value.session, status: 'idle', sessionId: null, saveRecording: false }
    value.recordingSaved = true
    value.monitor!.phase = 'finished'
    value.monitor!.gaps = []
    value.monitor!.tracks[1].unfinalizedActivityEpochs = 1
    delete value.monitor!.tracks[1].lastFinal
    const { rerender } = render(<LiveAudioStatusView value={value} />)
    expect(screen.getByText('Both tracks drained')).toBeInTheDocument()
    expect(screen.getByText('Interval with RMS activity and no final text')).toBeInTheDocument()
    expect(screen.getByText(/Speech in these intervals remains unverified/)).toBeInTheDocument()
    expect(screen.getByText(/Open the saved recording in Library/)).toBeInTheDocument()
    expect(screen.queryByText(/Live transcription has gaps|Live transcription interrupted/)).not.toBeInTheDocument()
    value.monitor!.recovery = 'flag'
    rerender(<LiveAudioStatusView value={value} />)
    expect(screen.queryByText(/Open the saved recording in Library/)).not.toBeInTheDocument()
  })

  it('reports disabled device capture without polling a feature-gated IPC route', () => {
    const getLiveAudioStatus = vi.fn()
    vi.stubGlobal('electronAPI', { jensen: { getLiveAudioStatus } })
    useFeatureStore.getState().setFromConfig({ preset: 'full', flags: { 'device-sync': false } })
    render(<LiveAudioStatusPanel />)
    expect(screen.getByText('Device capture is disabled. Streaming settings are still available.')).toBeInTheDocument()
    expect(getLiveAudioStatus).not.toHaveBeenCalled()
  })

  it('reads status with a passive IPC method and shows real idle instead of simulated activity', async () => {
    const state = snapshot()
    const getLiveAudioStatus = vi.fn(async () => ({ ...state, captureFrames: 0, lastCaptureId: null, monitor: null,
      session: { ...state.session, status: 'idle' as const, sessionId: null } }))
    vi.stubGlobal('electronAPI', { jensen: { getLiveAudioStatus } })
    render(<LiveAudioStatusPanel />)
    expect(await screen.findByText('Idle')).toBeInTheDocument()
    expect(screen.queryAllByRole('img')).toHaveLength(0)
    expect(getLiveAudioStatus).toHaveBeenCalledOnce()
  })
})
