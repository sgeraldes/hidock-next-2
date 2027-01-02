import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { constants, setPriority } from 'node:os'
import { AudioNullSignal } from './audio-null-signal.mjs'
import { parseActivity } from './vad.mjs'

export const SOURCE_PREFLIGHT_MODEL = 'source-preflight-v1'

async function sourceIdentity(path, signal) {
  const file = await open(path, 'r')
  let head
  try {
    head = Buffer.alloc(12)
    if ((await file.read(head)).bytesRead !== head.length) throw Error('Source preflight could not read the container')
  } finally { await file.close() }
  const type = head.toString('ascii', 0, 4)
  const container = type === 'RIFF' && head.toString('ascii', 8, 12) === 'WAVE' ? 'wav'
    : type === 'OggS' ? 'ogg' : type === 'fLaC' ? 'flac'
    : head.toString('ascii', 4, 8) === 'ftyp' ? 'mp4'
    : head.readUInt32BE(0) === 0x1a45dfa3 ? 'webm'
    : head.toString('ascii', 0, 3) === 'ID3' || (head[0] === 255 && (head[1] & 224) === 224) ? 'mp3' : null
  if (!container) throw Error('Source preflight did not recognize the original container')
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal })) digest.update(chunk)
  return { container, originalSha256: digest.digest('hex') }
}

function readLayout(stderr) {
  const source = stderr.split('Stream mapping:', 1)[0]
  const audio = /Audio:\s*([^,\s]+)[^\n]*?,\s*(\d+) Hz,\s*(mono|stereo|\d+ channels)(?=[,\s(])/i.exec(source)
  const duration = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(source)
  const sampleRate = Number(audio?.[2])
  const channels = audio?.[3] === 'mono' ? 1 : audio?.[3] === 'stereo' ? 2 : Number.parseInt(audio?.[3] || '', 10)
  const durationSeconds = duration ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) : 0
  if (!audio || !Number.isSafeInteger(sampleRate) || sampleRate < 1 ||
      ![1, 2].includes(channels) || durationSeconds <= 0 || durationSeconds > 21600) {
    throw Error('Source preflight requires a measured mono or stereo layout')
  }
  return { codec: audio[1], channels, sampleRate, durationSeconds, durationSource: 'decoder-probe' }
}

function decode(ffmpeg, path, options, layout) {
  return new Promise((resolve, reject) => {
    const probe = !layout
    const args = ['-nostdin', '-hide_banner', '-nostats', '-threads', '1', '-filter_threads', '1', '-xerror',
      '-i', path, ...(probe ? [] : ['-map', '0:a:0', '-vn',
        '-af', 'astats=measure_perchannel=Peak_level:measure_overall=none,silencedetect=noise=-45dB:d=0.25:mono=1',
        '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'])]
    const child = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal: options.signal })
    try { if (child.pid) setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL) }
    catch (error) { child.kill(); return reject(error) }
    const signalMeter = layout ? new AudioNullSignal(layout.channels) : undefined
    let byteCount = 0
    let stderr = ''
    child.stdout.on('data', chunk => { byteCount += chunk.length; signalMeter?.write(chunk) })
    child.stderr.on('data', chunk => {
      if (stderr.length + chunk.length > 10 * 1024 ** 2) {
        child.kill()
        reject(Error('Source preflight diagnostic output exceeded its bound'))
      } else stderr += chunk
    })
    const timer = setTimeout(() => { child.kill(); reject(Error('Source preflight timed out')) }, probe ? 15000 : 300000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', code => {
      clearTimeout(timer)
      if (!probe && code !== 0) return reject(Error('Full source preflight decode was inconclusive'))
      resolve({ stderr, signalMeter, byteCount })
    })
  })
}

function nativeEvidence(decoded, layout) {
  const evidence = decoded.signalMeter.finish(layout.durationSeconds, true)
  if (evidence?.category !== 'silent' && evidence?.category !== 'quiet-floor') return evidence
  const peaks = [...decoded.stderr.matchAll(/\[Parsed_astats[^\n]+Peak level dB: (\S+)/g)].map(match => match[1])
  if (peaks.length !== layout.channels) throw Error('Native channel peak measurement was inconclusive')
  return evidence.channels.every((channel, index) => channel.kind === 'silent'
    ? peaks[index] === '-inf'
    : layout.sampleRate === 16000 && Number.isFinite(Number(peaks[index])) && Number(peaks[index]) < -45)
    ? evidence : null
}

function trackActivity(stderr, layout, channel) {
  // The detector's duration comes from the same native input profile. Its
  // selected PCM lane keeps the original clock and never downmixes.
  const header = stderr.split('Stream mapping:', 1)[0]
  const lines = stderr.split(/\r?\n/).filter(line => {
    const event = /channel:\s*(\d+)\s*\|\s*silence_(?:start|end):/.exec(line)
    return event && Number(event[1]) === channel
  })
  return { ...parseActivity([header, ...lines].join('\n')), sourceChannel: channel }
}

export async function runSourcePreflight(path, options) {
  options.signal?.throwIfAborted()
  if (!options.ffmpegPath) throw Error('Source preflight requires the managed decoder')
  const identity = await sourceIdentity(path, options.signal)
  const { stderr } = await decode(options.ffmpegPath, path, options)
  const layout = { ...identity, ...readLayout(stderr) }
  if (layout.container === 'wav' && layout.codec === 'mp3') throw Error('Wrapped MPEG requires source normalization')
  const decoded = await decode(options.ffmpegPath, path, options, layout)
  if (!decoded.signalMeter.isComplete(layout.durationSeconds)) throw Error('Full source preflight decode was inconclusive')
  const verified = await sourceIdentity(path, options.signal)
  if (verified.originalSha256 !== identity.originalSha256) throw Error('Source changed during preflight')
  const tracks = Array.from({ length: layout.channels }, (_, channel) => trackActivity(decoded.stderr, layout, channel))
  return { ...tracks[0], model: SOURCE_PREFLIGHT_MODEL, modelVersion: '1', device: 'cpu', sourcePreflightVersion: 1,
    sourceAudioSha256: identity.originalSha256, layout, decodedFrames: decoded.byteCount / (layout.channels * 2),
    decodedSampleRate: 16000, nullSignal: nativeEvidence(decoded, layout), tracks }
}
