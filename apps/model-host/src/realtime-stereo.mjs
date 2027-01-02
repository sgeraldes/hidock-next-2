import { createHash, randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'

export const STEREO_REALTIME_PATH = '/v2/audio/transcriptions/realtime'
const TRACKS = ['channel-0', 'channel-1']
const HZ = 16000
// A healthy stream is bounded by backpressure and idle time, not meeting length.
const MAX_FRAMES = 1600
const MAX_HEADER = 1024
const PCM_BYTES_PER_SECOND = HZ * 4
const NATIVE_BACKLOG = HZ * 2 * 2
const OUTPUT_BACKLOG = 256000
const TRACK_FIELDS = JSON.stringify(TRACKS)
const SAMPLE = /^(0|[1-9]\d{0,18})$/
const DELTA = 'conversation.item.input_audio_transcription.delta'
const FINAL = 'conversation.item.input_audio_transcription.completed'
const parse = data => JSON.parse(data.toString('utf8'))
const sample = value => typeof value === 'string' && SAMPLE.test(value) ? BigInt(value) : null

function decodeFrame(data, epoch) {
  if (data.length < 4) throw Error('Missing stereo frame header')
  const headerLength = data.readUInt32BE()
  if (headerLength < 2 || headerLength > MAX_HEADER || data.length < headerLength + 4)
    throw Error('Invalid stereo frame header length')
  const header = parse(data.subarray(4, headerLength + 4))
  const firstSample = sample(header.firstSample)
  if (header.epoch !== epoch || !Number.isSafeInteger(header.seq) || header.seq < 0 || firstSample === null ||
      !Number.isInteger(header.frameCount) || header.frameCount < 1 || header.frameCount > MAX_FRAMES ||
      JSON.stringify(header.trackIds) !== TRACK_FIELDS || ![0, 1, 2, 3].includes(header.muteMask) ||
      data.length !== headerLength + 4 + header.frameCount * 4) throw Error('Invalid stereo PCM frame')
  return { ...header, firstSample, pcm: data.subarray(headerLength + 4) }
}

// Energy evidence for the two independent lanes. Keep quiet input in ASR so
// a low-level voice or a window boundary never changes its recognition clock.
function trackActivity(track, pcm, firstSample, muted, emit) {
  if (muted && track.windowFrames) flushActivity(track, emit)
  for (let index = 0; index < pcm.length / 2; index++) {
    if (!track.windowFrames) track.windowStart = firstSample + BigInt(index)
    const value = pcm.readInt16LE(index * 2)
    track.energy += value * value
    track.windowFrames++
    if (track.windowFrames === 320) flushActivity(track, emit, muted)
  }
  if (muted && track.windowFrames) flushActivity(track, emit, true)
}

function flushActivity(track, emit, muted = false) {
  if (!track.windowFrames) return
  const active = muted ? null : track.energy >= 128 ** 2 * track.windowFrames
  if (active !== track.active || !track.reportedActivity) {
    track.active = active
    track.reportedActivity = true
    emit({ type: 'track.activity', trackId: track.id, firstSample: String(track.windowStart),
      endSample: String(track.windowStart + BigInt(track.windowFrames)), active, detector: 'pcm16-rms-v1' })
  }
  track.windowFrames = 0
  track.energy = 0
}

export async function connectStereo(client, controller, deps, model, release) {
  let observeSpeech
  const sessionId = randomUUID()
  const telemetryId = deps.telemetry?.start('realtime-transcription', model)
  const tracks = TRACKS.map(id => ({ id, created: false, ready: false, final: false, version: 0,
    segment: 0, windowFrames: 0, energy: 0, totalFinalTokens: 0 }))
  const receipts = new Map()
  let contract, origin, cursor, readyAt, startup, finalTimer, lastSeq = -1, lastSeen = Date.now()
  let bytes = 0, messages = 0, messagePeriod = Date.now(), finishing = false, drained = false, failed = false
  const emit = event => {
    if (client.readyState !== WebSocket.OPEN) return
    const json = JSON.stringify({ ...event, captureId: contract?.captureId, epoch: contract?.epoch })
    if (client.bufferedAmount + Buffer.byteLength(json) > OUTPUT_BACKLOG) {
      failed = true
      controller.abort()
    } else client.send(json)
  }
  const fail = message => {
    if (controller.signal.aborted) return
    failed = true
    emit({ type: 'error', error: { message } })
    controller.abort()
  }

  const idle = setInterval(() => {
    if (Date.now() - lastSeen > 60000) fail('Stereo live session idle timeout')
  }, 1000)
  const abort = () => {
    client.close(1000)
    setTimeout(() => client.terminate(), 1000).unref()
  }
  controller.signal.addEventListener('abort', abort, { once: true })
  client.on('close', () => controller.abort())
  client.on('error', () => fail('Stereo live client transport failed'))

  const acknowledge = () => emit({ type: 'audio.ack', seq: lastSeq,
    endSamples: Object.fromEntries(TRACKS.map(id => [id, String(cursor)])) })
  const configureTrack = track => {
    if (!track.created || !track.runtime || track.configured) return
    track.configured = true
    track.runtime.socket.send(JSON.stringify({ type: 'session.update', session: {
      sample_rate: HZ, language: contract.language, automatic_punctuation: true,
      word_timestamps: true, speaker_diarization: false } }))
  }
  const onNative = (track, data) => {
    if (controller.signal.aborted) return
    let event
    try { event = parse(data) } catch { return fail('Invalid native live event') }
    if (event?.type === 'error') return fail('Native live ASR reported an error')
    if (event?.type === 'session.created') {
      track.created = true
      configureTrack(track)
    } else if (event?.type === 'session.updated' && track.configured && !readyAt) {
      track.ready = true
      if (tracks.every(lane => lane.ready)) {
        readyAt = Date.now()
        emit({ type: 'session.ready', sessionId, contract, model, maxFrameCount: MAX_FRAMES,
          recoverableFrames: 0, maxBacklogFrames: HZ * 2, maxSessionSeconds: null })
      }
    } else if ((event?.type === DELTA || event?.type === FINAL) && origin !== undefined) {
      const final = event.type === FINAL
      const text = final ? event.transcript : event.delta
      // Native text-only events have no word placement. Bound their coverage by
      // the PCM forwarded in this epoch and label it explicitly.
      const words = Array.isArray(event.words) && event.words.length && event.words.every(word =>
        Number.isFinite(word?.start) && Number.isFinite(word?.end) && word.start >= 0 && word.end >= word.start &&
        word.end * HZ <= Number(cursor - origin))
        ? event.words : null
      const nativeFirst = words ? Math.min(...words.map(word => word.start)) : null
      const nativeEnd = words ? Math.max(...words.map(word => word.end)) : null
      if (typeof text === 'string' && text.length && text.length <= 100000) {
        emit({ type: final ? 'transcript.final' : 'transcript.delta', trackId: track.id,
          segmentId: String(track.segment), version: ++track.version, text,
          firstSample: String(nativeFirst === null ? track.segmentStart ?? origin
            : origin + BigInt(Math.floor(nativeFirst * HZ))),
          endSample: String(nativeEnd === null ? cursor : origin + BigInt(Math.ceil(nativeEnd * HZ))),
          timing: words ? 'native-word-timestamps' : 'audio-coverage' })
      }
      if (final) {
        track.segment++
        track.segmentStart = nativeEnd === null ? cursor : origin + BigInt(Math.ceil(nativeEnd * HZ))
        const tokens = event.usage?.output_tokens
        if (Number.isSafeInteger(tokens) && tokens >= 0) track.totalFinalTokens = tokens
        if (finishing) {
          track.final = true
          finishIfDrained()
        }
      }
    }
  }
  const finishIfDrained = () => {
    if (!tracks.every(track => track.final)) return
    drained = true
    emit({ type: 'drained', endSample: String(cursor ?? sample(contract.firstSample)) })
    controller.abort()
  }
  const launch = track => (async () => {
    try {
      track.runtime = await deps.startRuntime({ signal: controller.signal, cpuPercent: 25, workerCount: TRACKS.length,
        onMessage: data => onNative(track, data) })
      track.runtime.socket.on('error', () => fail('Native stereo track transport failed'))
      configureTrack(track)
      await track.runtime.done
      if (!controller.signal.aborted) fail('Native stereo track stopped early')
    } catch { fail('Native stereo track failed') }
    finally {
      try { await track.runtime?.close() } catch { failed = true }
    }
  })()
  const audio = data => {
    if (!readyAt || finishing) throw Error('Stereo PCM requires a ready session')
    const frame = decodeFrame(data, contract.epoch)
    const fingerprint = createHash('sha256').update(data).digest('hex')
    if (frame.seq <= lastSeq) {
      const receipt = receipts.get(frame.seq)
      if (!receipt || receipt !== fingerprint) throw Error('Conflicting or expired stereo frame retry')
      acknowledge()
      return
    }
    if (frame.seq !== lastSeq + 1 || frame.firstSample !== cursor) throw Error('Stereo PCM clock discontinuity')
    bytes += frame.pcm.length
    if (bytes > (2 + (Date.now() - readyAt) / 1000) * PCM_BYTES_PER_SECOND) throw Error('Stereo PCM rate exceeded')
    if (tracks.some(track => track.runtime.socket.readyState !== WebSocket.OPEN ||
        track.runtime.socket.bufferedAmount + frame.frameCount * 2 > NATIVE_BACKLOG))
      throw Error('Native stereo track backlog exceeded')
    origin ??= frame.firstSample
    cursor += BigInt(frame.frameCount)
    const observed = observeSpeech && frame.muteMask ? Buffer.from(frame.pcm) : frame.pcm
    for (const [index, track] of tracks.entries()) {
      const muted = (frame.muteMask & (1 << index)) !== 0
      const pcm = Buffer.alloc(frame.frameCount * 2)
      if (!muted) {
        for (let offset = 0; offset < pcm.length; offset += 2) {
          pcm[offset] = frame.pcm[offset * 2 + index * 2]
          pcm[offset + 1] = frame.pcm[offset * 2 + index * 2 + 1]
        }
      }
      if (observeSpeech && muted) {
        for (let i = index * 2; i < observed.length; i += 4) observed.writeInt16LE(0, i)
      }
      trackActivity(track, pcm, frame.firstSample, muted, emit)
      track.runtime.socket.send(pcm, { binary: true })
    }
    observeSpeech?.(observed)
    lastSeq = frame.seq
    receipts.set(frame.seq, fingerprint)
    if (receipts.size > 512) receipts.delete(receipts.keys().next().value)
    acknowledge()
  }
  const control = event => {
    if (event?.type === 'cancel') { controller.abort(); return }
    if (!contract && event?.type === 'session.open') {
      if (typeof event.captureId !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(event.captureId) ||
          !Number.isSafeInteger(event.epoch) || event.epoch < 1 || sample(event.firstSample) === null ||
          event.format !== 'pcm16le-interleaved' || event.sampleRate !== HZ ||
          event.model !== model || !['en', 'es'].includes(event.language) || event.diarization !== 'optional' ||
          JSON.stringify(event.trackIds) !== TRACK_FIELDS) throw Error('Unsupported stereo live contract')
      const { captureId, epoch, firstSample, format, sampleRate, language, trackIds, diarization } = event
      contract = { captureId, epoch, firstSample, format, sampleRate, language, trackIds, diarization }
      cursor = sample(firstSample)
      if (event.sileroSensitivity !== undefined) {
        if (!['standard', 'adaptive', 'low', 'high'].includes(event.sileroSensitivity)) throw Error('Invalid sensitivity')
        const unavailable = () => { emit({ type: 'speech.unavailable' }) }
        if (!deps.observeSpeech) unavailable()
        else observeSpeech = deps.observeSpeech(event.sileroSensitivity, controller.signal, (lane, offset, active) => {
          if (origin === undefined || origin + BigInt(offset) >= cursor || finishing) return
          emit({ type: 'track.speech', trackId: TRACKS[lane], detector: 'silero-6.2',
            firstSample: String(origin + BigInt(offset)), active })
        }, unavailable)
      }
      startup = Promise.all(tracks.map(launch))
      return
    }
    if (!contract || event?.epoch !== contract.epoch || !readyAt || finishing)
      throw Error('Invalid stereo live control state')
    if (event.type === 'gap') {
      const first = sample(event.firstSample), end = sample(event.endSample)
      if (lastSeq !== -1 || first !== cursor || end === null || end <= first) throw Error('Invalid initial stereo gap')
      cursor = end
      emit({ type: 'gap', firstSample: String(first), endSample: String(end), trackIds: TRACKS, reason: 'startup-backlog' })
    } else if (event.type === 'finish' && sample(event.endSample) === cursor) {
      finishing = true
      if (origin === undefined) {
        for (const track of tracks) track.final = true
        return finishIfDrained()
      }
      finalTimer = setTimeout(() => fail('Stereo finalization timed out'), 15000)
      for (const track of tracks) {
        flushActivity(track, emit)
        track.runtime.socket.send(JSON.stringify({ type: 'input_audio_buffer.commit' }))
      }
    } else throw Error('Unsupported stereo live control')
  }
  try {
    client.on('message', (data, binary) => {
      if (controller.signal.aborted) return
      lastSeen = Date.now()
      if (lastSeen - messagePeriod > 1000) { messagePeriod = lastSeen; messages = 0 }
      if (++messages > 500) return fail('Stereo live message rate exceeded')
      try {
        if (binary) audio(data)
        else {
          if (data.length > MAX_HEADER) throw Error('Stereo control exceeds the header limit')
          control(parse(data))
        }
      } catch (error) { fail(error.message) }
    })
    if (!controller.signal.aborted) await new Promise(resolve => {
      controller.signal.addEventListener('abort', resolve, { once: true })
    })
    await startup
  } finally {

    clearInterval(idle)
    clearTimeout(finalTimer)
    try {
      if (telemetryId) {
        const observed = tracks.map(track => track.runtime?.diagnostics?.observedDevice)
        const tokens = tracks.reduce((total, track) => total + track.totalFinalTokens, 0)
        deps.telemetry.finish(telemetryId, failed ? 'failed' : drained ? 'completed' : 'cancelled',
          observed[0] && observed[0] === observed[1] ? observed[0] : undefined, tokens ? { outputTokens: tokens } : undefined)
      }
    } finally { release() }
  }
}
