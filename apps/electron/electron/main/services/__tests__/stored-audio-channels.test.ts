/** @vitest-environment node */
import { it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { execFileSync } from 'child_process'
import { createHash } from 'crypto'
import ffmpegPath from 'ffmpeg-static'
import { prepareStoredAudioChannels, inspectStoredAudio } from '../stored-audio-channels'
let folder: string
function wav(channels: number, frames = 16000,
  sample = (frame: number, channel: number) => Math.round(Math.sin(frame * (channel + 1) * 0.13) * 4000)): Buffer {
  const data = Buffer.alloc(frames * channels * 2), head = Buffer.alloc(44)
  for (let i = 0; i < frames; i++)
    for (let c = 0; c < channels; c++) data.writeInt16LE(sample(i, c), 2 * (i * channels + c))
  head.write('RIFF')
  head.writeUInt32LE(data.length + 36, 4)
  head.write('WAVEfmt ', 8)
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20)
  head.writeUInt16LE(channels, 22)
  head.writeUInt32LE(16000, 24)
  head.writeUInt32LE(32000 * channels, 28)
  head.writeUInt16LE(channels * 2, 32)
  head.writeUInt16LE(16, 34)
  head.write('data', 36)
  head.writeUInt32LE(data.length, 40)
  return Buffer.concat([head, data])
}
function pcm(path: string): Buffer {
  const b = readFileSync(path)
  let p = 12
  while (p + 8 <= b.length) {
    const n = b.readUInt32LE(p + 4)
    if (b.toString('ascii', p, p + 4) === 'data') return b.subarray(p + 8, p + 8 + n)
    p += 8 + n + (n % 2)
  }
  throw new Error('no PCM')
}
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'stored-audio-fixtures-'))
})
afterAll(() => rmSync(folder, { recursive: true, force: true }))
it('only reports silence after decoding every channel and verifying original bytes', async () => {
  const file = join(folder, 'gate.wav')
  const bytes = wav(2)
  bytes.fill(0, 44)
  writeFileSync(file, bytes)
  const reports: unknown[] = []
  const checkNullAudio = { contradicted: false, report: (result: unknown) => reports.push(result) }
  const layout = await inspectStoredAudio(file, { checkNullAudio })
  expect(layout.originalSha256).toBe(createHash('sha256').update(bytes).digest('hex'))
  expect(reports).toEqual([expect.objectContaining({ category: 'silent', duration: 1 })])
  for (let i = 0; i < 16000; i++) bytes.writeInt16LE(Math.round(40 * Math.sin(i * 0.1)), 46 + i * 4)
  writeFileSync(file, bytes)
  await inspectStoredAudio(file, { checkNullAudio })
  await expect(inspectStoredAudio(file, { checkNullAudio, signal: AbortSignal.abort() })).rejects.toThrow()
  writeFileSync(file, bytes.subarray(0, 17))
  await expect(inspectStoredAudio(file, { checkNullAudio })).rejects.toThrow()
  expect(reports).toHaveLength(1)
})

it('preserves a native signal below PCM16 quantization', async () => {
  const path = join(folder, 'sub-pcm16.wav')
  const head = wav(2).subarray(0, 44)
  const samples = Buffer.alloc(16000 * 8)
  head.writeUInt32LE(samples.length + 36, 4)
  head.writeUInt16LE(3, 20) // IEEE float
  head.writeUInt32LE(16000 * 8, 28)
  head.writeUInt16LE(8, 32)
  head.writeUInt16LE(32, 34)
  head.writeUInt32LE(samples.length, 40)
  for (let i = 0; i < 16000; i++) samples.writeFloatLE(1e-7 * Math.sin(i * 0.1), i * 8 + 4)
  writeFileSync(path, Buffer.concat([head, samples]))
  const reports: unknown[] = []
  await inspectStoredAudio(path, { checkNullAudio: { contradicted: false, report: signal => reports.push(signal) } })
  expect(reports).toHaveLength(0)
})

it('holds a steady stereo floor as inconclusive and preserves weak activity in either channel', async () => {
  const file = join(folder, 'floor.wav')
  let random = 24
  const source = wav(2, 393408, (frame, channel) => {
    if (channel === 0) return 0
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0
    return Math.round((random / 2 ** 31 - 1) * (25 + 3 * Math.sin(Math.floor(frame / 1600))))
  })
  writeFileSync(file, source)
  const reports: unknown[] = []
  const checkNullAudio = { contradicted: false, report: (result: unknown) => reports.push(result) }
  await inspectStoredAudio(file, { checkNullAudio })
  expect(reports).toEqual([expect.objectContaining({ category: 'quiet-floor' })])

  for (const channel of [0, 1]) {
    const speechCandidate = Buffer.from(source)
    for (let i = 0; i < 32000; i++) {
      const offset = 44 + (64000 + i) * 4 + channel * 2
      const amplitude = (1 + Math.sin(i * 0.0006)) * 40
      speechCandidate.writeInt16LE(speechCandidate.readInt16LE(offset) + Math.round(amplitude * Math.sin(i * 0.1)),
        offset)
    }
    writeFileSync(file, speechCandidate)
    await inspectStoredAudio(file, { checkNullAudio })
  }
  expect(reports).toHaveLength(1)
}, 20000)

it('preserves both PCM tracks and original native markers when decoding a marked WAV', async () => {
  const source = join(folder, 'native-marked.hda')
  const original = wav(2)
  const trailer = Buffer.alloc(20)
  trailer.write('HiDockVM')
  trailer.writeUInt32LE(2, 8)
  trailer.writeUInt32LE(200, 12)
  trailer.writeUInt32LE(800, 16)
  const marked = Buffer.concat([original, trailer])
  writeFileSync(source, marked)
  const prepared = await prepareStoredAudioChannels(source, folder)
  try {
    expect(prepared.tracks).toHaveLength(2)
    expect(prepared.layout.durationSeconds).toBe(1)
    expect(prepared.layout.originalSha256).toBe(createHash('sha256').update(marked).digest('hex'))
    for (const track of prepared.tracks) {
      const expected = Buffer.alloc(16000 * 2)
      for (let i = 0; i < 16000; i++) {
        expected.writeInt16LE(original.readInt16LE(44 + (i * 2 + track.channelIndex) * 2), i * 2)
      }
      expect(pcm(track.path)).toEqual(expected)
    }
    expect(readFileSync(source)).toEqual(marked)
  } finally { await prepared.cleanup() }
}, 60000)
it.each([
  ['ogg', 'libopus', 'ogg'], ['flac', 'flac', 'flac'],
  ['m4a', 'aac', 'mp4'], ['webm', 'libopus', 'webm']
])('retains existing %s import support and separate stereo decoding', async (extension, codec, container) => {
  const source = join(folder, `existing-${extension}.wav`)
  const encoded = join(folder, `existing.${extension}`)
  writeFileSync(source, wav(2))
  // Fixture setup, not the code under test: a 2 s encode. Under a full suite
  // on a busy Windows machine the spawn alone passed 10 s (ETIMEDOUT, 26-nov),
  // so it gets most of the main-db project's 30 s test budget.
  execFileSync(ffmpegPath!, ['-hide_banner', '-loglevel', 'error', '-threads', '1', '-i', source,
    '-c:a', codec, '-y', encoded], { windowsHide: true, timeout: 25000 })
  const prepared = await prepareStoredAudioChannels(encoded, folder)
  try {
    expect(prepared.layout).toMatchObject({ container, channels: 2 })
    expect(prepared.tracks).toHaveLength(2)
    expect(prepared.tracks.every(track => track.frames > 0)).toBe(true)
  } finally { await prepared.cleanup() }
})
it('preserves exact PCM channels, sample clock, unknown mapping and original bytes', async () => {
  const path = join(folder, 'stereo.hda'),
    original = wav(2)
  writeFileSync(path, Buffer.concat([original, Buffer.from('CUSTOM-MARKER-TRAILER')]))
  const before = readFileSync(path),
    prepared = await prepareStoredAudioChannels(path, folder)
  expect(prepared.layout).toMatchObject({
    container: 'wav',
    channels: 2,
    sampleRate: 16000,
    durationSeconds: 1,
    durationSource: 'decoded-frames'
  })
  for (const track of prepared.tracks) {
    expect(track.sourceRole).toBe('unknown')
    expect(track.mappingEvidence).toBeNull()
    const data = pcm(track.path)
    for (let i = 0; i < 16000; i++)
      expect(data.readInt16LE(i * 2)).toBe(original.readInt16LE(44 + (i * 2 + track.channelIndex) * 2))
  }
  expect(readFileSync(path)).toEqual(before)
  await prepared.cleanup()
  expect(existsSync(prepared.tracks[0].path)).toBe(false)
}, 60000)
it.each([64, 96, 128, 160])(
  'measures MP3 %ikbps mono/stereo, including legacy RIFF-MPEG and markers',
  async (bitrate) => {
    for (const channels of [1, 2]) {
      const source = join(folder, `source-${channels}.wav`)
      writeFileSync(source, wav(channels))
      const mp3 = join(folder, `audio-${channels}-${bitrate}.hda`)
      execFileSync(
        ffmpegPath!,
        [
          '-v',
          'error',
          '-nostdin',
          '-threads',
          '2',
          '-i',
          source,
          '-c:a',
          'libmp3lame',
          '-b:a',
          `${bitrate}k`,
          '-threads',
          '2',
          '-f',
          'mp3',
          '-y',
          mp3
        ],
        { windowsHide: true, timeout: 10000 }
      )
      const encoded = readFileSync(mp3),
        header = wav(2).subarray(0, 44)
      header.writeUInt32LE(encoded.length + 36, 4)
      header.writeUInt32LE(encoded.length, 40)
      const wrapped = join(folder, `wrapped-${channels}-${bitrate}.hda`)
      writeFileSync(wrapped, Buffer.concat([header, encoded, Buffer.from('CUSTOM-MARKER-TRAILER')]))
      for (const path of [mp3, wrapped]) {
        const original = readFileSync(path),
          result = await prepareStoredAudioChannels(path, folder)
        expect(result.layout.channels).toBe(channels)
        expect(result.layout.codec).toMatch(/^mp3/)
        expect(result.layout.bitrateKbps).toBe(bitrate)
        expect(result.layout.container).toBe(path === mp3 ? 'mp3' : 'riff-mpeg')
        expect(result.tracks).toHaveLength(channels)
        expect(result.tracks[0].durationSeconds).toBeCloseTo(1, 2)
        expect(readFileSync(path)).toEqual(original)
        await result.cleanup()
      }
    }
  },
  120000
)
it('refuses multichannel without downmix, invalid mapping, cancellation and cleans only owned files', async () => {
  const multi = join(folder, 'multi.wav')
  writeFileSync(multi, wav(3))
  const before = readdirSync(folder).sort()
  expect((await inspectStoredAudio(multi)).channels).toBe(3)
  await expect(prepareStoredAudioChannels(multi, folder)).rejects.toThrow(/mono or stereo/)
  expect(readdirSync(folder).sort()).toEqual(before)
  const controller = new AbortController()
  controller.abort()
  await expect(inspectStoredAudio(multi, { signal: controller.signal })).rejects.toThrow()
  const mono = join(folder, 'mono.wav')
  writeFileSync(mono, wav(1))
  await expect(
    prepareStoredAudioChannels(mono, folder, {
      mapping: { evidence: 'user-confirmed', evidenceId: '', roles: ['microphone'] }
    })
  ).rejects.toThrow(/mapping/)
  const result = await prepareStoredAudioChannels(mono, folder, {
    mapping: { evidence: 'user-confirmed', evidenceId: 'fixture-confirmation', roles: ['microphone'] }
  })
  expect(result.tracks[0].sourceRole).toBe('microphone')
  await result.cleanup()
}, 60000)

it('bounds legacy device MP3 with a counted empty marker table and rejects broken middle frames', async () => {
  const path = join(folder, 'legacy-counted.wav')
  const header = wav(1).subarray(0, 44)
  const data = Buffer.alloc(288 * 100 + 12)
  for (let i = 0; i < 100; i++) data.writeUInt32BE(0xfff388c4, i * 288)
  data.write('HiDockVM', data.length - 12)
  header.writeUInt32LE(36 + data.length, 4)
  header.writeUInt32LE(data.length, 40)
  const bytes = Buffer.concat([header, data])
  writeFileSync(path, bytes)
  const reports: unknown[] = []
  const checkNullAudio = { contradicted: false, report: (result: unknown) => reports.push(result) }
  const layout = await inspectStoredAudio(path, { checkNullAudio })
  expect(layout.container).toBe('riff-mpeg')
  expect(layout.durationSeconds).toBeCloseTo(3.6)
  expect(reports).toEqual([expect.objectContaining({ category: 'silent', duration: 3.6 })])
  expect(readFileSync(path)).toEqual(bytes)
  bytes[44 + 288 * 72] = 0
  writeFileSync(path, bytes)
  await expect(inspectStoredAudio(path, { checkNullAudio })).rejects.toThrow('Invalid legacy device MPEG frame')
  bytes[44 + 288 * 72] = 255
  bytes.writeUInt32LE(1, bytes.length - 4)
  writeFileSync(path, bytes)
  await expect(inspectStoredAudio(path, { checkNullAudio })).rejects.toThrow(/trailer/i)
  expect(reports).toHaveLength(1)
})

it('detects headerless wrapped MPEG but never mistakes one PCM sync-looking sample for MPEG', async () => {
  const source = join(folder, 'raw-source.wav')
  writeFileSync(source, wav(2))
  const encodedPath = join(folder, 'raw.mp3')
  execFileSync(
    ffmpegPath!,
    [
      '-v',
      'error',
      '-nostdin',
      '-threads',
      '2',
      '-i',
      source,
      '-c:a',
      'libmp3lame',
      '-b:a',
      '96k',
      '-id3v2_version',
      '0',
      '-write_xing',
      '0',
      '-threads',
      '2',
      '-y',
      encodedPath
    ],
    { windowsHide: true, timeout: 10000 }
  )
  const encoded = readFileSync(encodedPath),
    head = wav(2).subarray(0, 44)
  head.writeUInt32LE(encoded.length + 36, 4)
  head.writeUInt32LE(encoded.length, 40)
  const wrapped = join(folder, 'headerless.hda')
  writeFileSync(wrapped, Buffer.concat([head, encoded]))
  expect((await inspectStoredAudio(wrapped)).container).toBe('riff-mpeg')
  const suspicious = wav(2)
  encoded.copy(suspicious, 44, 0, 4)
  const pcmPath = join(folder, 'pcm-sync.wav')
  writeFileSync(pcmPath, suspicious)
  expect((await inspectStoredAudio(pcmPath)).container).toBe('wav')
}, 60000)
