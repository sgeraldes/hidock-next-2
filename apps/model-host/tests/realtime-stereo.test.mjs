import { createServer } from 'node:http'
import { once } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { setTimeout as delayReal } from 'node:timers/promises'
import { WebSocket, WebSocketServer } from 'ws'
import { attachRealtimeGateway, REALTIME_MODEL, STEREO_REALTIME_PATH } from '../src/realtime-gateway.mjs'
import { HostState } from '../src/state.mjs'

const TRACKS = ['channel-0', 'channel-1']
const DELTA = 'conversation.item.input_audio_transcription.delta'
const FINAL = 'conversation.item.input_audio_transcription.completed'
const cleanups = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })
async function wait(predicate) {
  const end = Date.now() + 4000
  while (!predicate()) {
    if (Date.now() > end) throw Error('Timed out waiting for stereo result')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

async function fixture({ observeSpeech, available = true, holdSecondFinal = false, cudaAdmission = () => null } = {}) {
  const input = [[], []]
  const native = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await once(native, 'listening')
  cleanups.push(() => new Promise(resolve => {
    for (const client of native.clients) client.terminate()
    native.close(resolve)
  }))
  let connected = 0, started = 0, stopped = 0, releaseSecond
  native.on('connection', socket => {
    const lane = connected++
    const text = lane === 0 ? 'pista izquierda' : 'right track'
    const send = message => socket.send(JSON.stringify(message))
    send({ type: 'session.created' })
    socket.on('message', (data, binary) => {
      if (binary) {
        input[lane].push(data)
        if (input[lane].length === 1) send({ type: DELTA, delta: text })
        return
      }
      const event = JSON.parse(data.toString())
      if (event.type === 'session.update') send({ type: 'session.updated' })
      if (event.type === 'input_audio_buffer.commit') {
        const finalize = () => send({ type: FINAL, transcript: text, words: [{ start: 0, end: 0.02 }] })
        if (holdSecondFinal && lane === 1) releaseSecond = finalize
        else finalize()
      }
    })
  })
  const state = new HostState({ initial: 'ready' })
  const server = createServer()
  const gateway = attachRealtimeGateway(server, {
    observeSpeech, state, pairing: { accepts: auth => auth === 'Bearer test' }, available: () => true, stereoAvailable: () => available, cudaAdmission,
    startRuntime: async ({ signal, onMessage, cpuPercent, workerCount }) => {
      expect(cpuPercent).toBe(25)
      expect(workerCount).toBe(2)
      started++
      const socket = new WebSocket(`ws://127.0.0.1:${native.address().port}`)
      socket.on('message', onMessage)
      socket.on('error', () => {})
      const done = new Promise(resolve => socket.once('close', () => { stopped++; resolve() }))
      const close = () => { socket.terminate(); return done }
      signal.addEventListener('abort', close, { once: true })
      await once(socket, 'open')
      return { socket, done, close }
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(async () => {
    gateway.close()
    await wait(() => state.activeJob === null)
    await new Promise(resolve => server.close(resolve))
  })
  const open = (auth = 'Bearer test') => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}${STEREO_REALTIME_PATH}`,
      { headers: { authorization: auth } })
    socket.on('error', () => {})
    const events = []
    socket.on('message', data => events.push(JSON.parse(data.toString())))
    cleanups.push(() => socket.terminate())
    return { socket, events, send: event => socket.send(JSON.stringify(event)) }
  }
  return { open, state, input, count: () => ({ started, stopped }), second: () => releaseSecond }
}

async function configure(client, options = {}) {
  await once(client.socket, 'open')
  client.send({ type: 'session.open', captureId: 'capture-test', epoch: 1, firstSample: '8000',
    format: 'pcm16le-interleaved', trackIds: TRACKS, sampleRate: 16000,
    model: REALTIME_MODEL, language: 'es', diarization: 'optional', ...options })
}

function frame({ seq = 0, firstSample = '8000', muteMask = 0, left = 2000, right = -2000 } = {}) {
  const frameCount = 320
  const header = Buffer.from(JSON.stringify({ epoch: 1, seq, firstSample, frameCount, trackIds: TRACKS, muteMask }))
  const prefix = Buffer.alloc(4)
  prefix.writeUInt32BE(header.length)
  const pcm = Buffer.alloc(frameCount * 4)
  for (let offset = 0; offset < pcm.length; offset += 4) {
    pcm.writeInt16LE(left, offset)
    pcm.writeInt16LE(right, offset + 2)
  }
  return Buffer.concat([prefix, header, pcm])
}

it('keeps anti-phase lanes sample-exact, applies independent activity, acks duplicates and drains both overlapping finals', async () => {
  const f = await fixture({ holdSecondFinal: true })
  const client = f.open()
  await configure(client)
  await wait(() => client.events.some(event => event.type === 'session.ready'))
  expect(client.events.find(event => event.type === 'session.ready').maxSessionSeconds).toBeNull()
  const reservation = f.state.activeJob
  expect(reservation).not.toBeNull()
  const competitor = f.open()
  const rejection = new Promise(resolve => competitor.socket.once('unexpected-response', (_, response) => {
    response.resume()
    resolve(response.statusCode)
  }))
  expect(await rejection).toBe(409)
  const initial = frame()
  client.socket.send(initial)
  client.socket.send(initial)
  client.socket.send(frame({ seq: 1, firstSample: '8320', left: 0, right: -123 }))
  client.socket.send(frame({ seq: 2, firstSample: '8640', muteMask: 1, left: 3000, right: 700 }))
  client.socket.send(frame({ seq: 3, firstSample: '8960', muteMask: 3 }))
  client.socket.send(initial)
  await wait(() => f.input.every(packets => packets.length === 4) &&
    client.events.filter(event => event.type === 'audio.ack').length === 6)
  expect(f.input.map(packets => packets.map(pcm => pcm.readInt16LE(0)))).toEqual([[2000, 0, 0, 0], [-2000, -123, 700, 0]])
  expect(f.input.every(packets => packets.every(pcm => pcm.length === 640))).toBe(true)
  expect(client.events.filter(event => event.type === 'track.activity')).toEqual(expect.arrayContaining([
    expect.objectContaining({ trackId: 'channel-0', firstSample: '8000', active: true }),
    expect.objectContaining({ trackId: 'channel-0', firstSample: '8320', active: false }),
    expect.objectContaining({ trackId: 'channel-1', firstSample: '8640', active: true }),
    expect.objectContaining({ trackId: 'channel-0', firstSample: '8640', active: null })
  ]))
  expect(client.events.filter(event => event.type === 'audio.ack').map(event => event.seq)).toEqual([0, 0, 1, 2, 3, 3])
  client.send({ type: 'finish', epoch: 1, endSample: '9280' })
  await wait(() => f.second() && client.events.some(event => event.type === 'transcript.final'))
  expect(client.events.some(event => event.type === 'drained')).toBe(false)
  expect(f.state.activeJob).toBe(reservation)
  f.second()()
  await wait(() => f.state.activeJob === null)
  const finals = client.events.filter(event => event.type === 'transcript.final')
  expect(finals.map(event => [event.trackId, event.firstSample, event.endSample, event.timing])).toEqual([
    ['channel-0', '8000', '8320', 'native-word-timestamps'], ['channel-1', '8000', '8320', 'native-word-timestamps']
  ])
  expect(client.events.filter(event => event.type === 'drained')).toHaveLength(1)
  expect(f.count()).toEqual({ started: 2, stopped: 2 })
})

it('rejects stereo before native work when the host lacks qualification', async () => {
  const f = await fixture({ available: false })
  const client = f.open()
  const [error] = await once(client.socket, 'error')
  expect(error.message).toContain('503')
  expect(f.count().started).toBe(0)
})

it('rejects incompatible mandatory diarization before allocating either track', async () => {
  const f = await fixture()
  const client = f.open()
  await configure(client, { diarization: 'required' })
  await wait(() => client.events.some(event => event.type === 'error'))
  await wait(() => f.state.activeJob === null)
  expect(f.count().started).toBe(0)
})

it('fails an altered retry without re-running audio and releases both native contexts', async () => {
  const f = await fixture()
  const client = f.open()
  await configure(client)
  await wait(() => client.events.some(event => event.type === 'session.ready'))
  client.socket.send(frame())
  await wait(() => f.input.every(packets => packets.length === 1))
  client.socket.send(frame({ right: -1999 }))
  await wait(() => client.events.some(event => event.type === 'error'))
  await wait(() => f.state.activeJob === null)
  expect(f.input.map(packets => packets.length)).toEqual([1, 1])
  expect(f.count()).toEqual({ started: 2, stopped: 2 })
})

it('refuses a stereo upgrade before touching CUDA when host memory admission is closed', async () => {
  const f = await fixture({ cudaAdmission: () => 'The host is below its configured free VRAM limit' })
  const client = f.open()
  const [error] = await once(client.socket, 'error')
  expect(error.message).toContain('409')
  expect(f.count().started).toBe(0)
  expect(f.state.activeJob).toBeNull()
})

it('retains one native reservation past an hour of simulated active traffic and drains normally', async () => {
  const f = await fixture()
  const until = async predicate => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (predicate()) return
      await delayReal(1)
    }
    throw Error('Simulated long session did not progress')
  }
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  try {
    const client = f.open()
    await configure(client)
    await until(() => client.events.some(event => event.type === 'session.ready'))
    const reservation = f.state.activeJob
    for (let seq = 0; seq < 74; seq++) {
      if (seq) await vi.advanceTimersByTimeAsync(50000)
      client.socket.send(frame({ seq, firstSample: String(8000 + seq * 320) }))
      await until(() => client.events.some(event => event.type === 'audio.ack' && event.seq === seq))
    }
    expect(f.state.activeJob).toBe(reservation)
    expect(f.count().started).toBe(2)
    client.send({ type: 'finish', epoch: 1, endSample: String(8000 + 74 * 320) })
    await until(() => f.state.activeJob === null)
    expect(client.events.some(event => event.type === 'drained')).toBe(true)
    expect(f.count()).toEqual({ started: 2, stopped: 2 })
  } finally { vi.useRealTimers() }
})

it('observes only privacy-filtered stereo on the original sample clock and ignores retries', async () => {
  const observed = []
  const { open } = await fixture({ observeSpeech: (sensitivity, signal, report) => {
    expect(sensitivity).toBe('adaptive')
    return pcm => { observed.push(pcm); report(1, 5, true) }
  } })
  const client = open()
  await configure(client, { sileroSensitivity: 'adaptive' })
  await wait(() => client.events.some(e => e.type === 'session.ready'))
  const packet = frame({ muteMask: 1 })
  client.socket.send(packet)
  client.socket.send(packet)
  await wait(() => client.events.some(e => e.type === 'track.speech'))
  expect(observed).toHaveLength(1)
  expect(observed[0].readInt16LE(0)).toBe(0)
  expect(observed[0].readInt16LE(2)).toBe(-2000)
  expect(client.events.find(e => e.type === 'track.speech')).toMatchObject({
    firstSample: '8005', trackId: 'channel-1', active: true, detector: 'silero-6.2'
  })
  client.send({ type: 'cancel' })
})

it('preserves both ASR tracks if the optional neural observer is unavailable', async () => {
  const { open, input } = await fixture()
  const client = open()
  await configure(client, { sileroSensitivity: 'high' })
  await wait(() => client.events.some(e => e.type === 'session.ready'))
  expect(client.events.some(e => e.type === 'speech.unavailable')).toBe(true)
  client.socket.send(frame())
  await wait(() => input.every(lane => lane.length))
  client.send({ type: 'cancel' })
})
