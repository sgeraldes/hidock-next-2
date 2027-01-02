// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { liveTranscription } from '../live-transcription-coordinator'

const fixture = vi.hoisted(() => ({
  start: vi.fn(), health: vi.fn(), evaluate: vi.fn(),
  config: { transcription: { modelHostUrl: 'https://example.invalid', modelHostToken: 'fixture',
    processingDestination: 'remote' }, processingTasks: { liveAudio: { whenBusy: 'wait' } } }
}))
vi.mock('../config', () => ({ getConfig: () => fixture.config }))
vi.mock('../gemini-live-transcription', () => ({ geminiLiveTranscription: { stop: vi.fn() } }))
vi.mock('../model-host-client', () => ({ checkModelHostDetailed: fixture.health }))
vi.mock('../transcription-routing-policy', () => ({ getRoutingPolicy: () => ({}),
  routingLanguage: () => 'es', evaluateRuntimeRouting: fixture.evaluate }))
vi.mock('../remote-nemotron-live-transcription', () => ({
  RemoteNemotronLiveTranscription: class {
    prepare = vi.fn()
    stop = vi.fn()
    pause = vi.fn()
    start = fixture.start
  }
}))
const run = () => liveTranscription.start({ send: vi.fn(), isDestroyed: () => false }, 'capture')
beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  fixture.config.processingTasks.liveAudio.whenBusy = 'wait'
  fixture.evaluate.mockResolvedValue({ action: 'default' })
  fixture.health.mockResolvedValue({ health: { state: 'busy' } })
})
afterEach(async () => { await liveTranscription.stop(); vi.useRealTimers() })
it('honors a live rule wait and opens a single authorized stream', async () => {
  fixture.evaluate.mockResolvedValueOnce({ action: 'wait' }).mockResolvedValue({ action: 'remote' })
  const pending = run()
  await vi.advanceTimersByTimeAsync(1000)
  await pending
  expect(fixture.start).toHaveBeenCalledTimes(1)
})
it('leaves live transcription stopped when the host is busy and stop is selected', async () => {
  fixture.config.processingTasks.liveAudio.whenBusy = 'stop'
  await expect(run()).rejects.toThrow(/unavailable/)
  expect(fixture.start).not.toHaveBeenCalled()
})
it('cancels a pending admission on pause', async () => {
  const pending = run()
  await vi.advanceTimersByTimeAsync(100)
  liveTranscription.pause()
  await vi.advanceTimersByTimeAsync(1000)
  await pending
  expect(fixture.start).not.toHaveBeenCalled()
})
it('refuses changed destination during the wait', async () => {
  const pending = expect(run()).rejects.toThrow(/settings changed/)
  await vi.advanceTimersByTimeAsync(100)
  const previous = fixture.config
  fixture.config = { ...previous, transcription: { ...previous.transcription, modelHostUrl: 'https://other.invalid' } }
  try {
    await vi.advanceTimersByTimeAsync(1000)
    await pending
    expect(fixture.start).not.toHaveBeenCalled()
  } finally { fixture.config = previous }
})

it('rechecks policy and host capability before reconnecting, and rejects a local-only change', async () => {
  fixture.evaluate.mockResolvedValue({ action: 'remote' })
  await run()
  const admission = fixture.start.mock.calls[0][3]
  await expect(admission.authorizeReconnect()).resolves.toBeUndefined()
  expect(fixture.evaluate).toHaveBeenCalledTimes(2)
  fixture.evaluate.mockResolvedValueOnce({ action: 'capability-unavailable', reason: 'Host no longer offers stereo' })
  await expect(admission.authorizeReconnect()).rejects.toThrow('Host no longer offers stereo')

  const previous = fixture.config
  fixture.config = { ...previous, transcription: { ...previous.transcription, processingDestination: 'local' } }
  try {
    expect(admission.current()).toBe(false)
    await expect(admission.authorizeReconnect()).rejects.toThrow(/settings changed/)
    expect(fixture.evaluate).toHaveBeenCalledTimes(3)
    expect(fixture.start).toHaveBeenCalledTimes(1)
  } finally { fixture.config = previous }
})
