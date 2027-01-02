import { createHash } from 'crypto'
import { open, mkdtemp, rm, stat } from 'fs/promises'
import type { Stats } from 'fs'
import type { FileHandle } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import type { RecordedAudioChannel, RecordedAudioLayout } from '../../../src/shared/recorded-audio-layout'
import { STORED_AUDIO_TRANSFORM_VERSION } from './stored-audio-channels'

const SAMPLE_RATE = 16000
const BYTES_PER_SAMPLE = 2
const MAX_TRACK_SECONDS = 6 * 60 * 60
const MAX_TRACK_BYTES = MAX_TRACK_SECONDS * SAMPLE_RATE * BYTES_PER_SAMPLE
const MAX_SAMPLE_SECONDS = 15
const MIN_MEANINGFUL_SECONDS = 3
const READ_BYTES = 64 * 1024

interface FileSnapshot {
  size: number
  mtimeMs: number
  ctimeMs: number
  dev: number
  ino: number
}

interface PcmTrack {
  channel: RecordedAudioChannel
  handle: FileHandle
  snapshot: FileSnapshot
  dataOffset: number
  frames: number
}

export interface QuietAudioSampleWindow {
  sourceSha256: string
  channelIndex: number
  sampleRate: 16000
  /** Exact mono PCM16 frame index in the prepared 16 kHz channel track. */
  sampleStart: number
  /** Exclusive frame index in the prepared 16 kHz channel track. */
  sampleEnd: number
  /** Absolute recording timeline seconds, including the track's timeline offset. */
  windowStart: number
  /** Absolute recording timeline seconds, end exclusive. */
  windowEnd: number
  rms: number
  /** SHA-256 of the exact selected PCM bytes, for stable provider attachment metadata. */
  sampleSha256: string
  materialize(): Promise<{ clipPath: string; sampleStart: number; sampleEnd: number; sampleRate: 16000; sha256: string }>
}

export interface QuietAudioSamples {
  sourceSha256: string
  channels: Array<{ channelIndex: number; windows: QuietAudioSampleWindow[] }>
  /** Removes only this call's private directory and any prepared tracks created by this call. */
  cleanup(): Promise<void>
}

export interface CreateQuietAudioSamplesOptions {
  audioPath: string
  layout: RecordedAudioLayout
  /** Existing prepared tracks are borrowed and never removed by this helper. */
  preparedTracks?: readonly RecordedAudioChannel[]
  signal?: AbortSignal
  /** Live eligibility check invoked during scoring and every lazy clip read/copy. */
  checkContinue?: () => void
  /** Parent for an exclusive helper-owned temp directory. Defaults to the OS temp directory. */
  tempParent?: string
}

interface WindowPlan {
  channelIndex: number
  startFrame: number
  endFrame: number
  rms: number
  sampleSha256: string
  timelineOffsetSeconds: number
}

type CheckCancelled = () => void

function createCancellationCheck(signal?: AbortSignal, checkContinue?: () => void): CheckCancelled {
  return () => {
    if (signal?.aborted) throw new Error('Quiet audio sampling cancelled')
    checkContinue?.()
    if (signal?.aborted) throw new Error('Quiet audio sampling cancelled')
  }
}

function snapshot(stats: Stats): FileSnapshot {
  return { size: stats.size, mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, dev: stats.dev, ino: stats.ino }
}

function sameSnapshot(left: FileSnapshot, right: FileSnapshot): boolean {
  return left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs &&
    left.dev === right.dev && left.ino === right.ino
}

async function readExact(handle: FileHandle, bytes: number, position: number, checkCancelled?: CheckCancelled): Promise<Buffer> {
  const buffer = Buffer.alloc(bytes)
  let offset = 0
  while (offset < bytes) {
    checkCancelled?.()
    const result = await handle.read(buffer, offset, bytes - offset, position + offset)
    if (!result.bytesRead) throw new Error('Prepared PCM track was truncated')
    offset += result.bytesRead
  }
  return buffer
}

async function writeAll(handle: FileHandle, bytes: Buffer, position: number, checkCancelled?: CheckCancelled): Promise<void> {
  let offset = 0
  while (offset < bytes.length) {
    checkCancelled?.()
    const result = await handle.write(bytes, offset, bytes.length - offset, position + offset)
    if (!result.bytesWritten) throw new Error('Could not write bounded audio sample')
    offset += result.bytesWritten
  }
}

function wavHeader(dataBytes: number): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(dataBytes + 36, 4)
  header.write('WAVEfmt ', 8, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(SAMPLE_RATE, 24)
  header.writeUInt32LE(SAMPLE_RATE * BYTES_PER_SAMPLE, 28)
  header.writeUInt16LE(BYTES_PER_SAMPLE, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(dataBytes, 40)
  return header
}

async function inspectPcmTrack(channel: RecordedAudioChannel, checkCancelled?: CheckCancelled): Promise<PcmTrack> {
  checkCancelled?.()
  const handle = await open(channel.path, 'r')
  try {
    const before = snapshot(await handle.stat())
    if (before.size < 44 || before.size > MAX_TRACK_BYTES + 1024 * 1024) throw new Error('Prepared PCM track size is outside supported bounds')
    const riff = await readExact(handle, 12, 0, checkCancelled)
    if (riff.toString('ascii', 0, 4) !== 'RIFF' || riff.toString('ascii', 8, 12) !== 'WAVE')
      throw new Error('Prepared channel is not a RIFF/WAVE file')
    const riffEnd = riff.readUInt32LE(4) + 8
    if (riffEnd !== before.size || riffEnd < 44) throw new Error('Prepared PCM track has invalid RIFF bounds')

    let format: { channels: number; sampleRate: number; blockAlign: number; bits: number } | undefined
    let data: { offset: number; bytes: number } | undefined
    let position = 12
    let chunks = 0
    while (position < riffEnd) {
      checkCancelled?.()
      if (++chunks > 4096 || riffEnd - position < 8) throw new Error('Prepared PCM metadata is malformed')
      const chunk = await readExact(handle, 8, position, checkCancelled)
      const id = chunk.toString('ascii', 0, 4)
      const length = chunk.readUInt32LE(4)
      const start = position + 8
      const next = start + length + (length % 2)
      if (next > riffEnd) throw new Error('Prepared PCM chunk exceeds RIFF bounds')
      if (id === 'fmt ') {
        if (format || length < 16) throw new Error('Prepared PCM format chunk is invalid')
        const fmt = await readExact(handle, 16, start, checkCancelled)
        format = {
          channels: fmt.readUInt16LE(2),
          sampleRate: fmt.readUInt32LE(4),
          blockAlign: fmt.readUInt16LE(12),
          bits: fmt.readUInt16LE(14)
        }
        if (fmt.readUInt16LE(0) !== 1) throw new Error('Prepared channel is not uncompressed PCM')
      } else if (id === 'data') {
        if (data) throw new Error('Prepared PCM has duplicate data chunks')
        data = { offset: start, bytes: length }
      }
      position = next
    }
    if (position !== riffEnd || !format || !data || format.channels !== 1 || format.sampleRate !== SAMPLE_RATE ||
        format.blockAlign !== BYTES_PER_SAMPLE || format.bits !== 16 || data.bytes < 1 || data.bytes % BYTES_PER_SAMPLE !== 0 ||
        data.bytes > MAX_TRACK_BYTES) {
      throw new Error('Prepared channel must be bounded mono PCM16 at 16 kHz')
    }
    const frames = data.bytes / BYTES_PER_SAMPLE
    if (frames !== channel.frames || channel.sampleRate !== SAMPLE_RATE || channel.durationSeconds !== frames / SAMPLE_RATE ||
        !Number.isFinite(channel.timelineOffsetSeconds) || channel.timelineOffsetSeconds !== 0) {
      throw new Error('Prepared channel sample clock does not match its metadata')
    }
    const pathStats = snapshot(await stat(channel.path))
    if (!sameSnapshot(before, pathStats)) throw new Error('Prepared PCM track identity changed during inspection')
    return { channel, handle, snapshot: before, dataOffset: data.offset, frames }
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
}

async function assertTrackUnchanged(track: PcmTrack): Promise<void> {
  const descriptor = snapshot(await track.handle.stat())
  const path = snapshot(await stat(track.channel.path))
  if (!sameSnapshot(track.snapshot, descriptor) || !sameSnapshot(track.snapshot, path))
    throw new Error('Prepared PCM track changed during quiet audio sampling')
}

async function assertSourceUnchanged(handle: FileHandle, path: string, original: FileSnapshot): Promise<void> {
  const descriptor = snapshot(await handle.stat())
  const currentPath = snapshot(await stat(path))
  if (!sameSnapshot(original, descriptor) || !sameSnapshot(original, currentPath))
    throw new Error('Audio source changed during quiet audio sampling')
}

async function rangeDigest(
  track: PcmTrack,
  startFrame: number,
  endFrame: number,
  checkCancelled?: CheckCancelled
): Promise<string> {
  const hash = createHash('sha256')
  const byteStart = track.dataOffset + startFrame * BYTES_PER_SAMPLE
  const byteLength = (endFrame - startFrame) * BYTES_PER_SAMPLE
  for (let offset = 0; offset < byteLength; offset += READ_BYTES) {
    checkCancelled?.()
    const bytes = await readExact(track.handle, Math.min(READ_BYTES, byteLength - offset), byteStart + offset, checkCancelled)
    hash.update(bytes)
  }
  return hash.digest('hex')
}

async function rangeRms(
  track: PcmTrack,
  startFrame: number,
  endFrame: number,
  checkCancelled?: CheckCancelled
): Promise<number> {
  let squareSum = 0
  const byteStart = track.dataOffset + startFrame * BYTES_PER_SAMPLE
  const byteLength = (endFrame - startFrame) * BYTES_PER_SAMPLE
  for (let offset = 0; offset < byteLength; offset += READ_BYTES) {
    checkCancelled?.()
    const bytes = await readExact(track.handle, Math.min(READ_BYTES, byteLength - offset), byteStart + offset, checkCancelled)
    for (let sampleOffset = 0; sampleOffset < bytes.length; sampleOffset += BYTES_PER_SAMPLE) {
      const sample = bytes.readInt16LE(sampleOffset)
      squareSum += sample * sample
    }
  }
  return Math.sqrt(squareSum / (endFrame - startFrame))
}

async function collectSecondEnergy(track: PcmTrack, checkCancelled?: CheckCancelled): Promise<Float64Array> {
  const bucketCount = Math.ceil(track.frames / SAMPLE_RATE)
  const energy = new Float64Array(bucketCount)
  const byteLength = track.frames * BYTES_PER_SAMPLE
  let byteOffset = 0
  let frame = 0
  while (byteOffset < byteLength) {
    checkCancelled?.()
    const bytes = await readExact(track.handle, Math.min(READ_BYTES, byteLength - byteOffset), track.dataOffset + byteOffset, checkCancelled)
    for (let sampleOffset = 0; sampleOffset < bytes.length; sampleOffset += BYTES_PER_SAMPLE) {
      const sample = bytes.readInt16LE(sampleOffset)
      energy[Math.floor(frame / SAMPLE_RATE)] += sample * sample
      frame++
    }
    byteOffset += bytes.length
  }
  return energy
}

interface Candidate { startFrame: number; endFrame: number; rms: number }

async function bestRemainingWindow(
  track: PcmTrack,
  prefix: Float64Array,
  first: Candidate,
  checkCancelled?: CheckCancelled
): Promise<Candidate | undefined> {
  const minimumFrames = MIN_MEANINGFUL_SECONDS * SAMPLE_RATE
  const fullWindowFrames = MAX_SAMPLE_SECONDS * SAMPLE_RATE
  const segments: Array<[number, number]> = [[0, first.startFrame], [first.endFrame, track.frames]]
  let best: Candidate | undefined
  for (const [startFrame, endFrame] of segments) {
    const length = endFrame - startFrame
    if (length < minimumFrames) continue
    if (length < fullWindowFrames) {
      const candidate = {
        startFrame,
        endFrame,
        rms: await rangeRms(track, startFrame, endFrame, checkCancelled)
      }
      if (!best || candidate.rms > best.rms ||
          (candidate.rms === best.rms && candidate.startFrame < best.startFrame)) best = candidate
      continue
    }
    const lastOffsetSecond = Math.floor((length - fullWindowFrames) / SAMPLE_RATE)
    for (let offsetSecond = 0; offsetSecond <= lastOffsetSecond; offsetSecond++) {
      checkCancelled?.()
      const candidateStart = startFrame + offsetSecond * SAMPLE_RATE
      const startSecond = candidateStart / SAMPLE_RATE
      const energySum = prefix[startSecond + MAX_SAMPLE_SECONDS] - prefix[startSecond]
      const candidate = {
        startFrame: candidateStart,
        endFrame: candidateStart + fullWindowFrames,
        rms: Math.sqrt(energySum / fullWindowFrames)
      }
      if (!best || candidate.rms > best.rms ||
          (candidate.rms === best.rms && candidate.startFrame < best.startFrame)) best = candidate
    }
  }
  return best
}

async function planWindows(track: PcmTrack, checkCancelled?: CheckCancelled): Promise<WindowPlan[]> {
  const selected: Candidate[] = []
  const minimumFrames = MIN_MEANINGFUL_SECONDS * SAMPLE_RATE
  if (track.frames >= 2 * minimumFrames && track.frames < 2 * MAX_SAMPLE_SECONDS * SAMPLE_RATE) {
    const split = Math.floor(track.frames / 2)
    selected.push(
      { startFrame: 0, endFrame: split, rms: await rangeRms(track, 0, split, checkCancelled) },
      { startFrame: split, endFrame: track.frames, rms: await rangeRms(track, split, track.frames, checkCancelled) }
    )
  } else if (track.frames >= 2 * MAX_SAMPLE_SECONDS * SAMPLE_RATE) {
    const energy = await collectSecondEnergy(track, checkCancelled)
    const prefix = new Float64Array(energy.length + 1)
    for (let index = 0; index < energy.length; index++) prefix[index + 1] = prefix[index] + energy[index]
    const windowSeconds = MAX_SAMPLE_SECONDS
    const windowFrames = windowSeconds * SAMPLE_RATE
    const lastStartSecond = Math.floor((track.frames - windowFrames) / SAMPLE_RATE)
    const candidates: Candidate[] = []
    for (let startSecond = 0; startSecond <= lastStartSecond; startSecond++) {
      const energySum = prefix[startSecond + windowSeconds] - prefix[startSecond]
      candidates.push({
        startFrame: startSecond * SAMPLE_RATE,
        endFrame: (startSecond + windowSeconds) * SAMPLE_RATE,
        rms: Math.sqrt(energySum / windowFrames)
      })
    }
    candidates.sort((left, right) => right.rms - left.rms || left.startFrame - right.startFrame)
    if (candidates[0]) {
      selected.push(candidates[0])
      const second = await bestRemainingWindow(track, prefix, candidates[0], checkCancelled)
      if (second) selected.push(second)
    }
  } else if (track.frames >= minimumFrames) {
    selected.push({ startFrame: 0, endFrame: track.frames, rms: await rangeRms(track, 0, track.frames, checkCancelled) })
  }

  // Probe the highest-RMS region first, while carrying exact bounds so callers
  // can preserve timing even when the second probe comes from an earlier span.
  selected.sort((left, right) => right.rms - left.rms || left.startFrame - right.startFrame)
  const plans: WindowPlan[] = []
  for (const candidate of selected) {
    checkCancelled?.()
    plans.push({
      channelIndex: track.channel.channelIndex,
      startFrame: candidate.startFrame,
      endFrame: candidate.endFrame,
      rms: candidate.rms,
      sampleSha256: await rangeDigest(track, candidate.startFrame, candidate.endFrame, checkCancelled),
      timelineOffsetSeconds: track.channel.timelineOffsetSeconds
    })
  }
  return plans
}

function expectedTrackId(sourceSha256: string, channelIndex: number): string {
  return createHash('sha256').update(`${sourceSha256}:${channelIndex}:${STORED_AUDIO_TRANSFORM_VERSION}`).digest('hex')
}

export async function createQuietAudioSamples(options: CreateQuietAudioSamplesOptions): Promise<QuietAudioSamples> {
  const { audioPath, layout, signal } = options
  if (!audioPath || !layout || !/^[a-f0-9]{64}$/.test(layout.originalSha256) ||
      !Number.isInteger(layout.channels) || layout.channels < 1 || layout.channels > 2 ||
      !Number.isFinite(layout.durationSeconds) || layout.durationSeconds <= 0) {
    throw new Error('Quiet audio sampling requires a valid source layout and SHA-256')
  }
  const checkCancelled = createCancellationCheck(signal, options.checkContinue)
  checkCancelled()

  const privateDirectory = await mkdtemp(join(options.tempParent ?? tmpdir(), 'hidock-quiet-samples-'))
  const openedTracks: PcmTrack[] = []
  let sourceHandle: FileHandle | undefined
  let sourceSnapshot: FileSnapshot | undefined
  let ownedPreparedCleanup: (() => Promise<void>) | undefined
  let disposed = false
  let cleanupPromise: Promise<void> | undefined
  const pending = new Set<Promise<unknown>>()
  try {
    sourceHandle = await open(audioPath, 'r')
    sourceSnapshot = snapshot(await sourceHandle.stat())
    if (sourceSnapshot.size < 1) throw new Error('Audio source is empty')
    const sourcePathSnapshot = snapshot(await stat(audioPath))
    if (!sameSnapshot(sourceSnapshot, sourcePathSnapshot)) throw new Error('Audio source identity changed during sampling setup')

    let channels = options.preparedTracks
    if (!channels) {
      const { prepareStoredAudioChannels } = await import('./stored-audio-channels')
      const prepared = await prepareStoredAudioChannels(audioPath, privateDirectory, { signal })
      ownedPreparedCleanup = prepared.cleanup
      if (prepared.layout.originalSha256 !== layout.originalSha256 || prepared.layout.channels !== layout.channels)
        throw new Error('Prepared tracks do not match the supplied source layout')
      channels = prepared.tracks
    }
    if (channels.length !== layout.channels || channels.some((channel, index) =>
      channel.channelIndex !== index || channel.id !== expectedTrackId(layout.originalSha256, index))) {
      throw new Error('Prepared channel provenance does not match the supplied source SHA-256')
    }

    for (const channel of channels) openedTracks.push(await inspectPcmTrack(channel, checkCancelled))
    if (openedTracks.some((track) => track.frames !== openedTracks[0].frames))
      throw new Error('Prepared channels do not share the same sample clock')

    const plans: WindowPlan[] = []
    for (const track of openedTracks) plans.push(...await planWindows(track, checkCancelled))
    for (const track of openedTracks) await assertTrackUnchanged(track)
    await assertSourceUnchanged(sourceHandle, audioPath, sourceSnapshot)
    checkCancelled()

    const channelsResult = openedTracks.map((track) => ({
      channelIndex: track.channel.channelIndex,
      windows: plans.filter((plan) => plan.channelIndex === track.channel.channelIndex).map((plan, windowIndex) => {
        let materialized: Promise<{ clipPath: string; sampleStart: number; sampleEnd: number; sampleRate: 16000; sha256: string }> | undefined
        const clipPath = join(privateDirectory, `channel-${track.channel.channelIndex}-window-${windowIndex}.wav`)
        const materialize = (): Promise<{ clipPath: string; sampleStart: number; sampleEnd: number; sampleRate: 16000; sha256: string }> => {
          if (disposed) return Promise.reject(new Error('Quiet audio sample was already cleaned up'))
          if (!materialized) {
            const task = (async () => {
              checkCancelled()
              await assertTrackUnchanged(track)
              await assertSourceUnchanged(sourceHandle!, audioPath, sourceSnapshot!)
              const dataBytes = (plan.endFrame - plan.startFrame) * BYTES_PER_SAMPLE
              const header = wavHeader(dataBytes)
              const hash = createHash('sha256').update(header)
              const sampleHash = createHash('sha256')
              let output: FileHandle | undefined
              try {
                output = await open(clipPath, 'wx')
                await writeAll(output, header, 0, checkCancelled)
                const sourceOffset = track.dataOffset + plan.startFrame * BYTES_PER_SAMPLE
                for (let copied = 0; copied < dataBytes; copied += READ_BYTES) {
                  checkCancelled()
                  const bytes = await readExact(track.handle, Math.min(READ_BYTES, dataBytes - copied), sourceOffset + copied, checkCancelled)
                  hash.update(bytes)
                  sampleHash.update(bytes)
                  await writeAll(output, bytes, 44 + copied, checkCancelled)
                }
                await assertTrackUnchanged(track)
                await assertSourceUnchanged(sourceHandle!, audioPath, sourceSnapshot!)
                checkCancelled()
                if (sampleHash.digest('hex') !== plan.sampleSha256) throw new Error('Prepared PCM sample changed after RMS ranking')
                await output.sync()
                checkCancelled()
                return {
                  clipPath,
                  sampleStart: plan.startFrame,
                  sampleEnd: plan.endFrame,
                  sampleRate: SAMPLE_RATE as 16000,
                  sha256: hash.digest('hex')
                }
              } catch (error) {
                await output?.close().catch(() => undefined)
                await rm(clipPath, { force: true }).catch(() => undefined)
                throw error
              } finally {
                await output?.close().catch(() => undefined)
              }
            })()
            materialized = task
            pending.add(task)
            void task.finally(() => pending.delete(task)).catch(() => undefined)
          }
          return materialized
        }
        return {
          sourceSha256: layout.originalSha256,
          channelIndex: plan.channelIndex,
          sampleRate: SAMPLE_RATE as 16000,
          sampleStart: plan.startFrame,
          sampleEnd: plan.endFrame,
          windowStart: plan.timelineOffsetSeconds + plan.startFrame / SAMPLE_RATE,
          windowEnd: plan.timelineOffsetSeconds + plan.endFrame / SAMPLE_RATE,
          rms: plan.rms,
          sampleSha256: plan.sampleSha256,
          materialize
        }
      })
    }))

    const cleanup = (): Promise<void> => {
      if (cleanupPromise) return cleanupPromise
      disposed = true
      cleanupPromise = (async () => {
        await Promise.allSettled([...pending])
        for (const track of openedTracks) await track.handle.close().catch(() => undefined)
        if (sourceHandle) await sourceHandle.close().catch(() => undefined)
        if (ownedPreparedCleanup) await ownedPreparedCleanup().catch(() => undefined)
        await rm(privateDirectory, { recursive: true, force: true })
      })()
      return cleanupPromise
    }
    return { sourceSha256: layout.originalSha256, channels: channelsResult, cleanup }
  } catch (error) {
    for (const track of openedTracks) await track.handle.close().catch(() => undefined)
    if (sourceHandle) await sourceHandle.close().catch(() => undefined)
    if (ownedPreparedCleanup) await ownedPreparedCleanup().catch(() => undefined)
    await rm(privateDirectory, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}
