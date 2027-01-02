import { checkModelHostDetailed } from './model-host-client'
import { randomUUID } from 'crypto'
import { getConfig } from './config'
import { geminiLiveTranscription, type LiveTranscriptionSender } from './gemini-live-transcription'
import { RemoteNemotronLiveTranscription } from './remote-nemotron-live-transcription'
import type { RealtimeData } from '@hidock/jensen-protocol'
import { liveDefaultProvider, readProcessingTaskSettings } from '../../../src/shared/processing-task-settings'
import { evaluateRuntimeRouting, getRoutingPolicy, routingLanguage } from './transcription-routing-policy'

const remote = new RemoteNemotronLiveTranscription(() => getConfig().transcription)
let active: typeof remote | typeof geminiLiveTranscription = geminiLiveTranscription
let generation = 0

export const liveTranscription = {
  async start(sender: LiveTranscriptionSender, captureId: string = randomUUID()) {
    const starting = ++generation
    await active.stop()
    if (starting !== generation) return
    const settings = getConfig()
    const config = { ...settings.transcription }
    const task = readProcessingTaskSettings(settings.processingTasks, 'liveAudio')
    const vad = readProcessingTaskSettings(settings.processingTasks, 'voiceDetection')
    const provider = liveDefaultProvider(config, settings.processingTasks)
    if (provider === 'local-nemotron')
      throw Error('Local live ASR has no qualified stereo runtime. The capture continues for file processing.')

    // Stage only bounded, privacy-filtered PCM while routing and startup complete.
    active = remote
    remote.prepare(captureId, task.preRollMs ?? undefined, task.recovery ?? 'file', {
      ...(vad.detector === 'silero' && vad.execution !== 'local'
        ? { sileroSensitivity: vad.sensitivity ?? 'standard' } : {}),
      reconnectBufferMs: task.reconnectBufferMs ?? undefined, latency: task.latency ?? undefined
    })
    try {
      const policy = getRoutingPolicy()
      const facts = {
        input: 'live', audio: 'stereo', language: routingLanguage(config.liveTranscriptionLanguage ?? 'es'),
        durationSeconds: null
      } as const
      const current = () => {
        if (starting !== generation) return false
        const now = getConfig()
        let routingPolicy
        try { routingPolicy = getRoutingPolicy() } catch { return false }
        return now.transcription.modelHostUrl === config.modelHostUrl &&
          now.transcription.modelHostToken === config.modelHostToken &&
          now.transcription.modelHostCertificatePem === config.modelHostCertificatePem &&
          now.transcription.liveTranscriptionLanguage === config.liveTranscriptionLanguage &&
          liveDefaultProvider(now.transcription, now.processingTasks) === provider &&
          JSON.stringify(routingPolicy) === JSON.stringify(policy) &&
          JSON.stringify(readProcessingTaskSettings(now.processingTasks, 'liveAudio')) === JSON.stringify(task)
      }
      const chooseRoute = async (): Promise<'remote' | 'gemini' | undefined> => {
        const deadline = performance.now() + (task.reconnectBufferMs ?? 10000)
        let retry = false
        for (;;) {
          const decision = await evaluateRuntimeRouting(policy, facts, 'unavailable', true)
          if (starting !== generation) return
          if (!current()) throw Error('Live processing settings changed. Start a new live session.')
          let waiting = decision.action === 'wait'
          if (decision.action === 'default' && provider === 'remote-nemotron' && task.whenBusy &&
              config.modelHostUrl && config.modelHostToken) {
            const { health } = await checkModelHostDetailed({
              url: config.modelHostUrl, token: config.modelHostToken
            }, undefined, { forceRefresh: true })
            if (starting !== generation) return
            if (!current()) throw Error('Live processing settings changed. Start a new live session.')
            if (!health) throw Error('Cannot confirm live host availability. Capture continues.')
            waiting = health.state === 'busy' || health.state === 'paused'
          }
          if (retry && performance.now() >= deadline) throw Error('Live admission expired. Capture continues.')
          if (!waiting) {
            if (decision.action !== 'remote' && decision.action !== 'default') throw Error(decision.reason)
            return decision.action === 'remote' || provider === 'remote-nemotron' ? 'remote' : 'gemini'
          }
          if (task.whenBusy === 'stop' || performance.now() + 1000 >= deadline) {
            throw Error('Live worker unavailable. Capture continues for file processing.')
          }
          retry = true
          await new Promise(resolve => setTimeout(resolve, 1000))
          if (starting !== generation) return
          if (!current()) throw Error('Live processing settings changed. Start a new live session.')
        }
      }
      const route = await chooseRoute()
      if (!route || starting !== generation) return
      if (route === 'remote') {
        await remote.start(sender, captureId, task.partialText !== 'final', {
          current,
          async authorizeReconnect() {
            if (!current() || await chooseRoute() !== 'remote') {
              throw Error('Live processing settings changed. Start a new live session.')
            }
          }
        })
      } else {
        if (!current()) throw Error('Live processing settings changed. Start a new live session.')
        remote.pause()
        active = geminiLiveTranscription
        await active.start(sender)
      }
    } catch (error) {
      if (starting !== generation) return
      remote.pause()
      throw error
    }
  },
  pause: () => {
    generation++
    if (active === remote) void remote.stop()
    else active.pause()
  },
  stop: () => {
    generation++
    return active.stop()
  },
  acceptDevicePacket: (packet: RealtimeData) => active.acceptDevicePacket(packet),
  monitor: (captureId: string | null) => active === remote ? remote.getLiveAudioMonitor(captureId) : null
}
