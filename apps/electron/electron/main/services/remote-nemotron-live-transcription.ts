import WebSocket from 'ws'
import { randomUUID, X509Certificate } from 'crypto'
import type { RealtimeData } from '@hidock/jensen-protocol'
import type { LiveTranscriptionSender } from './gemini-live-transcription'
import type { LiveAudioGapReason, LiveAudioTrackId } from '../../../src/shared/live-audio-status'
import { liveStereoToMono } from './live-pcm'
import { LiveAudioMonitorState } from './live-audio-monitor'
import { StereoLiveStream, STEREO_LIVE_PATH, STEREO_TRACKS } from './stereo-live-stream'
import { modelHostFetch } from './model-host-transport'
import { startLocalNemotron, type LocalNemotronSettings } from './local-nemotron-runtime'

const SAMPLE_RATE = 16000
const PARTIAL_INTERVAL_MS = { partial: 0, balanced: 120, stable: 450 } as const

export interface StereoLivePolicy {
  sileroSensitivity?: 'low' | 'adaptive' | 'high' | 'standard'
  reconnectBufferMs?: number
  latency?: keyof typeof PARTIAL_INTERVAL_MS
}

export interface RemoteLiveAdmission {
  current(): boolean
  authorizeReconnect(): Promise<void>
}

export const REMOTE_LIVE_MODEL = 'nvidia/nemotron-3.5-asr-streaming-0.6b'
export interface RemoteLiveSettings { modelHostUrl?: string; modelHostToken?: string; modelHostCertificatePem?: string;
  liveTranscriptionLanguage?: 'en' | 'es'; localNemotronLive?: LocalNemotronSettings }

/** An unconfirmed live epoch is reconciled from capture; it is never replayed implicitly. */
export class RemoteNemotronLiveTranscription {
  private socket?: WebSocket
  private sender?: LiveTranscriptionSender
  private ready = false
  private generation = 0
  private interim = ''
  private stereo = new StereoLiveStream()
  private monitor = new LiveAudioMonitorState()
  getLiveAudioMonitor(captureId: string | null) { return this.monitor.snapshot(captureId) }
  private partials = [new Map<string, { version: number; text: string }>(), new Map<string, { version: number; text: string }>()]
  private lastFinal = [-1, -1]
  private finalThrough = [0n, 0n]
  private startupBufferMs?: number
  private recovery: 'file' | 'flag' = 'file'
  private policy: StereoLivePolicy = {}
  private pacedEpoch = false
  private pacer?: ReturnType<typeof setInterval>
  private pendingUi = new Map<number, { timer: ReturnType<typeof setTimeout>; payload: object }>()
  private retryTimer?: ReturnType<typeof setTimeout>
  private retries = 0
  private finishing = false
  private hadReadySession = false
  private terminal = false
  private lossRecorded = false
  private pending = false
  private showPartials = true
  private stopPromise?: Promise<void>
  private acceptedEnd = 0n
  private didDrain = false
  private deadline?: ReturnType<typeof setTimeout>
  private localStartup?: AbortController
  constructor(private readonly settings: () => RemoteLiveSettings,
    private readonly capabilityFetch: typeof modelHostFetch = modelHostFetch, private readonly local = false) {}
  private emit(kind: string, value: object): void {
    if (!this.sender?.isDestroyed()) this.sender?.send(`transcription-live:${kind}`, value)
  }
  private fail(error: string): void {
    this.ready = false
    this.pending = false
    this.terminal = true
    clearTimeout(this.retryTimer)
    clearInterval(this.pacer)
    if (!this.local) this.recordEpochLoss()
    this.stereo.clear()
    if (!this.local) {
      this.monitor.phase('interrupted')
      this.clearProvisional()
    }
    this.emit('error', { error }); this.emit('status', { status: 'error' })
    this.socket?.terminate()
    this.localStartup?.abort()
  }
  prepare(captureId: string, startupBufferMs?: number, recovery: 'file' | 'flag' = 'file',
    policy: StereoLivePolicy = {}, reconnecting = false): void {
    if (this.stereo.captureId !== captureId) {
      this.retries = 0
      this.hadReadySession = false
    }
    this.startupBufferMs = startupBufferMs
    this.recovery = recovery
    this.policy = policy
    this.pacedEpoch = reconnecting
    const initial = Math.min(2000, startupBufferMs ?? 2000)
    this.stereo.begin(captureId, reconnecting ? policy.reconnectBufferMs ?? 2000 : initial)
    this.finalThrough = [this.stereo.firstSample, this.stereo.firstSample]
    this.lossRecorded = false
    this.monitor.begin(captureId, this.stereo.epoch, recovery)
    this.acceptedEnd = this.stereo.firstSample
    this.pending = true
  }
  async start(sender: LiveTranscriptionSender, captureId: string = randomUUID(), showPartials = true,
    admission?: RemoteLiveAdmission): Promise<void> {
    if (admission && !admission.current()) throw Error('Live processing settings changed. Start a new live session.')
    if (this.local) this.pause()
    else if (!this.pending || this.stereo.captureId !== captureId) this.prepare(captureId)
    this.sender = sender; this.interim = ''
    this.partials.forEach(pending => pending.clear())
    this.lastFinal = [-1, -1]
    this.didDrain = false
    this.finishing = false
    this.terminal = false
    this.showPartials = showPartials
    const generation = ++this.generation
    const config = this.settings()
    const language = config.liveTranscriptionLanguage || 'es'
    if (!['en', 'es'].includes(language)) throw Error('Live Nemotron currently requires en or es')
    let url: URL
    let token: string
    let certificate: string | undefined
    if (this.local) {
      if (!config.localNemotronLive) throw Error('Set up Vulkan Nemotron before starting live transcription')
      const controller = new AbortController()
      this.localStartup = controller
      const runtime = await startLocalNemotron(config.localNemotronLive, controller.signal)
      url = new URL(runtime.origin)
      token = runtime.token
    } else {
      url = new URL(config.modelHostUrl || '')
      if (url.username || url.password || url.search || url.hash) throw Error('Invalid paired worker URL')
      const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw Error('Live remote ASR requires HTTPS')
      if (!config.modelHostToken) throw Error('Pair the worker before live transcription')
      if (url.protocol === 'https:' && !config.modelHostCertificatePem) throw Error('The paired worker certificate is missing')
      certificate = config.modelHostCertificatePem
      if (certificate) new X509Certificate(certificate)
      token = config.modelHostToken
      const response = await this.capabilityFetch(`${url.href.replace(/\/+$/, '')}/v1/capabilities`, {
        headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) })
      if (!response.ok) throw Error(`Live worker capability check failed (${response.status})`)
      const caps = await response.json()
      if (caps.protocolVersion !== 1 || !Array.isArray(caps.realtimeAsrStereoModels) ||
          !caps.realtimeAsrStereoModels.includes(REMOTE_LIVE_MODEL))
        throw Error('The worker has not validated stereo Nemotron realtime ASR')
    }
    if (generation !== this.generation) return
    if (admission && !admission.current()) throw Error('Live processing settings changed. Start a new live session.')
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.pathname = this.local ? '/v1/audio/transcriptions/realtime' : STEREO_LIVE_PATH
    this.emit('status', { status: 'connecting' })
    const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` },
      ...(certificate ? { ca: certificate } : {}),
      rejectUnauthorized: true, handshakeTimeout: 5000, maxPayload: 256000, perMessageDeflate: false })
    this.socket = socket
    if (!this.local) socket.on('open', () => {
      if (generation !== this.generation) return
      if (admission && !admission.current()) {
        this.fail('Live processing settings changed. Start a new live session.')
        return
      }
      socket.send(JSON.stringify({ type: 'session.open', captureId, epoch: this.stereo.epoch,
        sileroSensitivity: this.policy.sileroSensitivity,
        firstSample: String(this.stereo.firstSample), model: REMOTE_LIVE_MODEL, language,
        format: 'pcm16le-interleaved', sampleRate: 16000, trackIds: STEREO_TRACKS, diarization: 'optional' }))
    })
    this.deadline = setTimeout(() => this.fail('Live worker startup timed out'), 50000)
    let retryableClose = true
    socket.on('error', (error: Error & { code?: string }) => {
      if (generation !== this.generation) return
      // An authenticated socket may break mid-stream. Upgrade and TLS failures are classified by close.
      if (this.local) this.fail('Live worker connection failed')
      else retryableClose = ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'].includes(error.code ?? '')
    })
    socket.on('close', code => {
      if (generation !== this.generation) return
      clearTimeout(this.deadline)
      clearInterval(this.pacer)
      this.socket = undefined
      this.ready = false
      this.pending = false
      this.stereo.clear()
      this.localStartup?.abort()
      if (!this.local && !this.didDrain) {
        this.recordEpochLoss()
        if (code === 1006 && retryableClose && this.hadReadySession && !this.terminal && !this.finishing &&
            this.retries < 2 && !sender.isDestroyed()) {
          this.reconnect(sender, captureId, showPartials, { ...config }, admission)
          return
        }
        this.monitor.phase('interrupted')
        if (!this.terminal && !this.finishing) this.fail('Live worker connection failed. Capture continues.')
      }
      this.emit('status', { status: 'stopped' })
    })
    socket.on('message', data => {
      if (generation !== this.generation || this.terminal) return
      let event
      try { event = JSON.parse(data.toString()) } catch { this.fail('Invalid live worker response'); return }
      if (!this.local) {
        if (event?.type === 'session.ready' && admission && !admission.current()) {
          this.fail('Live processing settings changed. Start a new live session.')
          return
        }
        this.onStereoEvent(event, socket, language)
        return
      }
      if (event.type === 'session.created') socket.send(JSON.stringify({ type: 'session.update', session: {
        sample_rate: 16000, language, word_timestamps: true, speaker_diarization: false } }))
      else if (event.type === 'session.updated') {
        clearTimeout(this.deadline); this.ready = true; this.emit('status', { status: 'listening' })
      } else if (event.type?.endsWith('.delta') && typeof event.delta === 'string') {
        this.interim += event.delta
        if (this.interim.length > 100000) return this.fail('Live transcript exceeded its text limit')
        this.emit('interim', { text: this.interim, speaker: 'speaker', channel: null })
      } else if (event.type?.endsWith('.completed') && typeof event.transcript === 'string') {
        this.emit('final', { text: event.transcript, speaker: 'speaker', channel: null }); this.interim = ''
      } else if (event.type === 'error') this.fail(event.error?.message || 'Live worker failed')
    })
  }
  private reconnect(sender: LiveTranscriptionSender, captureId: string, showPartials: boolean,
    paired: RemoteLiveSettings, admission?: RemoteLiveAdmission): void {
    const generation = this.generation
    this.prepare(captureId, this.startupBufferMs, this.recovery, this.policy, true)
    this.monitor.phase('reconnecting')
    this.emit('status', { status: 'reconnecting' })
    this.clearProvisional()
    this.retryTimer = setTimeout(() => {
      if (generation !== this.generation || this.finishing || sender.isDestroyed()) return
      const current = this.settings()
      if (current.modelHostUrl !== paired.modelHostUrl || current.modelHostToken !== paired.modelHostToken ||
          current.modelHostCertificatePem !== paired.modelHostCertificatePem ||
          current.liveTranscriptionLanguage !== paired.liveTranscriptionLanguage) {
        this.fail('Live worker pairing or language changed. Start a new session to reconnect.')
        return
      }
      void this.resumeAuthorized(sender, captureId, showPartials, generation, admission)
    }, 500 * 2 ** this.retries++)
    this.retryTimer.unref()
  }

  private clearProvisional(): void {
    for (const { timer } of this.pendingUi.values()) clearTimeout(timer)
    this.pendingUi.clear()
    for (const [channel, pending] of this.partials.entries()) {
      if (this.showPartials && pending.size) this.emit('interim', { text: '', speaker: 'speaker', channel })
      pending.clear()
    }
  }

  private async resumeAuthorized(sender: LiveTranscriptionSender, captureId: string, showPartials: boolean,
    generation: number, admission?: RemoteLiveAdmission): Promise<void> {
    const current = () => this.generation === generation && !this.finishing && !sender.isDestroyed()
    try {
      await admission?.authorizeReconnect()
      if (admission && !admission.current()) throw Error('Live processing settings changed. Start a new live session.')
    } catch (error) {
      if (current()) this.fail(error instanceof Error ? error.message : 'Could not authorize live reconnection.')
      return
    }
    if (!current()) return
    try {
      await this.start(sender, captureId, showPartials, admission)
    } catch {
      if (this.generation === generation + 1 && !this.finishing) this.fail('Could not reconnect to the paired live worker.')
    }
  }

  private gap(first: bigint, end: bigint, reason: LiveAudioGapReason, trackIds: readonly LiveAudioTrackId[]): void {
    if (end <= first) return
    this.monitor.gap(first, end, reason, trackIds)
    this.emit('gap', { captureId: this.stereo.captureId, epoch: this.stereo.epoch, trackIds,
      firstSample: String(first), endSample: String(end), reason })
  }

  private recordEpochLoss(): void {
    if (this.lossRecorded) return
    this.lossRecorded = true
    for (const [index, track] of STEREO_TRACKS.entries())
      this.gap(this.finalThrough[index], this.acceptedEnd, 'unfinished-result', [track])
    this.gap(this.acceptedEnd, this.stereo.endSample, 'unconfirmed-transport', STEREO_TRACKS)
  }

  private beginPacedAudio(): void {
    const startedAt = performance.now()
    let sent = 0
    const tick = () => {
      const socket = this.socket
      if (!socket || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 96000) return
      const available = Math.floor((500 + performance.now() - startedAt) * SAMPLE_RATE / 1000) - sent
      if (available <= 0) return
      try { sent += this.stereo.sendQueued(Math.min(1600, available), this.sendStereo) }
      catch (error) { this.fail(error instanceof Error ? error.message : 'Stereo reconnect audio failed') }
    }
    this.pacer = setInterval(tick, 25)
    this.pacer.unref()
  }

  private publishPartial(channel: number, payload: object): void {
    const interval = PARTIAL_INTERVAL_MS[this.policy.latency ?? 'partial']
    if (interval === 0) { this.emit('interim', payload); return }
    const pending = this.pendingUi.get(channel)
    if (pending) { pending.payload = payload; return }
    const timer = setTimeout(() => {
      const latest = this.pendingUi.get(channel)
      this.pendingUi.delete(channel)
      if (latest) this.emit('interim', latest.payload)
    }, interval)
    timer.unref()
    this.pendingUi.set(channel, { timer, payload })
  }

  private sendStereo = (pcm: Buffer) => {
    if (this.socket?.readyState !== WebSocket.OPEN ||
        this.socket.bufferedAmount + pcm.length > 131072) throw Error('Stereo live audio backlog exceeded two seconds')
    this.socket.send(pcm)
  }

  private onStereoEvent(event: any, socket: WebSocket, language: string): void {
    if (event?.type === 'error') {
      if ((event.captureId !== undefined && event.captureId !== this.stereo.captureId) ||
          (event.epoch !== undefined && event.epoch !== this.stereo.epoch)) return
      this.fail(event.error?.message || 'Stereo live worker failed')
      return
    }
    if (event?.captureId !== this.stereo.captureId || event?.epoch !== this.stereo.epoch) return
    if (event.type === 'session.ready' && this.pending) {
      const contract = event.contract
      if (event.model !== REMOTE_LIVE_MODEL || contract?.captureId !== this.stereo.captureId ||
          contract.epoch !== this.stereo.epoch || contract.firstSample !== String(this.stereo.firstSample) ||
          contract.language !== language || contract.sampleRate !== 16000 || contract.format !== 'pcm16le-interleaved' ||
          contract.diarization !== 'optional' || JSON.stringify(contract.trackIds) !== JSON.stringify(STEREO_TRACKS) ||
          !(event.maxFrameCount >= 1600) || !(event.maxBacklogFrames >= 32000)) {
        this.fail('Stereo live worker returned an incompatible contract')
        return
      }
      try {
        this.stereo.announceInitialGap((first, end) => socket.send(JSON.stringify({
          type: 'gap', epoch: this.stereo.epoch, firstSample: String(first), endSample: String(end) })))
        if (this.pacedEpoch) this.beginPacedAudio()
        else this.stereo.sendQueued(Number.MAX_SAFE_INTEGER, this.sendStereo)
      } catch (error) { this.fail(error instanceof Error ? error.message : 'Stereo live audio failed'); return }
      clearTimeout(this.deadline)
      this.pending = false
      this.ready = true
      this.hadReadySession = true
      this.monitor.phase('listening')
      this.emit('status', { status: 'listening' })
      return
    }
    if (event.type === 'audio.ack') {
      const end = event.endSamples?.[STEREO_TRACKS[0]]
      if (typeof end === 'string' && /^(0|[1-9]\d{0,18})$/.test(end) && event.endSamples?.[STEREO_TRACKS[1]] === end) {
        const value = BigInt(end)
        if (this.acceptedEnd <= value && value <= this.stereo.endSample) {
          this.acceptedEnd = value
          this.monitor.confirm(value)
        }
      }
      return
    }
    if (event.type === 'drained') {
      this.didDrain = event.endSample === String(this.stereo.endSample) &&
        this.stereo.endSample === this.acceptedEnd
      if (this.didDrain) this.monitor.phase('finished')
      return
    }
    if (event.type === 'gap') {
      if (event.firstSample === String(this.acceptedEnd) && typeof event.endSample === 'string' &&
          /^(0|[1-9]\d{0,18})$/.test(event.endSample) && BigInt(event.endSample) <= this.stereo.endSample) {
        const end = BigInt(event.endSample)
        this.gap(this.acceptedEnd, end, 'startup-backlog', STEREO_TRACKS)
        this.acceptedEnd = end
        this.finalThrough = this.finalThrough.map(first => first < end ? end : first)
      }
      return
    }
    if (event.type === 'speech.unavailable') {
      this.monitor.speechUnavailable()
      return
    }
    if (event.type === 'track.speech' && event.detector === 'silero-6.2') {
      this.monitor.speech(event.trackId, event.firstSample, event.active, this.stereo.endSample)
      return
    }
    if (event.type === 'track.activity') {
      if (event.detector === 'pcm16-rms-v1')
        this.monitor.activity(event.trackId, event.firstSample, event.active, this.stereo.endSample)
      return
    }
    if (event.type !== 'transcript.delta' && event.type !== 'transcript.final') return
    const channel = STEREO_TRACKS.findIndex(track => track === event.trackId)
    if (channel < 0 || typeof event.text !== 'string' || !Number.isSafeInteger(event.version) ||
        typeof event.segmentId !== 'string' || !/^(0|[1-9]\d{0,12})$/.test(event.segmentId) ||
        typeof event.firstSample !== 'string' || !/^(0|[1-9]\d{0,18})$/.test(event.firstSample) ||
        typeof event.endSample !== 'string' || !/^(0|[1-9]\d{0,18})$/.test(event.endSample) ||
        BigInt(event.firstSample) < this.stereo.firstSample || BigInt(event.endSample) < BigInt(event.firstSample) ||
        BigInt(event.endSample) > this.stereo.endSample || Number(event.segmentId) <= this.lastFinal[channel]) return
    const previous = this.partials[channel].get(event.segmentId)
    if (previous && event.version <= previous.version) return
    const isFinal = event.type === 'transcript.final'
    const text = isFinal ? event.text : (previous?.text ?? '') + event.text
    if (text.length > 100000) { this.fail('Live transcript exceeded its text limit'); return }
    if (isFinal) {
      this.partials[channel].delete(event.segmentId)
      clearTimeout(this.pendingUi.get(channel)?.timer)
      this.pendingUi.delete(channel)
      this.lastFinal[channel] = Number(event.segmentId)
      const end = BigInt(event.endSample)
      if (event.timing === 'native-word-timestamps' && end > this.finalThrough[channel]) this.finalThrough[channel] = end
      if (text.trim()) this.monitor.final(event.trackId, Number(event.firstSample), Number(event.endSample), event.timing)
    } else {
      this.partials[channel].clear()
      this.partials[channel].set(event.segmentId, { text, version: event.version })
    }
    const payload = { text, channel, speaker: 'speaker', trackId: event.trackId, captureId: event.captureId,
      epoch: event.epoch, segmentId: event.segmentId, version: event.version, firstSample: event.firstSample,
      endSample: event.endSample, timing: event.timing }
    if (isFinal) this.emit('final', payload)
    else if (this.showPartials) this.publishPartial(channel, payload)
  }

  acceptDevicePacket(packet: RealtimeData): void {
    if (!this.local) {
      if (!this.ready && !this.pending) {
        if (this.terminal && !this.finishing) {
          const first = this.stereo.endSample
          try { this.stereo.skip(packet) } catch { return }
          this.monitor.gap(first, this.stereo.endSample, 'unconfirmed-transport', STEREO_TRACKS)
        }
        return
      }
      try { this.stereo.accept(packet, this.ready && !this.pacedEpoch ? this.sendStereo : undefined, this.ready) }
      catch (error) { this.fail(error instanceof Error ? error.message : 'Live stereo audio failed') }
      return
    }
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) return
    try {
      const pcm = liveStereoToMono(packet)
      if (this.socket.bufferedAmount + pcm.length > 64000) return this.fail('Live audio backlog exceeded two seconds; capture continues')
      for (let offset = 0; offset < pcm.length; offset += 32000) this.socket.send(pcm.subarray(offset, offset + 32000))
    } catch (error) { this.fail(error instanceof Error ? error.message : 'Live audio failed') }
  }
  pause(): void {
    ++this.generation; this.ready = false; this.pending = false; clearTimeout(this.deadline)
    clearTimeout(this.retryTimer)
    clearInterval(this.pacer)
    this.clearProvisional()
    this.stereo.clear()
    const socket = this.socket; this.socket = undefined
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: this.local ? 'response.cancel' : 'cancel' })); socket.close()
      setTimeout(() => socket.terminate(), 1000).unref()
    } else socket?.terminate()
    this.localStartup?.abort()
    this.localStartup = undefined
  }
  stop(): Promise<void> {
    this.stopPromise ??= this.finish().finally(() => { this.stopPromise = undefined })
    return this.stopPromise
  }
  private async finish(): Promise<void> {
    const wasReady = this.ready
    this.finishing = true
    clearTimeout(this.retryTimer)
    this.ready = false
    this.pending = false
    const socket = this.socket
    if (!socket || socket.readyState !== WebSocket.OPEN || (!this.local && !wasReady)) {
      if (!this.local && !this.didDrain) {
        this.recordEpochLoss()
        this.monitor.phase('interrupted')
      }
      this.pause()
      return
    }
    if (!this.local) this.monitor.phase('finalizing')
    this.emit('status', { status: 'finalizing' })
    if (!this.local && this.pacedEpoch && this.stereo.queuedFrames) {
      const deadline = performance.now() + (this.policy.reconnectBufferMs ?? 2000) + 3000
      while (this.stereo.queuedFrames && socket.readyState === WebSocket.OPEN && performance.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 25))
      if (this.stereo.queuedFrames || socket.readyState !== WebSocket.OPEN) {
        this.fail('The reconnect buffer could not be delivered before finalization')
        this.pause()
        return
      }
    }
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { socket.terminate(); resolve() }, 16000)
      socket.once('close', () => { clearTimeout(timer); resolve() })
      socket.send(JSON.stringify(this.local ? { type: 'input_audio_buffer.commit' } :
        { type: 'finish', epoch: this.stereo.epoch, endSample: String(this.stereo.endSample) }))
    })
    if (!this.local && !this.didDrain) this.emit('error', { error: 'Stereo live results need reconciliation from the saved recording' })
    this.pause()
  }
}
