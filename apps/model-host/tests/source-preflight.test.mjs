import { afterEach, beforeEach, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { runSourcePreflight, SOURCE_PREFLIGHT_MODEL } from '../src/source-preflight.mjs'

const packagePath = join(dirname(fileURLToPath(import.meta.url)), '../../electron/package.json')
let ffmpegPath = process.env.FFMPEG_PATH
if (!ffmpegPath) {
  try { ffmpegPath = createRequire(packagePath)('ffmpeg-static') } catch { /* standalone host install */ }
}
const decoderAvailable = typeof ffmpegPath === 'string' && existsSync(ffmpegPath)
let dir
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'next-source-preflight-')) })
afterEach(async () => { await rm(dir, { force: true, recursive: true }) })

function wave({ channels = 1, seconds = 2, width = 2, sample = () => 0 } = {}) {
  const frames = seconds * 16000
  const bytes = Buffer.alloc(44 + frames * channels * width)
  bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(channels, 22)
  bytes.writeUInt32LE(16000, 24); bytes.writeUInt32LE(16000 * channels * width, 28)
  bytes.writeUInt16LE(channels * width, 32); bytes.writeUInt16LE(width * 8, 34)
  bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40)
  for (let i = 0; i < frames; i++) for (let channel = 0; channel < channels; channel++) {
    bytes.writeIntLE(sample(i, channel), 44 + (i * channels + channel) * width, width)
  }
  return bytes
}

async function inspect(bytes) {
  const path = join(dir, 'original.audio')
  await writeFile(path, bytes)
  return runSourcePreflight(path, { ffmpegPath })
}

it.skipIf(!decoderAvailable)('proves native digital silence with the complete decoded frame count and source hash', async () => {
  const audio = wave({ channels: 2 })
  const result = await inspect(audio)
  expect(result).toMatchObject({ model: SOURCE_PREFLIGHT_MODEL, decodedFrames: 32000, decodedSampleRate: 16000,
    sourceAudioSha256: createHash('sha256').update(audio).digest('hex'),
    layout: { channels: 2, container: 'wav', sampleRate: 16000, durationSeconds: 2 },
    nullSignal: { category: 'silent' } })
  expect(result.tracks.map(track => track.status)).toEqual(['no_speech', 'no_speech'])
})

it.skipIf(!decoderAvailable)('keeps opposite-phase activity on both original tracks', async () => {
  const result = await inspect(wave({ channels: 2,
    sample: (i, lane) => i >= 8000 && i < 24000 ? (lane ? -1 : 1) * Math.round(7000 * Math.sin(i)) : 0 }))
  expect(result.nullSignal).toBeNull()
  expect(result.tracks.every(track => track.status === 'speech_present' && track.activityIntervals.length > 0)).toBe(true)
  expect(result.tracks.map(track => track.sourceChannel)).toEqual([0, 1])
})

it.skipIf(!decoderAvailable)('does not let PCM16 quantization certify silence for a weak native PCM24 source', async () => {
  const result = await inspect(wave({ width: 3, sample: () => 1 }))
  expect(result.layout.codec).toBe('pcm_s24le')
  expect(result.nullSignal).toBeNull()
})
