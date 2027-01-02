import { createReadStream, createWriteStream } from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { randomUUID } from 'node:crypto'

export const ASR_WINDOW_MODE = 'silero-windows-v1'
const RATE = 16000
const MIN_GAP_FRAMES = 12 * RATE
const MIN_SAVED_FRAMES = 20 * RATE
const MAX_WINDOWS = 4

export function asrWindowRequest(request) {
  if (request.segmentation === undefined && request.speechWindowPolicy === undefined) return {}
  if (request.stage !== 'transcription' || request.segmentation !== ASR_WINDOW_MODE) throw Error('Invalid ASR window mode')
  const input = request.speechWindowPolicy ?? {}
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['paddingMs', 'silenceMs', 'minSpeechMs'].includes(key))) {
    throw Error('Invalid ASR speech window policy')
  }
  const speechWindowPolicy = {}
  for (const key of ['paddingMs', 'silenceMs', 'minSpeechMs']) {
    const value = input[key]
    if (value === undefined) continue
    if (!Number.isSafeInteger(value) || value < 0 || value > 2000) throw Error('Invalid ASR speech window timing')
    speechWindowPolicy[key] = value
  }
  return { segmentation: ASR_WINDOW_MODE, speechWindowPolicy }
}

/** The splitter writes mono PCM16. Refuse to cut an unfamiliar or truncated container. */
async function pcmLayout(path) {
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    const header = Buffer.alloc(Math.min(65536, stat.size))
    if ((await file.read(header, 0, header.length, 0)).bytesRead !== header.length ||
        header.length < 44 || header.toString('ascii', 0, 4) !== 'RIFF' ||
        header.toString('ascii', 8, 12) !== 'WAVE' || header.readUInt32LE(4) + 8 !== stat.size) return null
    let validFormat = false
    for (let offset = 12; offset + 8 <= header.length;) {
      const id = header.toString('ascii', offset, offset + 4)
      const size = header.readUInt32LE(offset + 4)
      const data = offset + 8
      if (id === 'fmt ' && size >= 16 && data + 16 <= header.length) {
        validFormat = header.readUInt16LE(data) === 1 && header.readUInt16LE(data + 2) === 1 &&
          header.readUInt32LE(data + 4) === RATE && header.readUInt16LE(data + 12) === 2 && header.readUInt16LE(data + 14) === 16
      }
      if (id === 'data') {
        return validFormat && size > 0 && size % 2 === 0 && data + size === stat.size
          ? { byteOffset: data, frames: size / 2 } : null
      }
      offset = data + size + (size % 2)
    }
    return null
  } finally { await file.close() }
}

function pcmRange(path, layout, start, end, signal) {
  return createReadStream(path, { start: layout.byteOffset + start * 2, end: layout.byteOffset + end * 2 - 1, signal })
}

async function isDigitalSilence(path, layout, start, end, signal) {
  let bytes = 0
  for await (const chunk of pcmRange(path, layout, start, end, signal)) {
    bytes += chunk.length
    if (chunk.some(sampleByte => sampleByte !== 0)) return false
  }
  return bytes === (end - start) * 2
}

function validatedActivity(report, frames) {
  if (!report || Math.round(report.durationSeconds * RATE) !== frames ||
      !Array.isArray(report.activityIntervals) || !report.activityIntervals.length ||
      report.activityIntervals.length > 10000) return null
  let last = 0
  const intervals = []
  for (const interval of report.activityIntervals) {
    const { start, end } = interval
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < last || start < 0 ||
        end <= start || end > frames / RATE) return null
    intervals.push([Math.floor(start * RATE), Math.ceil(end * RATE)])
    last = end
  }
  return intervals
}

async function planWindows(path, layout, report, policy, signal) {
  const active = validatedActivity(report, layout.frames)
  if (!active) return null
  // Both edges retain context; a short/quiet word outside detector windows is
  // retained unless the excluded gap consists entirely of digital zeroes.
  const margin = Math.round(RATE * Math.max(750, (policy.paddingMs ?? 200) +
    Math.max(policy.minSpeechMs ?? 0, (policy.silenceMs ?? 500) / 2)) / 1000)
  const gaps = []
  let previousEnd = 0
  for (const [start, end] of [...active, [layout.frames, layout.frames]]) {
    const a = previousEnd === 0 ? 0 : Math.min(layout.frames, previousEnd + margin)
    const b = start === layout.frames ? start : Math.max(0, start - margin)
    if (b - a >= MIN_GAP_FRAMES) gaps.push([a, b])
    previousEnd = end
  }
  gaps.sort((a, b) => (b[1] - b[0]) - (a[1] - a[0]))
  const cuts = []
  for (const [start, end] of gaps.slice(0, MAX_WINDOWS * 3)) {
    if (await isDigitalSilence(path, layout, start, end, signal)) cuts.push([start, end])
    if (cuts.length === MAX_WINDOWS - 1) break
  }
  if (cuts.reduce((sum, [start, end]) => sum + end - start, 0) < MIN_SAVED_FRAMES) return null

  let offset = 0
  const windows = []
  for (const [start, end] of cuts.sort((a, b) => a[0] - b[0])) {
    if (start > offset) windows.push([offset, start])
    offset = end
  }
  if (offset < layout.frames) windows.push([offset, layout.frames])
  return windows.length ? windows : null
}

function waveHeader(frames) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(frames * 2 + 36, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(RATE, 24)
  header.writeUInt32LE(RATE * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(frames * 2, 40)
  return header
}

function mapTimedRow(row, firstFrame, lastFrame) {
  const { start, end } = row
  const duration = (lastFrame - firstFrame) / RATE
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start ||
      start >= duration || end > duration + 0.05) throw Error('Window ASR returned timestamps outside its source slice')
  const offset = firstFrame / RATE
  return { ...row, start: offset + start, end: offset + Math.min(end, duration) }
}

function mapSegment(row, firstFrame, lastFrame, windowIndex) {
  const map = piece => mapTimedRow(piece, firstFrame, lastFrame)
  const speaker = label => /unresolved|unknown/i.test(label) ? 'Speaker unresolved' : `window${windowIndex}:${label}`
  return { ...map(row), speaker: speaker(row.speaker), speakerScope: 'window',
    ...(row.words ? { words: row.words.map(map) } : {}),
    ...(row.acousticTurns ? { acousticTurns: row.acousticTurns.map(turn => ({ ...map(turn), speaker: speaker(turn.speaker) })) } : {}),
    ...(row.acousticSpeakers ? { acousticSpeakers: row.acousticSpeakers.map(speaker) } : {}) }
}

/** Detector failure or uncertain energy keeps the original lane. ASR errors still propagate. */
export async function runWindowedLane(path, options, runMono, detect) {
  const startTime = Date.now()
  const deadline = startTime + options.timeoutMs
  const remaining = () => {
    options.signal?.throwIfAborted()
    const timeoutMs = deadline - Date.now()
    if (timeoutMs <= 0) throw Error('Speech window ASR operation timed out')
    return timeoutMs
  }
  const full = async () => ({ ...await runMono(path, { ...options, timeoutMs: remaining() }),
    speechWindows: { mode: 'full-lane', reason: 'no-verified-safe-savings' } })
  let layout, windows
  try {
    layout = await pcmLayout(path)
    if (layout && layout.frames >= MIN_SAVED_FRAMES + RATE && detect) {
      const report = await detect(path, { ...options,
        signal: AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(remaining())]) })
      windows = await planWindows(path, layout, report, options.speechWindowPolicy ?? {}, options.signal)
    }
  } catch {
    remaining()
  }
  if (!windows) return full()

  const results = []
  const segments = []
  for (const [index, [start, end]] of windows.entries()) {
    const temporary = join(dirname(path), 'window-' + randomUUID() + '.wav')
    async function* content() {
      yield waveHeader(end - start)
      yield* pcmRange(path, layout, start, end, options.signal)
    }
    try {
      await pipeline(Readable.from(content()), createWriteStream(temporary, { flags: 'wx' }), { signal: options.signal })
      const result = await runMono(temporary, { ...options, extension: '.wav', timeoutMs: remaining() })
      if (results.length && (result.model !== results[0].model || result.modelVersion !== results[0].modelVersion)) {
        throw Error('ASR runtime changed between source windows')
      }
      results.push(result)
      segments.push(...result.segments.map(row => mapSegment(row, start, end, index)))
    } finally { await rm(temporary, { force: true }) }
  }
  const base = results[0]
  const windowProvenance = windows.map(([start, end]) => ({ start: start / RATE, end: end / RATE }))
  return {
    model: base.model, modelVersion: base.modelVersion, device: base.device,
    language: results.every(result => result.language === base.language) ? base.language : 'unknown',
    ...(base.timestampSource ? { timestampSource: base.timestampSource } : {}),
    text: results.map(result => result.text).filter(Boolean).join('\n'),
    segments, audioSeconds: layout.frames / RATE, wallSeconds: (Date.now() - startTime) / 1000,
    ...(results.every(result => Number.isFinite(result.outputTokens))
      ? { outputTokens: results.reduce((sum, result) => sum + result.outputTokens, 0) } : {}),
    speechWindows: { mode: 'windows', ranges: windowProvenance,
      omittedDigitalSilenceSeconds: (layout.frames - windows.reduce((sum, [a, b]) => sum + b - a, 0)) / RATE }
  }
}
