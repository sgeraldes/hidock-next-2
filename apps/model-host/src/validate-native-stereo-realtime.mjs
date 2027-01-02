import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { attachRealtimeGateway, REALTIME_MODEL, STEREO_REALTIME_PATH } from './realtime-gateway.mjs'

const TRACKS = ['channel-0', 'channel-1']
const digest = value => createHash('sha256').update(value).digest('hex')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

export async function exerciseStereoRealtime({ pcm, language, startRuntime, timeoutMs = 120000 }) {
  if (!['en', 'es'].includes(language) || pcm.length !== 2 || pcm.some(lane =>
    !Buffer.isBuffer(lane) || lane.length < 32000 || lane.length > 480000 || lane.length % 2) || pcm[0].equals(pcm[1]))
    throw Error('Two distinct spoken 1–15 second mono PCM16 fixtures are required')
  const deadline = performance.now() + Math.min(120000, timeoutMs)
  const wait = async predicate => {
    while (!predicate()) {
      if (performance.now() >= deadline) throw Error('Stereo validation deadline exceeded')
      await delay(20)
    }
  }
  const state = { activeJob: null, canAdmit: () => state.activeJob === null }
  const server = createServer()
  const runtimes = []
  const gateway = attachRealtimeGateway(server, {
    state, pairing: { accepts: () => true }, available: () => false, stereoAvailable: () => true,
    startRuntime: async options => {
      const runtime = await startRuntime(options)
      runtimes.push(runtime)
      return runtime
    }
  })
  let socket, committing = false, sawError = false, drained = false, ready = false, closed = false
  const trackProofs = TRACKS.map(trackId => ({ trackId, partialBeforeCommit: false, finalTextHash: null }))
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    socket = new WebSocket(`ws://127.0.0.1:${server.address().port}${STEREO_REALTIME_PATH}`)
    socket.on('error', () => { sawError = true })
    socket.on('close', () => { closed = true })
    socket.on('message', data => {
      const event = JSON.parse(data.toString())
      if (event.type === 'error') sawError = true
      if (event.type === 'session.ready') ready = true
      if (event.type === 'drained') drained = event.endSample === String(Math.max(...pcm.map(lane => lane.length / 2)))
      const track = trackProofs.find(candidate => candidate.trackId === event.trackId)
      if (track && typeof event.text === 'string' && event.text.trim()) {
        if (event.type === 'transcript.delta' && !committing) track.partialBeforeCommit = true
        if (event.type === 'transcript.final' && committing) track.finalTextHash = digest(event.text.trim())
      }
    })
    await once(socket, 'open')
    socket.send(JSON.stringify({ type: 'session.open', captureId: 'stereo-runtime-validation', epoch: 1,
      firstSample: '0', model: REALTIME_MODEL, language, format: 'pcm16le-interleaved',
      sampleRate: 16000, trackIds: TRACKS, diarization: 'optional' }))
    await wait(() => ready || sawError || closed)
    if (!ready || sawError || closed) throw Error('Stereo validation could not reserve both track runtimes')
    const start = performance.now(), frames = Math.max(...pcm.map(lane => lane.length / 2))
    for (let first = 0, seq = 0; first < frames; first += 1600, seq++) {
      await delay(Math.max(0, start + first / 16 - performance.now()))
      if (sawError || closed || performance.now() >= deadline) throw Error('Stereo validation interrupted')
      const frameCount = Math.min(frames - first, 1600)
      const header = Buffer.from(JSON.stringify({ epoch: 1, seq, firstSample: String(first), frameCount, trackIds: TRACKS, muteMask: 0 }))
      const length = Buffer.alloc(4)
      length.writeUInt32BE(header.length)
      const interleaved = Buffer.alloc(frameCount * 4)
      for (let index = 0; index < frameCount; index++) {
        const offset = (first + index) * 2
        for (const [lane, data] of pcm.entries()) {
          if (offset < data.length) interleaved.writeInt16LE(data.readInt16LE(offset), index * 4 + lane * 2)
        }
      }
      socket.send(Buffer.concat([length, header, interleaved]))
    }
    await delay(Math.max(0, start + frames / 16 - performance.now()))
    committing = true
    socket.send(JSON.stringify({ type: 'finish', epoch: 1, endSample: String(frames) }))
    await wait(() => state.activeJob === null)
    if (sawError) throw Error('Stereo live gateway reported a failure')
    const diagnostics = runtimes.map(runtime => runtime.diagnostics)
    const cleanShutdown = diagnostics.length === 2 && diagnostics.every(item => item?.cleanShutdown === true)
    const isolatedTrackFinals = drained && trackProofs.every(track => track.finalTextHash) &&
      trackProofs[0].finalTextHash !== trackProofs[1].finalTextHash &&
      diagnostics.length === 2 && diagnostics.every(item => Number.isInteger(item?.nativePid) && item.nativePid > 0) &&
      diagnostics[0].nativePid !== diagnostics[1].nativePid
    const bothPartialsBeforeCommit = trackProofs.every(track => track.partialBeforeCommit)
    const device = diagnostics.length === 2 && diagnostics.every(item => item?.observedDevice === 'cuda') ? 'cuda' : null
    return { model: REALTIME_MODEL, device, cleanShutdown, isolatedTrackFinals, bothPartialsBeforeCommit,
      trackProofs, success: Boolean(device && cleanShutdown && isolatedTrackFinals && bothPartialsBeforeCommit) }
  } finally {
    socket?.terminate()
    gateway.close()
    await new Promise(resolve => server.close(resolve))
    // The same installation lock remains held until both supervised owners exit.
    while (state.activeJob !== null) await delay(20)
  }
}
