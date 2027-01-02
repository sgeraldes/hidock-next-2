import { createHash } from 'crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RecordedAudioChannel, RecordedAudioLayout } from '../../../../src/shared/recorded-audio-layout'
import { createQuietAudioSamples } from '../quiet-audio-samples'
import { STORED_AUDIO_TRANSFORM_VERSION } from '../stored-audio-channels'

const SAMPLE_RATE = 16000
const directories: string[] = []

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function monoWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(pcm.length + 36, 4)
  header.write('WAVEfmt ', 8, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(SAMPLE_RATE, 24)
  header.writeUInt32LE(SAMPLE_RATE * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

function stereoWav(frames: number, leftAtFrame: (frame: number) => number, rightAtFrame: (frame: number) => number): Buffer {
  const pcm = Buffer.alloc(frames * 4)
  for (let frame = 0; frame < frames; frame++) {
    pcm.writeInt16LE(leftAtFrame(frame), frame * 4)
    pcm.writeInt16LE(rightAtFrame(frame), frame * 4 + 2)
  }
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(pcm.length + 36, 4)
  header.write('WAVEfmt ', 8, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(2, 22)
  header.writeUInt32LE(SAMPLE_RATE, 24)
  header.writeUInt32LE(SAMPLE_RATE * 4, 28)
  header.writeUInt16LE(4, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

function sourceSamples(frames: number, valueAtFrame: (frame: number) => number): Buffer {
  const pcm = Buffer.alloc(frames * 2)
  for (let frame = 0; frame < frames; frame++) pcm.writeInt16LE(valueAtFrame(frame), frame * 2)
  return pcm
}

function fakeLayout(sourceSha256: string, channels: number, durationSeconds: number): RecordedAudioLayout {
  return {
    container: 'wav', codec: 'pcm_s16le', channels, sampleRate: SAMPLE_RATE,
    durationSeconds, durationSource: 'decoded-frames', originalSha256: sourceSha256
  }
}

function channelTrack(sourceSha256: string, channelIndex: number, path: string, pcm: Buffer): RecordedAudioChannel {
  const frames = pcm.length / 2
  return {
    id: sha256(Buffer.from(`${sourceSha256}:${channelIndex}:${STORED_AUDIO_TRANSFORM_VERSION}`)),
    channelIndex,
    path,
    sampleRate: SAMPLE_RATE,
    frames,
    durationSeconds: frames / SAMPLE_RATE,
    sourceRole: 'unknown',
    mappingEvidence: null,
    timelineOffsetSeconds: 0
  }
}

async function fixture(trackPcms: Buffer[]): Promise<{
  directory: string
  sourcePath: string
  sourceBytes: Buffer
  sourceSha256: string
  tracks: RecordedAudioChannel[]
  layout: RecordedAudioLayout
}> {
  const directory = await mkdtemp(join(tmpdir(), 'hidock-quiet-audio-test-'))
  directories.push(directory)
  const sourceBytes = Buffer.from('synthetic original identity bytes')
  const sourcePath = join(directory, 'original-source.bin')
  await writeFile(sourcePath, sourceBytes)
  const sourceSha256 = sha256(sourceBytes)
  const tracks: RecordedAudioChannel[] = []
  for (let channelIndex = 0; channelIndex < trackPcms.length; channelIndex++) {
    const path = join(directory, `channel-${channelIndex}.wav`)
    await writeFile(path, monoWav(trackPcms[channelIndex]))
    tracks.push(channelTrack(sourceSha256, channelIndex, path, trackPcms[channelIndex]))
  }
  const frames = trackPcms[0].length / 2
  return {
    directory, sourcePath, sourceBytes, sourceSha256, tracks,
    layout: fakeLayout(sourceSha256, trackPcms.length, frames / SAMPLE_RATE)
  }
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe('bounded quiet audio sample planning', () => {
  it('selects the two highest-RMS nonoverlapping windows and keeps the first quiet speech energy', async () => {
    const frames = 60 * SAMPLE_RATE
    const pcm = sourceSamples(frames, (frame) => {
      const second = Math.floor(frame / SAMPLE_RATE)
      if (second >= 4 && second < 19) return 1200
      if (second >= 40 && second < 55) return 700
      return 180
    })
    const input = await fixture([pcm])
    const samples = await createQuietAudioSamples({
      audioPath: input.sourcePath, layout: input.layout, preparedTracks: input.tracks, tempParent: input.directory
    })
    try {
      const windows = samples.channels[0].windows
      expect(windows).toHaveLength(2)
      expect(windows.map(({ sampleStart, sampleEnd }) => [sampleStart / SAMPLE_RATE, sampleEnd / SAMPLE_RATE]))
        .toEqual([[4, 19], [40, 55]])
      expect(windows[0].rms).toBeGreaterThan(windows[1].rms)
      expect(windows[1].rms).toBeGreaterThan(0)
      expect(windows[0].sampleSha256).toMatch(/^[a-f0-9]{64}$/)
    } finally {
      await samples.cleanup()
    }
  })

  it('keeps channel evidence isolated instead of mixing the two PCM tracks', async () => {
    const frames = 30 * SAMPLE_RATE
    const left = sourceSamples(frames, (frame) => frame < 15 * SAMPLE_RATE ? 900 : 120)
    const right = sourceSamples(frames, (frame) => frame < 15 * SAMPLE_RATE ? 100 : 1100)
    const input = await fixture([left, right])
    const samples = await createQuietAudioSamples({
      audioPath: input.sourcePath, layout: input.layout, preparedTracks: input.tracks, tempParent: input.directory
    })
    try {
      expect(samples.channels.map((channel) => channel.channelIndex)).toEqual([0, 1])
      expect(samples.channels[0].windows).toHaveLength(2)
      expect(samples.channels[1].windows).toHaveLength(2)
      expect(samples.channels[0].windows[0].rms).toBeGreaterThan(samples.channels[0].windows[1].rms)
      expect(samples.channels[1].windows[0].rms).toBeGreaterThan(samples.channels[1].windows[1].rms)
      expect(samples.channels[1].windows[0].windowStart).toBe(15)
      expect(samples.channels[0].windows[0].sourceSha256).toBe(input.sourceSha256)
      expect(samples.channels[1].windows[0].channelIndex).toBe(1)
    } finally {
      await samples.cleanup()
    }
  })

  it('finds a meaningful second remainder window when the top 15 seconds are centered', async () => {
    const frames = 40 * SAMPLE_RATE
    const pcm = sourceSamples(frames, (frame) => {
      const second = Math.floor(frame / SAMPLE_RATE)
      return second >= 12 && second < 27 ? 1400 : 0
    })
    const input = await fixture([pcm])
    const samples = await createQuietAudioSamples({
      audioPath: input.sourcePath, layout: input.layout, preparedTracks: input.tracks, tempParent: input.directory
    })
    try {
      const windows = samples.channels[0].windows
      expect(windows).toHaveLength(2)
      expect(windows[0].windowStart).toBe(12)
      expect(windows[0].windowEnd).toBe(27)
      expect(windows[1].windowStart).toBe(0)
      expect(windows[1].windowEnd).toBe(12)
      expect(windows[0].sampleEnd <= windows[1].sampleStart || windows[1].sampleEnd <= windows[0].sampleStart).toBe(true)
      expect(windows[0].rms).toBeGreaterThan(windows[1].rms)
    } finally {
      await samples.cleanup()
    }
  })

  it('ranks quiet nonzero speech energy ahead of silent windows', async () => {
    const frames = 30 * SAMPLE_RATE
    const pcm = sourceSamples(frames, (frame) => frame < 15 * SAMPLE_RATE ? 90 : 0)
    const input = await fixture([pcm])
    const samples = await createQuietAudioSamples({
      audioPath: input.sourcePath, layout: input.layout, preparedTracks: input.tracks, tempParent: input.directory
    })
    try {
      expect(samples.channels[0].windows).toHaveLength(2)
      expect(samples.channels[0].windows[0].windowStart).toBe(0)
      expect(samples.channels[0].windows[0].rms).toBe(90)
      expect(samples.channels[0].windows[1].rms).toBe(0)
    } finally {
      await samples.cleanup()
    }
  })

  it('materializes an exact bounded PCM16 clip with stable sample offsets and bytes', async () => {
    const frames = 30 * SAMPLE_RATE
    const pcm = sourceSamples(frames, (frame) => frame % 2 ? 1200 : -1200)
    const input = await fixture([pcm])
    const originalHash = sha256(input.sourceBytes)
    const samples = await createQuietAudioSamples({
      audioPath: input.sourcePath, layout: input.layout, preparedTracks: input.tracks, tempParent: input.directory
    })
    try {
      const window = samples.channels[0].windows[0]
      expect(window.sampleStart).toBe(0)
      expect(window.sampleEnd).toBe(15 * SAMPLE_RATE)
      expect(window.windowStart).toBe(0)
      expect(window.windowEnd).toBe(15)
      const clip = await window.materialize()
      const repeated = await window.materialize()
      const bytes = await readFile(clip.clipPath)
      expect(repeated).toEqual(clip)
      expect(bytes.toString('ascii', 0, 4)).toBe('RIFF')
      expect(bytes.toString('ascii', 36, 40)).toBe('data')
      expect(bytes.readUInt32LE(40)).toBe(15 * SAMPLE_RATE * 2)
      expect(bytes.length).toBe(44 + 15 * SAMPLE_RATE * 2)
      expect(bytes.subarray(44)).toEqual(pcm.subarray(0, 15 * SAMPLE_RATE * 2))
      expect(clip.sha256).toBe(sha256(bytes))
      expect(sha256(await readFile(input.sourcePath))).toBe(originalHash)
    } finally {
      await samples.cleanup()
    }
  })

  it('returns one meaningful window for a short clip, which remains insufficient for two-probe proof', async () => {
    const pcm = sourceSamples(4 * SAMPLE_RATE, () => 500)
    const input = await fixture([pcm])
    const samples = await createQuietAudioSamples({
      audioPath: input.sourcePath, layout: input.layout, preparedTracks: input.tracks, tempParent: input.directory
    })
    try {
      expect(samples.channels[0].windows).toHaveLength(1)
      expect(samples.channels[0].windows[0].sampleStart).toBe(0)
      expect(samples.channels[0].windows[0].sampleEnd).toBe(pcm.length / 2)
    } finally {
      await samples.cleanup()
    }
  })

  it('uses the existing guarded channel preparation when no prepared tracks are borrowed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'hidock-quiet-audio-prepared-test-'))
    directories.push(directory)
    const sourcePath = join(directory, 'synthetic-stereo.wav')
    const sourceBytes = stereoWav(6 * SAMPLE_RATE, () => 500, () => 900)
    await writeFile(sourcePath, sourceBytes)
    const layout = fakeLayout(sha256(sourceBytes), 2, 6)
    const samples = await createQuietAudioSamples({ audioPath: sourcePath, layout, tempParent: directory })
    let clipPath: string | undefined
    try {
      expect(samples.sourceSha256).toBe(layout.originalSha256)
      expect(samples.channels.map((channel) => channel.channelIndex)).toEqual([0, 1])
      expect(samples.channels.every((channel) => channel.windows.length === 2)).toBe(true)
      expect(samples.channels[0].windows[0].rms).toBeCloseTo(500, 0)
      expect(samples.channels[1].windows[0].rms).toBeCloseTo(900, 0)
      const clip = await samples.channels[1].windows[0].materialize()
      clipPath = clip.clipPath
      expect(clip.sampleEnd - clip.sampleStart).toBe(3 * SAMPLE_RATE)
      expect((await readFile(clipPath)).readUInt32LE(40)).toBe(3 * SAMPLE_RATE * 2)
      expect(sha256(await readFile(sourcePath))).toBe(layout.originalSha256)
    } finally {
      await samples.cleanup()
    }
    if (clipPath) await expect(readFile(clipPath)).rejects.toThrow()
  })

  it('cancels a lazy clip copy, removes only its private temp directory, and preserves source and borrowed track', async () => {
    const pcm = sourceSamples(30 * SAMPLE_RATE, () => 800)
    const input = await fixture([pcm])
    const sentinel = join(input.directory, 'keep.txt')
    await writeFile(sentinel, 'keep')
    let armed = false
    let continueChecks = 0
    const checkContinue = () => {
      if (armed && ++continueChecks === 6) throw new Error('Quiet audio sampling cancelled by eligibility')
    }
    const originalHash = sha256(await readFile(input.sourcePath))
    const samples = await createQuietAudioSamples({
      audioPath: input.sourcePath, layout: input.layout, preparedTracks: input.tracks,
      tempParent: input.directory, checkContinue
    })
    armed = true
    const copy = samples.channels[0].windows[0].materialize()
    await expect(copy).rejects.toThrow(/cancelled/i)
    expect(continueChecks).toBe(6)
    await samples.cleanup()
    expect((await readdir(input.directory)).sort()).toEqual(['channel-0.wav', 'keep.txt', 'original-source.bin'])
    expect(await readFile(sentinel, 'utf8')).toBe('keep')
    expect(sha256(await readFile(input.sourcePath))).toBe(originalHash)
    expect(await readFile(input.tracks[0].path)).toEqual(monoWav(pcm))
  })

  it('rejects a source changed after ranking instead of returning a no-speech probe', async () => {
    const pcm = sourceSamples(30 * SAMPLE_RATE, () => 700)
    const input = await fixture([pcm])
    const samples = await createQuietAudioSamples({
      audioPath: input.sourcePath, layout: input.layout, preparedTracks: input.tracks, tempParent: input.directory
    })
    await writeFile(input.sourcePath, Buffer.concat([input.sourceBytes, Buffer.from('changed')]))
    try {
      await expect(samples.channels[0].windows[0].materialize()).rejects.toThrow(/source changed/i)
    } finally {
      await samples.cleanup()
    }
  })

  it('rejects malformed prepared audio instead of treating it as quiet', async () => {
    const pcm = sourceSamples(30 * SAMPLE_RATE, () => 700)
    const input = await fixture([pcm])
    const malformed = Buffer.alloc(44)
    malformed.write('NOTWAVE', 0, 'ascii')
    await writeFile(input.tracks[0].path, malformed)
    const before = (await readdir(input.directory)).sort()
    await expect(createQuietAudioSamples({
      audioPath: input.sourcePath, layout: input.layout, preparedTracks: input.tracks, tempParent: input.directory
    })).rejects.toThrow(/RIFF\/WAVE/)
    expect((await readdir(input.directory)).sort()).toEqual(before)
  })

  it('honors cancellation before reading or creating an owned temp directory', async () => {
    const pcm = sourceSamples(30 * SAMPLE_RATE, () => 700)
    const input = await fixture([pcm])
    const controller = new AbortController()
    controller.abort()
    const before = (await readdir(input.directory)).sort()
    await expect(createQuietAudioSamples({
      audioPath: input.sourcePath, layout: input.layout, preparedTracks: input.tracks,
      tempParent: input.directory, signal: controller.signal
    })).rejects.toThrow(/cancelled/i)
    expect((await readdir(input.directory)).sort()).toEqual(before)
  })
})
