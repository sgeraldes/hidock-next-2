import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline'
import { once } from 'node:events'

const worker = fileURLToPath(new URL('./silero_activity.py', import.meta.url))
export const sileroModels = ['silero-6.2-mono', 'silero-6.2-stereo']

export async function checkSilero(python, path) {
  if (!python || !path) return false
  try {
    await promisify(execFile)(python, ['-I', worker, path, '2', 'probe'], { windowsHide: true, timeout: 15000 })
    return true
  } catch { return false }
}

export async function runSilero(audio, { pythonPath, ffmpegPath, model, signal, sensitivity = 'standard' }, path) {
  signal?.throwIfAborted()
  if (!path || !sileroModels.includes(model)) throw Error('Silero VAD unavailable')
  const channels = model.endsWith('stereo') ? 2 : 1
  const options = { windowsHide: true, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(600000)])
    : AbortSignal.timeout(600000) }
  const decoder = spawn(ffmpegPath, ['-nostdin', '-hide_banner', '-nostats', '-xerror', '-threads', '1',
    '-i', audio, '-map', '0:a:0', '-ar', '16000', '-f', 's16le', 'pipe:1'], options)
  const detector = spawn(pythonPath, ['-I', worker, path, String(channels), sensitivity], options)
  let output = '', info = ''
  decoder.stderr.on('data', chunk => { if (info.length < 32768) info += chunk })
  detector.stdout.on('data', chunk => {
    output += chunk
    if (output.length > 4000000) detector.kill()
  })
  detector.stderr.resume()
  try {
    const [[code], [status]] = await Promise.all([once(decoder, 'close'), once(detector, 'close'),
      pipeline(decoder.stdout, detector.stdin)])
    const stream = info.split('Stream mapping:', 1)[0].split(/\r?\n/).find(line => /^\s*Stream #0:\d+.*Audio:/.test(line))
    const format = stream?.match(/,\s*(mono|stereo|[12] channels?)(?:\s*[,()]|\s*$)/)
    const actual = format?.[1]?.replace(/^2 channels$/, 'stereo').replace(/^1 channels?$/, 'mono')
    if (code !== 0 || status !== 0 || actual !== (channels === 2 ? 'stereo' : 'mono')) {
      throw Error(`Silero VAD failed (decoder ${code}, detector ${status}, layout ${format?.[1] ?? 'unknown'})`)
    }
    const { frames, spans } = JSON.parse(output)
    const durationSeconds = frames / 16000
    const tracks = spans.map((pairs, sourceChannel) => {
      const activityIntervals = pairs.map(([a, b]) => ({ start: a / 16000, end: b / 16000, duration: (b - a) / 16000 }))
      const nonSilentSeconds = activityIntervals.reduce((sum, span) => sum + span.duration, 0)
      return { sourceChannel, sensitivity, model: sileroModels[0], modelVersion: '6.2', device: 'cpu', durationSeconds,
        silenceThresholdDb: null, minimumSilenceSeconds: 0.25,
        activityIntervals, nonSilentSeconds, nonSilentRatio: nonSilentSeconds / durationSeconds,
        silenceSeconds: durationSeconds - nonSilentSeconds, meanVolumeDb: null, maxVolumeDb: null,
        status: nonSilentSeconds ? 'speech_present' : 'no_speech',
        reasonCodes: nonSilentSeconds ? [] : ['no_audio_activity'] }
    })
    return channels === 1 ? tracks[0] : { model, sensitivity, modelVersion: '6.2', device: 'cpu', durationSeconds, tracks }
  } finally {
    for (const child of [decoder, detector]) if (child.exitCode === null && !child.signalCode) child.kill()
  }
}

/** Optional observer. Never delay, shorten or replace the two ASR input streams. */
export function observeLiveSpeech(python, path, sensitivity, signal, report, unavailable) {
  const child = spawn(python, [worker, path, '2', sensitivity, 'live'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], signal
  })
  let stopped = false
  const stop = () => {
    if (stopped || signal.aborted) return
    stopped = true
    child.kill()
    unavailable()
  }
  child.on('error', stop)
  child.stdin.on('error', stop)
  child.stdout.on('error', stop)
  const lines = createInterface({ input: child.stdout })
  lines.on('error', stop)
  lines.on('line', line => {
    if (stopped || signal.aborted) return
    try {
      const [lane, offset, active] = JSON.parse(line)
      if (![0, 1].includes(lane) || !Number.isSafeInteger(offset) || offset < 0 || typeof active !== 'boolean') return stop()
      report(lane, offset, active)
    } catch { stop() }
  })
  child.once('close', stop)
  return pcm => {
    if (stopped || signal.aborted) return
    if (child.stdin.writableLength + pcm.length > 128000) return stop()
    child.stdin.write(pcm)
  }
}
