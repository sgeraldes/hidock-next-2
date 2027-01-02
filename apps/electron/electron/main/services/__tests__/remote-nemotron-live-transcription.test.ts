import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createServer } from 'https'
import { once } from 'events'
import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { WebSocketServer } from 'ws'
import { type RemoteLiveAdmission, RemoteNemotronLiveTranscription } from '../remote-nemotron-live-transcription'
import { StereoLiveStream } from '../stereo-live-stream'
import { liveStereoToMono } from '../live-pcm'
import type { RealtimeData } from '@hidock/jensen-protocol'

let directory: string, cert: string, key: string, wrongCert: string
const cleanup: Array<() => Promise<void> | void> = []
const wait = async (test: () => boolean) => {
  const end = Date.now() + 3000
  while (!test()) { if (Date.now() > end) throw Error('Timed out'); await new Promise(r => setTimeout(r, 5)) }
}
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'hidock-live-tls-test-'))
  for (const name of ['server', 'wrong']) {
    execFileSync(process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/openssl.exe' : 'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
        '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', join(directory, `${name}.key`),
        '-out', join(directory, `${name}.pem`)], { windowsHide: true, stdio: 'ignore' })
  }
  cert = readFileSync(join(directory, 'server.pem'), 'utf8'); key = readFileSync(join(directory, 'server.key'), 'utf8')
  wrongCert = readFileSync(join(directory, 'wrong.pem'), 'utf8')
})
afterAll(() => rmSync(directory, { recursive: true, force: true }))
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })
async function fixture(ca = cert, support = true, dropFirst = false, skipRightFinal = false,
  beforeCapabilities: (() => Promise<void>) | undefined = undefined) {
  const server = createServer({ cert, key })
  const ws = new WebSocketServer({ server })
  let auth = '', frames = 0, pathname = '', connections = 0
  const received: Array<{ header: any; pcm: Buffer }> = []
  const contracts: any[] = []
  ws.on('connection', (socket, request) => {
    connections++
    auth = request.headers.authorization || ''
    pathname = request.url ?? ''
    let contract: any
    const emit = (event: object) => socket.send(JSON.stringify({ captureId: contract.captureId, epoch: contract.epoch, ...event }))
    const transcript = (type: string, channel: number) => emit({ type, segmentId: '0', version: type.endsWith('final') ? 2 : 1,
      trackId: `channel-${channel}`, text: channel ? 'hello' : 'hola', firstSample: contract.firstSample,
      endSample: String(BigInt(contract.firstSample) + 1600n), timing: 'native-word-timestamps' })
    socket.on('message', (data, binary) => {
      if (binary) {
        frames++
        const bytes = Buffer.from(data as Buffer)
        const length = bytes.readUInt32BE()
        const header = JSON.parse(bytes.subarray(4, length + 4).toString())
        received.push({ header, pcm: bytes.subarray(length + 4) })
        const end = String(BigInt(header.firstSample) + BigInt(header.frameCount))
        emit({ type: 'audio.ack', seq: header.seq, endSamples: { 'channel-0': end, 'channel-1': end } })
        emit({ type: 'track.activity', trackId: 'channel-0', firstSample: header.firstSample, active: null, detector: 'pcm16-rms-v1' })
        emit({ type: 'track.activity', trackId: 'channel-1', firstSample: header.firstSample, active: true, detector: 'pcm16-rms-v1' })
        emit({ type: 'track.speech', trackId: 'channel-1', firstSample: header.firstSample, active: true, detector: 'silero-6.2' })
        emit({ type: 'track.speech', trackId: 'channel-1', firstSample: end, active: false, detector: 'silero-6.2' })
        transcript('transcript.delta', 0)
        transcript('transcript.delta', 1)
        if (dropFirst && contract.epoch === 1) {
          transcript('transcript.final', 0)
          setTimeout(() => socket.terminate(), 20)
        }
        return
      }
      const event = JSON.parse(data.toString())
      if (event.type === 'session.open') {
        contract = event
        contracts.push(contract)
        emit({ type: 'session.ready', contract, model: event.model, maxFrameCount: 1600, maxBacklogFrames: 32000 })
      }
      if (event.type === 'finish') {
        if (dropFirst && contract.epoch > 1) {
          emit({ type: 'error', epoch: 1, error: { message: 'obsolete epoch' } })
          emit({ type: 'transcript.final', epoch: 1, trackId: 'channel-1',
            segmentId: '0', version: 2, text: 'stale', firstSample: '0', endSample: '1600' })
        }
        transcript('transcript.final', 0)
        if (!skipRightFinal) {
          transcript('transcript.final', 1)
          transcript('transcript.final', 1)
        }
        emit({ type: 'drained', endSample: event.endSample })
        socket.close()
      }
    })
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  cleanup.push(() => new Promise<void>(resolve => { for (const socket of ws.clients) socket.terminate(); ws.close(); server.close(() => resolve()) }))
  const events: Array<{ channel: string; payload: any }> = []
  const port = (server.address() as { port: number }).port
  const captureId = 'capture-test'
  let token = 'paired-test'
  const service = new RemoteNemotronLiveTranscription(() => ({ modelHostUrl: `https://127.0.0.1:${port}`,
    modelHostToken: token, modelHostCertificatePem: ca, liveTranscriptionLanguage: 'es' }),
    async () => {
      await beforeCapabilities?.()
      return new Response(JSON.stringify({ protocolVersion: 1,
        realtimeAsrStereoModels: support ? ['nvidia/nemotron-3.5-asr-streaming-0.6b'] : [] }))
    })
  cleanup.push(() => service.pause())
  return { service, events, captureId, start: (admission?: RemoteLiveAdmission) => service.start({ isDestroyed: () => false,
    send: (channel, payload) => { events.push({ channel, payload }) } }, captureId, true, admission), received, contracts, connections: () => connections, changePairing: () => { token = 'different-pairing' }, stats: () => ({ auth, frames, pathname }) }
}
const packet = (payload = Buffer.alloc(6400)) => ({ data: Buffer.concat([Buffer.alloc(8), payload]), muted: false, rest: 0 }) as RealtimeData
it.each([10000, 30000, 60000])('bounds a %i ms reconnect spool to its newest exact frames', bufferMs => {
  const stream = new StereoLiveStream()
  stream.begin('same-capture', bufferMs)
  const chunk = packet(Buffer.alloc(64000, 7))
  for (let second = 0; second < bufferMs / 1000 + 1; second++) stream.accept(chunk)
  expect(stream.queuedFrames).toBe(bufferMs * 16)
  const announce = vi.fn()
  stream.announceInitialGap(announce)
  expect(announce).toHaveBeenCalledWith(0n, 16000n)
  const sent: Buffer[] = []
  expect(stream.sendQueued(1600, data => sent.push(data))).toBe(1600)
  const length = sent[0].readUInt32BE()
  expect(JSON.parse(sent[0].subarray(4, length + 4).toString())).toMatchObject({ firstSample: '16000', seq: 0, frameCount: 1600 })
  expect(sent[0].subarray(length + 4)).toEqual(Buffer.alloc(6400, 7))
})

describe('remote live client with real TLS websocket sockets', () => {
  it('checks CA, sends paired authorization, receives partial then final and closes', async () => {
    const f = await fixture(); await f.start()
    await wait(() => f.events.some(e => e.payload.status === 'listening'))
    f.service.acceptDevicePacket(packet())
    await wait(() => f.events.some(e => e.channel.endsWith(':interim')))
    expect(f.events.some(e => e.channel.endsWith(':final'))).toBe(false)
    await f.service.stop()
    expect(f.events.find(e => e.channel.endsWith(':final'))?.payload).toMatchObject({ text: 'hola', speaker: 'speaker', channel: 0, firstSample: '0', endSample: '1600' })
    expect(f.events.filter(e => e.channel.endsWith(':final')).map(e => e.payload.channel)).toEqual([0, 1])
    expect(f.stats()).toEqual({ auth: 'Bearer paired-test', frames: 1, pathname: '/v2/audio/transcriptions/realtime' })
    expect(f.service.getLiveAudioMonitor(f.captureId)).toMatchObject({ phase: 'finished', receivedThrough: 1600, tracks: [
      { id: 'channel-0', changes: [{ atSample: 0, activity: 'muted' }], lastFinal: { endSample: 1600 } },
      { id: 'channel-1', changes: [{ atSample: 0, activity: 'active' }], lastFinal: { endSample: 1600 } }
    ] })
    expect(f.service.getLiveAudioMonitor(f.captureId)?.tracks[1].speech).toEqual({ atSample: 0, active: true })
    expect(f.service.getLiveAudioMonitor('other-capture')).toBeNull()
  })
  it('records RMS activity without a final as a track warning after a successful drain, without an audio gap', async () => {
    const f = await fixture(cert, true, false, true)
    await f.start()
    await wait(() => f.events.some(e => e.payload.status === 'listening'))
    f.service.acceptDevicePacket(packet())
    await wait(() => f.received.length === 1)
    await f.service.stop()
    const monitor = f.service.getLiveAudioMonitor(f.captureId)
    expect(monitor).toMatchObject({ phase: 'finished', receivedThrough: 1600, gaps: [] })
    expect(monitor?.tracks[0].unfinalizedActivityEpochs).toBeUndefined()
    expect(monitor?.tracks[1].unfinalizedActivityEpochs).toBe(1)
    expect(f.events.some(e => e.channel.endsWith(':error'))).toBe(false)
  })

  it('buffers during negotiation and strips only the microphone track for the qualified mute', async () => {
    const f = await fixture()
    const started = f.start()
    const payload = Buffer.alloc(6400)
    payload.writeInt16LE(12345, 0)
    payload.writeInt16LE(-12345, 2)
    f.service.acceptDevicePacket({ ...packet(payload), microphoneMuted: true, muted: true })
    await started
    await wait(() => f.received.length === 1)
    expect(f.received[0].header).toMatchObject({ muteMask: 1, firstSample: '0', frameCount: 1600 })
    expect(f.received[0].pcm.readInt16LE(0)).toBe(0)
    expect(f.received[0].pcm.readInt16LE(2)).toBe(-12345)
    await f.service.stop()
  })
  it('reconnects the same capture at the next sample without replaying prior audio or stale text', async () => {
    const f = await fixture(cert, true, true)
    await f.start()
    await wait(() => f.events.some(e => e.payload.status === 'listening'))
    f.service.acceptDevicePacket(packet())
    await wait(() => f.events.some(e => e.payload.status === 'reconnecting'))
    const next = Buffer.alloc(6400, 9)
    f.service.acceptDevicePacket(packet(next))
    await wait(() => f.received.length === 2)
    expect(f.contracts).toMatchObject([
      { captureId: f.captureId, epoch: 1, firstSample: '0' },
      { captureId: f.captureId, epoch: 2, firstSample: '1600' }
    ])
    expect(f.received.map(frame => [frame.header.epoch, frame.header.seq, frame.header.firstSample]))
      .toEqual([[1, 0, '0'], [2, 0, '1600']])
    expect(f.received[1].pcm).toEqual(next)
    await f.service.stop()
    expect(f.events.filter(e => e.channel.endsWith(':final')).map(e => [e.payload.epoch, e.payload.channel, e.payload.text]))
      .toEqual([[1, 0, 'hola'], [2, 0, 'hola'], [2, 1, 'hello']])
    expect(f.service.getLiveAudioMonitor(f.captureId)?.gaps).toEqual([
      { firstSample: 0, endSample: 1600, reason: 'unfinished-result', trackIds: ['channel-1'] }
    ])
  })

  it('cancels the reconnect when the user stops capture', async () => {
    const f = await fixture(cert, true, true)
    await f.start()
    await wait(() => f.events.some(e => e.payload.status === 'listening'))
    f.service.acceptDevicePacket(packet())
    await wait(() => f.events.some(e => e.payload.status === 'reconnecting'))
    f.service.acceptDevicePacket(packet())
    await f.service.stop()
    await new Promise(resolve => setTimeout(resolve, 600))
    expect(f.contracts).toHaveLength(1)
    expect(f.service.getLiveAudioMonitor(f.captureId)?.gaps).toContainEqual({
      firstSample: 1600, endSample: 3200, reason: 'unconfirmed-transport', trackIds: ['channel-0', 'channel-1']
    })
  })

  it('does not send audio to a changed pairing during reconnect backoff', async () => {
    const f = await fixture(cert, true, true)
    await f.start()
    await wait(() => f.events.some(e => e.payload.status === 'listening'))
    f.service.acceptDevicePacket(packet())
    await wait(() => f.events.some(e => e.payload.status === 'reconnecting'))
    f.changePairing()
    f.service.acceptDevicePacket(packet())
    await wait(() => f.events.some(e => e.payload.error?.includes('pairing or language changed')))
    expect(f.connections()).toBe(1)
    expect(f.contracts).toHaveLength(1)
    expect(f.received).toHaveLength(1)
    expect(f.service.getLiveAudioMonitor(f.captureId)?.gaps).toContainEqual({
      firstSample: 1600, endSample: 3200, reason: 'unconfirmed-transport', trackIds: ['channel-0', 'channel-1']
    })
  })

  it('keeps reconnect audio on file when the route is no longer authorized', async () => {
    const f = await fixture(cert, true, true)
    let authorized = true
    await f.start({
      current: () => authorized,
      async authorizeReconnect() {
        if (!authorized) throw Error('Live processing settings changed. Start a new live session.')
      }
    })
    await wait(() => f.events.some(e => e.payload.status === 'listening'))
    f.service.acceptDevicePacket(packet())
    await wait(() => f.events.some(e => e.payload.status === 'reconnecting'))
    f.service.acceptDevicePacket(packet())
    authorized = false
    await wait(() => f.events.some(e => e.payload.error?.includes('settings changed')))
    expect(f.contracts).toHaveLength(1)
    expect(f.received).toHaveLength(1)
    expect(f.service.getLiveAudioMonitor(f.captureId)?.gaps).toContainEqual({
      firstSample: 1600, endSample: 3200, reason: 'unconfirmed-transport', trackIds: ['channel-0', 'channel-1']
    })
  })

  it('rechecks the authorization if it changes during the reconnect capability probe', async () => {
    let calls = 0
    let releaseProbe!: () => void
    const blocked = new Promise<void>(resolve => { releaseProbe = resolve })
    const f = await fixture(cert, true, true, false, async () => {
      if (++calls === 2) await blocked
    })
    let authorized = true
    await f.start({ current: () => authorized, authorizeReconnect: async () => {} })
    await wait(() => f.events.some(e => e.payload.status === 'listening'))
    f.service.acceptDevicePacket(packet())
    await wait(() => calls === 2)
    authorized = false
    releaseProbe()
    await wait(() => f.events.some(e => e.payload.status === 'error'))
    expect(f.connections()).toBe(1)
    expect(f.received).toHaveLength(1)
  })

  it('buffers more than two seconds of new audio across reconnect and drains it before commit', async () => {
    const f = await fixture(cert, true, true)
    f.service.prepare(f.captureId, 500, 'file', { reconnectBufferMs: 10000 })
    await f.start()
    await wait(() => f.events.some(e => e.payload.status === 'listening'))
    f.service.acceptDevicePacket(packet())
    await wait(() => f.events.some(e => e.payload.status === 'reconnecting'))
    const pcm = Buffer.alloc(6400, 3)
    for (let index = 0; index < 26; index++) f.service.acceptDevicePacket(packet(pcm))
    expect(f.received).toHaveLength(1)
    await wait(() => f.events.filter(e => e.payload.status === 'listening').length === 2)
    // A v2 host must never be handed the entire reconnect spool in one burst.
    expect(f.received.filter(frame => frame.header.epoch === 2).length).toBeLessThan(26)
    await f.service.stop()
    const sent = Buffer.concat(f.received.filter(frame => frame.header.epoch === 2).map(frame => frame.pcm))
    expect(sent).toEqual(Buffer.alloc(26 * pcm.length, 3))
    expect(f.events.some(e => e.channel.endsWith(':error'))).toBe(false)
    expect(f.service.getLiveAudioMonitor(f.captureId)?.receivedThrough).toBe(27 * 1600)
  }, 6000)

  it('coalesces provisional text per track in stable mode and delivers finals without waiting for provisional timers', async () => {
    const f = await fixture()
    f.service.prepare(f.captureId, 500, 'file', { latency: 'stable' })
    await f.start()
    await wait(() => f.events.some(e => e.payload.status === 'listening'))
    f.service.acceptDevicePacket(packet())
    await wait(() => f.received.length === 1)
    expect(f.events.some(e => e.channel.endsWith(':interim'))).toBe(false)
    await wait(() => f.events.filter(e => e.channel.endsWith(':interim')).length === 2)
    await f.service.stop()
    expect(f.events.filter(e => e.channel.endsWith(':final'))).toHaveLength(2)
  })

  it('refuses a different CA without sending any audio', async () => {
    const f = await fixture(wrongCert); await f.start()
    await wait(() => f.events.some(e => e.channel.endsWith(':error')))
    expect(f.stats().frames).toBe(0); expect(f.stats().auth).toBe('')
  })
  it('rejects missing realtime capability independently of file engines', async () => {
    const f = await fixture(cert, false)
    await expect(f.start()).rejects.toThrow('has not validated')
    expect(f.stats().auth).toBe('')
  })
  it('oversized audio stops ASR instead of replaying or accumulating a queue', async () => {
    const f = await fixture(); await f.start(); await wait(() => f.events.some(e => e.payload.status === 'listening'))
    f.service.acceptDevicePacket(packet(Buffer.alloc(128004)))
    await wait(() => f.events.some(e => e.channel.endsWith(':error')))
    f.service.acceptDevicePacket(packet()); expect(f.stats().frames).toBe(0)
  })
  it('mixes known stereo only, preserves silence and rejects partial frames', () => {
    const payload = Buffer.alloc(4); payload.writeInt16LE(1000, 0); payload.writeInt16LE(-500, 2)
    expect(liveStereoToMono(packet(payload)).readInt16LE(0)).toBe(250)
    expect(liveStereoToMono({ ...packet(payload), muted: true }).readInt16LE(0)).toBe(0)
    expect(() => liveStereoToMono(packet(Buffer.alloc(3)))).toThrow('incomplete')
  })
})

it('fails closed when the selected local Nemotron is missing its runtime', async () => {
  const service = new RemoteNemotronLiveTranscription(() => ({}), undefined, true)
  await expect(service.start({ isDestroyed: () => false, send: () => {} }))
    .rejects.toThrow('Set up Vulkan Nemotron')
})

it.runIf(process.platform === 'win32' && !!process.env.HIDOCK_NEMOTRON_VULKAN_PROBE)(
  'opens the real local Vulkan live session without sending microphone audio', async () => {
    const config = JSON.parse(process.env.HIDOCK_NEMOTRON_VULKAN_PROBE!)
    const service = new RemoteNemotronLiveTranscription(() => ({ localNemotronLive: config }), undefined, true)
    const events: string[] = []
    try {
      await service.start({ isDestroyed: () => false, send: (_, payload) => {
        events.push((payload as { status?: string }).status ?? '')
      } })
      await wait(() => events.includes('listening'))
      expect(events).not.toContain('error')
    } finally { service.pause() }
  }, 45000
)
